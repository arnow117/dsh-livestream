#!/usr/bin/env node
/**
 * promote.mjs 真实 CLI 回归（FEAT-025-T001，含独立评审两项 AC-04 红例）。
 *
 * 同包晋级必须拒绝：检查列表为空、三项流程必需检查（acceptance-evidence、
 * feedback-window、field-evidence）缺失、检查结构畸形、已声明检查项被移除、
 * 已通过检查的证据不可核对（须为相对核对记录目录可解析、可读、非空的常规
 * 文件；技术 byte-identity 复用脚本实算的两级摘要）、执行缺少 --registered-record
 * 原始登记或登记身份不符。完整但 pending 的记录保持 dry-run 可读、执行拒绝。
 *
 * 全部夹具写入本进程专属临时目录并在结束时清理；不触碰任何真实交付、
 * 台账或仓库工作树（测试只 spawn `node promote.mjs` 子进程）。
 */
import { test, before, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import {
  access, chmod, constants, copyFile, link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { archiveIdentity, sha256File } from '../lib.mjs';

const PIPELINE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PROMOTE_CLI = join(PIPELINE_ROOT, 'promote.mjs');
const TAR = '/usr/bin/tar';

const ALPHA_RELEASE_ID = 'alpha-regression-fixture';
const STABLE_RELEASE_ID = 'stable-regression-fixture';

/** 40 位十六进制，仅满足 validateReleaseRecord 的格式检查（合成夹具，非真实提交）。 */
const FAKE_SOURCE_COMMIT = '1234567890abcdef1234567890abcdef12345678';

function gate(id, status, evidence = null) {
  return { id, description: `回归夹具 ${id}`, status, evidence };
}

/** 与真实公开 Alpha 同构：技术身份与验收 passed，两个试用 gate 待定。 */
const PASSED_GATES = [
  gate('byte-identity', 'passed', '实算两级摘要核对（脚本自动执行）'),
  gate('acceptance-evidence', 'passed', 'evidence/acceptance.md'),
  gate('feedback-window', 'passed', 'evidence/feedback.md'),
  gate('field-evidence', 'passed', 'evidence/field.md'),
];

const PENDING_GATES = [
  gate('byte-identity', 'passed', 'release.json 与 SHA256SUMS'),
  gate('acceptance-evidence', 'passed', 'evidence/acceptance.md'),
  gate('feedback-window', 'pending'),
  gate('field-evidence', 'pending'),
];

/** 原始登记附加声明的检查：从核对记录删除它必须被拒绝（防删任意已声明项）。 */
const EXTRA_GATE_ID = 'regression-diff';
const REGISTERED_WITH_EXTRA = [
  ...PENDING_GATES,
  gate(EXTRA_GATE_ID, 'pending'),
];

function alphaRecord({ archiveSha256, installIdentity, gates, sourceCommit = FAKE_SOURCE_COMMIT }) {
  return {
    schemaVersion: 1,
    releaseId: ALPHA_RELEASE_ID,
    channel: 'alpha',
    candidateId: 'dsh-livestream-workbench',
    contract: 'workbench-1',
    sourceCommit,
    archiveSha256,
    installIdentity,
    promotion: { requiresSameBytes: true, gates },
  };
}

function runPromote(args) {
  return spawnSync(process.execPath, [PROMOTE_CLI, ...args], { encoding: 'utf8' });
}

function promoteArgs({ recordPath, archivePath, stableOut, registeredPath, execute = false, confirm }) {
  const args = [
    '--alpha-record', recordPath,
    '--alpha-archive', archivePath,
    '--stable-out', stableOut,
  ];
  if (registeredPath) args.push('--registered-record', registeredPath);
  if (execute) args.push('--execute');
  if (confirm !== undefined) args.push('--confirm', confirm);
  return args;
}

/** 断言目录不存在：拒绝路径不得生成正式交付目录。 */
async function assertAbsent(dir) {
  await assert.rejects(lstat(dir), { code: 'ENOENT' }, `不应生成正式目录：${dir}`);
}

let root;
let recordsDir;
let archiveA;
let archiveB;
let identityA;
let shaA;

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'promote-feat025-t001-'));
  recordsDir = join(root, 'records');
  await mkdir(recordsDir, { recursive: true });

  // 两个合成归档：contents-manifest.json 内容不同 → 归档字节与安装身份都不同。
  const archives = [];
  for (const [name, manifest] of [
    ['alpha-a', { schemaVersion: 1, files: { 'lib/index.js': 'aaaaaaaa' } }],
    ['alpha-b', { schemaVersion: 1, files: { 'lib/index.js': 'bbbbbbbb' } }],
  ]) {
    const stage = join(root, `${name}.stage`);
    await mkdir(stage, { recursive: true });
    await writeFile(join(stage, 'contents-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    await mkdir(join(stage, 'plugin/lib/chunks/httpHelper'), { recursive: true });
    await copyFile(new URL('../../../packages/dsh-livestream/src/publicChat/httpHelper/registration_policy.json', import.meta.url), join(stage, 'plugin/lib/chunks/httpHelper/registration_policy.json'));
    await writeFile(join(stage, 'package.json'), `${JSON.stringify({ name: 'promotion-regression-fixture' })}\n`);
    const archive = join(root, 'archives', `${name}.tar.gz`);
    await mkdir(dirname(archive), { recursive: true });
    const packed = spawnSync(TAR, ['-czf', archive, '-C', stage, '.'], { encoding: 'utf8' });
    assert.equal(packed.status, 0, `合成归档打包失败：${packed.stderr}`);
    archives.push(archive);
  }
  [archiveA, archiveB] = archives;
  shaA = await sha256File(archiveA);
  identityA = await archiveIdentity(archiveA);

  // 可读、非空的证据文件：相对核对记录所在目录（records/）解析。
  const evidenceDir = join(recordsDir, 'evidence');
  await mkdir(join(evidenceDir, 'not-a-file'), { recursive: true });
  await writeFile(join(evidenceDir, 'acceptance.md'), '回归夹具冷装验收记录（非空）\n');
  await writeFile(join(evidenceDir, 'feedback.md'), '回归夹具反馈收口记录（非空）\n');
  await writeFile(join(evidenceDir, 'field.md'), '回归夹具现场验收记录（非空）\n');
  await writeFile(join(evidenceDir, 'empty.md'), '');
  await writeFile(join(evidenceDir, 'not-a-file', 'inner.md'), '目录里可以有文件，但证据不能是目录\n');
});

after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function writeRecord(name, gates, { archiveSha256 = shaA, installIdentity = identityA, sourceCommit, omitPromotion = false } = {}) {
  const recordPath = join(recordsDir, `${name}.json`);
  const body = alphaRecord({ archiveSha256, installIdentity, gates, sourceCommit });
  if (omitPromotion) delete body.promotion;
  await writeFile(recordPath, `${JSON.stringify(body, null, 2)}\n`);
  return recordPath;
}

/** 原始登记副本：与核对记录同版本身份，声明该版原始检查集合。 */
async function writeRegistered(name, gates, { sourceCommit } = {}) {
  return writeRecord(`${name}.registered`, gates, { sourceCommit });
}

test('同包正例：完整已通过记录凭原始登记晋级且两级身份一致', async () => {
  const recordPath = await writeRecord('positive', PASSED_GATES);
  const registeredPath = await writeRegistered('positive', PENDING_GATES);
  const stableOut = join(root, 'out', 'positive');

  const dry = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath }));
  assert.equal(dry.status, 0, `dry-run 应通过：${dry.stderr}`);
  const dryPlan = JSON.parse(dry.stdout);
  assert.equal(dryPlan.mode, 'dry-run');
  assert.deepEqual(dryPlan.pendingGates, []);
  assert.deepEqual(dryPlan.evidenceProblems, []);
  assert.deepEqual(dryPlan.registered.problems, []);
  assert.deepEqual(dryPlan.registered.missingDeclaredGateIds, []);
  assert.equal(dryPlan.byteIdentity.archiveSha256Matched, true);
  assert.equal(dryPlan.byteIdentity.installIdentityMatched, true);
  await assertAbsent(stableOut);

  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.equal(done.status, 0, `execute 应通过：${done.stderr}`);
  const receipt = JSON.parse(done.stdout);
  assert.equal(receipt.promoted, true);
  assert.equal(receipt.stableReleaseId, STABLE_RELEASE_ID);

  const stableRecordPath = join(stableOut, 'release.json');
  const stableRecord = JSON.parse(await readFile(stableRecordPath, 'utf8'));
  assert.equal(stableRecord.channel, 'stable');
  assert.equal(stableRecord.releaseId, STABLE_RELEASE_ID);
  assert.equal(stableRecord.promotedFrom.releaseId, ALPHA_RELEASE_ID);
  assert.equal(stableRecord.promotedFrom.archiveSha256, shaA);
  assert.equal(stableRecord.promotedFrom.installIdentity, identityA);

  const stableArchive = join(stableOut, `${STABLE_RELEASE_ID}.tar.gz`);
  assert.equal(await sha256File(stableArchive), shaA, '晋级后归档字节必须与原 Alpha 一致');
  assert.equal(await archiveIdentity(stableArchive), identityA, '晋级后安装身份必须与原 Alpha 一致');
});

test('空检查列表拒绝且不生成正式目录（dry-run 与 execute 都拒绝）', async () => {
  const recordPath = await writeRecord('empty-gates', []);
  const registeredPath = await writeRegistered('empty-gates', PENDING_GATES);
  const stableOut = join(root, 'out', 'empty-gates');

  const dry = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath }));
  assert.notEqual(dry.status, 0, '空检查列表的 dry-run 不应通过');
  assert.match(dry.stderr, /promotion\.gates/);
  await assertAbsent(stableOut);

  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(done.status, 0, '空检查列表的 execute 不应通过（缺陷回归）');
  assert.match(done.stderr, /promotion\.gates/);
  await assertAbsent(stableOut);
});

test('promotion 字段整体缺失同样拒绝', async () => {
  const recordPath = await writeRecord('no-promotion', [], { omitPromotion: true });
  const registeredPath = await writeRegistered('no-promotion', PENDING_GATES);
  const stableOut = join(root, 'out', 'no-promotion');

  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /promotion\.gates/);
  await assertAbsent(stableOut);
});

test('缺少流程必需检查项（acceptance-evidence / feedback-window / field-evidence）拒绝', async () => {
  const missingBoth = [PASSED_GATES[0]];
  const recordPath = await writeRecord('missing-required', missingBoth);
  const registeredPath = await writeRegistered('missing-required', PENDING_GATES);
  const stableOut = join(root, 'out', 'missing-required');

  const dry = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath }));
  assert.notEqual(dry.status, 0);
  assert.match(dry.stderr, /feedback-window/);
  assert.match(dry.stderr, /field-evidence/);
  assert.match(dry.stderr, /acceptance-evidence/);
  await assertAbsent(stableOut);

  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(done.status, 0);
  await assertAbsent(stableOut);
});

test('评审红例二：删除已声明的 acceptance-evidence 拒绝（公开四项结构）', async () => {
  // 公开 Alpha 的四项结构删去 acceptance-evidence，保留其余三项及有效证据。
  const withoutAcceptance = [
    gate('byte-identity', 'passed', 'release.json 与 SHA256SUMS'),
    gate('feedback-window', 'passed', 'evidence/feedback.md'),
    gate('field-evidence', 'passed', 'evidence/field.md'),
  ];
  const recordPath = await writeRecord('delete-acceptance', withoutAcceptance);
  const registeredPath = await writeRegistered('delete-acceptance', PENDING_GATES);
  const stableOut = join(root, 'out', 'delete-acceptance');

  const dry = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath }));
  assert.notEqual(dry.status, 0, '删除必需检查项后 dry-run 不应通过');
  assert.match(dry.stderr, /acceptance-evidence/);
  await assertAbsent(stableOut);

  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(done.status, 0);
  await assertAbsent(stableOut);
});

test('评审红例二泛化：删除原始登记声明的附加检查拒绝', async () => {
  // 三项必需检查俱在，但原始登记额外声明的检查项被从核对记录移除。
  const recordPath = await writeRecord('delete-declared-extra', PASSED_GATES);
  const registeredPath = await writeRegistered('delete-declared-extra', REGISTERED_WITH_EXTRA);
  const stableOut = join(root, 'out', 'delete-declared-extra');

  const dry = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath }));
  assert.equal(dry.status, 0, '结构完整的记录 dry-run 仍应可读');
  const dryPlan = JSON.parse(dry.stdout);
  assert.deepEqual(dryPlan.registered.missingDeclaredGateIds, [EXTRA_GATE_ID]);
  assert.match(dryPlan.registered.problems.join('\n'), new RegExp(EXTRA_GATE_ID));
  await assertAbsent(stableOut);

  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(done.status, 0, '移除原始声明检查项的 execute 必须拒绝');
  assert.match(done.stderr, new RegExp(EXTRA_GATE_ID));
  await assertAbsent(stableOut);
});

test('必要检查项出现两次（重复 id）拒绝', async () => {
  const duplicated = [
    ...PASSED_GATES,
    gate('feedback-window', 'passed', 'evidence/feedback.md'),
  ];
  const recordPath = await writeRecord('duplicate-id', duplicated);
  const registeredPath = await writeRegistered('duplicate-id', PENDING_GATES);
  const stableOut = join(root, 'out', 'duplicate-id');

  const dry = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath }));
  assert.notEqual(dry.status, 0);
  assert.match(dry.stderr, /重复/);
  await assertAbsent(stableOut);

  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(done.status, 0);
  await assertAbsent(stableOut);
});

test('已通过但证据字段缺失或为空拒绝（结构层）', async () => {
  const noEvidence = PASSED_GATES.map((item) => (
    item.id === 'feedback-window' ? gate('feedback-window', 'passed', null) : item
  ));
  const recordPath = await writeRecord('passed-no-evidence', noEvidence);
  const registeredPath = await writeRegistered('passed-no-evidence', PENDING_GATES);
  const stableOut = join(root, 'out', 'passed-no-evidence');

  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /evidence/);
  await assertAbsent(stableOut);

  const blank = PASSED_GATES.map((item) => (
    item.id === 'field-evidence' ? gate('field-evidence', 'passed', '   ') : item
  ));
  const blankPath = await writeRecord('passed-blank-evidence', blank);
  const blankOut = join(root, 'out', 'passed-blank-evidence');
  const blankRun = runPromote(promoteArgs({ recordPath: blankPath, archivePath: archiveA, stableOut: blankOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(blankRun.status, 0);
  await assertAbsent(blankOut);
});

test('评审红例一：已通过检查的证据指向不存在文件，dry-run 列出具体路径、execute 拒绝', async () => {
  const unreachable = PASSED_GATES.map((item) => {
    if (item.id === 'feedback-window') return gate('feedback-window', 'passed', 'evidence/missing-feedback.md');
    if (item.id === 'field-evidence') return gate('field-evidence', 'passed', 'evidence/missing-field.md');
    return item;
  });
  const recordPath = await writeRecord('unreachable-evidence', unreachable);
  const registeredPath = await writeRegistered('unreachable-evidence', PENDING_GATES);
  const stableOut = join(root, 'out', 'unreachable-evidence');

  const dry = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath }));
  assert.equal(dry.status, 0, '证据缺项的记录 dry-run 应只读列出，不拒绝');
  const dryPlan = JSON.parse(dry.stdout);
  assert.deepEqual(dryPlan.pendingGates, []);
  assert.deepEqual(
    dryPlan.evidenceProblems.map((problem) => problem.id).sort(),
    ['feedback-window', 'field-evidence'],
  );
  const byId = Object.fromEntries(dryPlan.evidenceProblems.map((problem) => [problem.id, problem]));
  assert.equal(byId['feedback-window'].problem, '文件不存在');
  assert.equal(
    byId['feedback-window'].resolvedPath,
    join(recordsDir, 'evidence', 'missing-feedback.md'),
    '证据路径必须按核对记录所在目录解析',
  );
  await assertAbsent(stableOut);

  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(done.status, 0, '证据不可核对的 execute 必须拒绝');
  assert.match(done.stderr, /证据不可核对/);
  assert.match(done.stderr, /feedback-window/);
  await assertAbsent(stableOut);
});

test('证据是空文件或目录不可核对，execute 拒绝', async () => {
  const blankFile = PASSED_GATES.map((item) => (
    item.id === 'feedback-window' ? gate('feedback-window', 'passed', 'evidence/empty.md') : item
  ));
  const recordPath = await writeRecord('empty-evidence-file', blankFile);
  const registeredPath = await writeRegistered('empty-evidence-file', PENDING_GATES);
  const stableOut = join(root, 'out', 'empty-evidence-file');
  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /文件为空/);
  await assertAbsent(stableOut);

  const dirEvidence = PASSED_GATES.map((item) => (
    item.id === 'field-evidence' ? gate('field-evidence', 'passed', 'evidence/not-a-file') : item
  ));
  const dirPath = await writeRecord('dir-evidence', dirEvidence);
  const dirOut = join(root, 'out', 'dir-evidence');
  const dirRun = runPromote(promoteArgs({ recordPath: dirPath, archivePath: archiveA, stableOut: dirOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(dirRun.status, 0);
  assert.match(dirRun.stderr, /不是常规文件/);
  await assertAbsent(dirOut);
});

test('检查项结构畸形（缺 status / 未知 status）拒绝', async () => {
  const noStatus = PASSED_GATES.map((item) => {
    const { status: _status, ...rest } = item;
    return item.id === 'field-evidence' ? rest : item;
  });
  const recordPath = await writeRecord('malformed-status', noStatus);
  const registeredPath = await writeRegistered('malformed-status', PENDING_GATES);
  const stableOut = join(root, 'out', 'malformed-status');
  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /status 必须是/);
  await assertAbsent(stableOut);

  const unknown = PASSED_GATES.map((item) => (
    item.id === 'feedback-window' ? gate('feedback-window', 'validated', 'evidence/feedback.md') : item
  ));
  const unknownPath = await writeRecord('unknown-status', unknown);
  const unknownOut = join(root, 'out', 'unknown-status');
  const unknownRun = runPromote(promoteArgs({ recordPath: unknownPath, archivePath: archiveA, stableOut: unknownOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(unknownRun.status, 0);
  await assertAbsent(unknownOut);
});

test('完整但 pending：dry-run 显示待定项，execute 拒绝且无正式目录', async () => {
  const recordPath = await writeRecord('pending', PENDING_GATES);
  const registeredPath = await writeRegistered('pending', PENDING_GATES);
  const stableOut = join(root, 'out', 'pending');

  const dry = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath }));
  assert.equal(dry.status, 0, `结构完整的 pending 记录 dry-run 应通过：${dry.stderr}`);
  const dryPlan = JSON.parse(dry.stdout);
  assert.deepEqual(dryPlan.pendingGates, ['feedback-window', 'field-evidence']);
  assert.deepEqual(dryPlan.evidenceProblems, []);
  await assertAbsent(stableOut);

  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(done.status, 0, 'pending 记录 execute 必须拒绝');
  await assertAbsent(stableOut);
});

test('无 --registered-record 只能预检，执行明确拒绝', async () => {
  const recordPath = await writeRecord('no-registration', PASSED_GATES);
  const stableOut = join(root, 'out', 'no-registration');

  const dry = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut }));
  assert.equal(dry.status, 0, '无原始登记的 dry-run 预检应通过');
  const dryPlan = JSON.parse(dry.stdout);
  assert.equal(dryPlan.registered, undefined);
  assert.match(dryPlan.nextStep, /--registered-record/);
  await assertAbsent(stableOut);

  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(done.status, 0, '无原始登记的 execute 必须拒绝');
  assert.match(done.stderr, /--registered-record/);
  await assertAbsent(stableOut);
});

test('原始登记身份失配（sourceCommit 不同）dry-run 列出、execute 拒绝', async () => {
  const recordPath = await writeRecord('identity-mismatch', PASSED_GATES);
  const registeredPath = await writeRegistered('identity-mismatch', PENDING_GATES, {
    sourceCommit: 'fedcba0987654321fedcba0987654321fedcba09',
  });
  const stableOut = join(root, 'out', 'identity-mismatch');

  const dry = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath }));
  assert.equal(dry.status, 0, '登记失配的 dry-run 应只读列出');
  const dryPlan = JSON.parse(dry.stdout);
  assert.match(dryPlan.registered.problems.join('\n'), /sourceCommit/);
  await assertAbsent(stableOut);

  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /sourceCommit/);
  await assertAbsent(stableOut);
});

test('确认对象不符拒绝', async () => {
  const recordPath = await writeRecord('confirm-mismatch', PASSED_GATES);
  const registeredPath = await writeRegistered('confirm-mismatch', PENDING_GATES);
  const stableOut = join(root, 'out', 'confirm-mismatch');

  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath, execute: true, confirm: 'alpha-other-release' }));
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /--confirm/);
  await assertAbsent(stableOut);
});

test('归档摘要与记录不符拒绝', async () => {
  const recordPath = await writeRecord('digest-mismatch', PASSED_GATES);
  const registeredPath = await writeRegistered('digest-mismatch', PENDING_GATES);
  const stableOut = join(root, 'out', 'digest-mismatch');

  // dry-run 保持既有口径：只打印两级身份核对结果，不拒绝、不写文件。
  const dry = runPromote(promoteArgs({ recordPath, archivePath: archiveB, stableOut, registeredPath }));
  assert.equal(dry.status, 0, `dry-run 应保持既有信息性输出：${dry.stderr}`);
  const dryPlan = JSON.parse(dry.stdout);
  assert.equal(dryPlan.byteIdentity.archiveSha256Matched, false);
  assert.equal(dryPlan.byteIdentity.installIdentityMatched, false);
  await assertAbsent(stableOut);

  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveB, stableOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /归档字节与 alpha 记录不符/);
  await assertAbsent(stableOut);
});

test('证据文件存在且非空但对有效用户不可读时不可核对', async () => {
  const unreadablePath = join(recordsDir, 'evidence', 'no-read-permission.md');
  await writeFile(unreadablePath, '内容存在但当前有效用户无读取权限\n');
  await chmod(unreadablePath, 0o000);
  // 前置：有效用户确实不可读（root 环境会在此断言失败，而不是假通过）。
  await assert.rejects(access(unreadablePath, constants.R_OK), { code: 'EACCES' });

  const noRead = PASSED_GATES.map((item) => (
    item.id === 'feedback-window' ? gate('feedback-window', 'passed', 'evidence/no-read-permission.md') : item
  ));
  const recordPath = await writeRecord('unreadable-evidence', noRead);
  const registeredPath = await writeRegistered('unreadable-evidence', PENDING_GATES);
  const stableOut = join(root, 'out', 'unreadable-evidence');

  const dry = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath }));
  assert.equal(dry.status, 0, '不可读证据的 dry-run 应只读列出具体问题');
  const dryPlan = JSON.parse(dry.stdout);
  const problem = dryPlan.evidenceProblems.find((entry) => entry.id === 'feedback-window');
  assert.equal(problem?.problem, '文件不可读');
  await assertAbsent(stableOut);

  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(done.status, 0, '不可读证据的 execute 必须拒绝');
  assert.match(done.stderr, /不可读/);
  await assertAbsent(stableOut);
});

test('--registered-record 与核对记录同一文件（含链接）不能作独立原始登记', async () => {
  const recordPath = await writeRecord('same-file', PASSED_GATES);
  const stableOut = join(root, 'out', 'same-file');

  // 符号链接：不同路径，同一底层文件。
  const linkPath = join(recordsDir, 'same-file.link.json');
  await symlink(recordPath, linkPath);
  const dryLink = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath: linkPath }));
  assert.equal(dryLink.status, 0, '同一文件登记的预检应可读并列出明确问题');
  const linkPlan = JSON.parse(dryLink.stdout);
  assert.match(linkPlan.registered.problems.join('\n'), /同一文件/);
  await assertAbsent(stableOut);

  const execLink = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath: linkPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(execLink.status, 0, '同一文件（符号链接）的 execute 必须拒绝');
  assert.match(execLink.stderr, /同一文件/);
  await assertAbsent(stableOut);

  // 硬链接：不同路径，同一 inode。
  const hardPath = join(recordsDir, 'same-file.hard.json');
  await link(recordPath, hardPath);
  const execHard = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath: hardPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(execHard.status, 0, '同一文件（硬链接）的 execute 必须拒绝');
  await assertAbsent(stableOut);

  // 对照：不同文件、相同版本身份的独立登记副本仍正常预检（正例不受影响）。
  const independentPath = join(recordsDir, 'same-file.independent.json');
  await copyFile(recordPath, independentPath);
  const dryCopy = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath: independentPath }));
  assert.equal(dryCopy.status, 0, `不同文件的登记副本应正常预检：${dryCopy.stderr}`);
  assert.deepEqual(JSON.parse(dryCopy.stdout).registered.problems, []);
});

test('核对记录与原始登记在晋级全程零改写', async () => {
  const recordPath = await writeRecord('immutable', PASSED_GATES);
  const registeredPath = await writeRegistered('immutable', PENDING_GATES);
  const stableOut = join(root, 'out', 'immutable');
  const beforeRecord = await readFile(recordPath, 'utf8');
  const beforeRegistered = await readFile(registeredPath, 'utf8');

  const dry = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath }));
  assert.equal(dry.status, 0);
  const done = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.equal(done.status, 0);
  const rejected = runPromote(promoteArgs({ recordPath, archivePath: archiveB, stableOut: join(root, 'out', 'immutable-2'), registeredPath, execute: true, confirm: ALPHA_RELEASE_ID }));
  assert.notEqual(rejected.status, 0);

  assert.equal(await readFile(recordPath, 'utf8'), beforeRecord, '核对记录必须零改写');
  assert.equal(await readFile(registeredPath, 'utf8'), beforeRegistered, '原始登记必须零改写');
});

test('证据路径相对核对记录目录解析而非进程 cwd', async () => {
  // 进程 cwd 是仓库根；证据文件只存在于记录目录旁，解析成功即证明口径。
  const recordPath = await writeRecord('cwd-resolution', PASSED_GATES);
  const registeredPath = await writeRegistered('cwd-resolution', PENDING_GATES);
  const stableOut = join(root, 'out', 'cwd-resolution');
  assert.ok(resolve('release/pipeline') !== recordsDir, '前置：测试进程 cwd 不在记录目录');

  const dry = runPromote(promoteArgs({ recordPath, archivePath: archiveA, stableOut, registeredPath }));
  assert.equal(dry.status, 0, `dry-run 应通过：${dry.stderr}`);
  assert.deepEqual(JSON.parse(dry.stdout).evidenceProblems, []);
});
