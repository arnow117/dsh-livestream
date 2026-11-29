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
 *   - 默认 dry-run：只核对并打印计划，不写任何文件。
 *   - --execute 需要同时满足：--confirm 等于 alpha releaseId；alpha 记录里
 *     promotion.gates 全部 passed。不通过就拒绝。
 *   - 本脚本只写渠道交付目录，不安装、不重启宿主、不改 current/previous。
 */
import { copyFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  archiveIdentity, assertNoForbiddenMembers, archiveMembers, exists, readJson,
  sha256File, validateReleaseRecord, writeJsonAtomic, writeSha256Sums,
} from './lib.mjs';

const USAGE = 'promote --alpha-record <release.json> --alpha-archive <归档> --stable-out <目录> [--execute --confirm <releaseId>]';

const BOOLEAN_FLAGS = new Set(['execute']);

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

  const archive = resolve(flags['alpha-archive']);
  const archiveSha256 = await sha256File(archive);
  const installIdentity = await archiveIdentity(archive);
  const byteIdentity = {
    archiveSha256Matched: archiveSha256 === record.archiveSha256,
    installIdentityMatched: installIdentity === record.installIdentity,
  };

  const gates = record.promotion?.gates ?? [];
  const pending = gates.filter((gate) => gate.status !== 'passed');
  const execute = Boolean(flags.execute);
  const plan = {
    mode: execute ? 'execute' : 'dry-run',
    releaseId: record.releaseId,
    byteIdentity,
    gates: gates.map(({ id, status, evidence }) => ({ id, status, evidence })),
    pendingGates: pending.map((gate) => gate.id),
  };

  if (!execute) {
    plan.stableReleaseId = flags['stable-release-id']
      ?? record.releaseId.replace(/^alpha-/, 'stable-');
    plan.nextStep = '全部证据齐备且决定晋级后，运行 --execute --confirm <releaseId>';
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  if (flags.confirm !== record.releaseId) {
    throw new Error(`--confirm 必须等于 alpha releaseId（${record.releaseId}）；当前拒绝晋级`);
  }
  if (!byteIdentity.archiveSha256Matched || !byteIdentity.installIdentityMatched) {
    throw new Error('归档字节与 alpha 记录不符，拒绝晋级同一渠道');
  }
  if (pending.length) {
    throw new Error(`以下晋级条件未通过：${pending.map((gate) => gate.id).join(', ')}`);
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
