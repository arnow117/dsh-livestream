import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const run = promisify(execFile);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

it('rejects a changed installation member before touching its destination', async () => {
  const root = mkdtempSync(join(tmpdir(), 'workbench-package-'));
  try {
    const candidate = join(root, 'candidate');
    const target = join(root, 'target');
    mkdirSync(candidate); mkdirSync(target);
    copyFileSync(resolve('release/workbench/install.mjs'), join(candidate, 'install.mjs'));
    writeFileSync(join(candidate, 'assets.json'), '{}');
    const files = Object.fromEntries(['assets.json', 'install.mjs'].map((file) => [file, digest(readFileSync(join(candidate, file)))]));
    writeFileSync(join(candidate, 'contents-manifest.json'), JSON.stringify({ schemaVersion: 1, files }));
    writeFileSync(join(candidate, 'assets.json'), '{"changed":true}');
    await expect(run(process.execPath, [join(candidate, 'install.mjs'), '--harness-root', target, '--cache-dir', join(root, 'cache')])).rejects.toThrow();
    expect(existsSync(join(target, 'workbench'))).toBe(false);
    expect(existsSync(join(root, 'cache'))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('rejects an unverified fixed asset without replacing an existing candidate', async () => {
  const root = mkdtempSync(join(tmpdir(), 'workbench-package-'));
  try {
    const plugin = join(root, 'plugin');
    const assets = join(root, 'assets');
    mkdirSync(plugin); mkdirSync(join(assets, 'collector'), { recursive: true });
    mkdirSync(join(assets, 'yovoice')); mkdirSync(join(assets, 'engine'));
    writeFileSync(join(plugin, 'package.json'), JSON.stringify({ name: 'dsh-livestream' }));
    writeFileSync(join(assets, 'engine', 'audio-v0.9.1-bin-macos-arm64-metal.tar.gz'), 'bad');
    const previous = join(root, 'candidate.tar.gz');
    writeFileSync(previous, 'existing candidate');
    await expect(run(process.execPath, [resolve('release/workbench/package.mjs'), '--root', plugin, '--assets', assets, '--output', previous])).rejects.toThrow();
    expect(readFileSync(previous, 'utf8')).toBe('existing candidate');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('preserves an unowned existing installation before preparing resources', async () => {
  const root = mkdtempSync(join(tmpdir(), 'workbench-package-'));
  try {
    const candidate = join(root, 'candidate');
    const target = join(root, 'target');
    const active = join(target, 'workbench');
    mkdirSync(join(candidate, 'plugin'), { recursive: true });
    mkdirSync(join(candidate, 'vendor', 'collector'), { recursive: true });
    mkdirSync(join(active, 'plugin'), { recursive: true });
    mkdirSync(join(active, 'vendor', 'collector'), { recursive: true });
    copyFileSync(resolve('release/workbench/install.mjs'), join(candidate, 'install.mjs'));
    writeFileSync(join(candidate, 'plugin', 'package.json'), '{"name":"new"}');
    writeFileSync(join(candidate, 'vendor', 'collector', 'entry'), 'new collector');
    writeFileSync(join(candidate, 'assets.json'), JSON.stringify({ components: [{ id: 'browser', version: 'test', sha256: '0'.repeat(64), size: 1, url: 'http://127.0.0.1:1/missing' }] }));
    const names = ['install.mjs', 'assets.json', 'plugin/package.json', 'vendor/collector/entry'];
    const files = Object.fromEntries(names.map((name) => [name, digest(readFileSync(join(candidate, name)))]));
    writeFileSync(join(candidate, 'contents-manifest.json'), JSON.stringify({ schemaVersion: 1, files }));
    writeFileSync(join(active, 'plugin', 'package.json'), 'old plugin');
    writeFileSync(join(active, 'vendor', 'collector', 'entry'), 'old collector');
    writeFileSync(join(active, 'workbench.json'), 'old manifest');
    await expect(run(process.execPath, [join(candidate, 'install.mjs'), '--harness-root', target, '--cache-dir', join(root, 'cache')])).rejects.toThrow('旧版 profile 归属不可验证');
    expect(readFileSync(join(active, 'plugin', 'package.json'), 'utf8')).toBe('old plugin');
    expect(readFileSync(join(active, 'vendor', 'collector', 'entry'), 'utf8')).toBe('old collector');
    expect(readFileSync(join(active, 'workbench.json'), 'utf8')).toBe('old manifest');
    expect(existsSync(join(root, 'cache'))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
