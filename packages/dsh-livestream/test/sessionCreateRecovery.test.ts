import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * FEAT-023 T001 返修：原生会话创建失败后的核对与恢复。
 *
 * 覆盖两件在正式安装入口上真实发生的事：
 * 1. 原生创建失败时，页面只显示「原会话创建结果未确认」，主人拿不到可操作的原因。
 * 2. 主机重启后，旧操作仍是未决状态时，新的准备身份会先被 409「准备身份不匹配」
 *    挡回去，主人再也开不了本机彩排。
 *
 * 这里用真实宿主路由（src/dsh/index）走同一条准备 → 会话路径：原生创建由替身
 * 扮演，核对依据是宿主里的真实会话投影（sessionQuery.observeSession）。
 */

describe('session create failure recovery (FEAT-023 T001 repair)', () => {
  let dir: string;
  let routes: Map<string, (request: Request) => Promise<Response> | Response>;
  let runtime: typeof import('../src/dsh/runtime');
  const disposers: Array<() => void | Promise<void>> = [];
  const created: Array<{ sessionId: string; agentPreset: string }> = [];
  const agents = new Map<string, any>();
  const workspaces = new Map<string, { path: string; sessionIds: string[] }>();
  const workspaceRegistry = { get: (id: string) => workspaces.get(id) };
  const previous = { ...process.env };

  /** 原生创建的替身行为：由每个用例改写。 */
  let createFailure: Error | null = null;
  let beforeNativeReply: (() => Promise<void>) | null = null;
  /** 宿主对直播预设的诊断：非空表示预设没有装载。 */
  let presetBroken: string | null = null;
  /** 宿主连预设都答不上来（诊断本身失败）。 */
  let presetResolveFails = false;
  let duringPresetResolve: (() => Promise<void>) | null = null;
  /** 宿主的会话投影：会话号 → 观察结果（'absent' 表示宿主明确没有这个会话）。 */
  let observed: Map<string, 'absent' | 'unreadable' | { header: Record<string, unknown>; events: unknown[] }> = new Map();
  let observeWait: (() => Promise<void>) | null = null;

  const call = async (path: string, init?: RequestInit) => {
    const handler = routes.get(`/api/dsh-livestream${path}`);
    if (!handler) throw new Error(`missing route ${path}`);
    return handler(new Request(`http://127.0.0.1/api/dsh-livestream${path}`, init));
  };
  const post = (path: string, body: unknown) => call(path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const postJson = async (path: string, body: unknown) =>
    (await post(path, body)).json() as Promise<Record<string, any>>;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-session-recovery-'));
    process.env.DSH_HOME = dir;
    process.env.DSH_LIVESTREAM_TTS_BACKEND = 'macos';
    delete process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL;
    await mkdir(join(dir, 'dsh-livestream'), { recursive: true });
    await mkdir(join(dir, 'another-workspace'));
    workspaces.set('rehearsal-workspace', { path: dir, sessionIds: [] });
    workspaces.set('another-workspace', { path: join(dir, 'another-workspace'), sessionIds: [] });
    await writeFile(join(dir, 'dsh-livestream', 'settings.json'), JSON.stringify({ stagePort: 0 }));
    const host = await import('../src/dsh/index');
    runtime = await import('../src/dsh/runtime');
    // 宿主预设里的直播入口已装载（真实宿主在挂载预设时加载它）
    const health = await import('../src/dsh/agentHealth');
    health.markAgentEntryStarted();
    routes = new Map();
    host.apply({
      effect(effect: () => unknown, label?: string) {
        if (!label) return;
        const dispose = effect() as () => void | Promise<void>;
        disposers.push(() => { try { void dispose?.(); } catch { /* fixture teardown */ } });
      },
      provide() {},
      get(name: string) {
        if (name === 'workspaceRegistry') return workspaceRegistry;
        if (name === 'sessionController') {
          return { create: async (request: { sessionId: string; agentPreset: string }) => {
            if (createFailure) {
              // 宿主先写下会话头、再在装载 Agent 时失败：留下一个没有发布的壳
              observed.set(request.sessionId, { header: { id: request.sessionId, agentPreset: request.agentPreset, cwd: dir }, events: [] });
              throw createFailure;
            }
            created.push({ sessionId: request.sessionId, agentPreset: request.agentPreset });
            agents.set(request.sessionId, { session: { header: { cwd: dir } } });
            observed.set(request.sessionId, { header: { id: request.sessionId, agentPreset: request.agentPreset, cwd: dir }, events: [{ type: 'permission/preset' }] });
            if (beforeNativeReply) await beforeNativeReply();
            return { sessionId: request.sessionId, agentPreset: request.agentPreset };
          } };
        }
        if (name === 'agentPresets') {
          return { resolve: async (id: string) => {
            if (duringPresetResolve) await duringPresetResolve();
            if (presetResolveFails) throw new Error('preset registry unavailable');
            return { id, ...(presetBroken === null ? {} : { broken: presetBroken }) };
          } };
        }
        if (name === 'sessionQuery') {
          return { observeSession: async (sessionId: string) => {
            if (observeWait) await observeWait();
            const state = observed.get(sessionId);
            if (state === 'absent') throw Object.assign(new Error(`session "${sessionId}" not found`), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' });
            if (state === 'unreadable' || state === undefined) throw new Error('session store unavailable');
            return { ...state, [Symbol.dispose]: () => {} };
          } };
        }
        if (name === 'agents') return { get: (id: string) => agents.get(id) };
        if (name === 'workingDirectory') return { get: (session: any) => session.header.cwd };
        if (name === 'loader') return { entries: () => [][Symbol.iterator]() };
        return undefined;
      },
      connection: { fetch: { register(route: { path: string; fetch: (request: Request) => Response | Promise<Response> }) { routes.set(route.path, route.fetch); return () => {}; } } },
    });
  });

  afterAll(async () => {
    for (const dispose of disposers.reverse()) { try { await dispose(); } catch { /* fixture teardown */ } }
    process.env = previous;
    await rm(dir, { recursive: true, force: true });
  });

  /** 台账里留一条未决的原操作（模拟主机重启后继承下来的记录）。 */
  const seedUnknown = (preparationId: string, sessionId: string) => {
    runtime.workbench.journal.saveSessionCreate({
      preparationId, sessionId, workspaceId: 'rehearsal-workspace',
      preset: 'dsh-livestream-douyin', managed: false, cwd: dir, intent: 'rehearsal',
      state: 'unknown', result: null,
    });
  };

  it('reports an actionable, desensitized reason and lets the next preparation start', async () => {
    createFailure = new Error('failed to create session: the deployment composes no agent preset roster');
    const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    expect(prepared.ok).toBe(true);
    const response = await call('/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' }) });
    const body = await response.json() as Record<string, any>;
    expect(response.status).toBe(503);
    expect(body.code).toBe('session_unknown');
    // 可操作：说明是宿主预设没装载，主人知道该重新加载工作台
    expect(body.error).toContain('预设');
    // 脱敏：不回显宿主内部错误原文
    expect(body.error).not.toContain('agent preset roster');
    expect(body.error).not.toContain('failed to create session');

    // 同一次准备再试：按原身份核对出"原操作确实没成"，收口并作废准备身份
    const retry = await postJson('/sessions', { operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' });
    expect(retry.ok).toBe(false);
    expect(retry.code).toBe('preparation_expired');
    expect(retry.error).toContain('重新开始');
    const failed = runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === prepared.operationId);
    expect(failed?.state).toBe('settled');
    expect(failed?.result).toBe('failed');

    // 重新准备后可以真的开出彩排会话
    createFailure = null;
    const again = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    expect(again.ok).toBe(true);
    expect(again.operationId).not.toBe(prepared.operationId);
    const session = await postJson('/sessions', { operationId: again.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' });
    expect(session.ok, JSON.stringify(session)).toBe(true);
    expect(typeof session.sessionId).toBe('string');
  });

  it('refuses to create a session while the host has not loaded the livestream preset', async () => {
    runtime.workbench.invalidatePreparation();
    presetBroken = 'dsh-livestream-agent (dsh-livestream/agent): never started';
    const createdBefore = created.length;
    const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    expect(prepared.ok).toBe(true);
    const response = await call('/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' }) });
    const body = await response.json() as Record<string, any>;
    expect(response.status).toBe(409);
    expect(body.code).toBe('preset_unavailable');
    // 可操作：说明是宿主没装载预设，并给出主人能做的动作
    expect(body.error).toContain('预设');
    expect(body.error).toContain('重新安装');
    // 脱敏：不回显宿主内部的组成细节
    expect(body.error).not.toContain('never started');
    // 预设没装载时不创建会话（不留下一个没有直播能力的空会话）
    expect(created.length).toBe(createdBefore);
    presetBroken = null;
  });

  it('refuses to create a session when the host cannot answer for the preset at all', async () => {
    runtime.workbench.invalidatePreparation();
    presetResolveFails = true;
    const createdBefore = created.length;
    const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    expect(prepared.ok).toBe(true);
    const response = await call('/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' }) });
    const body = await response.json() as Record<string, any>;
    expect(response.status).toBe(409);
    expect(body.code).toBe('preset_unavailable');
    expect(created.length).toBe(createdBefore);
    presetResolveFails = false;
  });

  it('reports the missing livestream entry after the host opened a session without it', async () => {
    const health = await import('../src/dsh/agentHealth');
    health.resetAgentEntryStartedForTest();
    runtime.workbench.invalidatePreparation();
    const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    expect(prepared.ok).toBe(true);
    const response = await call('/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' }) });
    const body = await response.json() as Record<string, any>;
    expect(response.status).toBe(409);
    expect(body.code).toBe('preset_unavailable');
    expect(body.error).toContain('预设');
    health.markAgentEntryStarted();
  });

  it('adopts and retries the original session only from its own workspace', async () => {
    // 模拟主机重启：新进程没有准备身份，也没有绑定过会话
    runtime.workbench.invalidatePreparation();
    const originalPreparation = 'original-preparation';
    const originalSession = 'livestream-original-session';
    seedUnknown(originalPreparation, originalSession);
    // 宿主里这份会话确实存在并且发布过：原操作成功
    observed.set(originalSession, { header: { id: originalSession, agentPreset: 'dsh-livestream-douyin', cwd: dir }, events: [{ type: 'permission/preset' }] });
    const createdBefore = created.length;

    const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    expect(prepared.ok).toBe(true);
    expect(prepared.operationId).not.toBe(originalPreparation);
    const input = { operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' };

    const mismatch = await call('/sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...input, workspaceId: 'another-workspace' }) });
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toMatchObject({ ok: false });
    expect(runtime.workbench.verifySession(originalSession)).toBe(false);
    expect(runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === originalPreparation))
      .toMatchObject({ state: 'unknown', result: null });
    expect(created.length).toBe(createdBefore);

    const session = await postJson('/sessions', input);
    expect(session.ok, JSON.stringify(session)).toBe(true);
    // 接管原会话，不重复创建
    expect(session.sessionId).toBe(originalSession);
    expect(created.length).toBe(createdBefore);
    const records = runtime.workbench.journal.sessionCreates();
    expect(records.find((entry) => entry.preparationId === originalPreparation)?.state).toBe('settled');
    expect(records.find((entry) => entry.preparationId === originalPreparation)?.result).toBe('created');

    const retry = await postJson('/sessions', input);
    expect(retry).toMatchObject({ ok: true, sessionId: originalSession });
    const otherWorkspace = await postJson('/sessions', { operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'another-workspace' });
    expect(otherWorkspace).toMatchObject({ ok: false, error: '准备已归属其他工作区' });
    expect(created.length).toBe(createdBefore);
  });

  it.each(['rehearsal', 'platform'] as const)('requires a fresh %s preparation when the original intent was not recorded', async (intent) => {
    runtime.workbench.invalidatePreparation();
    const previousPlatform = runtime.settings.livePlatform;
    const previousRoom = runtime.settings.douyinRoomId;
    const workspaceId = 'rehearsal-workspace';
    const preparationId = `legacy-origin-${intent}`;
    const sessionId = `livestream-${preparationId}`;
    // Both historical start paths used the same preset and journaled neither cwd nor intent.
    const original = { preparationId, sessionId, workspaceId, preset: 'dsh-livestream-douyin',
      managed: false, state: 'unknown', result: null } as const;
    runtime.workbench.journal.saveSessionCreate(original);
    observed.set(sessionId, { header: { id: sessionId, agentPreset: original.preset, cwd: dir }, events: [{ type: 'permission/preset' }] });
    const installed = vi.spyOn(runtime.workbench, 'installed', 'get').mockReturnValue(true);
    const voice = vi.spyOn(runtime.workbench as unknown as { voiceStillValid(): string | null }, 'voiceStillValid').mockReturnValue(null);
    const start = () => postJson('/workbench', { action: 'start-show', intent });
    const create = (operationId: string) => post('/sessions', { operationId, intent, workspaceId });
    const originalCount = created.length;
    try {
      runtime.updateSettings({ livePlatform: 'douyin', douyinRoomId: '123' });
      const next = await start();
      expect(next.ok, JSON.stringify(next)).toBe(true);
      const attempt = await create(next.operationId);
      expect(attempt.status).toBe(409);
      expect(await attempt.json()).toMatchObject({ ok: false, code: 'preparation_expired' });
      expect(runtime.workbench.preparedIntent).toBeNull();
      expect(runtime.workbench.verifySession(sessionId)).toBe(false);
      expect(runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === preparationId))
        .toEqual({ ...original, state: 'settled', result: 'created' });
      expect(created).toHaveLength(originalCount);
      expect(runtime.show.isOnAir).toBe(false);

      const fresh = await start();
      expect(fresh.ok, JSON.stringify(fresh)).toBe(true);
      expect(fresh.operationId).not.toBe(next.operationId);
      const response = await create(fresh.operationId);
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(body.sessionId).not.toBe(sessionId);
      expect(created).toHaveLength(originalCount + 1);
      expect(runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === fresh.operationId))
        .toMatchObject({ sessionId: body.sessionId, intent, state: 'settled', result: 'created' });
    } finally {
      runtime.workbench.invalidatePreparation();
      runtime.updateSettings({ livePlatform: previousPlatform, douyinRoomId: previousRoom });
      voice.mockRestore();
      installed.mockRestore();
    }
  });

  it.each(['same room', 'different room', 'return to original room', 'no recorded target'] as const)(
    'adopts a published platform session only with proof of the original target: %s', async (scenario) => {
      const previousPlatform = runtime.settings.livePlatform;
      const previousRoom = runtime.settings.douyinRoomId;
      const installed = vi.spyOn(runtime.workbench, 'installed', 'get').mockReturnValue(true);
      const voice = vi.spyOn(runtime.workbench as unknown as { voiceStillValid(): string | null }, 'voiceStillValid').mockReturnValue(null);
      const configured = vi.spyOn(runtime.storeChannel, 'configured', 'get').mockReturnValue(true);
      const binding = vi.spyOn(runtime.storeChannel, 'binding').mockResolvedValue({ status: 'unbound', reason: 'no-binding' });
      const workspaceId = 'rehearsal-workspace';
      const preparationId = `original-platform-${scenario.replaceAll(' ', '-')}`;
      const sessionId = `livestream-${preparationId}`;
      runtime.workbench.invalidatePreparation();
      try {
        runtime.updateSettings({ livePlatform: 'douyin', douyinRoomId: '123' });
        const original = {
          preparationId, sessionId, workspaceId, preset: 'dsh-livestream', managed: false, cwd: dir,
          intent: 'platform', state: 'unknown', result: null,
          ...(scenario === 'no recorded target' ? {} : {
            platformTarget: { platform: 'douyin', roomId: '123', revision: runtime.settings.platformTargetRevision },
          }),
        } as const;
        runtime.workbench.journal.saveSessionCreate(original);
        observed.set(sessionId, { header: { id: sessionId, agentPreset: original.preset, cwd: dir }, events: [{ type: 'permission/preset' }] });
        if (scenario === 'different room' || scenario === 'return to original room') {
          runtime.updateSettings({ douyinRoomId: '456' });
          if (scenario === 'return to original room') runtime.updateSettings({ douyinRoomId: '123' });
        }
        const count = created.length;
        const prepared = await postJson('/workbench', { action: 'start-show', intent: 'platform' });
        expect(prepared.ok).toBe(true);
        const result = await post('/sessions', { operationId: prepared.operationId, intent: 'platform', workspaceId });
        const body = await result.json();
        expect(result.status, JSON.stringify(body)).toBe(200);
        const adopt = scenario === 'same room';
        expect(body.sessionId === sessionId).toBe(adopt);
        expect(runtime.workbench.verifySession(sessionId)).toBe(adopt);
        expect(runtime.workbench.verifySession(body.sessionId)).toBe(true);
        expect(created).toHaveLength(count + (adopt ? 0 : 1));
        if (!adopt) expect(created[count]).toEqual({ sessionId: body.sessionId, agentPreset: 'dsh-livestream' });
        expect(runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === preparationId))
          .toEqual({ ...original, state: 'settled', result: 'created' });
      } finally {
        runtime.workbench.invalidatePreparation();
        runtime.updateSettings({ livePlatform: previousPlatform, douyinRoomId: previousRoom });
        installed.mockRestore();
        voice.mockRestore();
        configured.mockRestore();
        binding.mockRestore();
      }
    },
  );

  it.each(['rehearsal-workspace', 'reopened-workspace'])('allows a new preparation from %s after unregistering the original workspace', async (workspaceId) => {
    runtime.workbench.invalidatePreparation();
    const originalPreparation = `removed-workspace-${workspaceId}`;
    const originalSession = `livestream-removed-workspace-${workspaceId}`;
    seedUnknown(originalPreparation, originalSession);
    observed.set(originalSession, 'unreadable');
    const originalWorkspace = workspaces.get('rehearsal-workspace')!;
    const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    const input = { operationId: prepared.operationId, intent: 'rehearsal', workspaceId };
    const count = created.length;
    workspaces.delete('rehearsal-workspace');
    workspaces.set('reopened-workspace', { path: dir, sessionIds: [originalSession] });
    try {
      expect(await postJson('/sessions', input)).toMatchObject({ ok: false, code: 'session_unknown' });
      expect(runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === originalPreparation))
        .toMatchObject({ state: 'unknown', result: null });
      observed.set(originalSession, { header: { id: originalSession, agentPreset: 'dsh-livestream-douyin', cwd: dir }, events: [{ type: 'permission/preset' }] });
      const response = await call('/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
      expect(response.status).toBe(409);
      const body = await response.json();
      expect(body).toMatchObject({ ok: false, code: 'preparation_expired' });
      expect(body).not.toHaveProperty('sessionId');
      expect(created).toHaveLength(count);
      expect(runtime.workbench.verifySession(originalSession)).toBe(false);
      expect(runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === originalPreparation))
        .toMatchObject({ state: 'settled', result: 'created', sessionId: originalSession, workspaceId: 'rehearsal-workspace', cwd: dir });

      const next = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
      expect(next).toMatchObject({ ok: true });
      expect(next.operationId).not.toBe(prepared.operationId);
      const nextInput = { ...input, operationId: next.operationId, workspaceId: 'reopened-workspace' };
      expect((await postJson('/sessions', { ...nextInput, workspaceId: 'rehearsal-workspace' })).ok).toBe(false);
      const session = await postJson('/sessions', nextInput);
      expect(session.ok, JSON.stringify(session)).toBe(true);
      expect(session.sessionId).not.toBe(originalSession);
      expect(await postJson('/sessions', nextInput)).toMatchObject({ ok: true, sessionId: session.sessionId });
      expect(created).toHaveLength(count + 1);
    } finally {
      workspaces.set('rehearsal-workspace', originalWorkspace);
      workspaces.delete('reopened-workspace');
    }
  });

  it('keeps the original operation pending when the workspace registry cannot answer', async () => {
    runtime.workbench.invalidatePreparation();
    const originalPreparation = 'unreadable-workspace-prep';
    const originalSession = 'livestream-unreadable-workspace';
    seedUnknown(originalPreparation, originalSession);
    observed.set(originalSession, { header: { id: originalSession, agentPreset: 'dsh-livestream-douyin', cwd: dir }, events: [{ type: 'permission/preset' }] });
    const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    const input = { operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' };
    const count = created.length;
    const unavailable = vi.spyOn(workspaceRegistry, 'get').mockImplementation(() => { throw new Error('registry offline'); });
    try {
      const response = await call('/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
      expect(response.status).toBe(503);
      expect(runtime.workbench.verifySession(originalSession)).toBe(false);
      expect(runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === originalPreparation))
        .toMatchObject({ state: 'unknown', result: null });
    } finally { unavailable.mockRestore(); }
    expect(await postJson('/sessions', input)).toMatchObject({ ok: true, sessionId: originalSession });
    expect(created).toHaveLength(count);
  });

  it('rechecks a completed adoption on retry after the workspace is unregistered', async () => {
    runtime.workbench.invalidatePreparation();
    const originalSession = 'livestream-adopted-workspace-removed';
    seedUnknown('adopted-workspace-removed-prep', originalSession);
    observed.set(originalSession, { header: { id: originalSession, agentPreset: 'dsh-livestream-douyin', cwd: dir }, events: [{ type: 'permission/preset' }] });
    const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    const input = { operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' };
    const count = created.length;
    expect(await postJson('/sessions', input)).toMatchObject({ ok: true, sessionId: originalSession });
    const originalWorkspace = workspaces.get('rehearsal-workspace')!;
    workspaces.delete('rehearsal-workspace');
    try {
      expect(await postJson('/sessions', { ...input, workspaceId: 'another-workspace' }))
        .toMatchObject({ ok: false, code: 'preparation_expired' });
      expect(created).toHaveLength(count);
      expect(runtime.workbench.verifySession(originalSession)).toBe(false);
      const next = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
      expect(next.operationId).not.toBe(prepared.operationId);
    } finally { workspaces.set('rehearsal-workspace', originalWorkspace); }
  });

  it.each(['before onair', 'during the onair catalog check'] as const)('rejects first onair when the adopted workspace is removed %s', async (when) => {
    runtime.workbench.invalidatePreparation();
    const originalPreparation = `adopted-onair-${when}`;
    const sessionId = `livestream-adopted-onair-${when.replaceAll(' ', '-')}`;
    seedUnknown(originalPreparation, sessionId);
    observed.set(sessionId, { header: { id: sessionId, agentPreset: 'dsh-livestream-douyin', cwd: dir }, events: [{ type: 'permission/preset' }] });
    const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    const input = { operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' };
    const count = created.length;
    expect(await postJson('/sessions', input)).toMatchObject({ ok: true, sessionId });

    const workspace = workspaces.get('rehearsal-workspace')!;
    const unregister = () => {
      workspaces.delete('rehearsal-workspace');
      workspaces.set('reopened-workspace', { ...workspace, sessionIds: [sessionId] });
    };
    const spies = [];
    try {
      if (when === 'before onair') {
        unregister();
      } else {
        const { revision } = runtime.operations.view().products;
        expect(await postJson('/operations', { domain: 'show-products', ids: [], currentId: null, key: 'local', revision }))
          .toMatchObject({ ok: true });
        spies.push(vi.spyOn(runtime.storeChannel, 'configured', 'get').mockReturnValue(true));
        spies.push(vi.spyOn(runtime.storeChannel, 'binding').mockResolvedValue({ status: 'unbound' })
          .mockResolvedValueOnce({ status: 'unbound' })
          .mockImplementationOnce(async () => {
            unregister();
            return { status: 'unbound' };
          }));
      }

      const response = await post('/onair', { sessionId, intent: 'rehearsal' });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ ok: false, code: 'preparation_expired', operationId: prepared.operationId });
      expect(runtime.show.isOnAir).toBe(false);
      expect(runtime.workbench.verifySession(sessionId)).toBe(false);
      expect(runtime.workbench.journal.sessionCreates().find((record) => record.preparationId === originalPreparation))
        .toMatchObject({ state: 'settled', result: 'created', sessionId, workspaceId: 'rehearsal-workspace', cwd: dir });

      const next = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
      expect(next.operationId).not.toBe(prepared.operationId);
      const createdSession = await postJson('/sessions', { ...input, operationId: next.operationId, workspaceId: 'reopened-workspace' });
      expect(createdSession.ok, JSON.stringify(createdSession)).toBe(true);
      expect(createdSession.sessionId).not.toBe(sessionId);
      expect((await post('/onair', { sessionId: createdSession.sessionId, intent: 'rehearsal' })).status).toBe(200);
      expect(runtime.show.currentSession).toBe(createdSession.sessionId);
      expect(created).toHaveLength(count + 1);
    } finally {
      if (runtime.show.isOnAir) await post('/offair', { intent: 'rehearsal' });
      spies.forEach((spy) => spy.mockRestore());
      workspaces.set('rehearsal-workspace', workspace);
      workspaces.delete('reopened-workspace');
    }
  });

  it.each(['switch platform and remove workspace', 'switch platform back', 'switch room back'] as const)('keeps prepared onair admission across settings edits: %s', async (change) => {
    runtime.workbench.invalidatePreparation();
    const previousPlatform = runtime.settings.livePlatform;
    const previousRoom = runtime.settings.douyinRoomId;
    const previousBiliRoom = runtime.settings.roomId;
    const previousVerify = runtime.sessionTools.verify;
    const saveTarget = (patch: Record<string, unknown>) => post('/settings', {
      ...patch, controlRevision: runtime.roomControl.revision,
    });
    const sessionContext = await import('../src/dsh/sessionContext');
    const paths = await import('../src/dsh/sessionContextPaths');
    const workspaceId = 'rehearsal-workspace';
    const workspace = workspaces.get(workspaceId)!;
    const sessionId = `livestream-platform-admission-${change.replaceAll(' ', '-')}`;
    const preset = 'dsh-livestream';
    const installed = vi.spyOn(runtime.workbench, 'installed', 'get').mockReturnValue(true);
    const writePersona = vi.spyOn(runtime.frozenPersonas, 'write');
    const verifyDirectory = paths.verifyDirectory;
    try {
      expect((await saveTarget({ livePlatform: 'douyin', douyinRoomId: '123' })).status).toBe(200);
      const saved = await sessionContext.validateSaveCandidate({
        expectedRevision: 0, config: { enabled: true, cwd: dir, skillSources: [], readRoots: [] },
      });
      if (!saved.ok) throw new Error(saved.error);
      const snapshot = await sessionContext.prepareSnapshot(saved.record, sessionId, 'douyin', preset);
      if (!snapshot.ok) throw new Error(snapshot.error);
      sessionContext.registerActiveSession(snapshot.snapshot, { ok: true });
      runtime.sessionTools.verify = () => ({ bound: true });
      const preparation = runtime.workbench.verifyStart('platform', true);
      if (!preparation.ok) throw new Error(preparation.error);
      runtime.workbench.journal.saveSessionCreate({
        preparationId: preparation.operationId, sessionId, workspaceId, preset, managed: true, cwd: dir,
        intent: 'platform', state: 'settled', result: 'created',
      });
      expect(runtime.workbench.bindSession(preparation.operationId, sessionId, workspaceId)).toBe(true);
      expect((await saveTarget({ sourceIntent: 'bilibili', roomId: 123 })).status).toBe(200);
      expect((await post('/disconnect', { controlRevision: runtime.roomControl.revision })).status).toBe(200);
      expect(runtime.workbench.verifiedSessionBinding(sessionId)?.operationId).toBe(preparation.operationId);
      const showState = () => ({
        onAir: runtime.show.isOnAir,
        generation: runtime.show.currentSessionGeneration,
        outputEpoch: runtime.show.stage.outputEpoch,
      });
      let afterPlatformChange: ReturnType<typeof showState> | undefined;
      const directoryCheck = vi.spyOn(paths, 'verifyDirectory').mockImplementationOnce(async (binding) => {
        if (change === 'switch room back') {
          expect((await saveTarget({ sourceIntent: 'douyin', douyinRoomId: '456' })).status).toBe(200);
          expect((await saveTarget({ sourceIntent: 'douyin', douyinRoomId: '123' })).status).toBe(200);
        } else {
          expect((await saveTarget({ livePlatform: 'bilibili' })).status).toBe(200);
          if (change === 'switch platform back') {
            expect((await saveTarget({ livePlatform: 'douyin' })).status).toBe(200);
          } else {
            workspaces.delete(workspaceId);
          }
        }
        afterPlatformChange = showState();
        return verifyDirectory(binding);
      });
      try {
        const response = await post('/onair', { sessionId, intent: 'platform' });
        expect(directoryCheck).toHaveBeenCalledOnce();
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ ok: false, code: 'preparation_mismatch' });
        expect(afterPlatformChange?.onAir).toBe(false);
        expect(showState()).toEqual(afterPlatformChange);
        expect(writePersona).not.toHaveBeenCalled();
        expect(runtime.workbench.verifySession(sessionId)).toBe(false);
      } finally { directoryCheck.mockRestore(); }
    } finally {
      runtime.show.endLiveImmediately();
      runtime.workbench.invalidatePreparation();
      runtime.sessionTools.verify = previousVerify;
      sessionContext.discardActiveSession(sessionId);
      workspaces.set(workspaceId, workspace);
      installed.mockRestore();
      writePersona.mockRestore();
      await saveTarget({ livePlatform: previousPlatform });
      await saveTarget({ sourceIntent: 'douyin', douyinRoomId: previousRoom });
      await saveTarget({ sourceIntent: 'bilibili', roomId: previousBiliRoom });
    }
  });

  it.each(['before creating', 'while resolving the preset'] as const)('rejects a numbered creation after switching to Bilibili %s', async (timing) => {
    runtime.workbench.invalidatePreparation();
    const previousPlatform = runtime.settings.livePlatform;
    const previousRoom = runtime.settings.douyinRoomId;
    const saveTarget = (patch: Record<string, unknown>) => post('/settings', {
      ...patch, controlRevision: runtime.roomControl.revision,
    });
    const installed = vi.spyOn(runtime.workbench, 'installed', 'get').mockReturnValue(true);
    const voice = vi.spyOn(runtime.workbench as unknown as { voiceStillValid(): string | null }, 'voiceStillValid').mockReturnValue(null);
    const register = vi.spyOn(runtime.storeSessionControl, 'register');
    const writePersona = vi.spyOn(runtime.frozenPersonas, 'write');
    const stageState = () => ({
      session: runtime.show.currentSession,
      onAir: runtime.show.isOnAir,
      generation: runtime.show.currentSessionGeneration,
      outputEpoch: runtime.show.stage.outputEpoch,
    });
    let afterSwitch: ReturnType<typeof stageState> | undefined;
    const switchTarget = async () => {
      duringPresetResolve = null;
      expect((await saveTarget({ livePlatform: 'bilibili' })).status).toBe(200);
      expect(runtime.workbench.preparedIntent).toBeNull();
      afterSwitch = stageState();
    };
    try {
      expect((await saveTarget({ livePlatform: 'douyin', douyinRoomId: '123' })).status).toBe(200);
      const prepared = await postJson('/workbench', { action: 'start-show', intent: 'platform' });
      expect(prepared.ok, JSON.stringify(prepared)).toBe(true);
      const count = created.length;
      const records = runtime.workbench.journal.sessionCreates();
      if (timing === 'before creating') await switchTarget();
      else duringPresetResolve = switchTarget;

      const workspaceId = 'rehearsal-workspace';
      const stale = await post('/sessions', { operationId: prepared.operationId, intent: 'platform', workspaceId });
      expect(stale.status).toBe(409);
      const result = await stale.json();
      expect(result).toMatchObject({ ok: false, code: 'preparation_mismatch' });
      expect(result).not.toHaveProperty('sessionId');
      expect(created).toHaveLength(count);
      expect(register).not.toHaveBeenCalled();
      expect(runtime.workbench.journal.sessionCreates()).toEqual(records);
      expect(afterSwitch?.onAir).toBe(false);
      expect(stageState()).toEqual(afterSwitch);
      expect(writePersona).not.toHaveBeenCalled();

      const legacy = await post('/sessions', { intent: 'platform', workspaceId });
      const body = await legacy.json();
      expect(legacy.status, JSON.stringify(body)).toBe(200);
      expect(created).toHaveLength(count + 1);
      expect(runtime.workbench.journal.sessionCreates()).toEqual([
        expect.objectContaining({ sessionId: body.sessionId, unpreparedStageAllowed: true }),
        ...records,
      ]);
      expect((await post('/onair', { sessionId: body.sessionId })).status).toBe(200);
      expect(runtime.show.currentSession).toBe(body.sessionId);
    } finally {
      duringPresetResolve = null;
      runtime.show.endLiveImmediately();
      runtime.workbench.invalidatePreparation();
      installed.mockRestore();
      voice.mockRestore();
      register.mockRestore();
      writePersona.mockRestore();
      await saveTarget({ livePlatform: previousPlatform });
      await saveTarget({ sourceIntent: 'douyin', douyinRoomId: previousRoom });
    }
  });

  it.each(['binding lookup', 'binding lookup with switch back', 'directory validation', 'registration', 'rejected registration'] as const)(
    'rejects unnumbered Bilibili creation when the target changes during %s', async (timing) => {
      runtime.workbench.invalidatePreparation();
      const previousPlatform = runtime.settings.livePlatform;
      const previousRoom = runtime.settings.douyinRoomId;
      const previousVerify = runtime.sessionTools.verify;
      const saveTarget = (patch: Record<string, unknown>) => post('/settings', {
        ...patch, controlRevision: runtime.roomControl.revision,
      });
      const paths = await import('../src/dsh/sessionContextPaths');
      const snapshots = join(runtime.dataDir, 'session-context');
      await mkdir(snapshots, { recursive: true, mode: 0o700 });
      const binding = {
        status: 'bound' as const, endpointId: 'fixture', channel: 'live' as const,
        storeId: 'A', bindingId: 'a', bindingRevision: 1, skillBundleVersion: '1.0.0' as const,
      };
      const bindDirectory = paths.bindDirectory;
      const installed = vi.spyOn(runtime.workbench, 'installed', 'get').mockReturnValue(true);
      const configured = vi.spyOn(runtime.storeChannel, 'configured', 'get').mockReturnValue(true);
      const lookup = vi.spyOn(runtime.storeChannel, 'binding').mockResolvedValue(binding);
      const skills = vi.spyOn(runtime.storeChannel, 'skills').mockResolvedValue([]);
      const ready = vi.spyOn(runtime.storeSessionControl, 'ready').mockResolvedValue(undefined);
      const register = vi.spyOn(runtime.storeSessionControl, 'register').mockResolvedValue(undefined);
      const activate = vi.spyOn(runtime.storeSessionControl, 'activate').mockResolvedValue(undefined);
      const assertOpen = vi.spyOn(runtime.storeSessionControl, 'assertOpen').mockImplementation(() => {});
      const directoryCheck = vi.spyOn(paths, 'bindDirectory');
      const writePersona = vi.spyOn(runtime.frozenPersonas, 'write');
      runtime.sessionTools.verify = () => ({ bound: true });
      const stageState = () => ({
        session: runtime.show.currentSession, onAir: runtime.show.isOnAir,
        generation: runtime.show.currentSessionGeneration, outputEpoch: runtime.show.stage.outputEpoch,
      });
      let afterSwitch: ReturnType<typeof stageState> | undefined;
      const switchTarget = async () => {
        expect((await saveTarget({ livePlatform: 'douyin', douyinRoomId: '123' })).status).toBe(200);
        if (timing === 'binding lookup with switch back') {
          expect((await saveTarget({ livePlatform: 'bilibili' })).status).toBe(200);
        }
        afterSwitch = stageState();
      };
      try {
        expect((await saveTarget({ livePlatform: 'bilibili' })).status).toBe(200);
        if (timing === 'directory validation') {
          directoryCheck.mockImplementationOnce(async (path) => {
            await switchTarget();
            return bindDirectory(path);
          });
        } else if (timing === 'registration' || timing === 'rejected registration') {
          register.mockImplementationOnce(async () => {
            await switchTarget();
            if (timing === 'rejected registration') throw new Error('registration reply lost');
          });
        } else {
          lookup.mockImplementationOnce(async () => {
            await switchTarget();
            return binding;
          });
        }
        const count = created.length;
        const records = runtime.workbench.journal.sessionCreates();
        const files = (await readdir(snapshots)).sort();
        const input = { workspaceId: 'rehearsal-workspace' };
        const response = await post('/sessions', input);
        expect(response.status).toBe(409);
        const result = await response.json();
        expect(result).toMatchObject({ ok: false, code: 'preparation_mismatch' });
        expect(result).not.toHaveProperty('sessionId');
        expect(lookup).toHaveBeenCalledTimes(timing.startsWith('binding lookup') ? 1 : 2);
        expect(created).toHaveLength(count);
        expect(register).toHaveBeenCalledTimes(timing.endsWith('registration') ? 1 : 0);
        expect(activate).not.toHaveBeenCalled();
        expect((await readdir(snapshots)).sort()).toEqual(files);
        expect(runtime.workbench.journal.sessionCreates()).toEqual(timing.endsWith('registration') ? [
          expect.objectContaining({
            sessionId: register.mock.calls[0]?.[0], state: 'settled', result: 'failed', unpreparedStageAllowed: false,
          }),
          ...records,
        ] : records);
        expect(afterSwitch?.onAir).toBe(false);
        expect(stageState()).toEqual(afterSwitch);
        expect(writePersona).not.toHaveBeenCalled();

        if (timing === 'binding lookup') {
          expect((await saveTarget({ livePlatform: 'bilibili' })).status).toBe(200);
          configured.mockReturnValue(false);
          const legacy = await post('/sessions', input);
          expect(legacy.status).toBe(200);
          const { sessionId } = await legacy.json();
          expect(created).toHaveLength(count + 1);
          expect((await post('/onair', { sessionId })).status).toBe(200);
        }
      } finally {
        runtime.show.endLiveImmediately();
        runtime.sessionTools.verify = previousVerify;
        for (const spy of [installed, configured, lookup, skills, ready, register, activate, assertOpen, directoryCheck, writePersona]) {
          spy.mockRestore();
        }
        await saveTarget({ livePlatform: previousPlatform });
        await saveTarget({ sourceIntent: 'douyin', douyinRoomId: previousRoom });
      }
    },
  );

  it.each([
    'standalone native reply', 'bound native reply', 'bound activation reply', 'lost native reply',
    'prepared native reply', 'prepared activation reply', 'prepared lost activation reply', 'prepared lost native reply',
  ] as const)(
    'keeps the native result while rejecting obsolete stage admission: %s', async (interruption) => {
      const { WorkbenchJournal } = await import('../src/dsh/workbenchJournal');
      const previousPlatform = runtime.settings.livePlatform;
      const previousRoom = runtime.settings.roomId;
      const previousDouyin = runtime.settings.douyinRoomId;
      const previousVerify = runtime.sessionTools.verify;
      const numbered = interruption.startsWith('prepared');
      const loseNativeReply = interruption.endsWith('lost native reply');
      const activateFirst = interruption.endsWith('activation reply');
      const loseActivationReply = interruption === 'prepared lost activation reply';
      const bound = numbered || interruption.startsWith('bound');
      const platform = numbered ? 'douyin' : 'bilibili';
      const binding = { status: 'bound', endpointId: 'fixture', channel: 'live', storeId: 'a', bindingId: 'live-a', bindingRevision: 1, skillBundleVersion: '1.0.0' } as const;
      const configured = vi.spyOn(runtime.storeChannel, 'configured', 'get').mockReturnValue(bound);
      const lookup = vi.spyOn(runtime.storeChannel, 'binding').mockResolvedValue(binding);
      const skills = vi.spyOn(runtime.storeChannel, 'skills').mockResolvedValue([]);
      const ready = vi.spyOn(runtime.storeSessionControl, 'ready').mockResolvedValue(undefined);
      const register = vi.spyOn(runtime.storeSessionControl, 'register').mockResolvedValue(undefined);
      const activate = vi.spyOn(runtime.storeSessionControl, 'activate').mockResolvedValue(undefined);
      const assertOpen = vi.spyOn(runtime.storeSessionControl, 'assertOpen').mockImplementation(() => {});
      const isLightActive = vi.spyOn(runtime.storeSessionControl, 'isLightActive').mockReturnValue(true);
      const installed = vi.spyOn(runtime.workbench, 'installed', 'get').mockReturnValue(numbered);
      const voice = vi.spyOn(runtime.workbench as unknown as { voiceStillValid(): string | null }, 'voiceStillValid').mockReturnValue(null);
      runtime.sessionTools.verify = () => ({ bound: true });
      runtime.workbench.invalidatePreparation();
      const saveRoom = () => post('/settings', {
        ...(numbered ? { douyinRoomId: '456' } : { roomId: 456 }),
        controlRevision: runtime.roomControl.revision,
      });
      let originalPreparation: string | undefined;
      const create = async () => {
        const input = { workspaceId: 'rehearsal-workspace', intent: 'platform' };
        if (!numbered) return post('/sessions', input);
        const prepared = await postJson('/workbench', { action: 'start-show', intent: 'platform' });
        expect(prepared.ok).toBe(true);
        originalPreparation ??= prepared.operationId;
        return post('/sessions', { ...input, operationId: prepared.operationId });
      };
      try {
        runtime.updateSettings({ livePlatform: platform, roomId: 123, douyinRoomId: '123' });
        const revision = runtime.settings.platformTargetRevision;
        const count = created.length;
        const moveRoom = async () => {
          expect((await saveRoom()).status).toBe(200);
          expect(runtime.settings.livePlatform).toBe(platform);
          expect(numbered ? runtime.settings.douyinRoomId : String(runtime.settings.roomId)).toBe('456');
        };
        if (activateFirst) activate.mockImplementationOnce(async () => {
          await moveRoom();
          if (loseActivationReply) throw new Error('lost activation receipt');
        });
        else beforeNativeReply = async () => {
          await moveRoom();
          if (loseNativeReply) throw new Error('lost native receipt');
        };

        const response = await create();
        beforeNativeReply = null;
        const body = await response.json();
        const original = created[count];
        const lostPreparedReply = numbered && (loseNativeReply || loseActivationReply);
        expect(response.status).toBe(lostPreparedReply ? 503 : 409);
        expect(body).toMatchObject({
          ok: false, code: lostPreparedReply ? 'session_unknown' : 'preparation_mismatch',
          sessionId: original?.sessionId, sessionOutcome: loseNativeReply ? 'unknown' : 'created',
          ...(numbered ? { operationId: originalPreparation } : {}),
          ...(numbered && activateFirst ? { storeActivation: loseActivationReply ? 'unconfirmed' : 'confirmed' } : {}),
        });
        expect(body.error).toContain(original.sessionId);
        expect(original).toEqual({ sessionId: body.sessionId, agentPreset: 'dsh-livestream' });
        expect(created).toHaveLength(count + 1);
        expect(register).toHaveBeenCalledTimes(bound ? 1 : 0);
        expect(activate).toHaveBeenCalledTimes(activateFirst ? 1 : 0);
        const record = new WorkbenchJournal(runtime.dataDir).sessionCreates().find((entry) => entry.sessionId === original.sessionId);
        expect(record).toMatchObject({
          state: loseNativeReply || loseActivationReply ? 'unknown' : 'settled',
          result: loseNativeReply ? null : 'created',
          ...(numbered ? {} : { unpreparedStageAllowed: false }),
          ...(numbered && activateFirst ? { storeActivation: loseActivationReply ? 'unconfirmed' : 'confirmed' } : {}),
          platformTarget: { platform, roomId: '123', revision },
        });
        const staleOnAir = await post('/onair', { sessionId: original.sessionId });
        expect(staleOnAir.status).toBe(409);
        const rejected = await staleOnAir.json();
        expect(rejected.ok).toBe(false);
        if (!numbered || !loseNativeReply) expect(rejected.code).toBe('preparation_mismatch');
        expect(runtime.show.isOnAir).toBe(false);

        const fresh = await create();
        const next = await fresh.json();
        expect(fresh.status, JSON.stringify(next)).toBe(200);
        expect(next.sessionId).not.toBe(original.sessionId);
        expect(await postJson('/onair', { sessionId: next.sessionId })).toMatchObject({ ok: true });
        expect(runtime.show.currentSession).toBe(next.sessionId);
        if (loseActivationReply) {
          expect(activate.mock.calls.filter(([id]) => id === original.sessionId)).toHaveLength(1);
          expect(new WorkbenchJournal(runtime.dataDir).sessionCreates().find((entry) => entry.sessionId === original.sessionId))
            .toMatchObject({ state: 'settled', result: 'created', storeActivation: 'unconfirmed' });
        }
      } finally {
        beforeNativeReply = null;
        runtime.show.endLiveImmediately();
        runtime.sessionTools.verify = previousVerify;
        runtime.workbench.invalidatePreparation();
        for (const mock of [configured, lookup, skills, ready, register, activate, assertOpen, isLightActive, installed, voice]) mock.mockRestore();
        runtime.updateSettings({ livePlatform: previousPlatform, roomId: previousRoom, douyinRoomId: previousDouyin });
      }
    },
  );

  it.each(['another room', 'the original room after switching back', 'the same saved target'] as const)(
    'admits an unprepared Bilibili session only for its original target: %s', async (destination) => {
      const previousPlatform = runtime.settings.livePlatform;
      const previousRoom = runtime.settings.roomId;
      const previousBroadcast = runtime.settings.broadcast;
      runtime.workbench.invalidatePreparation();
      try {
        runtime.updateSettings({ livePlatform: 'bilibili', roomId: 123, broadcast: false });
        const count = created.length;
        const creation = await post('/sessions', { workspaceId: 'rehearsal-workspace', intent: 'platform' });
        expect(creation.status).toBe(200);
        const { sessionId } = await creation.json();
        expect(created).toHaveLength(count + 1);
        if (destination !== 'the same saved target') {
          expect((await post('/settings', { roomId: 456, controlRevision: runtime.roomControl.revision })).status).toBe(200);
          if (destination === 'the original room after switching back') {
            expect((await post('/settings', { roomId: 123, controlRevision: runtime.roomControl.revision })).status).toBe(200);
          }
          const epoch = runtime.show.stage.outputEpoch;
          expect((await post('/broadcast/start', { sessionId })).status).toBe(409);
          const response = await post('/onair', { sessionId, intent: 'platform' });
          expect(response.status).toBe(409);
          expect((await response.json()).code).toBe('preparation_mismatch');
          expect(runtime.show.isOnAir).toBe(false);
          expect(runtime.show.stage.outputEpoch).toBe(epoch);
          expect(created).toHaveLength(count + 1);
        } else {
          expect((await post('/onair', { sessionId, intent: 'platform' })).status).toBe(200);
          expect(runtime.show.currentSession).toBe(sessionId);
        }
      } finally {
        runtime.show.endLiveImmediately();
        runtime.updateSettings({ livePlatform: previousPlatform, roomId: previousRoom, broadcast: previousBroadcast });
      }
    },
  );

  it('uses the room found by a Bilibili push and its delayed stop only for their original sessions', async () => {
    const bili = await import('../src/body/biliRoom');
    const obs = await import('../src/body/obs');
    const previous = { livePlatform: runtime.settings.livePlatform, roomId: runtime.settings.roomId,
      broadcast: runtime.settings.broadcast, ownRooms: runtime.settings.ownRooms };
    const connect = vi.spyOn(runtime.show, 'connect').mockImplementation(() => runtime.show.status().live);
    let confirmPush!: () => void;
    const confirmation = new Promise<void>((resolve) => { confirmPush = resolve; });
    const startStreaming = vi.spyOn(obs, 'startStreaming').mockImplementationOnce(() => confirmation).mockResolvedValue(undefined);
    const stopStreaming = vi.spyOn(obs, 'stopStreaming').mockResolvedValue(undefined);
    const stopRoom = vi.spyOn(bili.BiliRoom.prototype, 'stop').mockResolvedValue(undefined);
    const mocks = [
      vi.spyOn(runtime.hooks, 'secret').mockResolvedValue('synthetic-bili-cookie'),
      vi.spyOn(bili.BiliRoom.prototype, 'whoami').mockResolvedValue({ loggedIn: true, uid: '7', name: 'fixture' }),
      vi.spyOn(bili.BiliRoom.prototype, 'ensureRoom').mockResolvedValue(789),
      vi.spyOn(bili.BiliRoom.prototype, 'preLive').mockResolvedValue({ title: '', areaId: 1, areaName: 'fixture', coverUrl: '' }),
      vi.spyOn(bili.BiliRoom.prototype, 'start').mockResolvedValue({ kind: 'live', stream: { addr: 'fixture', code: 'synthetic', protocol: 'rtmp' } }),
      stopRoom,
      vi.spyOn(obs, 'connectObs').mockResolvedValue({ close: vi.fn() } as import('../src/body/obs').Obs),
      vi.spyOn(obs, 'prepareObs').mockResolvedValue(undefined),
      startStreaming,
      stopStreaming,
      vi.spyOn(obs, 'streamHealth').mockResolvedValue({
        active: true, timecode: '', skipped: 0, total: 0, renderSkipped: 0, outputSkipped: 0, kbps: 0,
      }),
    ];
    runtime.workbench.invalidatePreparation();
    vi.useFakeTimers();
    try {
      runtime.updateSettings({ livePlatform: 'bilibili', roomId: null, broadcast: true });
      const input = { workspaceId: 'rehearsal-workspace', intent: 'platform' };
      const { sessionId } = await postJson('/sessions', input);
      const other = await postJson('/sessions', input);
      expect(sessionId).toBeTruthy();
      expect(other.sessionId).toBeTruthy();
      expect(other.sessionId).not.toBe(sessionId);
      expect((await post('/broadcast/start', { sessionId })).status).toBe(200);
      await vi.waitFor(() => expect(startStreaming).toHaveBeenCalledOnce());
      expect(runtime.settings.roomId).toBe(789);
      expect(runtime.broadcast.status().phase).toBe('preparing');
      const late = await postJson('/sessions', input);
      expect(late.sessionId).toBeTruthy();
      expect(late.sessionId).not.toBe(sessionId);
      const epoch = runtime.show.stage.outputEpoch;
      const retry = await post('/broadcast/start', { sessionId });
      expect((await post('/broadcast/start', { sessionId: late.sessionId })).status).toBe(409);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toMatchObject({ broadcast: { phase: 'preparing', sessionId } });
      expect((await post('/broadcast/start', {})).status).toBe(409);
      expect((await post('/onair', { sessionId: late.sessionId, intent: 'platform' })).status).toBe(409);
      expect((await post('/onair', { sessionId, intent: 'platform' })).status).toBe(409);
      expect(runtime.show.stage.outputEpoch).toBe(epoch);
      confirmPush();
      await vi.waitFor(() => expect(runtime.broadcast.status()).toMatchObject({ phase: 'streaming', roomId: 789 }));
      expect(connect).toHaveBeenCalledWith(789, 'synthetic-bili-cookie', true);
      expect((await post('/broadcast/start', { sessionId: late.sessionId })).status).toBe(409);
      expect((await post('/onair', { sessionId: other.sessionId, intent: 'platform' })).status).toBe(409);
      expect((await post('/onair', { sessionId: late.sessionId, intent: 'platform' })).status).toBe(409);
      expect((await post('/broadcast/stop', { sessionId: late.sessionId })).status).toBe(409);
      expect(runtime.show.isOnAir).toBe(false);
      expect(runtime.show.stage.outputEpoch).toBe(epoch);
      expect(startStreaming).toHaveBeenCalledOnce();
      expect((await post('/onair', { sessionId, intent: 'platform' })).status).toBe(200);
      expect(runtime.show.currentSession).toBe(sessionId);
      expect((await post('/offair', { intent: 'platform' })).status).toBe(200);
      await vi.advanceTimersByTimeAsync(91_000);
      expect(runtime.show.isOnAir).toBe(false);
      expect(runtime.broadcast.streaming).toBe(true);
      expect(stopStreaming).not.toHaveBeenCalled();

      expect((await post('/broadcast/stop', { sessionId })).status).toBe(200);
      const next = await postJson('/sessions', input);
      expect((await post('/broadcast/start', { sessionId: next.sessionId })).status).toBe(200);
      await vi.waitFor(() => expect(runtime.broadcast.streaming).toBe(true));
      expect((await post('/onair', { sessionId: next.sessionId, intent: 'platform' })).status).toBe(200);
      expect((await post('/broadcast/stop', { sessionId })).status).toBe(409);
      await vi.advanceTimersByTimeAsync(17_100);
      expect(runtime.show.currentSession).toBe(next.sessionId);
      expect(runtime.show.isOnAir).toBe(true);
      expect(runtime.broadcast.streaming).toBe(true);
      expect(stopStreaming).toHaveBeenCalledTimes(1);
      expect(stopRoom).toHaveBeenCalledTimes(1);

      expect((await post('/offair', { intent: 'platform' })).status).toBe(200);
      await vi.advanceTimersByTimeAsync(91_000);
      expect(runtime.show.isOnAir).toBe(false);
      expect(runtime.broadcast.streaming).toBe(true);
      await vi.advanceTimersByTimeAsync(17_100);
      expect(runtime.broadcast.status().phase).toBe('idle');
      expect(stopStreaming).toHaveBeenCalledTimes(2);
      expect(stopRoom).toHaveBeenCalledTimes(2);

      // A subsequent unassociated stream in the same room cannot use the previous start's admission.
      expect((await post('/broadcast/start', {})).status).toBe(200);
      await vi.waitFor(() => expect(runtime.broadcast.status().phase).toBe('streaming'));
      expect((await post('/onair', { sessionId, intent: 'platform' })).status).toBe(409);
      expect(runtime.show.isOnAir).toBe(false);
      expect((await post('/broadcast/stop', { sessionId })).status).toBe(409);
      expect(runtime.broadcast.status().phase).toBe('streaming');
      expect((await post('/broadcast/stop', { sessionId: null })).status).toBe(200);
      expect(runtime.broadcast.status().phase).toBe('idle');
      expect((await post('/broadcast/start', {})).status).toBe(200);
      await vi.waitFor(() => expect(runtime.broadcast.streaming).toBe(true));
      expect((await post('/broadcast/stop', {})).status).toBe(200);
      expect(runtime.broadcast.status().phase).toBe('idle');
    } finally {
      confirmPush();
      await runtime.broadcast.stop();
      runtime.show.endLiveImmediately();
      vi.useRealTimers();
      connect.mockRestore();
      mocks.forEach((mock) => mock.mockRestore());
      runtime.updateSettings(previous);
    }
  });

  it('rejects a legacy onair request for an expired prepared session while allowing an unprepared session', async () => {
    runtime.workbench.invalidatePreparation();
    const sessionId = 'livestream-expired-legacy-onair';
    const workspaceId = 'rehearsal-workspace';
    const workspace = workspaces.get(workspaceId)!;
    seedUnknown('expired-legacy-onair-prep', sessionId);
    observed.set(sessionId, { header: { id: sessionId, agentPreset: 'dsh-livestream-douyin', cwd: dir }, events: [{ type: 'permission/preset' }] });
    const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    expect(await postJson('/sessions', { operationId: prepared.operationId, intent: 'rehearsal', workspaceId }))
      .toMatchObject({ ok: true, sessionId });

    const writePersona = vi.spyOn(runtime.frozenPersonas, 'write');
    const generation = runtime.show.currentSessionGeneration;
    const outputEpoch = runtime.show.stage.outputEpoch;
    workspaces.delete(workspaceId);
    try {
      expect(await postJson('/onair', { sessionId, intent: 'rehearsal' })).toMatchObject({ ok: false, code: 'preparation_expired' });
      expect(runtime.workbench.preparedIntent).toBeNull();
      const legacyRetry = await post('/onair', { sessionId });
      expect(legacyRetry.status).toBe(409);
      expect(await legacyRetry.json()).toMatchObject({ ok: false, code: 'preparation_mismatch' });
      expect(runtime.show.isOnAir).toBe(false);
      expect(runtime.show.currentSessionGeneration).toBe(generation);
      expect(runtime.show.stage.outputEpoch).toBe(outputEpoch);
      expect(writePersona).not.toHaveBeenCalled();
      expect(runtime.workbench.journal.sessionCreates().find((record) => record.sessionId === sessionId))
        .toMatchObject({ state: 'settled', result: 'created', workspaceId });

      workspaces.set(workspaceId, workspace);
      const legacy = await postJson('/sessions', { workspaceId });
      expect(legacy).toMatchObject({ ok: true });
      expect(runtime.workbench.journal.sessionCreates().find((record) => record.sessionId === legacy.sessionId))
        .toMatchObject({ unpreparedStageAllowed: true, state: 'settled', result: 'created' });
      expect((await post('/onair', { sessionId: legacy.sessionId })).status).toBe(200);
      expect(runtime.show.currentSession).toBe(legacy.sessionId);
      expect(writePersona).toHaveBeenCalledOnce();
    } finally {
      runtime.show.endLiveImmediately();
      workspaces.set(workspaceId, workspace);
      writePersona.mockRestore();
    }
  });

  it('recovers a native create in the same preparation after the original workspace is unregistered', async () => {
    runtime.workbench.invalidatePreparation();
    const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    const input = { operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' };
    const count = created.length;
    createFailure = new Error('native create outcome unavailable');
    try {
      expect(await postJson('/sessions', input)).toMatchObject({ ok: false, code: 'session_unknown' });
    } finally { createFailure = null; }
    const record = runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === prepared.operationId)!;
    observed.set(record.sessionId, { header: { id: record.sessionId, agentPreset: record.preset, cwd: dir }, events: [{ type: 'permission/preset' }] });
    const originalWorkspace = workspaces.get('rehearsal-workspace')!;
    workspaces.delete('rehearsal-workspace');
    try {
      expect(await postJson('/sessions', { ...input, workspaceId: 'another-workspace' }))
        .toMatchObject({ ok: false, code: 'preparation_expired' });
      expect(runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === prepared.operationId))
        .toMatchObject({ state: 'settled', result: 'created', sessionId: record.sessionId, workspaceId: 'rehearsal-workspace' });
      expect(runtime.workbench.verifySession(record.sessionId)).toBe(false);
      expect(created).toHaveLength(count);
    } finally { workspaces.set('rehearsal-workspace', originalWorkspace); }
  });

  it('uses the explicit directory to recover a session created without a workspace', async () => {
    runtime.workbench.invalidatePreparation();
    const sessionContext = await import('../src/dsh/sessionContext');
    const oldSettings = runtime.settings.sessionContext;
    const oldVerify = runtime.sessionTools.verify;
    const sessionId = 'livestream-original-explicit-directory';
    const preparationId = 'original-explicit-directory';
    const preset = 'dsh-livestream-douyin';
    const cwd = join(dir, 'explicit-directory');
    await mkdir(cwd);
    const saved = await sessionContext.validateSaveCandidate({ expectedRevision: 0,
      config: { enabled: true, cwd, skillSources: [], readRoots: [] } });
    if (!saved.ok) throw new Error(saved.error);
    const preparedSnapshot = await sessionContext.prepareSnapshot(saved.record, sessionId, runtime.settings.livePlatform, preset);
    if (!preparedSnapshot.ok) throw new Error(preparedSnapshot.error);
    sessionContext.registerActiveSession(preparedSnapshot.snapshot, { ok: true });
    runtime.sessionTools.verify = () => ({ bound: true });
    runtime.workbench.journal.saveSessionCreate({
      preparationId, sessionId, workspaceId: null, preset, managed: true,
      cwd, intent: 'rehearsal', state: 'unknown', result: null,
    });
    observed.set(sessionId, { header: { id: sessionId, agentPreset: preset, cwd }, events: [{ type: 'permission/preset' }] });
    const createdBefore = created.length;
    try {
      const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
      const input = { operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'another-workspace' };
      const mismatch = await postJson('/sessions', input);
      expect(mismatch.ok).toBe(false);
      expect(runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === preparationId)?.state).toBe('unknown');
      runtime.updateSettings({ sessionContext: saved.record });
      expect(await postJson('/sessions', input)).toMatchObject({ ok: true, sessionId, sessionContext: { effectiveCwd: cwd } });
      expect(created.length).toBe(createdBefore);
    } finally {
      runtime.updateSettings({ sessionContext: oldSettings });
      runtime.sessionTools.verify = oldVerify;
      sessionContext.discardActiveSession(sessionId);
    }
  });

  it('settles an original operation that never became a session and lets the next preparation proceed', async () => {
    runtime.workbench.invalidatePreparation();
    const originalPreparation = 'absent-preparation';
    const originalSession = 'livestream-absent-session';
    seedUnknown(originalPreparation, originalSession);
    observed.set(originalSession, 'absent');

    const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    expect(prepared.ok).toBe(true);
    const session = await postJson('/sessions', { operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' });
    expect(session.ok, JSON.stringify(session)).toBe(true);
    expect(session.sessionId).not.toBe(originalSession);
    const record = runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === originalPreparation);
    expect(record?.state).toBe('settled');
    expect(record?.result).toBe('failed');
  });

  it.each(['absent', 'header', 'published'] as const)('settles an inherited %s operation without adopting it under a store binding', async (kind) => {
    runtime.workbench.invalidatePreparation();
    const originalPreparation = `store-${kind}-prep`;
    const originalSession = `livestream-store-${kind}`;
    seedUnknown(originalPreparation, originalSession);
    observed.set(originalSession, kind === 'absent' ? 'absent' : { header: { id: originalSession, agentPreset: 'dsh-livestream-douyin', cwd: dir }, events: kind === 'header' ? [] : [{ type: 'permission/preset' }] });
    const binding = { status: 'bound' as const, endpointId: 'fixture', channel: 'live' as const, storeId: 'B', bindingId: 'b', bindingRevision: 2, skillBundleVersion: '1.0.0' as const };
    const spies = [vi.spyOn(runtime.storeChannel, 'configured', 'get').mockReturnValue(true), vi.spyOn(runtime.storeChannel, 'binding').mockResolvedValue(binding), vi.spyOn(runtime.storeChannel, 'skills').mockResolvedValue([]), vi.spyOn(runtime.storeSessionControl, 'ready').mockResolvedValue(undefined), vi.spyOn(runtime.storeSessionControl, 'register').mockResolvedValue(undefined), vi.spyOn(runtime.storeSessionControl, 'activate').mockResolvedValue(undefined), vi.spyOn(runtime.storeSessionControl, 'assertOpen').mockImplementation(() => {})];
    const previousVerify = runtime.sessionTools.verify;
    runtime.sessionTools.verify = () => ({ bound: true });
    try {
      const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
      const response = await call('/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' }) });
      const body = await response.json() as any;
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(body.sessionId).not.toBe(originalSession);
      expect(spies[4]).not.toHaveBeenCalledWith(originalSession, expect.anything());
      expect(spies[5]).not.toHaveBeenCalledWith(originalSession, expect.anything());
      expect(runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === originalPreparation)).toMatchObject({ state: 'settled', result: kind === 'published' ? 'created' : 'failed' });
      const context = await import('../src/dsh/sessionContext');
      expect(context.snapshotForSession(body.sessionId)?.storeBinding).toEqual(binding);
    } finally { runtime.sessionTools.verify = previousVerify; spies.forEach((spy) => spy.mockRestore()); }
  });

  it('recovers a same-process activation failure by original identity and creates a fresh authorized session', async () => {
    runtime.workbench.invalidatePreparation();
    const binding = { status: 'bound' as const, endpointId: 'fixture', channel: 'live' as const, storeId: 'B', bindingId: 'b', bindingRevision: 2, skillBundleVersion: '1.0.0' as const };
    const spies = [vi.spyOn(runtime.storeChannel, 'configured', 'get').mockReturnValue(true), vi.spyOn(runtime.storeChannel, 'binding').mockResolvedValue(binding), vi.spyOn(runtime.storeChannel, 'skills').mockResolvedValue([]), vi.spyOn(runtime.storeSessionControl, 'ready').mockResolvedValue(undefined), vi.spyOn(runtime.storeSessionControl, 'register').mockResolvedValue(undefined), vi.spyOn(runtime.storeSessionControl, 'activate').mockRejectedValueOnce(new Error('activation outcome unknown')).mockResolvedValue(undefined), vi.spyOn(runtime.storeSessionControl, 'assertOpen').mockImplementation(() => {})];
    const previousVerify = runtime.sessionTools.verify;
    runtime.sessionTools.verify = () => ({ bound: true });
    try {
      const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
      const input = { operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' };
      const first = await post('/sessions', input);
      expect(first.status).toBe(503);
      const failed = await first.json();
      const original = runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === prepared.operationId)!;
      expect(original.state).toBe('unknown');
      const receipt = { operationId: prepared.operationId, sessionId: original.sessionId,
        sessionOutcome: 'created', storeActivation: 'unconfirmed' };
      expect(failed).toMatchObject({ code: 'session_unknown', ...receipt });
      const nativeCreates = created.length;
      for (let repeat = 0; repeat < 2; repeat++) {
        const retry = await post('/sessions', input);
        expect(retry.status).toBe(409);
        const body = await retry.json();
        expect(body).toMatchObject({ code: 'preparation_expired', ...receipt });
        expect(body.error).toContain(original.sessionId);
      }
      const wrongWorkspace = await postJson('/sessions', { ...input, workspaceId: 'another-workspace' });
      expect(wrongWorkspace.sessionId).toBeUndefined();
      expect(created).toHaveLength(nativeCreates);
      expect(spies[4].mock.calls.filter(([id]) => id === original.sessionId)).toHaveLength(1);
      expect(spies[5].mock.calls.filter(([id]) => id === original.sessionId)).toHaveLength(1);
      expect((await post('/onair', { sessionId: original.sessionId, intent: 'rehearsal' })).status).toBe(409);
      expect(runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === prepared.operationId)).toMatchObject({ state: 'settled', result: 'created' });
      const next = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
      const response = await call('/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...input, operationId: next.operationId }) });
      const body = await response.json() as any;
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(body.sessionId).not.toBe(original.sessionId);
      expect(spies[5].mock.calls.filter(([id]) => id === original.sessionId)).toHaveLength(1);
      const context = await import('../src/dsh/sessionContext');
      expect(context.snapshotForSession(body.sessionId)?.storeBinding).toEqual(binding);
    } finally { runtime.sessionTools.verify = previousVerify; spies.forEach((spy) => spy.mockRestore()); }
  });

  it('preserves native creation but refuses its first success response when the workspace is removed during store activation', async () => {
    runtime.workbench.invalidatePreparation();
    const binding = { status: 'bound' as const, endpointId: 'fixture', channel: 'live' as const, storeId: 'B', bindingId: 'b', bindingRevision: 2, skillBundleVersion: '1.0.0' as const };
    const workspace = workspaces.get('rehearsal-workspace')!;
    const count = created.length;
    const activate = vi.spyOn(runtime.storeSessionControl, 'activate').mockResolvedValue(undefined)
      .mockImplementationOnce(async (sessionId) => {
        expect(created.at(-1)?.sessionId).toBe(sessionId);
        workspaces.delete('rehearsal-workspace');
        workspaces.set('reopened-workspace', { ...workspace, sessionIds: [sessionId] });
      });
    const spies = [
      activate,
      vi.spyOn(runtime.storeChannel, 'configured', 'get').mockReturnValue(true),
      vi.spyOn(runtime.storeChannel, 'binding').mockResolvedValue(binding),
      vi.spyOn(runtime.storeChannel, 'skills').mockResolvedValue([]),
      vi.spyOn(runtime.storeSessionControl, 'ready').mockResolvedValue(undefined),
      vi.spyOn(runtime.storeSessionControl, 'register').mockResolvedValue(undefined),
      vi.spyOn(runtime.storeSessionControl, 'assertOpen').mockImplementation(() => {}),
    ];
    const previousVerify = runtime.sessionTools.verify;
    runtime.sessionTools.verify = () => ({ bound: true });
    try {
      const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
      const response = await post('/sessions', { operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' });
      expect(response.status).toBe(409);
      const body = await response.json();
      expect(body).toMatchObject({ ok: false, code: 'preparation_expired', operationId: prepared.operationId });
      expect(body).not.toHaveProperty('sessionId');
      expect(created).toHaveLength(count + 1);
      const sessionId = created.at(-1)!.sessionId;
      expect(activate).toHaveBeenCalledWith(sessionId, binding);
      expect(runtime.workbench.verifySession(sessionId)).toBe(false);
      expect(runtime.show.isOnAir).toBe(false);
      expect(runtime.workbench.journal.sessionCreates().find((record) => record.preparationId === prepared.operationId))
        .toMatchObject({ state: 'settled', result: 'created', sessionId, workspaceId: 'rehearsal-workspace', cwd: dir });

      const next = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
      expect(next.operationId).not.toBe(prepared.operationId);
      const reopened = await postJson('/sessions', { operationId: next.operationId, intent: 'rehearsal', workspaceId: 'reopened-workspace' });
      expect(reopened.ok, JSON.stringify(reopened)).toBe(true);
      expect(reopened.sessionId).not.toBe(sessionId);
      expect(runtime.workbench.verifySession(reopened.sessionId)).toBe(true);
      expect(created).toHaveLength(count + 2);
    } finally {
      runtime.sessionTools.verify = previousVerify;
      spies.forEach((spy) => spy.mockRestore());
      workspaces.set('rehearsal-workspace', workspace);
      workspaces.delete('reopened-workspace');
    }
  });

  it('does not adopt an old store-authorized snapshot after the channel becomes unbound', async () => {
    runtime.workbench.invalidatePreparation();
    const context = await import('../src/dsh/sessionContext');
    const id = 'livestream-old-bound';
    const prepId = 'old-bound-preparation';
    const snapshot = await context.prepareSnapshot({ schemaVersion: 1, revision: 1, config: { enabled: true, cwd: '', skillSources: [], readRoots: [] }, bindings: { cwd: null, skills: [], roots: [] } }, id, 'douyin', 'dsh-livestream-douyin');
    if (!snapshot.ok) throw new Error(snapshot.error);
    snapshot.snapshot.storeBinding = { status: 'bound', endpointId: 'fixture', channel: 'live', storeId: 'A', bindingId: 'a', bindingRevision: 1, skillBundleVersion: '1.0.0' };
    expect(context.writeSnapshot(snapshot.snapshot).ok).toBe(true);
    seedUnknown(prepId, id);
    const record = runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === prepId)!;
    runtime.workbench.journal.saveSessionCreate({ ...record, managed: true });
    observed.set(id, { header: { id, agentPreset: record.preset, cwd: dir }, events: [{ type: 'permission/preset' }] });
    const configured = vi.spyOn(runtime.storeChannel, 'configured', 'get').mockReturnValue(true);
    const binding = vi.spyOn(runtime.storeChannel, 'binding').mockResolvedValue({ status: 'unbound' });
    try {
      const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
      const result = await postJson('/sessions', { operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result.sessionId).not.toBe(id);
      expect(runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === prepId)).toMatchObject({ state: 'settled', result: 'created' });
    } finally { configured.mockRestore(); binding.mockRestore(); }
  });

  it('retains unconfirmable inherited evidence under a store binding and permits retry', async () => {
    runtime.workbench.invalidatePreparation();
    const prepId = 'store-unconfirmed-prep';
    const id = 'livestream-store-unconfirmed';
    seedUnknown(prepId, id);
    observed.set(id, 'unreadable');
    const binding = { status: 'bound' as const, endpointId: 'fixture', channel: 'live' as const, storeId: 'B', bindingId: 'b', bindingRevision: 2, skillBundleVersion: '1.0.0' as const };
    const spies = [vi.spyOn(runtime.storeChannel, 'configured', 'get').mockReturnValue(true), vi.spyOn(runtime.storeChannel, 'binding').mockResolvedValue(binding), vi.spyOn(runtime.storeChannel, 'skills').mockResolvedValue([]), vi.spyOn(runtime.storeSessionControl, 'ready').mockResolvedValue(undefined), vi.spyOn(runtime.storeSessionControl, 'register').mockResolvedValue(undefined), vi.spyOn(runtime.storeSessionControl, 'activate').mockResolvedValue(undefined), vi.spyOn(runtime.storeSessionControl, 'assertOpen').mockImplementation(() => {})];
    const previousVerify = runtime.sessionTools.verify;
    runtime.sessionTools.verify = () => ({ bound: true });
    try {
      const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
      const input = { operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' };
      const response = await postJson('/sessions', input);
      expect(response.code).toBe('session_unknown');
      expect(response.error).toContain(prepId);
      expect(runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === prepId)?.state).toBe('unknown');
      observed.set(id, 'absent');
      const recovered = await postJson('/sessions', input);
      expect(recovered.ok, JSON.stringify(recovered)).toBe(true);
      expect(recovered.sessionId).not.toBe(id);
    } finally { runtime.sessionTools.verify = previousVerify; spies.forEach((spy) => spy.mockRestore()); }
  });

  it('settles a same-process failure before native dispatch and does not bypass a strict registration refusal', async () => {
    runtime.workbench.invalidatePreparation();
    const binding = { status: 'bound' as const, endpointId: 'fixture', channel: 'live' as const, storeId: 'B', bindingId: 'b', bindingRevision: 2, skillBundleVersion: '1.0.0' as const };
    const spies = [vi.spyOn(runtime.storeChannel, 'configured', 'get').mockReturnValue(true), vi.spyOn(runtime.storeChannel, 'binding').mockResolvedValue(binding), vi.spyOn(runtime.storeChannel, 'skills').mockResolvedValue([]), vi.spyOn(runtime.storeSessionControl, 'ready').mockResolvedValue(undefined), vi.spyOn(runtime.storeSessionControl, 'register').mockImplementationOnce(async (id) => { observed.set(id, 'absent'); throw new Error('strict authorization refused'); }).mockResolvedValue(undefined), vi.spyOn(runtime.storeSessionControl, 'activate').mockResolvedValue(undefined), vi.spyOn(runtime.storeSessionControl, 'assertOpen').mockImplementation(() => {})];
    const previousVerify = runtime.sessionTools.verify;
    runtime.sessionTools.verify = () => ({ bound: true });
    try {
      const count = created.length;
      const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
      const input = { operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' };
      expect((await postJson('/sessions', input)).code).toBe('session_unknown');
      expect(created.length).toBe(count);
      expect((await postJson('/sessions', input)).code).toBe('preparation_expired');
      expect(runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === prepared.operationId)).toMatchObject({ state: 'settled', result: 'failed' });
      const next = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
      const result = await postJson('/sessions', { ...input, operationId: next.operationId });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(created.length).toBe(count + 1);
    } finally { runtime.sessionTools.verify = previousVerify; spies.forEach((spy) => spy.mockRestore()); }
  });

  it('does not settle or dispatch for a preparation replaced while observation is pending', async () => {
    runtime.workbench.invalidatePreparation();
    const prepId = 'concurrent-old-prep';
    const id = 'livestream-concurrent-old';
    seedUnknown(prepId, id);
    observed.set(id, 'absent');
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    observeWait = async () => { entered(); await new Promise<void>((resolve) => { release = resolve; }); };
    try {
      const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
      const count = created.length;
      const pending = postJson('/sessions', { operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' });
      await started;
      const newerPreparation = runtime.workbench.verifyStart('platform', true);
      expect(newerPreparation.ok).toBe(true);
      release();
      expect((await pending).ok).toBe(false);
      expect(created.length).toBe(count);
      expect(runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === prepId)?.state).toBe('unknown');
      expect(runtime.workbench.verifyStart('platform', true)).toEqual(newerPreparation);
      observeWait = null;
      const again = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
      expect((await postJson('/sessions', { operationId: again.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' })).ok).toBe(true);
    } finally { observeWait = null; }
  });

  it.each(['id', 'cwd', 'preset', 'missing-cwd'] as const)('does not classify a published session with unconfirmed original %s', async (field) => {
    runtime.workbench.invalidatePreparation();
    const prepId = `identity-${field}`;
    const id = `livestream-identity-${field}`;
    seedUnknown(prepId, id);
    if (field === 'missing-cwd') {
      const record = runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === prepId)!;
      runtime.workbench.journal.saveSessionCreate({ ...record, cwd: null, workspaceId: null });
    }
    observed.set(id, { header: { id: field === 'id' ? 'different' : id, agentPreset: field === 'preset' ? 'different' : 'dsh-livestream-douyin', cwd: field === 'cwd' ? '/different' : dir }, events: [{ type: 'permission/preset' }] });
    const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    const input = { operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' };
    expect((await postJson('/sessions', input)).code).toBe('session_unknown');
    expect(runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === prepId)?.state).toBe('unknown');
    observed.set(id, 'absent');
    expect((await postJson('/sessions', input)).ok).toBe(true);
  });

  it('keeps an unconfirmable original operation pending and says how to proceed', async () => {
    runtime.workbench.invalidatePreparation();
    const originalPreparation = 'unconfirmed-preparation';
    const originalSession = 'livestream-unconfirmed-session';
    seedUnknown(originalPreparation, originalSession);
    observed.set(originalSession, 'unreadable');
    const createdBefore = created.length;

    const prepared = await postJson('/workbench', { action: 'start-show', intent: 'rehearsal' });
    expect(prepared.ok).toBe(true);
    const response = await call('/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operationId: prepared.operationId, intent: 'rehearsal', workspaceId: 'rehearsal-workspace' }) });
    const body = await response.json() as Record<string, any>;
    expect(response.status).toBe(409);
    expect(body.code).toBe('session_unknown');
    // 可操作：说清是哪一个原操作要核对，不让主人对着一句「准备身份不匹配」发呆
    expect(body.error).toContain(originalPreparation);
    // 未确认的操作不重复创建
    expect(created.length).toBe(createdBefore);
    const record = runtime.workbench.journal.sessionCreates().find((entry) => entry.preparationId === originalPreparation);
    expect(record?.state).toBe('unknown');
  });
});
