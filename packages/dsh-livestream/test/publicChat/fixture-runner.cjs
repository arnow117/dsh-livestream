'use strict';

// Run only inside an externally enforced task-write / loopback-only sandbox.
// The candidate is unpacked and rebuilt before this entry is called.
const { existsSync, mkdirSync, readFileSync } = require('node:fs');
const { isAbsolute, join, resolve } = require('node:path');
const { spawnSync } = require('node:child_process');

const [candidateArg, mode, browser] = process.argv.slice(2);
if (!candidateArg || !isAbsolute(candidateArg) || resolve(candidateArg) !== candidateArg || /\s/.test(candidateArg) ||
    !['vitest', 'e2e'].includes(mode)) {
  throw new Error('usage: fixture-runner.cjs /absolute/unpacked-candidate vitest|e2e [/absolute/headless-shell]');
}
const root = candidateArg;
const pkg = join(root, 'source/packages/dsh-livestream');
const rebuilt = join(root, 'rebuilt');
const guard = join(pkg, 'test/publicChat/node-loopback-guard.cjs');
const work = join(rebuilt, 'fixture-check');
for (const part of ['tmp', 'home', 'vite']) mkdirSync(join(work, part), { recursive: true, mode: 0o700 });
const common = {
  PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',
  TMPDIR: join(work, 'tmp'), DSH_HOME: join(work, 'home'),
  NODE_OPTIONS: `--require=${guard}`,
  DSH_PUBLIC_CHAT_VITEST_CACHE: join(work, 'vite'),
  DSH_SESSION_FIXTURE_BINARY: join(rebuilt, 'session-fixture.test'),
  DSH_QR_FIXTURE: join(root, 'test-prerequisites/synthetic-qr.png'),
  DSH_SENDER_FIXTURE_BUNDLE: join(rebuilt, 'sender/sender.mjs'),
  DSH_SENDER_FIXTURE_MANIFEST: join(rebuilt, 'sender/manifest.json'),
  DSH_RAW_FIXTURE: join(root, 'fixed-raw'),
  DSH_HELPER_SOURCE_FIXTURE: join(pkg, 'src/publicChat/httpHelper'),
  DSH_SDK_FIXTURE_ROOT: join(rebuilt, 'sdk/node_modules'),
  DSH_LIVESTREAM_BUILD_OUT: join(rebuilt, 'plugin'),
};
for (const key of ['DSH_SESSION_FIXTURE_BINARY', 'DSH_QR_FIXTURE', 'DSH_SENDER_FIXTURE_BUNDLE',
  'DSH_SENDER_FIXTURE_MANIFEST', 'DSH_RAW_FIXTURE', 'DSH_HELPER_SOURCE_FIXTURE', 'DSH_SDK_FIXTURE_ROOT',
  'DSH_LIVESTREAM_BUILD_OUT']) {
  if (!existsSync(common[key])) throw new Error(`required fixture unavailable: ${key}`);
}
function run(args, env) {
  const result = spawnSync('/opt/homebrew/bin/node', args, { cwd: pkg, env, stdio: 'inherit' });
  if (result.error || result.status !== 0) process.exit(result.status ?? 1);
}
if (mode === 'vitest') {
  const names = ['httpSessionAuthChangeBuilt', 'httpSessionComposition', 'httpSessionRealLoader',
    'httpSessionHistoryUnavailable', 'httpSessionSwitchControls', 'httpSessionHistory', 'httpSessionOwnerSdk',
    'frozenJournal', 'controllerSend', 'frozenControl', 'schema4Composition', 'frozenRecovery', 'historyHost',
    'ownerActions', 'httpSessionHelper', 'roomBinding', 'inputBinding', 'frozenGrant', 'settingsSuspension',
    'helperProtocol', 'settingsPanel'];
  run(['node_modules/vitest/vitest.mjs', 'run', '--config', 'test/publicChat/vitest.public-chat.config.ts',
    '--maxWorkers=1', '--minWorkers=1', ...names.map((name) => `test/publicChat/${name}.case.ts`)], common);
} else {
  if (!browser || !isAbsolute(browser) || !existsSync(browser)) throw new Error('fixed headless-shell path required');
  const index = readFileSync(join(rebuilt, 'plugin/index.js'), 'utf8');
  const runtimeImport = /import\s*\{([^}]+)\}\s*from\s*["'](\.\/chunks\/chunk-[^"']+)["']/g;
  const matches = [...index.matchAll(runtimeImport)].filter((match) => /\bshow\b/.test(match[1]));
  if (matches.length !== 1) throw new Error('built runtime unavailable');
  const e2e = join(pkg, 'node_modules/e2e/dist/cli/bin.js');
  for (const kind of ['source', 'built']) {
    for (const target of ['desktop', 'narrow']) {
      const id = `${kind}-${target}`;
      const runRoot = join(work, `e2e-${id}`);
      for (const part of ['tmp', 'home', 'output', 'cache']) mkdirSync(join(runRoot, part), { recursive: true, mode: 0o700 });
      const env = { ...common, TMPDIR: join(runRoot, 'tmp'), DSH_HOME: join(runRoot, 'home'),
        DSH_PUBLIC_CHAT_E2E_ROOT: runRoot, DSH_PUBLIC_CHAT_PACKAGE_DIR: pkg,
        DSH_SESSION_E2E_KIND: kind, DSH_SESSION_E2E_RUN_ID: id, DSH_TEST_HEADLESS: browser,
        DSH_PUBLIC_CHAT_BUILT_ROOT: join(rebuilt, 'plugin'),
        DSH_PUBLIC_CHAT_BUILT_RUNTIME: join(rebuilt, 'plugin', matches[0][2]),
        DSH_PUBLIC_CHAT_E2E_SDK_ROOT: common.DSH_SDK_FIXTURE_ROOT,
        DSH_PUBLIC_CHAT_PROCESS_LOG: join(runRoot, 'output/processes.log') };
      run([e2e, 'run', '--config', 'test/publicChat/e2e/http-session.config.ts', '--target', target,
        '--workers', '1', '--retries', '0'], env);
    }
  }
}
