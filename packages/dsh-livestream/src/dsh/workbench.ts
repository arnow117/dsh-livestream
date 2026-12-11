import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import type { LiveConnectionState, LivePlatform } from '../core/live';
import { setYovoiceJobJournal, yovoiceClient } from '../body/yovoiceTts';
import { parseDouyinRoomId } from '../shared/liveTarget';
import { PersonalVoiceLibrary } from './personalVoices';
import { WorkbenchJournal } from './workbenchJournal';
import { WorkbenchServices, readInstallManifest, resolveInstallPath, type WorkbenchInstallManifest } from './workbenchServices';
import type {
  WorkbenchOperationView,
  WorkbenchRoomEvidence,
  WorkbenchServiceView,
  WorkbenchStartIntent,
  WorkbenchView,
  WorkbenchVoiceEvidence,
} from '../shared/workbench';

/**
 * 直播工作台（FEAT-018，T004 分步准备）。
 *
 * 三项独立、可失效的就绪证据：房间配置（已保存且格式有效的抖音房间号）、
 * 语音（当前后端、模型、选中音色的实际短句合成 + 队列可接单）、弹幕连接
 * （真实订阅 + 采集器报告目标在播；由房间控制与直播连接状态给出，不再进本类）。
 * 房间与语音有效时即可开始本地舞台；采集只在「连接弹幕」时按需启动。
 *
 * FEAT-023：开始意图分两种。本机彩排（rehearsal）不需要选平台、保存房间或
 * 连采集器，只要安装件可用、原操作没有未决结果、语音真的可用；平台主持
 * （platform）仍要求房间与语音两项证据。两种意图各自持有准备身份，互不顶替。
 */

const VOICE_EVIDENCE_TTL_MS = 5 * 60_000;
const VOICE_PROBE_TEXT = '语音已就绪。';

export interface WorkbenchHost {
  /** 当前平台与已保存的目标房间 */
  target: () => { platform: LivePlatform; roomId: string | null };
  /** 采集操作状态：unknown 表示上一次采集操作结果未确认 */
  roomOperation: () => { state: string; error?: string | null };
  /** 当前直播连接状态 */
  liveState: () => LiveConnectionState;
  subscriptionMatches: (roomId: string) => boolean;
  roomRevision: () => string;
  /** 当前语音配置：后端、模型、选中音色（参考音色时给上游引用，否则给描述） */
  voiceSnapshot: () => { backend: string; model: string; voice: string; referenceId: string | null; appliedVoiceId: string };
  /** 用当前配置真实合成一句；成功即代表当前后端/模型/音色可用 */
  probeVoice: (text: string, signal: AbortSignal) => Promise<void>;
  /** 应用音色（写回设置） */
  applyVoice: (libraryId: string) => void;
  /** 取消本场在途合成与预合成 */
  cancelSpeech: () => Promise<void> | void;
  /** 结束这一场 */
  endShow: () => void;
  /** 断开本插件的房间订阅 */
  disconnectRoom: () => void;
  /** 让在途的房间连接立即失效（下播/收尾用，晚结果不得重新接管） */
  detachRoom: () => void;
}

export interface WorkbenchOptions {
  dataDir: string;
  packageDir: string;
  host: WorkbenchHost;
  log?: (level: 'info' | 'warn', message: string) => void;
}

interface VoiceEvidenceInternal extends WorkbenchVoiceEvidence {
  /** 单调时钟上的到期时刻（毫秒） */
  monotonicExpiresAt: number;
  instanceId: string;
  /** 当前应用的音色库逻辑 id（没有应用时为空串） */
  appliedVoiceId: string;
  snapshot: string;
}

export class Workbench {
  readonly journal: WorkbenchJournal;
  readonly voices: PersonalVoiceLibrary;
  readonly services: WorkbenchServices | null;
  private readonly host: WorkbenchHost;
  private readonly log: (level: 'info' | 'warn', message: string) => void;
  private readonly manifest: WorkbenchInstallManifest | null;
  private readonly installInvalid: boolean;
  private roomEvidence: WorkbenchRoomEvidence = { state: 'not_ready', roomId: null, reason: null, observedAt: null, expiresAt: null };
  private voiceEvidence: VoiceEvidenceInternal = { state: 'not_ready', model: null, voiceId: null, voiceLabel: null, reason: null, observedAt: null, expiresAt: null, monotonicExpiresAt: 0, instanceId: '', appliedVoiceId: '', snapshot: '' };
  private preparation: {
    operationId: string;
    targetGeneration: string;
    session: { id: string; workspaceId: string | null } | null;
    intent: WorkbenchStartIntent;
    legacyPlatform: boolean;
  } | null = null;
  private uploadingVoice = false;

  constructor(options: WorkbenchOptions) {
    this.host = options.host;
    this.log = options.log ?? (() => {});
    this.journal = new WorkbenchJournal(options.dataDir);
    this.voices = new PersonalVoiceLibrary(options.dataDir);
    const installation = readInstallManifest(options.packageDir);
    this.installInvalid = installation.state === 'invalid';
    this.manifest = installation.state === 'installed' ? installation.manifest : null;
    if (this.installInvalid) this.journal.setWriteGuard(() => { throw new Error('安装清单不可验证，不能写入工作台原操作'); });
    this.services = this.manifest
      ? new WorkbenchServices({ manifest: this.manifest, journal: this.journal, log: this.log, installation: { packageDir: options.packageDir, home: dirname(options.dataDir) } })
      : null;
    if (this.services) {
      setYovoiceJobJournal({
        begin: (id) => {
          if (this.journal.hasCorruptFile || this.journal.unresolved().length) throw new Error('存在未确认的原操作');
          return this.journal.begin('voice-job', this.services?.voiceInstanceId ?? null, id).opId;
        },
        settle: (id, terminal) => this.journal.settle(id, `语音任务终态：${terminal}`),
        unknown: (id) => this.journal.markUnknown(id, '语音任务终态未确认'),
      });
    }
  }

  /** 安装件是否已经就位；没有安装件时工作台只剩 UI 与证据检查。 */
  get installed(): boolean { return this.manifest !== null || this.installInvalid; }

  /**
   * 本次准备的开始意图（FEAT-023）：没有准备时为 null。宿主用它核对
   * 「准备的是哪一类」与「这一场要开哪一类」一致，不一致就拒绝开播。
   */
  get preparedIntent(): WorkbenchStartIntent | null {
    return this.preparation?.intent ?? null;
  }

  get candidate(): { id: string; version: string | null; installedAt: number | null } | null {
    if (!this.manifest) return null;
    const at = Date.parse(this.manifest.installedAt);
    return {
      id: this.manifest.candidateId,
      version: this.manifest.candidateVersion,
      installedAt: Number.isFinite(at) ? at : null,
    };
  }

  private serviceView(id: 'collector' | 'voice'): WorkbenchServiceView {
    if (!this.services) {
      return { id, state: 'unknown', version: null, accepting: false,
        reason: this.installInvalid ? '安装清单缺失或损坏' : '还没有安装件',
        nextStep: this.installInvalid ? '保留原数据并核对安装版本' : '先运行安装件', startedAt: null };
    }
    return this.services.view(id);
  }

  private operationViews(): WorkbenchOperationView[] {
    return this.journal.unresolved().map((record) => ({
      opId: record.opId,
      kind: record.kind,
      state: record.state,
      startedAt: record.startedAt,
      detail: record.detail,
    }));
  }

  /** 两项证据的当前结论与不能开始的原因。 */
  view(): WorkbenchView {
    const room = this.roomEvidence;
    const voice = this.voiceEvidence;
    const blockers: string[] = [];
    if (this.installInvalid) blockers.push('安装清单缺失或损坏，请保留原数据并核对安装版本');
    const roomError = this.roomStillValid();
    const voiceError = this.voiceStillValid();
    if (roomError) blockers.push(roomError);
    if (voiceError) blockers.push(voiceError);
    // FEAT-023：本机彩排的缺项单独一份：房间与采集都不在彩排的前提里
    const rehearsalBlockers: string[] = [];
    if (this.installInvalid) rehearsalBlockers.push('安装清单缺失或损坏，请保留原数据并核对安装版本');
    if (this.journal.hasCorruptFile || this.journal.unresolved().length) rehearsalBlockers.push('存在未确认的原操作');
    const rehearsalVoiceError = this.rehearsalVoiceError();
    if (rehearsalVoiceError) rehearsalBlockers.push(rehearsalVoiceError);
    return {
      candidate: this.candidate,
      services: { collector: this.serviceView('collector'), voice: this.serviceView('voice') },
      assets: this.services ? this.services.assets() : [
        { id: 'browser', state: 'missing', version: null, reason: this.serviceView('collector').reason, nextStep: this.serviceView('collector').nextStep },
        { id: 'voice-model', state: 'missing', version: null, reason: this.serviceView('voice').reason, nextStep: this.serviceView('voice').nextStep },
      ],
      room: roomError && room.state === 'ready' ? { ...room, state: 'not_ready', reason: roomError } : { ...room },
      // 语音证据只回浏览器可见的字段：单调时钟到期、实例 id 与应用音色 id 留在宿主。
      voice: {
        state: voiceError && voice.state === 'ready' ? 'not_ready' : voice.state,
        model: voice.model,
        voiceId: voice.voiceId,
        voiceLabel: voice.voiceLabel,
        reason: voiceError && voice.state === 'ready' ? voiceError : voice.reason,
        observedAt: voice.observedAt,
        expiresAt: voice.expiresAt,
      },
      operations: this.operationViews(),
      startable: blockers.length === 0,
      blockers,
      rehearsal: { startable: rehearsalBlockers.length === 0, blockers: rehearsalBlockers },
      voices: this.voices.view(this.host.voiceSnapshot().appliedVoiceId),
    };
  }

  /** 准备：核对缺项。已经备齐时不重复动作。 */
  async prepare(): Promise<WorkbenchView> {
    if (!this.services) return this.view();
    const assets = this.services.assets();
    const missing = assets.filter((asset) => asset.state !== 'ready');
    if (missing.length) {
      this.log('warn', `安装件缺少：${missing.map((asset) => asset.id).join('、')}`);
    }
    return this.view();
  }

  async uploadVoice(name: string, audio: Uint8Array, signal: AbortSignal) {
    if (this.uploadingVoice) throw new Error('音色上传正在进行');
    if (!this.services?.voiceService() || !this.manifest || this.serviceView('voice').state !== 'running') throw new Error('专属语音服务不可用');
    if (this.journal.hasCorruptFile || this.journal.unresolved().length) throw new Error('存在未确认的原操作');
    const instanceId = this.services.voiceInstanceId;
    const endpoint = this.services.voiceService()?.url;
    this.uploadingVoice = true;
    try {
      return await this.voices.upload(name, audio, signal, {
        journal: this.journal,
        instanceId,
        ffprobe: resolveInstallPath(this.manifest.root, this.manifest.media.ffprobe),
        isCurrent: () => this.services?.voiceInstanceId === instanceId && this.services?.voiceService()?.url === endpoint && this.serviceView('voice').state === 'running',
      });
    } finally { this.uploadingVoice = false; }
  }

  /**
   * 准备声音：只启动本安装的独占语音服务并接好端点（FEAT-018 T004）。
   * 不触碰采集：采集只在「连接弹幕」按需启动。
   */
  async prepareVoice(): Promise<WorkbenchView> {
    if (!this.services) return this.view();
    await this.services.start('voice');
    const endpoint = this.services.voiceService();
    if (endpoint) {
      const { setYovoiceEndpoint } = await import('../body/yovoiceTts');
      setYovoiceEndpoint(endpoint.url, endpoint.token);
    }
    return this.view();
  }

  /**
   * 连接弹幕前的按需采集准备：启动（或合流等待）本安装的独占采集服务。
   * 失败时带出可操作的原因；成功只代表服务在跑，不代表房间已在播。
   */
  async ensureCollector(): Promise<void> {
    if (!this.services) throw new Error('还没有安装件，无法启动专属采集');
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.services.start('collector');
      const view = this.services.view('collector');
      if (view.state === 'running') return;
      if (view.state === 'starting') continue;
      throw new Error(view.reason ? `专属采集服务未能启动：${view.reason}` : '专属采集服务未能启动');
    }
    throw new Error('专属采集服务未能在预期时间内就绪，请稍后重试');
  }

  /** 停止两项独占服务：只停本任务启动的进程组。 */
  async stopServices(): Promise<WorkbenchView> {
    this.revokeEvidence('服务已停止');
    await this.host.cancelSpeech();
    if (!this.services) return this.view();
    await this.services.stop();
    const { setYovoiceEndpoint, resetYovoiceClient } = await import('../body/yovoiceTts');
    setYovoiceEndpoint(null, null);
    resetYovoiceClient();
    return this.view();
  }

  /**
   * 房间配置证据（T004）：只核对已保存的抖音房间号是否有效（复用保存时的解析规则）。
   * 不需要采集在跑，也不代表抖音已经在播——实际开播状态由主播在官方直播间或
   * 直播伴侣核对，弹幕连接状态由订阅与采集器观察给出。
   */
  async checkRoom(): Promise<WorkbenchRoomEvidence> {
    const target = this.host.target();
    if (target.platform !== 'douyin') {
      this.roomEvidence = { state: 'not_ready', roomId: null, reason: '当前不是抖音只读接入', observedAt: null, expiresAt: null };
      return this.roomEvidence;
    }
    const roomId = target.roomId;
    if (!roomId) {
      this.roomEvidence = { state: 'not_ready', roomId: null, reason: '还没有保存抖音房间', observedAt: null, expiresAt: null };
      return this.roomEvidence;
    }
    try {
      if (parseDouyinRoomId(roomId) !== roomId) throw new Error('invalid');
    } catch {
      this.roomEvidence = { state: 'not_ready', roomId, reason: '保存的抖音房间号无效，请重新保存', observedAt: null, expiresAt: null };
      return this.roomEvidence;
    }
    this.roomEvidence = { state: 'ready', roomId, reason: null, observedAt: null, expiresAt: null };
    return this.roomEvidence;
  }

  /**
   * 语音证据：用当前后端、模型和选中音色真实合成一句短句，并确认队列可接单。
   * 5 分钟内有效；服务、模型、选中音色或队列状态变化立即失效。
   */
  async checkVoice(): Promise<WorkbenchVoiceEvidence> {
    const snapshot = this.host.voiceSnapshot();
    if (snapshot.backend !== 'yovoice') {
      this.voiceEvidence = { ...this.voiceEvidence, state: 'not_ready', model: snapshot.model, voiceId: null, voiceLabel: null, reason: '当前语音后端不是 yovoice', observedAt: null, expiresAt: null, monotonicExpiresAt: 0, appliedVoiceId: '' };
      return this.voiceEvidence;
    }
    const endpoint = this.services?.voiceService() ?? null;
    if (!endpoint) {
      this.voiceEvidence = { ...this.voiceEvidence, state: 'not_ready', model: snapshot.model, voiceId: null, voiceLabel: null, reason: '语音服务还没有启动', observedAt: null, expiresAt: null, monotonicExpiresAt: 0, appliedVoiceId: '' };
      return this.voiceEvidence;
    }
    const client = yovoiceClient();
    const status = client.status();
    if (status.blocked) {
      this.voiceEvidence = { ...this.voiceEvidence, state: 'unknown', model: snapshot.model, voiceId: null, voiceLabel: null, reason: '上一个语音任务的终态无法确认，请检查服务状态后重试', observedAt: null, expiresAt: null, monotonicExpiresAt: 0, appliedVoiceId: '' };
      return this.voiceEvidence;
    }
    try {
      await this.host.probeVoice(VOICE_PROBE_TEXT, AbortSignal.timeout(90_000));
    } catch (error) {
      const busy = (error as { busy?: boolean }).busy === true;
      this.voiceEvidence = {
        ...this.voiceEvidence,
        state: 'not_ready',
        model: snapshot.model,
        voiceId: null,
        voiceLabel: null,
        reason: busy ? '语音服务正忙，请稍后重试' : `语音合成失败：${(error as Error).message}`,
        observedAt: null,
        expiresAt: null,
        monotonicExpiresAt: 0,
        appliedVoiceId: '',
      };
      return this.voiceEvidence;
    }
    const after = yovoiceClient().status();
    const current = this.host.voiceSnapshot();
    if (after.blocked || after.instanceId !== status.instanceId || this.services?.voiceService()?.url !== endpoint.url
      || JSON.stringify(current) !== JSON.stringify(snapshot)) {
      this.voiceEvidence = { ...this.voiceEvidence, state: 'unknown', model: snapshot.model, voiceId: null, voiceLabel: null, reason: '语音任务终态无法确认', observedAt: null, expiresAt: null, monotonicExpiresAt: 0, appliedVoiceId: '' };
      return this.voiceEvidence;
    }
    const now = performance.now();
    this.voiceEvidence = {
      state: 'ready',
      model: snapshot.model,
      voiceId: snapshot.appliedVoiceId || snapshot.voice.slice(0, 40),
      voiceLabel: snapshot.appliedVoiceId ? '已应用的本人音色' : '声音描述',
      reason: null,
      observedAt: Date.now(),
      expiresAt: Date.now() + VOICE_EVIDENCE_TTL_MS,
      monotonicExpiresAt: now + VOICE_EVIDENCE_TTL_MS,
      instanceId: after.instanceId,
      appliedVoiceId: snapshot.appliedVoiceId,
      snapshot: JSON.stringify(snapshot),
    };
    return this.voiceEvidence;
  }

  /** 两项证据的当前有效性（不重新合成）。 */
  private roomStillValid(): string | null {
    const evidence = this.roomEvidence;
    if (evidence.state === 'unknown') return evidence.reason ?? '房间状态未确认';
    if (evidence.state !== 'ready') return evidence.reason ?? '房间尚未检查';
    const target = this.host.target();
    if (target.platform !== 'douyin' || target.roomId !== evidence.roomId) return '保存的房间已变化，请重新检查';
    try {
      if (parseDouyinRoomId(evidence.roomId ?? '') !== evidence.roomId) return '保存的抖音房间号无效，请重新保存';
    } catch {
      return '保存的抖音房间号无效，请重新保存';
    }
    return null;
  }

  private voiceStillValid(): string | null {
    const evidence = this.voiceEvidence;
    if (evidence.state === 'unknown') return evidence.reason ?? '语音状态未确认';
    if (evidence.state !== 'ready') return evidence.reason ?? '语音尚未就绪';
    if (performance.now() > evidence.monotonicExpiresAt) return '语音证据已过期，请重新检查';
    const snapshot = this.host.voiceSnapshot();
    if (JSON.stringify(snapshot) !== evidence.snapshot) return '语音配置已变化，请重新检查';
    if (snapshot.backend !== 'yovoice') return '语音后端已变化，请重新检查';
    if (snapshot.model !== evidence.model) return '语音模型已变化，请重新检查';
    if (snapshot.appliedVoiceId !== evidence.appliedVoiceId) {
      return '选中的音色已变化，请重新检查';
    }
    const services = this.serviceView('voice');
    if (services.state !== 'running') return '语音服务没有在运行，请重新检查';
    try {
      const status = yovoiceClient().status();
      if (status.blocked || status.instanceId !== evidence.instanceId) return '语音队列或实例已变化，请重新检查';
    } catch { return '语音队列不可用，请重新检查'; }
    return null;
  }

  /**
   * 开始本地舞台前的复核（T004）：房间配置与语音证据有效即可，不要求采集在跑。
   * 返回 ok 时同时记录本次准备的身份与目标代次。
   *
   * FEAT-023：意图决定前提。本机彩排不查房间（彩排与平台、房间无关）；平台主持
   * 仍要房间与语音两项证据。两种意图的准备身份互不顶替。
   */
  verifyStart(intent: WorkbenchStartIntent = 'platform', legacyPlatform = false, expectedOperationId?: string): { ok: true; operationId: string } | { ok: false; error: string; code: string } {
    if (this.installInvalid) return { ok: false, error: '安装清单缺失或损坏，请保留原数据并核对安装版本', code: 'install_invalid' };
    if (this.journal.hasCorruptFile || this.journal.unresolved().length) return { ok: false, error: '存在未确认的原操作', code: 'operation_unknown' };
    if (intent === 'platform' && !legacyPlatform) {
      const roomError = this.roomStillValid();
      if (roomError) return { ok: false, error: `房间尚未就绪：${roomError}`, code: 'room_not_ready' };
      const voiceError = this.voiceStillValid();
      if (voiceError) return { ok: false, error: `语音尚未就绪：${voiceError}`, code: 'voice_not_ready' };
    } else if (intent === 'rehearsal') {
      const voiceError = this.rehearsalVoiceError();
      if (voiceError) return { ok: false, error: `语音尚未就绪：${voiceError}`, code: 'voice_not_ready' };
    }
    const generation = this.targetGeneration(intent);
    const preparation = this.preparation;
    const matching = preparation && preparation.targetGeneration === generation && preparation.intent === intent && preparation.legacyPlatform === legacyPlatform;
    // Rechecking a pending operation must not replace a newer preparation.
    if (expectedOperationId !== undefined && (!matching || preparation.operationId !== expectedOperationId)) {
      return { ok: false, error: '准备身份不匹配', code: 'preparation_mismatch' };
    }
    if (matching) return { ok: true, operationId: preparation.operationId };
    this.preparation = { operationId: randomBytes(12).toString('hex'), targetGeneration: generation, session: null, intent, legacyPlatform };
    return { ok: true, operationId: this.preparation.operationId };
  }

  /**
   * 开始舞台用的语音复核（T004）：证据仍有效时直接用；语音服务没准备、证据
   * 过期或配置变化时，按需启动语音并重新用当前 yovoice 配置真实试音。合成
   * 失败或原操作未决时原样报错，不盲目重试、不启动采集。
   *
   * FEAT-023：没装工作台的部署没有独占语音服务，彩排用本机语音后端
   * （Mac 本地语音或已配置地址的 yovoice），不需要准备服务。
   */
  async refreshVoiceForStart(intent: WorkbenchStartIntent = 'platform'): Promise<{ ok: true } | { ok: false; error: string }> {
    if (intent === 'rehearsal') {
      const backend = this.host.voiceSnapshot().backend;
      // Mac 本地语音不依赖任何服务；没装工作台时 yovoice 也不由这里准备
      if (backend === 'macos' || !this.manifest) {
        const error = this.rehearsalVoiceError();
        return error ? { ok: false, error: `语音尚未就绪：${error}` } : { ok: true };
      }
    }
    const stale = this.voiceStillValid();
    if (!stale) return { ok: true };
    const snapshot = this.host.voiceSnapshot();
    if (snapshot.backend !== 'yovoice') return { ok: false, error: `语音尚未就绪：${stale}` };
    if (this.serviceView('voice').state !== 'running') {
      try {
        await this.prepareVoice();
      } catch (error) {
        return { ok: false, error: `语音尚未就绪：${(error as Error).message}` };
      }
    }
    await this.checkVoice();
    const after = this.voiceStillValid();
    return after ? { ok: false, error: `语音尚未就绪：${after}` } : { ok: true };
  }

  /**
   * 本机彩排的语音前提（FEAT-023）：装了工作台就用独占语音服务的真实证据；
   * 没装就用本机语音后端。房间、采集与平台都不在彩排的前提里。
   */
  private rehearsalVoiceError(): string | null {
    const backend = this.host.voiceSnapshot().backend;
    // Mac 本地语音不需要任何服务
    if (backend === 'macos') return null;
    // 装了工作台：用独占语音服务的真实证据（缺项与恢复动作都在那里）
    if (this.manifest) return this.voiceStillValid();
    if (backend === 'yovoice') {
      try {
        if (yovoiceClient().status().blocked) return '上一个语音任务的终态无法确认，请检查服务状态后重试';
      } catch {
        return '语音队列不可用，请重新检查';
      }
      if (!process.env.YOVOICE_URL) return '语音服务还没有启动，请先配置 yovoice 服务地址';
      return null;
    }
    return '本机彩排需要本机语音后端（Mac 本地语音或 yovoice）';
  }

  bindSession(operationId: string, sessionId: string, workspaceId: string | null): boolean {
    const preparation = this.preparation;
    if (!preparation) return false;
    if (!this.verifyStart(preparation.intent, preparation.legacyPlatform, operationId).ok || preparation.session) return false;
    preparation.session = { id: sessionId, workspaceId };
    return true;
  }

  verifiedSessionBinding(sessionId: string): { operationId: string; workspaceId: string | null } | null {
    const preparation = this.preparation;
    if (preparation?.session?.id !== sessionId || !this.verifyStart(preparation.intent, preparation.legacyPlatform, preparation.operationId).ok) return null;
    return { operationId: preparation.operationId, workspaceId: preparation.session.workspaceId };
  }

  verifySession(sessionId: string): boolean {
    return this.verifiedSessionBinding(sessionId) !== null;
  }

  /** 作废准备身份，下一次开始可以重新准备；原操作结果继续保留在台账里。 */
  invalidatePreparation(operationId?: string): void {
    if (operationId === undefined || this.preparation?.operationId === operationId) this.preparation = null;
  }

  /**
   * 目标代次：已保存房间与语音配置、语音实例的组合（T004：采集启停和连接失败
   * 不换掉代次——场次绑定持续核对相同的目标与语音）。
   *
   * FEAT-023：彩排与平台、房间无关，代次里不含平台和房间——主人改采集配置
   * 不该把正在准备的彩排顶掉；平台主持的代次保持原样。
   */
  private targetGeneration(intent: WorkbenchStartIntent = 'platform'): string {
    const snapshot = this.host.voiceSnapshot();
    const voice = [
      snapshot.model,
      snapshot.backend,
      snapshot.voice,
      snapshot.referenceId,
      snapshot.appliedVoiceId,
      this.services?.voiceInstanceId,
      this.voiceEvidence.instanceId,
    ];
    if (intent === 'rehearsal') return JSON.stringify(['rehearsal', ...voice]);
    return JSON.stringify([
      this.host.target().platform,
      this.roomEvidence.roomId,
      ...voice,
    ]);
  }

  /** 应用音色：写回设置，并同步撤销语音证据（换音色后必须重新检查）。 */
  applyVoice(libraryId: string): void {
    this.host.applyVoice(libraryId);
    this.revokeEvidence('选中的音色已变化，请重新检查');
  }

  /** 同步撤销两项证据：换房、换音色、下播、退出都走这里。 */
  revokeEvidence(reason: string): void {
    this.preparation = null;
    this.roomEvidence = { ...this.roomEvidence, state: 'not_ready', reason, expiresAt: null };
    this.voiceEvidence = { ...this.voiceEvidence, state: 'not_ready', reason, expiresAt: null, monotonicExpiresAt: 0 };
  }

  /**
   * 下播收尾：先同步撤销并让在途房间连接失效（晚结果不得重新接管），再取消
   * 本场合成与预合成，断开本插件的订阅，最后退出本场启动的独占进程。
   * 业务终态与资源终态分别记录。
   *
   * FEAT-023：本机彩排结束时保留主人自己连的房间订阅（彩排没有房间），
   * 只收掉本场与本任务启动的独占进程。
   */
  async stopShow(options?: { keepRoomSubscription?: boolean }): Promise<{ servicesStopped: boolean; operations: WorkbenchOperationView[] }> {
    this.revokeEvidence('本场已结束');
    if (!options?.keepRoomSubscription) this.host.detachRoom();
    this.host.endShow();
    await this.host.cancelSpeech();
    if (!options?.keepRoomSubscription) this.host.disconnectRoom();
    if (this.services) {
      await this.services.stop();
      const { setYovoiceEndpoint, resetYovoiceClient } = await import('../body/yovoiceTts');
      setYovoiceEndpoint(null, null);
      resetYovoiceClient();
    }
    return { servicesStopped: !this.services || (this.serviceView('collector').state === 'stopped' && this.serviceView('voice').state === 'stopped'), operations: this.operationViews() };
  }
}
