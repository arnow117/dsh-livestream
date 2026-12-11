// Built host route regression. The readiness and native controller are synthetic;
// no room, voice, streaming service, or network listener is started.
import { readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { strict as assert } from 'node:assert';

const lib = process.env.DSH_SESSION_PROBE_BUILD;
const mode = process.env.DSH_SESSION_PROBE_MODE ?? 'success';
if (!lib || !process.env.DSH_HOME) throw new Error('isolated build and home are required');
const restoringManagedCwd = mode === 'recovery-managed-cwd';
const recovering = ['recovery', 'recovery-mismatch', 'recovery-managed', 'recovery-managed-cwd'].includes(mode);
if (recovering) {
  await writeFile(join(process.env.DSH_HOME, 'dsh-livestream', 'workbench-journal.json'), JSON.stringify({ schemaVersion: 1, records: [], sessionCreates: [{ preparationId: 'old-preparation', sessionId: 'old-native-id', workspaceId: restoringManagedCwd ? null : 'fixture', preset: 'dsh-livestream-douyin', managed: mode === 'recovery-managed' || restoringManagedCwd, state: 'running', result: null }] }));
}
const index = await readFile(join(lib, 'index.js'), 'utf8');
const chunkImports = [...index.matchAll(/import\s*\{([^}]+)\}\s*from\s*["'](\.\/chunks\/chunk-[^"']+)["']/g)];
const imports = chunkImports.filter(m => /\bworkbench\b/.test(m[1]));
assert.equal(imports.length, 1);
const runtime = await import(pathToFileURL(join(lib, imports[0][2])).href);
runtime.settings.livePlatform = 'douyin';
let observedCwd = '/synthetic';
if (restoringManagedCwd) {
  const bindingImport = chunkImports.find((entry) => /\bregisterActiveSession\b/.test(entry[1]));
  assert.ok(bindingImport);
  const { registerActiveSession } = await import(pathToFileURL(join(lib, bindingImport[2])).href);
  observedCwd = await realpath(process.env.DSH_HOME);
  const { dev, ino } = await stat(observedCwd);
  registerActiveSession({
    schemaVersion: 1, sessionId: 'old-native-id', revision: 1, platform: 'douyin',
    presetId: 'dsh-livestream-douyin', effectiveCwd: observedCwd,
    cwdBinding: { path: observedCwd, dev, ino }, rootBindings: [], skills: [], issues: [], createdAt: Date.now(),
  }, { ok: true });
  runtime.sessionTools.verify = () => ({ bound: true });
}
if (mode === 'invalid') runtime.settings.sessionContext = 'malformed';
if (mode === 'managed' || mode === 'managed-unbound') {
  runtime.settings.sessionContext = { schemaVersion: 1, revision: 1, config: { enabled: true, cwd: '', skillSources: [], readRoots: [] }, bindings: { cwd: null, skills: [], roots: [] } };
  runtime.sessionTools.verify = () => ({ bound: mode === 'managed' });
}
assert.equal(runtime.workbench.installed, true);
let preparationId = 'fixture-preparation';
runtime.workbench.preparation = { operationId: preparationId, targetGeneration: 'synthetic', sessionId: null };
let readinessChecks = 0;
runtime.workbench.verifyStart = () => recovering
  ? { ok: false, code: 'room_not_ready', error: 'synthetic restart has no ready evidence' }
  : { ok: true, operationId: mode === 'dispatch-stale' && ++readinessChecks > 1 ? 'new-preparation' : preparationId };
let goLives = 0;
runtime.show.goLive = () => { goLives++; };
let creates = 0;
let finish;
let observedId;
let disposed = false;
const routes = new Map();
const host = await import(pathToFileURL(join(lib, 'index.js')).href);
host.apply({ effect(fn, label) { if (label === 'sessions' || label === 'onair') return fn(); }, get(name) {
  if (name === 'workspaceRegistry') return { get: id => !restoringManagedCwd && id === 'fixture' ? { path: '/synthetic', sessionIds: ['old-native-id'] } : undefined };
  if (name === 'loader') return { entries: () => [][Symbol.iterator]() };
  if (name === 'sessionQuery') return { observeSession: async id => { observedId = id; return { header: { id, cwd: observedCwd, agentPreset: 'dsh-livestream-douyin' }, events: mode === 'recovery-mismatch' ? [{ type: 'agent-preset/selected', data: { agentPreset: 'other' } }] : [], [Symbol.dispose]() { disposed = true; } }; } };
  if (name === 'sessionController') return { create(request) {
    creates++;
    assert.equal(request.workspaceId, 'fixture'); assert.equal(request.agentPreset, 'dsh-livestream-douyin');
    const durable = runtime.workbench.journal.sessionCreates()[0];
    assert.equal(durable.sessionId, request.sessionId); assert.equal(durable.state, 'running');
    return new Promise(resolve => { finish = () => resolve({ sessionId: mode === 'mismatch' ? 'different-id' : request.sessionId, agentPreset: request.agentPreset }); });
  } };
}, provide() {}, connection: { fetch: { register(route) { routes.set(route.path, route.fetch); return () => {}; } } } });
const post = (path, body) => routes.get(`/api/dsh-livestream/${path}`)(new Request('http://127.0.0.1/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
const untilCreate = async () => { for (let i = 0; i < 1000 && !finish; i++) await new Promise(resolve => setImmediate(resolve)); assert.ok(finish); };
if (mode === 'journal-write') await writeFile(join(process.env.DSH_HOME, 'dsh-livestream', 'workbench-journal.json'), JSON.stringify({ schemaVersion: 1, records: [], externallyChanged: true }));
if (recovering) {
  const canSettle = mode === 'recovery' || restoringManagedCwd;
  const response = await post('sessions', restoringManagedCwd ? {} : { workspaceId: 'fixture' });
  const body = await response.json();
  assert.equal(response.status, 409); assert.equal(body.code, canSettle ? 'preparation_expired' : 'session_unknown');
  assert.equal(observedId, 'old-native-id'); assert.equal(disposed, true); assert.equal(creates, 0);
  assert.equal(runtime.workbench.journal.sessionCreates()[0].state, canSettle ? 'settled' : 'running');
  assert.equal((await post('onair', { sessionId: 'old-native-id' })).status, 409);
  console.log(JSON.stringify({ mode, status: response.status, code: body.code, observedId, nativeCreates: creates, oldOnAir: 409, disposed }));
} else if (mode === 'invalid' || mode === 'workspace' || mode === 'journal-write' || mode === 'dispatch-stale') {
  const response = await post('sessions', { workspaceId: mode === 'workspace' ? 'wrong' : 'fixture' });
  assert.equal(response.status, mode === 'journal-write' ? 503 : 409); assert.equal(creates, 0);
  console.log(JSON.stringify({ mode, status: response.status, nativeCreates: creates }));
} else {
  const first = post('sessions', { workspaceId: 'fixture' });
  await untilCreate();
  const duplicate = await post('sessions', { workspaceId: 'fixture' });
  assert.equal(duplicate.status, 409); assert.equal((await duplicate.json()).code, 'session_in_progress');
  assert.equal((await post('sessions', { workspaceId: 'wrong' })).status, 409);
  const recorded = runtime.workbench.journal.sessionCreates()[0];
  assert.equal(recorded.state, 'running'); assert.equal(recorded.preparationId, preparationId); assert.equal(creates, 1);
  if (mode === 'timeout' || mode === 'timeout-valid') {
    const timed = await first; assert.equal(timed.status, 409); assert.equal((await timed.json()).code, 'session_unknown');
    assert.equal(runtime.workbench.journal.sessionCreates()[0].state, 'unknown');
    if (mode === 'timeout') {
      preparationId = 'new-preparation';
      runtime.workbench.preparation = { operationId: preparationId, targetGeneration: 'new', sessionId: null };
    }
    finish();
    // Let the original promise process the late result before checking the old binding.
    for (let i = 0; i < 1000 && runtime.workbench.journal.sessionCreates()[0].state !== 'settled'; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(runtime.workbench.journal.sessionCreates()[0].state, 'settled');
    const onair = await post('onair', { sessionId: recorded.sessionId });
    assert.equal(onair.status, mode === 'timeout' ? 409 : 200);
    if (mode === 'timeout-valid') {
      const repeated = await post('sessions', { workspaceId: 'fixture' });
      assert.equal(repeated.status, 200); assert.equal((await repeated.json()).sessionId, recorded.sessionId);
    }
    assert.equal(creates, 1);
    console.log(JSON.stringify({ mode, timeoutStatus: timed.status, nativeCreates: creates, lateState: 'settled', onAir: onair.status }));
  } else {
    finish();
    const response = await first; const body = await response.json();
    if (mode === 'mismatch' || mode === 'managed-unbound') {
      assert.equal(response.status, 409); assert.equal(creates, 1);
      assert.equal((await post('onair', { sessionId: mode === 'mismatch' ? 'different-id' : recorded.sessionId })).status, 409);
      console.log(JSON.stringify({ mode, status: response.status, nativeCreates: creates, wrongOnAir: 409 }));
    } else {
      assert.equal(response.status, 200); assert.equal(body.ok, true); assert.equal(body.sessionId, recorded.sessionId);
      if (mode === 'managed') { assert.equal(recorded.managed, true); assert.equal(body.sessionContext.sessionId, recorded.sessionId); }
      const repeated = await post('sessions', { workspaceId: 'fixture' }); const repeatedBody = await repeated.json();
      assert.equal(repeated.status, 200); assert.equal(repeatedBody.sessionId, body.sessionId); assert.equal(creates, 1);
      const wrong = await post('onair', { sessionId: 'unrelated' }); assert.equal(wrong.status, 409);
      const onair = await post('onair', { sessionId: body.sessionId }); assert.equal(onair.status, 200); assert.equal(goLives, 1);
      console.log(JSON.stringify({ mode, status: response.status, response: { ok: body.ok, sessionId: body.sessionId }, nativeCreates: creates, duplicateStatus: duplicate.status, repeatedStatus: repeated.status, sameSession: repeatedBody.sessionId === body.sessionId, wrongOnAir: wrong.status, onAir: onair.status, goLives, journalState: runtime.workbench.journal.sessionCreates()[0].state }));
    }
  }
}
