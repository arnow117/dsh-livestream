import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * FEAT-023 T001 · AC-01：彩排宿主模式的本场门禁。
 *
 * 走真实宿主路由（src/dsh/index）：准备 → 会话 → 开播 → 模拟弹幕 → 结束。
 * 断言本机彩排场次跨一个 90 秒收件箱周期也不读账号；开播失败时彩排宿主模式
 * 不会被留在开启状态（否则下一场正式场也拿不到账号工具）。
 */
describe('rehearsal host mode gates account access (FEAT-023 T001)', () => {
  let dir: string;
  let routes: Map<string, (request: Request) => Promise<Response> | Response>;
  let runtime: typeof import('../src/dsh/runtime');
  const disposers: Array<() => void | Promise<void>> = [];
  const created: Array<{ sessionId: string; agentPreset: string }> = [];
  const previous = { ...process.env };

  const call = async (path: string, init?: RequestInit) => {
    const handler = routes.get(`/api/dsh-livestream${path}`);
    if (!handler) throw new Error(`missing route ${path}`);
    return handler(new Request(`http://127.0.0.1/api/dsh-livestream${path}`, init));
  };
  const postJson = async (path: string, body: unknown) =>
    (await call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json() as Promise<Record<string, any>>;

  /** 准备 → 会话：拿到可以开播的会话身份 */
  const prepareSession = async () => {
    const started = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    expect(started.ok, JSON.stringify(started)).toBe(true);
    const session = await postJson('/sessions', { operationId: started.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' });
    expect(session.ok, JSON.stringify(session)).toBe(true);
    return String(session.sessionId);
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-rehearsal-host-mode-'));
    process.env.DSH_HOME = dir;
    process.env.DSH_LIVESTREAM_TTS_BACKEND = 'macos';
    delete process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL;
    await mkdir(join(dir, 'dsh-livestream'), { recursive: true });
    await writeFile(join(dir, 'dsh-livestream', 'settings.json'), JSON.stringify({ stagePort: 0 }));
    // 定时器先换成假时钟，才能跨过收件箱轮询的 90 秒周期
    vi.useFakeTimers();
    const host = await import('../src/dsh/index');
    runtime = await import('../src/dsh/runtime');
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
        if (name === 'sessionController') {
          return { create: async (request: { sessionId: string; agentPreset: string }) => {
            created.push({ sessionId: request.sessionId, agentPreset: request.agentPreset });
            return { sessionId: request.sessionId, agentPreset: request.agentPreset };
          } };
        }
        return undefined;
      },
      connection: { fetch: { register(route: { path: string; fetch: (request: Request) => Response | Promise<Response> }) { routes.set(route.path, route.fetch); return () => {}; } } },
    });
  });

  afterAll(async () => {
    for (const dispose of disposers.reverse()) { try { await dispose(); } catch { /* fixture teardown */ } }
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.env = previous;
    await rm(dir, { recursive: true, force: true });
  });

  it('reads no account while the rehearsal session is on air', async () => {
    const read = vi.spyOn(runtime.social, 'newSince').mockResolvedValue([]);
    const notify = vi.spyOn(runtime.show, 'notifyInbox').mockImplementation(() => {});

    const sessionId = await prepareSession();
    const onair = await postJson('/onair', { sessionId, intent: 'rehearsal' });
    expect(onair.ok, JSON.stringify(onair)).toBe(true);
    expect(runtime.show.isRehearsal).toBe(true);
    expect(runtime.rehearsalHostActive()).toBe(true);

    await vi.advanceTimersByTimeAsync(95_000);

    expect(read).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('releases the rehearsal host mode when the rehearsal ends', async () => {
    const sessionId = await prepareSession();
    await postJson('/onair', { sessionId, intent: 'rehearsal' });
    expect(runtime.rehearsalHostActive()).toBe(true);

    const offair = await postJson('/offair', { intent: 'rehearsal' });
    expect(offair.ok, JSON.stringify(offair)).toBe(true);
    expect(runtime.rehearsalHostActive()).toBe(false);
    expect(runtime.show.isRehearsal).toBe(false);
  });

  it('does not leave the rehearsal host mode on when going on air fails', async () => {
    const sessionId = await prepareSession();
    vi.spyOn(runtime.show, 'goLive').mockImplementation(() => { throw new Error('开播失败'); });

    await expect(postJson('/onair', { sessionId, intent: 'rehearsal' })).rejects.toThrow('开播失败');

    expect(runtime.rehearsalHostActive()).toBe(false);
    expect(runtime.show.isOnAir).toBe(false);
  });
});
