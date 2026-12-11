import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const run = promisify(execFile);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

const INSTALLER = resolve('release/workbench/install.mjs');
const CONTRACT = 'workbench-1';
const CANDIDATE_ID = 'dsh-livestream-workbench';

/** 物理路径的临时根：macOS 的 TMPDIR 是符号链接，会触发安装器自己的 realpath 守卫。 */
function physicalRoot(prefix: string): string {
  return mkdtempSync(join(realpathSync(tmpdir()), prefix));
}

/**
 * 造一个候选安装件。内容清单就是安装身份：版本目录按它落位，current 指向它。
 * variant 只改插件内容，用来造出两个身份不同的版本。
 */
function writeCandidate(candidate: string, variant: string): { candidate: string; identity: string } {
  mkdirSync(join(candidate, 'plugin', 'lib'), { recursive: true });
  mkdirSync(join(candidate, 'vendor', 'collector'), { recursive: true });
  copyFileSync(INSTALLER, join(candidate, 'install.mjs'));
  writeFileSync(join(candidate, 'plugin', 'package.json'), JSON.stringify({ name: 'dsh-livestream', version: '0.0.1' }));
  writeFileSync(join(candidate, 'plugin', 'lib', 'index.js'), `export const variant = ${JSON.stringify(variant)};\n`);
  writeFileSync(join(candidate, 'vendor', 'collector', 'entry'), 'collector');
  writeFileSync(join(candidate, 'assets.json'), JSON.stringify({
    schemaVersion: 1,
    candidateId: CANDIDATE_ID,
    contract: CONTRACT,
    components: [
      { id: 'browser', version: '1', executable: 'Google Chrome.app/Contents/MacOS/Google Chrome', sha256: '0'.repeat(64), size: 1, url: 'http://127.0.0.1:1/missing' },
      { id: 'voice-cli', version: '1', sha256: '0'.repeat(64), size: 1, url: 'http://127.0.0.1:1/missing', fileName: 'model.bin' },
      { id: 'collector', version: '1', sha256: '0'.repeat(64), size: 1, url: 'http://127.0.0.1:1/missing' },
    ],
  }));
  const names = ['install.mjs', 'assets.json', 'plugin/package.json', 'plugin/lib/index.js', 'vendor/collector/entry'];
  const files = Object.fromEntries(names.map((name) => [name, digest(readFileSync(join(candidate, name)))]));
  const contents = JSON.stringify({ schemaVersion: 1, files });
  writeFileSync(join(candidate, 'contents-manifest.json'), contents);
  return { candidate, identity: digest(Buffer.from(contents)) };
}

/**
 * 按候选落一个受管版本目录：发布标记、内容清单和资产清单都按安装器自己的写法绑定，
 * 目录位置也在 versions/<身份> 下。
 */
function writeVersion(base: string, candidate: string, identity: string): string {
  const root = join(base, 'versions', identity);
  mkdirSync(join(root, 'plugin', 'lib'), { recursive: true });
  mkdirSync(join(root, 'vendor', 'collector'), { recursive: true });
  mkdirSync(join(base, 'runtime'), { recursive: true });
  for (const name of ['plugin/package.json', 'plugin/lib/index.js', 'vendor/collector/entry']) {
    copyFileSync(join(candidate, name), join(root, name));
  }
  copyFileSync(join(candidate, 'contents-manifest.json'), join(root, '.contents-manifest.json'));
  copyFileSync(join(candidate, 'assets.json'), join(root, '.assets.json'));
  writeFileSync(join(root, '.publication-ready.json'), JSON.stringify({ identity, browserSha256: '0'.repeat(64), runtimeSha256: '0'.repeat(64) }));
  // 运行清单按安装器的口径写全；浏览器入口不落盘，安装因此停在资产核对这一层。
  writeFileSync(join(root, 'workbench.json'), JSON.stringify({
    schemaVersion: 1,
    root,
    contract: CONTRACT,
    candidateId: CANDIDATE_ID,
    candidateVersion: '0.0.1',
    voice: { cli: 'vendor/collector/entry', dataDir: '../runtime/voice-data', version: '1' },
    collector: { entry: 'vendor/collector/entry', dataDir: '../runtime/collector-data', version: '1' },
    browser: { executable: 'assets/browser/Google Chrome.app/Contents/MacOS/Google Chrome', version: '1' },
  }));
  return root;
}

/**
 * profile：声明稳定入口 workbench/current/plugin，实际链接按 linkTarget 落。
 * 生产上历史 profile 克隆时把版本路径固化成了绝对路径，就是这里的形态。
 */
function writeProfile(harnessRoot: string, base: string, linkTarget: string): string {
  const profile = join(harnessRoot, '.dsh', 'profiles', 'web');
  mkdirSync(join(profile, 'node_modules'), { recursive: true });
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: 'web',
    dependencies: { 'dsh-livestream': `link:${join(base, 'current', 'plugin')}` },
  }));
  const plugin = join(profile, 'node_modules', 'dsh-livestream');
  symlinkSync(linkTarget, plugin);
  return plugin;
}

/** 装一个候选：profile 是 web，缓存根独立。 */
function install(candidate: string, harnessRoot: string, cacheDir: string) {
  return run(process.execPath, [join(candidate, 'install.mjs'), '--harness-root', harnessRoot, '--profile', 'web', '--cache-dir', cacheDir]);
}

interface Layout {
  candidate: string;
  harnessRoot: string;
  base: string;
  identity: string;
  plugin: string;
  modules: string;
}

/** 真实布局：工作台版本目录、current 链接、profile 的插件入口。 */
function writeLayout(root: string, variant: string, linkTarget: (layout: { base: string; identity: string }) => string): Layout {
  const { candidate, identity } = writeCandidate(join(root, 'candidate'), variant);
  const harnessRoot = join(root, 'harness');
  const base = join(harnessRoot, 'workbench');
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, '.publication-owner'), 'workbench-publication-v1\n');
  writeVersion(base, candidate, identity);
  symlinkSync(join('versions', identity), join(base, 'current'));
  mkdirSync(join(harnessRoot, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(harnessRoot, 'node_modules', '.bin', 'dsh'), '#!/bin/sh\nexit 0\n');
  const plugin = writeProfile(harnessRoot, base, linkTarget({ base, identity }));
  return { candidate, harnessRoot, base, identity, plugin, modules: join(harnessRoot, '.dsh', 'profiles', 'web', 'node_modules') };
}

/** 稳定入口的相对文本：pnpm 登记的也是这一形态。 */
function stableText(modules: string, base: string): string {
  return relative(modules, join(base, 'current', 'plugin'));
}

it('活动版本资产核验失败时保留原 profile 链接', async () => {
  const root = physicalRoot('dsh-profile-entry-');
  try {
    const layout = writeLayout(root, 'frozen', ({ base, identity }) => join(base, 'versions', identity, 'plugin'));
    // 归属门放行之后，安装停在版本运行资产的核对上（固定件没有真实浏览器和语音运行时）。
    await expect(install(layout.candidate, layout.harnessRoot, join(root, 'cache'))).rejects.toThrow('旧版入口不可验证');
    expect(readlinkSync(layout.plugin)).toBe(join(layout.base, 'versions', layout.identity, 'plugin'));
    expect(realpathSync(layout.plugin)).toBe(realpathSync(join(layout.base, 'current', 'plugin')));
    expect(realpathSync(layout.plugin)).toBe(join(layout.base, 'versions', layout.identity, 'plugin'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** 两个已就位的合成版本走真实安装器的校验与发布；浏览器只读复用本机签名件，模型是小型测试替身。 */
function writeVerifiedLayout(root: string) {
  const browser = process.env.DSH_TEST_SIGNED_CHROME!;
  const browserVersion = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', join(browser, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
  const browserHash = digest(readFileSync(join(browser, 'Contents/MacOS/Google Chrome')));
  const engineDir = join(root, 'engine-source');
  mkdirSync(engineDir);
  for (const name of ['audiocpp_cli', 'audiocpp_gguf']) writeFileSync(join(engineDir, name), `fixture ${name}`);
  const archive = join(root, 'engine.tar.gz');
  execFileSync('/usr/bin/tar', ['-czf', archive, '-C', engineDir, './audiocpp_cli', './audiocpp_gguf']);
  const model = Buffer.from('synthetic model');
  const harnessRoot = join(root, 'harness');
  const base = join(harnessRoot, 'workbench');
  const voice = join(base, 'runtime', 'voice-data');
  mkdirSync(join(voice, 'models'), { recursive: true });
  mkdirSync(join(voice, 'runtime', 'v1-metal-fixture'), { recursive: true });
  mkdirSync(join(base, 'runtime', 'collector-data'));
  writeFileSync(join(voice, 'models', 'model.bin'), model);
  writeFileSync(join(voice, 'yovoice.db'), 'fixture');
  for (const name of ['audiocpp_cli', 'audiocpp_gguf']) copyFileSync(join(engineDir, name), join(voice, 'runtime', 'v1-metal-fixture', name));
  writeFileSync(join(base, '.publication-owner'), 'workbench-publication-v1\n');

  function version(variant: string) {
    const candidate = join(root, `candidate-${variant}`);
    mkdirSync(join(candidate, 'plugin', 'lib'), { recursive: true });
    mkdirSync(join(candidate, 'vendor', 'collector'), { recursive: true });
    mkdirSync(join(candidate, 'vendor', 'yovoice'), { recursive: true });
    mkdirSync(join(candidate, 'engine'));
    copyFileSync(INSTALLER, join(candidate, 'install.mjs'));
    copyFileSync(archive, join(candidate, 'engine', 'engine.tar.gz'));
    writeFileSync(join(candidate, 'plugin', 'package.json'), JSON.stringify({ name: 'dsh-livestream', version: '0.0.1' }));
    writeFileSync(join(candidate, 'plugin', 'lib', 'index.js'), `export const variant = ${JSON.stringify(variant)};\n`);
    writeFileSync(join(candidate, 'vendor', 'collector', 'entry'), 'fixture collector');
    writeFileSync(join(candidate, 'vendor', 'yovoice', 'yovoice'), `#!/bin/sh\nprintf '%s\n' '{"installed":[{"id":"voxcpm2-q8"}]}'\n`);
    chmodSync(join(candidate, 'vendor', 'yovoice', 'yovoice'), 0o755);
    const assets = {
      schemaVersion: 1, candidateId: CANDIDATE_ID, contract: CONTRACT,
      components: [
        { id: 'browser', version: browserVersion, executable: 'Google Chrome.app/Contents/MacOS/Google Chrome' },
        { id: 'voice-cli', version: '1' }, { id: 'collector', version: '1' },
        { id: 'voice-model', fileName: 'model.bin', sha256: digest(model) },
        { id: 'voice-engine', version: '1', archive: 'engine/engine.tar.gz', sha256: digest(readFileSync(archive)) },
      ],
    };
    writeFileSync(join(candidate, 'assets.json'), JSON.stringify(assets));
    const names = ['install.mjs', 'assets.json', 'engine/engine.tar.gz', 'plugin/package.json', 'plugin/lib/index.js', 'vendor/collector/entry', 'vendor/yovoice/yovoice'];
    const contents = JSON.stringify({ schemaVersion: 1, files: Object.fromEntries(names.map(name => [name, digest(readFileSync(join(candidate, name)))])) });
    writeFileSync(join(candidate, 'contents-manifest.json'), contents);
    const identity = digest(Buffer.from(contents));
    const versionRoot = join(base, 'versions', identity);
    for (const name of names.filter(name => name.startsWith('plugin/') || name.startsWith('vendor/'))) {
      mkdirSync(join(versionRoot, name, '..'), { recursive: true });
      copyFileSync(join(candidate, name), join(versionRoot, name));
    }
    chmodSync(join(versionRoot, 'vendor', 'yovoice', 'yovoice'), 0o755);
    mkdirSync(join(versionRoot, 'assets', 'browser'), { recursive: true });
    symlinkSync(browser, join(versionRoot, 'assets', 'browser', 'Google Chrome.app'));
    mkdirSync(join(versionRoot, '.verified-assets', 'engine'), { recursive: true });
    copyFileSync(archive, join(versionRoot, '.verified-assets', 'engine', 'engine.tar.gz'));
    writeFileSync(join(versionRoot, '.assets.json'), JSON.stringify(assets));
    writeFileSync(join(versionRoot, '.contents-manifest.json'), contents);
    const runtime = JSON.stringify({ schemaVersion: 1, root: versionRoot, contract: CONTRACT, candidateId: CANDIDATE_ID, candidateVersion: '0.0.1',
      voice: { cli: 'vendor/yovoice/yovoice', dataDir: voice, version: '1' },
      collector: { entry: 'vendor/collector/entry', dataDir: join(base, 'runtime', 'collector-data'), version: '1' },
      browser: { executable: 'assets/browser/Google Chrome.app/Contents/MacOS/Google Chrome', version: browserVersion } });
    writeFileSync(join(versionRoot, 'workbench.json'), runtime);
    writeFileSync(join(versionRoot, '.publication-ready.json'), JSON.stringify({ identity, browserSha256: browserHash, runtimeSha256: digest(Buffer.from(runtime)) }));
    return { candidate, identity, versionRoot };
  }
  const old = version('old');
  const next = version('next');
  symlinkSync(join('versions', old.identity), join(base, 'current'));
  mkdirSync(join(harnessRoot, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(harnessRoot, 'node_modules', '.bin', 'dsh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const plugin = writeProfile(harnessRoot, base, join(old.versionRoot, 'plugin'));
  return { harnessRoot, base, old, next, plugin, modules: join(harnessRoot, '.dsh', 'profiles', 'web', 'node_modules') };
}

it.skipIf(!process.env.DSH_TEST_SIGNED_CHROME)('真实安装和回退使旧直链恢复为稳定入口并加载所选版本', async () => {
  const root = physicalRoot('dsh-profile-follow-');
  try {
    const layout = writeVerifiedLayout(root);
    const lockDir = join(layout.harnessRoot, '.dsh', 'workbench-locks');
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    for (const name of ['installation.lock', 'profile-web.lock']) writeFileSync(join(lockDir, name), '', { mode: 0o600 });
    const journal = join(layout.harnessRoot, '.dsh', 'dsh-livestream', 'workbench-journal.json');
    mkdirSync(join(journal, '..'), { recursive: true });
    writeFileSync(journal, JSON.stringify({ schemaVersion: 1, records: [{ schemaVersion: 1, opId: 'a'.repeat(24), kind: 'voice-job', instanceId: null, resourceId: null, state: 'unknown', startedAt: 100, settledAt: null, detail: null }] }), { mode: 0o600 });
    const snapshot = (dir: string): unknown => readdirSync(dir).sort().map(name => {
      const path = join(dir, name);
      const stat = lstatSync(path);
      return [name, stat.mode, stat.mtimeMs, stat.isSymbolicLink() ? readlinkSync(path) : stat.isDirectory() ? snapshot(path) : digest(readFileSync(path))];
    });
    const before = snapshot(layout.harnessRoot);
    for (const args of [['--cache-dir', join(root, 'cache')], ['--rollback']]) {
      await expect(run(process.execPath, [join(layout.next.candidate, 'install.mjs'), '--harness-root', layout.harnessRoot, '--profile', 'web', ...args])).rejects.toThrow('工作台有未决原操作');
      expect(snapshot(layout.harnessRoot)).toEqual(before);
      expect(existsSync(join(root, 'cache'))).toBe(false);
    }
    // 测试台账解除阻塞后，模拟入口恢复后的失败，重试应继续完成安装。
    writeFileSync(journal, JSON.stringify({ schemaVersion: 1, records: [] }));
    const dsh = join(layout.harnessRoot, 'node_modules', '.bin', 'dsh');
    rmSync(dsh);
    await expect(install(layout.next.candidate, layout.harnessRoot, join(root, 'cache'))).rejects.toThrow('Harness 工作区里没有 dsh 命令');
    expect(readlinkSync(layout.plugin)).toBe(stableText(layout.modules, layout.base));
    expect(realpathSync(layout.plugin)).toBe(join(layout.old.versionRoot, 'plugin'));
    writeFileSync(dsh, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const installed = await install(layout.next.candidate, layout.harnessRoot, join(root, 'cache'));
    expect(JSON.parse(installed.stdout).installed).toBe(true);
    expect(readlinkSync(layout.plugin)).toBe(stableText(layout.modules, layout.base));
    expect(readlinkSync(join(layout.base, 'current'))).toBe(join('versions', layout.next.identity));
    expect(readlinkSync(join(layout.base, 'previous'))).toBe(join('versions', layout.old.identity));
    expect(realpathSync(layout.plugin)).toBe(join(layout.next.versionRoot, 'plugin'));
    expect(readFileSync(join(layout.plugin, 'lib', 'index.js'), 'utf8')).toContain('"next"');
    const rollback = await run(process.execPath, [join(layout.next.candidate, 'install.mjs'), '--harness-root', layout.harnessRoot, '--profile', 'web', '--rollback']);
    expect(JSON.parse(rollback.stdout).rolledBack).toBe(true);
    expect(realpathSync(layout.plugin)).toBe(join(layout.old.versionRoot, 'plugin'));
    expect(readFileSync(join(layout.plugin, 'lib', 'index.js'), 'utf8')).toContain('"old"');
    expect(readlinkSync(join(layout.base, 'previous'))).toBe(join('versions', layout.next.identity));
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 120_000);

it('错指拒绝：旧版本、未知路径和工作台外路径都保留原配置', async () => {
  const cases: { name: string; target: (base: string, identity: string, root: string) => string }[] = [
    { name: '旧版本', target: (base) => join(base, 'versions', 'a'.repeat(64), 'plugin') },
    { name: '未知路径', target: (base) => join(base, 'versions', 'f'.repeat(64), 'plugin') },
    { name: '工作台外路径', target: (base, _identity, root) => join(root, 'outside', 'plugin') },
  ];
  for (const [index, testCase] of cases.entries()) {
    const root = physicalRoot(`dsh-profile-wrong-${index}-`);
    try {
      const layout = writeLayout(root, 'frozen', ({ base, identity }) => {
        const target = testCase.target(base, identity, root);
        if (testCase.name === '旧版本') mkdirSync(target, { recursive: true });
        return target;
      });
      const before = {
        link: readlinkSync(layout.plugin),
        current: readlinkSync(join(layout.base, 'current')),
        versions: readdirSync(join(layout.base, 'versions')),
      };
      await expect(install(layout.candidate, layout.harnessRoot, join(root, 'cache'))).rejects.toThrow('profile 实际插件链接归属不匹配');
      expect(readlinkSync(layout.plugin)).toBe(before.link);
      expect(readlinkSync(join(layout.base, 'current'))).toBe(before.current);
      expect(readdirSync(join(layout.base, 'versions')).sort()).toEqual([...before.versions].sort());
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

it('未决语音时零修改：不恢复入口、不换链、不落新版本', async () => {
  const root = physicalRoot('dsh-profile-pending-');
  try {
    const layout = writeLayout(root, 'frozen', ({ base, identity }) => join(base, 'versions', identity, 'plugin'));
    const before = readlinkSync(layout.plugin);
    const journal = join(layout.harnessRoot, '.dsh', 'dsh-livestream', 'workbench-journal.json');
    mkdirSync(join(layout.harnessRoot, '.dsh', 'dsh-livestream'), { recursive: true });
    writeFileSync(journal, JSON.stringify({
      schemaVersion: 1,
      records: [{ schemaVersion: 1, opId: 'a'.repeat(24), kind: 'voice-job', instanceId: null, resourceId: null, state: 'unknown', startedAt: 100, settledAt: null, detail: null }],
    }), { mode: 0o600 });
    await expect(install(layout.candidate, layout.harnessRoot, join(root, 'cache'))).rejects.toThrow('工作台有未决原操作或会话创建，不能切换');
    expect(readlinkSync(layout.plugin)).toBe(before);
    expect(readlinkSync(join(layout.base, 'current'))).toBe(join('versions', layout.identity));
    expect(readdirSync(join(layout.base, 'versions'))).toEqual([layout.identity]);
    expect(existsSync(join(root, 'cache'))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
