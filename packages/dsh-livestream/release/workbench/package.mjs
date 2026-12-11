/**
 * 打同版安装件（FEAT-018）。
 *
 *   node release/workbench/package.mjs --root <构建产物> --assets <固定资产输入根> --output <candidate.tar.gz>
 *
 * 输入：
 *   --root    已构建的插件目录（含 package.json、lib/、assets/、stage/、cordis.patch.yml、LICENSE）
 *   --assets  经授权取得并固定的白名单输入根：
 *                collector/  构建好的 DyHub（browser 运行闭包）
 *                yovoice/   官方 yovoice CLI 解包目录
 *                yovoice-v0.3.1-ffmpeg-source.tar.gz  官方对应 FFmpeg 源码
 *                engine/    audio.cpp metal 归档
 *   --output  产出的 candidate.tar.gz
 *
 * 产物是一个 tar.gz：install.mjs、assets.json、清单、插件根、采集器闭包与官方 CLI。
 * 不含任何私有文件；采集器闭包不含 third_party/douyin-sign（AGPL）。
 */
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  copyFile, link, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { assertPrivatePluginRoot, assertPublicPluginRoot } from './registration-variant.mjs';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

function parseArgs(argv) {
  const args = { root: '', assets: '', output: '', privateTrial: false };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--private-trial' && !args.privateTrial) args.privateTrial = true;
    else if (key === '--root') args.root = argv[++index] ?? '';
    else if (key === '--assets') args.assets = argv[++index] ?? '';
    else if (key === '--output') args.output = argv[++index] ?? '';
    else throw new Error(`未知参数：${key}`);
  }
  if (!args.root || !args.assets || !args.output || !args.output.endsWith('.tar.gz')) {
    throw new Error('用法：package.mjs --root <插件目录> --assets <固定资产根> --output <candidate.tar.gz>');
  }
  return { root: resolve(args.root), assets: resolve(args.assets), output: resolve(args.output), privateTrial: args.privateTrial };
}

/** node_modules/.bin 里是命令行软链，运行时不依赖它们，不进安装件。 */
const SKIP_DIRECTORIES = new Set(['node_modules/.bin']);

/** 目录树里的每个普通文件（相对路径，POSIX 分隔符）。 */
async function listFiles(root) {
  const out = [];
  const walk = async (dir, prefix) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (SKIP_DIRECTORIES.has(rel)) continue;
      if (entry.isSymbolicLink()) {
        // 软链只在指向树内时保留；指向树外的一律拒绝。
        const target = await readlink(full);
        const resolved = resolve(dir, target);
        if (!resolved.startsWith(`${root}/`)) throw new Error(`不接受指向树外的符号链接：${rel}`);
        continue;
      }
      if (entry.isDirectory()) await walk(full, rel);
      else if (entry.isFile()) out.push(rel);
      else throw new Error(`不接受特殊文件：${rel}`);
    }
  };
  await walk(root, '');
  return out.sort();
}

async function treeDigest(root) {
  const files = await listFiles(root);
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file).update('\0').update(digest(await readFile(join(root, file)))).update('\n');
  }
  return hash.digest('hex');
}

async function copyTree(from, to) {
  for (const rel of await listFiles(from)) {
    const target = join(to, rel);
    await mkdir(dirname(target), { recursive: true });
    // copyFile 保留可执行位：随包的官方 CLI 和采集器要能直接运行。
    await copyFile(join(from, rel), target);
  }
}

/**
 * 采集器的 browser 闭包证明：静态 import 图里不能出现 lightweight 内核，
 * 也不能出现 third_party（AGPL 签名材料）。只有 dynamic import 的 lightweight 分支
 * 被允许，而 browser 模式不会走它。
 */
async function assertBrowserClosure(collectorDir) {
  const dist = join(collectorDir, 'dist');
  if (!await exists(join(dist, 'index.js'))) throw new Error('采集器缺少构建产物 dist/index.js');
  const forbidden = ['third_party', 'lightweightSession'];
  const seen = new Set();
  const visit = async (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = await readFile(file, 'utf8');
    const specs = [...source.matchAll(/from\s+'(\.[^']+)'/g)].map((match) => match[1]);
    for (const spec of specs) {
      if (forbidden.some((word) => spec.includes(word))) {
        throw new Error(`采集器 browser 闭包不应依赖 ${spec}`);
      }
      const next = resolve(dirname(file), spec);
      if (await exists(next)) await visit(next);
    }
  };
  await visit(join(dist, 'index.js'));
}

async function exists(path) {
  try { await stat(path); return true; } catch { return false; }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.privateTrial) await assertPrivatePluginRoot(args.root);
  else await assertPublicPluginRoot(args.root);
  const manifest = JSON.parse(await readFile(join(here, 'assets.json'), 'utf8'));

  const pluginManifest = JSON.parse(await readFile(join(args.root, 'package.json'), 'utf8'));
  if (pluginManifest.name !== 'dsh-livestream') throw new Error('输入目录不是 dsh-livestream 插件');

  const collectorDir = join(args.assets, 'collector');
  const yovoiceDir = join(args.assets, 'yovoice');
  const engineArchive = join(args.assets, 'engine', 'audio-v0.9.1-bin-macos-arm64-metal.tar.gz');
  const voice = manifest.components.find((item) => item.id === 'voice-cli');
  const sourceArchive = join(args.assets, voice.ffmpegSource.fileName);
  if (!await exists(collectorDir)) throw new Error('固定资产根里没有 collector/');
  if (!await exists(yovoiceDir)) throw new Error('固定资产根里没有 yovoice/');
  if (!await exists(engineArchive)) throw new Error('固定资产根里没有 engine/ 归档');
  if (await treeDigest(collectorDir) !== manifest.components.find((item) => item.id === 'collector')?.treeSha256) throw new Error('采集器固定闭包摘要不符');
  if (await treeDigest(yovoiceDir) !== voice.treeSha256) throw new Error('yovoice 固定闭包摘要不符');
  await assertBrowserClosure(collectorDir);

  // 引擎归档按清单摘要核对后才放进安装件。
  const engine = manifest.components.find((item) => item.id === 'voice-engine');
  const engineBytes = await readFile(engineArchive);
  if (digest(engineBytes) !== engine.sha256) throw new Error('引擎归档摘要与清单不符');
  const sourceBytes = await readFile(sourceArchive);
  if (sourceBytes.length !== voice.ffmpegSource.size || digest(sourceBytes) !== voice.ffmpegSource.sha256) throw new Error('FFmpeg 源码归档与清单不符');
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'tools/FFmpeg-LICENSE.txt', 'tools/build.json']) {
    if (!await exists(join(yovoiceDir, file))) throw new Error(`yovoice 缺少许可材料：${file}`);
  }
  if (!await exists(join(collectorDir, 'LICENSE'))) throw new Error('采集器缺少许可材料');

  const staging = await mkdtemp(join(tmpdir(), 'dsh-workbench-package-'));
  try {
    await mkdir(join(staging, 'plugin'), { recursive: true });
    await copyTree(args.root, join(staging, 'plugin'));
    await mkdir(join(staging, 'vendor', 'collector'), { recursive: true });
    await copyTree(collectorDir, join(staging, 'vendor', 'collector'));
    await mkdir(join(staging, 'vendor', 'yovoice'), { recursive: true });
    await copyTree(yovoiceDir, join(staging, 'vendor', 'yovoice'));
    await writeFile(join(staging, 'vendor', 'yovoice', voice.ffmpegSource.fileName), sourceBytes);
    await mkdir(join(staging, 'engine'), { recursive: true });
    await writeFile(join(staging, 'engine', 'audio-v0.9.1-bin-macos-arm64-metal.tar.gz'), engineBytes);
    await writeFile(join(staging, 'assets.json'), JSON.stringify(manifest, null, 2));
    await writeFile(join(staging, 'install.mjs'), await readFile(join(here, 'install.mjs')));
    await writeFile(join(staging, 'NOTICE.md'), [
      '# 第三方组件与许可', '',
      '插件许可：plugin/LICENSE。DyHub 许可：vendor/collector/LICENSE。',
      'yovoice 许可和第三方通知：vendor/yovoice/LICENSE、vendor/yovoice/THIRD_PARTY_NOTICES.md。',
      `FFmpeg 许可、构建配置与对应源码：vendor/yovoice/tools/FFmpeg-LICENSE.txt、vendor/yovoice/tools/build.json、vendor/yovoice/${voice.ffmpegSource.fileName}。`,
      'audio.cpp 许可包含在 engine/audio-v0.9.1-bin-macos-arm64-metal.tar.gz 中。',
      'Google Chrome 和模型按 assets.json 所列来源及条款获取；它们不包含在本安装包内。', '',
    ].join('\n'));

    // The installer checks every packaged byte before touching the destination.
    const contentFiles = await listFiles(staging);
    const contents = Object.fromEntries(await Promise.all(contentFiles.map(async (file) => [
      file, digest(await readFile(join(staging, file))),
    ])));
    await writeFile(join(staging, 'contents-manifest.json'), JSON.stringify({ schemaVersion: 1, files: contents }, null, 2));

    // 成员清单：只允许相对路径，不允许 .. 与绝对路径。
    const members = await listFiles(staging);
    for (const member of members) {
      if (member.startsWith('/') || member.split('/').includes('..')) throw new Error(`非法归档成员：${member}`);
    }

    await mkdir(dirname(args.output), { recursive: true });
    const archiveTemporary = `${args.output}.${randomUUID()}.part`;
    await writeFile(archiveTemporary, '', { flag: 'wx', mode: 0o600 });
    try {
      // macOS bsdtar otherwise adds AppleDouble metadata members, which are not
      // listed by its default -t output and are absent from the file manifest.
      const metadataFlags = process.platform === 'darwin'
        ? ['--no-xattrs', '--no-acls', '--no-fflags', '--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'wheel']
        : ['--no-xattrs', '--no-acls', '--owner=0', '--group=0', '--numeric-owner'];
      await run('tar', [...metadataFlags, '-czf', archiveTemporary, '-C', staging, '.'], {
        env: { ...process.env, COPYFILE_DISABLE: '1' },
      });

      // 出包后再核对一次归档成员，防止打包过程带进别的东西。
      const listed = await run('tar', ['-tzf', archiveTemporary]);
      for (const line of listed.stdout.split('\n')) {
        const name = line.trim().replace(/^\.\//, '').replace(/\/$/, '');
        if (!name || name === '.') continue;
        if (name.startsWith('/') || name.split('/').includes('..')) throw new Error(`归档里有非法成员：${name}`);
        if (members.includes(name)) continue;
        if (!members.some((member) => member.startsWith(`${name}/`))) {
          throw new Error(`归档里有未登记成员：${name}`);
        }
      }

      const manifestPath = join(args.output.replace(/\.tar\.gz$/, ''), 'candidate.manifest.json');
      const payload = {
        schemaVersion: 1,
        candidateId: manifest.candidateId,
        contract: manifest.contract,
        pluginVersion: pluginManifest.version,
        members: members.length,
        files: Object.fromEntries(await Promise.all(members.map(async (member) => [
          member,
          digest(await readFile(join(staging, member))),
        ]))),
      };
      await mkdir(dirname(manifestPath), { recursive: true });
      await writeFile(manifestPath, JSON.stringify(payload, null, 2), { flag: 'wx', mode: 0o600 });
      await link(archiveTemporary, args.output);
      console.log(JSON.stringify({ output: args.output, manifest: manifestPath, members: members.length }));
    } finally {
      await rm(archiveTemporary, { force: true });
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

await main();
