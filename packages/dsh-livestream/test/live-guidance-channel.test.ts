import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { StoreChannel, type StoreBinding } from '../src/dsh/storeChannel';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});
const binding: StoreBinding = { status: 'bound', endpointId: 'live-a', channel: 'live', storeId: 'store-a', bindingId: 'binding-a', bindingRevision: 1, skillBundleVersion: '1.0.0' };
const payload = { status: 'ok', endpointId: 'live-a', channel: 'live', storeId: 'store-a', bindingId: 'binding-a', bindingRevision: 1, storeName: '门店 A', publicGuidance: '接待台在入口右侧。' };
async function server(handler: Parameters<typeof createServer>[0]) {
  const s = createServer(handler); servers.push(s);
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const address = s.address(); if (!address || typeof address === 'string') throw new Error('no address');
  return new StoreChannel({ url: `http://127.0.0.1:${address.port}`, token: 'fixture', endpointId: 'live-a', skillRoot: '/unused' });
}
describe('live guidance contract', () => {
  it('reads each time, with only binding identity, projecting only public facts', async () => {
    const calls: unknown[] = [];
    const client = await server((req, res) => {
      let body = ''; req.on('data', (chunk) => { body += chunk; }); req.on('end', () => {
        calls.push([req.method, req.url, req.headers.authorization, JSON.parse(body)]);
        res.end(JSON.stringify({ ...payload, publicGuidance: calls.length === 1 ? payload.publicGuidance : null, private: 'secret' }));
      });
    });
    expect(await client.greeting(binding)).toEqual({ status: 'ok', storeName: '门店 A', publicGuidance: payload.publicGuidance });
    expect(await client.greeting(binding)).toEqual({ status: 'ok', storeName: '门店 A', publicGuidance: null });
    expect(calls).toEqual(Array(2).fill(['POST', '/v1/channel/live/greeting', 'Bearer fixture', { bindingId: 'binding-a', bindingRevision: 1 }]));
  });
  it('distinguishes unavailable service from authorization rejection', async () => {
    for (const status of [201, 401, 403, 409, 404, 500]) {
      const client = await server((_req, res) => { res.writeHead(status); res.end(); });
      expect(await client.greeting(binding)).toEqual(status === 401 || status === 403 || status === 409
        ? { status: 'denied' } : { status: 'unavailable', reason: `http-${status}` });
    }
  });
  it('rejects invalid identities, text, encoding and oversized response', async () => {
    const cases: unknown[] = [
      { ...payload, endpointId: 'wrong' }, { ...payload, storeId: 'wrong' }, { ...payload, bindingId: 'wrong' },
      { ...payload, bindingRevision: 2 }, { ...payload, channel: 'onsite' }, { ...payload, storeName: '' },
      { ...payload, publicGuidance: '' }, { ...payload, publicGuidance: ' x ' }, { ...payload, publicGuidance: '字'.repeat(1366) },
      { ...payload, publicGuidance: '\ud800' }, { ...payload, publicGuidance: undefined }, { ...payload, extra: 'x'.repeat(70000) },
    ];
    for (const value of cases) {
      const client = await server((_req, res) => res.end(JSON.stringify(value)));
      expect((await client.greeting(binding)).status).toBe('unavailable');
    }
    const client = await server((_req, res) => res.end(Buffer.from([0xff])));
    expect((await client.greeting(binding)).status).toBe('unavailable');
    const boundary = await server((_req, res) => res.end(JSON.stringify({ ...payload, publicGuidance: '字'.repeat(1365) + 'x' })));
    expect((await boundary.greeting(binding)).status).toBe('ok');
  });
  it('treats cancellation and redirects as unavailable', async () => {
    const client = await server((_req, res) => { res.writeHead(302, { location: 'http://127.0.0.1:1/' }); res.end(); });
    expect((await client.greeting(binding)).status).toBe('unavailable');
    const controller = new AbortController(); controller.abort();
    expect(await client.greeting(binding, controller.signal)).toEqual({ status: 'unavailable', reason: 'cancelled' });
  });
  it('bounds a stalled request and records a timeout', async () => {
    const client = await server((_req, res) => { res.on('close', () => res.end()); });
    expect(await client.greeting(binding)).toEqual({ status: 'unavailable', reason: 'timeout' });
  });
});
