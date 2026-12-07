// 构建：
//   宿主端 → Node ESM（lib/index.js、lib/agent.js，共用的代码拆进 lib/chunks/，两个入口拿到同一份运行时）
//   控制台 → DSH 的动态 client 模块（lib/client.js；React 由 DSH 网页外壳提供，不打进包里）
//   舞台页 → 独立的浏览器脚本（lib/stage.js，React 打进去；OBS 的浏览器源直接打开）
// --client：只重建控制台和舞台页。注意 DSH 会把控制台代码缓存在内存里，要重启 DSH 才生效
// DSH_LIVESTREAM_BUILD_OUT=<dir>：把产物写进指定目录（FEAT-DSH-004 测试用隔离输出，
// 保留默认 lib/ 的原有行为：不带该变量时仍然先删除 lib/ 再重建）。
import { build } from 'esbuild';
import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { builtinModules } from 'node:module';
import {
  lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { removePreviousOutput } from './build-output.mjs';
import { rewriteSourceMaps } from './build-sourcemap.mjs';

const webOnly = process.argv.includes('--client');
const outDir = process.env.DSH_LIVESTREAM_BUILD_OUT ?? 'lib';

const outputRoot = path.resolve(outDir);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Fixed v2 store host closure.
// Copy as a unit: instance-coordination resolves its validation worker relative
// to import.meta.url, and the worker in turn imports the validation module.
const storeHostFiles = {
  'instance-coordination.mjs': '1fd3b7944b8cab7f6535512574cc1bbd778aa3e2e87deb15c10d2211bb34fb0e',
  'coordination-error.mjs': '175a86b8bc8cc1ca5a8c5d0d036fe9791ee7eafe61bbfe29e0d6abb009814767',
  'deployment-validation.mjs': '667a7cc09adf75dd0677de594bd73bf8646305a390f47f9cecd0bb3505eca06e',
  'deployment-validation-worker.mjs': '6fe9ceca56085a032b6cd69ad638dfae69f970dd37410109d7bb30bea44f2986',
};

// These files are the fixed sender entry's local source closure and its build support.
// Keeping the original layout lets the verified loader check actual packaged bytes.
const publicChatFiles = [
  'agentReplyTool.ts', 'binding.ts', 'controller.ts', 'eventRef.ts',
  'frozenControl.ts', 'frozenControlEvidence.ts', 'frozenController.ts',
  'frozenGrant.ts', 'frozenJournal.ts', 'frozenRecovery.ts',
  'frozenSenderRuntime.ts', 'grantAuthority.ts', 'grantManager.ts',
  'helperLauncher.ts', 'helperProtocol.ts', 'httpResponse.ts', 'identity.ts',
  'inputBinding.ts', 'operations.ts', 'protocol.ts', 'rawProof.ts',
  'rawSenderSession.ts', 'recoveryFacts.ts', 'recoveryProtocol.ts',
  'registrationPolicy.ts', 'httpHelper/registration_policy.json',
  'roomBinding.ts', 'senderClient.ts', 'senderService.ts', 'textPolicy.ts',
  'dyhub/sender_entry.mjs', 'dyhub/build_raw.mjs', 'dyhub/prepare_raw.py',
  'dyhub/raw-only.patch', 'dyhub/verified_sender_loader.mjs', 'dyhub/prepare_session_deployment.mjs',
];

async function readPublicChatAsset(file) {
  if (await realpath(file) !== file) throw new Error('public chat asset path is not canonical');
  const original = await lstat(file);
  if (!original.isFile()) throw new Error('public chat asset is not a regular file');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.uid !== process.getuid?.() || before.nlink !== 1 ||
        (before.mode & 0o022) !== 0 || before.dev !== original.dev || before.ino !== original.ino) {
      throw new Error('public chat asset identity is invalid');
    }
    const bytes = await handle.readFile();
    const after = await handle.stat();
    const current = await lstat(file);
    if (bytes.length !== before.size || before.dev !== after.dev || before.ino !== after.ino ||
        before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
        current.dev !== before.dev || current.ino !== before.ino) {
      throw new Error('public chat asset changed during read');
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

async function verifyPublicChatClosure(assets) {
  const graph = await build({
    entryPoints: ['src/publicChat/dyhub/sender_entry.mjs'],
    bundle: true, write: false, metafile: true, platform: 'node', format: 'esm',
    target: 'node20', packages: 'external', logLevel: 'silent',
  });
  const sourceRoot = path.resolve('src/publicChat');
  const actual = Object.keys(graph.metafile.inputs).map((name) => {
    const relative = path.relative(sourceRoot, path.resolve(name));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('unexpected sender source outside public chat');
    }
    return relative.split(path.sep).join('/');
  }).sort();
  const support = new Set(['dyhub/build_raw.mjs', 'dyhub/prepare_raw.py',
    'dyhub/raw-only.patch', 'dyhub/verified_sender_loader.mjs', 'dyhub/prepare_session_deployment.mjs']);
  const expected = publicChatFiles.filter((name) => !support.has(name)).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error('public chat source closure changed');
  }
  for (const [name, bytes] of assets) {
    const current = await readPublicChatAsset(path.join(sourceRoot, name));
    if (digest(current) !== digest(bytes)) throw new Error('public chat asset changed during build preparation');
  }
}

async function installPublicChatAssets(metafile, assets) {
  const entries = Object.entries(metafile.outputs).filter(([, output]) =>
    output.entryPoint === 'src/publicChat/trustedSender.ts');
  if (entries.length !== 1) throw new Error('trusted sender build output is missing or ambiguous');
  const chunkFile = path.resolve(entries[0][0]);
  const chunkRoot = path.dirname(chunkFile);
  const relative = path.relative(outputRoot, chunkRoot);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) ||
      await realpath(chunkRoot) !== chunkRoot) {
    throw new Error('trusted sender output root is invalid');
  }
  const chunkStat = await lstat(chunkRoot);
  if (!chunkStat.isDirectory() || chunkStat.isSymbolicLink() || chunkStat.uid !== process.getuid?.()) {
    throw new Error('trusted sender output directory is invalid');
  }
  const temporary = path.join(path.dirname(chunkRoot), `.public-chat-${randomUUID()}`);
  await rename(chunkRoot, temporary);
  let installed = false;
  try {
    for (const [name, bytes] of assets) {
      const target = path.join(temporary, name);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, bytes, { flag: 'wx', mode: 0o600 });
      const copied = await readPublicChatAsset(target);
      if (digest(copied) !== digest(bytes)) throw new Error('public chat asset copy mismatch');
    }
    await rename(temporary, chunkRoot);
    installed = true;
    console.log(`public-chat-assets=${chunkRoot}`);
  } finally {
    if (!installed) {
      // The directory is this build's new output, never an installed or shared asset.
      await rm(temporary, { recursive: true, force: true });
    }
  }
}

/**
 * 宿主端产物里不得留下没声明的宿主包。
 *
 * 正式安装是复制安装：安装件落到版本目录后没有包管理器补依赖，
 * 产物里写着的宿主包在安装件里解析不到——预设挂着的 agent 入口就起不来，
 * 宿主把预设标成 broken，原生会话创建随之失败。宿主提供的包必须写进
 * peerDependencies，由安装器按包管理器的做法把宿主正在用的那份挂回安装件。
 *
 * 检查范围（如实）：
 * - 只看宿主端产物的 .js 里的静态 import 说明符（`import ... from` 与
 *   动态 `import(...)`）；控制台与舞台页是浏览器产物（React 由宿主外壳
 *   提供），不在范围内。
 * - 只查“有没有声明”，不查宿主是否真的提供、声明范围是否被满足：
 *   那两件事由安装器在目标宿主上判定（见 release/workbench/install.mjs）。
 * - 逐字拷贝的固定发件入口（lib/chunks/dyhub/sender_entry.mjs，.mjs）
 *   不在本检查范围内，它依赖的第三方包也不随安装件分发。
 */
async function assertHostImportsDeclared(outDir) {
  const manifest = JSON.parse(await readFile(path.join(process.cwd(), 'package.json'), 'utf8'));
  const declared = new Set(Object.keys(manifest.peerDependencies ?? {}));
  const browserEntries = new Set(['client.js', 'stage.js']);
  const specifiers = new Set();
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { await walk(full); continue; }
      if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
      if (browserEntries.has(entry.name)) continue;
      const source = await readFile(full, 'utf8');
      for (const match of source.matchAll(/(?:^|[\s;])import\s[^'"]*from\s*['"]([^'"]+)['"]/g)) specifiers.add(match[1]);
      for (const match of source.matchAll(/(?:^|[\s;(])import\s*['"]([^'"]+)['"]/g)) specifiers.add(match[1]);
    }
  };
  await walk(path.resolve(outDir));
  const packageOf = (specifier) => specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
  const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
  const missing = [...specifiers]
    .filter((specifier) => !specifier.startsWith('.') && !builtins.has(specifier))
    .map((specifier) => packageOf(specifier))
    .filter((name) => !declared.has(name));
  if (missing.length) {
    throw new Error(`宿主端产物引用了未声明的宿主包：${[...new Set(missing)].join('、')}；请写进 package.json 的 peerDependencies，由安装器挂回安装件`);
  }
}

let publicChatAssets;
if (!webOnly) {  // Validate the complete input before touching an existing output.
  const storeHostAssets = new Map();
  for (const [name, expected] of Object.entries(storeHostFiles)) {
    const bytes = await readFile(path.resolve('src/store-host', name));
    if (digest(bytes) !== expected) throw new Error(`store host asset mismatch: ${name}`);
    storeHostAssets.set(name, bytes);
  }
  publicChatAssets = new Map();
  for (const name of publicChatFiles) {
    publicChatAssets.set(name, await readPublicChatAsset(path.resolve('src/publicChat', name)));
  }
  await verifyPublicChatClosure(publicChatAssets);
  await removePreviousOutput(outputRoot);
  await mkdir(outDir, { recursive: true });
  await mkdir(path.join(outputRoot, 'store-host'), { recursive: true });
  for (const [name, bytes] of storeHostAssets) {
    await writeFile(path.join(outputRoot, 'store-host', name), bytes, { flag: 'wx' });
  }
  const hostBuild = await build({
    entryPoints: { index: 'src/dsh/index.ts', agent: 'src/dsh/agent.ts' },
    metafile: true,
    outdir: outDir,
    splitting: true,
    chunkNames: 'chunks/[name]-[hash]',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: true,
    // ws 的可选原生加速包：没有就用纯 JS。
    external: ['@deepseek-ai/*', 'bufferutil', 'utf-8-validate'],
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  });
  await installPublicChatAssets(hostBuild.metafile, publicChatAssets);
  // esbuild 的 source map 里的 sources 是相对 map 所在目录的路径；隔离构建把产物写到
  // 源码树之外时，这条路径会跳出构建目录再折回构建机的绝对目录。这里按插件包根
  // 重算成可分发标识（src/... 与 node_modules/...），产物里不再带构建机路径。
  await rewriteSourceMaps({ outDir, packageRoot: path.dirname(fileURLToPath(import.meta.url)) });
  await assertHostImportsDeclared(outDir);
  await build({
    entryPoints: ['src/dsh/workbenchServiceProcess.ts'],
    outfile: `${outDir}/workbench-launcher.js`, bundle: true, platform: 'node',
    format: 'esm', target: 'node22',
  });
}

await build({
  entryPoints: ['src/console/client.tsx'],
  outfile: `${outDir}/client.js`,
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime'],
  minify: true,
  banner: { js: 'window.__ModuleLoader__.load({id:"dsh-livestream",factory:(require)=>{var module={exports:{}};var exports=module.exports;' },
  footer: { js: 'return module.exports;}});' },
  define: { 'process.env.NODE_ENV': '"production"' },
});

await build({
  entryPoints: ['src/stage/main.tsx'],
  outfile: `${outDir}/stage.js`,
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  jsx: 'automatic',
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
});


console.log(webOnly ? 'built lib/client.js and lib/stage.js' : 'built lib/index.js, lib/agent.js, lib/client.js and lib/stage.js');
