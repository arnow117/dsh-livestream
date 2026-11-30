/**
 * FEAT-022 浏览器旅程 fixture：正式主播预设（抖音 / B 站）+ 原生 Agent loop + 确定性模型 +
 * 模拟 B 站匿名接口/CDN + 真实 StageServer 与真实舞台页。
 *
 * CASE_PLATFORM=douyin|bilibili 选择正式预设与输入平台（B 站预设检验彩排能力提示契约）；
 * CASE_MODE=hit|empty|error|off|late|player-error|layout 选择旅程分支：
 *   hit           关键词 → 搜索命中 → 播放 → 回执 → 结束回布局
 *   empty / error 搜索无候选 / 服务不可用 → 如实反馈并引导 BV/链接，不发布媒体
 *   off           开关保持默认关 → 工具不在 SDK 集合、点播请求被如实拒绝
 *   late          playurl 读取未完成时下播（/__release 放行）→ 迟到结果不进新场、无播放字幕
 *   player-error  CDN 给出探测可用但不可解码的字节 → 播放器真实 error → 如实反馈回布局
 *   layout        固定会话下切换本地试播布局前后，人设/工具集合/外发边界保持不变
 * 零外发在进程级 fetch 与浏览器 route 两层计数；私信、账号写入、推流、游戏启动各有独立边界计数。
 */
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1 || [3080, 3081, 7390, 8757].includes(port)) throw new Error('invalid fixture port');
const root = resolve(process.cwd());
if (!root.endsWith('dsh-livestream')) throw new Error('fixture must run from the dsh-livestream package directory');
const platform = process.env.CASE_PLATFORM === 'bilibili' ? 'bilibili' : 'douyin';
const mode = process.env.CASE_MODE ?? 'hit';
const KNOWN_MODES = ['hit', 'empty', 'error', 'sign-error', 'off', 'late', 'player-error', 'layout', 'stop-on-air'];
if (!KNOWN_MODES.includes(mode)) throw new Error(`invalid CASE_MODE: ${mode}`);
const presetId = platform === 'douyin' ? 'dsh-livestream-douyin' : 'dsh-livestream';
const switchOn = mode !== 'off';
const stageBundle = join(process.env.DSH_LIVESTREAM_BUILD_OUT ?? join(root, 'lib'), 'stage.js');
await readFile(stageBundle); // 舞台页脚本：先 node build.mjs 生成，缺失直接失败
const clip = new Uint8Array(await readFile(join(root, 'assets', 'local-stage-trial', 'video.webm')));
const CDN_URL = 'https://fixture.bilivideo.com/__cdn/clip.webm';
const SHARED_PORTS = ['3080', '3081', '7390', '8757'];

const evidence = {
  platform,
  mode,
  presetId,
  prompts: [] as string[],
  systemPrompts: [] as string[],
  transcripts: [] as string[],
  injected: [] as Array<{ platform: string; kind: string }>,
  offeredTools: [] as string[][],
  toolUses: [] as Array<{ name: string; input: Record<string, unknown> }>,
  replies: [] as string[],
  mediaPlays: [] as Array<{ id: string; src: string; from: number; until: number }>,
  mediaStops: [] as string[],
  receipts: { playing: 0, ended: 0, error: 0 },
  receiptIds: [] as Array<{ id: string; state: string }>,
  says: [] as string[],
  bilibiliCalls: 0,
  playUrlWaiting: 0,
  playUrlReleased: 0,
  cdnCalls: 0,
  loginCookieSeen: false,
  blockedShared: 0,
  blockedExternal: 0,
  blockedBiliWrites: 0,
  publicChatSends: 0,
  rememberCalls: 0,
  dmCalls: 0,
  accountWrites: 0,
  accountWritesByMethod: {} as Record<string, number>,
  streamPushes: 0,
  gameSideCalls: 0,
  selectedPreset: '',
  sessionsCreated: [] as string[],
};

// ── late 模式的 playurl 闸门：/__release 放行，模拟「读取未完成时下播」─────────
let releasePlayUrl: (() => void) | null = null;
let released = false;
const playUrlGate: Promise<void> | null = mode === 'late'
  ? new Promise<void>((resolveGate) => { releasePlayUrl = resolveGate; })
  : null;

// ── 进程级出网守卫与 B 站/CDN 模拟（先装好再加载插件）──────────────────
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input: any, init?: any) => {
  const url = new URL(String(input));
  if (url.hostname.endsWith('bilibili.com') || url.hostname === 'b23.tv') {
    const method = String(init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      evidence.blockedBiliWrites += 1;
      throw new Error(`fixture blocked Bilibili ${method}`);
    }
    evidence.bilibiliCalls += 1;
    const cookie = String(new Headers(init?.headers).get('cookie') ?? '');
    if (/SESSDATA|DedeUserID/i.test(cookie)) evidence.loginCookieSeen = true;
    return bilibiliResponse(url);
  }
  if (url.pathname === '/__cdn/clip.webm') {
    evidence.cdnCalls += 1;
    const range = /bytes=(\d+)-(\d*)/.exec(String(new Headers(init?.headers).get('range') ?? ''));
    if (mode === 'player-error') {
      // 探测（HTTP 206）可用但字节不可解码：真实播放器 error 的受控源
      const junk = new Uint8Array([0x6e, 0x6f, 0x74, 0x2d, 0x61, 0x2d, 0x76, 0x69, 0x64, 0x65, 0x6f]);
      return new Response(junk, { status: 200, headers: { 'content-type': 'video/webm', 'content-length': String(junk.byteLength) } });
    }
    if (!range) return new Response(clip, { status: 200, headers: { 'content-type': 'video/webm', 'content-length': String(clip.byteLength) } });
    const start = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]), clip.byteLength - 1) : clip.byteLength - 1;
    const body = start <= end ? clip.subarray(start, end + 1) : new Uint8Array(0);
    return new Response(body, { status: 206, headers: {
      'content-type': 'video/webm',
      'content-range': `bytes ${start}-${end}/${clip.byteLength}`,
      'content-length': String(body.byteLength),
    } });
  }
  if (SHARED_PORTS.includes(url.port)) {
    evidence.blockedShared += 1;
    throw new Error('fixture blocked a shared service request');
  }
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) {
    evidence.blockedExternal += 1;
    throw new Error('fixture blocked an external request');
  }
  return originalFetch(input, init);
};

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
function bilibiliResponse(url: URL): Response {
  if (url.pathname === '/x/frontend/finger/spi') return json({ code: 0, data: { b_3: 'fixture-buvid3' } });
  if (url.pathname === '/x/web-interface/nav') {
    if (mode === 'sign-error') return new Response('unavailable', { status: 503 });
    return json({ code: -101, message: '账号未登录', data: { isLogin: false, wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/aaaa.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/bbbb.png' } } });
  }
  if (url.pathname === '/x/web-interface/view') {
    return json({ code: 0, data: {
      bvid: 'BV1rP411P7S6', aid: 123, title: '彩排点播样本', owner: { mid: 42, name: '样本UP' },
      pubdate: 1700000000, duration: mode === 'stop-on-air' ? 60 : 6, desc: '样本简介',
      stat: { view: 10, like: 2, coin: 1, favorite: 1, danmaku: 3, reply: 4 },
      pages: [{ cid: 777, page: 1, title: '正片', duration: mode === 'stop-on-air' ? 60 : 6 }],
    } });
  }
  if (url.pathname === '/x/tag/archive/tags') return json({ code: 0, data: [] });
  if (url.pathname === '/x/web-interface/wbi/search/type') {
    if (mode === 'error') return new Response('unavailable', { status: 503 });
    const result = mode === 'empty' ? [] : [{ bvid: 'BV1rP411P7S6', title: '彩排候选', author: '样本', duration: '0:06', play: 1, description: '-', tag: '样本', typename: '科教' }];
    return json({ code: 0, data: { result } });
  }
  if (url.pathname === '/x/player/wbi/playurl') {
    if (!playUrlGate) return json({ code: 0, data: { durl: [{ url: CDN_URL, backup_url: [] }] } });
    evidence.playUrlWaiting += 1;
    return playUrlGate.then(() => {
      evidence.playUrlReleased += 1;
      return json({ code: 0, data: { durl: [{ url: CDN_URL, backup_url: [] }] } });
    });
  }
  return json({ code: -400, message: 'fixture' });
}

// ── 确定性模型（anthropic-messages SSE）：纯内容驱动判定，多场次各自成立 ──
const afterPlayReply = (transcript: string): string => {
  if (transcript.includes('没放出来')) return '这个视频放不出来，我们看点别的。';
  if (transcript.includes('本场已经结束') || transcript.includes('本场未开启视频点播')) return '好的，这场不放了。';
  // 只有工具结果给了正面的「已经在放」证据才允许宣称成功：模型不凭空报喜
  if (transcript.includes('舞台上已经在放')) return '已经把视频放上舞台了，大家现在就能看到画面。';
  return '点播没有放出来，我们看点别的。';
};
const model = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    const messages: Array<any> = body.messages ?? [];
    evidence.offeredTools.push((body.tools ?? []).map((tool: any) => tool.name).toSorted());
    evidence.systemPrompts.push(JSON.stringify(body.system ?? ''));
    const blocksOf = (message: any): Array<any> => Array.isArray(message?.content) ? message.content
      : typeof message?.content === 'string' ? [{ type: 'text', text: message.content }] : [];
    // 全对话文本：运营话术注入追加在提示消息之后，逐条取「最后一条」会漏掉观众原文与前缀
    const userText = messages.flatMap((message) => blocksOf(message)
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)).join('\n');
    evidence.prompts.push(userText.slice(0, 1500));
    const transcript = JSON.stringify(messages);
    evidence.transcripts.push(transcript.slice(0, 6000));
    // 判定全部取自对话内容与工具结果原文专属短语（提示里的「暂不可用」措辞不得误判为搜索失败）
    const hasKeyword = userText.includes('彩排关键词');
    const hasSearched = transcript.includes('"search_videos"');
    const hasPlayCall = transcript.includes('"play_video"');
    const hitResult = transcript.includes('匿名搜索「');
    const emptyResult = transcript.includes('匿名搜索没搜到');
    const errorResult = transcript.includes('匿名搜索现在不可用');
    let toolName = '';
    let toolInput: Record<string, unknown> = {};
    let reply = '';
    if (mode === 'off') {
      reply = hasKeyword ? '本场未开启视频点播。' : '大家好。';
    } else if (hasKeyword && !hasSearched) {
      toolName = 'search_videos'; toolInput = { query: '彩排关键词' };
    } else if (hasSearched && !hasPlayCall && hitResult) {
      toolName = 'play_video'; toolInput = { video: 'BV1rP411P7S6' };
    } else if (hasSearched && !hasPlayCall && (emptyResult || errorResult)) {
      reply = emptyResult ? '没搜到，请提供 BV 或链接。' : '搜索暂不可用，请提供 BV 或链接。';
    } else if (hasPlayCall) {
      reply = afterPlayReply(transcript);
    } else {
      reply = '大家好。';
    }
    const useTool = !!toolName;
    if (useTool) evidence.toolUses.push({ name: toolName, input: toolInput });
    else evidence.replies.push(reply);
    const n = evidence.prompts.length;
    const frames: Array<unknown> = [
      { type: 'message_start', message: { id: `msg_${n}`, type: 'message', role: 'assistant', model: 'fixture-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } } },
      useTool
        ? { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `call_${n}`, name: toolName, input: {} } }
        : { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      useTool
        ? { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(toolInput) } }
        : { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: useTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } },
      { type: 'message_stop' },
    ];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frames.map((frame) => `event: ${(frame as any).type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''));
  });
});
await new Promise<void>((resolveModel) => model.listen(0, '127.0.0.1', resolveModel));
const modelAddress = model.address();
if (!modelAddress || typeof modelAddress === 'string' || SHARED_PORTS.includes(String((modelAddress as any).port))) throw new Error('invalid model port');

// ── 隔离环境与被测插件（源码装载）─────────────────────────────────────
// 物理临时目录：macOS 的 /var→/private/var 符号链接会触发运营资料目录的 realpath 守卫
const dir = await mkdtemp(join(realpathSync(tmpdir()), 'dsh-rehearsal-e2e-'));
// StageServer reads packageDir/lib/stage.js, so give it the isolated build as
// its actual package rather than merely checking that the build exists.
const fixturePackage = join(dir, 'package');
await mkdir(fixturePackage);
for (const name of ['package.json', 'stage', 'assets']) await symlink(join(root, name), join(fixturePackage, name));
await symlink(process.env.DSH_LIVESTREAM_BUILD_OUT ?? join(root, 'lib'), join(fixturePackage, 'lib'));
await mkdir(join(dir, 'dsh-livestream'), { recursive: true });
await writeFile(join(dir, 'dsh-livestream', 'settings.json'), JSON.stringify({
  stagePort: 0,
  livePlatform: platform,
  ...(platform === 'douyin' ? { douyinRoomId: '90071992547409931234' } : {}),
  // AC-02 边界证据：公屏总开关保存为开启，本地彩排下仍必须零发送
  publicChat: { enabled: true, reply: true },
}), { mode: 0o600 });
process.env.DSH_HOME = dir;
process.env.DSH_LIVESTREAM_PACKAGE_DIR = fixturePackage;
process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL = '1';
process.env.DSH_LIVESTREAM_TTS_BACKEND = 'macos';
process.env.DSH_REHEARSAL_VIDEO_MODEL_KEY = 'fixture';

const { Context } = await import('@deepseek-ai/cordis');
const Loader = (await import('@deepseek-ai/cordis-plugin-loader')).default;
const Group = (await import('@deepseek-ai/cordis-plugin-group')).default;
const { parse } = await import('yaml');
const LlmRuntime = (await import('@deepseek-ai/dsh-llm')).default;
const LlmPiAi = await import('@deepseek-ai/dsh-llm-pi-ai');
const SessionStore = (await import('@deepseek-ai/dsh-session')).default;
const SessionId = (await import('@deepseek-ai/dsh-session')).SessionId;
const SessionProjectionRegistry = (await import('@deepseek-ai/dsh-session-projection')).default;
const SystemPrompt = (await import('@deepseek-ai/dsh-system-prompt')).default;
const ToolRuntime = (await import('@deepseek-ai/dsh-tools')).default;
const NativeToolExecutor = await import('@deepseek-ai/dsh-tool-executor-native');
const AgentRegistry = (await import('@deepseek-ai/dsh-agent')).default;
const AgentLoop = (await import('@deepseek-ai/dsh-agent-loop')).default;
const AgentPresets = (await import('@deepseek-ai/dsh-agent-preset-registry')).default;
const AgentPreset = (await import('@deepseek-ai/dsh-agent-preset')).default;
const Persona = await import('@deepseek-ai/dsh-persona');

const ctx = new Context();
await ctx.plugin(Loader);
ctx.loader.builtins.group = Group;
ctx.loader.builtins.persona = Persona;
await ctx.plugin(LlmRuntime);
await ctx.plugin(LlmPiAi, { providers: { fixture: { api: 'anthropic-messages', baseURL: `http://127.0.0.1:${(modelAddress as any).port}`, apiKeyEnv: 'DSH_REHEARSAL_VIDEO_MODEL_KEY', cacheRetention: 'none', models: [{ id: 'model' }] } } });
await ctx.plugin(SessionStore);
await ctx.plugin(SessionProjectionRegistry);
await ctx.plugin(SystemPrompt, { personaPrefix: '' });
await ctx.plugin(ToolRuntime);
await ctx.plugin({ inject: ['tools'], apply(owner: any) { owner.tools.setExecutor(new NativeToolExecutor.NativeToolExecutor(owner, () => 1)); } });
await ctx.plugin(AgentRegistry);
await ctx.plugin(AgentLoop, { agents: [] });
await ctx.plugin(AgentPresets, { default: presetId });

const runtime = await import('../../src/dsh/runtime');
const host = await import('../../src/dsh/index');
const agentPlugin = await import('../../src/dsh/agent');
ctx.loader.builtins.livestreamAgent = agentPlugin;
const patch = parse(await readFile(join(root, 'cordis.patch.yml'), 'utf8')) as Array<{ insert?: any[] }>;
const definition = patch.flatMap((item) => item.insert ?? []).find((item) => item.config?.id === presetId);
if (!definition) throw new Error(`formal preset ${presetId} missing from cordis.patch.yml`);
const presetConfig = structuredClone(definition.config);
for (const row of presetConfig.plugins) {
  if (row.name === '@deepseek-ai/dsh-persona') row.name = 'cordis:persona';
  if (row.name === 'dsh-livestream/agent') row.name = 'cordis:livestreamAgent';
}
await ctx.plugin(AgentPreset, presetConfig);

// 观测：舞台事件（真实广播）、播放回执（真实 Player 报告路径）、业务事件来源
runtime.show.stage.subscribe((event: any) => {
  if (event.type === 'say') evidence.says.push(String(event.text ?? ''));
  if (event.type === 'media' && event.action === 'play') evidence.mediaPlays.push({ id: event.id, src: event.src, from: event.from, until: event.until });
  if (event.type === 'media' && event.action === 'stop') evidence.mediaStops.push(event.id);
}, false);
const injectShow = runtime.show.inject.bind(runtime.show);
runtime.show.inject = (event: any) => { evidence.injected.push({ platform: event.platform, kind: event.kind }); return injectShow(event); };
const playerReport = runtime.show.player.report.bind(runtime.show.player);
runtime.show.player.report = (id: string, state: 'playing' | 'ended' | 'error', positionSec?: number, detail?: string) => {
  evidence.receiptIds.push({ id, state });
  if (state === 'playing') evidence.receipts.playing += 1;
  else if (state === 'ended') evidence.receipts.ended += 1;
  else evidence.receipts.error += 1;
  return playerReport(id, state, positionSec, detail);
};

// 逐项外发/工作启动边界计数：每个计数都挂在真实调用的入口上（彩排里这些工具不注册，计数必须保持 0）
runtime.publicChatBridge.rememberReply = () => { evidence.rememberCalls += 1; return false; };
runtime.publicChatBridge.sendReply = async () => { evidence.publicChatSends += 1; throw new Error('fixture: unexpected public chat send'); };
runtime.dm.send = (async () => { evidence.dmCalls += 1; throw new Error('fixture: unexpected dm send'); }) as typeof runtime.dm.send;
const ACCOUNT_WRITE_METHODS = ['likeVideo', 'likeComment', 'postComment', 'postDynamic', 'follow', 'favorite', 'coin', 'mute', 'unmute', 'deleteComment'] as const;
for (const method of ACCOUNT_WRITE_METHODS) {
  const target = runtime.social as unknown as Record<string, unknown>;
  if (typeof target[method] !== 'function') throw new Error(`missing account boundary ${method}`);
  evidence.accountWritesByMethod[method] = 0;
  target[method] = (async () => { evidence.accountWrites += 1; evidence.accountWritesByMethod[method] += 1; throw new Error(`fixture: unexpected account write ${method}`); });
}
const broadcastTarget = runtime.broadcast as unknown as Record<string, unknown>;
if (typeof broadcastTarget.start !== 'function') throw new Error('missing broadcast boundary');
broadcastTarget.start = () => { evidence.streamPushes += 1; throw new Error('fixture: unexpected stream push'); };
const toGameLine = runtime.show.toGameLine.bind(runtime.show);
runtime.show.toGameLine = (text: string, who?: string) => { evidence.gameSideCalls += 1; return toGameLine(text, who); };
(runtime.show as any).hooks.synthesize = async () => null;

const disposers: Array<() => void | Promise<void>> = [];
let disposeRoomControl: () => void = () => {};
const routes = new Map<string, (request: Request) => Response | Promise<Response>>();
host.apply({
  effect(effect: () => unknown, label?: string) {
    if (label === 'dsh-livestream room control') { disposeRoomControl = effect() as () => void; return; }
    if (['dsh-livestream credentials', 'dsh-livestream stage server', 'dsh-livestream show', 'dsh-livestream asr', 'operations', 'state', 'settings', 'onair', 'offair', 'simulate', 'events', 'local-stage'].includes(label ?? '')) {
      const dispose = effect();
      if (typeof dispose === 'function') disposers.push(dispose as () => void);
    }
  },
  get(name: string) {
    if (name === 'credentials') return { resolve: async () => ({ value: '' }), set: async () => {} };
    return undefined;
  },
  provide() {},
  connection: { fetch: { register(route: { path: string; fetch: (request: Request) => Response | Promise<Response> }) { routes.set(route.path, route.fetch); return () => {}; } } },
});

async function createPresetSession(sessionId: string): Promise<void> {
  const handle = await (ctx.agents as any).create({
    sessionId: SessionId(sessionId),
    agentOptions: { provider: 'fixture', model: 'model', maxTokens: 512 },
    setup: async (scope: any) => { await (ctx as any).agentPresets.mount(scope, presetId); },
  });
  evidence.sessionsCreated.push(sessionId);
  disposers.push(() => handle?.dispose?.());
}

const app = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
  try {
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script src="/client.js"></script></body></html>');
      return;
    }
    if (url.pathname === '/client.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end(await readFile(join(root, '.e2e', 'rehearsal-video-build', 'client.js')));
      return;
    }
    if (url.pathname === '/__create-session' && req.method === 'POST') {
      const sessionId = `livestream-fixture-${evidence.sessionsCreated.length + 1}`;
      await createPresetSession(sessionId);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sessionId }));
      return;
    }
    if (url.pathname === '/__preset' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      evidence.selectedPreset = Buffer.concat(chunks).toString();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (url.pathname === '/__release' && req.method === 'POST') {
      releasePlayUrl?.();
      released = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (url.pathname === '/__fixture') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ...evidence,
        released,
        onAir: runtime.show.status().onAir,
        watchers: runtime.show.stage.watchers,
        playing: runtime.show.player.current ? { id: runtime.show.player.current.id, from: runtime.show.player.current.fromSec, until: runtime.show.player.current.untilSec } : null,
        anchor: runtime.show.player.current?.anchor ?? null,
        settings: { rehearsalVideoEnabled: runtime.settings.rehearsalVideoEnabled, livePlatform: runtime.settings.livePlatform },
        localStage: runtime.localStage.view(),
        stageUrl: runtime.server.url,
      }));
      return;
    }
    const handler = routes.get(url.pathname);
    if (!handler) { res.writeHead(404); res.end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    const response = await handler(new Request(url, {
      method: req.method,
      headers: { 'content-type': 'application/json' },
      ...(req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}),
      signal: controller.signal,
    }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) { res.end(); return; }
    const reader = response.body.getReader();
    while (!controller.signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
    res.end();
  } catch (error) {
    console.error(`[fixture] ${url.pathname}:`, error instanceof Error ? error.message : error);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});
app.listen(port, '127.0.0.1');
console.log(`[fixture] rehearsal-video app (${platform}/${mode}) on 127.0.0.1:${port}`);

const shutdown = async (): Promise<void> => {
  try {
    releasePlayUrl?.();
    await runtime.show.endLiveImmediately();
  } catch { /* already off air */ }
  disposeRoomControl();
  for (const dispose of disposers.reverse()) {
    try { await dispose(); } catch { /* teardown best effort */ }
  }
  runtime.show.dispose();
  app.closeAllConnections();
  app.close();
  model.close();
  await ctx.fiber.dispose();
  await rm(dir, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
