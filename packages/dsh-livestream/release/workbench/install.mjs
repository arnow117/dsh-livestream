/**
 * 安装或回退同版候选（FEAT-018）。
 *
 * node install.mjs --harness-root <Harness 工作区> --profile web --cache-dir <缓存根> [--assets-dir <已核对的固定资产>]
 * node install.mjs --harness-root <Harness 工作区> --profile web --rollback
 *
 * 已校验的候选独立准备到 versions，私有数据保留在版本目录之外；
 * 完整校验后以 current 链接发布，previous 保留上一版。只在受控关闭的独占 Harness 上使用。
 * 安装器之间持有本机锁；Host 共用租约由后续接入。
 */
import { createHash, randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  copyFile, lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, writeFile,
} from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_REDIRECTS = 5;

function parseArgs(argv) {
  const args = { harnessRoot: '', profile: 'web', cacheDir: '', assetsDir: '', rollback: false };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--harness-root') args.harnessRoot = argv[++index] ?? '';
    else if (key === '--profile') args.profile = argv[++index] ?? '';
    else if (key === '--cache-dir') args.cacheDir = argv[++index] ?? '';
    else if (key === '--assets-dir') args.assetsDir = argv[++index] ?? '';
    else if (key === '--rollback') args.rollback = true;
    else throw new Error(`未知参数：${key}`);
  }
  if (!args.harnessRoot || (!args.cacheDir && !args.rollback) || !/^[A-Za-z0-9_-]+$/.test(args.profile)) {
    throw new Error('用法：install.mjs --harness-root <目录> --profile web --cache-dir <目录> [--assets-dir <目录>]');
  }
  return {
    harnessRoot: resolve(args.harnessRoot),
    profile: args.profile,
    cacheDir: args.cacheDir ? resolve(args.cacheDir) : '',
    rollback: args.rollback,
    assetsDir: args.assetsDir ? resolve(args.assetsDir) : '',
  };
}

async function exists(path) {
  try { await stat(path); return true; } catch { return false; }
}

async function listFiles(root) {
  const out = [];
  const walk = async (dir, prefix) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error(`不接受符号链接：${rel}`);
      if (entry.isDirectory()) await walk(full, rel);
      else if (entry.isFile()) out.push(rel);
      else throw new Error(`不接受特殊文件：${rel}`);
    }
  };
  await walk(root, '');
  return out.sort();
}

async function copyTree(from, to) {
  for (const rel of await listFiles(from)) {
    const target = join(to, rel);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(from, rel), target);
  }
}

/* ---------- 宿主依赖：标准 semver 口径 ---------- */

/**
 * 语义化版本：major.minor.patch[-prerelease][+build]。
 * 解析失败返回 null：非法版本一律不当作兼容，也不当作 0。
 */
function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(value).trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? null : match[4].split('.'),
  };
}

/** 预发布标识比较：数字标识小于字母标识；前缀相同时短的更小；正式版大于预发布。 */
function comparePrerelease(left, right) {
  if (left === null || right === null) return left === right ? 0 : (left === null ? 1 : -1);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) {
      if (Number(a) !== Number(b)) return Number(a) < Number(b) ? -1 : 1;
      continue;
    }
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

/** 标准 semver 比较：预发布版本低于同号正式版。无法解析返回 null。 */
function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  return compareParsedVersions(a, b);
}

/** 已解析的两个版本之间的比较。 */
function compareParsedVersions(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

/** 版本号分量：给了几段、预发布后缀是什么。 */
function parseVersionParts(text) {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(String(text).trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2] ?? 0),
    patch: Number(match[3] ?? 0),
    prerelease: match[4] === undefined ? null : match[4],
    given: [match[1], match[2], match[3]].filter((part) => part !== undefined).length,
  };
}

/** 一个比较器展开成标准比较器组：^ ~ >= <= > < = 与裸版本。 */
function expandComparator(text) {
  const match = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(text.trim());
  if (!match) throw new Error(`无法解析的版本范围：${text}`);
  const operator = match[1] ?? '';
  const body = match[2].trim();
  if (!body || body === '*' || body === 'x' || body === 'X') return [{ any: true }];
  const parts = parseVersionParts(body);
  if (!parts) throw new Error(`无法解析的版本范围：${text}`);
  const exact = `${parts.major}.${parts.minor}.${parts.patch}${parts.prerelease ? `-${parts.prerelease}` : ''}`;
  const upper = parts.given >= 2 ? `${parts.major}.${parts.minor + 1}.0` : `${parts.major + 1}.0.0`;
  const full = parts.given >= 3;
  if (operator === '^') {
    // 上界按最左边的非零分量抬：^1.2.3→<2.0.0，^0.2.3→<0.3.0，^0.0.3→<0.0.4，^0.0→<0.1.0，^0→<1.0.0
    let next;
    if (parts.major > 0) next = `${parts.major + 1}.0.0`;
    else if (parts.given >= 3) next = parts.minor > 0 ? `0.${parts.minor + 1}.0` : `0.0.${parts.patch + 1}`;
    else if (parts.given === 2) next = `0.${parts.minor + 1}.0`;
    else next = '1.0.0';
    return [{ operator: '>=', version: exact }, { operator: '<', version: next }];
  }
  if (operator === '~') return [{ operator: '>=', version: exact }, { operator: '<', version: upper }];
  if (operator === '>') return full ? [{ operator: '>', version: exact }] : [{ operator: '>=', version: upper }];
  if (operator === '<=') return full ? [{ operator: '<=', version: exact }] : [{ operator: '<', version: upper }];
  if (operator === '>=' || operator === '<') return [{ operator, version: exact }];
  // '=' 与裸版本：完整版本按精确匹配，部分版本按区间。
  return full ? [{ operator: '=', version: exact }] : [{ operator: '>=', version: exact }, { operator: '<', version: upper }];
}

/** 连字符范围：1.2.3 - 2.3.4。 */
function expandHyphen(lowerText, upperText) {
  const lower = parseVersionParts(lowerText);
  const upper = parseVersionParts(upperText);
  if (!lower || !upper) throw new Error(`无法解析的版本范围：${lowerText} - ${upperText}`);
  const comparators = [{ operator: '>=', version: `${lower.major}.${lower.minor}.${lower.patch}` }];
  if (upper.given >= 3) comparators.push({ operator: '<=', version: `${upper.major}.${upper.minor}.${upper.patch}` });
  else comparators.push({ operator: '<', version: upper.given >= 2 ? `${upper.major}.${upper.minor + 1}.0` : `${upper.major + 1}.0.0` });
  return comparators;
}

/** 版本范围 → 比较器组：组内 AND，组间 OR（||）。 */
function parseRange(range) {
  const text = String(range).trim();
  if (!text || text === '*') return [[{ any: true }]];
  return text.split('||').map((part) => {
    const group = part.trim();
    const hyphen = /^(.+?)\s+-\s+(.+)$/.exec(group);
    if (hyphen) return expandHyphen(hyphen[1], hyphen[2]);
    return group.split(/\s+/).filter(Boolean).flatMap((term) => expandComparator(term));
  });
}

/** 一个比较器组是否接受该版本（含 npm 的预发布规则）。 */
function groupSatisfies(version, group) {
  if (group.every((comparator) => comparator.any)) return version.prerelease === null;
  for (const comparator of group) {
    if (comparator.any) continue;
    const target = parseVersion(comparator.version);
    if (!target) return false;
    const diff = compareParsedVersions(version, target);
    if (diff === null) return false;
    if (comparator.operator === '>=' && diff < 0) return false;
    if (comparator.operator === '>' && diff <= 0) return false;
    if (comparator.operator === '<=' && diff > 0) return false;
    if (comparator.operator === '<' && diff >= 0) return false;
    if (comparator.operator === '=' && diff !== 0) return false;
  }
  if (version.prerelease !== null) {
    // 预发布版本只有在同号三元组上存在带预发布后缀的比较器时才被接受：
    // ^3.18.4 不接受 3.19.0-rc.1，0.2.2-rc.1 只接受 0.2.2-rc.1。
    const allowed = group.some((comparator) => {
      if (comparator.any) return false;
      const target = parseVersion(comparator.version);
      return target && target.prerelease !== null &&
        target.major === version.major && target.minor === version.minor && target.patch === version.patch;
    });
    if (!allowed) return false;
  }
  return true;
}

/** 依赖范围判定：标准 semver 口径，预发布版本按 npm 规则单独处理。 */
function satisfiesRange(version, range) {
  const parsed = parseVersion(version);
  if (!parsed) return false;
  return parseRange(range).some((group) => groupSatisfies(parsed, group));
}

async function isPackageDirectory(directory) {
  try { return (await stat(join(directory, 'package.json'))).isFile(); } catch { return false; }
}

/**
 * 宿主依赖：按宿主真实的解析位置与 realpath 判定同版实例。
 *
 * 正式安装是复制安装：安装件落到版本目录后没有包管理器补依赖，
 * 宿主提供的包就再也解析不到——直播预设挂着的 agent 入口因此起不来，
 * 预设被宿主标成 broken，原生会话创建随之失败。这里按包管理器的做法，
 * 把宿主正在用的那一份（同一实例，不是另抄一份）挂回安装件。
 *
 * 判定口径：
 * - 解析基准是宿主 CLI 真正所在的位置（pnpm 布局下在 .pnpm 里），
 *   按 Node 的 node_modules 顺序取最近的那一份，宿主进程加载的就是它；
 * - 多个入口（平铺别名、pnpm 路径）指向同一 realpath 时是同一份实例，不算冲突；
 * - 只有 realpath 不同的多份实例同时落在声明范围内才算冲突，无法确定同版实例；
 * - 版本范围按标准 semver 判定，预发布版本按 npm 规则单独处理。
 */

/** 宿主依赖的解析基准：宿主 CLI 所在包优先，其次宿主根目录。 */
async function hostResolutionBases(harnessRoot) {
  const bases = [];
  const hostPackage = join(harnessRoot, 'node_modules', '@deepseek-ai', 'dsh');
  if (await isPackageDirectory(hostPackage)) bases.push(await realpath(hostPackage));
  const binary = join(harnessRoot, 'node_modules', '.bin', 'dsh');
  try {
    if (await exists(binary)) bases.push(await realpath(binary));
  } catch { /* 宿主命令不可读时退回宿主根目录 */ }
  bases.push(harnessRoot);
  return bases;
}

/** 从一个解析基准按 Node 的 node_modules 顺序找宿主真正在用的那一份。 */
async function resolveFromBase(base, name) {
  let current = base;
  for (;;) {
    const candidate = join(current, 'node_modules', name);
    if (await isPackageDirectory(candidate)) {
      const real = await realpath(candidate);
      const meta = JSON.parse(await readFile(join(real, 'package.json'), 'utf8'));
      return { realpath: real, version: typeof meta.version === 'string' ? meta.version : '' };
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** 宿主依赖树里同一包的全部实例，按 realpath 去重。 */
async function collectHostInstances(harnessRoot, name) {
  const found = new Map();
  const add = async (path) => {
    if (!await isPackageDirectory(path)) return;
    const real = await realpath(path);
    if (found.has(real)) return;
    const meta = JSON.parse(await readFile(join(real, 'package.json'), 'utf8'));
    found.set(real, { realpath: real, version: typeof meta.version === 'string' ? meta.version : '' });
  };
  await add(join(harnessRoot, 'node_modules', name));
  let entries = [];
  try { entries = await readdir(join(harnessRoot, 'node_modules', '.pnpm')); } catch { entries = []; }
  for (const entry of entries) {
    await add(join(harnessRoot, 'node_modules', '.pnpm', entry, 'node_modules', name));
  }
  return found;
}

/** 插件声明的宿主依赖（peerDependencies）。 */
async function readPeerRequirements(pluginRoot) {
  const manifest = JSON.parse(await readFile(join(pluginRoot, 'package.json'), 'utf8'));
  const peers = manifest.peerDependencies;
  if (!peers || typeof peers !== 'object' || Array.isArray(peers)) return {};
  return Object.fromEntries(Object.entries(peers).filter(([, range]) => typeof range === 'string'));
}

/**
 * 解析插件声明的每一项宿主依赖，指向宿主正在用的那一份。
 * 解析不到、版本不符或实例冲突都在这里明确失败，不留半装状态。
 */
async function resolveHostPeers(requirements, harnessRoot) {
  const bases = await hostResolutionBases(harnessRoot);
  const resolved = [];
  for (const [name, range] of Object.entries(requirements)) {
    let host = null;
    for (const base of bases) {
      host = await resolveFromBase(base, name);
      if (host) break;
    }
    if (!host) {
      throw new Error(`宿主没有提供插件声明的依赖 ${name}（${range}）：安装件无法装载直播预设，候选未激活`);
    }
    if (!satisfiesRange(host.version, range)) {
      throw new Error(`宿主提供的 ${name}@${host.version} 不满足插件声明的 ${range}：安装件无法装载直播预设，候选未激活`);
    }
    const instances = await collectHostInstances(harnessRoot, name);
    const acceptable = [...instances.values()].filter((item) => satisfiesRange(item.version, range));
    const distinct = [...new Set(acceptable.map((item) => item.realpath))];
    if (distinct.length > 1) {
      throw new Error(`宿主依赖树里有多个 ${name}（${range}）的不同实例，安装器无法确定宿主正在用的那一份，候选未激活：${distinct.join('、')}`);
    }
    if (distinct.length === 1 && distinct[0] !== host.realpath) {
      throw new Error(`宿主依赖树里符合 ${name}（${range}）的实例不是宿主自身解析到的那一份，候选未激活`);
    }
    resolved.push({ name, range, version: host.version, realpath: host.realpath });
  }
  return resolved;
}

/**
 * 把宿主依赖挂进版本目录：<version>/node_modules/<name> → 宿主真实实例。
 *
 * 每个版本目录自己绑定一份：宿主提供的包由宿主共享，但绑定是版本自己的，
 * 上一版与回退后的版本不会互相覆盖，也不会在安装失败时改动活动版本的环境。
 * 已经指向同一实例时不重写（同版重装不产生新的符号链接），
 * 挂载点上已有非本安装器创建的内容时拒绝删除，保留原样。
 */
async function bindHostPeers(versionRoot, peers) {
  const bindings = [];
  for (const peer of peers) {
    const link = join(versionRoot, 'node_modules', peer.name);
    await mkdir(dirname(link), { recursive: true });
    let existing = null;
    try { existing = await lstat(link); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (existing && !existing.isSymbolicLink()) {
      throw new Error(`宿主依赖挂载点已有非本安装器创建的内容：${link}；请人工核对后再安装`);
    }
    if (existing && await realpath(link) === peer.realpath) {
      bindings.push({ ...peer });
      continue;
    }
    const temporary = `${link}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      await symlink(relative(dirname(link), peer.realpath), temporary);
      await rename(temporary, link);
    } finally { await rm(temporary, { force: true }); }
    bindings.push({ ...peer });
  }
  return bindings;
}

/**
 * 版本目录里的环境绑定记录：宿主依赖不是安装件的内容（不在内容清单里），
 * 但要能逐件核对“这个版本用的是宿主哪一份、声明来自谁”。内容不变时不重写。
 */
async function writePeerBindings(versionRoot, bindings) {
  const payload = JSON.stringify({
    schemaVersion: 1,
    peers: bindings.map((peer) => ({
      name: peer.name,
      range: peer.range,
      version: peer.version,
      source: peer.source,
      link: `node_modules/${peer.name}`,
      realpath: peer.realpath,
    })),
  }, null, 2);
  const file = join(versionRoot, '.host-peers.json');
  try { if (await readFile(file, 'utf8') === payload) return; } catch { /* 没有记录就写 */ }
  const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, payload, { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}

/** 固定来源的下载：限制重定向到核准来源、限制大小、校验摘要、临时路径后原子发布。 */
async function downloadVerified(url, expectedSha256, expectedSize, target) {
  const allowed = new URL(url).host;
  let current = url;
  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
    const response = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new Error(`下载重定向没有目标：${current}`);
      const next = new URL(location, current);
      if (next.host !== allowed) throw new Error(`重定向到未核准的来源：${next.host}`);
      current = next.toString();
      continue;
    }
    if (!response.ok) throw new Error(`下载失败 (HTTP ${response.status})：${current}`);
    // 流式落盘并同时算摘要：大文件不进内存。
    await mkdir(dirname(target), { recursive: true });
    const temporary = `${target}.${randomBytes(6).toString('hex')}.part`;
    const hash = createHash('sha256');
    let size = 0;
    try {
      await pipeline(
        Readable.fromWeb(response.body),
        async function* (source) {
          for await (const chunk of source) {
            size += chunk.length;
            if (size > expectedSize) throw new Error(`下载超过清单大小：${current}`);
            hash.update(chunk);
            yield chunk;
          }
        },
        createWriteStream(temporary),
      );
      if (size !== expectedSize) throw new Error(`下载大小与清单不符：${current}`);
      if (hash.digest('hex') !== expectedSha256) throw new Error(`下载摘要与清单不符：${current}`);
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
    return target;
  }
  throw new Error(`重定向次数过多：${url}`);
}

/** 文件摘要（流式：大文件不进内存）。 */
async function fileDigest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function archiveMemberDigest(archive, member) {
  const child = spawn('/usr/bin/tar', ['-xOf', archive, `./${member}`], { stdio: ['ignore', 'pipe', 'ignore'] });
  const hash = createHash('sha256');
  const ended = new Promise((done, reject) => { child.once('error', reject); child.once('close', done); });
  for await (const chunk of child.stdout) hash.update(chunk);
  const status = await ended;
  if (status !== 0) throw new Error('固定引擎归档成员不可读');
  return hash.digest('hex');
}
async function verifyEngine(data, manifest, archiveRoot = here) {
  const engine = manifest.components.find((item) => item.id === 'voice-engine');
  const archive = join(archiveRoot, engine.archive);
  if (await fileDigest(archive) !== engine.sha256) throw new Error('引擎归档摘要不符');
  const runtime = join(data, 'runtime');
  const dirs = (await readdir(runtime, { withFileTypes: true })).filter((entry) => entry.isDirectory() && entry.name.startsWith(`v${engine.version}-metal-`));
  if (dirs.length !== 1) throw new Error('私有 Metal 引擎归属不可验证');
  for (const member of ['audiocpp_cli', 'audiocpp_gguf']) {
    const binary = join(runtime, dirs[0].name, member);
    if (!(await lstat(binary)).isFile() || await fileDigest(binary) !== await archiveMemberDigest(archive, member)) throw new Error('私有 Metal 引擎与固定版本不符');
  }
}

/** 已核对的缓存副本：摘要对得上就复用，避免重复大下载。 */
async function reuseVerified(source, expectedSha256, target) {
  let targetStat;
  try { targetStat = await lstat(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (targetStat && !targetStat.isFile()) throw new Error('缓存目标不是普通文件');
  if (targetStat && await fileDigest(target) === expectedSha256) return true;
  if (!source || !await exists(source) || !(await lstat(source)).isFile()) return false;
  if (await fileDigest(source) !== expectedSha256) return false;
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await copyFile(source, temporary, constants.COPYFILE_EXCL);
    if (await fileDigest(temporary) !== expectedSha256) throw new Error('缓存副本摘要不符');
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
  return true;
}

const chromeRequirement = 'anchor apple generic and identifier "com.google.Chrome" and certificate leaf[subject.OU] = "EQHXZ8M8AV"';

async function verifyBrowser(root, browser) {
  const app = join(root, 'assets', 'browser', 'Google Chrome.app');
  if (browser.executable !== 'Google Chrome.app/Contents/MacOS/Google Chrome') throw new Error('浏览器入口不符合固定清单');
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', `-R=${chromeRequirement}`, app], { timeout: 60_000 });
  const version = await run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', join(app, 'Contents', 'Info.plist')]);
  if (version.stdout.trim() !== browser.version) throw new Error('浏览器版本与目标清单不符');
  await run('/usr/bin/lipo', [join(app, 'Contents', 'MacOS', 'Google Chrome'), '-verify_arch', 'arm64']);
}

/** Only detach a volume when both the private image path and mountpoint match. */
async function detachOwnedImage(image, mount, scratch) {
  const plist = join(scratch, `mount-info-${randomBytes(8).toString('hex')}.plist`);
  try {
    const info = await run('/usr/bin/hdiutil', ['info', '-plist'], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
    await writeFile(plist, info.stdout, { flag: 'wx', mode: 0o600 });
    const converted = await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
    const images = JSON.parse(converted.stdout).images;
    if (!Array.isArray(images)) throw new Error('无法核对镜像挂载信息');
    const atMount = images.flatMap((entry) => (entry['system-entities'] ?? [])
      .filter((entity) => entity['mount-point'] === mount).map((entity) => ({ image: entry['image-path'], device: entity['dev-entry'] })));
    if (atMount.length > 1 || atMount.some((entry) => entry.image !== image || !/^\/dev\/disk\d+(?:s\d+)*$/.test(entry.device ?? ''))) throw new Error('挂载点归属不明确');
    if (atMount.length === 1) {
      await run('/usr/bin/hdiutil', ['detach', mount], { timeout: 30_000 });
      return true;
    }
    if (images.some((entry) => entry['image-path'] === image)) throw new Error('镜像已挂载到未知位置');
    return false;
  } finally { await rm(plist, { force: true }); }
}

async function prepareBrowser(args, installRoot, browser, cachedImage) {
  const parent = join(args.base, '.browser-preparation');
  const scratch = join(parent, args.identity);
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  for (const path of [args.base, parent, scratch]) {
    const info = await lstat(path);
    if (await realpath(path) !== path || !info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022)) throw new Error('浏览器准备目录归属不可验证');
  }
  const image = join(scratch, 'source.dmg');
  const mount = join(scratch, 'mount');
  await mkdir(mount, { recursive: true, mode: 0o700 });
  if (await realpath(mount) !== mount || !(await lstat(mount)).isDirectory()) throw new Error('浏览器挂载点归属不可验证');
  await detachOwnedImage(image, mount, scratch);
  const mountInfo = await lstat(mount);
  if (!mountInfo.isDirectory() || mountInfo.uid !== process.getuid() || (mountInfo.mode & 0o022)) throw new Error('浏览器挂载点归属不可验证');
  if (!await reuseVerified(cachedImage, browser.sha256, image)) throw new Error('浏览器镜像副本不可验证');
  const browserRoot = join(installRoot, 'assets', 'browser');
  try {
    await run('/usr/bin/hdiutil', ['attach', image, '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount], { timeout: 90_000 });
    await run('/usr/bin/codesign', ['--verify', '--deep', `-R=${chromeRequirement}`, join(mount, 'Google Chrome.app')], { timeout: 60_000 });
    await mkdir(browserRoot, { recursive: true });
    await run('/usr/bin/ditto', [join(mount, 'Google Chrome.app'), join(browserRoot, 'Google Chrome.app')], { timeout: 120_000 });
    await run('/usr/bin/xattr', ['-r', '-s', '-d', 'com.apple.FinderInfo', join(browserRoot, 'Google Chrome.app')], { timeout: 60_000 });
    await verifyBrowser(installRoot, browser);
  } finally {
    await detachOwnedImage(image, mount, scratch);
  }
}

async function verifyContents() {
  const parsed = JSON.parse(await readFile(join(here, 'contents-manifest.json'), 'utf8'));
  if (parsed?.schemaVersion !== 1 || !parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) throw new Error('安装件清单无效');
  const actual = (await listFiles(here)).filter((file) => file !== 'contents-manifest.json');
  const expected = Object.keys(parsed.files).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('安装件成员不匹配');
  for (const file of actual) {
    if (file.startsWith('/') || file.split('/').includes('..') || !/^[a-f0-9]{64}$/.test(parsed.files[file]) || await fileDigest(join(here, file)) !== parsed.files[file]) {
      throw new Error('安装件成员校验失败');
    }
  }
  return digest(await readFile(join(here, 'contents-manifest.json')));
}

/** 安装回执：本次安装实际就位的宿主依赖等事实。 */
const installReceipt = {};

async function prepare(args, installRoot, voiceData, collectorData, manifest) {
  const component = (id) => {
    const found = manifest.components.find((item) => item.id === id);
    if (!found) throw new Error(`清单里没有 ${id}`);
    return found;
  };

  const pluginRoot = join(installRoot, 'plugin');

  await mkdir(args.cacheDir, { recursive: true });

  // 1. 插件根、采集器闭包、官方 CLI
  await rm(pluginRoot, { recursive: true, force: true });
  await copyTree(join(here, 'plugin'), pluginRoot);
  await rm(join(installRoot, 'vendor'), { recursive: true, force: true });
  await copyTree(join(here, 'vendor'), join(installRoot, 'vendor'));
  await mkdir(collectorData, { recursive: true });

  // 2. 浏览器：优先用已核对的缓存或授权输入，其次才从固定官方来源下载。
  const browser = component('browser');
  const browserImage = join(args.cacheDir, 'downloads', `GoogleChrome-${browser.version}.dmg`);
  let browserReady = await reuseVerified(
    args.assetsDir ? join(args.assetsDir, `GoogleChrome-${browser.version}.dmg`) : '', browser.sha256, browserImage,
  );
  if (!browserReady) {
    browserReady = await reuseVerified(
      join(args.cacheDir, `GoogleChrome-${browser.version}.dmg`), browser.sha256, browserImage,
    );
  }
  if (!browserReady) {
    await downloadVerified(browser.url, browser.sha256, browser.size, browserImage);
  }
  await prepareBrowser(args, installRoot, browser, browserImage);

  // Private data is shared by versions. Never rerun setup against an existing store.
  const model = component('voice-model');
  const engine = component('voice-engine');
  const yovoice = join(installRoot, 'vendor', 'yovoice', 'yovoice');
  if (!await exists(yovoice)) throw new Error('安装件里没有官方 yovoice CLI');
  const checkVoice = async (data) => {
    if (!await exists(join(data, 'yovoice.db')) ||
        !await exists(join(data, 'models', model.fileName)) ||
        await fileDigest(join(data, 'models', model.fileName)) !== model.sha256) {
      throw new Error('已有私有语音数据不完整或不兼容；已保留原数据');
    }
    const listed = JSON.parse((await run(yovoice, ['models', 'list', '--data-dir', data, '--json'], { maxBuffer: 32 * 1024 * 1024 })).stdout);
    if (!(listed.installed ?? []).some((entry) => entry.id === 'voxcpm2-q8')) throw new Error('已有私有 q8 登记不可用；已保留原数据');
  };
  if (await exists(voiceData)) {
    await checkVoice(voiceData);
  } else {
    const stagingData = voiceData;
    await mkdir(stagingData, { recursive: true });
    const modelTarget = join(stagingData, 'models', model.fileName);
    let ready = await reuseVerified(args.assetsDir ? join(args.assetsDir, model.fileName) : '', model.sha256, modelTarget);
    if (!ready) ready = await reuseVerified(join(args.cacheDir, model.fileName), model.sha256, modelTarget);
    if (!ready) await downloadVerified(model.url, model.sha256, model.size, modelTarget);
    const engineTarget = join(stagingData, 'downloads', 'audio-v0.9.1-bin-macos-arm64-metal.tar.gz');
    if (!await reuseVerified(join(here, engine.archive), engine.sha256, engineTarget)) throw new Error('安装件里的引擎归档缺失或摘要不符');
    await run(yovoice, ['setup', '--backend', 'metal', '--data-dir', stagingData, '--json'], { maxBuffer: 32 * 1024 * 1024 });
    await run(yovoice, ['models', 'download', 'voxcpm2-q8', '--source', 'huggingface', '--data-dir', stagingData, '--json'], { maxBuffer: 32 * 1024 * 1024 });
    await checkVoice(stagingData);
  }

  // 5. 运行清单（宿主按它定位入口；相对路径都相对安装根）。
  const ffmpeg = process.env.DSH_WORKBENCH_FFMPEG ?? '/opt/homebrew/bin/ffmpeg';
  const ffprobe = process.env.DSH_WORKBENCH_FFPROBE ?? '/opt/homebrew/bin/ffprobe';
  const runtimeManifest = {
    schemaVersion: 1,
    candidateId: manifest.candidateId,
    candidateVersion: JSON.parse(await readFile(join(pluginRoot, 'package.json'), 'utf8')).version,
    installedAt: new Date().toISOString(),
    root: args.finalRoot,
    contract: manifest.contract,
    collector: { entry: 'vendor/collector/dist/index.js', dataDir: collectorData, version: component('collector').version },
    voice: { cli: 'vendor/yovoice/yovoice', dataDir: voiceData, version: component('voice-cli').version },
    browser: { executable: `assets/browser/${browser.executable}`, version: browser.version },
    media: { ffmpeg, ffprobe },
  };
  await writeFile(join(installRoot, 'workbench.json'), JSON.stringify(runtimeManifest, null, 2));

  return runtimeManifest;
}

function validateJournalText(value, depth = 0) {
  if (depth > 64) throw new Error('工作台台账层级过深');
  if (typeof value === 'string' && /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)) throw new Error('工作台台账文本无效');
  if (value && typeof value === 'object') for (const [key, entry] of Object.entries(value)) { validateJournalText(key, depth + 1); validateJournalText(entry, depth + 1); }
}

async function journalCheck(args) {
  const file = join(args.harnessRoot, '.dsh', 'dsh-livestream', 'workbench-journal.json');
  let bytes;
  try { if (!(await lstat(file)).isFile()) throw new Error('台账不是普通文件'); bytes = await readFile(file); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  let data;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw new Error('工作台台账损坏，保留原文件'); }
  validateJournalText(data);
  const validState = (x) => ['running', 'unknown', 'settled'].includes(x);
  if (!data || data.schemaVersion !== 1 || !Array.isArray(data.records) ||
      !data.records.every((r) => r && r.schemaVersion === 1 && typeof r.opId === 'string' &&
        ['service-start', 'service-stop', 'room-subscribe', 'voice-job', 'voice-upload'].includes(r.kind) && validState(r.state) &&
        typeof r.startedAt === 'number' && (r.instanceId === null || typeof r.instanceId === 'string') &&
        (r.resourceId === null || typeof r.resourceId === 'string') && (r.settledAt === null || typeof r.settledAt === 'number') &&
        (r.detail === null || typeof r.detail === 'string') &&
        (r.serviceId === undefined || ['collector', 'voice'].includes(r.serviceId)) &&
        (r.installationId === undefined || /^[a-f0-9]{64}$/.test(r.installationId)) &&
        (r.startOpId === undefined || /^[a-f0-9]{24}$/.test(r.startOpId)) &&
        (r.serviceId === undefined || (['service-start', 'service-stop'].includes(r.kind) && r.installationId !== undefined &&
          typeof r.instanceId === 'string' && /^[a-f0-9]{24}$/.test(r.instanceId) &&
          (r.kind === 'service-start' ? r.startOpId === undefined : r.startOpId !== undefined))) &&
        (r.serviceId !== undefined || (r.installationId === undefined && r.startOpId === undefined))) ||
      (data.sessionCreates !== undefined && (!Array.isArray(data.sessionCreates) || !data.sessionCreates.every((r) => r &&
        typeof r.preparationId === 'string' && typeof r.sessionId === 'string' && (r.workspaceId === null || typeof r.workspaceId === 'string') &&
        typeof r.preset === 'string' && typeof r.managed === 'boolean' && validState(r.state) && [null, 'created', 'failed'].includes(r.result))))) {
    throw new Error('工作台台账格式无效，保留原文件');
  }
  if (data.records.some((r) => r.state !== 'settled') || (data.sessionCreates ?? []).some((r) => r.state !== 'settled')) {
    throw new Error('工作台有未决原操作或会话创建，不能切换');
  }
}

async function linkTarget(path) {
  try { if (!(await lstat(path)).isSymbolicLink()) throw new Error('版本入口不是符号链接'); return await readlink(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function syncDirectory(path) {
  const directory = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { await directory.sync(); } finally { await directory.close(); }
}

async function publishLink(path, target) {
  const temp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  try { await symlink(target, temp); await rename(temp, path); await syncDirectory(dirname(path)); }
  finally { await rm(temp, { force: true }); }
}
/**
 * 版本身份绑定：发布标记、内容清单摘要和目录位置三者一致才算受管版本。
 * 受管版本的身份由此确定；运行资产（浏览器签名、语音运行时）是另一层核对。
 */
async function verifyVersionIdentity(root, base, manifest) {
  if (root === base) return { marker: null, contents: null, targetManifest: manifest };
  const marker = JSON.parse(await readFile(join(root, '.publication-ready.json'), 'utf8'));
  const contents = await readFile(join(root, '.contents-manifest.json'));
  if (digest(contents) !== marker.identity || root !== join(base, 'versions', marker.identity)) throw new Error('版本身份不符');
  const parsed = JSON.parse(contents);
  const assets = await readFile(join(root, '.assets.json'));
  if (digest(assets) !== parsed.files?.['assets.json']) throw new Error('版本资产清单身份不符');
  const targetManifest = JSON.parse(assets);
  if (targetManifest.contract !== manifest.contract) throw new Error('目标版本契约不兼容');
  return { marker, contents: parsed, targetManifest };
}
async function verifyVersion(root, base, manifest, allowLegacySeal = false) {
  // The installed candidate carries its own manifest, bound to the original
  // package identity. Rollback must never validate an older version against
  // whatever happens to be in the currently running installer.
  const { marker, contents: targetContents, targetManifest } = await verifyVersionIdentity(root, base, manifest);
  const data = JSON.parse(await readFile(join(root, 'workbench.json'), 'utf8'));
  if (data.schemaVersion !== 1 || data.root !== root || data.contract !== targetManifest.contract ||
      data.voice?.version !== targetManifest.components.find((c) => c.id === 'voice-cli')?.version ||
      data.collector?.version !== targetManifest.components.find((c) => c.id === 'collector')?.version ||
      data.browser?.version !== targetManifest.components.find((c) => c.id === 'browser')?.version ||
      data.browser?.executable !== `assets/browser/${targetManifest.components.find((c) => c.id === 'browser')?.executable}` ||
      data.candidateId !== targetManifest.candidateId) throw new Error('旧版运行清单不兼容');
  for (const entry of [data.voice.cli, data.collector.entry, data.browser.executable]) {
    if (typeof entry !== 'string' || entry.startsWith('/') || entry.split('/').includes('..') || !await exists(join(root, entry))) throw new Error('旧版入口不可验证');
  }
  await verifyBrowser(root, targetManifest.components.find((c) => c.id === 'browser'));
  if (!(await lstat(join(base, 'runtime'))).isDirectory()) throw new Error('私有数据根归属不可验证');
  const plugin = JSON.parse(await readFile(join(root, 'plugin', 'package.json'), 'utf8'));
  if (plugin.version !== data.candidateVersion || !await exists(join(root, 'plugin', 'lib', 'index.js'))) throw new Error('插件入口与运行清单不一致');
  for (const section of ['voice', 'collector']) {
    const path = resolve(root, data[section].dataDir);
    if (dirname(path) !== join(base, 'runtime') || !(await lstat(path)).isDirectory()) throw new Error('旧版数据归属不可验证');
  }
  const model = targetManifest.components.find((c) => c.id === 'voice-model');
  const voice = resolve(root, data.voice.dataDir);
  if (await fileDigest(join(voice, 'models', model.fileName)) !== model.sha256 ||
      !(await lstat(join(voice, 'yovoice.db'))).isFile()) throw new Error('旧版私有数据不兼容');
  await verifyEngine(voice, targetManifest, root === base ? here : join(root, '.verified-assets'));
  const listed = JSON.parse((await run(join(root, data.voice.cli), ['models', 'list', '--data-dir', voice, '--json'], { maxBuffer: 32 * 1024 * 1024 })).stdout);
  if (!(listed.installed ?? []).some((entry) => entry.id === 'voxcpm2-q8')) throw new Error('旧版 q8 登记不可验证');
  if (root !== base) {
    const files = targetContents.files;
    const actual = [...(await listFiles(join(root, 'plugin'))).map((x) => `plugin/${x}`), ...(await listFiles(join(root, 'vendor'))).map((x) => `vendor/${x}`)].sort();
    const expected = Object.keys(files).filter((x) => x.startsWith('plugin/') || x.startsWith('vendor/')).sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('版本成员不匹配');
    for (const [name, hash] of Object.entries(files)) {
      if ((name.startsWith('plugin/') || name.startsWith('vendor/')) && await fileDigest(join(root, name)) !== hash) throw new Error('版本成员已改变');
    }
    if (await fileDigest(join(root, data.browser.executable)) !== marker.browserSha256 ||
        await fileDigest(join(root, 'workbench.json')) !== marker.runtimeSha256) throw new Error('版本资产或运行清单已改变');
  } else {
    if (!(await lstat(join(root, 'plugin', 'package.json'))).isFile()) throw new Error('旧版插件不可验证');
    const entries = [...(await listFiles(join(root, 'plugin'))).map((x) => `plugin/${x}`), ...(await listFiles(join(root, 'vendor'))).map((x) => `vendor/${x}`), 'workbench.json', data.browser.executable].sort();
    const hashes = {};
    for (const name of entries) hashes[name] = await fileDigest(join(root, name));
    const seal = join(base, '.legacy-publication.json');
    if (!await exists(seal)) {
      if (!allowLegacySeal) throw new Error('旧版校验记录缺失');
      await writeFile(seal, JSON.stringify(hashes), { flag: 'wx', mode: 0o600 });
    } else if (JSON.stringify(JSON.parse(await readFile(seal, 'utf8'))) !== JSON.stringify(hashes)) throw new Error('旧版文件与已验证记录不符');
  }
  return data;
}

const activationName = '.publication-transition.json';

async function rotateActivation(base, current, previous, from, to, kind) {
  const pending = join(base, activationName);
  const temp = pending + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    const file = await open(temp, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify({ schemaVersion: 1, from, to, kind })); await file.sync(); }
    finally { await file.close(); }
    await rename(temp, pending);
    await syncDirectory(base);
    await publishLink(current, to);
    await publishLink(previous, from);
    await rm(pending);
    await syncDirectory(base);
  } finally { await rm(temp, { force: true }); }
}

async function recoverActivation(base, current, previous, verifyTarget) {
  const pending = join(base, activationName);
  let info;
  try { info = await lstat(pending); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!info.isFile() || info.size > 1024) throw new Error('安装发布记录不可验证');
  const intent = JSON.parse(await readFile(pending, 'utf8'));
  if (!intent || intent.schemaVersion !== 1 || intent.from === intent.to ||
      !['install', 'rollback'].includes(intent.kind)) throw new Error('安装发布记录不可验证');
  const active = await linkTarget(current);
  if (active !== intent.from && active !== intent.to) throw new Error('活动版本与发布记录不匹配');
  await verifyTarget(intent.from);
  await verifyTarget(intent.to);
  const committed = active === intent.to;
  if (committed) await publishLink(previous, intent.from);
  await rm(pending);
  await syncDirectory(base);
  return { ...intent, committed };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const identity = await verifyContents();
  const manifest = JSON.parse(await readFile(join(here, 'assets.json'), 'utf8'));
  const base = join(args.harnessRoot, 'workbench');
  const lockDir = join(args.harnessRoot, '.dsh', 'workbench-locks');
  await mkdir(lockDir, { recursive: true, mode: 0o700 });
  const lockDirInfo = await lstat(lockDir);
  if (!lockDirInfo.isDirectory() || await realpath(lockDir) !== lockDir || lockDirInfo.uid !== process.getuid() || (lockDirInfo.mode & 0o022)) throw new Error('安装锁目录归属不可验证');
  const locks = [];
  try {
    for (const name of ['installation.lock', `profile-${args.profile}.lock`]) {
      const lockPath = join(lockDir, name);
      const fd = await open(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      locks.push(fd);
      const opened = await fd.stat();
      const named = await lstat(lockPath);
      const exact = await fd.stat({ bigint: true });
      const exactNamed = await lstat(lockPath, { bigint: true });
      if (!opened.isFile() || !named.isFile() || opened.nlink !== 1 || opened.uid !== process.getuid() || (opened.mode & 0o077) || exact.dev !== exactNamed.dev || exact.ino !== exactNamed.ino) throw new Error('安装锁身份不可验证');
      const status = await new Promise((done, reject) => {
        const child = spawn('/usr/bin/lockf', ['-st', '0', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd.fd] });
        child.once('error', reject);
        child.once('exit', (code) => done(code));
      });
      if (status !== 0) throw new Error('工作台安装忙，请在当前安装或回退结束后重试');
      const locked = await lstat(lockPath, { bigint: true });
      if (locked.dev !== exact.dev || locked.ino !== exact.ino) throw new Error('安装锁身份已变化');
    }
    await journalCheck(args);
    // 预检宿主依赖：宿主提供不了、版本不符或实例冲突时先明确失败，
    // 不做重活也不留半装状态（下面每个版本目录自己绑定，失败不波及活动版本）。
    const requirements = await readPeerRequirements(join(here, 'plugin'));
    const hostPeers = await resolveHostPeers(requirements, args.harnessRoot);
    const baseExists = await exists(base);
    if (baseExists && !(await lstat(base)).isDirectory()) throw new Error('工作台根目录归属不可验证');
    const current = join(base, 'current');
    const previous = join(base, 'previous');
    let active = baseExists ? await linkTarget(current) : null;
    const resolveTarget = (target) => {
      if (target === '.') return base;
      if (!/^versions\/[a-f0-9]{64}$/.test(target ?? '')) throw new Error('版本链接归属不可验证');
      return join(base, target);
    };
    // 当前受管版本的插件目录。只有受管版本目录有对应目录，旧格式（'.'）没有。
    const managedPlugin = active !== null && /^versions\/[a-f0-9]{64}$/.test(active) ? join(resolveTarget(active), 'plugin') : null;
    const profile = join(args.harnessRoot, '.dsh', 'profiles', args.profile);
    const profileFile = join(profile, 'package.json');
    let dependency = null;
    if (await exists(profileFile)) dependency = JSON.parse(await readFile(profileFile, 'utf8')).dependencies?.['dsh-livestream'] ?? null;
    const stableLink = `link:${join(current, 'plugin')}`;
    const legacyLink = `link:${join(base, 'plugin')}`;
    if (active !== null && dependency !== stableLink && !(active === '.' && dependency === legacyLink) && dependency !== null) throw new Error('profile 入口归属不匹配，保留原配置');
    if (active === null && dependency && dependency !== legacyLink) throw new Error('profile 已有其他插件入口，保留原配置');
    let profilePlugin = null;
    let restoreStableEntry = false;
    if (dependency) {
      profilePlugin = join(profile, 'node_modules', 'dsh-livestream');
      const declared = dependency.slice('link:'.length);
      const actual = resolve(dirname(profilePlugin), await readlink(profilePlugin));
      if (actual !== declared) {
        // 声明是稳定入口、实际链接精确落在当前受管版本上时，在当前版本完整校验后
        // 把入口恢复成稳定入口，
        // profile 之后跟着 current 换链加载当前选定版本。其余偏离（未知路径、旧版本、
        // 工作台外路径）一律保留原配置，旧格式契约不变。
        if (dependency !== stableLink || managedPlugin === null || actual !== managedPlugin) throw new Error('profile 实际插件链接归属不匹配');
        restoreStableEntry = true;
      }
    }
    // 换链之后 profile 必须实际加载当前选定版本：入口解析到的插件目录要和
    // current 指向的版本一致。
    const assertProfileFollowsCurrent = async () => {
      const loaded = await realpath(profilePlugin);
      const selected = await realpath(join(current, 'plugin'));
      if (loaded !== selected) throw new Error('profile 实际加载的插件版本与当前选定版本不符');
    };
    let old = null;
    if (active !== null) old = await verifyVersion(resolveTarget(active), base, manifest);
    else if (baseExists && await exists(join(base, 'workbench.json'))) {
      if (dependency !== legacyLink) throw new Error('旧版 profile 归属不可验证');
      old = await verifyVersion(base, base, manifest, true);
    } else if (baseExists && !await exists(join(base, '.publication-owner'))) {
      throw new Error('已有工作台目录归属不可验证，保留原目录');
    }
    if (restoreStableEntry) {
      await publishLink(profilePlugin, relative(dirname(profilePlugin), join(current, 'plugin')));
    }
    const recovered = baseExists ? await recoverActivation(base, current, previous,
      (target) => verifyVersion(resolveTarget(target), base, manifest)) : null;
    if (args.rollback) {
      if (recovered?.kind === 'rollback' && recovered.committed) {
        if (restoreStableEntry) await assertProfileFollowsCurrent();
        console.log(JSON.stringify({ rolledBack: true, recovered: true, current: recovered.to, previous: recovered.from }));
        return;
      }
      if (active === null) throw new Error('没有可回退的活动版本');
      const target = await linkTarget(previous);
      if (!target || target === active) throw new Error('没有可验证的前一版本');
      const targetRoot = resolveTarget(target);
      await verifyVersion(targetRoot, base, manifest);
      // 回退按目标版本自己的需要绑定宿主依赖：上一版是旧安装器装的，那里没挂过。
      // 目标版本自己声明的依赖按它的声明范围核对；已知旧版的声明不完整
      // （FEAT-023 返修前只写了一部分），所以再按本次候选的声明补齐其余项，
      // 并在回执里逐项标明来源，不把本次候选的声明冒充成目标版本的。
      const targetRequirements = await readPeerRequirements(join(targetRoot, 'plugin'));
      const rollbackRequirements = { ...requirements, ...targetRequirements };
      const rollbackPeers = await resolveHostPeers(rollbackRequirements, args.harnessRoot);
      const restoredPeers = await bindHostPeers(targetRoot, rollbackPeers.map((peer) => ({
        ...peer,
        source: Object.hasOwn(targetRequirements, peer.name) ? 'version' : 'current-installer',
      })));
      await writePeerBindings(targetRoot, restoredPeers);
      await journalCheck(args);
      await rotateActivation(base, current, previous, active, target, 'rollback');
      if (restoreStableEntry) await assertProfileFollowsCurrent();
      console.log(JSON.stringify({
        rolledBack: true, current: target, previous: active,
        hostPeers: restoredPeers.map((peer) => `${peer.name}@${peer.version}`),
        hostPeerBindings: restoredPeers.map((peer) => ({
          name: peer.name, range: peer.range, version: peer.version, source: peer.source, realpath: peer.realpath,
        })),
      }));
      return;
    }
    if (!baseExists) {
      await mkdir(base);
      await writeFile(join(base, '.publication-owner'), 'workbench-publication-v1\n', { flag: 'wx', mode: 0o600 });
    }
    await mkdir(join(base, 'versions'), { recursive: true });
    const voice = old ? resolve(old.root, old.voice.dataDir) : join(base, 'runtime', `voice-data-${randomBytes(8).toString('hex')}`);
    const collector = old ? resolve(old.root, old.collector.dataDir) : join(base, 'runtime', 'collector-data');
    const finalRoot = join(base, 'versions', identity);
    if (await exists(finalRoot)) {
      // 同版重装：版本目录已经在位，只补齐环境绑定。绑定已经是同一实例时不重写，
      // 挂载点上有人放的内容不删除，直接拒绝。
      installReceipt.hostPeers = await bindHostPeers(finalRoot, hostPeers.map((peer) => ({ ...peer, source: 'version' })));
      await writePeerBindings(finalRoot, installReceipt.hostPeers);
      await verifyVersion(finalRoot, base, manifest);
    } else {
      const stage = join(base, 'versions', `.staged-${identity}-${randomBytes(8).toString('hex')}`);
      await mkdir(stage);
      try {
        await prepare({ ...args, finalRoot, base, identity }, stage, voice, collector, manifest);
        const contents = await readFile(join(here, 'contents-manifest.json'));
        await writeFile(join(stage, '.contents-manifest.json'), contents, { flag: 'wx' });
        await copyFile(join(here, 'assets.json'), join(stage, '.assets.json'), constants.COPYFILE_EXCL);
        const engine = manifest.components.find((item) => item.id === 'voice-engine');
        const engineCopy = join(stage, '.verified-assets', engine.archive);
        await mkdir(dirname(engineCopy), { recursive: true });
        await copyFile(join(here, engine.archive), engineCopy, constants.COPYFILE_EXCL);
        const data = JSON.parse(await readFile(join(stage, 'workbench.json'), 'utf8'));
        const marker = { identity, browserSha256: await fileDigest(join(stage, data.browser.executable)), runtimeSha256: await fileDigest(join(stage, 'workbench.json')) };
        await writeFile(join(stage, '.publication-ready.json'), JSON.stringify(marker), { flag: 'wx' });
        await rename(stage, finalRoot);
      } catch (error) {
        // 半装状态不留：暂存目录是本次安装器自己建的，失败就清掉，重试从干净状态开始。
        await rm(stage, { recursive: true, force: true });
        throw error;
      }
      // 宿主提供的依赖随版本就位：没有它们，预设里的 agent 入口起不来。
      installReceipt.hostPeers = await bindHostPeers(finalRoot, hostPeers.map((peer) => ({ ...peer, source: 'version' })));
      await writePeerBindings(finalRoot, installReceipt.hostPeers);
      await verifyVersion(finalRoot, base, manifest);
    }
    await journalCheck(args);
    const dsh = join(args.harnessRoot, 'node_modules', '.bin', 'dsh');
    if (!await exists(dsh)) throw new Error('Harness 工作区里没有 dsh 命令；候选保留但未激活');
    if (active === '.' && dependency === legacyLink) {
      await run(dsh, ['plugin', '--profile', args.profile, 'add', stableLink], { cwd: args.harnessRoot, env: { ...process.env, DSH_HOME: join(args.harnessRoot, '.dsh') }, maxBuffer: 32 * 1024 * 1024 });
    } else if (active !== null && dependency === null) {
      await run(dsh, ['plugin', '--profile', args.profile, 'add', stableLink], { cwd: args.harnessRoot, env: { ...process.env, DSH_HOME: join(args.harnessRoot, '.dsh') }, maxBuffer: 32 * 1024 * 1024 });
    } else if (active === null && old) {
      await publishLink(current, '.');
      await run(dsh, ['plugin', '--profile', args.profile, 'add', stableLink], { cwd: args.harnessRoot, env: { ...process.env, DSH_HOME: join(args.harnessRoot, '.dsh') }, maxBuffer: 32 * 1024 * 1024 });
      active = '.';
    } else if (active === null) {
      await publishLink(current, `versions/${identity}`);
      try { await run(dsh, ['plugin', '--profile', args.profile, 'add', stableLink], { cwd: args.harnessRoot, env: { ...process.env, DSH_HOME: join(args.harnessRoot, '.dsh') }, maxBuffer: 32 * 1024 * 1024 }); }
      catch (error) { throw new Error(`候选已准备但 profile 登记失败：${error.message}`); }
      active = `versions/${identity}`;
    }
    if (active !== `versions/${identity}`) {
      await rotateActivation(base, current, previous, active, 'versions/' + identity, 'install');
    }
    if (restoreStableEntry) await assertProfileFollowsCurrent();
    console.log(JSON.stringify({
      installed: true, harnessLinked: true, identity, installRoot: finalRoot, pluginRoot: join(current, 'plugin'),
      hostPeers: installReceipt.hostPeers.map((peer) => `${peer.name}@${peer.version}`),
      hostPeerBindings: installReceipt.hostPeers.map((peer) => ({
        name: peer.name, range: peer.range, version: peer.version, source: peer.source, realpath: peer.realpath,
      })),
    }));
  } finally { for (const fd of locks.reverse()) await fd.close(); }
}

await main();
