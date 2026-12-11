// @vitest-environment jsdom
/**
 * 本地试播（REQ-023 / FEAT-020-T002）：随包素材路由（固定 MIME + nosniff + 有界 Range）、
 * attach/report 的 HTTP 边界（有界 JSON、固定错误码）、试播纯状态机；
 * 以及舞台页真接线反例（真 store + 假 EventSource/fetch/mediaDevices）：
 * 打开凭证生命周期（P1-2）、试播遮蔽保持挂载（P1-8）、授权等待期选中麦消失（P1-6）。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { StageServer } from '../src/body/server';
import { Stage } from '../src/body/stage';
import { LocalStageController, LocalStageError } from '../src/dsh/localStage';
import { initialLocalStageTrial, transitionLocalStageTrial } from '../src/shared/localStage';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Packs } from '../src/body/packs';

const controllers: LocalStageController[] = [];
const servers: StageServer[] = [];

afterAll(() => { for (const server of servers) server.stop(); });

/** 在 server.url（带 ?token=…）上替换 pathname，保留 token 查询参数 */
function stageUrl(server: StageServer, path: string): string {
  const url = new URL(server.url);
  url.pathname = path;
  return url.toString();
}

function startServer(): { server: StageServer; controller: LocalStageController } {
  const controller = new LocalStageController({
    isWatchable: (watcherId) => watcherId === 'w-ok',
    sendToWatcher: () => true,
    isOnAir: () => false,
  });
  controllers.push(controller);
  const server = new StageServer({
    port: 0,
    token: 'fixture-token',
    packageDir: process.cwd(),
    packs: {} as Packs,
    stage: new Stage(),
    current: () => ({ character: '', template: '' }),
    localStage: {
      attach: (input, expectedOrigin) => controller.attach(input, expectedOrigin),
      reattach: (input, expectedOrigin) => controller.reattach(input, expectedOrigin),
      report: (input) => controller.report(input),
    },
  });
  servers.push(server);
  return { server, controller };
}

describe('本地试播素材路由', () => {
  it('随包两个示例真实存在（打包清单含 assets）', () => {
    expect(existsSync(join(process.cwd(), 'assets', 'local-stage-trial', 'video.webm'))).toBe(true);
    expect(existsSync(join(process.cwd(), 'assets', 'local-stage-trial', 'game.html'))).toBe(true);
    expect(existsSync(join(process.cwd(), 'assets', 'local-stage-trial', 'README.md'))).toBe(true);
  });

  it('video.webm：固定 MIME + nosniff + 有界 Range；越界 Range 416', async () => {
    const { server } = startServer();
    await server.start();
    const videoUrl = stageUrl(server, '/local-stage-trial/video.webm');
    const full = await fetch(videoUrl);
    expect(full.status).toBe(200);
    expect(full.headers.get('content-type')).toBe('video/webm');
    expect(full.headers.get('x-content-type-options')).toBe('nosniff');
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    const bytes = new Uint8Array(await full.arrayBuffer());
    expect(bytes.byteLength).toBeGreaterThan(1000);
    // 有界 Range
    const partial = await fetch(videoUrl, { headers: { range: 'bytes=0-99' } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe(`bytes 0-99/${bytes.byteLength}`);
    expect(new Uint8Array(await partial.arrayBuffer()).byteLength).toBe(100);
    // 末尾窗口
    const tail = await fetch(videoUrl, { headers: { range: 'bytes=-16' } });
    expect(tail.status).toBe(206);
    expect(new Uint8Array(await tail.arrayBuffer()).byteLength).toBe(16);
    // 越界
    const bad = await fetch(videoUrl, { headers: { range: `bytes=${bytes.byteLength + 10}-` } });
    expect(bad.status).toBe(416);
  });

  it('game.html：text/html + nosniff；白名单外 404（含路径穿越形状）', async () => {
    const { server } = startServer();
    await server.start();
    const page = await fetch(stageUrl(server, '/local-stage-trial/game.html'));
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(page.headers.get('x-content-type-options')).toBe('nosniff');
    expect(page.headers.get('content-security-policy')).toContain("script-src 'none'");
    const body = await page.text();
    expect(body).toContain('本地游戏示例');
    expect(body.toLowerCase()).not.toContain('<script');
    expect((await fetch(stageUrl(server, '/local-stage-trial/other.html'))).status).toBe(404);
    expect((await fetch(stageUrl(server, '/local-stage-trial/../settings.json'))).status).toBe(404);
  });

  it('attach/report：坏形状 400、绑定冲突 409、伪造回执 409、超大请求 413', async () => {
    const { server, controller } = startServer();
    await server.start();
    const attachUrl = stageUrl(server, '/local-stage/attach');
    const reportUrl = stageUrl(server, '/local-stage/report');
    const origin = new URL(server.url).origin;
    // 坏形状
    expect((await fetch(attachUrl, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: 'not-json' })).status).toBe(400);
    expect((await fetch(attachUrl, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ openToken: 'x' }) })).status).toBe(400);
    // 超大请求
    expect((await fetch(reportUrl, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ pad: 'x'.repeat(17 * 1024) }) })).status).toBe(413);
    // 未带 token 的 stage 路由在全局 401（先于 attach）
    expect((await fetch(`${origin}/local-stage/attach`, { method: 'POST' })).status).toBe(401);
    // 来源校验：缺失 Origin / Origin: null / 不匹配 → 401；缺 JSON Content-Type → 415
    const noOrigin = await fetch(attachUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(noOrigin.status).toBe(401);
    const nullOrigin = await fetch(attachUrl, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'null' }, body: '{}' });
    expect(nullOrigin.status).toBe(401);
    const foreignOrigin = await fetch(attachUrl, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example:1' }, body: '{}' });
    expect(foreignOrigin.status).toBe(401);
    const noJsonType = await fetch(attachUrl, { method: 'POST', headers: { origin }, body: '{}' });
    expect(noJsonType.status).toBe(415);
    // jsonx 伪扩展名不通过（严格 application/json 匹配）
    const jsonx = await fetch(attachUrl, { method: 'POST', headers: { 'content-type': 'application/jsonx', origin }, body: '{}' });
    expect(jsonx.status).toBe(415);
    // report 路由同校验：缺 Origin → 401、异源 → 401、缺 JSON Content-Type → 415
    const reportNoOrigin = await fetch(reportUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(reportNoOrigin.status).toBe(401);
    const reportForeign = await fetch(reportUrl, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example:1' }, body: '{}' });
    expect(reportForeign.status).toBe(401);
    const reportNoJson = await fetch(reportUrl, { method: 'POST', headers: { origin }, body: '{}' });
    expect(reportNoJson.status).toBe(415);
    // 冲突：先绑一个 watcher，再 attach 第二个
    const openToken = controller.issueOpenCredential();
    const good = await fetch(attachUrl, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ openToken, watcherId: 'w-ok' }) });
    expect(good.status).toBe(200);
    const bound = (await good.json()) as { bindingId: string; reportToken: string };
    const secondToken = controller.issueOpenCredential();
    const second = await fetch(attachUrl, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ openToken: secondToken, watcherId: 'w-ok' }) });
    expect(second.status).toBe(409);
    const secondBody = (await second.json()) as { ok: boolean; error: string };
    expect(secondBody.ok).toBe(false);
    expect(secondBody.error).toContain('已有可控舞台窗口');
    // 合法回执
    const state = { camera: 'on', mic: 'off', monitor: 'off', micOptions: { selected: 'default', items: [{ key: 'default', label: '默认麦克风' }] }, trial: { state: 'idle' } };
    const report = await fetch(reportUrl, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ reportToken: bound.reportToken, bindingId: bound.bindingId, seq: 0, reportSeq: 1, state }) });
    expect(report.status).toBe(200);
    expect(((await report.json()) as { ok: boolean }).ok).toBe(true);
    // 伪造回执
    const forged = await fetch(reportUrl, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ reportToken: 'forged', bindingId: bound.bindingId, seq: 0, reportSeq: 2, state }) });
    expect(forged.status).toBe(409);
  });

  it('LocalStageError 直接暴露状态码供路由映射', () => {
    expect(new LocalStageError(409, 'x').status).toBe(409);
    expect(new LocalStageError(401, 'y').status).toBe(401);
  });
});

describe('试播纯状态机', () => {
  it('idle → loading → video|game；loaded 只在同一代次与同一 kind 生效', () => {
    let machine = transitionLocalStageTrial(initialLocalStageTrial, { type: 'request-video' });
    expect(machine).toMatchObject({ state: 'loading', kind: 'video' });
    // 旧代次的 loaded（切换请求后）被忽略：切换使旧素材加载回调失效
    const stale = machine;
    machine = transitionLocalStageTrial(machine, { type: 'request-game' });
    expect(machine).toMatchObject({ state: 'loading', kind: 'game', generation: stale.generation + 1 });
    expect(transitionLocalStageTrial(machine, { type: 'loaded-video' })).toBe(machine); // kind 不符
    // 同代次 loaded-game 生效
    machine = transitionLocalStageTrial(machine, { type: 'loaded-game' });
    expect(machine).toMatchObject({ state: 'game', kind: 'game' });
    // game 状态里迟到的 loaded-video 不生效
    expect(transitionLocalStageTrial(machine, { type: 'loaded-video' })).toBe(machine);
  });

  it('退出幂等；error 可从 loading 或播放状态进入并带原因；idle 中 failed 被忽略', () => {
    let machine = transitionLocalStageTrial(initialLocalStageTrial, { type: 'request-video' });
    machine = transitionLocalStageTrial(machine, { type: 'loaded-video' });
    const exited = transitionLocalStageTrial(machine, { type: 'exit' });
    expect(exited.state).toBe('idle');
    expect(transitionLocalStageTrial(exited, { type: 'exit' })).toBe(exited); // 退出幂等
    expect(transitionLocalStageTrial(exited, { type: 'invalidate' })).toBe(exited);
    let failing = transitionLocalStageTrial(initialLocalStageTrial, { type: 'request-video' });
    failing = transitionLocalStageTrial(failing, { type: 'failed', reason: '素材无法解码' });
    expect(failing.state).toBe('error');
    expect(failing.reason).toBe('素材无法解码');
    expect(transitionLocalStageTrial(initialLocalStageTrial, { type: 'failed', reason: 'x' })).toBe(initialLocalStageTrial);
    // error → invalidate 回 idle
    expect(transitionLocalStageTrial(failing, { type: 'invalidate' }).state).toBe('idle');
  });
});

// ── 舞台页真接线反例（jsdom）：真 store + main.tsx 自动挂载 + 假 EventSource/fetch/mediaDevices ──
// 打开凭证生命周期（P1-2：注册前断开、首用即焚、pagehide/onerror 同步作废）、试播遮蔽节点
// 身份与计时器（P1-8）、授权等待期/采集中选中麦消失与直播台重选入口（P1-6）。

interface FakeSource {
  url: string;
  closed: boolean;
  onopen: (() => void) | null;
  onmessage: ((message: { data: string }) => void) | null;
  onerror: (() => void) | null;
  close(): void;
}

describe('舞台页真接线反例（jsdom）', () => {
  const OPEN_TOKEN = 'OPEN-TOKEN-AB12';
  const sources: FakeSource[] = [];
  const httpLog: Array<{ kind: string; url: string; body: unknown }> = [];
  let attachResponse: { status: number; payload: unknown } | null = null;
  let attachResolve: (() => void) | null = null;
  let enumeratedDevices: Array<{ kind: string; deviceId: string; label: string }> = [];
  let audioGrant: (() => void) | null = null;
  const stoppedTracks: Array<{ readyState: string }> = [];
  const mediaDevicesBus = new EventTarget();
  // 直播台面板（P1-6 入口测试）：GET 投影可变、POST 命令记账；
  // controllerHost 挂上后 POST 走真实宿主控制器并把舞台报文回灌（真实回执序列，无手工投影）
  let panelProjection: Record<string, unknown> | null = null;
  const panelCommands: Array<Record<string, unknown>> = [];
  let controllerHost: { command(body: unknown): { ok: true; accepted: true; seq: number }; report(body: unknown): { ok: true }; view(): Record<string, unknown> } | null = null;
  let reportCursor = 0;
  const drainReports = (): void => {
    if (!controllerHost) return;
    const bodies = httpLog.filter((entry) => entry.kind === 'report').map((entry) => entry.body);
    while (reportCursor < bodies.length) { controllerHost.report(bodies[reportCursor]); reportCursor += 1; }
    panelProjection = controllerHost.view();
  };
  let latestSource = () => sources.at(-1) as FakeSource;
  let attachCalls = () => httpLog.filter((entry) => entry.kind === 'attach');
  let reportBodies = () => httpLog.filter((entry) => entry.kind === 'report').map((entry) => entry.body as { state: Record<string, unknown> });
  let flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

  const fakeTrack = (kind: 'video' | 'audio'): EventTarget & { kind: string; readyState: string; enabled: boolean; stop(): void } => {
    const track = Object.assign(new EventTarget(), { kind, readyState: 'live', enabled: true });
    track.stop = () => { track.readyState = 'ended'; stoppedTracks.push(track); };
    return track;
  };
  const fakeStream = (track: ReturnType<typeof fakeTrack>) => ({
    getTracks: () => [track],
    getVideoTracks: () => (track.kind === 'video' ? [track] : []),
    getAudioTracks: () => (track.kind === 'audio' ? [track] : []),
  });

  const sendEvent = (source: FakeSource, event: unknown): void => { source.onmessage?.({ data: JSON.stringify(event) }); };
  const sendHello = async (source: FakeSource, watcherId: string): Promise<void> => {
    const { act } = await import('react');
    await act(async () => {
      sendEvent(source, { v: 1, type: 'hello', character: { id: 'fix', name: '她' }, template: FIX_TEMPLATE, design: FIX_DESIGN, watcherId, at: Date.now() });
    });
  };
  const sendCommand = async (source: FakeSource, seq: number, action: Record<string, unknown>, bindingId = 'b-t'): Promise<void> => {
    const { act } = await import('react');
    await act(async () => {
      sendEvent(source, { v: 1, type: 'local-stage-command', bindingId, seq, action });
    });
  };
  /** 第二代模块宇宙（vi.resetModules）：新 store/pcMedia/main 实例、新 root 容器与新凭证 */
  const remountStageUniverse = async (token: string): Promise<void> => {
    vi.resetModules();
    document.body.innerHTML = '<div id="root"></div>';
    window.location.hash = `ls=${token}`;
    await import('../src/stage/main');
  };
  const pageshowPersisted = async (): Promise<FakeSource> => {
    const backShow = new Event('pageshow');
    Object.defineProperty(backShow, 'persisted', { value: true });
    window.dispatchEvent(backShow);
    return latestSource();
  };

  const FIX_TEMPLATE = {
    format: 1 as const, id: 'trial-fix', name: '测试模板', canvas: [1920, 1080] as [number, number], theme: {},
    widgets: [
      { type: 'chat', x: 1460, y: 300, w: 420, h: 420 },
      { type: 'alerts', x: 40, y: 300, w: 420, h: 300 },
      { type: 'scene', x: 0, y: 0, w: 1920, h: 1080 },
    ],
    layouts: { video: [{ type: 'video', x: 0, y: 0, w: 1920, h: 1080 }] },
  };
  const FIX_DESIGN = {
    version: 1 as const, revision: 1, look: 'pack' as const,
    brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
    assets: {},
    layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: true },
  };

  beforeAll(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '<div id="root"></div>';
    window.location.hash = `ls=${OPEN_TOKEN}`;
    // 假 EventSource：jsdom 无实现；store.connect() 只用 onopen/onmessage/onerror/close
    class FakeEventSource implements FakeSource {
      url: string; closed = false;
      onopen: (() => void) | null = null;
      onmessage: ((message: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) { this.url = url; sources.push(this); }
      close(): void { this.closed = true; }
    }
    (globalThis as Record<string, unknown>).EventSource = FakeEventSource;
    // 假 fetch：attach 可控延迟（在途 attach 用例）、report 全量记账（相位断言不碰真实网络）、
    // 直播台 local-stage 投影/命令为 P1-6 面板入口测试服务
    (globalThis as Record<string, unknown>).fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/dsh-livestream/local-stage')) {
        if (init?.method === 'POST') {
          const commandBody = JSON.parse(String(init.body)) as Record<string, unknown>;
          panelCommands.push(commandBody);
          if (controllerHost) {
            try {
              const accepted = controllerHost.command(commandBody);
              drainReports();
              return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, ...accepted }) } as Response);
            } catch (commandError) {
              return Promise.resolve({ ok: false, status: 409, json: async () => ({ ok: false, error: commandError instanceof Error ? commandError.message : String(commandError) }) } as Response);
            }
          }
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, accepted: true, seq: 1 }) } as Response);
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, localStage: panelProjection }) } as Response);
      }
      if (url.includes('/local-stage/attach')) {
        httpLog.push({ kind: 'attach', url, body: JSON.parse(String(init?.body ?? '{}')) });
        return new Promise((resolve) => {
          attachResolve = () => resolve({ ok: (attachResponse?.status ?? 200) < 400, status: attachResponse?.status ?? 200, json: async () => attachResponse?.payload } as Response);
        });
      }
      if (url.includes('/local-stage/report')) {
        httpLog.push({ kind: 'report', url, body: JSON.parse(String(init?.body ?? '{}')) });
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) } as Response);
      }
      httpLog.push({ kind: 'other', url, body: null });
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) } as Response);
    };
    // 假 mediaDevices：devicechange 事件在导入时注册（真 pcMedia 模块监听）
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: Object.assign(mediaDevicesBus, {
        enumerateDevices: async () => enumeratedDevices,
        getUserMedia: (constraints: { video?: unknown; audio?: unknown }) => {
          if (constraints.video) return Promise.resolve(fakeStream(fakeTrack('video')));
          return new Promise<ReturnType<typeof fakeStream>>((resolve) => { audioGrant = () => resolve(fakeStream(fakeTrack('audio'))); });
        },
      }),
    });
    // jsdom 无媒体播放实现：监听路径的 audio.play() 以已兑现 promise 代替
    (HTMLAudioElement.prototype as unknown as { play: () => Promise<void> }).play = () => Promise.resolve();
    // 舞台页自动挂载（main.tsx 底部 connect + createRoot）——此后全部走真 store/真 pcMedia
    await import('../src/stage/main');
  });

  afterAll(() => {
    delete (globalThis as { EventSource?: unknown }).EventSource;
    // fetch 还原交给进程退出（本文件其后不再有其他用例）
  });

  it('P1-2 注册前断开：首次连接在 React effect 注册前断开时凭证即作废（不随下次连接消费）', async () => {
    // 调用点在模块导入返回之后、React 首次提交之前——旧代码的失效注册在 effect 里，此窗口
    // 内断开没有任何处理器；现实现于模块求值期、connect() 之前注册，凭证直接作废。
    const source1 = latestSource();
    source1.onerror?.(); // 注册前窗口的连接失效
    expect(location.hash, '断线回调返回时 #ls fragment 必须已清（凭证读取/清除前移到连接初始化）').toBe('');
    source1.onopen?.();
    await sendHello(source1, 'w-nr'); // connected + watcher 到位 → 旧代码会在此提交后武装凭证并 attach
    const { act } = await import('react');
    await act(async () => {});
    expect(attachCalls(), '注册前断开不得产生任何 attach').toHaveLength(0);
    expect(location.hash, 'URL hash 凭证随失效清除').toBe('');
    // 正向对照：直接绑定后命令路径有效（badge 出现），排除探针自身失效的可能
    const pcm = await import('../src/stage/pcMedia');
    pcm.bindLocalStageSession({ bindingId: 'b-nr', reportToken: 'rt-nr' });
    await sendCommand(source1, 1, { kind: 'trial-video' }, 'b-nr');
    expect(document.querySelector('.ls-trial-badge')).toBeTruthy();
    pcm.detachLocalStage();
  });

  it('P1-2 打开凭证：首用即焚、pagehide 同步作废在途 attach、连接失效不依赖 React 观察断开', async () => {
    await remountStageUniverse('TOKEN-U2-9K3M');
    const pcm = await import('../src/stage/pcMedia');
    const source1 = latestSource();
    await sendHello(source1, 'w-p1'); // connected + watcher → attach 发出（在途）
    expect(attachCalls()).toHaveLength(1);
    expect((attachCalls()[0].body as { openToken: string }).openToken).toBe('TOKEN-U2-9K3M');
    // 凭证首次使用即消费：同一页面里新 watcher（SSE 重连的 hello）不得凭同一凭证二次 attach
    await sendHello(source1, 'w-p1b');
    expect(attachCalls()).toHaveLength(1);
    // pagehide：真 store 拆链（close + notify）与舞台会话清空同步发生
    window.dispatchEvent(new Event('pagehide'));
    expect(source1.closed).toBe(true);
    // 迟到的 attach 成功响应按代次丢弃：不产生绑定
    attachResponse = { status: 200, payload: { ok: true, bindingId: 'b-late', reportToken: 'rt-late' } };
    attachResolve?.();
    await flushMicrotasks();
    // 缓存页返回（pageshow persisted）→ 真实 store 重连 → 新 EventSource
    const source2 = await pageshowPersisted();
    expect(source2).not.toBe(source1);
    await sendHello(source2, 'w-p2');
    // 无自动恢复：不再 attach；迟到绑定未应用（b-late 的命令按会话不匹配被忽略 → 无角标）
    expect(attachCalls()).toHaveLength(1);
    await sendCommand(source2, 1, { kind: 'trial-video' }, 'b-late');
    expect(document.querySelector('.ls-trial-badge')).toBeNull();
    // 正向对照：直接绑定后，同一命令路径出现试播角标（探针有效）
    pcm.bindLocalStageSession({ bindingId: 'b-ok', reportToken: 'rt-ok' });
    await sendCommand(source2, 1, { kind: 'trial-video' }, 'b-ok');
    expect(document.querySelector('.ls-trial-badge')).toBeTruthy();
    // onerror（SSE 断开）经同一失效源同步作废：不等 React 渲染出断开状态
    source2.onerror?.();
    await flushMicrotasks();
    expect(document.querySelector('.ls-trial-badge')).toBeNull();
  });

  it('P1-8 试播遮蔽：同一 Placed 实例与 DOM 节点常驻（节点身份不变）、AlertCard 原定到期不重置、inert/aria-hidden', async () => {
    const pcm = await import('../src/stage/pcMedia');
    const source3 = await pageshowPersisted(); // 上一用例 onerror 后重连
    await sendHello(source3, 'w-t8');
    // 进场提醒在进试播**之前**上屏（ttl 3500ms，从事件时刻起算）
    const t0 = Date.now();
    const { act } = await import('react');
    await act(async () => {
      sendEvent(source3, { v: 1, type: 'live', isUpdate: false, at: t0, event: { kind: 'enter', id: 'nr-t8', user: { id: 'u-t8', name: '访客甲' } } });
    });
    const alertNode = document.querySelector('.ls-alerts .ls-alert');
    expect(alertNode, '进场提醒已上屏').toBeTruthy();
    const chatNodeBefore = document.querySelector('.ls-slot-chat') as HTMLElement;
    expect(chatNodeBefore).toBeTruthy();
    expect(chatNodeBefore.hasAttribute('inert')).toBe(false);
    // 进试播：同一 DOM 节点（Placed 常驻）加遮蔽属性与盖板
    pcm.bindLocalStageSession({ bindingId: 'b-t8', reportToken: 'rt-t8' });
    await sendCommand(source3, 1, { kind: 'trial-video' }, 'b-t8');
    expect(document.querySelector('.ls-trial-badge')).toBeTruthy();
    const chatNodeDuring = document.querySelector('.ls-slot-chat') as HTMLElement;
    expect(chatNodeDuring, '节点身份在进入试播时不变').toBe(chatNodeBefore);
    expect(chatNodeDuring.hasAttribute('inert')).toBe(true);
    expect(chatNodeDuring.getAttribute('aria-hidden')).toBe('true');
    expect(chatNodeDuring.querySelector('.ls-chat'), '组件保持挂载（可见性隐藏而非卸载）').toBeTruthy();
    expect(chatNodeDuring.querySelector('.ls-trial-mask-cover')).toBeTruthy();
    // 退出试播：同一节点撤除遮蔽
    await sendCommand(source3, 2, { kind: 'trial-exit' }, 'b-t8');
    const chatNodeAfter = document.querySelector('.ls-slot-chat') as HTMLElement;
    expect(chatNodeAfter, '节点身份在退出试播时不变').toBe(chatNodeBefore);
    expect(chatNodeAfter.classList.contains('ls-trial-masked')).toBe(false);
    expect(chatNodeAfter.hasAttribute('inert')).toBe(false);
    expect(document.querySelector('.ls-trial-badge')).toBeNull();
    // 计时器不重置的行为证明：提醒原定 t0+3500ms 到期；若试播进出重挂了子树，新计时器从退出
    // 时刻（约 t0+250ms）重算到 ~t0+3750ms。在 t0+3620ms 采样——节点常驻时提醒已被原计时器
    // 移除，被重置时提醒仍在（区分两种实现）。
    await new Promise((resolve) => setTimeout(resolve, Math.max(120, t0 + 3620 - Date.now())));
    expect(document.querySelector('.ls-alerts .ls-alert'), 'AlertCard 原定到期时间不被试播进出重置').toBeNull();
    pcm.detachLocalStage();
  });

  it('P1-6 授权等待期选中麦消失：在途请求作废、迟到授权停轨不应用、直接重试不得静默采默认、显式重选后可开；采集中枚举确认即直接清理', async () => {
    const pcm = await import('../src/stage/pcMedia');
    enumeratedDevices = [{ kind: 'audioinput', deviceId: 'd-mic-1', label: '测试麦克风' }];
    pcm.bindLocalStageSession({ bindingId: 'b-t6', reportToken: 'rt-t6' });
    const source4 = await pageshowPersisted();
    await sendHello(source4, 'w-t6');
    await sendCommand(source4, 1, { kind: 'camera-on' }, 'b-t6');
    // 摄像头授权成功 → 枚举生效（k1 进入有效集合）
    await vi.waitFor(() => {
      const state = reportBodies().at(-1)?.state;
      const items = (state?.micOptions as { items: Array<{ key: string }> }).items;
      expect(state?.camera).toBe('on');
      expect(items.some((item) => item.key === 'k1')).toBe(true);
    }, { timeout: 3000 });
    await sendCommand(source4, 2, { kind: 'mic-select', key: 'k1' }, 'b-t6');
    await sendCommand(source4, 3, { kind: 'mic-on' }, 'b-t6'); // 音频授权在途（挂起）
    // 授权等待期选中麦从枚举中消失
    enumeratedDevices = [];
    mediaDevicesBus.dispatchEvent(new Event('devicechange'));
    await vi.waitFor(() => {
      const state = reportBodies().at(-1)?.state;
      expect(state?.mic).toBe('error');
      expect(String(state?.reason)).toContain('所选麦克风已失效');
      expect((state?.micOptions as { selected: string }).selected).toBe('default');
    }, { timeout: 3000 });
    const reportsBeforeLateGrant = reportBodies().length;
    // 迟到授权：代次已作废 → 整股流停轨、状态不得应用（不静默转 on）
    audioGrant?.();
    await flushMicrotasks();
    expect(stoppedTracks.length).toBeGreaterThan(0);
    expect(stoppedTracks.every((track) => track.readyState === 'ended')).toBe(true);
    expect(reportBodies().at(-1)?.state.mic).toBe('error');
    expect(reportBodies().length).toBe(reportsBeforeLateGrant);
    // 直接重试 mic-on：被重选确认门拒绝（不静默改采默认设备）
    await sendCommand(source4, 4, { kind: 'mic-on' }, 'b-t6');
    await vi.waitFor(() => {
      const state = reportBodies().at(-1)?.state;
      expect(state?.mic).toBe('error');
      expect(String(state?.reason)).toContain('重新选择麦克风');
    }, { timeout: 3000 });
    // 显式重选（选默认项也是显式确认）→ 解锁，再开成功
    await sendCommand(source4, 5, { kind: 'mic-select', key: 'default' }, 'b-t6');
    await sendCommand(source4, 6, { kind: 'mic-on' }, 'b-t6');
    audioGrant?.();
    await vi.waitFor(() => expect(reportBodies().at(-1)?.state.mic).toBe('on'), { timeout: 3000 });
    // ── 采集中枚举确认消失（非默认选中麦在跑）：直接清理，不等 track ended ──
    await sendCommand(source4, 7, { kind: 'mic-off' }, 'b-t6');
    enumeratedDevices = [{ kind: 'audioinput', deviceId: 'd-mic-2', label: '测试麦克风二' }];
    mediaDevicesBus.dispatchEvent(new Event('devicechange'));
    await vi.waitFor(() => {
      const items = (reportBodies().at(-1)?.state.micOptions as { items: Array<{ key: string }> }).items;
      expect(items.some((item) => item.key === 'k2')).toBe(true);
    }, { timeout: 3000 });
    await sendCommand(source4, 8, { kind: 'mic-select', key: 'k2' }, 'b-t6');
    await sendCommand(source4, 9, { kind: 'mic-on' }, 'b-t6');
    audioGrant?.();
    await vi.waitFor(() => expect(reportBodies().at(-1)?.state.mic).toBe('on'), { timeout: 3000 });
    await sendCommand(source4, 10, { kind: 'monitor-on' }, 'b-t6');
    await vi.waitFor(() => expect(reportBodies().at(-1)?.state.monitor).toBe('on'), { timeout: 3000 });
    const stoppedBefore = stoppedTracks.length;
    enumeratedDevices = [];
    mediaDevicesBus.dispatchEvent(new Event('devicechange')); // 枚举确认 k2 消失（不派发 ended）
    await vi.waitFor(() => {
      const state = reportBodies().at(-1)?.state;
      expect(state?.mic).toBe('error');
      expect(String(state?.reason)).toContain('所选麦克风已失效');
      expect(state?.monitor, '监听随枚举确认立即复位（不等 track ended）').toBe('off');
    }, { timeout: 3000 });
    expect(stoppedTracks.length, '采集中枚举确认即停轨').toBeGreaterThan(stoppedBefore);
    pcm.detachLocalStage();
  });

  it('P1-6 关摄像头后麦克风仍在采集时拔出：枚举确认+直接清理路径、重选门独立投影', async () => {
    const pcm = await import('../src/stage/pcMedia');
    pcm.bindLocalStageSession({ bindingId: 'b-t7', reportToken: 'rt-t7' });
    const source5 = latestSource();
    enumeratedDevices = [{ kind: 'audioinput', deviceId: 'd-mic-3', label: '测试麦克风三' }];
    await sendHello(source5, 'w-t7');
    await sendCommand(source5, 1, { kind: 'camera-on' }, 'b-t7');
    await vi.waitFor(() => {
      const items = (reportBodies().at(-1)?.state.micOptions as { items: Array<{ key: string }> }).items;
      expect((reportBodies().at(-1)?.state.camera)).toBe('on');
      expect(items.some((item) => item.key === 'k3')).toBe(true);
    }, { timeout: 3000 });
    // 显式选 k3（重选门来自上一用例遗留时会被显式选择解除；本用例从干净状态开始——detach 已复位会话但不复位门）
    await sendCommand(source5, 2, { kind: 'mic-select', key: 'k3' }, 'b-t7');
    await sendCommand(source5, 3, { kind: 'mic-on' }, 'b-t7');
    audioGrant?.();
    await vi.waitFor(() => expect(reportBodies().at(-1)?.state.mic).toBe('on'), { timeout: 3000 });
    // 关摄像头：已开启的麦克风单独继续采集（契约行为）
    await sendCommand(source5, 4, { kind: 'camera-off' }, 'b-t7');
    await vi.waitFor(() => expect(reportBodies().at(-1)?.state.camera).toBe('off'), { timeout: 3000 });
    const stateBefore = reportBodies().at(-1)?.state;
    expect(stateBefore?.mic).toBe('on');
    // 摄像头已关、麦克风采集中拔出：devicechange 仍触发枚举确认 → 直接清理 + 独立重选投影
    const stoppedBefore = stoppedTracks.length;
    enumeratedDevices = [];
    mediaDevicesBus.dispatchEvent(new Event('devicechange'));
    await vi.waitFor(() => {
      const state = reportBodies().at(-1)?.state;
      expect(state?.mic).toBe('error');
      expect(String(state?.reason)).toContain('所选麦克风已失效');
      expect(state?.monitor).toBe('off');
      expect((state?.micOptions as { needsReselect?: boolean }).needsReselect).toBe(true);
    }, { timeout: 3000 });
    expect(stoppedTracks.length).toBeGreaterThan(stoppedBefore);
    pcm.detachLocalStage();
  });

  it('P1-6 宿主旧投影与舞台新清单竞态（真实回执序列）：失效选麦置重选门、确认后默认麦重开成功', async () => {
    const { act, createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { LocalStagePanel } = await import('../src/console/LocalStagePanel');
    const { LocalStageController } = await import('../src/dsh/localStage');
    const pcm = await import('../src/stage/pcMedia');

    // 真实宿主控制器：sendToWatcher 直接桥接舞台 store 命令事件；报文由 drainReports 回灌。
    // 面板投影 = controller.view()（真实回执序列，无手工投影）
    const controller = new LocalStageController({
      isWatchable: () => true,
      sendToWatcher: (_watcherId, event) => {
        sendEvent(latestSource(), { v: 1, type: 'local-stage-command', bindingId: event.bindingId, seq: event.seq, action: event.action });
        return true;
      },
      isOnAir: () => false,
    });
    controllerHost = controller;
    const bound = (() => {
      const token = controller.issueOpenCredential();
      const attached = controller.attach({ openToken: token, watcherId: 'w-host' }, 'http://127.0.0.1:1');
      controller.report({ reportToken: attached.reportToken, bindingId: attached.bindingId, seq: 0, reportSeq: 1, state: { camera: 'off', mic: 'off', monitor: 'off', micOptions: { selected: 'default', items: [{ key: 'default', label: '默认麦克风' }] }, trial: { state: 'idle' } } });
      return attached;
    })();
    // 游标对齐：只回灌本绑定确立之后的舞台报文（此前用例的报文属于其他 binding）
    reportCursor = httpLog.filter((entry) => entry.kind === 'report').length;
    pcm.bindLocalStageSession({ bindingId: bound.bindingId, reportToken: bound.reportToken });

    // 舞台枚举：设备 A → 摄像头开启 → 枚举生效（键动态取，跨用例计数安全）
    enumeratedDevices = [{ kind: 'audioinput', deviceId: 'd-host-a', label: '麦克风A' }];
    controller.command({ bindingId: bound.bindingId, expectedRevision: controller.view().revision, requestId: 'r-cam', action: { kind: 'camera-on' } });
    // 枚举异步落账：轮询回灌直到设备键进入宿主投影
    await vi.waitFor(() => {
      drainReports();
      expect(((controller.view().micOptions as { items: Array<{ key: string }> }).items.some((item) => item.key !== 'default'))).toBe(true);
    }, { timeout: 3000 });
    const keyA = ((controller.view().micOptions as { items: Array<{ key: string }> }).items.find((item) => item.key !== 'default') as { key: string }).key;
    // 上一用例遗留的重选门经显式选择解除（真实链路）
    const viewBeforeSelect = controller.view();
    controller.command({ bindingId: bound.bindingId, expectedRevision: viewBeforeSelect.revision, requestId: 'r-reset', action: { kind: 'mic-select', key: 'default' } });
    drainReports();
    expect((controller.view().micOptions as { needsReselect?: boolean }).needsReselect).toBeUndefined();

    // 舞台新清单：A 消失、B 出现（枚举确认）——此刻**不回灌**宿主（宿主投影仍是旧清单，含 keyA）
    enumeratedDevices = [{ kind: 'audioinput', deviceId: 'd-host-b', label: '麦克风B' }];
    mediaDevicesBus.dispatchEvent(new Event('devicechange'));
    await vi.waitFor(() => {
      const stageState = reportBodies().at(-1)?.state;
      expect(stageState?.mic).toBe('off');
      expect((stageState?.micOptions as { selected: string }).selected).toBe('default');
    }, { timeout: 3000 });
    const hostItems = (controller.view().micOptions as { items: Array<{ key: string }> }).items;
    expect(hostItems.some((item) => item.key === keyA), '宿主投影仍是旧清单（竞态前提）').toBe(true);

    // 面板挂到真实投影：重选门此时未置（旧清单投影）→ 无确认入口，select 里还有 keyA 可选。
    // 入口整合后投影轮询由预览旁共享控制器持有：这里以 1s 定时器复刻同一刷新节奏。
    const reactHooks = await import('react');
    const PanelHarness = () => {
      const [state, setState] = reactHooks.useState(() => controller.view());
      reactHooks.useEffect(() => {
        const timer = setInterval(() => setState(controller.view()), 1000);
        return () => clearInterval(timer);
      }, []);
      return createElement(LocalStagePanel, {
        controller: { state, stateError: '', phase: state.bindingId ? 'connected' : 'closed', statusText: state.bindingId ? '已连接' : '', handleAlive: true, open: () => {}, focus: () => {} },
        onAir: false,
      });
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => { root.render(createElement(PanelHarness)); });
    await act(async () => { await flushMicrotasks(); });
    const card = container.querySelector('[aria-label="本机音视频"]') as HTMLElement;
    expect(card).toBeTruthy();

    // 主播按旧投影选择 keyA：宿主受理（projection 仍含 keyA）→ 桥到舞台 → 舞台新清单无 keyA →
    // 失效键分支：错误 + 回落 default + **置重选门**（此前缺失＝确认按钮消失、重试静默采默认麦）
    const staleView = controller.view();
    controller.command({ bindingId: bound.bindingId, expectedRevision: staleView.revision, requestId: 'r-stale-select', action: { kind: 'mic-select', key: keyA } });
    drainReports();
    const raceView = controller.view();
    expect(raceView.mic).toBe('error');
    expect(String(raceView.reason)).toContain('所选麦克风已失效');
    expect((raceView.micOptions as { selected: string }).selected).toBe('default');
    expect((raceView.micOptions as { needsReselect?: boolean }).needsReselect).toBe(true);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1100)); }); // 面板轮询取新投影
    const confirmButton = [...card.querySelectorAll('button')].find((b) => b.textContent === '确认使用默认麦克风');
    expect(confirmButton, '竞态失效后确认入口经独立投影仍然可达').toBeTruthy();
    // 再来一次 mic-on 也先被重选门拒绝（不得静默采默认设备）
    controller.command({ bindingId: bound.bindingId, expectedRevision: controller.view().revision, requestId: 'r-mic-on-attempt', action: { kind: 'mic-on' } });
    drainReports();
    expect(controller.view().mic).toBe('error');
    expect(String(controller.view().reason)).toContain('重新选择麦克风');
    // 显式确认默认麦：真实链路下发 → 重选门解除 → mic-on 开麦成功
    await act(async () => { confirmButton!.click(); });
    await act(async () => { await flushMicrotasks(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1100)); });
    const confirmedView = controller.view();
    expect((confirmedView.micOptions as { needsReselect?: boolean }).needsReselect).toBeUndefined();
    expect(confirmedView.mic, '确认后错误态收敛').toBe('off');
    controller.command({ bindingId: bound.bindingId, expectedRevision: controller.view().revision, requestId: 'r-mic-on-final', action: { kind: 'mic-on' } });
    drainReports();
    audioGrant?.();
    await flushMicrotasks();
    drainReports();
    expect(controller.view().mic, '显式确认后开麦成功').toBe('on');
    await act(async () => root.unmount());
    container.remove();
    controllerHost = null;
    pcm.detachLocalStage();
  });

});
