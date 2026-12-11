import { createHash } from 'node:crypto';
import { createServer, type RequestListener, type Server } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadStoreSkills, sameStoreBinding, StoreChannel, storeConfigFromEnv, type StoreBinding } from '../src/dsh/storeChannel';

const servers: Server[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function listen(handler: RequestListener) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing address');
  return { url: `http://127.0.0.1:${address.port}`, token: 'fixture-token', endpointId: 'live-a', skillRoot: '/unused' };
}

async function fixture(payload: unknown, status = 200) {
  const calls: Array<{ url?: string; authorization?: string }> = [];
  const config = await listen((request, response) => {
    calls.push({ url: request.url, authorization: request.headers.authorization });
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(payload));
  });
  return { calls, config };
}
const binding: StoreBinding = { status: 'bound', endpointId: 'live-a', channel: 'live', storeId: 'store-a', bindingId: 'binding-a', bindingRevision: 1, skillBundleVersion: '1.0.0' };
const item = { productId: 'p', skuId: 's', name: '2 升装', aliases: [], priceFen: 4500, onSale: true, availableQuantity: null, publicNote: null };
const catalogPage = { status: 'ok', storeId: 'store-a', channel: 'live', catalogRevision: 1, results: [item], nextCursor: null };

describe('trusted store channel', () => {
  it('does not accept remote endpoints or partial configuration', () => {
    expect(storeConfigFromEnv({})).toBeNull();
    expect(storeConfigFromEnv({ DSH_STORE_URL: 'http://127.0.0.1:1234' })).toBe('invalid');
    expect(storeConfigFromEnv({ DSH_STORE_URL: 'https://example.com', DSH_STORE_TOKEN: 't', DSH_STORE_ENDPOINT_ID: 'e', DSH_STORE_SKILL_ROOT: '/skills' })).toBe('invalid');
  });
  it('reads a live binding with host credentials and excludes unexpected fields', async () => {
    const { calls, config } = await fixture({ ...binding, secret: 'must-not-return' });
    expect(await new StoreChannel(config).binding()).toEqual(binding);
    expect(calls).toEqual([{ url: '/v1/channel/binding', authorization: 'Bearer fixture-token' }]);
  });
  it('allows a local catalog only when the configured live endpoint confirms no binding', async () => {
    const unbound = { status: 'unbound', reason: 'no-binding', endpointId: 'live-a', channel: 'live' };
    const neverBound = await fixture(unbound);
    expect(await new StoreChannel(neverBound.config).binding()).toEqual({ status: 'unbound', reason: 'no-binding' });
    for (const payload of [
      { ...unbound, reason: 'revoked' },
      { ...unbound, endpointId: 'other' },
      { ...unbound, channel: 'onsite' },
      { status: 'unbound', reason: 'no-binding' },
      { ...unbound, reason: 'invalid' },
      { ...binding, endpointId: 'other' },
      { ...binding, channel: 'onsite' },
      { ...binding, bindingRevision: 0 },
    ]) {
      const { config } = await fixture(payload);
      expect(await new StoreChannel(config).binding()).toEqual({ status: 'unavailable' });
    }
    const unauthorized = await fixture({ status: 'unbound', reason: 'revoked' }, 401);
    expect(await new StoreChannel(unauthorized.config).binding()).toEqual({ status: 'unavailable' });
    const failed = await fixture({ error: 'private' }, 503);
    expect(await new StoreChannel(failed.config).binding()).toEqual({ status: 'unavailable' });
    expect(await new StoreChannel('invalid').binding()).toEqual({ status: 'unavailable' });
  });
  it('rejects overlarge responses', async () => {
    const { config } = await fixture({ ...binding, padding: 'x'.repeat(70_000) });
    expect(await new StoreChannel(config).binding()).toEqual({ status: 'unavailable' });
  });
  it('reads a full page of supported UTF-8 product fields', async () => {
    const items = Array.from({ length: 50 }, (_, index) => ({
      ...item,
      productId: `商品-${index}`,
      skuId: `库存-${index}`,
      name: '商'.repeat(64),
      aliases: Array.from({ length: 10 }, (_, alias) => String(alias) + '别'.repeat(31)),
      publicNote: '注'.repeat(200),
    }));
    const page = { ...catalogPage, results: items };
    expect(Buffer.byteLength(JSON.stringify(page))).toBeGreaterThan(64 * 1024);
    const { config } = await fixture(page);
    const catalog = await new StoreChannel(config).catalog(binding);
    expect(catalog?.items).toHaveLength(50);
    expect(catalog).toEqual({ catalogRevision: 1, items });
  });
  it('reads a catalog beyond 500 items through the last page', async () => {
    const items = Array.from({ length: 501 }, (_, index) => ({ ...item, skuId: `sku-${index}` }));
    const requests: Array<{ bindingId: string; bindingRevision: number; query: { type: string; pageSize: number; cursor?: string } }> = [];
    const config = await listen((request, response) => {
      let body = '';
      request.setEncoding('utf8').on('data', (chunk) => { body += chunk; }).on('end', () => {
        const input = JSON.parse(body);
        requests.push(input);
        const offset = Number(input.query.cursor ?? 0);
        const end = offset + input.query.pageSize;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ...catalogPage, results: items.slice(offset, end), nextCursor: end < items.length ? String(end) : null }));
      });
    });
    const catalog = await new StoreChannel(config).catalog(binding);
    expect(catalog?.items).toHaveLength(501);
    expect(catalog).toEqual({ catalogRevision: 1, items });
    expect(requests).toHaveLength(11);
    expect(requests.at(-1)).toEqual({ bindingId: binding.bindingId, bindingRevision: binding.bindingRevision, query: { type: 'list', pageSize: 50, cursor: '500' } });
  });
  it('keeps the page byte limit for catalog responses', async () => {
    const { config } = await fixture({ ...catalogPage, padding: 'x'.repeat(512 * 1024) });
    expect(await new StoreChannel(config).catalog(binding)).toBeNull();
  });
  it('does not return a mixed-version or malformed paginated catalog', async () => {
    let calls = 0;
    const config = await listen((_request, response) => {
      calls++;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok', storeId: 'store-a', channel: 'live', catalogRevision: calls,
        results: [{ ...item, skuId: `s${calls}` }], nextCursor: calls === 1 ? 'next' : null }));
    });
    expect(await new StoreChannel(config).catalog(binding)).toBeNull();
    expect(calls).toBe(2);
  });
  it('keeps only the allowed projection and rejects a wrong store or invalid price', async () => {
    const payload = { ...catalogPage, results: [{ ...item, secret: 'private' }] };
    const accepted = await fixture(payload);
    const projection = await new StoreChannel(accepted.config).catalog(binding);
    expect(projection?.items[0].priceFen).toBe(4500);
    expect(JSON.stringify(projection)).not.toContain('private');
    const wrongStore = await fixture({ ...payload, storeId: 'store-b' });
    expect(await new StoreChannel(wrongStore.config).catalog(binding)).toBeNull();
    const badPrice = await fixture({ ...payload, results: [{ ...item, priceFen: -1 }] });
    expect(await new StoreChannel(badPrice.config).catalog(binding)).toBeNull();
  });
  it('pins the deployed digest and validates the complete V2 artifact and binding identity', async () => {
    const root = await mkdtemp(join(tmpdir(), 'store-v2-')); roots.push(root);
    await mkdir(join(root, 'greeting')); await mkdir(join(root, 'sales-guide'));
    const bodies = ['---\n# greeting V1\n', '---\n# sales V2 unique\n'];
    const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
    const manifest = { bundleVersion: '2.0.0', skills: [
      { id: 'store-greeting', name: 'store-greeting', version: '1.0.0', path: 'greeting/SKILL.md', sha256: hash(bodies[0]) },
      { id: 'store-sales-guide', name: 'store-sales-guide', version: '2.0.0', path: 'sales-guide/SKILL.md', sha256: hash(bodies[1]) },
    ] };
    await writeFile(join(root, 'greeting/SKILL.md'), bodies[0]);
    await writeFile(join(root, 'sales-guide/SKILL.md'), bodies[1]);
    const bytes = JSON.stringify(manifest);
    await writeFile(join(root, 'manifest.json'), bytes);
    const identity = { version: '2.0.0', manifestSha256: hash(bytes) };
    expect((await loadStoreSkills(root, identity, identity.manifestSha256)).map((v) => v.body)).toEqual(bodies);
    const pin = join(root, 'trusted.sha256');
    await writeFile(pin, identity.manifestSha256 + '\n');
    const client = new StoreChannel({ url: 'http://127.0.0.1:1', token: 'fixture', endpointId: 'live-a', skillRoot: root, manifestSha256File: pin });
    expect((await client.skills({ ...binding, availableSkillBundle: identity }))[1].body).toBe(bodies[1]);
    await writeFile(pin, '0'.repeat(64));
    await expect(client.skills({ ...binding, availableSkillBundle: identity })).rejects.toThrow('manifest mismatch');
    await expect(loadStoreSkills(root, identity)).rejects.toThrow('manifest mismatch');
    await expect(loadStoreSkills(root, identity, '0'.repeat(64))).rejects.toThrow('manifest mismatch');
    await expect(loadStoreSkills(root)).rejects.toThrow('manifest mismatch');
    await expect(loadStoreSkills(root, { ...identity, version: '3.0.0' }, identity.manifestSha256)).rejects.toThrow();
    await writeFile(join(root, 'sales-guide/SKILL.md'), '---\nmodified\n');
    await expect(loadStoreSkills(root, identity, identity.manifestSha256)).rejects.toThrow('body mismatch');
    await rm(join(root, 'sales-guide/SKILL.md'));
    await symlink(join(root, 'greeting/SKILL.md'), join(root, 'sales-guide/SKILL.md'));
    await expect(loadStoreSkills(root, identity, identity.manifestSha256)).rejects.toThrow();
    expect(sameStoreBinding(binding, { ...binding, skillBundleVersion: '2.0.0', availableSkillBundle: identity })).toBe(true);
    expect(sameStoreBinding(binding, { ...binding, storeId: 'other' })).toBe(false);
    expect(sameStoreBinding(binding, { status: 'unavailable' })).toBe(false);
  });
  it('rejects malformed publication metadata without falling back to V1', async () => {
    for (const availableSkillBundle of [null, {}, { version: '2.0.0', manifestSha256: 'bad' }]) {
      const { config } = await fixture({ ...binding, availableSkillBundle });
      expect(await new StoreChannel(config).binding()).toEqual({ status: 'unavailable' });
    }
  });
  it.skipIf(!process.env.DSH_STORE_TEST_SKILL_ROOT)('checks the fixed manifest and actual skill bytes, rejecting tampering', async () => {
    const source = process.env.DSH_STORE_TEST_SKILL_ROOT;
    if (!source) throw new Error('DSH_STORE_TEST_SKILL_ROOT must point to the fixed 1.0.0 skill bundle');
    const root = await mkdtemp(join(tmpdir(), 'feat024-skills-')); roots.push(root);
    await cp(source, root, { recursive: true });
    const skills = await loadStoreSkills(root);
    expect(skills.map(({ id, version }) => ({ id, version }))).toEqual([{ id: 'store-greeting', version: '1.0.0' }, { id: 'store-sales-guide', version: '1.0.0' }]);
    expect(skills[0].body).toContain('# store-greeting');
    await writeFile(join(root, 'greeting/SKILL.md'), 'tampered');
    await expect(loadStoreSkills(root)).rejects.toThrow('body mismatch');
    await writeFile(join(root, 'manifest.json'), '{}');
    await expect(loadStoreSkills(root)).rejects.toThrow('manifest mismatch');
  });
  it.skipIf(!process.env.DSH_STORE_TEST_ROOT)('reads the light binding lifecycle from the fixed store service', async () => {
    const moduleUrl = pathToFileURL(join(process.env.DSH_STORE_TEST_ROOT!, 'tests/fixtures/helpers.mjs')).href;
    const { startTestServer, loginAs, SYNTHETIC, FIXTURE_PATHS } = await import(/* @vite-ignore */ moduleUrl);
    const config = JSON.parse(await readFile(FIXTURE_PATHS.config, 'utf8'));
    delete config.coordinationMode;
    const instance = await startTestServer({ label: 'feat024-binding', config });
    try {
      const client = new StoreChannel({ url: instance.url, token: SYNTHETIC.tokens.liveA, endpointId: SYNTHETIC.endpoints.liveA, skillRoot: join(process.env.DSH_STORE_TEST_ROOT!, 'skills') });
      expect(await client.binding()).toEqual({ status: 'unbound', reason: 'no-binding' });
      const owner = await loginAs(instance.url, SYNTHETIC.owners.a);
      const response = await fetch(`${instance.url}/v1/admin/stores/store-a/bindings/live-a`, {
        method: 'PUT', headers: { 'content-type': 'application/json', cookie: owner.cookie, 'x-csrf-token': owner.csrfToken },
        body: JSON.stringify({ expectedRevision: 0, enabled: true, skillBundleVersion: '1.0.0' }),
      });
      expect(response.status).toBe(200);
      const liveBinding = await client.binding();
      expect(liveBinding).toMatchObject({ status: 'bound', endpointId: 'live-a', channel: 'live', storeId: 'store-a', skillBundleVersion: '1.0.0' });
      if (liveBinding.status !== 'bound') throw new Error('binding unavailable');
      const catalog = await client.catalog(liveBinding);
      expect(catalog?.items.find((item) => item.skuId === 'sku-2l')).toMatchObject({ productId: 'prod-2l', priceFen: 4500 });
      expect(JSON.stringify(catalog)).not.toContain('SYNTH-LIVE');
      expect((await client.skills()).map((skill) => skill.id)).toEqual(['store-greeting', 'store-sales-guide']);
      const revoked = await fetch(`${instance.url}/v1/admin/stores/store-a/bindings/live-a`, {
        method: 'PUT', headers: { 'content-type': 'application/json', cookie: owner.cookie, 'x-csrf-token': owner.csrfToken },
        body: JSON.stringify({ expectedRevision: liveBinding.bindingRevision, enabled: false, skillBundleVersion: '1.0.0' }),
      });
      expect(revoked.status).toBe(200);
      expect(await client.binding()).toEqual({ status: 'unavailable' });
    } finally { await instance.close(); }
  });
});
