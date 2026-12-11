import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { join } from 'node:path';
import { taskBrowser } from './e2e-session-context.config';

/**
 * REQ-023 / FEAT-020 舞台设计浏览器旅程（复用工作台隔离启动器与测试 locator）：
 * 候选包装进任务独占 Harness（DSH_WORKBENCH_PACKAGE/HARNESS），同一 start.mjs 隔离启动器，
 * 浏览器为任务自有 headless Chrome（DSH_TEST_HEADLESS wrapper），网络由 loopback guard 约束。
 * 桌面 1440×900 与窄屏 375×844 两个目标跑同一份 stage-design.e2e.ts。
 * 设备启停检查走 test/e2e-workbench/stage-design-media-check.mjs（真实 Chrome 合成设备，单独进程）。
 */

const root = process.env.DSH_LIVESTREAM_E2E_ROOT;
const executable = process.env.DSH_TEST_HEADLESS;
const guard = process.env.DSH_TEST_GUARD;
const packageRoot = process.env.DSH_WORKBENCH_PACKAGE;
const harness = process.env.DSH_WORKBENCH_HARNESS;
if (!root || !executable || !guard || !packageRoot || !harness) throw new Error('task-owned root, browser, guard and installed Harness required');
const output = join(process.cwd(), 'test/e2e-workbench/.e2e/stage-design');
const app = {
  url: 'http://127.0.0.1:0',
  command: {
    executable: 'node', args: ['test/e2e-workbench/supervise.mjs', '{port}'],
    env: { DSH_LIVESTREAM_E2E_ROOT: root, DSH_WORKBENCH_PACKAGE: packageRoot, DSH_WORKBENCH_HARNESS: harness, TMPDIR: join(root, 'tmp'), NODE_OPTIONS: `--require=${guard}` },
    shutdownTimeout: 60000,
    log: join(output, 'fixture.log'),
  },
};
export default {
  tests: 'test/e2e-workbench/stage-design.e2e.ts',
  targets: [
    { name: 'desktop', engine: web({ browser: taskBrowser(root, executable), viewport: { width: 1440, height: 900 } }), app },
    { name: 'narrow', engine: web({ browser: taskBrowser(root, executable), viewport: { width: 390, height: 844 } }), app },
  ],
  cache: { mode: 'read-only', strict: true, dir: join(root, 'cache') },
  timeout: 120000, actionTimeout: 5000, assertionTimeout: 5000,
  workers: 1, retries: 0, output, trace: 'on',
} satisfies E2EConfig;
