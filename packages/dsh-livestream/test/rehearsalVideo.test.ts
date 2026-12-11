import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * FEAT-022：本机彩排的匿名 B 站视频点播（默认关、只在未开播时改）。
 *
 * 覆盖 REQ-026 的 AC-01（配置与关闭）、AC-02 的非浏览器内核（真实工具流 → 真实 Show/Player
 * 发布 media/play、匿名客户端零登录 Cookie）、AC-03（失败、换场、迟到结果）和 AC-04 的
 * 会话级提示契约（同一人设上的当轮工具说明）。真实浏览器 <video> 播放回执由
 * test/e2e-rehearsal-video 的浏览器旅程取证。
 */

const BILIBILI_HOSTS = ['api.bilibili.com', 'b23.tv', 'api.live.bilibili.com'];
const CDN_URL = 'https://fixture.bilivideo.com/clip.mp4';

/** 模拟 B 站的匿名握手、元数据与取源；记录每个请求的 Cookie 以证明零登录凭据。 */
function bilibiliFixture() {
  const requests: Array<{ url: string; cookie: string }> = [];
  let playUrlReachable = true;
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  return {
    requests,
    setPlayUrlReachable(value: boolean): void { playUrlReachable = value; },
    install(): () => void {
      const original = globalThis.fetch;
      const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        const cookie = String(new Headers(init?.headers).get('cookie') ?? '');
        if (BILIBILI_HOSTS.includes(url.hostname)) {
          requests.push({ url: `${url.pathname}${url.search}`, cookie });
        } else if (String(input) === CDN_URL) {
          // 取源探测落在测试假 CDN 上；单独记录（不计入 B 站请求）
          requests.push({ url: '[cdn]probe', cookie: '' });
          const range = String(new Headers(init?.headers).get('range') ?? '');
          if (!playUrlReachable) return new Response('not found', { status: 404 });
          return new Response(range ? 'ab' : 'abc', { status: range ? 206 : 200 });
        }
        if (url.hostname !== 'api.bilibili.com') return json({ code: -400, message: 'fixture' });
        if (url.pathname === '/x/frontend/finger/spi') return json({ code: 0, data: { b_3: 'fixture-buvid3' } });
        if (url.pathname === '/x/web-interface/nav') {
          return json({ code: -101, message: '账号未登录', data: { isLogin: false, wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/aaaa.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/bbbb.png' } } });
        }
        if (url.pathname === '/x/web-interface/view') {
          return json({ code: 0, data: {
            bvid: 'BV1rP411P7S6', aid: 123, title: '彩排点播样本', owner: { mid: 42, name: '样本UP' },
            pubdate: 1700000000, duration: 90, desc: '样本简介',
            stat: { view: 10, like: 2, coin: 1, favorite: 1, danmaku: 3, reply: 4 },
            pages: [{ cid: 777, page: 1, title: '正片', duration: 90 }],
          } });
        }
        if (url.pathname === '/x/tag/archive/tags') return json({ code: 0, data: [] });
        if (url.pathname === '/x/web-interface/wbi/search/type') return json({ code: 0, data: { result: [] } });
        if (url.pathname === '/x/player/wbi/playurl') {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return json({ code: 0, data: { durl: [{ url: CDN_URL, backup_url: [] }] } });
        }
        return json({ code: -400, message: 'fixture' });
      });
      return () => { fetch.mockRestore(); };
    },
  };
}

describe('rehearsal anonymous bilibili video request (FEAT-022)', () => {
  let dir: string;
  let routes: Map<string, (request: Request) => Promise<Response> | Response>;
  let runtime: typeof import('../src/dsh/runtime');
  let agent: typeof import('../src/dsh/agent');
  const effects = new Map<string, () => unknown>();
  const tools = new Map<string, any>();
  const whens = new Map<string, any>();
  const disposers: Array<() => void> = [];
  const agentsMap = new Map<string, { followup: ReturnType<typeof vi.fn> }>();
  const previous = { ...process.env };
  const bilibili = bilibiliFixture();
  const SESSION = 'legacy-rehearsal-1';
  let agentCtx: {
    effect: (fn: () => unknown, label?: string) => unknown;
    on: (event: string, listener: (payload: any) => Promise<unknown>) => (() => void) | undefined;
    get: (name: string) => unknown;
    tools: { register: (tool: any, options?: any) => () => void };
  };

  const runEffects = (...labels: string[]): void => {
    for (const label of labels) {
      const effect = effects.get(label);
      if (!effect) throw new Error(`fixture 缺少效果：${label}`);
      const dispose = effect();
      if (typeof dispose === 'function') disposers.push(dispose);
    }
  };

  /** 本实例注册层 shim：真实宿主的 tools.layers 最小形状（global + agent 自身链层）。 */
  const ownLayer = () => ({ tools: new Map([...tools].map(([name, definition]) => [name, { definition }])) });

  /** 把一个非受管（legacy）会话登记进「最近 apply 的实例」：工具 when 与执行复核都以它为准。 */
  const admitLegacyAgent = async (sessionId = SESSION): Promise<{ session: { id: string }; ctx: Record<string, unknown> }> => {
    const agentFixture: any = {
      session: { id: sessionId },
      ctx: { tools: { get: (name: string) => tools.get(name), layers: { global: { tools: new Map() }, chainLayers: () => [ownLayer()] } } },
    };
    await agent.handleAgentCreated({ agent: agentFixture });
    return agentFixture as never;
  };

  const holdShow = (): (() => void) => {
    const show = runtime.show as unknown as { director: unknown };
    show.director = {};
    return () => { show.director = null; };
  };

  const post = async (data: unknown): Promise<Response> =>
    routes.get('/api/dsh-livestream/settings')!(new Request('http://localhost/', { method: 'POST', body: JSON.stringify(data) }));

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-rehearsal-video-'));
    await mkdir(join(dir, 'dsh-livestream'), { recursive: true });
    await writeFile(join(dir, 'dsh-livestream', 'settings.json'), JSON.stringify({ stagePort: 0 }));
    process.env.DSH_HOME = dir;
    process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL = '1';
    const host = await import('../src/dsh/index');
    runtime = await import('../src/dsh/runtime');
    agent = await import('../src/dsh/agent');
    routes = new Map();
    agentCtx = {
      effect(fn: () => unknown, label?: string) { effects.set(label ?? '', fn); },
      on() { return undefined; },
      get(name: string) { return name === 'agents' ? { get: (id: string) => agentsMap.get(id) } : undefined; },
      tools: { register(tool: any, options?: any) {
        tools.set(tool.name, tool);
        if (options?.when) whens.set(tool.name, options.when);
        return () => { if (tools.get(tool.name) === tool) tools.delete(tool.name); whens.delete(tool.name); };
      } },
    };
    host.apply({
      effect(effect: () => unknown, label?: string) {
        if (['state', 'settings', 'simulate'].includes(label ?? '')) effect();
      },
      provide() {},
      connection: { fetch: { register(route: { path: string; fetch: (request: Request) => Promise<Response> | Response }) { routes.set(route.path, route.fetch); return () => {}; } } },
    });
    agent.apply(agentCtx as never);
    runEffects('dsh-livestream rehearsal video tools', 'weather query tool', 'public_search query tool', 'show_stats tool');
  });

  afterAll(async () => {
    for (const dispose of disposers.reverse()) dispose();
    runtime.show.dispose();
    process.env = previous;
    await rm(dir, { recursive: true, force: true });
  });

  /** 每个测试自带的舞台事件记录（订阅者是 watcher，测试结束必须退订，避免污染无 watcher 用例）。 */
  const recordStage = () => {
    const events: any[] = [];
    const off = runtime.show.stage.subscribe((event) => events.push(event), true);
    return { events, off };
  };

  it('retires a pending fingerprint on direct replacement and allows the new show to search', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: true });
    const oldAgent = await admitLegacyAgent();
    const releaseShow = holdShow();
    runtime.show.goLive(SESSION);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const paths: string[] = [];
    let first = true;
    let oldSignal: AbortSignal | null = null;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      if (path.endsWith('/spi')) {
        if (first) { first = false; oldSignal = init?.signal as AbortSignal; await held; }
        return Response.json({ data: { b_3: 'fixture' } });
      }
      if (path.endsWith('/nav')) return Response.json({ data: { wbi_img: { img_url: 'https://i.hdslb.com/a.png', sub_url: 'https://i.hdslb.com/b.png' } } });
      return Response.json({ code: 0, data: { result: [] } });
    });
    try {
      const old = tools.get('search_videos').execute({ query: '旧场' }, { agent: oldAgent, signal: new AbortController().signal });
      await vi.waitFor(() => expect(paths).toEqual(['/x/frontend/finger/spi']));
      runtime.show.goLive('replacement');
      expect(oldSignal?.aborted).toBe(true);
      const newAgent = await admitLegacyAgent('replacement');
      const next = await tools.get('search_videos').execute({ query: '新场' }, { agent: newAgent, signal: new AbortController().signal });
      expect(next).toContain('没搜到');
      release();
      expect(await old).toContain('本场已经结束或更换了会话');
      expect(paths.filter((path) => path.endsWith('/spi'))).toHaveLength(2);
      expect(paths.filter((path) => path.endsWith('/nav'))).toHaveLength(1);
      expect(paths.filter((path) => path.endsWith('/type'))).toHaveLength(1);
    } finally {
      release();
      fetch.mockRestore();
      runtime.show.endLiveImmediately();
      releaseShow();
      runtime.updateSettings({ rehearsalVideoEnabled: false });
    }
  });

  it('AC-01: ships the switch default-off, persisted and readable back through the owner route', async () => {
    expect(runtime.settings.rehearsalVideoEnabled).toBe(false);
    const saved = JSON.parse(await readFile(join(dir, 'dsh-livestream', 'settings.json'), 'utf8')) as { rehearsalVideoEnabled?: unknown };
    expect(saved.rehearsalVideoEnabled).toBe(false);
    const response = await post({ rehearsalVideoEnabled: true });
    expect(response.status).toBe(200);
    expect(runtime.settings.rehearsalVideoEnabled).toBe(true);
    const state = await (await routes.get('/api/dsh-livestream/state')!(new Request('http://localhost/'))).json();
    expect(state.settings.rehearsalVideoEnabled).toBe(true);
    const persisted = JSON.parse(await readFile(join(dir, 'dsh-livestream', 'settings.json'), 'utf8')) as { rehearsalVideoEnabled?: unknown };
    expect(persisted.rehearsalVideoEnabled).toBe(true);
    const restored = await post({ rehearsalVideoEnabled: false });
    expect(restored.status).toBe(200);
    expect(runtime.settings.rehearsalVideoEnabled).toBe(false);
  });

  it('AC-01: rejects non-boolean values without touching the saved settings', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: false });
    for (const value of [1, 'yes', null]) {
      const response = await post({ rehearsalVideoEnabled: value });
      expect(response.status).toBe(400);
      expect(runtime.settings.rehearsalVideoEnabled).toBe(false);
    }
    const saved = JSON.parse(await readFile(join(dir, 'dsh-livestream', 'settings.json'), 'utf8')) as { rehearsalVideoEnabled?: unknown };
    expect(saved.rehearsalVideoEnabled).toBe(false);
  });

  it('AC-01: refuses a substantive change during a show with 409 and keeps the whole update unsaved', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: false });
    const releaseShow = holdShow();
    runtime.show.goLive(SESSION);
    expect(runtime.show.isOnAir).toBe(true);
    const rejected = await post({ rehearsalVideoEnabled: true });
    expect(rejected.status).toBe(409);
    expect(runtime.settings.rehearsalVideoEnabled).toBe(false);
    const persisted = JSON.parse(await readFile(join(dir, 'dsh-livestream', 'settings.json'), 'utf8')) as { rehearsalVideoEnabled?: unknown };
    expect(persisted.rehearsalVideoEnabled).toBe(false);
    // 同值幂等保存不受影响
    const idempotent = await post({ rehearsalVideoEnabled: false });
    expect(idempotent.status).toBe(200);
    runtime.show.endLiveImmediately();
    releaseShow();
    expect(runtime.show.isOnAir).toBe(false);
    const afterShow = await post({ rehearsalVideoEnabled: true });
    expect(afterShow.status).toBe(200);
    runtime.updateSettings({ rehearsalVideoEnabled: false });
  });

  it('AC-01: keeps the media tools registered but invisible while the switch is off', async () => {
    expect([...tools.keys()].toSorted()).toEqual(['play_video', 'public_search', 'search_videos', 'show_stats', 'stop_video', 'weather_lookup']);
    const signal = new AbortController().signal;
    for (const name of ['search_videos', 'play_video', 'stop_video']) {
      expect(await whens.get(name)({ agent: { session: { id: SESSION } }, signal })).toBe(false);
      expect(await whens.get(name)({ agent: undefined, signal })).toBe(false);
    }
    expect(whens.get('play_video')({ agent: { session: { id: SESSION } } })).toBe(false);
  });

  it('AC-01: the off prompt says the request is not enabled and never advertises the media tools', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: false });
    const followup = vi.fn(async () => undefined);
    agentsMap.set(SESSION, { followup });
    expect(await runtime.hooks.push(SESSION, '模拟观众想看点播')).toBe(true);
    const message = followup.mock.calls.at(-1)?.[0];
    const text = message.content[0].text;
    expect(text).toContain('本场未开启 B 站视频点播');
    expect(text).not.toContain('search_videos');
    expect(text).toContain('模拟观众想看点播');
    agentsMap.delete(SESSION);
  });

  it('AC-02: the on prompt states the anonymous capability with the BV/link fallback on both prompt branches', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: true });
    const liveAgent = await admitLegacyAgent();
    (liveAgent as any).followup = vi.fn(async () => undefined);
    agentsMap.set(SESSION, liveAgent as never);
    const releaseShow = holdShow();
    runtime.show.goLive(SESSION);
    try {
      // 本机彩排（B 站平台选择）分支：可信活动会话才宣称开启
      expect(await runtime.hooks.push(SESSION, '点播一个视频')).toBe(true);
      let text = (liveAgent as any).followup.mock.calls.at(-1)?.[0].content[0].text as string;
      expect(text).toContain('本场开启了 B 站视频点播');
      expect(text).toContain('search_videos');
      expect(text).toContain('play_video');
      expect(text).toContain('stop_video');
      expect(text).toContain('匿名搜索可能没有结果或暂不可用');
      expect(text).toContain('BV');
      // 保存抖音平台时依然是本机彩排，并使用相同的可信能力说明
      runtime.updateSettings({ livePlatform: 'douyin', douyinRoomId: '123' });
      expect(await runtime.hooks.push(SESSION, '点播一个视频')).toBe(true);
      text = (liveAgent as any).followup.mock.calls.at(-1)?.[0].content[0].text as string;
      expect(text).toContain('本机彩排');
      expect(text).toContain('没有真实平台房间');
      expect(text).not.toContain('抖音只读接入 / 本地舞台');
      expect(text).toContain('本场开启了 B 站视频点播');
      expect(text).not.toContain('不使用 B 站、');
      expect(text).not.toContain('社交、视频');
      expect(text.includes('本场未开启 B 站视频点播')).toBe(false);
    } finally {
      runtime.updateSettings({ livePlatform: 'bilibili', douyinRoomId: '' });
      runtime.show.endLiveImmediately();
      releaseShow();
      agentsMap.delete(SESSION);
      runtime.updateSettings({ rehearsalVideoEnabled: false });
    }
  });

  it('AC-06: with the switch on, an unadmitted session prompt still says the capability is off', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: true });
    const followup = vi.fn(async () => undefined);
    // 没有 ctx、没有绑定记录：身份链不可核实 → 提示必须按关闭处理（fail-closed）
    agentsMap.set(SESSION, { followup });
    try {
      expect(await runtime.hooks.push(SESSION, '点播一个视频')).toBe(true);
      const text = followup.mock.calls.at(-1)?.[0].content[0].text as string;
      expect(text).toContain('本场未开启 B 站视频点播');
      expect(text).not.toContain('search_videos');
    } finally {
      agentsMap.delete(SESSION);
      runtime.updateSettings({ rehearsalVideoEnabled: false });
    }
  });

  it('AC-06: a replaced trusted definition hides the tools and the event prompt says the capability is off', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: true });
    const liveAgent = await admitLegacyAgent();
    (liveAgent as any).followup = vi.fn(async () => undefined);
    agentsMap.set(SESSION, liveAgent as never);
    const releaseShow = holdShow();
    runtime.show.goLive(SESSION);
    const original = tools.get('play_video');
    try {
      const signal = new AbortController().signal;
      expect(await whens.get('play_video')({ agent: liveAgent, signal })).toBe(true);
      // 同名替换：SDK 解析链上最近的 definition 不再是本实例登记的那一份
      tools.set('play_video', { name: 'play_video', execute: async () => 'replacement' });
      expect(await whens.get('play_video')({ agent: liveAgent, signal })).toBe(false);
      await runtime.hooks.push(SESSION, '观众请求点播');
      const text = (liveAgent as any).followup.mock.calls.at(-1)?.[0].content[0].text as string;
      expect(text).toContain('本场未开启 B 站视频点播');
      expect(text.includes('本场开启了')).toBe(false);
    } finally {
      tools.set('play_video', original);
      agentsMap.delete(SESSION);
      runtime.show.endLiveImmediately();
      releaseShow();
      runtime.updateSettings({ rehearsalVideoEnabled: false });
    }
  });

  it('AC-02: admits the anonymous media tools only for the on-air live session of this instance', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: true });
    const liveAgent = await admitLegacyAgent();
    const stranger = { session: { id: SESSION }, ctx: {} };
    const signal = new AbortController().signal;
    for (const name of ['search_videos', 'play_video', 'stop_video']) {
      expect(await whens.get(name)({ agent: liveAgent, signal })).toBe(false); // 未开播
    }
    const releaseShow = holdShow();
    runtime.show.goLive(SESSION);
    try {
      for (const name of ['search_videos', 'play_video', 'stop_video']) {
        expect(await whens.get(name)({ agent: liveAgent, signal })).toBe(true);
        expect(await whens.get(name)({ agent: stranger, signal })).toBe(false);
        expect(await whens.get(name)({ agent: liveAgent, signal: AbortSignal.abort() })).toBe(false);
      }
    } finally {
      runtime.show.endLiveImmediately();
      releaseShow();
    }
    runtime.updateSettings({ rehearsalVideoEnabled: false });
  });

  it('AC-02: search reports honest empty and unavailable outcomes without login cookies', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: true });
    const liveAgent = await admitLegacyAgent();
    const releaseShow = holdShow();
    runtime.show.goLive(SESSION);
    const restore = bilibili.install();
    try {
      const exec = { agent: liveAgent, signal: new AbortController().signal };
      // 匿名搜索：关键词无候选是真实结局之一（基线证据），反馈必须支持 BV/链接
      const empty = await tools.get('search_videos').execute({ query: '彩排没有的词' }, exec);
      expect(empty).toContain('没搜到');
      expect(empty).toContain('BV');
      const original = globalThis.fetch;
      globalThis.fetch = async () => new Response('rate limited', { status: 412 });
      let unavailable: string;
      try {
        unavailable = await tools.get('search_videos').execute({ query: '限流关键词' }, exec);
      } finally { globalThis.fetch = original; }
      expect(unavailable).toContain('不可用');
      expect(unavailable).toContain('BV');
      const siteRequests = bilibili.requests.filter((request) => request.url.startsWith('/x/'));
      expect(siteRequests.every((request) => !/SESSDATA|DedeUserID/i.test(request.cookie))).toBe(true);
      // 匿名搜索有结果 → 候选带 BV 号呈现，可直接 play_video
      const hitFetch = globalThis.fetch;
      globalThis.fetch = async (input: any, init: any) => {
        const url = new URL(String(input));
        if (url.hostname === 'api.bilibili.com' && url.pathname === '/x/web-interface/wbi/search/type') {
          return Response.json({ code: 0, data: { result: [{
            bvid: 'BV1xx411c7mD', title: '带结果样本', author: '结果UP', duration: '3:15',
            play: 12345, description: '-', tag: '样本', typename: '科教',
          }] } });
        }
        return original(input, init);
      };
      try {
        const hits = await tools.get('search_videos').execute({ query: '有结果的词' }, exec);
        expect(hits).toContain('BV1xx411c7mD');
        expect(hits).toContain('带结果样本');
        expect(hits).toContain('play_video');
      } finally { globalThis.fetch = hitFetch; }
    } finally {
      restore();
      runtime.show.endLiveImmediately();
      releaseShow();
      runtime.updateSettings({ rehearsalVideoEnabled: false });
    }
  });

  it('AC-02: play_video runs the real tool flow, publishes media/play once and honors the stage receipt', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: true });
    const liveAgent = await admitLegacyAgent();
    const releaseShow = holdShow();
    runtime.show.goLive(SESSION);
    const stage = recordStage();
    const restore = bilibili.install();
    try {
      const exec = { agent: liveAgent, signal: new AbortController().signal };
      const pending = tools.get('play_video').execute({ video: 'BV1rP411P7S6' }, exec);
      await vi.waitFor(() => expect(stage.events.filter((event) => event.type === 'media' && event.action === 'play')).toHaveLength(1));
      const play = stage.events.find((event) => event.type === 'media' && event.action === 'play');
      expect(play.id).toBeTruthy();
      expect(play.from).toBe(0);
      expect(play.until).toBe(90);
      expect(String(play.src)).toContain('/video?id=');
      // 真实 Player 回执路径（舞台服务器 /media 的运行时落点；浏览器旅程覆盖 HTTP 面）：playing → 工具结果确认已开始
      runtime.show.player.report(play.id, 'playing', 2);
      const result = await pending;
      expect(result).toContain('舞台上已经在放「彩排点播样本」');
      // 匿名客户端证据：B 站请求只带匿名 buvid3，不带登录 Cookie；取源探测落在假 CDN
      const siteRequests = bilibili.requests.filter((request) => request.url.startsWith('/x/'));
      expect(siteRequests.length).toBeGreaterThanOrEqual(3); // view、tag、playurl
      expect(siteRequests.every((request) => !/SESSDATA|DedeUserID/i.test(request.cookie))).toBe(true);
      expect(siteRequests.some((request) => request.url.startsWith('/x/player/wbi/playurl'))).toBe(true);
      const cdn = bilibili.requests.filter((request) => request.url.startsWith('[cdn]'));
      expect(cdn.length).toBeGreaterThanOrEqual(1);
      // 停止走既有 stop_video 契约
      const stopped = await tools.get('stop_video').execute({}, exec);
      expect(stopped).toContain('停了「彩排点播样本」');
      expect(stage.events.filter((event) => event.type === 'media' && event.action === 'stop').length).toBeGreaterThanOrEqual(1);
    } finally {
      restore();
      stage.off();
      runtime.show.endLiveImmediately();
      releaseShow();
      runtime.updateSettings({ rehearsalVideoEnabled: false });
    }
  }, 20000);

  it('reports signing failures honestly, recovers, and rejects failures from the retired session', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: true });
    const liveAgent = await admitLegacyAgent();
    const releaseShow = holdShow();
    runtime.show.goLive(SESSION);
    const stage = recordStage();
    const exec = { agent: liveAgent, signal: new AbortController().signal };
    const search = vi.spyOn(runtime.anonymousVideos, 'search').mockRejectedValueOnce(new Error('nav failed')).mockResolvedValueOnce({ hits: [] });
    const info = vi.spyOn(runtime.anonymousVideos, 'info').mockResolvedValue({
      bvid: 'BV1rP411P7S6', aid: 1, title: '样本', up: { mid: '1', name: 'UP' }, pubdate: 0, durationSec: 10,
      stat: { views: 0, likes: 0, coins: 0, favorites: 0, danmaku: 0, replies: 0 }, desc: '', tags: [], parts: [{ cid: 1, page: 1, title: 'P1', durationSec: 10 }],
    });
    const playUrl = vi.spyOn(runtime.anonymousVideos, 'playUrl').mockRejectedValueOnce(new Error('nav failed'));
    try {
      expect(await tools.get('search_videos').execute({ query: '猫' }, exec)).toContain('匿名搜索现在不可用');
      expect(await tools.get('search_videos').execute({ query: '猫' }, exec)).toContain('没搜到');
      expect(await tools.get('play_video').execute({ video: 'BV1rP411P7S6' }, exec)).toContain('匿名放不了');
      let reject!: (reason: Error) => void;
      search.mockImplementationOnce(() => new Promise((_resolve, rejectPromise) => { reject = rejectPromise; }));
      const pending = tools.get('search_videos').execute({ query: '猫' }, exec);
      await vi.waitFor(() => expect(reject).toBeTypeOf('function'));
      runtime.show.goLive('replacement');
      reject(new Error('late nav failure'));
      expect(await pending).toContain('本场已经结束或更换了会话');
      expect(stage.events.filter((event) => event.type === 'media' && event.action === 'play')).toHaveLength(0);
    } finally {
      search.mockRestore(); info.mockRestore(); playUrl.mockRestore(); stage.off();
      runtime.show.endLiveImmediately(); releaseShow(); runtime.updateSettings({ rehearsalVideoEnabled: false });
    }
  });

  it('AC-02: rejects callers that are not the admitted live agent before any network or stage publish', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: true });
    const liveAgent = await admitLegacyAgent();
    const releaseShow = holdShow();
    runtime.show.goLive(SESSION);
    const stage = recordStage();
    const restore = bilibili.install();
    try {
      const before = bilibili.requests.length;
      const stranger = { session: { id: SESSION }, ctx: {} };
      const result = await tools.get('play_video').execute({ video: 'BV1rP411P7S6' }, { agent: stranger, signal: new AbortController().signal });
      expect(result).toContain('本场未开启视频点播');
      expect(bilibili.requests.length).toBe(before);
      expect(stage.events.filter((event) => event.type === 'media' && event.action === 'play')).toHaveLength(0);
    } finally {
      restore();
      stage.off();
      runtime.show.endLiveImmediately();
      releaseShow();
      runtime.updateSettings({ rehearsalVideoEnabled: false });
    }
  });

  it('AC-03: reports the honest unplayable and unrecognized outcomes and never publishes media/play', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: true });
    const liveAgent = await admitLegacyAgent();
    const releaseShow = holdShow();
    runtime.show.goLive(SESSION);
    const stage = recordStage();
    const restore = bilibili.install();
    try {
      bilibili.setPlayUrlReachable(false);
      const exec = { agent: liveAgent, signal: new AbortController().signal };
      const result = await tools.get('play_video').execute({ video: 'BV1rP411P7S6' }, exec);
      expect(result).toContain('匿名放不了');
      expect(stage.events.filter((event) => event.type === 'media' && event.action === 'play')).toHaveLength(0);
      bilibili.setPlayUrlReachable(true);
      const recognized = await tools.get('play_video').execute({ video: '不是视频' }, exec);
      expect(recognized).toContain('没认出');
      expect(stage.events.filter((event) => event.type === 'media' && event.action === 'play')).toHaveLength(0);
    } finally {
      restore();
      stage.off();
      runtime.show.endLiveImmediately();
      releaseShow();
      runtime.updateSettings({ rehearsalVideoEnabled: false });
    }
  }, 20000);

  it('AC-03: with the stage closed the tool asks for the stage first and publishes nothing', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: true });
    const liveAgent = await admitLegacyAgent();
    const releaseShow = holdShow();
    runtime.show.goLive(SESSION);
    const stage = recordStage();
    const restore = bilibili.install();
    try {
      stage.off(); // 没有任何出声的舞台页
      const exec = { agent: liveAgent, signal: new AbortController().signal };
      const result = await tools.get('play_video').execute({ video: 'BV1rP411P7S6' }, exec);
      expect(result).toContain('独立舞台');
      expect(stage.events.filter((event) => event.type === 'media' && event.action === 'play')).toHaveLength(0);
    } finally {
      restore();
      runtime.show.endLiveImmediately();
      releaseShow();
      runtime.updateSettings({ rehearsalVideoEnabled: false });
    }
  }, 20000);

  it('AC-03: a show that ends while metadata is loading rejects the late call and never plays into the next show', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: true });
    const liveAgent = await admitLegacyAgent();
    const releaseShow = holdShow();
    runtime.show.goLive(SESSION);
    const stage = recordStage();
    const restore = bilibili.install();
    let releaseInfo: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { releaseInfo = resolve; });
    try {
      const gated = globalThis.fetch;
      globalThis.fetch = async (input: any, init: any) => {
        if (String(input).includes('/x/web-interface/view')) await gate;
        return gated(input, init);
      };
      try {
        const exec = { agent: liveAgent, signal: new AbortController().signal };
        const pending = tools.get('play_video').execute({ video: 'BV1rP411P7S6' }, exec);
        await vi.waitFor(() => expect(bilibili.requests.some((request) => request.url.startsWith('/x/web-interface/view'))).toBe(true));
        runtime.show.endLiveImmediately();
        runtime.show.goLive(SESSION); // 同进程换会话（下一场）
        releaseInfo?.();
        const result = await pending;
        expect(result).toContain('本场已经结束');
        expect(stage.events.filter((event) => event.type === 'media' && event.action === 'play')).toHaveLength(0);
        expect(runtime.show.currentSession).toBe(SESSION);
      } finally {
        globalThis.fetch = gated;
      }
    } finally {
      restore();
      stage.off();
      runtime.show.endLiveImmediately();
      releaseShow();
      runtime.updateSettings({ rehearsalVideoEnabled: false });
    }
  }, 20000);

  it('AC-03: a show that is wrapping up (output epoch cleared) admits no new media and publishes nothing', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: true });
    const liveAgent = await admitLegacyAgent();
    const releaseShow = holdShow();
    runtime.show.goLive(SESSION);
    const stage = recordStage();
    const restore = bilibili.install();
    try {
      const exec = { agent: liveAgent, signal: new AbortController().signal };
      const signal = exec.signal;
      expect(await whens.get('play_video')({ agent: liveAgent, signal })).toBe(true);
      // 收尾场：Show 清空输出代次（与查询工具同一约定），点播准入随即关闭
      (runtime.show.stage as unknown as { setOutputEpoch: (epoch: string | null) => void }).setOutputEpoch(null);
      expect(await whens.get('play_video')({ agent: liveAgent, signal })).toBe(false);
      const requestsBefore = bilibili.requests.length;
      const result = await tools.get('play_video').execute({ video: 'BV1rP411P7S6' }, exec);
      expect(result).toContain('本场未开启');
      expect(bilibili.requests.length).toBe(requestsBefore);
      expect(stage.events.filter((event) => event.type === 'media' && event.action === 'play')).toHaveLength(0);
    } finally {
      restore();
      stage.off();
      runtime.show.endLiveImmediately();
      releaseShow();
      runtime.updateSettings({ rehearsalVideoEnabled: false });
    }
  }, 20000);

  it('AC-04: the shared persona swaps the video ban for the per-turn usage statement only while active', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: true });
    const personaText = [
      '当前是抖音只读接入 / 本地舞台：你的回复只在本地舞台播放，不向抖音发言或推流。',
      '没有账号操作、对外发言、视频、游戏或长期观众记忆能力。',
    ].join('\n');
    let sectionText: ((input: { signal?: AbortSignal }) => string) | null = null;
    const sections = [{ name: 'deployment:persona-prefix', text: personaText }];
    const agentFixture: any = {
      session: { id: SESSION },
      ctx: {
        tools: { get: (name: string) => tools.get(name), layers: { global: { tools: new Map() }, chainLayers: () => [ownLayer()] } },
        systemPrompt: {
          async assemble() { return { sections: sections.map((section) => ({ ...section })) }; },
          section(definition: { name: string; text: (input: { signal?: AbortSignal }) => string }) {
            if (definition.name !== 'deployment:persona-prefix') throw new Error('fixture: unexpected section');
            sectionText = definition.text;
          },
          getSectionOrder() { return 1; },
        },
      },
    };
    await agent.handleAgentCreated({ agent: agentFixture });
    expect(sectionText).not.toBeNull(); // 登记在创建时完成，正文按当轮状态给出
    expect(sectionText!({ signal: new AbortController().signal })).toBe(personaText); // 未开播 → 原句
    const releaseShow = holdShow();
    runtime.show.goLive(SESSION);
    try {
      const signal = new AbortController().signal;
      const active = sectionText!({ signal });
      expect(active).toContain('本场开启了匿名 B 站视频点播');
      expect(active).toContain('search_videos');
      expect(active).toContain('BV');
      expect(active).not.toContain('、视频、');
      // 判定以本场状态为准：未开启的会话恢复原句
      runtime.updateSettings({ rehearsalVideoEnabled: false });
      expect(sectionText!({ signal })).toContain('本场未开启 B 站视频点播');
      expect(sectionText!({ signal })).not.toContain('search_videos');
    } finally {
      runtime.show.endLiveImmediately();
      releaseShow();
      runtime.updateSettings({ rehearsalVideoEnabled: false });
    }
  });

  it('AC-04: each preset instance admits only its own sessions', async () => {
    runtime.updateSettings({ rehearsalVideoEnabled: true });
    const releaseShow = holdShow();
    runtime.show.goLive(SESSION);
    const mine = await admitLegacyAgent();
    const otherEffects = new Map<string, () => unknown>();
    const otherTools = new Map<string, any>();
    const otherWhens = new Map<string, any>();
    agent.apply({
      effect(fn: () => unknown, label?: string) { otherEffects.set(label ?? '', fn); },
      on() { return undefined; },
      get(name: string) { return name === 'agents' ? { get: () => undefined } : undefined; },
      tools: { register(tool: any, options?: any) {
        otherTools.set(tool.name, tool);
        if (options?.when) otherWhens.set(tool.name, options.when);
        return () => { otherTools.delete(tool.name); otherWhens.delete(tool.name); };
      } },
    } as never);
    const rehearsal = otherEffects.get('dsh-livestream rehearsal video tools');
    expect(rehearsal).not.toBeUndefined();
    rehearsal!();
    try {
      const signal = new AbortController().signal;
      expect(await whens.get('play_video')({ agent: mine, signal })).toBe(true);
      // 另一实例：同会话对象不在它的绑定记录里 → 不可见
      expect(await otherWhens.get('play_video')({ agent: mine, signal })).toBe(false);
      expect(otherTools.has('play_video')).toBe(true);
    } finally {
      runtime.show.endLiveImmediately();
      releaseShow();
      runtime.updateSettings({ rehearsalVideoEnabled: false });
    }
  });
});
