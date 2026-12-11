import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * FEAT-023 T001 · AC-03：本机彩排场次里的匿名点播。
 *
 * 彩排是会话级的开始意图（DEC-003），不依赖 DSH_LIVESTREAM_LOCAL_REHEARSAL 部署标记。
 * 本用例覆盖：彩排宿主模式下视频工具组换成匿名组（不碰账号、不读登录态）、
 * 开关开启时按 REQ-026 的匿名路径取源并播放、关闭时取源与播放次数都是零。
 */

const BILIBILI_HOSTS = ['api.bilibili.com', 'b23.tv', 'api.live.bilibili.com'];
const CDN_URL = 'https://fixture.bilivideo.com/clip.mp4';

describe('rehearsal session anonymous on-demand (FEAT-023 T001 AC-03)', () => {
  let dir: string;
  let routes: Map<string, (request: Request) => Promise<Response> | Response>;
  let runtime: typeof import('../src/dsh/runtime');
  let agentModule: typeof import('../src/dsh/agent');
  const effects = new Map<string, () => unknown>();
  const tools = new Map<string, any>();
  const whens = new Map<string, any>();
  const disposers: Array<() => void> = [];
  const previous = { ...process.env };
  const requests: Array<{ url: string; cookie: string }> = [];
  const mediaEvents: Array<Record<string, unknown>> = [];

  const runEffects = (...labels: string[]): void => {
    for (const label of labels) {
      const effect = effects.get(label);
      if (!effect) throw new Error(`fixture 缺少效果：${label}`);
      const dispose = effect();
      if (typeof dispose === 'function') disposers.push(dispose);
    }
  };
  const ownLayer = () => ({ tools: new Map([...tools].map(([name, definition]) => [name, { definition }])) });

  const postJson = async (path: string, body: unknown) => {
    const handler = routes.get(`/api/dsh-livestream${path}`);
    if (!handler) throw new Error(`missing route ${path}`);
    const response = await handler(new Request(`http://127.0.0.1/api/dsh-livestream${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    return response.json() as Promise<Record<string, any>>;
  };

  const admitAgent = async (sessionId: string): Promise<any> => {
    const fixture: any = {
      session: { id: sessionId },
      ctx: { tools: { get: (name: string) => tools.get(name), layers: { global: { tools: new Map() }, chainLayers: () => [ownLayer()] } } },
    };
    // watcher=true：等价于独立舞台窗口已连上（点播需要舞台在场）
    const off = runtime.show.stage.subscribe((event: any) => { if (event.type === 'media') mediaEvents.push(event); }, true);
    disposers.push(off);
    // 走真实的 agent/created：会话归属、可信注册记录与工具身份核对都用它
    await agentModule.handleAgentCreated({ agent: fixture });
    return fixture;
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-rehearsal-video-session-'));
    await mkdir(join(dir, 'dsh-livestream'), { recursive: true });
    await writeFile(join(dir, 'dsh-livestream', 'settings.json'), JSON.stringify({ stagePort: 0 }));
    process.env.DSH_HOME = dir;
    process.env.DSH_LIVESTREAM_TTS_BACKEND = 'macos';
    delete process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL;

    const host = await import('../src/dsh/index');
    runtime = await import('../src/dsh/runtime');
    agentModule = await import('../src/dsh/agent');
    routes = new Map();
    host.apply({
      effect(effect: () => unknown, label?: string) {
        if (!label) return;
        const dispose = effect() as () => void | Promise<void>;
        disposers.push(() => { try { void dispose?.(); } catch { /* fixture teardown */ } });
      },
      provide() {},
      get(name: string) {
        if (name === 'workspaceRegistry') return { get: (id: string) => id === 'rehearsal-workspace' ? { path: dir, sessionIds: [] } : undefined };
        if (name === 'sessionController') return { create: async (request: { sessionId: string; agentPreset: string }) => ({ sessionId: request.sessionId, agentPreset: request.agentPreset }) };
        return undefined;
      },
      connection: { fetch: { register(route: { path: string; fetch: (request: Request) => Response | Promise<Response> }) { routes.set(route.path, route.fetch); return () => {}; } } },
    });
    agentModule.apply({
      effect(fn: () => unknown, label?: string) { effects.set(label ?? '', fn); },
      on() { return undefined; },
      get(name: string) { return name === 'agents' ? { get: () => undefined } : undefined; },
      tools: { register(tool: any, options?: any) {
        tools.set(tool.name, tool);
        if (options?.when) whens.set(tool.name, options.when);
        return () => { if (tools.get(tool.name) === tool) tools.delete(tool.name); whens.delete(tool.name); };
      } },
    } as never);
    runEffects('dsh-livestream video tools', 'send_dm tool', 'like tool', 'view_profile tool');
  });

  afterAll(async () => {
    for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* fixture teardown */ } }
    vi.restoreAllMocks();
    process.env = previous;
    await rm(dir, { recursive: true, force: true });
  });

  it('swaps the video tool group to the anonymous one for the rehearsal session and honours the switch', async () => {
    // Each formal registration has a per-turn SDK admission predicate.
    for (const name of ['send_dm', 'like', 'view_profile', 'watch_video']) expect(whens.get(name)).toBeTypeOf('function');
    // 正式部署（B 站平台）：视频工具组是账号组，另有正式 B 站账号工具
    expect(tools.has('search_videos')).toBe(true);
    expect(tools.has('watch_video')).toBe(true);
    expect(String(tools.get('search_videos')?.description)).toContain('搜 B 站视频');

    // 本机彩排：准备 → 会话 → 开播（准备身份与旧回执隔离照旧生效）
    const started = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    expect(started.ok, JSON.stringify(started)).toBe(true);
    const session = await postJson('/sessions', { operationId: started.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' });
    expect(session.ok, JSON.stringify(session)).toBe(true);
    const onair = await postJson('/onair', { sessionId: session.sessionId, intent: 'rehearsal' });
    expect(onair.ok, JSON.stringify(onair)).toBe(true);
    expect(runtime.show.isRehearsal).toBe(true);

    // 彩排宿主模式：账号组整组换成匿名组
    expect(String(tools.get('search_videos')?.description)).toContain('匿名搜索 B 站公开视频');
    expect(tools.has('watch_video')).toBe(false);

    const agentFixture = await admitAgent(session.sessionId);
    const signal = new AbortController().signal;
    for (const name of ['send_dm', 'like', 'view_profile']) {
      expect(await whens.get(name)({ agent: agentFixture, signal })).toBe(false);
      expect(await tools.get(name).execute({}, { agent: agentFixture, signal })).toContain('彩排');
    }

    // 开关关闭：工具不可见，取源与播放次数都是零
    runtime.updateSettings({ rehearsalVideoEnabled: false });
    expect(await whens.get('search_videos')({ agent: agentFixture, signal })).toBe(false);
    expect(await whens.get('play_video')({ agent: agentFixture, signal })).toBe(false);

    // 开关开启：按 REQ-026 的匿名路径取源（零登录凭据）并在舞台播放
    runtime.updateSettings({ rehearsalVideoEnabled: true });
    expect(await whens.get('search_videos')({ agent: agentFixture, signal })).toBe(true);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const cookie = String(new Headers(init?.headers).get('cookie') ?? '');
      if (BILIBILI_HOSTS.includes(url.hostname)) {
        requests.push({ url: `${url.pathname}${url.search}`, cookie });
        if (url.pathname === '/x/frontend/finger/spi') return Response.json({ code: 0, data: { b_3: 'fixture' } });
        if (url.pathname === '/x/web-interface/nav') return Response.json({ code: 0, data: { isLogin: false, wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/a.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/b.png' } } });
        if (url.pathname === '/x/web-interface/view') return Response.json({ code: 0, data: {
          bvid: 'BV1rP411P7S6', aid: 123, title: '彩排点播样本', owner: { mid: 42, name: '样本UP' },
          pubdate: 1700000000, duration: 90, desc: '样本简介', stat: { view: 10, like: 2, coin: 1, favorite: 1, danmaku: 3, reply: 4 }, pages: [{ cid: 777, page: 1, title: '正片', duration: 90 }],
        } });
        if (url.pathname === '/x/web-interface/wbi/search/type') return Response.json({ code: 0, data: { result: [] } });
        if (url.pathname === '/x/player/wbi/playurl') return Response.json({ code: 0, data: { durl: [{ url: CDN_URL, backup_url: [] }] } });
        return Response.json({ code: -400, message: 'fixture' });
      }
      if (String(input) === CDN_URL) return new Response('abc', { status: 200 });
      return Response.json({ code: -400, message: 'fixture' });
    });
    try {
      const searched = await tools.get('search_videos').execute({ query: '彩排样本' }, { agent: agentFixture, signal });
      // 匿名搜索按 REQ-026 的判据如实反馈（没有结果就说没有，并请观众给 BV 号或链接）
      expect(searched).toContain('没搜到');
      // 匿名取源：不带任何登录 Cookie（只可能有匿名指纹 buvid3）
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((entry) => !/SESSDATA|DedeUserID/i.test(entry.cookie))).toBe(true);

      // 真实播放流程：舞台发布 media/play，舞台回报 playing 之后工具才确认
      const pending = tools.get('play_video').execute({ video: 'BV1rP411P7S6' }, { agent: agentFixture, signal });
      await vi.waitFor(() => expect(mediaEvents.filter((event) => event.action === 'play')).toHaveLength(1));
      const play = mediaEvents.find((event) => event.action === 'play')!;
      expect(play.id).toBeTruthy();
      expect(play.from).toBe(0);
      expect(play.until).toBe(90);
      runtime.show.player.report(play.id as string, 'playing', 2);
      const played = await pending;
      expect(played).toContain('彩排点播样本');
      expect(requests.some((entry) => entry.url.startsWith('/x/player/wbi/playurl'))).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });
  it('does not authorize a denied rehearsal signal when the session ID is reused in a formal show', async () => {
    runtime.setRehearsalHost(true);
    runtime.show.goLive('reused-session', undefined, undefined, { rehearsal: true });
    const old = await admitAgent('reused-session');
    const signal = new AbortController().signal;
    expect(await whens.get('like')({ agent: old, signal })).toBe(false);
    runtime.setRehearsalHost(false);
    runtime.show.goLive('replacement-session');
    runtime.show.goLive('reused-session');
    expect(await whens.get('like')({ agent: old, signal })).toBe(false);
    expect(await tools.get('like').execute({ comment: 'fixture' }, { agent: old, signal })).toContain('不能使用');
    expect(await whens.get('like')({ agent: old, signal: new AbortController().signal })).toBe(true);
  });

  it('restores formal tools for the current authorized session and rejects old turns', async () => {
    runtime.setRehearsalHost(false);
    runtime.show.goLive('formal-session');
    const current = await admitAgent('formal-session');
    const signal = new AbortController().signal;
    const like = tools.get('like');
    const calls = vi.spyOn(runtime.social, 'likeComment').mockResolvedValue('fixture');
    expect(await whens.get('like')({ agent: current, signal })).toBe(true);
    expect(await like.execute({ comment: 'fixture-comment' }, { agent: current, signal })).toBe('fixture');
    expect(calls).toHaveBeenCalledTimes(1);
    const other = await admitAgent('other-session');
    expect(await whens.get('like')({ agent: other, signal: new AbortController().signal })).toBe(false);
    runtime.show.goLive('another-session');
    runtime.show.goLive('formal-session');
    expect(await whens.get('like')({ agent: current, signal })).toBe(false);
    expect(await like.execute({ comment: 'fixture-comment' }, { agent: current, signal })).toContain('不能使用');
    expect(calls).toHaveBeenCalledTimes(1);
    calls.mockRestore();
  });

});
