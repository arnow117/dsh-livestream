// Real connection SDK, synthetic peer and native controller; no socket listener.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { strict as assert } from 'node:assert';
const lib = process.env.DSH_SESSION_PROBE_BUILD;
const modules = process.env.DSH_SDK_FIXTURE_ROOT;
if (!lib || !modules || !process.env.DSH_HOME) throw new Error('isolated build, SDK and home required');
const { Context } = await import(pathToFileURL(join(modules, '@deepseek-ai/cordis/lib/index.js')).href);
const { HostConnectionService } = await import(pathToFileURL(join(modules, '@deepseek-ai/dsh-client-connection/lib/index.js')).href);
const source = await readFile(join(lib, 'index.js'), 'utf8');
const entry = [...source.matchAll(/import\s*\{([^}]+)\}\s*from\s*["'](\.\/chunks\/chunk-[^"']+)["']/g)].find(m => /\bworkbench\b/.test(m[1]));
assert.ok(entry);
const runtime = await import(pathToFileURL(join(lib, entry[2])).href);
runtime.settings.livePlatform = 'douyin';
runtime.workbench.preparation = { operationId: 'fixture-preparation', targetGeneration: 'synthetic', sessionId: null };
runtime.workbench.verifyStart = () => ({ ok: true, operationId: 'fixture-preparation' });
const context = new Context();
const connection = new HostConnectionService(context, [], { isAuthenticated: r => r.fixtureOwner === true, authenticateApi: () => undefined });
let calls = 0; let creates = 0;
const host = await import(pathToFileURL(join(lib, 'index.js')).href);
host.apply({ effect(fn, label) { if (label === 'sessions') return fn(); }, get(name) {
  if (name === 'workspaceRegistry') return { get: id => id === 'fixture' ? { path: '/synthetic', sessionIds: [] } : undefined };
  if (name === 'sessionController') return { create: async request => { creates++; return { sessionId: request.sessionId, agentPreset: request.agentPreset }; } };
}, provide() {}, connection: { fetch: { register(route) { return connection.fetch.register({ ...route, fetch(request) { calls++; return route.fetch(request); } }); } } } });
const handler = connection.createSharedFetchHandler('/api');
const info = { headers: { host: '127.0.0.1:49123' } };
assert.deepEqual(connection.admit(info), { rejection: 401 });
assert.deepEqual(connection.admit({ fixtureOwner: true, headers: { ...info.headers, origin: 'https://example.invalid' } }), { rejection: 403 });
const owner = connection.admit({ ...info, fixtureOwner: true }).peer;
const guest = connection.createPeer({ principal: { kind: 'guest' } });
const request = () => new Request('http://127.0.0.1:49123/api/dsh-livestream/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspaceId: 'fixture', intent: 'rehearsal' }) });
try {
  assert.equal((await handler.fetch(request(), guest)).status, 403);
  assert.equal(calls, 0); assert.equal(creates, 0);
  const response = await handler.fetch(request(), owner); const body = await response.json();
  assert.equal(response.status, 200); assert.equal(body.ok, true); assert.equal(creates, 1);
  console.log(JSON.stringify({ unauthenticated: 401, crossOrigin: 403, guest: 403, owner: response.status, ownerResponse: { ok: body.ok, sessionId: body.sessionId }, nativeCreates: creates, handlerCalls: calls }));
} finally { await guest.dispose(); await context.fiber.dispose(); runtime.show.dispose(); }
