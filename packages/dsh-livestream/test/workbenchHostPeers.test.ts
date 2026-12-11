import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const run = promisify(execFile);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

const INSTALLER = resolve('release/workbench/install.mjs');
const HOST_VERSION = '0.2.2-rc.1';
/** 插件声明的宿主依赖范围。 */
const PEERS = {
  '@deepseek-ai/dsh-agent': HOST_VERSION,
  '@deepseek-ai/dsh-tools': HOST_VERSION,
  '@deepseek-ai/schemastery': '^3.18.4',
};

/** 宿主实际提供的那几份的版本。 */
const HOST_PROVIDED = {
  '@deepseek-ai/dsh-agent': HOST_VERSION,
  '@deepseek-ai/dsh-tools': HOST_VERSION,
  '@deepseek-ai/schemastery': '3.19.0',
};

/** 物理路径的临时根：macOS 的 TMPDIR 是符号链接，会触发安装器自己的 realpath 守卫。 */
function physicalRoot(prefix: string): string {
  return mkdtempSync(join(realpathSync(tmpdir()), prefix));
}

/** pnpm 布局下的一个包目录：<宿主根>/node_modules/.pnpm/<名字>@<版本>_<标记>/node_modules/<名字>。 */
function pnpmPackageDir(harnessRoot: string, name: string, version: string, tag: string): string {
  const dir = join(harnessRoot, 'node_modules', '.pnpm', `${name.replace('/', '+')}@${version}_${tag}`, 'node_modules', ...name.split('/'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, type: 'module', main: 'index.js' }));
  writeFileSync(join(dir, 'index.js'), `export const marker = ${JSON.stringify(`${name}@${version}`)};\n`);
  return dir;
}

interface HarnessOptions {
  /** 宿主提供的宿主依赖及其版本（缺省用宿主实际提供的那几份）。 */
  peers?: Record<string, string>;
  /** 额外放一份同名的不同实例（真实冲突）。 */
  conflictingPeer?: { name: string; version: string };
  /** 平铺别名：与 pnpm 路径指向同一 realpath，不算冲突。 */
  flatAlias?: string;
}

/** 造一个 pnpm 布局的宿主：dsh 是宿主 CLI，同级目录里放着它真正在用的依赖。 */
function writeHarness(harnessRoot: string, options: HarnessOptions = {}): void {
  const store = join(harnessRoot, 'node_modules');
  const peers = options.peers ?? HOST_PROVIDED;
  const hostDir = pnpmPackageDir(harnessRoot, '@deepseek-ai/dsh', HOST_VERSION, 'host');
  const siblingDir = join(hostDir, '..');
  for (const [name, version] of Object.entries(peers)) {
    const peerDir = pnpmPackageDir(harnessRoot, name, version, 'peer');
    symlinkSync(relative(siblingDir, peerDir), join(siblingDir, name.split('/').at(-1)!));
  }
  if (options.conflictingPeer) {
    // 同一份依赖在依赖树里的第二份实例：宿主解析到的是兄弟目录那一份，
    // 这一份只有从依赖树扫描才看得见，两者 realpath 不同即构成冲突。
    pnpmPackageDir(harnessRoot, options.conflictingPeer.name, options.conflictingPeer.version, 'other');
  }
  // 宿主自己的直接依赖入口。
  mkdirSync(join(store, '@deepseek-ai'), { recursive: true });
  symlinkSync(relative(join(store, '@deepseek-ai'), hostDir), join(store, '@deepseek-ai', 'dsh'));
  if (options.flatAlias) {
    const peerDir = pnpmPackageDir(harnessRoot, options.flatAlias, peers[options.flatAlias], 'peer');
    symlinkSync(relative(join(store, '@deepseek-ai'), peerDir), join(store, ...options.flatAlias.split('/')));
  }
}

/**
 * 造一个候选安装件。assets.json 不带组件：prepare() 在浏览器之前就会失败，
 * 预检阶段的判定因此可以在不联网、不下载大文件的前提下观察到。
 */
function writeCandidate(root: string, peers: Record<string, string>): { candidate: string; identity: string } {
  const candidate = join(root, 'candidate');
  mkdirSync(join(candidate, 'plugin'), { recursive: true });
  mkdirSync(join(candidate, 'vendor', 'collector'), { recursive: true });
  copyFileSync(INSTALLER, join(candidate, 'install.mjs'));
  writeFileSync(join(candidate, 'plugin', 'package.json'), JSON.stringify({ name: 'dsh-livestream', version: '0.0.1', peerDependencies: peers }));
  writeFileSync(join(candidate, 'vendor', 'collector', 'entry'), 'collector');
  writeFileSync(join(candidate, 'assets.json'), JSON.stringify({ schemaVersion: 1, candidateId: 'dsh-livestream-workbench', contract: 'workbench-1', components: [] }));
  const names = ['install.mjs', 'assets.json', 'plugin/package.json', 'vendor/collector/entry'];
  const files = Object.fromEntries(names.map((name) => [name, digest(readFileSync(join(candidate, name)))]));
  const contents = JSON.stringify({ schemaVersion: 1, files });
  writeFileSync(join(candidate, 'contents-manifest.json'), contents);
  return { candidate, identity: digest(Buffer.from(contents)) };
}

function install(candidate: string, harnessRoot: string, cacheDir: string) {
  return run(process.execPath, [join(candidate, 'install.mjs'), '--harness-root', harnessRoot, '--profile', 'web', '--cache-dir', cacheDir]);
}

it('宿主没有提供插件声明的依赖时明确失败，且不留工作台目录与缓存', async () => {
  const root = physicalRoot('dsh-peer-missing-');
  try {
    const { candidate } = writeCandidate(root, PEERS);
    const harnessRoot = join(root, 'harness');
    mkdirSync(harnessRoot, { recursive: true });
    writeHarness(harnessRoot, { peers: { '@deepseek-ai/dsh-agent': HOST_VERSION } });
    await expect(install(candidate, harnessRoot, join(root, 'cache'))).rejects.toThrow(/宿主没有提供插件声明的依赖 @deepseek-ai\/dsh-tools/);
    expect(existsSync(join(harnessRoot, 'workbench'))).toBe(false);
    expect(existsSync(join(root, 'cache'))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('宿主提供的预发布版本与插件声明不一致时拒绝准入', async () => {
  const root = physicalRoot('dsh-peer-prerelease-');
  try {
    const { candidate } = writeCandidate(root, PEERS);
    const harnessRoot = join(root, 'harness');
    mkdirSync(harnessRoot, { recursive: true });
    // 0.2.2-rc.2 与声明的 0.2.2-rc.1 不是同一版本：按 semver 口径不满足。
    writeHarness(harnessRoot, { peers: { ...HOST_PROVIDED, '@deepseek-ai/dsh-tools': '0.2.2-rc.2' } });
    await expect(install(candidate, harnessRoot, join(root, 'cache'))).rejects.toThrow(/宿主提供的 @deepseek-ai\/dsh-tools@0\.2\.2-rc\.2 不满足插件声明的 0\.2\.2-rc\.1/);
    expect(existsSync(join(harnessRoot, 'workbench'))).toBe(false);
    expect(existsSync(join(root, 'cache'))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('同一实例的多个入口不算冲突：平铺别名与 pnpm 路径指向同一 realpath', async () => {
  const root = physicalRoot('dsh-peer-alias-');
  try {
    const { candidate } = writeCandidate(root, PEERS);
    const harnessRoot = join(root, 'harness');
    mkdirSync(harnessRoot, { recursive: true });
    writeHarness(harnessRoot, { flatAlias: '@deepseek-ai/dsh-tools' });
    // 冲突误报会在预检阶段就失败；走到 prepare 的清单错误说明预检已经通过。
    await expect(install(candidate, harnessRoot, join(root, 'cache'))).rejects.toThrow(/清单里没有 browser/);
    expect(existsSync(join(harnessRoot, 'workbench', 'versions'))).toBe(true);
    expect(readdirSync(join(harnessRoot, 'workbench', 'versions'))).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('宿主依赖树里有两个不同实例时明确报冲突', async () => {
  const root = physicalRoot('dsh-peer-conflict-');
  try {
    const { candidate } = writeCandidate(root, PEERS);
    const harnessRoot = join(root, 'harness');
    mkdirSync(harnessRoot, { recursive: true });
    writeHarness(harnessRoot, { conflictingPeer: { name: '@deepseek-ai/dsh-tools', version: HOST_VERSION } });
    await expect(install(candidate, harnessRoot, join(root, 'cache'))).rejects.toThrow(/无法确定宿主正在用的那一份/);
    expect(existsSync(join(root, 'cache'))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('挂载点上已有非安装器创建的内容时拒绝删除并保留原样', async () => {
  const root = physicalRoot('dsh-peer-keep-');
  try {
    const { candidate, identity } = writeCandidate(root, PEERS);
    const harnessRoot = join(root, 'harness');
    const base = join(harnessRoot, 'workbench');
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, '.publication-owner'), 'workbench-publication-v1\n');
    const mount = join(base, 'versions', identity, 'node_modules', '@deepseek-ai', 'dsh-agent');
    mkdirSync(mount, { recursive: true });
    writeFileSync(join(mount, 'keep.txt'), 'keep');
    writeHarness(harnessRoot);
    await expect(install(candidate, harnessRoot, join(root, 'cache'))).rejects.toThrow(/宿主依赖挂载点已有非本安装器创建的内容/);
    expect(readFileSync(join(mount, 'keep.txt'), 'utf8')).toBe('keep');
    expect(lstatSync(mount).isDirectory()).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('插件声明的宿主依赖（含私有登记用到的十项）都由安装器预检通过', async () => {
  const root = physicalRoot('dsh-peer-registration-');
  try {
    const manifest = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
    const peers = manifest.peerDependencies as Record<string, string>;
    // 宿主提供的版本要满足声明范围：SDK 包按声明的固定版本，schemastery 取宿主在用的那一份。
    const provided = Object.fromEntries(Object.entries(peers).map(([name, range]) => [name, range.startsWith('^') ? '3.19.0' : range]));
    const { candidate } = writeCandidate(root, peers);
    const harnessRoot = join(root, 'harness');
    mkdirSync(harnessRoot, { recursive: true });
    writeHarness(harnessRoot, { peers: provided });
    // 预检通过才会走到 prepare 的清单错误：每一项声明都解析到了宿主正在用的那一份。
    await expect(install(candidate, harnessRoot, join(root, 'cache'))).rejects.toThrow(/清单里没有 browser/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
