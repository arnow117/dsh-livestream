#!/usr/bin/env node
// Run only as the release identity against directories controlled by that identity.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const [source, target, pinDir] = process.argv.slice(2);
if (process.argv.length !== 5 || ![source, target, pinDir].every((path) => path && isAbsolute(path))) {
  console.error('usage: node tools/store-publication/publish.mjs <extracted package/skills> <stable skills directory> <private pin directory>');
  process.exit(2);
}
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const expected = [['store-greeting', 'greeting/SKILL.md'], ['store-sales-guide', 'sales-guide/SKILL.md']];
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const decoder = new TextDecoder('utf-8', { fatal: true });
const syncDir = (path) => { const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } };
function atomicWrite(path, bytes, mode = 0o644) {
  const temp = `${path}.${randomUUID()}.next`;
  try {
    const fd = openSync(temp, 'wx', mode);
    try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, path);
    syncDir(path.slice(0, path.lastIndexOf('/')) || '/');
  } finally { rmSync(temp, { force: true }); }
}
let locked = false;
const lock = join(pinDir, '.publish-lock');
try {
  const manifestBytes = readFileSync(join(source, 'manifest.json'));
  if (manifestBytes.length > 16384) throw new Error('manifest too large');
  const manifest = JSON.parse(decoder.decode(manifestBytes));
  if (!manifest || Object.keys(manifest).sort().join(',') !== 'bundleVersion,skills' || typeof manifest.bundleVersion !== 'string' || manifest.bundleVersion.length > 32 || !versionPattern.test(manifest.bundleVersion) || !Array.isArray(manifest.skills) || manifest.skills.length !== 2) throw new Error('invalid manifest');
  const files = expected.map(([id, path]) => {
    const matches = manifest.skills.filter((item) => item && item.id === id);
    const item = matches[0];
    if (matches.length !== 1 || Object.keys(item).sort().join(',') !== 'id,name,path,sha256,version' || item.name !== id || item.path !== path || typeof item.version !== 'string' || item.version.length > 32 || !versionPattern.test(item.version) || !/^[0-9a-f]{64}$/.test(item.sha256)) throw new Error(`invalid declaration: ${id}`);
    const bytes = readFileSync(join(source, path));
    if (!bytes.length || bytes.length > 65536 || sha(bytes) !== item.sha256 || !decoder.decode(bytes).startsWith('---')) throw new Error(`invalid body: ${id}`);
    return [path, bytes];
  });
  const digest = sha(manifestBytes);
  mkdirSync(pinDir, { recursive: true, mode: 0o700 });
  mkdirSync(lock); locked = true;
  const history = join(pinDir, 'versions');
  mkdirSync(history, { recursive: true, mode: 0o700 });
  syncDir(pinDir);
  const record = join(history, manifest.bundleVersion);
  let prior;
  try { prior = readFileSync(record, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (prior === undefined) atomicWrite(record, `${digest}\n`, 0o600);
  else if (prior !== `${digest}\n`) throw new Error(`version ${manifest.bundleVersion} already has a different or invalid digest`);
  for (const [path, bytes] of files) {
    const directory = join(target, path.slice(0, path.lastIndexOf('/')));
    mkdirSync(directory, { recursive: true });
    atomicWrite(join(target, path), bytes);
  }
  atomicWrite(join(target, 'manifest.json'), manifestBytes);
  atomicWrite(join(pinDir, 'manifest.sha256'), `${digest}\n`);
  console.log(`published ${manifest.bundleVersion} ${digest}`);
} catch (error) {
  console.error(`store publication failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (locked) rmSync(lock, { recursive: true });
}
