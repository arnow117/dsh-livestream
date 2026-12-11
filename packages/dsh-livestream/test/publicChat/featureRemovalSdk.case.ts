import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';

it('removes extension routes while retaining owner routes and redacting old settings', async () => {
  const sdkRoot = process.env.DSH_SDK_FIXTURE_ROOT;
  if (!sdkRoot) throw new Error('isolated SDK fixture path required');
  const originalHome = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'feature-removal-sdk-'));
  process.env.DSH_HOME = home;
  vi.resetModules();
  try {
    const dataDir = join(home, 'dsh-livestream');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
      stagePort: 0,
      stageToken: 'fixture-stage-token',
      registrationRead: { artifact: 'private-old-reference' },
    }));
    const { Context } = await import(/* @vite-ignore */ pathToFileURL(join(sdkRoot, '@deepseek-ai/cordis/lib/index.js')).href);
    const { HostConnectionService } = await import(/* @vite-ignore */ pathToFileURL(join(sdkRoot, '@deepseek-ai/dsh-client-connection/lib/index.js')).href);
    const context = new Context();
    const disposers: Array<() => unknown> = [];
    let runtime: typeof import('../../src/dsh/runtime') | undefined;
    try {
      const connection = new HostConnectionService(context, [], {
        isAuthenticated: (request: { fixtureOwner?: boolean }) => request.fixtureOwner === true,
        authenticateApi: () => undefined,
      });
      const paths: string[] = [];
      const hostContext = {
        effect(effect: () => unknown, label?: string) {
          if (label?.startsWith('dsh-livestream ')) return;
          const dispose = effect();
          if (typeof dispose === 'function') disposers.push(dispose as () => unknown);
        },
        get() { return undefined; },
        provide() {},
        connection: { fetch: { register(route: { path: string }) {
          paths.push(route.path);
          return connection.fetch.register(route);
        } } },
      };
      runtime = await import('../../src/dsh/runtime');
      const host = await import('../../src/dsh/index');
      host.apply(hostContext as any);
      expect(paths).toEqual(expect.arrayContaining([
        '/api/dsh-livestream/state', '/api/dsh-livestream/settings',
        '/api/dsh-livestream/sessions', '/api/dsh-livestream/public-chat',
        '/api/dsh-livestream/query/cancel',
      ]));
      expect(paths.filter(path => path === '/api/dsh-livestream/course' || path.startsWith('/api/dsh-livestream/registration/'))).toEqual([]);
      const owner = connection.admit({ fixtureOwner: true, headers: { host: '127.0.0.1:49123' } }).peer;
      const handler = connection.createSharedFetchHandler('/api');
      const state = await handler.fetch(new Request('http://127.0.0.1:49123/api/dsh-livestream/state'), owner);
      expect(state.status).toBe(200);
      expect(JSON.stringify(await state.json())).not.toContain('private-old-reference');
      for (const path of ['/api/dsh-livestream/course', '/api/dsh-livestream/registration/settings']) {
        const response = await handler.fetch(new Request(`http://127.0.0.1:49123${path}`, { method: 'POST' }), owner);
        expect(response.status).toBe(404);
      }
    } finally {
      try {
        for (const dispose of disposers.reverse()) await dispose();
      } finally {
        try {
          runtime?.show.dispose();
        } finally {
          await context.fiber.dispose();
        }
      }
    }
  } finally {
    if (originalHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = originalHome;
    vi.resetModules();
    rmSync(home, { recursive: true, force: true });
  }
  expect(process.env.DSH_HOME).toBe(originalHome);
});
