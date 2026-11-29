import assert from 'node:assert/strict';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const [modules, plugin] = process.argv.slice(2);
if (!modules || !plugin || !process.env.DSH_HOME) throw new Error('isolated inputs required');
process.env.DSH_LIVESTREAM_PACKAGE_DIR = plugin;
const data = join(process.env.DSH_HOME, 'dsh-livestream'); await mkdir(data, { recursive: true });
await writeFile(join(data, 'private-registration.json'), JSON.stringify({ enabled:true, profile:'fixture', identity:'user_1', base:'base_1', table:'tbl_1', row:'rec_1', fields:[{id:'fld_1',label:'姓名'}] }), { mode:0o600 });
let reads = 0; let hold;
const originalExecFile = childProcess.execFile;
childProcess.execFile = (file, args, options, callback) => {
  assert.equal(file, '/opt/homebrew/bin/lark-cli');
  const output = args.includes('status')
    ? { identity: 'user', verified: true, identities: { user: { openId: 'user_1' } } }
    : { ok: true, identity: 'user', data: {
      record_id_list: ['rec_1'], field_id_list: ['fld_1'], data: [['synthetic-private']],
    } };
  const finish = () => callback(null, { stdout:JSON.stringify(output), stderr:'' });
  if (args.includes('+record-get')) { reads++; if (hold) { hold.enter(); hold.wait.then(finish); } else queueMicrotask(finish); }
  else queueMicrotask(finish);
  return {};
};
syncBuiltinESMExports();
const load = (name) => import(pathToFileURL(join(modules, '@deepseek-ai', name, 'lib/index.js')).href);
const [{ Context }, { HostConnectionService }, { default: Registry }, { default: Access }, { default: Gateway }] = await Promise.all(['cordis','dsh-client-connection','dsh-typert-registry','dsh-api-remote-access','dsh-api-gateway'].map(load));
const ctx = new Context(); const connection = new HostConnectionService(ctx, [], { isAuthenticated: r => r.fixtureOwner === true, authenticateApi: () => undefined });
await ctx.plugin(Registry); await ctx.plugin(Access); await ctx.plugin(Gateway);
let publicEvents = 0; ctx.on('session/created', () => { publicEvents++; }); ctx.on('agent/created', () => { publicEvents++; });
const host = await import(pathToFileURL(join(plugin, 'lib/index.js')).href);
let registered; const ready = new Promise(resolve => { registered = resolve; }); const disposers = [];
host.apply({ effect(fn, label) { if (['dsh-livestream private registration', 'operations', 'onair'].includes(label)) { const off = fn(); if (typeof off === 'function') disposers.push(off); return off; } },
  get(name) { return ctx.get(name); }, plugin(service) { const fiber = ctx.plugin(service); Promise.resolve(fiber).then(registered); return fiber; },
  connection: { fetch: { register(route) { return connection.fetch.register(route); } } }, provide() {} });
await Promise.race([ready, new Promise((_, reject) => setTimeout(() => reject(new Error('private registration did not mount')), 5000))]);
const owner = connection.admit({ headers: { host:'127.0.0.1:49123' }, fixtureOwner:true }).peer;
const guest = connection.createPeer({ principal:{kind:'guest'} }); const handler = connection.createSharedFetchHandler('/api');
const method = 'private-registration/turn';
const call = async (peer, args = {}) => (await (await handler.fetch(new Request(`http://127.0.0.1:49123/api/${method}`, { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({ type:'client-request', rpcId:randomUUID(), method, payload:{args} }) }), peer)).json()).result;
const operations = (body, peer = owner) => handler.fetch(new Request('http://127.0.0.1:49123/api/dsh-livestream/operations', { method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body) }), peer);
try {
  assert.equal((await call(guest)).error.code, 'remote-access/denied');
  assert.equal((await call(owner, { row:'override' })).error.code, 'gateway/arguments-invalid');
  assert.deepEqual((await call(owner)).value, { status:'disabled' }); assert.equal(reads, 0);
  assert.equal((await operations({ domain:'registration', expectedRevision:0, enabled:true }, guest)).status, 403);
  assert.equal((await operations({ domain:'registration', expectedRevision:0, enabled:true })).status, 200);
  assert.deepEqual((await call(owner)).value, { status:'ready', projection:[{label:'姓名', value:'synthetic-private'}] });
  let enter, release; const entered = new Promise(resolve => { enter = resolve; }); const wait = new Promise(resolve => { release = resolve; }); hold = { enter, wait };
  const pending = call(owner); await entered;
  assert.equal((await operations({ domain:'registration', expectedRevision:1, enabled:false })).status, 200);
  assert.equal((await operations({ domain:'registration', expectedRevision:1, enabled:true })).status, 409);
  release(); assert.deepEqual((await pending).value, { status:'denied' });
  const onair = await handler.fetch(new Request('http://127.0.0.1:49123/api/dsh-livestream/onair', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sessionId:'dsh-private-registration-fixture'})}),owner);
  assert.equal(onair.status,409); assert.equal(publicEvents,0);
  console.log(JSON.stringify({ actualHostGateway:true, ownerProjection:true, guestDenied:true, badArgsDenied:true, defaultDisabled:true, revocationSuppressed:true, staleRevisionDenied:true, privateOnairDenied:true, publicEvents, realLarkCalls:0 }));
} finally { for (const dispose of disposers.reverse()) dispose(); await guest.dispose(); await ctx.fiber.dispose(); childProcess.execFile = originalExecFile; syncBuiltinESMExports(); }
