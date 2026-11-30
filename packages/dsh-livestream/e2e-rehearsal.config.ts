import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';

const app = {
  url: 'http://127.0.0.1:0',
  command: {
    executable: 'node',
    args: ['test/e2e-rehearsal-video/start.mjs', '{port}'],
    // 旅程分支经环境变量选择；macOS 需要物理 TMPDIR（realpath 守卫）
    inheritEnv: ['CASE_PLATFORM', 'CASE_MODE', 'TMPDIR', 'DSH_LIVESTREAM_BUILD_OUT'],
    log: '.e2e/rehearsal-video/fixture.log',
  },
};
export default {
  tests: 'test/e2e-rehearsal-video/*.e2e.ts',
  targets: [
    { name: 'desktop', engine: web({ browser: 'chromium', viewport: { width: 1440, height: 900 } }), app },
  ],
  cache: { mode: 'read-only', strict: true },
  timeout: 180000,
  actionTimeout: 10000,
  assertionTimeout: 15000,
  workers: 1,
  retries: 0,
  output: '.e2e/rehearsal-video',
  trace: 'on',
} satisfies E2EConfig;
