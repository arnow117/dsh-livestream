import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const sdkRoot = process.env.DSH_SDK_FIXTURE_ROOT;
let home: string;
beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'store-recovery-owner-')));
  await mkdir(join(home, 'dsh-livestream'));
  await writeFile(join(home, 'dsh-livestream', 'settings.json'), JSON.stringify({ stagePort: 0 }));
  vi.stubEnv('DSH_HOME', home);
  vi.stubEnv('DSH_LIVESTREAM_TTS_BACKEND', 'macos');
});
afterAll(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); });

it.skipIf(!sdkRoot)('accepts only an owner recovery tied to the failed show and starts the verified new stage', async () => {
  const runtime = await import('../src/dsh/runtime');
  const context = await import('../src/dsh/sessionContext');
  const host = await import('../src/dsh/index');
  const { Context } = await import(`${sdkRoot}/@deepseek-ai/cordis/lib/index.js`);
  const { HostConnectionService } = await import(`${sdkRoot}/@deepseek-ai/dsh-client-connection/lib/index.js`);
  const a = { status: 'bound', endpointId: 'fixture-live', channel: 'live', storeId: 'A', bindingId: 'a', bindingRevision: 1, skillBundleVersion: '1.0.0' } as const;
  const b = { ...a, storeId: 'B', bindingId: 'b', bindingRevision: 2 } as const;
  let binding: any = a;
  vi.spyOn(runtime.storeChannel, 'configured', 'get').mockReturnValue(true);
  vi.spyOn(runtime.storeChannel, 'binding').mockImplementation(async () => binding);
  vi.spyOn(runtime.storeChannel, 'skills').mockResolvedValue([]);
  vi.spyOn(runtime.storeSessionControl, 'ready').mockResolvedValue(undefined);
  const register = vi.spyOn(runtime.storeSessionControl, 'register').mockResolvedValue(undefined);
  const activate = vi.spyOn(runtime.storeSessionControl, 'activate').mockResolvedValue(undefined);
  vi.spyOn(runtime.storeSessionControl, 'assertOpen').mockImplementation(() => {});
  vi.spyOn(runtime.storeSessionControl, 'isLightActive').mockReturnValue(true);
  runtime.sessionTools.verify = () => ({ bound: true });
  const agents = new Map<string, any>();
  const create = vi.fn(async (request: any) => {
    agents.set(request.sessionId, { session: { header: { cwd: home } } });
    return { sessionId: request.sessionId, agentPreset: request.agentPreset };
  });
  const broadcast = vi.spyOn(runtime.broadcast, 'start');
  context.registerActiveSession({ schemaVersion: 1, sessionId: 'old-a', revision: 0, platform: runtime.settings.livePlatform,
    presetId: 'dsh-livestream', effectiveCwd: '', cwdBinding: null, rootBindings: [], skills: [], issues: [], createdAt: 0, storeBinding: a }, { ok: true });
  const sdk = new Context();
  const connection = new HostConnectionService(sdk, [], { isAuthenticated: (r: any) => r.fixtureOwner === true, authenticateApi: () => undefined });
  host.apply({
    effect(fn: () => unknown, label?: string) { if (['workbench', 'sessions', 'onair'].includes(label ?? '')) fn(); }, provide() {}, connection,
    get(name: string) {
      if (name === 'workspaceRegistry') return { get: (id: string) => id === 'ws' ? { path: home } : undefined };
      if (name === 'sessionController') return { create };
      if (name === 'agents') return { get: (id: string) => agents.get(id) };
      if (name === 'loader') return { entries: () => [][Symbol.iterator]() };
      if (name === 'workingDirectory') return { get: (session: any) => session.header.cwd };
      return undefined;
    },
  });
  const shared = connection.createSharedFetchHandler('/api');
  const owner = connection.admit({ headers: { host: '127.0.0.1:49123' }, fixtureOwner: true }).peer;
  const guest = connection.createPeer({ principal: { kind: 'guest' } });
  const request = (path: string, value: unknown) => new Request(`http://127.0.0.1:49123/api/dsh-livestream/${path}`, { method: 'POST', body: JSON.stringify(value) });
  const post = async (path: string, value: unknown, peer = owner) => {
    const response = await shared.fetch(request(path, value), peer);
    return { status: response.status, body: response.status === 403 ? {} : await response.json() };
  };
  const prep = { action: 'start-show', intent: 'rehearsal', replaceSessionId: 'old-a' };
  try {
    runtime.show.goLive('old-a', undefined, undefined, { rehearsal: true });
    expect((await post('workbench', prep, guest)).status).toBe(403);
    expect((await post('workbench', prep)).status).toBe(409); // running normally
    runtime.show.storeTurnUnavailable('old-a', runtime.show.currentSessionGeneration, runtime.show.currentTopicSequence);
    binding = { status: 'unavailable' };
    expect((await post('workbench', prep)).status).toBe(409);
    binding = b;
    const prepared = await post('workbench', prep);
    expect(prepared.status, JSON.stringify(prepared.body)).toBe(200);
    const operationId = prepared.body.operationId;
    expect((await post('sessions', { workspaceId: 'ws', intent: 'rehearsal', operationId, replaceSessionId: 'old-a' }, guest)).status).toBe(403);
    expect((await post('sessions', { workspaceId: 'ws', intent: 'rehearsal', operationId, replaceSessionId: 'other' })).status).toBe(409);
    for (const operation of [{ operationId }, {}]) {
      const withoutReplacement = await post('sessions', { workspaceId: 'ws', intent: 'rehearsal', ...operation });
      expect(withoutReplacement.status).toBe(409);
      expect(withoutReplacement.body.sessionId).toBeUndefined();
    }
    expect(create).not.toHaveBeenCalled();
    const session = await post('sessions', { workspaceId: 'ws', intent: 'rehearsal', operationId, replaceSessionId: 'old-a' });
    expect(session.status, JSON.stringify(session.body)).toBe(200);
    expect(context.snapshotForSession(session.body.sessionId)?.storeBinding).toEqual(b);
    expect(create).toHaveBeenCalledTimes(1);
    const oldEpoch = runtime.show.stage.outputEpoch;
    expect((await post('onair', { sessionId: session.body.sessionId, intent: 'rehearsal', operationId, replaceSessionId: 'old-a' }, guest)).status).toBe(403);
    binding = { ...b, bindingRevision: 3 };
    expect((await post('onair', { sessionId: session.body.sessionId, intent: 'rehearsal', operationId, replaceSessionId: 'old-a' })).status).toBe(409);
    expect(runtime.show.currentSession).toBe('old-a');
    binding = b;
    const input = { sessionId: session.body.sessionId, intent: 'rehearsal', operationId, replaceSessionId: 'old-a' };
    const onair = await Promise.all([post('onair', input), post('onair', input)]);
    expect(onair.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(runtime.show.currentSession).toBe(session.body.sessionId);
    expect(runtime.show.stage.outputEpoch).not.toBe(oldEpoch);
    expect(runtime.show.status().turnFailure).toBeNull();
    expect(context.snapshotForSession('old-a')?.storeBinding).toEqual(a);
    expect(broadcast).not.toHaveBeenCalled();
    expect((await post('onair', { sessionId: session.body.sessionId, intent: 'rehearsal', operationId, replaceSessionId: 'old-a' })).status).toBe(409);

    // A stale show during registration must not dispatch native creation or leave a running journal entry.
    runtime.show.endLiveImmediately();
    runtime.show.goLive('old-a', undefined, undefined, { rehearsal: true });
    runtime.show.storeTurnUnavailable('old-a', runtime.show.currentSessionGeneration, runtime.show.currentTopicSequence);
    const again = await post('workbench', prep);
    expect(again.status).toBe(200);
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    register.mockImplementationOnce(async () => { entered(); await new Promise<void>((resolve) => { release = resolve; }); });
    const pending = post('sessions', { workspaceId: 'ws', intent: 'rehearsal', operationId: again.body.operationId, replaceSessionId: 'old-a' });
    await started;
    runtime.show.endLiveImmediately();
    release();
    expect((await pending).status).toBe(409);
    expect(create).toHaveBeenCalledTimes(1);
    expect(runtime.workbench.journal.sessionCreates().find((record) => record.preparationId === again.body.operationId)).toMatchObject({ state: 'settled', result: 'failed' });

    // The original platform show also uses a prepared managed session, without starting a broadcast.
    runtime.show.goLive('old-a');
    runtime.show.storeTurnUnavailable('old-a', runtime.show.currentSessionGeneration, runtime.show.currentTopicSequence);
    const platformPrep = await post('workbench', { action: 'start-show', intent: 'platform', replaceSessionId: 'old-a' });
    expect(platformPrep.status, JSON.stringify(platformPrep.body)).toBe(200);
    const platformInput = { workspaceId: 'ws', intent: 'platform', operationId: platformPrep.body.operationId, replaceSessionId: 'old-a' };
    const platformSession = await post('sessions', platformInput);
    expect(platformSession.status, JSON.stringify(platformSession.body)).toBe(200);
    const platformOnair = await post('onair', { ...platformInput, sessionId: platformSession.body.sessionId });
    expect(platformOnair.status, JSON.stringify(platformOnair.body)).toBe(200);
    expect(runtime.show.currentSession).toBe(platformSession.body.sessionId);
    expect(runtime.show.isRehearsal).toBe(false);
    expect(broadcast).not.toHaveBeenCalled();

    runtime.show.endLiveImmediately();
    // Bilibili can finish the stage while its old preparation is still present.
    expect(runtime.workbench.verifiedSessionBinding(platformSession.body.sessionId)?.operationId).toBe(platformPrep.body.operationId);
    const stalePlatformStart = await post('onair', { sessionId: platformSession.body.sessionId, intent: 'platform' });
    expect(stalePlatformStart.status).toBe(409);
    expect(stalePlatformStart.body.code).toBe('preparation_mismatch');
    expect(runtime.show.isOnAir).toBe(false);
    runtime.show.goLive('old-a', undefined, undefined, { rehearsal: true });
    runtime.show.storeTurnUnavailable('old-a', runtime.show.currentSessionGeneration, runtime.show.currentTopicSequence);
    const formerRecovery = await post('workbench', prep);
    expect(formerRecovery.status).toBe(200);
    expect((await post('workbench', { action: 'stop-services' })).status).toBe(200);
    expect(runtime.show.currentSession).toBe('old-a');
    const newPreparation = await post('workbench', { action: 'start-show', intent: 'rehearsal' });
    expect(newPreparation.status).toBe(200);
    expect(newPreparation.body.operationId).not.toBe(formerRecovery.body.operationId);
    const unrelated = await post('sessions', { workspaceId: 'ws', intent: 'rehearsal', operationId: newPreparation.body.operationId });
    expect(unrelated.status, JSON.stringify(unrelated.body)).toBe(200);
    expect(context.snapshotForSession(unrelated.body.sessionId)?.storeBinding).toEqual(b);
    expect(runtime.workbench.verifiedSessionBinding(unrelated.body.sessionId)?.operationId).toBe(newPreparation.body.operationId);

    const generation = runtime.show.currentSessionGeneration;
    const epoch = runtime.show.stage.outputEpoch;
    const operations = runtime.activeOperations;
    const records = runtime.workbench.journal.sessionCreates();
    const writePersona = vi.spyOn(runtime.frozenPersonas, 'write');
    const stale = { replaceSessionId: 'old-a', operationId: formerRecovery.body.operationId, intent: 'rehearsal' };
    try {
      const mismatch = await post('onair', { ...stale, sessionId: unrelated.body.sessionId });
      expect(mismatch.status).toBe(409);
      expect(mismatch.body.code).toBe('preparation_mismatch');
      expect(runtime.show.currentSession).toBe('old-a');
      expect(runtime.show.currentSessionGeneration).toBe(generation);
      expect(runtime.show.stage.outputEpoch).toBe(epoch);
      expect(runtime.show.status().turnFailure?.kind).toBe('store_unavailable');
      expect(runtime.activeOperations).toBe(operations);
      expect(writePersona).not.toHaveBeenCalled();
      expect(runtime.workbench.journal.sessionCreates()).toEqual(records);
      const retry = await post('sessions', { ...stale, workspaceId: 'ws' });
      expect(retry.status).toBe(409);
      expect(retry.body.code).toBe('preparation_mismatch'); // The original recovery still identifies the failed show.
    } finally { writePersona.mockRestore(); }

    // Losing activation's reply leaves a receipt for this exact replacement request.
    runtime.workbench.invalidatePreparation();
    const replacement = await post('workbench', prep);
    expect(replacement.status, JSON.stringify(replacement.body)).toBe(200);
    const { operationId: replacementId } = replacement.body;
    const replacementRequest = { workspaceId: 'ws', intent: 'rehearsal', operationId: replacementId, replaceSessionId: 'old-a' };
    const ordinary = { workspaceId: 'ws', intent: 'rehearsal', operationId: replacementId };
    const counts = [create.mock.calls.length, register.mock.calls.length, activate.mock.calls.length];
    activate.mockRejectedValueOnce(new Error('activation reply lost'));
    const lost = await post('sessions', replacementRequest);
    expect(lost.status, JSON.stringify(lost.body)).toBe(503);
    const receipt = { operationId: replacementId, sessionId: lost.body.sessionId, sessionOutcome: 'created', storeActivation: 'unconfirmed' };
    expect(receipt.sessionId).toBeTruthy();
    expect(lost.body).toMatchObject(receipt);
    const original = runtime.workbench.journal.sessionCreates();

    runtime.show.endLiveImmediately();
    runtime.workbench.invalidatePreparation(replacementId);
    const exact = await post('sessions', replacementRequest);
    expect(exact.status).toBe(409);
    expect(exact.body).toMatchObject({ code: 'preparation_expired', ...receipt });
    for (const invalid of [ordinary, { ...replacementRequest, replaceSessionId: 'other' }, { ...replacementRequest, workspaceId: 'different' }]) {
      const rejected = await post('sessions', invalid);
      expect(rejected.status).toBe(409);
      expect(rejected.body.sessionId).toBeUndefined();
    }
    expect((await post('sessions', replacementRequest, guest)).status).toBe(403);
    for (const start of [replacementRequest, ordinary]) {
      expect((await post('onair', { ...start, sessionId: receipt.sessionId })).status).toBe(409);
    }
    expect(original.find((record) => record.preparationId === replacementId)).toMatchObject({
      replaceSessionId: 'old-a', sessionId: receipt.sessionId, state: 'unknown', result: 'created',
    });
    expect(runtime.workbench.journal.sessionCreates()).toEqual(original);
    expect([create.mock.calls.length, register.mock.calls.length, activate.mock.calls.length]).toEqual(counts.map((count) => count + 1));
  } finally { runtime.show.dispose(); await guest.dispose(); await sdk.fiber.dispose(); }
});
