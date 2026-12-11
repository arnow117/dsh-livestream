import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const port = Number(process.argv[2]);
const taskRoot = process.env.DSH_PUBLIC_CHAT_E2E_ROOT;
const builtRoot = process.env.DSH_PUBLIC_CHAT_BUILT_ROOT;
if (!taskRoot || !builtRoot || !Number.isSafeInteger(port) || port <= 0 || [3080, 3081, 7390, 8757].includes(port)) {
  throw new Error('isolated fixture configuration required');
}
const dataDir = join(process.env.DSH_HOME, 'dsh-livestream');
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ stagePort: 0, stageToken: 'fixture-stage-token',
  livePlatform: 'douyin', douyinRoomId: '101' }), { mode: 0o600 });
const sdk = process.env.DSH_PUBLIC_CHAT_E2E_SDK_ROOT;
if (!sdk) throw new Error('public SDK root required');
const qr = `data:image/png;base64,${readFileSync(process.env.DSH_QR_FIXTURE).toString('base64')}`;
const { Context } = await import(pathToFileURL(join(sdk, '@deepseek-ai/cordis/lib/index.js')).href);
const { HostConnectionService } = await import(pathToFileURL(join(sdk, '@deepseek-ai/dsh-client-connection/lib/index.js')).href);
const ctx = new Context();
const connection = new HostConnectionService(ctx, [], {
  isAuthenticated: (request) => request.headers['x-fixture-owner'] === 'owner-fixture',
  authenticateApi: () => undefined,
});
const disposers = [];
const effects = new Set(['state', 'settings', 'public chat', 'dsh-livestream public chat']);
const hostContext = {
  effect(effect, label) {
    if (!effects.has(label)) return;
    const dispose = effect();
    if (typeof dispose === 'function') disposers.push(dispose);
  },
  get() { return undefined; },
  provide() {},
  connection: { fetch: connection.fetch },
};
const host = await import(pathToFileURL(join(builtRoot, 'index.js')).href);
const runtime = await import(pathToFileURL(process.env.DSH_PUBLIC_CHAT_BUILT_RUNTIME).href);
let handler;
try {
  host.apply(hostContext);
  handler = connection.createSharedFetchHandler('/api');
} catch (error) {
  await Promise.allSettled(disposers.reverse().map(async (dispose) => dispose()));
  try { runtime.show.dispose(); } finally { await ctx.fiber.dispose(); }
  throw error;
}
let failNextSave = false;
let settingsPosts = 0;
let publicActions = 0;
let login = { state: 'idle', revision: 0 };
let showLongHistory = false;
let showUnknown = false;
const longId = 'request-' + 'r'.repeat(110);
const longSource = 'source-' + 's'.repeat(180);
const longDigest = 'a'.repeat(64);
const longGrant = { version: 'dsh-public-chat-v1', transportKind: 'fixture', buildDigest: longDigest,
  principalUid: '42', roomId: '101', platformRoomId: '202', liveEpoch: 'live-' + 'l'.repeat(80),
  grantId: 'grant-' + 'g'.repeat(80), materialDigest: longDigest };
const longView = { available: true, historyAvailable: true, starting: false, hold: true, grant: null,
  identity: { accountRecordId: 'account-' + 'a'.repeat(100), roomId: '101', principalUid: '42', platformRoomId: '202', qualified: false },
  messages: [{ requestId: longId, sourceKey: longSource, state: 'unknown', textDigest: longDigest, createdAtMs: 1000,
    writeAttempted: true, executionEnded: true, senderProcessNonce: 'sender', requestHash: longDigest,
    helperPayloadHash: longDigest, autoEvent: null, facts: [], factsRevision: 0, factsDigest: longDigest,
    conflicts: [], terminalEvidence: null, recovery: { state: 'pending', controlId: 'control-' + 'c'.repeat(110) }, grant: longGrant }],
  controls: [{ id: 'control-' + 'c'.repeat(110), kind: 'authorize', historicalState: 'unknown', adoptedInCurrentInstance: false }] };

const server = createServer((request, response) => {
  void (async () => {
    if (request.url === '/') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(`<!doctype html><html><body><div id="app"></div><script src="/console.js"></script>${process.env.DSH_SESSION_E2E_KIND === 'built' ? '<script src="/built-client.js"></script>' : ''}</body></html>`);
      return;
    }
    if (request.url === '/built-client.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' });
      response.end(readFileSync(join(builtRoot, 'client.js')));
      return;
    }
    if (request.url === '/console.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' });
      response.end(readFileSync(join(taskRoot, 'output/e2e-console.js')));
      return;
    }
    if (request.url === '/fixture-long-public-chat') {
      showLongHistory = true;
      response.writeHead(204);
      response.end();
      return;
    }
    if (request.url === '/fixture-unknown') {
      showUnknown = true;
      response.writeHead(204); response.end(); return;
    }
    if (request.url === '/fixture-login-failure') {
      login = { state: 'failed', revision: 3, attemptId: 'synthetic-attempt' };
      response.writeHead(204); response.end(); return;
    }
    if (request.url === '/fixture-stage-origin' && request.method === 'GET') {
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ origin: new URL(runtime.server.url).origin, pid: process.pid }));
      return;
    }
    if (request.url === '/fixture-counts') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ settingsPosts, publicActions }));
      return;
    }
    if (request.url === '/fixture-finish') {
      response.once('finish', () => { void close().then(() => process.exit(0)); });
      response.writeHead(204); response.end(); return;
    }
    if (request.url === '/fixture-fail-next-save') {
      failNextSave = true;
      response.writeHead(204); response.end(); return;
    }
    const admission = connection.admit(request);
    if ('rejection' in admission) { response.writeHead(admission.rejection); response.end(); return; }
    if (showLongHistory && request.url === '/api/dsh-livestream/public-chat' && request.method === 'GET') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, publicChat: longView }));
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    if (request.url === '/api/dsh-livestream/public-chat') {
      if (request.method === 'POST') {
        publicActions++;
        const action = JSON.parse(body.toString('utf8')).action;
        if (action === 'login-start') login = { state: 'waiting', revision: 1, attemptId: 'synthetic-attempt', qrDataUrl: qr };
        if (action === 'login-cancel') login = { state: 'cancelled', revision: 2, attemptId: 'synthetic-attempt' };
        if (action === 'confirm-session') login = { state: 'authenticated', revision: 3, attemptId: 'synthetic-attempt', principalUid: '42' };
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ ok: true, publicChat: { available: false, historyAvailable: false, starting: false,
        transportKind: 'session_http', login, liveConnected: false, hold: true, grant: null,
        identity: { accountRecordId: 'synthetic', roomId: '101', principalUid: null, platformRoomId: null, qualified: false },
        messages: showUnknown ? longView.messages : [], controls: showUnknown ? longView.controls : [],
        registration: { dispatching: false, cooldownRemainingMs: 0, last: null,
          counts: { attempts: 0, succeeded: 0, unknown: 0 } } } }));
      return;
    }
    if (request.url === '/fixture-confirm') {
      login = { state: 'confirmation_required', revision: 1, attemptId: 'synthetic-attempt', principalUid: '42', bindingRef: 'synthetic-binding' };
      response.writeHead(204); response.end(); return;
    }
    if (request.url === '/api/dsh-livestream/settings' && request.method === 'POST') {
      settingsPosts++;
      if (failNextSave) {
        failNextSave = false;
        response.writeHead(503, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: false, error: 'fixture failure' }));
        return;
      }
    }
    if (request.url === '/api/dsh-livestream/public-chat' && request.method === 'POST') publicActions++;
    const result = await handler.fetch(new Request(`http://127.0.0.1:${port}${request.url}`, {
      method: request.method, headers: { 'content-type': 'application/json' }, ...(body.length ? { body } : {}),
    }), admission.peer);
    response.writeHead(result.status, Object.fromEntries(result.headers.entries()));
    response.end(Buffer.from(await result.arrayBuffer()));
  })().catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); });
});
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  const errors = [];
  try { server.closeAllConnections(); } catch (error) { errors.push(error); }
  try { runtime.server.stop(); } catch (error) { errors.push(error); }
  console.log(`owned-stage-listener pid=${process.pid} closed`);
  for (const dispose of disposers.reverse()) {
    try { await dispose(); } catch (error) { errors.push(error); }
  }
  try { runtime.show.dispose(); } catch (error) { errors.push(error); }
  try { await ctx.fiber.dispose(); } catch (error) { errors.push(error); }
  if (server.listening) {
    await new Promise((resolve) => { server.close(resolve); server.closeIdleConnections(); });
  }
  console.log(`owned-e2e-listener pid=${process.pid} closed`);
  if (errors.length) throw new AggregateError(errors, 'fixture cleanup failed');
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void close().then(() => process.exit(0)); });

try {
  await runtime.server.start();
  const stage = new URL(runtime.server.url);
  const stagePort = Number(stage.port);
  if (stage.protocol !== 'http:' || stage.hostname !== '127.0.0.1' || !Number.isSafeInteger(stagePort)
      || stagePort <= 0 || [3080, 3081, 7390, 8757].includes(stagePort)) {
    throw new Error('task stage listener unavailable');
  }
  console.log(`owned-stage-listener pid=${process.pid} port=${stagePort}`);
  server.once('error', (error) => {
    console.error('owned app listener failed', error.message);
    void close().finally(() => process.exit(1));
  });
  server.listen(port, '127.0.0.1', () => console.log(`owned-e2e-listener pid=${process.pid} port=${port}`));
} catch (error) {
  await close();
  throw error;
}
