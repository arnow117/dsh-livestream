/**
 * 舞台广播：身体往舞台页推事件（SSE 订阅者），舞台念完一句回执 said。
 * 只有一张嘴：说话一句一句排队（withMic），前一句念完下一句才开始。
 */

import { MANAGED_STAGE_PROTOCOL, OWNED_OUTPUT_PROTOCOL, type ManagedStageReceipt, type StageEvent } from '../stage/protocol';
import { randomUUID } from 'node:crypto';

type Listener = (event: StageEvent) => void;
export type AudioResult = 'ended' | 'error' | 'cancelled' | 'timeout' | 'unknown';
export interface ManagedSpeechIdentity {
  operationId: string;
  hostRunId: string;
  sessionKey: string;
  nativeSessionId: string;
  bindingId: string;
  bindingRevision: number;
  showEpoch: string;
}


/** 不带 v/at 的事件，broadcast 时补上 */
type StageEventInput = StageEvent extends infer E ? E extends StageEvent ? Omit<E, 'v' | 'at'> : never : never;

export class Stage {
  private listeners = new Map<Listener, { speaker: boolean; capable: boolean; managed: boolean; id: string }>();
  outputEpoch: string | null = null;
  private outputListeners = new Set<() => void>();
  private speakerListeners = new Set<() => void>();
  private managedTargetVersion = 0;

  get managedTargetRevision(): number { return this.managedTargetVersion; }
  /** 出声 watcher 的订阅离开（断开、关窗）：本机舞台控制绑定据此失效（T002） */
  private speakerLeaveListeners = new Set<(watcherId: string) => void>();

  /** 绑定结束或 SSE 断开由 Stage 生命周期通知宿主失效（REQ-023 / FEAT-020-T002） */
  onSpeakerLeave(listener: (watcherId: string) => void): () => void {
    this.speakerLeaveListeners.add(listener);
    return () => this.speakerLeaveListeners.delete(listener);
  }

  /**
   * 只向匹配 watcher 发送（本机舞台控制命令，T002）：不进 latest、不给别的窗口和预览。
   * 旧客户端不认识的事件在舞台页被跳过；找不到匹配的出声 watcher 时返回 false。
   */
  sendToWatcher(watcherId: string, event: StageEventInput): boolean {
    const full = { v: 1, at: Date.now(), ...event } as StageEvent;
    for (const [listen, options] of this.listeners) {
      if (options.id !== watcherId || !options.speaker) continue;
      try {
        listen(full);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  onSpeakerChange(listener: () => void): () => void {
    this.speakerListeners.add(listener);
    return () => this.speakerListeners.delete(listener);
  }

  onOutputChange(listener: () => void): () => void {
    this.outputListeners.add(listener);
    return () => this.outputListeners.delete(listener);
  }

  setOutputEpoch(epoch: string | null): void {
    if (this.outputEpoch !== epoch) this.invalidTurns.clear();
    this.outputEpoch = epoch;
    for (const listener of this.outputListeners) listener();
    this.broadcast({ type: 'output', epoch });
  }
  /** 出声的舞台页（OBS 的浏览器源）；预览页静音、不回执 */
  private speakers = new Set<Listener>();
  private pending = new Map<string, () => void>();
  private pendingAudio = new Map<string, { watcherId: string; finish(result: AudioResult): void }>();
  /** 状态类事件的最新一条：舞台页中途连上（OBS 刷新）时先补给它，不用等下一次变化 */
  private latest = new Map<string, StageEvent>();

  /** 有几个出声的舞台页开着 */
  get watchers(): number {
    return this.speakers.size;
  }

  /** speaker：这个页面出声、念完回执（OBS 的浏览器源）；控制台里的预览传 false */
  subscribe(listener: Listener, speaker = true, outputProtocol?: string, watcherId = randomUUID(), managedProtocol?: string): () => void {
    const capable = outputProtocol === OWNED_OUTPUT_PROTOCOL;
    this.listeners.set(listener, { speaker, capable, managed: capable && managedProtocol === MANAGED_STAGE_PROTOCOL, id: watcherId });
    if (speaker) {
      this.managedTargetVersion++;
      this.speakers.add(listener);
      for (const pending of this.pendingAudio.values()) pending.finish('unknown');
      this.invalidateManagedTargets();
    }
    if (speaker) for (const notify of this.speakerListeners) notify();
    for (const event of this.latest.values()) {
      listener(event);
    }
    return () => {
      if (!this.listeners.has(listener)) return;
      if (speaker) this.managedTargetVersion++;
      this.listeners.delete(listener);
      this.speakers.delete(listener);
      if (speaker) {
        for (const pending of this.pendingAudio.values()) pending.finish('unknown');
        this.invalidateManagedTargets();
        for (const notify of this.speakerListeners) notify();
        for (const notify of this.speakerLeaveListeners) {
          try { notify(watcherId); } catch { /* 一个失效监听不影响别的 */ }
        }
      }
    };
  }

  private managedRecords = new Map<string, { identity: ManagedSpeechIdentity; watcherId: string; epoch: string; turn: string; sayId: string; nonce: string; receipt: ManagedStageReceipt | null; expiresAt: number; wake: Set<() => void>; detachAbort?: () => void; onReceipt?: (receipt: ManagedStageReceipt) => void; receiptTimer?: NodeJS.Timeout }>();
  private invalidTurns = new Set<string>();
  private receiptIds = new Map<string, string>();
  private operationIds = new Set<string>();

  private invalidateManagedTargets(): void {
    const current = this.managedTarget();
    for (const record of this.managedRecords.values()) {
      if (record.receipt || current === record.watcherId) continue;
      this.invalidTurns.add(JSON.stringify([record.epoch, record.turn]));
      this.sendToWatcher(record.watcherId, { type: 'invalidate', owner: { epoch: record.epoch, turn: record.turn } });
      for (const wake of record.wake) wake();
      record.wake.clear();
    }
  }

  managedTarget(): string | null {
    const speakers = [...this.listeners.values()].filter((value) => value.speaker);
    return speakers.length === 1 && speakers[0].managed ? speakers[0].id : null;
  }

  sendManagedSay(event: Extract<StageEventInput, { type: 'say' }> & { owner: { epoch: string; turn: string } }, identity: ManagedSpeechIdentity, expectedWatcher = this.managedTarget(), onReceipt?: (receipt: ManagedStageReceipt) => void): { watcherId: string; nonce: string } | null {
    const watcherId = this.managedTarget();
    if (!identity || !['operationId', 'hostRunId', 'sessionKey', 'nativeSessionId', 'bindingId', 'showEpoch'].every((field) => typeof identity[field as keyof ManagedSpeechIdentity] === 'string' && !!identity[field as keyof ManagedSpeechIdentity]) || !Number.isSafeInteger(identity.bindingRevision) || identity.bindingRevision <= 0) return null;
    if (!watcherId || watcherId !== expectedWatcher || this.outputEpoch !== event.owner.epoch || this.invalidTurns.has(JSON.stringify([event.owner.epoch, event.owner.turn])) || this.managedRecords.has(event.id) || this.operationIds.has(identity.operationId)) return null;
    const nonce = randomUUID();
    const record = { identity: { ...identity }, watcherId, epoch: event.owner.epoch, turn: event.owner.turn, sayId: event.id, nonce, receipt: null, expiresAt: Date.now() + 120_000, wake: new Set<() => void>(), onReceipt, receiptTimer: undefined as NodeJS.Timeout | undefined };
    if (onReceipt) {
      record.receiptTimer = setTimeout(() => { record.onReceipt = undefined; }, 120_000);
      record.receiptTimer.unref();
    }
    this.managedRecords.set(event.id, record);
    this.operationIds.add(identity.operationId);
    // The attempted send remains an unknown operation even if the listener throws.
    this.sendToWatcher(watcherId, { ...event, managed: { protocol: MANAGED_STAGE_PROTOCOL, watcherId, nonce } });
    return { watcherId, nonce };
  }

  managedOutput(id: string) { return this.managedRecords.get(id); }

  watchManagedCancellation(id: string, signal: AbortSignal): void {
    const record = this.managedRecords.get(id);
    if (!record || record.receipt) return;
    const invalidate = () => {
      record.detachAbort?.();
      this.broadcast({ type: 'invalidate', owner: { epoch: record.epoch, turn: record.turn } });
    };
    record.detachAbort = () => signal.removeEventListener('abort', invalidate);
    if (signal.aborted) invalidate();
    else signal.addEventListener('abort', invalidate, { once: true });
  }

  acceptManagedReceipt(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const r = value as ManagedStageReceipt;
    if (Object.keys(value).sort().join(',') !== 'audio,epoch,nonce,protocol,receiptId,sayId,subtitle,turn,watcherId'
      || r.protocol !== MANAGED_STAGE_PROTOCOL || typeof r.receiptId !== 'string' || !r.receiptId || r.receiptId.length > 128
      || !['cleared', 'never_rendered'].includes(r.subtitle) || !['ended', 'stopped', 'not_started', 'failed'].includes(r.audio)) return false;
    const record = this.managedRecords.get(r.sayId);
    if (!record || Date.now() > record.expiresAt || record.watcherId !== r.watcherId || record.epoch !== r.epoch || record.turn !== r.turn || record.nonce !== r.nonce) return false;
    const fields: Array<keyof ManagedStageReceipt> = ['protocol', 'receiptId', 'watcherId', 'epoch', 'turn', 'sayId', 'nonce', 'subtitle', 'audio'];
    if (record.receipt) return fields.every((field) => record.receipt![field] === r[field]);
    if (this.receiptIds.has(r.receiptId)) return false;
    this.receiptIds.set(r.receiptId, r.sayId);
    record.receipt = { ...r };
    const onReceipt = record.onReceipt;
    record.onReceipt = undefined;
    if (record.receiptTimer) clearTimeout(record.receiptTimer);
    record.receiptTimer = undefined;
    onReceipt?.(record.receipt);
    record.detachAbort?.();
    record.detachAbort = undefined;
    for (const wake of record.wake) wake();
    record.wake.clear();
    return true;
  }

  waitManaged(id: string, estimateMs: number, signal: AbortSignal): Promise<ManagedStageReceipt | null> {
    const record = this.managedRecords.get(id);
    if (!record || signal.aborted) return Promise.resolve(null);
    if (record.receipt) return Promise.resolve(record.receipt);
    return new Promise((resolve) => {
      const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); record.wake.delete(finish); resolve(record.receipt); };
      const timer = setTimeout(finish, estimateMs + 15_000);
      record.wake.add(finish);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  outputCapabilities(): { capableSpeakers: number; legacySpeakers: number; capablePreviews: number; legacyPreviews: number } {
    const counts = { capableSpeakers: 0, legacySpeakers: 0, capablePreviews: 0, legacyPreviews: 0 };
    for (const { speaker, capable } of this.listeners.values()) {
      if (speaker && capable) counts.capableSpeakers++;
      else if (speaker) counts.legacySpeakers++;
      else if (capable) counts.capablePreviews++;
      else counts.legacyPreviews++;
    }
    return counts;
  }

  isSpeaker(id: string): boolean {
    return [...this.listeners.values()].some((listener) => listener.speaker && listener.capable && listener.id === id);
  }

  broadcast(event: StageEventInput): void {
    const full = { v: 1, at: Date.now(), ...event } as StageEvent;
    if (full.type === 'invalidate') this.invalidTurns.add(JSON.stringify([full.owner.epoch, full.owner.turn]));
    if (full.type === 'room' || full.type === 'brain' || full.type === 'usage' || full.type === 'media' || full.type === 'board' || full.type === 'orders' || full.type === 'game' || full.type === 'gameStatus' || full.type === 'notice' || full.type === 'stage-design') this.latest.set(full.type, full);
    const owned = full.type === 'output' || full.type === 'invalidate' || (full.type === 'say' && !!full.owner);
    for (const [listen, options] of this.listeners) {
      if (owned && !options.capable) continue;
      try {
        listen(full);
      } catch {
        // 一个舞台页断了不影响别的
      }
    }
  }

  /**
   * 等舞台把这句念完（回执 said）。没有出声的舞台页开着时按估计时长等，节奏照样自然。
   * timeoutMs 是兜底：舞台卡住也不会一直等。
   */
  waitSaid(id: string, estimateMs: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        this.pending.delete(id);
        resolve();
      };
      const timer = setTimeout(finish, this.watchers ? estimateMs + 15_000 : estimateMs);
      signal.addEventListener('abort', finish, { once: true });
      this.pending.set(id, finish);
    });
  }

  said(id: string): void {
    this.pendingAudio.get(id)?.finish('unknown');
    this.pending.get(id)?.();
  }

  waitAudio(id: string, estimateMs: number, signal: AbortSignal): Promise<AudioResult> {
    if (signal.aborted) return Promise.resolve('cancelled');
    const capabilities = this.outputCapabilities();
    if (capabilities.capableSpeakers !== 1 || capabilities.legacySpeakers !== 0) return Promise.resolve('unknown');
    const watcherId = [...this.listeners.values()].find((listener) => listener.speaker && listener.capable)?.id;
    if (!watcherId) return Promise.resolve('unknown');
    return new Promise((resolve) => {
      const finish = (result: AudioResult) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        this.pendingAudio.delete(id);
        resolve(result);
      };
      const abort = () => finish('cancelled');
      const timer = setTimeout(() => finish('timeout'), estimateMs + 15_000);
      signal.addEventListener('abort', abort, { once: true });
      this.pendingAudio.set(id, { watcherId, finish });
    });
  }

  audioResult(id: string, result: 'ended' | 'error', watcherId: string): void {
    const pending = this.pendingAudio.get(id);
    if (pending?.watcherId === watcherId && this.isSpeaker(watcherId)) pending.finish(result);
  }

  /** 一句一句说：谁先要谁先说 */
  /** priority 大的先念（同样大的按先后）：游戏线说的是游戏里此刻的事，排在直播线回观众的话前面 */
  withMic<T>(play: () => Promise<T>, priority = 0): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.micQueue.push({ priority, run: () => Promise.resolve().then(play).then(resolve, reject) });
      this.nextOnMic();
    });
  }

  private micQueue: Array<{ priority: number; run: () => Promise<void> }> = [];
  private micBusy = false;

  private nextOnMic(): void {
    if (this.micBusy || !this.micQueue.length) return;
    let k = 0;
    for (let i = 1; i < this.micQueue.length; i++) if (this.micQueue[i].priority > this.micQueue[k].priority) k = i;
    const [turn] = this.micQueue.splice(k, 1);
    this.micBusy = true;
    void turn.run().finally(() => {
      this.micBusy = false;
      this.nextOnMic();
    });
  }
}
