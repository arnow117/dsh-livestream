#!/usr/bin/env node
/**
 * Alpha 发布流水线编排器（FEAT-018 收口发布）。
 *
 *   node release/pipeline/run-release.mjs <子命令> [参数]
 *
 * 子命令：
 *   verify-source   校验源码提交、可选 ref 指纹与工作树洁净度
 *   build           从源码检出构建 lib 并组装插件根，可对照逐件摘要
 *   package         复用仓库正式打包器出 candidate.tar.gz 并登记两级哈希
 *   verify-package  校验归档身份、成员黑名单与（可选）插件根一致性
 *   deliver         组装首个发布渠道交付目录（不可变，拒绝覆盖）
 *   install         解包并调用仓库正式安装器，核对安装身份回执
 *   ledger-check    校验 release/pipeline/releases/*.json 台账（CI 与本地共用）
 *
 * 两级追溯：archiveSha256 标识交付文件字节；installIdentity 是
 * contents-manifest.json 的 SHA256，即安装到 versions/ 下的目录名。
 * tar 归档含成员时间戳，重建可复现 installIdentity 但不承诺归档字节一致；
 * 渠道晋级必须复用同一归档文件（见 promote.mjs 与 CHANNEL.md）。
 *
 * 安全约束：打包（package）只在持有打包输入（collector/yovoice/engine，来源与
 * 摘要见 assets.json）的维护者环境本地执行；产物归档作为公开 GitHub Pre-release
 * 分发（见 CHANNEL.md）。私有运行数据、现场目录与凭据类文件由归档成员黑名单
 * 一律拒绝（lib.mjs）；CI 工件不得包含归档或运行数据。
 */
import { copyFile, cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  archiveIdentity, archiveMembers, assertHex40, assertHex64, assertNoForbiddenMembers,
  diffDigests, digestTree, exists, git, readJson, run, sha256File, validateReleaseRecord,
  writeJsonAtomic, writeSha256Sums,
} from './lib.mjs';
import { assertNoPathLeaks } from './path-guard.mjs';


const PIPELINE_ROOT = new URL('.', import.meta.url).pathname;

const BUILD_TIMEOUT_MS = 10 * 60 * 1000;
const PACKAGE_TIMEOUT_MS = 20 * 60 * 1000;
const INSTALL_TIMEOUT_MS = 40 * 60 * 1000;
const EXTRACT_TIMEOUT_MS = 5 * 60 * 1000;

/** 插件根组装的固定成员：与 local-trial/package-input 的形状一致。 */
const PLUGIN_ROOT_COPIES = Object.freeze(['package.json', 'LICENSE', 'README.md', 'cordis.patch.yml']);
const PLUGIN_ROOT_TREES = Object.freeze(['assets', 'stage']);

function parseFlags(argv, usage) {
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith('--')) throw new Error(`未知参数：${key}\n${usage}`);
    flags[key.slice(2)] = argv[++index] ?? '';
  }
  return flags;
}

function requireFlags(flags, names, usage) {
  const missing = names.filter((name) => !flags[name]);
  if (missing.length) throw new Error(`缺少参数：--${missing.join(' --')}\n${usage}`);
}

const USAGE_VERIFY_SOURCE = 'verify-source --repo <仓库内路径> --commit <完整SHA> [--ref <ref名>] [--worktree <检出目录>]';
async function verifySource(argv) {
  const flags = parseFlags(argv, USAGE_VERIFY_SOURCE);
  requireFlags(flags, ['repo', 'commit'], USAGE_VERIFY_SOURCE);
  const commit = assertHex40(flags.commit, 'commit');
  const resolved = (await git(flags.repo, ['rev-parse', `${commit}^{commit}`])).trim();
  if (resolved !== commit) throw new Error(`提交解析不符：${resolved}`);
  const result = { commit };
  if (flags.ref) {
    // 剥到 commit 比较：附注 tag（如发布 tag alpha-20261129-r2）直接 rev-parse 得到的是 tag 对象。
    const refResolved = (await git(flags.repo, ['rev-parse', `${flags.ref}^{commit}`])).trim();
    if (refResolved !== commit) throw new Error(`ref ${flags.ref} 指向 ${refResolved}，与 ${commit} 不符`);
    result.ref = flags.ref;
  }
  if (flags.worktree) {
    const status = (await git(flags.worktree, ['status', '--porcelain'])).trim();
    if (status) throw new Error(`源码检出目录不洁净：\n${status.split('\n').slice(0, 10).join('\n')}`);
    const head = (await git(flags.worktree, ['rev-parse', 'HEAD'])).trim();
    if (head !== commit) throw new Error(`检出 HEAD ${head} 与目标提交不符`);
    result.worktreeClean = true;
  }
  console.log(JSON.stringify(result));
}

const USAGE_BUILD = 'build --source <packages/dsh-livestream 目录> --out <产物目录> [--expect-manifest <plugin-root.manifest.json>]';
async function build(argv) {
  const flags = parseFlags(argv, USAGE_BUILD);
  requireFlags(flags, ['source', 'out'], USAGE_BUILD);
  const source = resolve(flags.source);
  const out = resolve(flags.out);
  if (await exists(out)) throw new Error(`产物目录已存在：${out}（build 会清空该目录，必须给新目录）`);
  await mkdir(out, { recursive: true });

  // build.mjs 支持 DSH_LIVESTREAM_BUILD_OUT 隔离输出；显式 UTF-8 locale 是
  // local-trial 实测的打包前提（缺 UTF-8 会误读归档内 Unicode 文件名）。
  await run('node', ['build.mjs'], {
    cwd: source,
    env: { ...process.env, DSH_LIVESTREAM_BUILD_OUT: out, LC_ALL: 'en_US.UTF-8' },
    timeoutMs: BUILD_TIMEOUT_MS,
  });

  const pluginRoot = join(out, 'plugin-root');
  const builtLib = join(pluginRoot, 'lib');
  await mkdir(builtLib, { recursive: true });
  for (const entry of await readdir(out, { withFileTypes: true })) {
    if (entry.name === 'plugin-root' || entry.name.startsWith('plugin-root.manifest')) continue;
    if (entry.isDirectory()) {
      await cp(join(out, entry.name), join(builtLib, entry.name), { recursive: true });
    } else if (entry.isFile()) {
      await copyFile(join(out, entry.name), join(builtLib, entry.name));
    } else {
      throw new Error(`构建产物里有特殊文件：${entry.name}`);
    }
  }
  for (const name of PLUGIN_ROOT_COPIES) {
    await copyFile(join(source, name), join(pluginRoot, name));
  }
  for (const name of PLUGIN_ROOT_TREES) {
    await cp(join(source, name), join(pluginRoot, name), { recursive: true, verbatimSymlinks: false });
  }

  const manifestPath = join(out, 'plugin-root.manifest.json');
  const digests = await digestTree(pluginRoot);
  await writeJsonAtomic(manifestPath, { schemaVersion: 1, pluginRoot: digests });
  if (flags['expect-manifest']) {
    const expected = (await readJson(flags['expect-manifest'])).pluginRoot;
    const problems = diffDigests(expected, digests);
    if (problems.length) throw new Error(`插件根与期望摘要不一致：\n${problems.join('\n')}`);
  }
  console.log(JSON.stringify({ pluginRoot, manifest: manifestPath, files: Object.keys(digests).length }));
}

const USAGE_PACKAGE = 'package --plugin-root <目录> --assets <固定资产根> --output <candidate.tar.gz> --pkg-dir <含 release/workbench 的插件目录>';
async function packageRelease(argv) {
  const flags = parseFlags(argv, USAGE_PACKAGE);
  requireFlags(flags, ['plugin-root', 'assets', 'output', 'pkg-dir'], USAGE_PACKAGE);
  const output = resolve(flags.output);
  if (!output.endsWith('.tar.gz')) throw new Error('--output 必须以 .tar.gz 结尾');
  if (await exists(output)) throw new Error(`输出已存在：${output}`);
  // package.mjs 还会把 rebuild 对照清单写到 <output 去掉 .tar.gz>/candidate.manifest.json。
  await run('node', [join(resolve(flags['pkg-dir']), 'release', 'workbench', 'package.mjs'),
    '--root', resolve(flags['plugin-root']), '--assets', resolve(flags.assets), '--output', output], {
    timeoutMs: PACKAGE_TIMEOUT_MS,
    env: { ...process.env, LC_ALL: 'en_US.UTF-8' },
  });
  const record = await finalizeArchive(output);
  console.log(JSON.stringify(record));
}

/** 打包后的统一登记：两级哈希 + 成员黑名单 + 路径泄露守卫。 */
async function finalizeArchive(archive) {
  const members = await archiveMembers(archive);
  assertNoForbiddenMembers(members);
  await assertNoPathLeaks(archive);
  const record = {
    archive,
    archiveSha256: await sha256File(archive),
    installIdentity: await archiveIdentity(archive),
    members: members.length,
  };
  return record;
}

const USAGE_VERIFY_PACKAGE = 'verify-package --archive <candidate.tar.gz> --expect-identity <安装身份> [--expect-archive-sha256 <归档SHA>] [--plugin-root-manifest <plugin-root.manifest.json>]';
async function verifyPackage(argv) {
  const flags = parseFlags(argv, USAGE_VERIFY_PACKAGE);
  requireFlags(flags, ['archive', 'expect-identity'], USAGE_VERIFY_PACKAGE);
  const archive = resolve(flags.archive);
  assertHex64(flags['expect-identity'], 'expect-identity');
  const identity = await archiveIdentity(archive);
  if (identity !== flags['expect-identity']) {
    throw new Error(`安装身份不符：实际 ${identity}，期望 ${flags['expect-identity']}`);
  }
  const archiveSha256 = await sha256File(archive);
  if (flags['expect-archive-sha256'] && archiveSha256 !== flags['expect-archive-sha256']) {
    throw new Error(`归档 SHA256 不符：实际 ${archiveSha256}，期望 ${flags['expect-archive-sha256']}`);
  }
  const members = await archiveMembers(archive);
  assertNoForbiddenMembers(members);
  await assertNoPathLeaks(archive);
  const result = { archive, installIdentity: identity, archiveSha256, members: members.length };
  if (flags['plugin-root-manifest']) {
    const expected = (await readJson(flags['plugin-root-manifest'])).pluginRoot;
    const actual = {};
    for (const [name, hash] of Object.entries((await archiveContentsDigests(archive)).files)) {
      if (name.startsWith('plugin/')) actual[name.slice('plugin/'.length)] = hash;
    }
    const problems = diffDigests(expected, actual);
    if (problems.length) throw new Error(`归档 plugin/ 与插件根不一致：\n${problems.join('\n')}`);
    result.pluginRootMatched = true;
  }
  console.log(JSON.stringify(result));
}

/** 读归档 contents-manifest 的 files 映射（成员→摘要）。 */
async function archiveContentsDigests(archive) {
  const target = await mkdtemp(join(tmpdir(), 'dsh-release-verify-'));
  try {
    await run('/usr/bin/tar', ['-xzf', archive, '-C', target, `./${'contents-manifest.json'}`], { timeoutMs: EXTRACT_TIMEOUT_MS });
    return readJson(join(target, 'contents-manifest.json'));
  } finally {
    await rm(target, { recursive: true, force: true });
  }
}

const USAGE_DELIVER = 'deliver --record <release.json> --archive <candidate.tar.gz> --out <交付目录>';
async function deliver(argv) {
  const flags = parseFlags(argv, USAGE_DELIVER);
  requireFlags(flags, ['record', 'archive', 'out'], USAGE_DELIVER);
  const record = validateReleaseRecord(await readJson(flags.record));
  const archive = resolve(flags.archive);
  const out = resolve(flags.out);
  if (await exists(out)) throw new Error(`交付目录已存在，交付不可覆盖：${out}`);
  const archiveSha256 = await sha256File(archive);
  if (archiveSha256 !== record.archiveSha256) {
    throw new Error(`归档字节与记录不符：实际 ${archiveSha256}，记录 ${record.archiveSha256}`);
  }
  const identity = await archiveIdentity(archive);
  if (identity !== record.installIdentity) {
    throw new Error(`安装身份与记录不符：实际 ${identity}，记录 ${record.installIdentity}`);
  }
  const members = await archiveMembers(archive);
  assertNoForbiddenMembers(members);
  await assertNoPathLeaks(archive);

  await mkdir(out, { recursive: true, mode: 0o700 });
  const fileName = `${record.releaseId}.tar.gz`;
  await copyFile(archive, join(out, fileName));
  await copyFile(resolve(flags.record), join(out, 'release.json'));
  await writeSha256Sums(join(out, 'SHA256SUMS'), [
    [fileName, record.archiveSha256],
    ['release.json', await sha256File(join(out, 'release.json'))],
  ]);
  await mkdir(join(out, 'feedback', 'inbox'), { recursive: true, mode: 0o700 });
  await writeFile(join(out, 'feedback', 'README.md'),
    '反馈优先走 GitHub Issues（模板见仓库 .github/ISSUE_TEMPLATE）；维护者本地收件 inbox/ 仅用于离线整理，同步后同样进入公开 Issue 跟踪。\n', { mode: 0o600 });
  console.log(JSON.stringify({ delivery: out, archiveFile: fileName, installIdentity: record.installIdentity }));
}

const USAGE_INSTALL = 'install --archive <candidate.tar.gz> --harness-root <Harness 工作区> --cache-dir <缓存根> [--assets-dir <已核对固定资产>] [--profile web] --pkg-dir <含 install.mjs 的插件目录> [--expect-identity <安装身份>]';
async function install(argv) {
  const flags = parseFlags(argv, USAGE_INSTALL);
  requireFlags(flags, ['archive', 'harness-root', 'cache-dir', 'pkg-dir'], USAGE_INSTALL);
  const archive = resolve(flags.archive);
  const identity = await archiveIdentity(archive);
  if (flags['expect-identity'] && identity !== flags['expect-identity']) {
    throw new Error(`安装身份不符：实际 ${identity}，期望 ${flags['expect-identity']}`);
  }
  const staging = await mkdtemp(join(tmpdir(), 'dsh-release-install-'));
  try {
    const members = await archiveMembers(archive);
    assertNoForbiddenMembers(members);
    await run('/usr/bin/tar', ['-xzf', archive, '-C', staging], { timeoutMs: EXTRACT_TIMEOUT_MS });
    const args = ['node', join(staging, 'install.mjs'),
      '--harness-root', resolve(flags['harness-root']),
      '--profile', flags.profile || 'web',
      '--cache-dir', resolve(flags['cache-dir'])];
    if (flags['assets-dir']) args.push('--assets-dir', resolve(flags['assets-dir']));
    const stdout = await run(args[0], args.slice(1), {
      cwd: staging, timeoutMs: INSTALL_TIMEOUT_MS,
      env: { ...process.env, LC_ALL: 'en_US.UTF-8' },
    });
    const lines = stdout.trim().split('\n');
    const receipt = JSON.parse(lines[lines.length - 1]);
    if (receipt.identity !== identity) throw new Error(`安装器回执身份不符：${receipt.identity}`);
    console.log(JSON.stringify(receipt));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

const USAGE_LEDGER = 'ledger-check --repo <仓库内路径>';
async function ledgerCheck(argv) {
  const flags = parseFlags(argv, USAGE_LEDGER);
  requireFlags(flags, ['repo'], USAGE_LEDGER);
  const releasesDir = join(PIPELINE_ROOT, 'releases');
  let names = [];
  try { names = (await readdir(releasesDir)).filter((name) => name.endsWith('.json')); } catch { /* 无台账也通过 */ }
  const seen = new Set();
  for (const name of names) {
    const record = validateReleaseRecord(await readJson(join(releasesDir, name)));
    if (seen.has(record.releaseId)) throw new Error(`releaseId 重复：${record.releaseId}`);
    seen.add(record.releaseId);
    const stem = name.replace(/\.json$/, '');
    if (stem !== `${record.channel}-${record.releaseId.replace(/^alpha-|^stable-/, '')}`
      && !name.includes(record.releaseId)) {
      throw new Error(`台账文件名 ${name} 与 releaseId 不对应`);
    }
    if (record.channel === 'stable' && !record.promotedFrom) {
      throw new Error(`stable 记录 ${record.releaseId} 缺 promotedFrom`);
    }
    if (record.channel === 'stable' && record.archiveSha256 === record.promotedFrom?.archiveSha256
      && record.installIdentity !== record.promotedFrom.installIdentity) {
      throw new Error(`stable 记录 ${record.releaseId} 与来源安装身份不一致`);
    }
    await git(flags.repo, ['cat-file', '-e', `${record.sourceCommit}^{commit}`]);
  }
  console.log(JSON.stringify({ records: names.length, ok: true }));
}

const COMMANDS = {
  'verify-source': verifySource,
  build,
  package: packageRelease,
  'verify-package': verifyPackage,
  deliver,
  install,
  'ledger-check': ledgerCheck,
};

const usage = `用法：run-release.mjs <${Object.keys(COMMANDS).join('|')}> [参数]`;

const [command, ...rest] = process.argv.slice(2);
const handler = COMMANDS[command];
if (!handler) {
  console.error(usage);
  process.exit(2);
}
try {
  await handler(rest);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
