import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertPublicArchive, assertPublicPluginRoot, readPrivateUrl, validatePublicPolicy } from '../../../packages/dsh-livestream/release/workbench/registration-variant.mjs';

const source = new URL('../../../packages/dsh-livestream/src/publicChat/httpHelper/registration_policy.json', import.meta.url);

test('public policy enforces exactly the five fixed fields', async () => {
  const policy = JSON.parse(await readFile(source));
  validatePublicPolicy(Buffer.from(JSON.stringify(policy)));
  assert.throws(() => validatePublicPolicy(Buffer.from('{"version":1,"version":1,"id":"fixed-registration-link-v1","shareUrl":"","prefix":"报名/登记请自愿填写：","cooldownMs":60000}')));
  for (const change of [{shareUrl:'https://example.org/'}, {cooldownMs:1}, {extra:true}]) {
    assert.throws(() => validatePublicPolicy(Buffer.from(JSON.stringify({...policy, ...change}))));
  }
});

test('public root and archive independently reject nonempty policy and private marker', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'registration-variant-test-'));
  try {
    const root = join(temp, 'plugin');
    const policyFile = join(root, 'lib/chunks/httpHelper/registration_policy.json');
    await mkdir(join(root, 'lib/chunks/httpHelper'), { recursive:true });
    const policy = JSON.parse(await readFile(source));
    const archive = join(temp, 'candidate.tar.gz');
    async function check(pass) {
      await rm(archive, {force:true});
      execFileSync('/usr/bin/tar', ['-czf', archive, '-C', temp, 'plugin']);
      if (pass) { await assertPublicPluginRoot(root); await assertPublicArchive(archive); }
      else { await assert.rejects(assertPublicPluginRoot(root)); await assert.rejects(assertPublicArchive(archive)); }
    }
    await writeFile(policyFile, JSON.stringify(policy));
    await check(true);
    await writeFile(policyFile, JSON.stringify({...policy, shareUrl:'https://example.org/'}));
    await check(false);
    await writeFile(policyFile, JSON.stringify(policy));
    await mkdir(join(root, 'lib/private-trial'));
    await writeFile(join(root, 'lib/private-trial/variant.json'), '{}');
    await check(false);
  } finally { await rm(temp, {recursive:true, force:true}); }
});

test('private input requires an owned, single-link, protected UTF-8 HTTPS file', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'registration-input-')));
  try {
    const input = join(dir, 'input');
    await writeFile(input, 'https://example.org/a\n', {mode:0o600});
    assert.equal(await readPrivateUrl(input), 'https://example.org/a');
    await chmod(input, 0o644); await assert.rejects(readPrivateUrl(input)); await chmod(input, 0o600);
    await link(input, join(dir, 'hard')); await assert.rejects(readPrivateUrl(input)); await rm(join(dir, 'hard'));
    await symlink(input, join(dir, 'sym')); await assert.rejects(readPrivateUrl(join(dir, 'sym')));
    for (const invalid of ['http://example.org/', 'https://a:b@example.org/', 'https://bad..example/', 'https://example.org/a\nmore', 'https://example.org/ a']) {
      await writeFile(input, invalid); await assert.rejects(readPrivateUrl(input));
    }
    await writeFile(input, Buffer.from([0xc3, 0x28])); await assert.rejects(readPrivateUrl(input));
  } finally { await rm(dir, {recursive:true, force:true}); }
});

test('public archive rejects duplicate and nonregular policy members', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'registration-archive-'));
  try {
    const rel = 'plugin/lib/chunks/httpHelper/registration_policy.json';
    await mkdir(join(temp, 'plugin/lib/chunks/httpHelper'), {recursive:true});
    await writeFile(join(temp, rel), await readFile(source));
    const archive = join(temp, 'duplicate.tar.gz');
    execFileSync('/usr/bin/tar', ['-czf', archive, '-C', temp, rel, rel]);
    await assert.rejects(assertPublicArchive(archive));
    await rm(join(temp, rel)); await symlink('/dev/null', join(temp, rel));
    const linked = join(temp, 'linked.tar.gz');
    execFileSync('/usr/bin/tar', ['-czf', linked, '-C', temp, 'plugin']);
    await assert.rejects(assertPublicArchive(linked));
  } finally { await rm(temp, {recursive:true, force:true}); }
});

test('public CLIs reject each private indicator before creating outputs', async () => {
  const { spawnSync } = await import('node:child_process');
  const { archiveIdentity, sha256File } = await import('../lib.mjs');
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'registration-cli-')));
  const repo = new URL('../../../', import.meta.url).pathname;
  const pipeline = join(repo, 'release/pipeline/run-release.mjs');
  const packageCli = join(repo, 'packages/dsh-livestream/release/workbench/package.mjs');
  const promote = join(repo, 'release/pipeline/promote.mjs');
  try {
    const root = join(temp, 'stage/plugin');
    const policyFile = join(root, 'lib/chunks/httpHelper/registration_policy.json');
    await mkdir(join(root, 'lib/chunks/httpHelper'), {recursive:true});
    const policy = JSON.parse(await readFile(source));
    await writeFile(join(temp, 'stage/contents-manifest.json'), '{}');
    const run = (file, args) => spawnSync(process.execPath, [file, ...args], {encoding:'utf8'});
    for (const variant of ['url', 'marker']) {
      await writeFile(policyFile, JSON.stringify({...policy, shareUrl: variant === 'url' ? 'https://example.org/' : ''}));
      if (variant === 'marker') { await mkdir(join(root, 'lib/private-trial')); await writeFile(join(root, 'lib/private-trial/variant.json'), '{}'); }
      const archive = join(temp, `${variant}.tar.gz`);
      execFileSync('/usr/bin/tar', ['-czf', archive, '-C', join(temp, 'stage'), '.']);
      const identity = await archiveIdentity(archive), archiveSha256 = await sha256File(archive);
      const record = {schemaVersion:1, releaseId:'alpha-test', channel:'alpha', candidateId:'test', contract:'test', sourceCommit:'a'.repeat(40), archiveSha256, installIdentity:identity,
        promotion:{gates:['acceptance-evidence','feedback-window','field-evidence'].map(id=>({id,status:'passed',evidence:'evidence'}))}};
      const recordPath = join(temp, `${variant}.json`); await writeFile(recordPath, JSON.stringify(record));
      await writeFile(join(temp, 'evidence'), 'ok');
      const output = join(temp, `${variant}-out`);
      const calls = [
        [pipeline, ['package','--pkg-dir',join(repo,'packages/dsh-livestream'),'--plugin-root',root,'--assets',temp,'--output',`${output}.tar.gz`]],
        [packageCli, ['--root',root,'--assets',temp,'--output',`${output}.tar.gz`]],
        [pipeline, ['deliver','--record',recordPath,'--archive',archive,'--out',output]],
        [pipeline, ['verify-package','--archive',archive,'--expect-identity',identity,'--expect-public']],
        [promote, ['--alpha-record',recordPath,'--alpha-archive',archive,'--stable-out',output]],
        [promote, ['--alpha-record',recordPath,'--alpha-archive',archive,'--stable-out',output,'--execute','--confirm','alpha-test','--registered-record',recordPath]],
      ];
      for (const [file,args] of calls) {
        const result = run(file,args);
        assert.notEqual(result.status, 0, `${variant} ${args[0]}`);
        assert.match(result.stderr, /public registration policy must be empty|private trial marker/, `${variant} ${args[0]}`);
      }
      await assert.rejects(readFile(output));
      await assert.rejects(readFile(`${output}.tar.gz`));
      if (variant === 'marker') await rm(join(root, 'lib/private-trial'), {recursive:true});
    }
  } finally { await rm(temp, {recursive:true, force:true}); }
});

test('private and public build entry points reject invalid flags and protected outputs', async () => {
  const { spawnSync } = await import('node:child_process');
  const repo = new URL('../../../', import.meta.url).pathname;
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'registration-build-')));
  const node = process.execPath;
  try {
    const out = join(temp, 'existing');
    await mkdir(join(out, 'private-trial'), {recursive:true});
    const sentinel = join(out, 'sentinel'); await writeFile(sentinel, 'preserve');
    const built = spawnSync(node, [join(repo, 'packages/dsh-livestream/build.mjs'), '--client'],
      {cwd:join(repo, 'packages/dsh-livestream'), env:{...process.env, DSH_LIVESTREAM_BUILD_OUT:out}, encoding:'utf8'});
    assert.notEqual(built.status, 0); assert.match(built.stderr, /cannot rebuild a private lib/);
    assert.equal(await readFile(sentinel, 'utf8'), 'preserve');
    const release = spawnSync(node, [join(repo,'release/pipeline/run-release.mjs'), 'build', '--source', join(repo,'packages/dsh-livestream'), '--out',out,'--private-trial-policy-file','x'], {encoding:'utf8'});
    assert.notEqual(release.status,0); assert.equal(await readFile(sentinel,'utf8'),'preserve');
  } finally { await rm(temp, {recursive:true, force:true}); }
});

test('public build rejects a changed tracked policy before touching output', async () => {
  const { spawnSync } = await import('node:child_process');
  const repo = new URL('../../../', import.meta.url).pathname;
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'registration-source-')));
  try {
    const sourceDir = join(repo, 'packages/dsh-livestream');
    await mkdir(join(dir, 'release/workbench'), {recursive:true});
    await mkdir(join(dir, 'src/publicChat/httpHelper'), {recursive:true});
    for (const name of ['build.mjs','build-output.mjs','build-host-imports.mjs','build-sourcemap.mjs','release/workbench/registration-variant.mjs']) {
      await copyFile(join(sourceDir, name), join(dir, name));
    }
    await symlink(join(sourceDir,'node_modules'), join(dir,'node_modules'));
    const policy = JSON.parse(await readFile(source)); policy.shareUrl = 'https://example.org/';
    await writeFile(join(dir,'src/publicChat/httpHelper/registration_policy.json'), JSON.stringify(policy));
    const out = join(dir,'existing'); await mkdir(out); await writeFile(join(out,'sentinel'),'preserve');
    const result = spawnSync(process.execPath, ['build.mjs'], {cwd:dir,env:{...process.env,DSH_LIVESTREAM_BUILD_OUT:out},encoding:'utf8'});
    assert.notEqual(result.status,0); assert.match(result.stderr,/public registration policy must be empty/);
    assert.equal(await readFile(join(out,'sentinel'),'utf8'),'preserve');
  } finally { await rm(dir,{recursive:true,force:true}); }
});
