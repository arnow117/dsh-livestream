/**
 * 登记固定回复协调器（FEAT-016）。
 *
 * 仅宿主受信组合代码使用：把已同步认领的原 chat 事件与 sender raw 证明
 * 按 rawId/类型/授权/房间/代次配对，配对成功后经专用提交入口发送固定回复。
 * 认领要求当前授权携带同版登记策略摘要；到达时先用只读探针判定忙/间隔/
 * 冷却/能力，不满足立即跳过并保留可观察原因，关联只是短期等待 raw 证明。
 * 发送时由 Controller/Sender 复核全部条件。本模块不保存或输出原聊天文本，
 * 只保留 rawId 级认领与配对结论。
 */

import { createHash } from 'node:crypto';
import { controlPayloadHash } from './grantAuthority';
import { classifyRegistrationQuestion, registrationPolicy } from './registrationPolicy';
import { RAW_FUTURE_DRIFT_MS, RAW_PROOF_WINDOW_MS } from './rawProof';
import type { RawObservation } from './frozenSenderRuntime';

/** 受信宿主/sender 模块按既有 canonical hash 计算的当前策略摘要。 */
export function registrationPolicyDigest(): string {
  return controlPayloadHash(registrationPolicy);
}

interface RegistrationReference {
  sourceEvent: object;
  rawId: string;
  rawType: string;
  grantId: string;
  valid(): boolean;
}

export interface RegistrationCoordinatorSender {
  input: { reference(event: object): RegistrationReference | null };
  controller: {
    currentFrozenGrant(): Readonly<{ grantId: string; roomId: string; liveEpoch: string; authorizedAtMs: number;
      rawSourceSessionId: string; rawSourceConnectionGeneration: number; registrationPolicyDigest?: string }> | null;
    registrationDispatchProbe(): { ready: true } | { ready: false; reason: string };
    submitRegistration(claim: { event: object; rawId: string; rawType: string }, requestId: string):
      { status: string; reason?: string } | Promise<{ status: string; reason?: string }>;
  };
}

export interface RegistrationSkipObservation {
  reason: string;
  atMs: number;
}

const REGISTRATION_STORE_LIMIT = 512;
const REGISTRATION_RAW_TYPE = 'WebcastChatMessage';

/** 有界配对：原事件先同步认领并判定可行性，raw 到达后核对全部条件再提交一次。 */
export class RegistrationReplyCoordinator {
  private readonly sources = new Map<string, { reference: RegistrationReference; receivedAt: number }>();
  private readonly raw = new Map<string, RawObservation>();
  private readonly claimed = new Map<string, number>();
  private lastSkipObservation: RegistrationSkipObservation | null = null;

  constructor(private readonly sender: RegistrationCoordinatorSender, private readonly enabled: () => boolean) {}

  private key(rawType: string, rawId: string, grantId: string): string {
    return JSON.stringify([rawType, rawId, grantId]);
  }

  private prune(now: number): void {
    for (const [rawId, until] of this.claimed) if (until < now) this.claimed.delete(rawId);
    for (const [key, source] of this.sources) if (now - source.receivedAt > RAW_PROOF_WINDOW_MS) this.sources.delete(key);
    for (const [key, proof] of this.raw) if (now - proof.receivedAt > RAW_PROOF_WINDOW_MS) this.raw.delete(key);
  }

  private recordSkip(reason: string, now: number): void {
    this.lastSkipObservation = { reason, atMs: now };
  }

  /**
   * 原事件同步入口：仅在总开关、当前授权携带同版登记策略摘要且文本为肯定
   * 问询时认领；认领即用只读探针立即判定忙/间隔/冷却/能力，不满足直接跳过
   * 并保留原因，不建待配对关联——到达时忙的事件不会在配对完成空闲后补发。
   * 被跳过的原事件同样不再进入通用回复路径。
   */
  claimOriginal(event: object): boolean {
    if (!this.enabled()) return false;
    const reference = this.sender.input.reference(event);
    if (!reference || reference.rawType !== REGISTRATION_RAW_TYPE) return false;
    const grant = this.sender.controller.currentFrozenGrant();
    if (!grant || reference.grantId !== grant.grantId) return false;
    if (grant.registrationPolicyDigest !== registrationPolicyDigest()) return false;
    const classification = classifyRegistrationQuestion((event as { text?: unknown }).text);
    if (classification.kind !== 'request') return false;
    const now = Date.now();
    this.prune(now);
    const until = now + RAW_PROOF_WINDOW_MS + RAW_FUTURE_DRIFT_MS;
    this.claimed.set(reference.rawId, Math.max(this.claimed.get(reference.rawId) ?? 0, until));
    const probe = this.sender.controller.registrationDispatchProbe();
    if (!probe.ready) {
      this.recordSkip(probe.reason, now);
      return true;
    }
    if (this.sources.size >= REGISTRATION_STORE_LIMIT) {
      this.recordSkip('registration-association-full', now);
      return true;
    }
    const key = this.key(reference.rawType, reference.rawId, reference.grantId);
    this.sources.set(key, { reference, receivedAt: now });
    this.pair(key);
    return true;
  }

  /** 通用回复路径的认领检查：被登记分支认领的原事件不得再进入通用工具。 */
  isClaimed(rawId: string): boolean {
    if (!rawId) return false;
    this.prune(Date.now());
    return this.claimed.has(rawId);
  }

  /** raw 可能先于原事件到达：有界短期保留，配对在认领后完成；不匹配即过期丢弃。 */
  observed(proof: RawObservation): void {
    if (proof.rawType !== REGISTRATION_RAW_TYPE) return;
    const now = Date.now();
    this.prune(now);
    if (this.raw.size >= REGISTRATION_STORE_LIMIT) return;
    const key = this.key(proof.rawType, proof.rawId, proof.grantId);
    this.raw.set(key, proof);
    this.pair(key);
  }

  /** 配对成功仍逐项核对当前授权与时间窗；失败即结束，不重试。 */
  private pair(key: string): void {
    const source = this.sources.get(key);
    const reference = source?.reference;
    const proof = this.raw.get(key);
    if (!reference || !proof) return;
    this.sources.delete(key);
    this.raw.delete(key);
    const grant = this.sender.controller.currentFrozenGrant();
    const now = Date.now();
    if (!reference.valid() || !grant || proof.grantId !== grant.grantId || reference.grantId !== grant.grantId
      || proof.rawId !== reference.rawId || proof.rawType !== reference.rawType || proof.roomId !== grant.roomId
      || proof.liveEpoch !== grant.liveEpoch || proof.rawSourceSessionId !== grant.rawSourceSessionId
      || proof.rawSourceConnectionGeneration !== grant.rawSourceConnectionGeneration
      || proof.platformTsMs < grant.authorizedAtMs || proof.platformTsMs > now + RAW_FUTURE_DRIFT_MS
      || now - proof.platformTsMs > RAW_PROOF_WINDOW_MS || proof.receivedAt > now
      || now - proof.receivedAt > RAW_PROOF_WINDOW_MS || !this.enabled()
      || grant.registrationPolicyDigest !== registrationPolicyDigest()) {
      return;
    }
    const requestId = `reg:${createHash('sha256').update(JSON.stringify([grant.liveEpoch,
      reference.rawType, reference.rawId])).digest('hex')}`;
    const result = this.sender.controller.submitRegistration({ event: reference.sourceEvent,
      rawId: reference.rawId, rawType: reference.rawType }, requestId);
    if (result && typeof (result as { then?: unknown }).then === 'function') {
      void Promise.resolve(result).then((settled) => this.observeSubmitOutcome(settled, now));
      return;
    }
    this.observeSubmitOutcome(result as { status: string; reason?: string }, now);
  }

  /** 发送复核结果可观察：接受即清除跳过显示；拒绝/重复按原因保留。 */
  private observeSubmitOutcome(result: { status: string; reason?: string }, atMs: number): void {
    if (result.status === 'accepted') {
      this.lastSkipObservation = null;
      return;
    }
    this.recordSkip(result.reason ?? 'registration-submit-rejected', atMs);
  }

  /** 最近一次登记跳过/拒绝的可观察原因（有界，仅保留最新一条）。 */
  lastSkip(): RegistrationSkipObservation | null {
    return this.lastSkipObservation;
  }

  /** 设置/授权失效：清待配对动作与认领；旧 raw 回调不得复活。 */
  clear(): void {
    this.sources.clear();
    this.raw.clear();
    this.claimed.clear();
    this.lastSkipObservation = null;
  }
}
