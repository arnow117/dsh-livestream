import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { domainToASCII } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const POLICY_PATH = 'lib/chunks/httpHelper/registration_policy.json';
export const PRIVATE_PATH = 'lib/private-trial';
const template = Object.freeze({ version: 1, id: 'fixed-registration-link-v1', shareUrl: '', prefix: '报名/登记请自愿填写：', cooldownMs: 60000 });
const decoder = new TextDecoder('utf-8', { fatal: true });

function parseFlatPolicy(bytes) {
  const text = decoder.decode(bytes);
  let i = 0;
  const space = () => { while (/\s/u.test(text[i] ?? '') && i < text.length) i++; };
  const tokenString = () => {
    const start = i;
    if (text[i++] !== '"') throw new Error('invalid policy JSON');
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i++] === '"') return JSON.parse(text.slice(start, i));
    }
    throw new Error('invalid policy JSON');
  };
  const seen = new Set();
  space(); if (text[i++] !== '{') throw new Error('invalid policy JSON');
  space();
  while (text[i] !== '}') {
    const key = tokenString();
    if (seen.has(key)) throw new Error('duplicate policy field');
    seen.add(key); space(); if (text[i++] !== ':') throw new Error('invalid policy JSON');
    space();
    if (text[i] === '"') tokenString();
    else {
      const number = /^-?(?:0|[1-9]\d*)/.exec(text.slice(i));
      if (!number) throw new Error('invalid policy JSON');
      i += number[0].length;
    }
    space();
    if (text[i] === ',') { i++; space(); continue; }
    if (text[i] !== '}') throw new Error('invalid policy JSON');
  }
  i++; space(); if (i !== text.length) throw new Error('invalid policy JSON');
  return JSON.parse(text);
}

export function validatePolicy(bytes, privateTrial = false) {
  const policy = parseFlatPolicy(bytes);
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
      Object.keys(policy).sort().join('\0') !== Object.keys(template).sort().join('\0')) throw new Error('registration policy fields invalid');
  for (const key of ['version', 'id', 'prefix', 'cooldownMs']) {
    if (policy[key] !== template[key]) throw new Error('registration policy fixed field mismatch');
  }
  if (privateTrial) validateUrl(policy.shareUrl);
  else if (policy.shareUrl !== '') throw new Error('public registration policy must be empty');
  return policy;
}
export const validatePublicPolicy = (bytes) => validatePolicy(bytes, false);

export function validateUrl(value) {
  if (typeof value !== 'string' || value.length > 4096 || !value.isWellFormed() || /[\p{Cc}\p{Cf}\p{Z}]/u.test(value)) throw new Error('invalid registration URL');
  let url;
  try { url = new URL(value); } catch { throw new Error('invalid registration URL'); }
  const host = domainToASCII(url.hostname).replace(/\.$/, '');
  const labels = host.split('.');
  if (url.protocol !== 'https:' || url.username || url.password || host.length > 253 || labels.length < 2 ||
      labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) throw new Error('invalid registration URL');
  return value;
}

export async function readPrivateUrl(file) {
  if (!isAbsolute(file) || resolve(file) !== file || await realpath(file) !== file) throw new Error('invalid private URL file path');
  const original = await lstat(file);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.uid !== process.getuid() || before.nlink !== 1 || (before.mode & 0o777) !== 0o600 || before.size > 4097 || before.dev !== original.dev || before.ino !== original.ino) throw new Error('invalid private URL file');
    const bytes = await handle.readFile();
    const after = await handle.stat();
    const current = await lstat(file);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || current.dev !== before.dev || current.ino !== before.ino || bytes.length !== before.size) throw new Error('private URL file changed');
    const text = decoder.decode(bytes);
    const value = text.endsWith('\n') ? text.slice(0, -1) : text;
    return validateUrl(value);
  } finally { await handle.close(); }
}

async function assertRegularBelow(root, relative) {
  let current = root;
  for (const [index, part] of relative.split('/').entries()) {
    current = join(current, part);
    const info = await lstat(current);
    const final = index === relative.split('/').length - 1;
    if (info.isSymbolicLink() || (final ? !info.isFile() : !info.isDirectory())) throw new Error('invalid plugin member type');
  }
}

export async function assertPublicPluginRoot(root) {
  try { await lstat(join(root, PRIVATE_PATH)); throw new Error('private trial marker in public plugin'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const target = join(root, POLICY_PATH);
  await assertRegularBelow(root, POLICY_PATH);
  validatePublicPolicy(await (await import('node:fs/promises')).readFile(target));
}

export async function assertPublicArchive(archive) {
  const options = { maxBuffer: 64 * 1024 * 1024, timeout: 300000 };
  const [{ stdout: list }, { stdout: verbose }] = await Promise.all([
    run('/usr/bin/tar', ['-tzf', archive], options),
    run('/usr/bin/tar', ['-tvzf', archive], options),
  ]);
  const names = list.trimEnd().split('\n');
  const types = verbose.trimEnd().split('\n');
  if (names.length !== types.length) throw new Error('archive listing is ambiguous');
  const seen = new Set();
  let policyName;
  for (let i = 0; i < names.length; i++) {
    const name = names[i].replace(/^(?:\.\/)+/, '').replace(/\/$/, '');
    if (!name || name === '.') continue;
    if (name.startsWith('/') || name.split('/').some((part) => !part || part === '..' || part === '.')) throw new Error('invalid archive member');
    if (seen.has(name)) throw new Error('duplicate archive member');
    seen.add(name);
    if (name === `plugin/${PRIVATE_PATH}` || name.startsWith(`plugin/${PRIVATE_PATH}/`)) throw new Error('private trial marker in public archive');
    if (name === `plugin/${POLICY_PATH}`) {
      if (types[i][0] !== '-') throw new Error('archive policy is not a regular file');
      policyName = names[i];
    }
  }
  if (!policyName) throw new Error('archive policy missing');
  const { stdout } = await run('/usr/bin/tar', ['-xOzf', archive, policyName], { ...options, encoding: 'buffer' });
  validatePublicPolicy(stdout);
}

/** Validate the internal marker and its policy/helper inputs before packaging. */
export async function assertPrivatePluginRoot(root) {
  const { readFile, readdir } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const markerDir = join(root, PRIVATE_PATH);
  await assertRegularBelow(root, `${PRIVATE_PATH}/variant.json`);
  await assertRegularBelow(root, POLICY_PATH);
  await assertRegularBelow(root, `${PRIVATE_PATH}/http-helper/source/registration_policy.json`);
  await assertRegularBelow(root, `${PRIVATE_PATH}/http-helper/bin/public-chat-helper`);
  const marker = JSON.parse(await readFile(join(markerDir, 'variant.json'), 'utf8'));
  const keys = ['schemaVersion', 'variant', 'sourceCommit', 'requirements', 'policySha256', 'canonicalPolicyDigest'];
  if (!marker || Object.keys(marker).sort().join('\0') !== keys.sort().join('\0') || marker.schemaVersion !== 1 ||
      marker.variant !== 'private-trial' || !/^[0-9a-f]{40}$/.test(marker.sourceCommit) ||
      JSON.stringify(marker.requirements) !== JSON.stringify(['REQ-023', 'REQ-016', 'REQ-027', 'REQ-004']) ||
      !/^[0-9a-f]{64}$/.test(marker.canonicalPolicyDigest)) throw new Error('invalid private trial marker');
  const policyBytes = await readFile(join(root, POLICY_PATH));
  const policy = validatePolicy(policyBytes, true);
  const canonical = `{${Object.keys(policy).sort().map((key) => `${JSON.stringify(key)}:${JSON.stringify(policy[key])}`).join(',')}}`;
  if (hash(policyBytes) !== marker.policySha256 || hash(canonical) !== marker.canonicalPolicyDigest) throw new Error('private policy identity mismatch');
  const source = join(markerDir, 'http-helper/source');
  const binary = join(markerDir, 'http-helper/bin/public-chat-helper');
  if (!policyBytes.equals(await readFile(join(source, 'registration_policy.json')))) throw new Error('helper policy mismatch');
  const info = await lstat(binary);
  if (!info.isFile() || info.isSymbolicLink() || !(info.mode & 0o111)) throw new Error('invalid helper binary');
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(join(dir, entry.name));
      else if (!entry.isFile() || entry.name.endsWith('_test.go')) throw new Error('invalid helper source member');
    }
  }
  await walk(source);
  for (const name of ['go.mod', 'go.sum', 'build.sh', 'registration_policy.go']) {
    if (!(await lstat(join(source, name))).isFile()) throw new Error('helper source incomplete');
  }
  return marker;
}
