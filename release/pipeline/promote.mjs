#!/usr/bin/env node
/**
 * 渠道晋级守卫：把 alpha 交付目录里的同一份归档字节登记为正式（stable）。
 *
 *   node release/pipeline/promote.mjs --alpha-record <release.json> \
 *     --alpha-archive <releaseId.tar.gz> --stable-out <正式交付目录> \
 *     [--execute --confirm <releaseId> --stable-release-id <id>]
 *
 * 规则（详见 CHANNEL.md）：
 *   - 晋级的是同一份文件字节：archiveSha256 与 installIdentity 必须与 alpha
 *     记录逐项相等，不允许重建替换。
 *   - promotion.gates 必须完整且结构合法：非空；acceptance-evidence、
 *     feedback-window 与 field-evidence 各恰好出现一次；检查项 id 唯一、
 *     status 取值合法；status=passed 必须附 evidence。缺失或畸形时
 *     dry-run 与 execute 一律拒绝。
 *   - 已通过检查（技术 byte-identity 除外，其证据由脚本实算两级摘要承担）
 *     的 evidence 必须按核对记录所在目录解析为非空的常规文件，且对执行
 *     用户可读（access R_OK，不读取内容）；脚本只核对可达性，业务含义由
 *     发布负责人核准。缺项在 dry-run 里列出具体 id 与解析路径，execute
 *     在写出正式输出前拒绝。
 *   - --execute 必须提供 --registered-record（交付时原始 Alpha 记录的独立
 *     副本，不得与核对记录同一文件，含符号链接与硬链接）：渠道、releaseId、
 *     sourceCommit、archiveSha256 与 installIdentity 逐项相等，且原始登记
 *     声明的检查项不得从核对记录移除。无原始登记只能 dry-run 预检，
 *     不能执行。
 *   - 默认 dry-run：只核对并打印计划，不写任何文件。
 *   - --execute 需要同时满足：--confirm 等于 alpha releaseId；alpha 记录里
 *     promotion.gates 全部 passed。不通过就拒绝。
 *   - 本脚本只写渠道交付目录，不安装、不重启宿主、不改 current/previous，
 *     不改写核对记录与原始登记。
 */
import { access, constants, copyFile, mkdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  archiveIdentity, assertNoForbiddenMembers, archiveMembers, exists, readJson,
  sha256File, validateReleaseRecord, writeJsonAtomic, writeSha256Sums,
} from './lib.mjs';

import { assertPublicArchive } from '../../packages/dsh-livestream/release/workbench/registration-variant.mjs';

const USAGE = 'promote --alpha-record <release.json> --alpha-archive <归档> --stable-out <目录> [--registered-record <原始登记副本>] [--execute --confirm <releaseId> --registered-record <原始登记副本>]';

const BOOLEAN_FLAGS = new Set(['execute']);

/** 流程必需检查项：每条 alpha 记录必须逐项声明（REQ-025 FR-03）。 */
const REQUIRED_GATE_IDS = Object.freeze(['acceptance-evidence', 'feedback-window', 'field-evidence']);

/** 技术身份检查：证据由脚本实算的两级摘要承担，不要求证据文件。 */
const COMPUTED_EVIDENCE_GATE_IDS = Object.freeze(['byte-identity']);

/** 检查项的合法状态；非 passed 一律阻止执行晋级。 */
const GATE_STATUSES = Object.freeze(['passed', 'pending', 'failed']);

/** 执行晋级必须与原始登记逐项相等的版本身份字段。 */
const REGISTERED_IDENTITY_FIELDS = Object.freeze([
  'channel', 'releaseId', 'sourceCommit', 'archiveSha256', 'installIdentity',
]);

/**
 * 晋级检查校验：检查列表非空、必要项各恰好一次、id 唯一、结构合法、
 * passed 附可核对的 evidence。缺失或畸形的记录在 dry-run 与 execute 都拒绝，
 * 不再出现「检查列表为空即视为全部通过」的放行（FEAT-025-T001）。
 */
function validatePromotionGates(record) {
  const gates = record.promotion?.gates;
  if (!Array.isArray(gates) || gates.length === 0) {
    throw new Error('发布记录 promotion.gates 缺失或为空，无法核对晋级条件，拒绝晋级');
  }
  const problems = [];
  const seenIds = new Set();
  for (const [index, gate] of gates.entries()) {
    const label = `promotion.gates[${index}]`;
    if (gate === null || typeof gate !== 'object' || Array.isArray(gate)) {
      problems.push(`${label} 不是检查对象`);
      continue;
    }
    if (typeof gate.id !== 'string' || gate.id.trim() === '') problems.push(`${label}.id 缺失或为空`);
    else if (seenIds.has(gate.id)) problems.push(`${label}.id 重复：${gate.id}`);
    else seenIds.add(gate.id);
    if (!GATE_STATUSES.includes(gate.status)) {
      const actual = gate.status === undefined ? 'undefined' : JSON.stringify(gate.status);
      problems.push(`${label}.status 必须是 ${GATE_STATUSES.join('/')}，实际 ${actual}`);
    }
    if (gate.status === 'passed' && (typeof gate.evidence !== 'string' || gate.evidence.trim() === '')) {
      problems.push(`${label}（${gate.id ?? '无 id'}）状态为 passed 但缺少可核对的 evidence`);
    }
  }
  for (const id of REQUIRED_GATE_IDS) {
    // 重复 id 已在上方循环判定；这里只需补缺失项，避免重复扫描与重复诊断。
    if (!seenIds.has(id)) problems.push(`必要检查项 ${id} 缺失，必须恰好出现一次`);
  }
  if (problems.length) {
    throw new Error(`晋级检查不完整或不合法，拒绝晋级：\n${problems.join('\n')}`);
  }
  return gates;
}

/**
 * 已通过检查的证据可达性核对：evidence 必须按核对记录所在目录解析为
 * 可读、非空的常规文件（技术 byte-identity 复用脚本实算的两级摘要）。
 * 只核对可达性，不读取内容、不判定业务含义；问题在 dry-run 列出、
 * execute 拒绝。
 */
async function collectEvidenceProblems(record, recordDir) {
  const problems = [];
  for (const gate of record.promotion.gates) {
    if (gate.status !== 'passed') continue;
    if (COMPUTED_EVIDENCE_GATE_IDS.includes(gate.id)) continue;
    const resolvedPath = resolve(recordDir, gate.evidence);
    let problem = null;
    try {
      const info = await stat(resolvedPath);
      if (!info.isFile()) problem = '不是常规文件';
      else if (info.size === 0) problem = '文件为空';
      else {
        // stat 不校验有效用户的读权限；access(R_OK) 无内容读取即可确认可读。
        try { await access(resolvedPath, constants.R_OK); } catch { problem = '文件不可读'; }
      }
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') problem = '文件不存在';
      else if (error.code === 'EACCES' || error.code === 'ELOOP') problem = '文件不可读';
      else throw error;
    }
    if (problem) problems.push({ id: gate.id, evidence: gate.evidence, resolvedPath, problem });
  }
  return problems;
}

function formatEvidenceProblems(problems) {
  return problems.map((problem) => (
    `检查项 ${problem.id} 的证据不可核对：${problem.evidence}（解析为 ${problem.resolvedPath}，${problem.problem}）`
  ));
}

/**
 * 文件身份（设备 + inode，stat 跟随符号链接）：同一文件包含直接同路径、
 * 符号链接与硬链接。原始登记必须是与核对记录不同的独立文件。
 */
async function isSameFile(a, b) {
  const [identityA, identityB] = await Promise.all([stat(a), stat(b)]);
  return identityA.dev === identityB.dev && identityA.ino === identityB.ino;
}

/** 原始登记一致性：版本身份逐项相等，且原始声明的检查项不得被移除。 */
function compareRegisteredRecord(registered, record) {
  const problems = [];
  for (const field of REGISTERED_IDENTITY_FIELDS) {
    if (registered[field] !== record[field]) {
      problems.push(`原始登记与核对记录的 ${field} 不符：登记 ${registered[field]}，核对记录 ${record[field]}`);
    }
  }
  const presentIds = new Set(record.promotion.gates.map((gate) => gate.id));
  const missingDeclaredGateIds = registered.promotion.gates
    .map((gate) => gate.id)
    .filter((id) => !presentIds.has(id));
  for (const id of missingDeclaredGateIds) {
    problems.push(`原始登记声明的检查项被移除：${id}`);
  }
  return { releaseId: registered.releaseId, problems, missingDeclaredGateIds };
}

function parseFlags(argv) {
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith('--')) throw new Error(`未知参数：${key}\n${USAGE}`);
    const name = key.slice(2);
    if (BOOLEAN_FLAGS.has(name)) { flags[name] = true; continue; }
    flags[name] = argv[++index] ?? '';
  }
  return flags;
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  for (const name of ['alpha-record', 'alpha-archive', 'stable-out']) {
    if (!flags[name]) throw new Error(`缺少参数：--${name}\n${USAGE}`);
  }
  const record = validateReleaseRecord(await readJson(flags['alpha-record']));
  if (record.channel !== 'alpha') throw new Error(`来源记录渠道是 ${record.channel}，只有 alpha 可以晋级`);
  const gates = validatePromotionGates(record);

  let registeredCheck = null;
  if (flags['registered-record']) {
    const registeredPath = resolve(flags['registered-record']);
    if (await isSameFile(resolve(flags['alpha-record']), registeredPath)) {
      registeredCheck = {
        releaseId: record.releaseId,
        problems: ['--registered-record 与 --alpha-record 是同一文件（含符号链接或硬链接），不能作为独立的原始登记；请提供交付时另行保存的登记副本'],
        missingDeclaredGateIds: [],
      };
    } else {
      const registered = validateReleaseRecord(await readJson(flags['registered-record']));
      validatePromotionGates(registered);
      registeredCheck = compareRegisteredRecord(registered, record);
    }
  }

  const recordDir = dirname(resolve(flags['alpha-record']));
  const evidenceProblems = await collectEvidenceProblems(record, recordDir);

  const archive = resolve(flags['alpha-archive']);
  await assertPublicArchive(archive);
  const archiveSha256 = await sha256File(archive);
  const installIdentity = await archiveIdentity(archive);
  const byteIdentity = {
    archiveSha256Matched: archiveSha256 === record.archiveSha256,
    installIdentityMatched: installIdentity === record.installIdentity,
  };

  const pending = gates.filter((gate) => gate.status !== 'passed');
  const execute = Boolean(flags.execute);
  const plan = {
    mode: execute ? 'execute' : 'dry-run',
    releaseId: record.releaseId,
    byteIdentity,
    gates: gates.map(({ id, status, evidence }) => ({ id, status, evidence })),
    pendingGates: pending.map((gate) => gate.id),
    evidenceProblems,
  };
  if (registeredCheck) plan.registered = registeredCheck;

  if (!execute) {
    plan.stableReleaseId = flags['stable-release-id']
      ?? record.releaseId.replace(/^alpha-/, 'stable-');
    plan.nextStep = registeredCheck
      ? '核对通过且决定晋级后，运行 --execute --confirm <releaseId> --registered-record <原始登记副本>'
      : '执行晋级必须提供 --registered-record（交付时原始 Alpha 记录）；无原始登记只能预检，不能执行';
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  if (flags.confirm !== record.releaseId) {
    throw new Error(`--confirm 必须等于 alpha releaseId（${record.releaseId}）；当前拒绝晋级`);
  }
  if (!registeredCheck) {
    throw new Error('执行晋级必须提供 --registered-record（交付时原始 Alpha 记录）；无原始登记只能预检，不能执行');
  }
  if (registeredCheck.problems.length) {
    throw new Error(`原始登记核对不符，拒绝晋级：\n${registeredCheck.problems.join('\n')}`);
  }
  if (!byteIdentity.archiveSha256Matched || !byteIdentity.installIdentityMatched) {
    throw new Error('归档字节与 alpha 记录不符，拒绝晋级同一渠道');
  }
  if (pending.length) {
    throw new Error(`以下晋级条件未通过：${pending.map((gate) => gate.id).join(', ')}`);
  }
  if (evidenceProblems.length) {
    throw new Error(`已通过检查的证据不可核对，拒绝晋级：\n${formatEvidenceProblems(evidenceProblems).join('\n')}`);
  }
  const stableReleaseId = flags['stable-release-id'] ?? record.releaseId.replace(/^alpha-/, 'stable-');
  const stableOut = resolve(flags['stable-out']);
  if (await exists(stableOut)) throw new Error(`正式交付目录已存在：${stableOut}`);
  const members = await archiveMembers(archive);
  assertNoForbiddenMembers(members);

  const fileName = `${stableReleaseId}.tar.gz`;
  const { gates: _alphaGates, ...promotionRest } = record.promotion ?? {};
  const stableRecord = {
    ...record,
    releaseId: stableReleaseId,
    channel: 'stable',
    promotedFrom: {
      releaseId: record.releaseId,
      archiveSha256: record.archiveSha256,
      installIdentity: record.installIdentity,
    },
    promotedAt: new Date().toISOString(),
    promotion: { ...promotionRest, promotedByByteIdentity: true },
  };

  await mkdir(stableOut, { recursive: true, mode: 0o700 });
  await copyFile(archive, join(stableOut, fileName));
  await writeJsonAtomic(join(stableOut, 'release.json'), stableRecord);
  await writeSha256Sums(join(stableOut, 'SHA256SUMS'), [
    [fileName, archiveSha256],
    ['release.json', await sha256File(join(stableOut, 'release.json'))],
  ]);
  console.log(JSON.stringify({
    promoted: true, stableReleaseId, delivery: stableOut,
    archiveSha256, installIdentity,
    note: '仅登记渠道字节；安装、切换与回退仍按 INSTALL.md/ROLLBACK.md 由人工执行。',
  }));
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
