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
  lstat, mkdir, open, realpath, rename, rm, writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { removePreviousOutput } from './build-output.mjs';

const webOnly = process.argv.includes('--client');
const outDir = process.env.DSH_LIVESTREAM_BUILD_OUT ?? 'lib';

const outputRoot = path.resolve(outDir);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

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

let publicChatAssets;
if (!webOnly) {
  // Validate the complete input before touching an existing output.
  publicChatAssets = new Map();
  for (const name of publicChatFiles) {
    publicChatAssets.set(name, await readPublicChatAsset(path.resolve('src/publicChat', name)));
  }
  await verifyPublicChatClosure(publicChatAssets);
  await removePreviousOutput(outputRoot);
  await mkdir(outDir, { recursive: true });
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
