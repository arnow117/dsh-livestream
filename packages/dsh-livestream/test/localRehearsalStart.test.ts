import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * FEAT-023 T001 · AC-01：本机彩排从空来源配置开始。
 *
 * 覆盖 REQ-027 DEC-003：本机彩排不需要选平台、保存房间或连采集器。真实宿主
 * 路由（src/dsh/index）走同一条准备 → 会话 → 开播 → 模拟弹幕 → 结束流程；
 * 断言模拟弹幕带来源标记、真实来源事件不进场、平台侧零动作、结束彩排后舞台
 * 退出本场而保存的来源配置与权限仍可回读。
 */

describe('local rehearsal from an empty source configuration (FEAT-023 T001)', () => {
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
  const readState = async () => (await (await call('/state')).json()) as Record<string, any>;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-rehearsal-start-'));
    process.env.DSH_HOME = dir;
    // 本机语音后端（Mac 本地语音）：不需要独占服务，也不需要任何平台凭据
    process.env.DSH_LIVESTREAM_TTS_BACKEND = 'macos';
    delete process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL;
    // 独立舞台端口：测试自带 home，不与别的用例抢端口
    await mkdir(join(dir, 'dsh-livestream'), { recursive: true });
    await writeFile(join(dir, 'dsh-livestream', 'settings.json'), JSON.stringify({ stagePort: 0 }));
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
    vi.restoreAllMocks();
    process.env = previous;
    await rm(dir, { recursive: true, force: true });
  });

  it('starts from an empty source configuration and admits only simulated audience input', async () => {
    // 空来源配置：没有平台房间，没有采集服务，没有公屏授权
    const before = await readState();
    expect(before.settings.douyinRoomId).toBe('');
    expect(before.settings.roomId).toBeNull();
    expect(before.workbench.rehearsal).toEqual({ startable: true, blockers: [] });

    // 平台主持仍然要求房间：彩排放开的只是彩排这一条路
    const platformStart = await postJson('/workbench', { action: 'start-show' });
    expect(platformStart.ok).toBe(false);
    expect(platformStart.code).toBe('room_not_ready');

    // 本机彩排：不需要房间、不需要采集器
    const started = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    expect(started.ok, JSON.stringify(started)).toBe(true);
    expect(typeof started.operationId).toBe('string');

    const session = await postJson('/sessions', { operationId: started.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' });
    expect(session.ok, JSON.stringify(session)).toBe(true);
    expect(typeof session.sessionId).toBe('string');
    // 彩排用本地舞台（只读）预设：不带平台账号能力
    expect(created.at(-1)?.agentPreset).toBe('dsh-livestream');

    const onair = await postJson('/onair', { sessionId: session.sessionId, intent: 'rehearsal' });
    expect(onair.ok, JSON.stringify(onair)).toBe(true);
    expect(runtime.show.isOnAir).toBe(true);
    expect(runtime.show.isRehearsal).toBe(true);
    expect(runtime.show.stage.outputEpoch).toBeTruthy();

    // 模拟观众：来源标为模拟，舞台收到同场的这一条
    const live: Array<{ type: string; event?: { origin?: string; text?: string } }> = [];
    const unsubscribe = runtime.show.stage.subscribe((event: any) => live.push(event), false);
    await postJson('/simulate', { kind: 'chat', name: '测试观众', text: '蓝杯容量多少？' });
    unsubscribe();
    const chat = live.find((event) => event.type === 'live');
    expect(chat?.event?.origin).toBe('simulated');
    expect(chat?.event?.text).toBe('蓝杯容量多少？');

    // 真实来源事件不进场：彩排只接本机模拟观众
    const before2 = live.length;
    runtime.show.hub.ingest({
      id: 'real-1', platform: 'bilibili', ts: Date.now(),
      user: { id: 'u1', name: '真实观众' }, kind: 'chat', text: '来自真实房间',
    });
    expect(live.length).toBe(before2);

    // 平台侧零动作：不连采集、不连房间、不推流、不对外发言
    expect(runtime.show.hub.currentConfig).toBeNull();
    expect(runtime.workbench.services?.collectorEndpoint ?? null).toBeNull();

    // 结束彩排：舞台退出本场，保存的来源配置与权限仍可回读
    const offair = await postJson('/offair', { intent: 'rehearsal' });
    expect(offair.ok).toBe(true);
    expect(runtime.show.isOnAir).toBe(false);
    expect(runtime.show.stage.outputEpoch).toBeNull();
    const after = await readState();
    expect(after.settings.douyinRoomId).toBe('');
    expect(after.settings.roomId).toBeNull();
    expect(after.workbench.rehearsal.startable).toBe(true);

    const next = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    expect(next.ok).toBe(true);
    expect(next.operationId).not.toBe(started.operationId);
    const nextSession = await postJson('/sessions', { operationId: next.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' });
    expect(nextSession.ok).toBe(true);
    expect(nextSession.sessionId).not.toBe(session.sessionId);
  });

  it('refuses a rehearsal session whose preparation was replaced or expired', async () => {
    const started = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    expect(started.ok).toBe(true);
    const session = await postJson('/sessions', { operationId: started.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' });
    expect(session.ok).toBe(true);

    // 语音配置变了：准备身份随之换代，旧会话不能再开播（旧回执不得进后开的场次）
    runtime.updateSettings({ tts: { ...runtime.settings.tts, yovoiceModel: 'voxcpm2-bf16' } });
    const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    expect(prepared.ok).toBe(true);
    expect(prepared.operationId).not.toBe(started.operationId);
    const onair = await postJson('/onair', { sessionId: session.sessionId, intent: 'rehearsal' });
    expect(onair.ok).toBe(false);
    expect(onair.code).toBe('preparation_mismatch');
  });

  it('keeps an independent rehearsal prepared while the saved platform and room change', async () => {
    runtime.workbench.invalidatePreparation();
    const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    expect(prepared.ok).toBe(true);
    const session = await postJson('/sessions', { operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' });
    expect(session.ok, JSON.stringify(session)).toBe(true);
    const previousPlatform = runtime.settings.livePlatform;
    const previousRoom = runtime.settings.douyinRoomId;
    try {
      const changed = await postJson('/settings', { livePlatform: previousPlatform === 'douyin' ? 'bilibili' : 'douyin',
        douyinRoomId: '123', controlRevision: runtime.roomControl.revision });
      expect(changed.ok).toBe(true);
      expect(runtime.workbench.verifiedSessionBinding(session.sessionId)?.operationId).toBe(prepared.operationId);
      const onair = await postJson('/onair', { sessionId: session.sessionId, intent: 'rehearsal' });
      expect(onair.ok, JSON.stringify(onair)).toBe(true);
      expect(runtime.show.isRehearsal).toBe(true);
      expect(runtime.show.currentSession).toBe(session.sessionId);
      expect(runtime.show.hub.currentConfig).toBeNull();
    } finally {
      await postJson('/offair', { intent: 'rehearsal' });
      runtime.updateSettings({ livePlatform: previousPlatform, douyinRoomId: previousRoom });
    }
  });

  it('can retry after preparation failed before any native session was created', async () => {
    runtime.workbench.invalidatePreparation();
    const configured = vi.spyOn(runtime.storeChannel, 'configured', 'get').mockReturnValue(true);
    const binding = vi.spyOn(runtime.storeChannel, 'binding')
      .mockResolvedValueOnce({ status: 'unavailable' })
      .mockResolvedValue({ status: 'unbound', reason: 'no-binding' });
    try {
      const start = () => postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
      const create = (operationId: string) => postJson('/sessions', { operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' });
      const initial = await start();
      const count = created.length;
      expect(await create(initial.operationId)).toMatchObject({ ok: false, error: '店铺绑定不可用，无法创建会话' });
      expect(created).toHaveLength(count);
      const retry = await start();
      expect(retry.operationId).not.toBe(initial.operationId);
      expect((await create(initial.operationId)).ok).toBe(false);
      expect((await create(retry.operationId)).ok).toBe(true);
      expect(created).toHaveLength(count + 1);
    } finally {
      configured.mockRestore();
      binding.mockRestore();
    }
  });
});
