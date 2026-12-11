import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdtempSync } from 'node:fs';

export function taskBrowser(root: string, executable: string) {
  const processes = new Map<string, ChildProcess>();
  return {
    name: 'task-owned-headless',
    scope: 'worker' as const,
    async acquire() {
      const profile = mkdtempSync(join(root, 'browser-profile-'));
      const child = spawn(executable, [
        '--headless=new',
        '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
        `--user-data-dir=${profile}`, '--no-sandbox', '--disable-gpu',
        '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
        '--disable-component-update', '--disable-sync', '--disable-features=MediaRouter,OptimizationHints',
        ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank',
      ], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TMPDIR: join(root, 'tmp') } });
      if (!child.pid || !child.stderr) throw new Error('task browser unavailable');
      const id = String(child.pid);
      processes.set(id, child);
      appendFileSync(join(root, 'browser-processes.log'), `start ${id}\n`);
      try {
        const cdpEndpoint = await new Promise<string>((resolve, reject) => {
          let output = '';
          const timer = setTimeout(() => reject(new Error('browser startup timeout')), 15000);
          child.once('exit', () => { clearTimeout(timer); reject(new Error('browser exited before ready')); });
          child.stderr!.on('data', (chunk: Buffer) => {
            output = (output + chunk.toString()).slice(-4096);
            const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-z0-9-]+)/i.exec(output);
            if (match) { clearTimeout(timer); resolve(match[1]); }
          });
        });
        return { id, cdpEndpoint };
      } catch (error) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        await new Promise<void>(resolve => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
          child.once('close', () => { clearTimeout(timer); resolve(); });
        });
        processes.delete(id);
        appendFileSync(join(root, 'browser-processes.log'), `closed ${id}\n`);
        throw error;
      }
    },
    async release(lease: { id: string }) {
      const child = processes.get(lease.id);
      if (!child) throw new Error('browser ownership unavailable');
      processes.delete(lease.id);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await new Promise<void>(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
        child.once('close', () => { clearTimeout(timer); resolve(); });
      });
      appendFileSync(join(root, 'browser-processes.log'), `closed ${lease.id}\n`);
    },
  };
}

const root = process.env.DSH_LIVESTREAM_E2E_ROOT;
const executable = process.env.DSH_TEST_HEADLESS;
if (root && (!executable || !process.env.DSH_TEST_GUARD)) throw new Error('task-owned browser and network guard required');
const browser = root && executable ? taskBrowser(root, executable) : 'chromium';
const output = root ? join(root, 'report') : '.e2e/feat-006-build';

const app = {
  url: 'http://127.0.0.1:0',
  command: { executable: 'node', args: ['test/e2e-session-context/start.mjs', '{port}'],
    ...(root ? { env: { DSH_LIVESTREAM_E2E_ROOT: root, DSH_LIVESTREAM_BUILT_ROOT: process.env.DSH_LIVESTREAM_BUILT_ROOT ?? '', DSH_E2E_PORT: '{port}', TMPDIR: join(root, 'tmp'), DSH_TEST_GUARD_LOG: join(root, 'guard-positive.jsonl'), NODE_OPTIONS: `--require=${process.env.DSH_TEST_GUARD}` } } : {}),
    log: join(output, 'fixture.log') },
};
export default {
  tests: 'test/e2e-session-context/*.e2e.ts',
  targets: [
    { name: 'desktop', engine: web({ browser, viewport: { width: 1440, height: 900 } }), app },
    { name: 'narrow', engine: web({ browser, viewport: { width: 375, height: 812 } }), app },
  ],
  cache: { mode: 'read-only', strict: true, ...(root ? { dir: join(root, 'cache') } : {}) },
  timeout: 120000,
  actionTimeout: 5000,
  assertionTimeout: 5000,
  workers: 1,
  retries: 0,
  output,
  trace: 'on',
} satisfies E2EConfig;
