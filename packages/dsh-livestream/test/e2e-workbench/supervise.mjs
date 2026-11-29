import { spawn } from 'node:child_process';

// The runner signals its command's process group. Keep the fixture in its own
// group so its launchers can finish their original operations before exit.
// DSH_E2E_PORT lets the loopback guard allow exactly this run's listener
// （与 test/e2e-query/start.mjs 的做法一致）。
const child = spawn(process.execPath, ['test/e2e-workbench/start.mjs', process.argv[2]], {
  detached: true, stdio: 'inherit', env: { ...process.env, DSH_E2E_PORT: process.argv[2] },
});
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
});
child.once('error', () => { process.exitCode = 1; });
child.once('close', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
