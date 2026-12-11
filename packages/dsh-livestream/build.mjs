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
import {
  lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { removePreviousOutput } from './build-output.mjs';
import { assertHostImportsDeclared, assertLiteralDynamicSpecifiers } from './build-host-imports.mjs';
import { rewriteSourceMaps } from './build-sourcemap.mjs';
import { validatePolicy, validatePublicPolicy } from './release/workbench/registration-variant.mjs';

const args = process.argv.slice(2);
const webOnly = args.length === 1 && args[0] === '--client';
const privateTrial = args.length === 2 && args[0] === '--private-trial-policy-file' && Boolean(args[1]);
if (args.length && !webOnly && !privateTrial) throw new Error('invalid build arguments');
const outDir = process.env.DSH_LIVESTREAM_BUILD_OUT ?? 'lib';

const outputRoot = path.resolve(outDir);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const policySource = path.resolve('src/publicChat/httpHelper/registration_policy.json');
const publicPolicy = await readFile(policySource);
validatePublicPolicy(publicPolicy); // Before any output is removed or written.
let policyBytes = publicPolicy;
if (privateTrial) {
  if (!path.isAbsolute(args[1]) || path.resolve(args[1]) !== args[1] || await realpath(args[1]) !== args[1]) throw new Error('invalid policy path');
  if (!process.env.DSH_LIVESTREAM_BUILD_OUT || !path.isAbsolute(outDir) || path.resolve(outDir) !== outDir || await realpath(path.dirname(outDir)) !== path.dirname(outDir)) throw new Error('private build requires new absolute output');
  const parent = await lstat(path.dirname(outDir));
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o077) !== 0) throw new Error('private output parent is not protected');
  try { await lstat(outDir); throw new Error('private output already exists'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  policyBytes = await readPublicChatAsset(args[1]);
  validatePolicy(policyBytes, true);
} else if (webOnly) {
  try { await lstat(path.join(outputRoot, 'private-trial')); throw new Error('cannot rebuild a private lib with --client'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
const policyPlugin = {
  name: 'registration-policy',
  setup(builder) {
    builder.onLoad({ filter: /registration_policy\.json$/ }, async (args) => {
      if (args.path !== policySource) return;
      return { contents: policyBytes, loader: 'json' };
    });
  },
};

// Fixed v2 host closure.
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
    target: 'node20', packages: 'external', logLevel: 'silent', plugins: [policyPlugin],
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
    plugins: [policyPlugin],
    metafile: true,
    outdir: outDir,
    splitting: true,
    chunkNames: 'chunks/[name]-[hash]',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: true,
    // esbuild's source-section comments can include the build machine's path.
    // Generate compact whitespace and matching source maps without those comments.
    minifyWhitespace: true,
    // ws 的可选原生加速包：没有就用纯 JS。
    external: ['@deepseek-ai/*', 'bufferutil', 'utf-8-validate'],
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  });
  if (privateTrial) publicChatAssets.set('httpHelper/registration_policy.json', policyBytes);
  await installPublicChatAssets(hostBuild.metafile, publicChatAssets);
  // esbuild 的 source map 里的 sources 是相对 map 所在目录的路径；隔离构建把产物写到
  // 源码树之外时，这条路径会跳出构建目录再折回构建机的绝对目录。这里按插件包根
  // 重算成可分发标识（src/... 与 node_modules/...），产物里不再带构建机路径。
  await rewriteSourceMaps({ outDir, packageRoot: path.dirname(fileURLToPath(import.meta.url)) });
  await assertHostImportsDeclared(outDir, JSON.parse(await readFile(path.join(process.cwd(), 'package.json'), 'utf8')));
  await assertLiteralDynamicSpecifiers(path.join(process.cwd(), 'src'));
  await build({
    plugins: [policyPlugin],
    entryPoints: ['src/dsh/workbenchServiceProcess.ts'],
    outfile: `${outDir}/workbench-launcher.js`, bundle: true, platform: 'node',
    format: 'esm', target: 'node22',
  });
}

await build({
  plugins: [policyPlugin],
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
  plugins: [policyPlugin],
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
