/**
 * Alpha 发布流水线共享工具（FEAT-018 收口发布）。
 *
 * 只依赖 Node 内置模块。所有输出路径由调用方指定；本文件不在仓库工作树内
 * 产生任何构建产物，保持业务脏树与索引不受影响。
 */
import { createHash, randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const runRaw = promisify(execFile);

export const HEX64 = /^[a-f0-9]{64}$/;

/** git 提交是 40 位 SHA-1；SHA-256 摘要才是 64 位。 */
export const HEX40 = /^[a-f0-9]{40}$/;

/** 安装身份来自 contents-manifest.json 的 SHA256，与 install.mjs 的口径一致。 */
export const CONTENTS_MANIFEST_MEMBER = 'contents-manifest.json';

/** 归档成员名黑名单：私有运行数据、现场目录与凭据类文件名一律拒绝。 */
const FORBIDDEN_NAME_TESTS = [
  { test: /(^|\/)(\.dsh|live-cutover)(\/|$)/, reason: '私有运行数据目录' },
  { test: /(^|\/)(owner|field-owner|field-backup)(\/|$)/, reason: '现场宿主目录' },
  { test: /(^|\/)\.env([.\w-]*$)/, reason: '环境凭据文件' },
  { test: /(^|\/)(credentials?|secrets?|tokens?|passwords?)\.(json|ya?ml|txt|env)$/i, reason: '凭据文件' },
  { test: /\.(pem|p12|pfx)$/i, reason: '私钥材料' },
];

export function assertHex64(value, label) {
  if (typeof value !== 'string' || !HEX64.test(value)) {
    throw new Error(`${label} 不是 64 位十六进制摘要`);
  }
  return value;
}

export function assertHex40(value, label) {
  if (typeof value !== 'string' || !HEX40.test(value)) {
    throw new Error(`${label} 不是 40 位 git 提交摘要`);
  }
  return value;
}

export function isHex64(value) {
  return typeof value === 'string' && HEX64.test(value);
}

/** 流式文件摘要：大文件不进内存。 */
export async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function exists(path) {
  try { await lstat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

/** 原子写 JSON：临时文件 + rename，避免中断留下半截记录。 */
export async function writeJsonAtomic(path, value) {
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

/** 受控执行：超时与错误信息集中处理，错误时带上 stderr 摘要。 */
export async function run(command, args, options = {}) {
  const { timeoutMs = 10 * 60 * 1000, ...rest } = options;
  try {
    const { stdout } = await runRaw(command, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, ...rest });
    return stdout;
  } catch (error) {
    const detail = [error.shortMessage, error.stdout, error.stderr]
      .filter((part) => typeof part === 'string' && part.trim())
      .join(' | ')
      .slice(0, 800);
    throw new Error(`命令失败：${command} ${args.join(' ')}\n${detail || error.message}`);
  }
}

/**
 * 从 git 仓库对象库读文件内容（read-only plumbing），不触碰任何工作树或索引。
 * repo 必须是仓库内路径（工作树或 .git 均可）。
 */
export async function gitShow(repo, treeish, path) {
  const { stdout } = await runRaw('git', ['-C', repo, 'show', `${treeish}:${path}`], { maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

export async function git(repo, args, options = {}) {
  return run('git', ['-C', repo, ...args], options);
}

/** 归档成员列表：规范化相对 POSIX 路径，拒绝绝对路径与 ..。 */
export async function archiveMembers(archive) {
  const listing = await run('/usr/bin/tar', ['-tzf', archive], { timeoutMs: 5 * 60 * 1000 });
  const members = [];
  for (const line of listing.split('\n')) {
    const name = line.trim().replace(/^\.\//, '').replace(/\/$/, '');
    if (!name || name === '.') continue;
    if (name.startsWith('/') || name.split('/').includes('..')) throw new Error(`归档里有非法成员：${name}`);
    members.push(name);
  }
  return members;
}

export function assertNoForbiddenMembers(members) {
  const violations = [];
  for (const name of members) {
    for (const rule of FORBIDDEN_NAME_TESTS) {
      if (rule.test.test(name)) violations.push(`${name}（${rule.reason}）`);
    }
  }
  if (violations.length) {
    throw new Error(`归档包含禁止收录的成员：\n${violations.join('\n')}`);
  }
}

/** 安装身份：归档内 contents-manifest.json 的 SHA256。 */
export async function archiveIdentity(archive) {
  const child = spawn('/usr/bin/tar', ['-xOf', archive, `./${CONTENTS_MANIFEST_MEMBER}`], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const hash = createHash('sha256');
  const ended = new Promise((done, reject) => { child.once('error', reject); child.once('close', done); });
  for await (const chunk of child.stdout) hash.update(chunk);
  const status = await ended;
  if (status !== 0) throw new Error('归档缺少 contents-manifest.json，无法计算安装身份');
  return hash.digest('hex');
}

/** 流式读归档内单个成员，供外部摘要比较。 */
export function archiveMemberStream(archive, member) {
  return spawn('/usr/bin/tar', ['-xOf', archive, `./${member}`], { stdio: ['ignore', 'pipe', 'ignore'] });
}

/** 发布记录校验：字段、格式与渠道取值。 */
export const CHANNELS = Object.freeze(['alpha', 'stable']);

export function validateReleaseRecord(record) {
  const required = ['schemaVersion', 'releaseId', 'channel', 'candidateId', 'contract',
    'sourceCommit', 'archiveSha256', 'installIdentity'];
  const missing = required.filter((field) => record[field] === undefined);
  if (missing.length) throw new Error(`发布记录缺少字段：${missing.join(', ')}`);
  if (record.variant !== undefined && record.variant !== 'public') throw new Error('内部变体不能登记到公开台账');
  if (record.schemaVersion !== 1) throw new Error('发布记录 schemaVersion 不是 1');
  if (!/^[\w.-]+$/.test(record.releaseId)) throw new Error('releaseId 只允许字母数字点横线下划线');
  if (!CHANNELS.includes(record.channel)) throw new Error(`channel 必须是 ${CHANNELS.join(' 或 ')}`);
  assertHex40(record.sourceCommit, 'sourceCommit');
  assertHex64(record.archiveSha256, 'archiveSha256');
  assertHex64(record.installIdentity, 'installIdentity');
  if (record.previousStableIdentity !== undefined && record.previousStableIdentity !== null) {
    assertHex64(record.previousStableIdentity, 'previousStableIdentity');
  }
  return record;
}

/** 目录树逐件摘要（小目录用：插件根、交付目录）。 */
export async function digestTree(root, prefix = '') {
  const { readdir } = await import('node:fs/promises');
  const out = {};
  const walk = async (dir, rel) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error(`不接受符号链接：${child}`);
      if (entry.isDirectory()) await walk(join(dir, entry.name), child);
      else if (entry.isFile()) out[child] = await sha256File(join(dir, entry.name));
      else throw new Error(`不接受特殊文件：${child}`);
    }
  };
  await walk(root, prefix);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** 比较两个逐件摘要表，返回差异列表。 */
export function diffDigests(expected, actual) {
  const names = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
  const problems = [];
  for (const name of names) {
    if (!(name in expected)) problems.push(`多出：${name}`);
    else if (!(name in actual)) problems.push(`缺失：${name}`);
    else if (expected[name] !== actual[name]) problems.push(`字节不同：${name}`);
  }
  return problems;
}

/** 只读安全句柄：校验后写 SHA256SUMS。 */
export async function writeSha256Sums(path, entries) {
  const body = entries.map(([file, hash]) => `${hash}  ${file}`).join('\n');
  const handle = await open(path, 'wx', 0o600);
  try { await handle.writeFile(`${body}\n`); } finally { await handle.close(); }
}
