import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const op = 'a'.repeat(24); const instance = 'b'.repeat(24);
let temp: string; let cli: string;
const run = (root: string) => spawnSync(process.execPath, [cli, 'check', '--harness-root', root, '--op-id', op], { encoding: 'utf8' });
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    out[e.name] = e.isDirectory() ? JSON.stringify(tree(p)) : e.isSymbolicLink() ? 'symlink' : hash(readFileSync(p));
  }
  return out;
}
function fixture() {
  const root = mkdtempSync(join(temp, 'fixture-')); const base = join(root, 'workbench');
  const data = join(base, 'runtime', 'voice'); const home = join(root, '.dsh');
  mkdirSync(data, { recursive: true }); mkdirSync(join(home, 'workbench-locks'), { recursive: true });
  mkdirSync(join(home, 'workbench-receipts')); mkdirSync(join(home, 'dsh-livestream'));
  const pkg = JSON.stringify({ name: 'dsh-livestream', version: '1' }); const index = 'fixture';
  const content = JSON.stringify({ schemaVersion: 1, files: { 'plugin/package.json': hash(pkg), 'plugin/lib/index.js': hash(index) } });
  const id = hash(content); const install = join(base, 'versions', id);
  mkdirSync(join(install, 'plugin', 'lib'), { recursive: true });
  const mf = JSON.stringify({ schemaVersion: 1, root: install, candidateVersion: '1', voice: { cli: 'vendor/yovoice', dataDir: data } });
  writeFileSync(join(install, 'plugin', 'package.json'), pkg); writeFileSync(join(install, 'plugin', 'lib', 'index.js'), index);
  writeFileSync(join(install, 'workbench.json'), mf); writeFileSync(join(install, '.contents-manifest.json'), content);
  writeFileSync(join(install, '.publication-ready.json'), JSON.stringify({ identity: id, runtimeSha256: hash(mf) }));
  symlinkSync(`versions/${id}`, join(base, 'current'));
  const lock = join(home, 'workbench-locks', 'installation.lock'); writeFileSync(lock, '', { mode: 0o600 });
  const start = { schemaVersion: 1, opId: op, kind: 'service-start', instanceId: instance, resourceId: 'http://127.0.0.1:12345', state: 'running', startedAt: 1700000000000, settledAt: null, detail: null, serviceId: 'voice', installationId: id };
  const journal = join(home, 'dsh-livestream', 'workbench-journal.json');
  writeFileSync(journal, JSON.stringify({ schemaVersion: 1, records: [start] }), { mode: 0o600 });
  return { root, home, id, start, journal, lock };
}
beforeAll(() => {
  temp = mkdtempSync('/private/tmp/reconcile-test-'); cli = join(temp, 'check.mjs');
  const build = spawnSync('node_modules/.bin/esbuild', ['src/dsh/workbenchReconcileCli.ts', '--bundle', '--platform=node', '--format=esm', '--target=node20', '--banner:js=import { createRequire } from "node:module"; const require = createRequire(import.meta.url);', `--outfile=${cli}`], { encoding: 'utf8' });
  expect(build.status, build.stderr).toBe(0);
});
afterAll(() => rmSync(temp, { recursive: true, force: true }));
describe.skipIf(process.platform !== 'darwin')('independent read-only reconciliation check', () => {
  it('keeps matching v1 receipt and input bytes while reporting unresolved', () => {
    const f = fixture(); const lock = statSync(f.lock, { bigint: true });
    const path = join(f.home, 'workbench-receipts', `${op}.json`);
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, directory: join(f.home, 'workbench-receipts'), lockPath: f.lock, installationId: f.id, serviceId: 'voice', startOpId: op, instanceId: instance, lockDev: lock.dev.toString(), lockIno: lock.ino.toString() }), { mode: 0o600 });
    const before = tree(f.root); const result = run(f.root); const output = JSON.parse(result.stdout);
    expect(result.status, result.stdout + result.stderr).toBe(0); expect(output.receipt).toBe('matched');
    expect(output.operation.diskState).toBe('running'); expect(output.refusalReasons.length).toBeGreaterThan(0); expect(tree(f.root)).toEqual(before);
  });
  it('rejects missing lock, duplicate operation IDs and mismatched stops', () => {
    const f = fixture(); rmSync(f.lock); let before = tree(f.root); expect(run(f.root).status).not.toBe(0); expect(tree(f.root)).toEqual(before);
    writeFileSync(f.lock, '', { mode: 0o600 });
    writeFileSync(f.journal, JSON.stringify({ schemaVersion: 1, records: [f.start, f.start] }));
    before = tree(f.root); expect(run(f.root).status).not.toBe(0); expect(tree(f.root)).toEqual(before);
    const stop = { ...f.start, opId: 'c'.repeat(24), kind: 'service-stop', startOpId: op, instanceId: 'd'.repeat(24) };
    writeFileSync(f.journal, JSON.stringify({ schemaVersion: 1, records: [f.start, stop] }));
    before = tree(f.root); expect(run(f.root).status).not.toBe(0); expect(tree(f.root)).toEqual(before);
  });
  it('refuses apply without an authenticated maintenance adapter and leaves all files unchanged', () => {
    const f = fixture(); const before = tree(f.root);
    const result = spawnSync(process.execPath, [cli, 'apply', '--harness-root', f.root, '--op-id', op], { encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(JSON.parse(result.stdout).reason).toContain('no authenticated maintenance record');
    expect(tree(f.root)).toEqual(before);
  });
  it('rejects duplicate JSON keys', () => {
    const f = fixture(); const original = readFileSync(f.journal, 'utf8');
    writeFileSync(f.journal, original.replace('"state":"running"', '"state":"unknown","state":"running"'));
    const before = tree(f.root); expect(run(f.root).status).not.toBe(0); expect(tree(f.root)).toEqual(before);
  });
});
