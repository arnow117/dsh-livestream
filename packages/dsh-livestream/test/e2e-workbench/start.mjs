import { build } from 'esbuild';
import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { Context } from '@deepseek-ai/cordis';
import LlmRuntime from '@deepseek-ai/dsh-llm';
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai';
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';

const root = resolve(process.env.DSH_LIVESTREAM_E2E_ROOT);
const packageRoot = resolve(process.env.DSH_WORKBENCH_PACKAGE);
const harness = resolve(process.env.DSH_WORKBENCH_HARNESS);
const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1 || [3080, 3081, 7390, 8757].includes(port)) throw new Error('invalid fixture port');
// FEAT-023：本机彩排旅程要的是「零平台零房间配置」，因此这一档不要求抖音房间，
// 也不开 DSH_LIVESTREAM_LOCAL_REHEARSAL——彩排由会话级的开始意图进入。
const rehearsalSession = process.env.DSH_E2E_REHEARSAL_SESSION === '1';
const installedPlugin = await realpath(join(harness, 'workbench', 'current', 'plugin')).catch((error) => {
  if (rehearsalSession && error.code === 'ENOENT') return null;
  throw error;
});
const actualPackage = await realpath(packageRoot);
if (installedPlugin === null) {
  const taskRoot = await realpath(root);
  if (![actualPackage, await realpath(harness)].every((dir) => dir.startsWith(taskRoot + sep))) {
    throw new Error('uninstalled rehearsal fixture must use the task-owned package and data');
  }
} else if (actualPackage !== installedPlugin) {
  throw new Error('candidate and task-owned Harness do not match');
}
const home = join(harness, '.dsh');
const settings = JSON.parse(await readFile(join(home, 'dsh-livestream', 'settings.json'), 'utf8'));
if (settings.stagePort !== 0 || (!rehearsalSession && settings.livePlatform !== 'douyin')) {
  throw new Error(rehearsalSession ? 'isolated rehearsal settings with stagePort 0 required' : 'isolated Douyin settings with stagePort 0 required');
}
process.env.DSH_HOME = home;
process.env.DSH_LIVESTREAM_PACKAGE_DIR = packageRoot;
process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL = rehearsalSession ? '' : '1';
process.env.DSH_LIVESTREAM_TTS_BACKEND = rehearsalSession ? 'macos' : 'yovoice';
process.env.DSH_WORKBENCH_FIXTURE_MODEL_KEY = 'synthetic';
let room = '';
const bridge = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/api/accounts') return res.end(JSON.stringify({ accounts: [{ id: 'fixture-anonymous', name: 'dsh-livestream-anonymous-fixture', hasCookie: false, hasLogin: false }] }));
  if (req.url === '/api/stats') return res.end(JSON.stringify({ uptimeSec: 1 }));
  if (req.url === '/api/rooms/connect' && req.method === 'POST') {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    room = JSON.parse(Buffer.concat(chunks).toString()).roomId;
    return res.end(JSON.stringify({ ok: true, room: { roomId: room, status: 'connecting', startedAt: Date.now() } }));
  }
  if (req.url === `/api/rooms/${room}/disconnect` && req.method === 'POST') return res.end(JSON.stringify({ ok: true }));
  if (/^\/api\/rooms\/\d+$/.test(req.url ?? '') && !room) { res.writeHead(404); return res.end('{}'); }
  res.end(JSON.stringify({ room: { roomId: room, status: 'live' } }));
});
const sockets = new WebSocketServer({ server: bridge });
sockets.on('connection', (socket) => {
  socket.send(JSON.stringify({ type: '__connected', roomId: room, room: { roomId: room, status: 'connecting' } }));
  setTimeout(() => { if (socket.readyState === 1) socket.send(JSON.stringify({ id: 'synthetic-live', type: 'roomStatus', platform: 'douyin', roomId: room, ts: Date.now(), data: { status: 'live' } })); }, 50);
});
await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
const bridgeAddress = bridge.address();
if (!bridgeAddress || typeof bridgeAddress === 'string' || [3080, 3081, 7390, 8757].includes(bridgeAddress.port)) throw new Error('invalid synthetic bridge');
if (installedPlugin === null) process.env.DSH_LIVESTREAM_DOUYIN_BRIDGE_URL = `http://127.0.0.1:${bridgeAddress.port}`;
// FEAT-023：彩排旅程要一个真实的主播回合，因此这一档的模型按 anthropic-messages
// 回一段固定口播（模型本身仍是替身：它只证明回合链路，不证明真实模型的内容）。
const model = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (!rehearsalSession) { res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n'); return; }
  // 回话跟着这一轮的原文走：模拟观众问容量就答容量，开场就自我介绍——
  // 舞台上的字幕因此能证明是同一场里的那一句，而不是碰巧出现过的开场白。
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    const text = JSON.stringify(body.messages ?? []);
    const REHEARSAL_REPLY = text.includes('蓝杯容量多少')
      ? '蓝杯是三百毫升的，容量够一杯水。'
      : '大家好，我是大肥鱼，今天也在直播。';
    const frames = [
      { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: REHEARSAL_REPLY } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } },
      { type: 'message_stop' },
    ];
    res.end(frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''));
  });
});
await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
const modelAddress = model.address();
if (!modelAddress || typeof modelAddress === 'string' || [3080, 3081, 7390, 8757].includes(modelAddress.port)) throw new Error('invalid synthetic model');
const agentContext = new Context();
await agentContext.plugin(LlmRuntime);
await agentContext.plugin(LlmPiAi, { providers: { fixture: { api: 'anthropic-messages', baseURL: `http://127.0.0.1:${modelAddress.port}`, apiKeyEnv: 'DSH_WORKBENCH_FIXTURE_MODEL_KEY', cacheRetention: 'none', models: [{ id: 'model' }] } } });
await agentContext.plugin(SessionStore);
await agentContext.plugin(SessionProjectionRegistry);
await agentContext.plugin(SystemPrompt, { personaPrefix: '' });
await agentContext.plugin(ToolRuntime);
await agentContext.plugin({ inject: ['tools'], apply(owner) { owner.tools.setExecutor(new NativeToolExecutor.NativeToolExecutor(owner, () => 1)); } });
await agentContext.plugin(AgentRegistry);
await agentContext.plugin(AgentLoop, { agents: [] });
const client = join(root, `client-${port}.js`);
await build({ entryPoints: ['test/e2e-workbench/client.tsx'], outfile: client, bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic' });
const routes = new Map();
const disposers = [];
const index = await readFile(join(packageRoot, 'lib/index.js'), 'utf8');
const runtimeImports = [...index.matchAll(/import\s*\{([^}]+)\}\s*from\s*["'](\.\/chunks\/chunk-[^"']+)["']/g)].filter((match) => /\bshow\b/.test(match[1]));
if (runtimeImports.length !== 1) throw new Error('candidate shared runtime unavailable');
const runtime = await import(pathToFileURL(join(packageRoot, 'lib', runtimeImports[0][2])).href);
const agent = await import(pathToFileURL(join(packageRoot, 'lib/agent.js')).href);
await agentContext.plugin(agent);
const agents = new Map();
const nativeCreates = [];
let stageOutputs = 0;
disposers.push(runtime.show.stage.subscribe((event) => {
  if (event.type === 'say' || event.type === 'output') stageOutputs++;
}, false, 'owned-live-v1'));
const host = await import(pathToFileURL(join(packageRoot, 'lib/index.js')).href);
host.apply({
  effect(fn, label) {
    if (!['dsh-livestream credentials', 'state', 'settings', 'operations', 'stage-design', 'room control', 'dsh-livestream room control', 'dsh-livestream show', 'connect', 'disconnect', 'sessions', 'onair', 'offair', 'workbench', 'voice upload', 'voice preview', 'voice save', 'voice apply', 'voice remove', 'simulate', 'dsh-livestream stage server', 'local-stage'].includes(label)) return;
    const dispose = fn();
    if (typeof dispose === 'function') disposers.push(dispose);
    return dispose;
  },
  get(name) {
    if (name === 'credentials') return { resolve: async () => ({ value: '' }), set: async () => {} };
    if (name === 'workspaceRegistry') return { get: (id) => id === 'synthetic-workspace' ? { path: root, sessionIds: [] } : undefined };
    if (name === 'sessionController') return { create: async (request) => {
      nativeCreates.push({ sessionId: request.sessionId, agentPreset: request.agentPreset });
      const native = await agentContext.agentLoop.create(SessionId(String(request.sessionId)), { provider: 'fixture', model: 'model' }, { cwd: root });
      agents.set(String(request.sessionId), native);
      return { sessionId: request.sessionId, agentPreset: request.agentPreset };
    } };
    if (name === 'agents') return { get: (id) => agents.get(id) };
    if (name === 'workingDirectory') return { get: (session) => session?.header?.cwd ?? null };
    if (name === 'loader') return { entries: () => [][Symbol.iterator]() };
  },
  provide() {},
  connection: { fetch: { register(route) { routes.set(route.path, route.fetch); return () => {}; } } },
});
const audioResults = [];
const waitAudio = runtime.show.stage.waitAudio.bind(runtime.show.stage);
runtime.show.stage.waitAudio = (...args) => waitAudio(...args).then((result) => { audioResults.push(result); return result; });
const stateRoute = routes.get('/api/dsh-livestream/state');
let stageOrigin = '';
for (let i = 0; i < 150; i++) {
  const state = await (await stateRoute(new Request('http://127.0.0.1/'))).json();
  const stage = new URL(state.stageUrl);
  if (Number(stage.port) > 0) {
    if (stage.hostname !== '127.0.0.1' || [3080, 3081, 7390, 8757].includes(Number(stage.port))) throw new Error('invalid stage origin');
    stageOrigin = stage.origin;
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
}
if (!stageOrigin) throw new Error('stage startup timed out');
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    if (url.pathname === '/__test/window-game' && req.method === 'POST') { runtime.show.stage.broadcast({ type: 'game', source: { window: 'synthetic-test-window' } }); res.writeHead(204); return res.end(); }
    if (url.pathname === '/__test/url-game' && req.method === 'POST') { runtime.show.stage.broadcast({ type: 'game', source: { url: `${stageOrigin}/__test/game-page` } }); res.writeHead(204); return res.end(); }
    if (url.pathname === '/__test/media-play' && req.method === 'POST') { runtime.show.stage.broadcast({ type: 'media', action: 'play', id: 'fixture-video', title: '合成视频', up: 'fixture', src: `${stageOrigin}/__test/video.mp4`, from: 0, until: 30 }); res.writeHead(204); return res.end(); }
    if (url.pathname === '/__test/game-page') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<title>fixture game</title><body style="background:#233"><h1>fixture game</h1></body>'); }
    // 测试观测（第九批）：私有音色库满时清理历史批次共享名的遗留条目（视图只显 saved；
    // 草稿计入容量但不可见——清理后仍上传失败如实报错）。仅动指定名的条目，其他条目不动
    if (url.pathname === '/__test/voices-prune' && req.method === 'POST') {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const { name } = JSON.parse(Buffer.concat(chunks).toString());
      const workbenchRoute = routes.get('/api/dsh-livestream/workbench');
      const removeRoute = routes.get('/api/dsh-livestream/voices/remove');
      const removed = [];
      if (name && name !== 'synthetic') { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: '只允许清理历史 synthetic 命名条目' })); }
      if (workbenchRoute && removeRoute && name) {
        for (let attempt = 0; attempt < 40; attempt++) {
          const viewResponse = await workbenchRoute(new Request('http://127.0.0.1/api/dsh-livestream/workbench', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'prepare-voice' }) }));
          const view = await viewResponse.json();
          const match = (view?.workbench?.voices ?? []).find((entry) => entry.name === name);
          if (!match) break;
          const removeResponse = await removeRoute(new Request('http://127.0.0.1/api/dsh-livestream/voices/remove', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ voiceId: match.id }) }));
          const removeBody = await removeResponse.json().catch(() => null);
          if (!removeResponse.ok || removeBody?.ok !== true) break; // 响应核验失败：停止并如实登记已确认部分
          removed.push(match.id); // 已确认删除的 ID 才登记
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, removed }));
    }
    if (url.pathname === '/__test/video.mp4') { res.writeHead(404); return res.end(); }
    if (url.pathname === '/__test/media-stop' && req.method === 'POST') { runtime.show.stage.broadcast({ type: 'media', action: 'stop', id: 'fixture-video' }); res.writeHead(204); return res.end(); }
    if (url.pathname === '/__test/game-stop' && req.method === 'POST') { runtime.show.stage.broadcast({ type: 'game', source: null }); res.writeHead(204); return res.end(); }
    if (url.pathname === '/__test/stage-outputs') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ count: stageOutputs })); }
    if (url.pathname === '/__test/synthetic-bridge' && req.method === 'POST') {
      // T004：采集由连接动作按需启动——fixture 在重指向之前同样按需启动独占采集。
      try { await runtime.workbench.ensureCollector(); } catch { res.writeHead(409); return res.end(); }
      const slot = runtime.workbench.services?.collector;
      if (!slot || slot.state !== 'running') { res.writeHead(409); return res.end(); }
      slot.endpoint = `http://127.0.0.1:${bridgeAddress.port}`;
      return res.end('ok');
    }
    if (url.pathname === '/__test/say' && req.method === 'POST') {
      const result = await runtime.show.say('这是隔离试播的字幕与声音。', 'happy', AbortSignal.timeout(90000));
      res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ text: result, audioResults }));
    }
    // 舞台设计验证用合成发言事件：广播一条 10 秒的 say（无音频，按估计时长走），让正式舞台进入 speaking 状态
    if (url.pathname === '/__test/say-direct' && req.method === 'POST') { runtime.show.stage.broadcast({ type: 'say', id: 'fixture-say-direct', text: '舞台设计验证发言', mood: '', audio: null, estimateMs: 10000 }); res.writeHead(204); return res.end(); }
    if (url.pathname === '/__test/evidence') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ nativeCreates, audioResults, stageOutputs, live: runtime.show.status().live, watchers: runtime.show.stage.watchers })); }
    if (url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script src="/host.js"></script><script src="/client.js"></script>'); }
    if (url.pathname === '/host.js' || url.pathname === '/client.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end(await readFile(url.pathname === '/host.js' ? client : join(packageRoot, 'lib/client.js')));
    }
    if (url.pathname.endsWith('/events')) { res.writeHead(204); return res.end(); }
    const handler = routes.get(url.pathname);
    if (!handler) { res.writeHead(404); return res.end(); }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (url.pathname.includes('local-stage') && req.method === 'POST') console.error(`[fixture-proxy] POST ${url.pathname} body=${body.length}B`);
    const response = await handler(new Request(url, { method: req.method, headers: req.headers, ...(body.length ? { body } : {}) }));
    if (url.pathname.includes('local-stage') && req.method === 'POST') console.error(`[fixture-proxy] POST -> ${response.status}`);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) { console.error(`[fixture-proxy] handler error ${req.url}:`, error instanceof Error ? error.stack ?? error.message : error); res.writeHead(500); res.end(); }
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
let stopping;
async function close() {
  if (stopping) return stopping;
  stopping = (async () => {
    let failure;
    try {
      const stop = routes.get('/api/dsh-livestream/workbench');
      if (!stop) throw new Error('workbench cleanup route missing');
      const response = await stop(new Request(`http://127.0.0.1:${port}/api/dsh-livestream/workbench`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'stop-show' }) }));
      const body = await response.json();
      const services = Object.values(body.workbench?.services ?? {});
      const installedServicesStopped = services.length === 2 && services.every((service) => service.state === 'stopped');
      if (!response.ok || body.servicesStopped !== true || body.workbench?.operations?.length
        || ((installedPlugin !== null || runtime.workbench.installed) && !installedServicesStopped)) {
        throw new Error('fixture original operations not confirmed stopped');
      }
    } catch (error) { failure = error; }
    for (const dispose of disposers.reverse()) {
      try { await dispose(); } catch (error) { failure ??= error; }
    }
    try { for (const socket of sockets.clients) socket.terminate(); sockets.close(); bridge.close(); model.close(); await agentContext.fiber.dispose(); } catch (error) { failure ??= error; }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (failure) throw failure;
  })();
  return stopping;
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  // 注入行为（探针收尾矩阵）：IGNORE_TERM 忽略 SIGTERM 逼父进程升级 SIGKILL；
  // EXIT_CODE 令清理退出码非零（父探针须把子进程非零退出计作收尾失败）
  if (signal === 'SIGTERM' && process.env.DSH_FIXTURE_IGNORE_TERM === '1') return;
  void close().then(
    () => process.exit(Number(process.env.DSH_FIXTURE_EXIT_CODE ?? 0)),
    () => process.exit(Number(process.env.DSH_FIXTURE_EXIT_CODE ?? 1)),
  );
});
