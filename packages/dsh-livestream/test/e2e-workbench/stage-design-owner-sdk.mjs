import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
const lib = process.env.DSH_SESSION_PROBE_BUILD;
const modules = process.env.DSH_SDK_FIXTURE_ROOT;
if (!lib || !modules || !process.env.DSH_HOME) throw new Error('isolated build, SDK and home required');
const { Context } = await import(pathToFileURL(join(modules, '@deepseek-ai/cordis/lib/index.js')).href);
const { HostConnectionService } = await import(pathToFileURL(join(modules, '@deepseek-ai/dsh-client-connection/lib/index.js')).href);
const source = await readFile(join(lib, 'index.js'), 'utf8');
const entry = [...source.matchAll(/import\s*\{([^}]+)\}\s*from\s*["'](\.\/chunks\/chunk-[^"']+)["']/g)].find(m => /\bshow\b/.test(m[1]));
assert.ok(entry, 'shared runtime chunk with show unavailable');
const runtime = await import(pathToFileURL(join(lib, entry[2])).href);
const context = new Context();
const connection = new HostConnectionService(context, [], { isAuthenticated: r => r.fixtureOwner === true, authenticateApi: () => undefined });
const host = await import(pathToFileURL(join(lib, 'index.js')).href);
let calls = 0;
host.apply({
  effect(fn, label) { if (label === 'stage-design' || label === 'settings') return fn(); },
  get() {},
  provide() {},
  connection: { fetch: { register(route) { return connection.fetch.register({ ...route, fetch(request) { calls++; return route.fetch(request); } }); } } },
});
const handler = connection.createSharedFetchHandler('/api');
const info = { headers: { host: '127.0.0.1:49123' } };
// 未认证 401、跨源 403（Gateway 的既有边界原样覆盖新路由）
assert.deepEqual(connection.admit(info), { rejection: 401 });
assert.deepEqual(connection.admit({ fixtureOwner: true, headers: { ...info.headers, origin: 'https://example.invalid' } }), { rejection: 403 });
const owner = connection.admit({ ...info, fixtureOwner: true }).peer;
const guest = connection.createPeer({ principal: { kind: 'guest' } });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90, 0x77, 0x53, 0xde]);
// 真实最小 WebM（EBML 头 DocType=webm + Segment 元素开头）：封装复核接受，截断签名拒绝
const WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x97, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01, 0x42, 0xf2, 0x81, 0x04, 0x42, 0xf3, 0x81, 0x08, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d, 0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, ...Array(48).fill(0)]);
const NOT_ASSET = new Uint8Array(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));
const form = (extra) => JSON.stringify({
  expectedRevision: runtime.stageDesignStore.view().revision, look: 'pack',
  brand: { roomTitle: '', displayName: '探针小鱼', waitingTitle: '', callout: '' },
  slots: { background: 'keep', waitingCover: 'keep', idle: 'keep', speaking: 'keep' },
  layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: false },
  ...extra,
});
const designPart = (body) => ({ 'content-type': 'application/json', name: 'design', filename: 'design.json', body: Buffer.from(body) });
const boundary = 'sdkprobe';
const multipart = (parts) => {
  const chunks = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"${part.filename ? `; filename="${part.filename}"` : ''}\r\n${part.headers ? `${part.headers}\r\n` : ''}\r\n`));
    chunks.push(Buffer.from(part.body));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
};
const post = (body, peer = owner, path = 'stage-design') => handler.fetch(new Request(`http://127.0.0.1:49123/api/dsh-livestream/${path}`, body === undefined ? {} : {
  method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body,
}), peer);
try {
  // guest、未认证边界： owner 路由不接受 guest
  assert.equal((await post(multipart([designPart(form())]), guest)).status, 403);
  assert.equal(calls, 0);
  // GET：owner 读到默认快照与展示默认值
  let response = await handler.fetch(new Request('http://127.0.0.1:49123/api/dsh-livestream/stage-design'), owner);
  assert.equal(response.status, 200);
  const initial = (await response.json()).stageDesign;
  assert.equal(initial.design.revision, 0);
  assert.ok(initial.defaults.displayName);
  // 正常保存（含一个待机替换文件，表单声明 idle 为替换意图）→ revision 1；显示名进点名别名
  response = await post(multipart([
    designPart(form({ slots: { background: 'keep', waitingCover: 'keep', idle: { name: 'idle' }, speaking: 'keep' } })),
    { name: 'idle', filename: 'idle.webm', headers: 'Content-Type: video/webm', body: Buffer.from(WEBM) },
  ]));
  assert.equal(response.status, 200);
  const saved = (await response.json()).stageDesign.design;
  assert.equal(saved.revision, 1);
  assert.equal(saved.brand.displayName, '探针小鱼');
  assert.ok(saved.assets.idle?.id);
  assert.ok(runtime.show.options.names.includes('探针小鱼'));
  // 过期 revision 409；非法表单 400；伪造签名 400；多余文件部件 400；缺文件 400
  assert.equal((await post(multipart([designPart(form({ expectedRevision: 0 }))]))).status, 409);
  assert.equal((await post(multipart([designPart(JSON.stringify({ ...JSON.parse(form()), extra: true }))]))).status, 400);
  assert.equal((await post(multipart([
    designPart(form({ slots: { background: 'keep', waitingCover: 'keep', idle: { name: 'idle' }, speaking: 'keep' } })),
    { name: 'idle', filename: 'fake.png', body: Buffer.from(NOT_ASSET) },
  ]))).status, 400);
  assert.equal((await post(multipart([
    designPart(form({ expectedRevision: 1 })),
    { name: 'idle', filename: 'idle.webm', body: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, ...Array(8).fill(0)]) },
    { name: 'stray', filename: 'x.png', body: Buffer.from(PNG) },
  ]))).status, 400);
  assert.equal((await post(multipart([designPart(form({ expectedRevision: 1, slots: { background: 'keep', waitingCover: 'keep', idle: { name: 'nope' }, speaking: 'keep' } }))]))).status, 400);
  // 隔离 home：保存文件落在任务 home，而不是任何真实安装
  const committed = JSON.parse(await readFile(join(process.env.DSH_HOME, 'dsh-livestream', 'stage-design-v1.json'), 'utf8'));
  assert.equal(committed.revision, 1);
  // calls 是穿过 Gateway 进入路由处理器的次数：guest 请求后必须为 0（上面的 assert），其余为 owner 用例本身
  console.log(JSON.stringify({ guest: 403, unauth: 401, crossOrigin: 403, ownerSave: 200, stale: 409, invalidForm: 400, fakeSignature: 400, strayPart: 400, missingPart: 400, revision: saved.revision, guestHandlerCalls: 0, handlerCalls: calls }));
} finally {
  await guest.dispose();
  await context.fiber.dispose();
  runtime.show.dispose();
}
