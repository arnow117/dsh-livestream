/**
 * 本机舞台控制实例（REQ-023 / FEAT-020-T002）：owner 路由和 StageServer 共用的进程内状态。
 *
 * 绑定、打开凭证、命令序号与状态投影全部是内存态：不写日志、不进 settings、不持久化，
 * 凭证与原始设备数据不落盘。同一宿主同时只接受一个绑定；第二窗口 attach 返回冲突。
 * 命令只发给当前绑定的 watcher（Stage 定向 v1 事件 local-stage-command，不进 Stage.latest）；
 * 回执按 reportSeq 单调发布，且必须对应当前绑定与已下发的最新命令号——旧命令的迟到
 * 状态不覆盖新状态；窗口就绪确认（首条回执）之前不对 owner 开放控制。
 */

import { randomBytes } from 'node:crypto';
import {
  parseLocalStageCommandBody, parseLocalStageReportBody,
  type LocalStageAction, type LocalStageCommandEvent, type LocalStageMicOptions,
  type LocalStageState, type LocalStageTrial,
} from '../shared/localStage';

/** 打开凭证有效期：签发后 60 秒内单次有效（attach 尝试即消费，防滞留凭证重试绑定） */
const OPEN_CREDENTIAL_TTL_MS = 60_000;
/** 超过这个时长还没有回执：pending 标「结果未确认」（不显示成已停止） */
const PENDING_UNCONFIRMED_MS = 65_000;
/**
 * 绑定 watcher 离开后的重连宽限：切换角色/主题、手动刷新都会整页重载舞台窗口，
 * SSE 先拆、新页面几秒内带窗口会话凭证回来续接同一绑定。超过宽限（真关窗）才清绑定。
 */
const WATCHER_GRACE_MS = 8_000;

/** 绑定、命令与回执里的固定错误：路由映射成 400/409 */
export class LocalStageError extends Error {
  constructor(readonly status: 400 | 409 | 401, message: string) { super(message); }
}

interface Binding {
  id: string;
  watcherId: string;
  /** 只保存在该窗口内存里的回执凭证；换绑定就换 */
  reportToken: string;
  /** 窗口会话凭证：attach 时发给舞台页，存同一窗口的 sessionStorage（刷新存活、关窗即焚），reattach 时核对 */
  sessionToken: string;
}

interface OpenCredential { token: string; issuedAt: number }

interface AppliedState {
  camera: LocalStageState['camera'];
  mic: LocalStageState['mic'];
  monitor: LocalStageState['monitor'];
  micOptions: LocalStageMicOptions;
  trial: LocalStageTrial;
}

const emptyMicOptions: LocalStageMicOptions = { selected: 'default', items: [{ key: 'default', label: '默认麦克风' }] };
const initialApplied: AppliedState = { camera: 'off', mic: 'off', monitor: 'off', micOptions: emptyMicOptions, trial: { state: 'idle' } };
/** 无绑定时的顶层原因（入口整合后唯一打开入口在直播台预览旁） */
const NO_BINDING_REASON = '尚未打开可控舞台窗口：点直播台预览旁的「打开舞台」';

/** 宿主环境接线：Stage 定向发送与 watcher 有效性、开播状态由 runtime 注入 */
export interface LocalStageLinks {
  /** 绑定候选 watcher 是否仍是当前有效的兼容正式 watcher */
  isWatchable(watcherId: string): boolean;
  /** 只向匹配 watcher 发 local-stage-command；返回是否送达（找不到该 watcher 时 false） */
  sendToWatcher(watcherId: string, event: LocalStageCommandEvent): boolean;
  /** 试播只在未开播时可用 */
  isOnAir(): boolean;
}

interface ResolvedCommand {
  /** 完整动作的规范化 JSON（同一 requestId 内容冲突拒绝；不同选麦键不复用结果） */
  actionJson: string;
  seq: number;
  /** 本次下发是否已送达舞台 */
  delivered: boolean;
}

export class LocalStageController {
  private binding: Binding | null = null;
  /** 窗口就绪确认：attach 成功且收到首条状态回执后才开放控制（防宿主先发的命令被新绑定丢弃） */
  private readyConfirmed = false;
  private revision = 0;
  private seq = 0;
  private lastReportSeq = 0;
  private credential: OpenCredential | null = null;
  /** watcher 离开的宽限截止时刻：宽限内绑定保留（等重载窗口 reattach），到期懒清 */
  private detachedUntil: number | null = null;
  private applied: AppliedState = initialApplied;
  private pendingCommand: { requestId: string; action: LocalStageAction; seq: number; at: number } | null = null;
  /** 已受理请求的去重记录：按绑定分域，含完整动作与下发结果 */
  private resolved = new Map<string, ResolvedCommand>();
  /** 回执状态只应用「最新已下发命令」的观测；更早命令的迟到回执不覆盖 */
  private reason: string | null = NO_BINDING_REASON;
  /** 禁用/接管回收的原因与命令号：确认回执到达前不被普通成功回执清掉 */
  private reclaimReason: string | null = null;
  private reclaimSeq = 0;
  /** 输出代次变化清过试播之后，旧命令的试播回执不得恢复试播投影 */
  private trialInvalidated = false;
  private readonly now: () => number;

  constructor(private readonly links: LocalStageLinks, now: () => number = () => Date.now()) {
    this.now = now;
  }

  // ── owner 读 ─────────────────────────────────────────

  /** 宽限到点懒清：真关窗（无人 reattach）在下次读/写时落回「已关闭或断开」 */
  private expireDetach(): void {
    if (this.detachedUntil === null) return;
    if (this.now() < this.detachedUntil) return;
    this.detachedUntil = null;
    this.binding = null;
    this.applied = initialApplied;
    this.pendingCommand = null;
    this.lastReportSeq = 0;
    this.readyConfirmed = false;
    this.reason = '舞台窗口已关闭或断开：点直播台预览旁的「打开舞台」重新打开';
    this.revision += 1;
  }

  view(): LocalStageState {
    this.expireDetach();
    const binding = this.binding;
    const onAir = this.links.isOnAir();
    const trial = onAir && this.applied.trial.state !== 'idle' ? { state: 'idle' as const } : this.applied.trial;
    const pending = this.pendingCommand && binding && this.detachedUntil === null ? {
      action: this.pendingCommand.action,
      reason: this.now() - this.pendingCommand.at > PENDING_UNCONFIRMED_MS ? '结果未确认：可重试或先全部停止' : '等待舞台窗口确认…',
    } : null;
    return {
      bindingId: binding?.id ?? '',
      // 宽限内窗口正在重载：如实显示未就绪，命令暂不受理（面板提示等待就绪）
      ready: this.readyConfirmed && this.detachedUntil === null,
      revision: this.revision,
      camera: binding && this.detachedUntil === null ? this.applied.camera : 'off',
      mic: binding && this.detachedUntil === null ? this.applied.mic : 'off',
      monitor: binding && this.detachedUntil === null ? this.applied.monitor : 'off',
      micOptions: this.applied.micOptions,
      trial,
      pending,
      reason: this.reason,
    };
  }

  // ── 打开凭证与 attach ─────────────────────────────────

  /** 签发 60 秒有效的单次打开凭证；同一宿主至多保留一个待使用凭证（重签作废旧的） */
  issueOpenCredential(): string {
    this.credential = { token: randomBytes(24).toString('base64url'), issuedAt: this.now() };
    return this.credential.token;
  }

  /**
   * attach：单次尝试即消费凭证（含冲突/过期路径的确定性失败——滞留凭证不得随重连再试）。
   * expectedOrigin 来自 StageServer 校验过的 HTTP Origin 头，不在体内自报。
   */
  attach(input: { openToken: string; watcherId: string }, expectedOrigin: string): { bindingId: string; reportToken: string; sessionToken: string } {
    this.expireDetach();
    // 先比对后消费：错误凭证不得作废刚签发的新凭证（并发 open/attach 窗口）
    const credential = this.credential && this.credential.token === input.openToken ? this.credential : null;
    if (!credential) throw new LocalStageError(401, '打开凭证无效：请从直播台重新打开');
    this.credential = null; // 比对成功才消费
    if (this.now() - credential.issuedAt > OPEN_CREDENTIAL_TTL_MS) throw new LocalStageError(401, '打开凭证已过期：请从直播台重新打开');
    if (!this.links.isWatchable(input.watcherId)) throw new LocalStageError(401, '不是当前有效的舞台窗口：请刷新后从直播台重新打开');
    if (this.binding && this.links.isWatchable(this.binding.watcherId)) {
      throw new LocalStageError(409, '已有可控舞台窗口：请在直播台管理当前窗口（停止或关闭后再打开新的）');
    }
    void expectedOrigin;
    const binding: Binding = {
      id: randomBytes(16).toString('hex'), watcherId: input.watcherId,
      reportToken: randomBytes(24).toString('base64url'), sessionToken: randomBytes(24).toString('base64url'),
    };
    this.binding = binding;
    this.applied = initialApplied;
    this.pendingCommand = null;
    this.lastReportSeq = 0;
    this.readyConfirmed = false; // 收到窗口首条状态回执后才开放控制
    this.reclaimReason = null;
    this.trialInvalidated = false;
    this.detachedUntil = null;
    this.resolved.clear();
    this.reason = null;
    this.revision += 1;
    return { bindingId: binding.id, reportToken: binding.reportToken, sessionToken: binding.sessionToken };
  }

  /**
   * reattach：同窗口刷新/重连后续接原绑定（同一 bindingId 换新 watcher 与回执凭证）。
   * 会话凭证只随 attach 发给该窗口（存在窗口自己的 sessionStorage，刷新存活、关窗即焚）；
   * 当前绑定 watcher 仍在线时拒绝（复制标签页不得抢绑）；宽限过期（真关窗）后无可续接。
   */
  reattach(input: { bindingId: string; sessionToken: string; watcherId: string }, expectedOrigin: string): { bindingId: string; reportToken: string } {
    this.expireDetach();
    void expectedOrigin;
    const binding = this.binding;
    if (!binding || binding.id !== input.bindingId || binding.sessionToken !== input.sessionToken) {
      throw new LocalStageError(401, '舞台会话无效：请从直播台重新打开');
    }
    if (this.links.isWatchable(binding.watcherId)) {
      throw new LocalStageError(409, '可控舞台窗口仍在线：请直接使用当前窗口');
    }
    if (!this.links.isWatchable(input.watcherId)) throw new LocalStageError(401, '不是当前有效的舞台窗口：请刷新后从直播台重新打开');
    binding.watcherId = input.watcherId;
    binding.reportToken = randomBytes(24).toString('base64url'); // 回执凭证只在该窗口内存，重挂即换
    this.applied = initialApplied;
    this.pendingCommand = null;
    this.lastReportSeq = 0; // 舞台页 reportSeq 从 1 重新计数，旧序列不得压掉新状态
    this.readyConfirmed = false;
    this.reclaimReason = null;
    this.trialInvalidated = false;
    this.detachedUntil = null;
    this.resolved.clear();
    this.reason = null;
    this.revision += 1;
    return { bindingId: binding.id, reportToken: binding.reportToken };
  }

  /** Stage 生命周期：绑定 watcher 订阅离开（断开、关窗）进入宽限；宽限内同窗口可 reattach 续接，到期懒清 */
  watcherGone(watcherId: string): void {
    if (this.binding?.watcherId !== watcherId) return;
    if (this.detachedUntil !== null) return; // 已在宽限（重复离开事件不改宽限期）
    this.detachedUntil = this.now() + WATCHER_GRACE_MS;
  }

  // ── owner 命令 ───────────────────────────────────────

  command(body: unknown): { ok: true; accepted: true; seq: number } {
    this.expireDetach();
    const parsed = parseLocalStageCommandBody(body);
    if (!parsed) throw new LocalStageError(400, '命令无效');
    const binding = this.binding;
    if (!binding || parsed.bindingId !== binding.id) throw new LocalStageError(409, '没有对应的可控舞台窗口：请从直播台重新打开');
    if (this.detachedUntil !== null) throw new LocalStageError(409, '舞台窗口正在重新连接：请稍候重试');
    if (!this.readyConfirmed) throw new LocalStageError(409, '舞台窗口尚未就绪：请稍候重试');
    // 相同 requestId：已送达的原样重放幂等返回原结果（revision 原样）；未送达的重试不绕过
    // 任何校验——重新走 expectedRevision、业务约束与当前命令号，已被取代的命令不得借此再发出。
    const actionJson = JSON.stringify(parsed.action);
    const previous = this.resolved.get(parsed.requestId);
    if (previous) {
      if (previous.actionJson !== actionJson) throw new LocalStageError(400, 'requestId 已用于其他操作');
      if (previous.delivered) return { ok: true, accepted: true, seq: previous.seq };
    }
    if (parsed.expectedRevision !== this.revision) throw new LocalStageError(409, '状态已更新，请重试');
    const blocked = this.commandBlockReason(parsed.action);
    if (blocked) throw new LocalStageError(409, blocked);
    this.seq += 1;
    const seq = this.seq;
    // 停止也是一条待确认命令：pending 保留到对应回执或超时（不显示成已停止）
    this.pendingCommand = { requestId: parsed.requestId, action: parsed.action, seq, at: this.now() };
    if (previous) previous.seq = seq;
    else this.resolved.set(parsed.requestId, { actionJson, seq, delivered: false });
    if (this.resolved.size > 128) {
      const first = this.resolved.keys().next().value;
      if (first !== undefined) this.resolved.delete(first);
    }
    const delivered = this.links.sendToWatcher(binding.watcherId, { type: 'local-stage-command', bindingId: binding.id, seq, action: parsed.action });
    if (!delivered) throw new LocalStageError(409, '舞台窗口不再接收命令：请重新打开');
    this.resolved.get(parsed.requestId)!.delivered = true;
    // 新命令使回收原因解除；只有新的试播命令解除试播封边
    this.reclaimReason = null;
    if (parsed.action.kind === 'trial-video' || parsed.action.kind === 'trial-game') this.trialInvalidated = false;
    this.revision += 1;
    return { ok: true, accepted: true, seq };
  }

  /** 命令前置约束：不满足返回可读原因。关类命令幂等受理（含在途授权的取消）。 */
  private commandBlockReason(action: LocalStageAction): string | null {
    const { camera, mic } = this.applied;
    switch (action.kind) {
      case 'mic-select': {
        // 受理前校验选项键仍在当前有效列表（设备拔出后旧键失效，提示重选）
        if (!this.applied.micOptions.items.some((item) => item.key === action.key)) return '所选麦克风已失效：请重新选择';
        return mic === 'on' || mic === 'starting' ? '先关闭麦克风再选择' : null;
      }
      case 'mic-on':
        return camera !== 'on' ? '先开启摄像头，再开启麦克风' : null;
      case 'monitor-on':
        return mic !== 'on' ? '先开启麦克风，再开启本机监听' : null;
      case 'trial-video': case 'trial-game':
        return this.links.isOnAir() ? '开播后不能本地试播' : null;
      default:
        return null; // camera-off、mic-off、monitor-off、stop-all、trial-exit 幂等
    }
  }

  // ── 舞台回执 ─────────────────────────────────────────

  report(body: unknown): { ok: true } {
    this.expireDetach();
    const parsed = parseLocalStageReportBody(body);
    if (!parsed) throw new LocalStageError(400, '回执无效');
    const binding = this.binding;
    if (!binding || parsed.bindingId !== binding.id || parsed.reportToken !== binding.reportToken) {
      throw new LocalStageError(409, '回执不匹配当前绑定');
    }
    if (parsed.seq > this.seq) throw new LocalStageError(400, '回执对应未知命令');
    // 重复回执幂等，逆序状态不能覆盖新状态
    if (parsed.reportSeq <= this.lastReportSeq) return { ok: true };
    this.lastReportSeq = parsed.reportSeq;
    if (!this.readyConfirmed) {
      this.readyConfirmed = true; // 首条回执 = 窗口就绪确认
      this.revision += 1;
    }
    // 应用回执前校验失效边界：状态只以宿主当前命令身份（seq === this.seq）应用；
    // 任何旧命令的迟到回执只推进 reportSeq，不覆盖状态（含 pending 已清的窗口）。
    if (parsed.seq !== this.seq) {
      if (this.pendingCommand && this.now() - this.pendingCommand.at > PENDING_UNCONFIRMED_MS && parsed.seq < this.pendingCommand.seq) {
        this.pendingCommand = null;
        this.reason = '结果未确认：可重试或先全部停止';
      }
      return { ok: true };
    }
    const state = parsed.state;
    const trialForApplication: LocalStageTrial =
      this.trialInvalidated || this.links.isOnAir()
        ? { state: 'idle' }
        : state.trial;
    this.applied = {
      camera: state.camera,
      mic: state.mic,
      monitor: state.monitor,
      micOptions: state.micOptions,
      trial: trialForApplication,
    };
    // 只有当前待确认命令（或更新的操作号）的回执才清 pending；旧操作的迟到结果不动新命令
    if (this.pendingCommand && parsed.seq >= this.pendingCommand.seq) this.pendingCommand = null;
    // 回收原因在对应确认回执到达前不被普通成功回执清掉
    if (this.reclaimReason && parsed.seq <= this.reclaimSeq) {
      this.reason = this.reclaimReason;
    } else if (state.camera === 'error' || state.mic === 'error' || state.trial.state === 'error') {
      this.reason = state.trial.state === 'error' ? (state.trial.reason ?? '试播失败，可重试或退出') : (state.reason ?? null);
    } else {
      this.reason = null;
    }
    this.revision += 1;
    return { ok: true };
  }

  // ── 宿主侧失效源 ─────────────────────────────────────

  /** 输出代次变化（正式开播/换输出）：试播清除并封边，旧命令的试播回执不得恢复投影 */
  onOutputEpochChanged(): void {
    // 无条件封边：invalidate 之后到新试播命令之间的任何旧回执都不得恢复试播投影
    this.trialInvalidated = true;
    if (this.applied.trial.state !== 'idle') {
      this.applied = { ...this.applied, trial: { state: 'idle' } };
      this.revision += 1;
    }
  }

  /**
   * 运营后台禁用本机层、或真实 OBS 窗口游戏接管布局时：回收设备并报告原因。
   * 无条件发 stop-all（投影可能滞后于舞台在途启动；stop-all 在舞台侧幂等）；
   * 确认回执到达前原因不被普通回执清掉。
   */
  reclaim(reason: string): void {
    this.expireDetach();
    if (!this.binding) return;
    this.seq += 1;
    const seq = this.seq;
    const delivered = this.links.sendToWatcher(this.binding.watcherId, { type: 'local-stage-command', bindingId: this.binding.id, seq, action: { kind: 'stop-all' } });
    // 与用户 stop-all 同语义：保留最后已知状态与 pending 到舞台确认，不再立即投影全关
    this.pendingCommand = { requestId: `reclaim-${seq}`, action: { kind: 'stop-all' }, seq, at: this.now() };
    this.trialInvalidated = true;
    this.reclaimReason = reason;
    this.reclaimSeq = seq;
    // 完成态文案待舞台确认后再用：在途先报中性等待
    this.reason = delivered ? '已请求回收本机设备：等待舞台窗口确认…' : '已请求回收本机设备（舞台窗口已失联）';
    this.revision += 1;
  }
}

/** 把 controller 的错误映射成路由的固定错误码响应体 */
export function localStageFailure(error: unknown): { status: number; error: string } | null {
  return error instanceof LocalStageError ? { status: error.status, error: error.message } : null;
}
