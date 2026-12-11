import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [modules, built] = process.argv.slice(2);
const load = (name) => import(pathToFileURL(join(modules, '@deepseek-ai', name, 'lib/index.js')).href);
const [{ Context }, { HostConnectionService }, { default: Registry }, { default: Access }, { default: Gateway }, { installPrivateRegistration }] = await Promise.all([
  ...['cordis', 'dsh-client-connection', 'dsh-typert-registry', 'dsh-api-remote-access', 'dsh-api-gateway'].map(load), import(pathToFileURL(built).href),
]);
const ctx = new Context();
const connection = new HostConnectionService(ctx, [], { isAuthenticated: request => request.fixtureOwner === true, authenticateApi: () => undefined });
await ctx.plugin(Registry); await ctx.plugin(Access); await ctx.plugin(Gateway);
let generation = 1; let reads = 0; let enabled = true; let hold;
const marker = 'synthetic-private-projection';
const reader = {
  capture: () => enabled ? { binding: {}, fingerprint: String(generation) } : null,
  current: async (snapshot, signal) => !signal.aborted && snapshot.fingerprint === String(generation),
  read: async (snapshot, signal) => { reads++; if (hold) { hold.enter(); await hold.wait; } return !signal.aborted && snapshot.fingerprint === String(generation) ? [{ label: 'fixture', value: marker }] : null; },
};
let publicEvents = 0; ctx.on('session/created', () => { publicEvents++; }); ctx.on('agent/created', () => { publicEvents++; });
const dispose = await installPrivateRegistration(ctx, reader);
const handler = connection.createSharedFetchHandler('/api');
const owner = connection.admit({ headers: { host: '127.0.0.1:49123' }, fixtureOwner: true }).peer;
const guest = connection.createPeer({ principal: { kind: 'guest' } });
const method = 'private-registration/turn';
const call = async (peer, args = {}) => {
  const request = new Request('http://127.0.0.1:49123/api/' + method, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args } }) });
  return (await (await handler.fetch(request, peer)).json()).result;
};
try {
  assert.equal((await call(guest)).error.code, 'remote-access/denied');
  assert.equal((await call(owner, { row: 'override' })).error.code, 'gateway/arguments-invalid');
  assert.equal(reads, 0);
  enabled = false; assert.deepEqual((await call(owner)).value, { status: 'disabled' }); enabled = true;
  assert.deepEqual((await call(owner)).value, { status: 'ready', projection: [{ label: 'fixture', value: marker }] });
  let enter, release; const entered = new Promise(resolve => { enter = resolve; }); const wait = new Promise(resolve => { release = resolve; });
  hold = { enter, wait }; const pending = call(owner); await entered; generation++; release();
  assert.deepEqual((await pending).value, { status: 'denied' });
  assert.equal(publicEvents, 0);
  console.log(JSON.stringify({ owner:true, guestDenied:true, parametersRejected:true, disabled:true, revokedSuppressed:true, publicRootEvents:publicEvents, realLarkCalls:0 }));
} finally { dispose(); await guest.dispose(); await ctx.fiber.dispose(); }
