import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { join } from 'node:path';
import { taskBrowser } from './e2e-session-context.config';

const root = process.env.DSH_LIVESTREAM_E2E_ROOT;
const executable = process.env.DSH_TEST_HEADLESS;
if (root && (!executable || !process.env.DSH_TEST_GUARD)) throw new Error('task-owned browser and network guard required');
const browser = root && executable ? taskBrowser(root, executable) : 'chromium';
const output = root ? join(root, 'report') : '.e2e/feat-004-build';

const app = {
  url: 'http://127.0.0.1:0',
  command: { executable: 'node', args: ['test/e2e-query/start.mjs', '{port}'],
    ...(root ? { env: { DSH_LIVESTREAM_E2E_ROOT: root, DSH_LIVESTREAM_BUILT_ROOT: process.env.DSH_LIVESTREAM_BUILT_ROOT ?? '', DSH_E2E_PORT: '{port}', TMPDIR: join(root, 'tmp'), DSH_TEST_GUARD_LOG: join(root, 'guard-positive.jsonl'), NODE_OPTIONS: `--require=${process.env.DSH_TEST_GUARD}` } } : {}),
    log: join(output, 'fixture.log') },
};
export default {
  tests: 'test/e2e-query/*.e2e.ts',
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
