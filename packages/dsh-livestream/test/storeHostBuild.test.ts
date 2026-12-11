import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';

it('packages the fixed v2 host closure with a working relative validation worker', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'feat024-build-'));
  const out = join(root, 'lib');
  try {
    execFileSync(process.execPath, ['build.mjs'], {
      cwd: process.cwd(), env: { ...process.env, DSH_LIVESTREAM_BUILD_OUT: out },
      timeout: 120_000, stdio: 'pipe',
    });
    const names = ['instance-coordination.mjs', 'coordination-error.mjs', 'deployment-validation.mjs', 'deployment-validation-worker.mjs'];
    for (const name of names) {
      const source = await readFile(join('src/store-host', name));
      const built = await readFile(join(out, 'store-host', name));
      expect(createHash('sha256').update(built).digest('hex')).toBe(createHash('sha256').update(source).digest('hex'));
    }
    const moduleUrl = pathToFileURL(join(out, 'store-host/instance-coordination.mjs')).href;
    const host = await import(/* @vite-ignore */ moduleUrl);
    expect(typeof host.openHostCoordinator).toBe('function');
    expect(typeof host.consumeWithAuthorization).toBe('function');
    if (process.env.DSH_STORE_TEST_ROOT) {
      const fixtureUrl = pathToFileURL(join(process.env.DSH_STORE_TEST_ROOT, 'tests/fixtures/helpers.mjs')).href;
      const { createTempDb, createCoordination, startTestServer, loginAs, SYNTHETIC } = await import(/* @vite-ignore */ fixtureUrl);
      const temp = createTempDb('feat024-host-build');
      const locks = createCoordination(temp.dbPath);
      const instance = await startTestServer({ dbPath: temp.dbPath, coordination: locks });
      let coordinator: any;
      try {
        const owner = await loginAs(instance.url, SYNTHETIC.owners.a);
        const bound = await fetch(`${instance.url}/v1/admin/stores/store-a/bindings/live-a`, {
          method: 'PUT', headers: { 'content-type': 'application/json', cookie: owner.cookie, 'x-csrf-token': owner.csrfToken },
          body: JSON.stringify({ expectedRevision: 0, enabled: true, skillBundleVersion: '1.0.0' }),
        });
        expect(bound.status).toBe(200);
        const binding = await bound.json() as { bindingId: string; bindingRevision: number };
        const token = SYNTHETIC.tokens.liveA;
        const request = (path: string, method: string, body: unknown) => fetch(`${instance.url}${path}`, {
          method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        // Synthetic Darwin-only bypass is explicit and lives solely in this test.
        ({ coordinator } = await host.openHostCoordinator({ locks: locks['live-a'], url: instance.url, token, testOnlyAllowUnverified: true }));
        const hostRunId = 'synthetic-host-run';
        const control = await request('/v1/channel/session-control', 'PUT', { protocolVersion: 2, hostRunId, expectedHostRunId: null, sessionKeys: [], recoveryConfirmed: true });
        expect((await control.json()).synchronized).toBe(true);
        const identity = { hostRunId, sessionKey: 'synthetic-session', bindingId: binding.bindingId, bindingRevision: binding.bindingRevision };
        expect((await request('/v1/channel/sessions', 'POST', { protocolVersion: 2, ...identity })).status).toBe(200);
        expect((await request('/v1/channel/sessions/synthetic-session/status', 'PUT', { protocolVersion: 2, hostRunId, status: 'active' })).status).toBe(200);
        const committed: string[] = [];
        const result = await host.consumeWithAuthorization({ coordinator, url: instance.url, token,
          identity: { ...identity, operationId: 'synthetic-op', phase: 'tool_result' },
          prepare: async () => {}, checkLocal: () => true, commit: () => { committed.push('accepted'); return 'accepted'; },
        });
        expect(result).toBe('accepted');
        expect(committed).toEqual(['accepted']);
      } finally {
        coordinator?.close();
        await instance.close();
        temp.cleanup();
      }
    }
    // Explicitly launch the packaged worker with its real relative imports. Invalid
    // identities must reach the production validator, not fail module resolution.
    const worker = new Worker(new URL('./deployment-validation-worker.mjs', moduleUrl), {
      workerData: { settings: {}, role: 'host' },
    });
    try {
      const reply = await new Promise<unknown>((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
      });
      expect(reply).toEqual({ ok: false, message: process.platform === 'linux'
        ? 'distinct non-root deployment identities are required'
        : `production coordination is not verified on ${process.platform}; Linux POSIX profile required` });
    } finally { await worker.terminate(); }
  } finally { await rm(root, { recursive: true, force: true }); }
}, 120_000);
