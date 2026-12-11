import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const sdkRoot = process.env.DSH_SDK_FIXTURE_ROOT;
describe.skipIf(!sdkRoot)('example source through owner gateway', () => {
  let home: string;
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'example-owner-'));
    await mkdir(join(home, 'dsh-livestream'));
    await writeFile(join(home, 'dsh-livestream', 'settings.json'), '{"stagePort":0}');
    vi.stubEnv('DSH_HOME', home);
  });
  afterAll(async () => { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); });
  it('rejects guest, disabled and stale requests before accepting the current local session', async () => {
    const runtime = await import('../src/dsh/runtime');
    const host = await import('../src/dsh/index');
    const { Context } = await import(`${sdkRoot}/@deepseek-ai/cordis/lib/index.js`);
    const { HostConnectionService } = await import(`${sdkRoot}/@deepseek-ai/dsh-client-connection/lib/index.js`);
    const context = new Context();
    const connection = new HostConnectionService(context, [], { isAuthenticated: (r: any) => r.fixtureOwner === true, authenticateApi: () => undefined });
    host.apply({ effect(fn: () => unknown, label?: string) { if (['settings', 'example source'].includes(label ?? '')) fn(); }, provide() {}, connection });
    const shared = connection.createSharedFetchHandler('/api');
    const owner = connection.admit({ headers: { host: '127.0.0.1:49123' }, fixtureOwner: true }).peer;
    const guest = connection.createPeer({ principal: { kind: 'guest' } });
    const request = (path: string, body: unknown) => new Request(`http://127.0.0.1:49123/api/dsh-livestream/${path}`, { method: 'POST', body: JSON.stringify(body) });
    const sample = { sessionId: 'local', roomId: 'room', viewerId: '123', eventId: 'raw', name: '小鱼', text: '你好？' };
    const ingress = vi.fn();
    const stop = runtime.show.hub.onDouyinSourceEvent(ingress);
    try {
      expect((await shared.fetch(request('example-source', sample), guest)).status).toBe(403);
      expect((await shared.fetch(request('settings', { exampleSourceEnabled: true }), guest)).status).toBe(403);
      expect((await shared.fetch(request('example-source', sample), owner)).status).toBe(403);
      expect((await shared.fetch(request('settings', { exampleSourceEnabled: true }), owner)).status).toBe(200);
      expect((await shared.fetch(request('example-source', sample), owner)).status).toBe(409);
      runtime.show.goLive('local', undefined, undefined, { rehearsal: true });
      expect((await shared.fetch(request('example-source', { ...sample, sessionId: 'old' }), owner)).status).toBe(409);
      expect((await shared.fetch(request('example-source', sample), owner)).status).toBe(200);
      expect(runtime.show.hub.recentEvents().at(-1)).toMatchObject({ origin: 'example', example: { roomId: 'room', viewerId: '123', eventId: 'raw' } });
      expect(runtime.show.lookupViewer('123').kind).toBe('example');
      expect(ingress).not.toHaveBeenCalled();
      expect((await shared.fetch(request('settings', { exampleSourceEnabled: false }), owner)).status).toBe(200);
      expect((await shared.fetch(request('example-source', { ...sample, eventId: 'next' }), owner)).status).toBe(403);
    } finally { stop(); await guest.dispose(); await context.fiber.dispose(); runtime.show.dispose(); }
  });
});
