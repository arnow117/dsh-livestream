import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const sdkRoot = process.env.DSH_SDK_FIXTURE_ROOT;
describe.skipIf(!sdkRoot)('source controls through the owner SDK', () => {
  let home: string;
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'source-owner-sdk-'));
    await mkdir(join(home, 'dsh-livestream'));
    await writeFile(join(home, 'dsh-livestream', 'settings.json'), '{"stagePort":0}');
    vi.stubEnv('DSH_HOME', home);
  });
  afterAll(async () => { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); });

  it('rejects guest settings and connection actions before any mutation', async () => {
    const runtime = await import('../src/dsh/runtime');
    const host = await import('../src/dsh/index');
    const { Context } = await import(`${sdkRoot}/@deepseek-ai/cordis/lib/index.js`);
    const { HostConnectionService } = await import(`${sdkRoot}/@deepseek-ai/dsh-client-connection/lib/index.js`);
    const context = new Context();
    const connection = new HostConnectionService(context, [], { isAuthenticated: (r: any) => r.fixtureOwner === true, authenticateApi: () => undefined });
    host.apply({ effect(fn: () => unknown, label?: string) { if (['state', 'settings', 'connect', 'disconnect', 'owner game summary'].includes(label ?? '')) fn(); }, provide() {}, connection });
    const shared = connection.createSharedFetchHandler('/api');
    const owner = connection.admit({ headers: { host: '127.0.0.1:49123' }, fixtureOwner: true }).peer;
    const guest = connection.createPeer({ principal: { kind: 'guest' } });
    const request = (path: string, body: unknown) => new Request(`http://127.0.0.1:49123/api/dsh-livestream/${path}`, { method: 'POST', body: JSON.stringify(body) });
    const connect = vi.spyOn(runtime.show.hub, 'connect');
    try {
      expect((await shared.fetch(new Request('http://127.0.0.1:49123/api/dsh-livestream/state'), guest)).status).toBe(403);
      expect((await shared.fetch(request('settings', { sourceIntent: 'douyin', douyinRoomId: '123' }), guest)).status).toBe(403);
      expect((await shared.fetch(request('connect', { action: 'connect', source: { platform: 'douyin', roomId: '123' }, controlRevision: 'fake' }), guest)).status).toBe(403);
      expect((await shared.fetch(request('disconnect', {}), guest)).status).toBe(403);
      expect(runtime.settings.douyinRoomId).toBe('');
      expect(connect).not.toHaveBeenCalled();
      const current = await shared.fetch(new Request('http://127.0.0.1:49123/api/dsh-livestream/state'), owner);
      const revision = (await current.json()).roomControl.controlRevision;
      expect((await shared.fetch(new Request('http://127.0.0.1:49123/api/dsh-livestream/state'), owner)).status).toBe(200);
      expect(runtime.show.isOnAir).toBe(false);
      expect(connect).not.toHaveBeenCalled();
      expect((await shared.fetch(request('settings', { sourceIntent: 'douyin', douyinRoomId: '123', controlRevision: revision }), owner)).status).toBe(200);
      expect(runtime.settings.douyinRoomId).toBe('123');
      expect(connect).not.toHaveBeenCalled();
      runtime.show.goLive('host');
      const identity = runtime.show.status();
      const summary = { sessionId: 'host', generation: identity.shareGeneration, title: 'Game', status: 'running', owner: 'secret', note: 'secret' };
      const say = vi.spyOn(runtime.show, 'ownerSay');
      expect((await shared.fetch(request('owner/game-summary', summary), guest)).status).toBe(403);
      expect((await shared.fetch(request('owner/game-summary', { ...summary, generation: 'stale' }), owner)).status).toBe(409);
      expect((await shared.fetch(request('owner/game-summary', { ...summary, status: 'none' }), owner)).status).toBe(400);
      expect(say).not.toHaveBeenCalled();
      expect((await shared.fetch(request('owner/game-summary', summary), owner)).status).toBe(200);
      expect(say).toHaveBeenCalledOnce();
      expect(say.mock.calls[0][0]).toContain('Game');
      expect(say.mock.calls[0][0]).not.toContain('secret');
      runtime.show.goLive('next-host');
      expect((await shared.fetch(request('owner/game-summary', summary), owner)).status).toBe(409);
      expect(say).toHaveBeenCalledOnce();
      say.mockRestore();
    } finally {
      connect.mockRestore();
      runtime.show.dispose();
    }
  });
});
