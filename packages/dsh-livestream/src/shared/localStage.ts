/**
 * 本机舞台控制通道（REQ-023 / FEAT-020-T002）：宿主路由、StageServer 与舞台页共用的
 * 纯数据形状、白名单联合与有界解析。绑定、凭证、命令序号都是宿主/窗口内存态；
 * 这里没有持久化、没有原始设备 ID——舞台只投影临时选项键与可显示名称。
 */

/** 摄像头/麦克风相位：off 未开始、starting 等待授权、on 已开启、error 可重试（带原因） */
export type LocalStageDeviceState = 'off' | 'starting' | 'on' | 'error';
/** 监听相位：needs-audio-unlock 表示浏览器拦住了出声，要到舞台窗口点「开启声音」解锁 */
export type LocalStageMonitorState = 'off' | 'needs-audio-unlock' | 'on' | 'error';
/** 试播状态机：idle → loading → video|game|error → idle（切换使旧素材加载和回调失效，退出幂等） */
export type LocalStageTrialState = 'idle' | 'loading' | 'video' | 'game' | 'error';

/** owner 发给舞台的命令白名单：开/关摄像头、选麦（临时选项键）、开/关麦、监听开/关、全部停止、试播视频/游戏、退出试播 */
export type LocalStageAction =
  | { kind: 'camera-on' }
  | { kind: 'camera-off' }
  | { kind: 'mic-select'; key: string }
  | { kind: 'mic-on' }
  | { kind: 'mic-off' }
  | { kind: 'monitor-on' }
  | { kind: 'monitor-off' }
  | { kind: 'stop-all' }
  | { kind: 'trial-video' }
  | { kind: 'trial-game' }
  | { kind: 'trial-exit' };

/** 麦克风临时选项键 + 可显示名称（不透出原始 deviceId） */
export interface LocalStageMicOption { key: string; label: string }
export interface LocalStageMicOptions {
  selected: string;
  items: LocalStageMicOption[];
  /** 选中麦失效后要求显式重选（独立投影，不寄生全局 reason——并发试播错误不得遮蔽重选入口） */
  needsReselect?: boolean;
}

/** 试播投影（GET 与回执共用）：error 时带原因 */
export interface LocalStageTrial { state: LocalStageTrialState; reason?: string }

/** owner GET 唯一读取的状态投影；bindingId 为空表示无可控窗口 */
export interface LocalStageState {
  bindingId: string;
  /** 窗口就绪确认：attach 成功且收到舞台首条状态回执后才开放控制 */
  ready: boolean;
  /** 状态版本：命令带 expectedRevision 做乐观并发 */
  revision: number;
  camera: LocalStageDeviceState;
  mic: LocalStageDeviceState;
  monitor: LocalStageMonitorState;
  micOptions: LocalStageMicOptions;
  trial: LocalStageTrial;
  /** 已受理、还没被舞台回执确认的操作（超时未确认时带原因，不显示成已停止） */
  pending: { action: LocalStageAction; reason: string } | null;
  /** 顶层可行动原因（未打开可控窗口、绑定断开、本机层被禁用…） */
  reason: string | null;
}

/** 宿主 → 舞台的定向 v1 事件（local-stage-command）：只进当前绑定的窗口，不进 Stage.latest */
export interface LocalStageCommandEvent {
  type: 'local-stage-command';
  bindingId: string;
  seq: number;
  action: LocalStageAction;
}

/** 舞台 → 宿主的回执体：bindingId + 回执凭证 + 应答的命令 seq + 单调 reportSeq + 全量状态快照 */
export interface LocalStageReportBody {
  reportToken: string;
  bindingId: string;
  seq: number;
  reportSeq: number;
  state: LocalStageObservedState;
}

/** 舞台观察到的状态快照（回执里带全量，宿主整体替换） */
export interface LocalStageObservedState {
  camera: LocalStageDeviceState;
  mic: LocalStageDeviceState;
  monitor: LocalStageMonitorState;
  micOptions: LocalStageMicOptions;
  trial: LocalStageTrial;
  /** error 相位的可读原因（有界文字，浏览器原始异常不透传） */
  reason?: string;
}

/** 舞台 → 宿主的 attach 请求体（来源以 HTTP Origin 头为准，不在体内自报） */
export interface LocalStageAttachBody { openToken: string; watcherId: string }

/**
 * 舞台 → 宿主的 reattach 请求体（同窗口刷新/重连后续接原绑定）：
 * 会话凭证只在同一窗口的 sessionStorage 里（刷新存活、关窗即焚），换窗口拿不到；
 * 当前绑定 watcher 仍在线时拒绝（复制标签页不得抢绑）。
 */
export interface LocalStageReattachBody { bindingId: string; sessionToken: string; watcherId: string }

// ── 有界解析（输入一律先过这里；坏形状返回 null，由调用方给固定错误码）────────

const MAX_KEY = 128;
const MAX_TEXT = 200;
const MAX_MIC_OPTIONS = 16;
/** 回执/attach 的 JSON 大小上限：状态投影很小，超出即拒绝 */
export const LOCAL_STAGE_BODY_LIMIT = 16 * 1024;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function boundedString(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.length >= 1 && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v) ? v : null;
}

function boundedText(v: unknown, max = MAX_TEXT): string | undefined {
  return typeof v === 'string' && v.length <= max ? v.replace(/[\u0000-\u001f\u007f]/g, ' ') : undefined;
}

/** 白名单联合解析：未知动作、坏形状、超界选项键一律拒绝 */
export function parseLocalStageAction(value: unknown): LocalStageAction | null {
  if (!isRecord(value)) return null;
  const kind = value.kind;
  switch (kind) {
    case 'camera-on': case 'camera-off': case 'mic-on': case 'mic-off':
    case 'monitor-on': case 'monitor-off': case 'stop-all':
    case 'trial-video': case 'trial-game': case 'trial-exit':
      return { kind };
    case 'mic-select': {
      const key = boundedString(value.key, MAX_KEY);
      return key ? { kind, key } : null;
    }
    default:
      return null;
  }
}

/** owner 命令请求体：{bindingId, expectedRevision, requestId, action} */
export interface LocalStageCommandBody {
  bindingId: string;
  expectedRevision: number;
  requestId: string;
  action: LocalStageAction;
}

export function parseLocalStageCommandBody(value: unknown): LocalStageCommandBody | null {
  if (!isRecord(value)) return null;
  const bindingId = boundedString(value.bindingId, MAX_KEY);
  const requestId = boundedString(value.requestId, MAX_KEY);
  if (!bindingId || !requestId) return null;
  if (!Number.isSafeInteger(value.expectedRevision) || (value.expectedRevision as number) < 0) return null;
  const action = parseLocalStageAction(value.action);
  return action ? { bindingId, expectedRevision: value.expectedRevision as number, requestId, action } : null;
}

/** open 单独一个动作：POST body 就是 {action:'open'}，不带别的键 */
export function parseLocalStageOpenBody(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 1 && value.action === 'open';
}

function parseMicOptions(value: unknown): LocalStageMicOptions | null {
  if (!isRecord(value)) return null;
  const selected = boundedString(value.selected, MAX_KEY);
  if (!selected || !Array.isArray(value.items) || value.items.length > MAX_MIC_OPTIONS) return null;
  if (value.needsReselect !== undefined && typeof value.needsReselect !== 'boolean') return null;
  const items: LocalStageMicOption[] = [];
  for (const entry of value.items) {
    if (!isRecord(entry)) return null;
    const key = boundedString(entry.key, MAX_KEY);
    const label = boundedText(entry.label, 120) ?? '';
    if (!key || !label) return null;
    items.push({ key, label });
  }
  return value.needsReselect === undefined ? { selected, items } : { selected, items, needsReselect: value.needsReselect };
}

function parseObservedState(value: unknown): LocalStageObservedState | null {
  if (!isRecord(value)) return null;
  const camera = value.camera;
  const mic = value.mic;
  const monitor = value.monitor;
  if (camera !== 'off' && camera !== 'starting' && camera !== 'on' && camera !== 'error') return null;
  if (mic !== 'off' && mic !== 'starting' && mic !== 'on' && mic !== 'error') return null;
  if (monitor !== 'off' && monitor !== 'needs-audio-unlock' && monitor !== 'on' && monitor !== 'error') return null;
  const micOptions = parseMicOptions(value.micOptions);
  if (!micOptions) return null;
  const trialValue = isRecord(value.trial) ? value.trial : null;
  const trialState = trialValue?.state;
  if (trialState !== 'idle' && trialState !== 'loading' && trialState !== 'video' && trialState !== 'game' && trialState !== 'error') return null;
  return {
    camera, mic, monitor, micOptions,
    trial: { state: trialState, ...(trialState === 'error' ? { reason: boundedText(trialValue?.reason) } : {}) },
    reason: boundedText(value.reason),
  };
}

/** 舞台回执体解析 */
export function parseLocalStageReportBody(value: unknown): LocalStageReportBody | null {
  if (!isRecord(value)) return null;
  const reportToken = boundedString(value.reportToken, MAX_KEY);
  const bindingId = boundedString(value.bindingId, MAX_KEY);
  if (!reportToken || !bindingId) return null;
  if (!Number.isSafeInteger(value.seq) || (value.seq as number) < 0) return null;
  if (!Number.isSafeInteger(value.reportSeq) || (value.reportSeq as number) < 1) return null;
  const state = parseObservedState(value.state);
  return state ? { reportToken, bindingId, seq: value.seq as number, reportSeq: value.reportSeq as number, state } : null;
}

/** attach 请求体解析（origin 来自 HTTP 头，由路由校验） */
export function parseLocalStageAttachBody(value: unknown): LocalStageAttachBody | null {
  if (!isRecord(value)) return null;
  const openToken = boundedString(value.openToken, MAX_KEY);
  const watcherId = boundedString(value.watcherId, MAX_KEY);
  if (!openToken || !watcherId) return null;
  return { openToken, watcherId };
}

/** reattach 请求体解析（origin 来自 HTTP 头，由路由校验） */
export function parseLocalStageReattachBody(value: unknown): LocalStageReattachBody | null {
  if (!isRecord(value)) return null;
  const bindingId = boundedString(value.bindingId, MAX_KEY);
  const sessionToken = boundedString(value.sessionToken, MAX_KEY);
  const watcherId = boundedString(value.watcherId, MAX_KEY);
  if (!bindingId || !sessionToken || !watcherId) return null;
  return { bindingId, sessionToken, watcherId };
}

/** HTTP Origin 头校验：必须存在、非 null、且为 http(s) 形态（精确相等比对由宿主做） */
export function parseLocalStageOriginHeader(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || !value || value === 'null') return null;
  return /^https?:\/\/[^\s]+$/.test(value) ? value : null;
}

// ── 试播状态机（纯函数，舞台页持有；切换使旧素材加载和回调失效，退出幂等）────────

export interface LocalStageTrialMachine {
  state: LocalStageTrialState;
  /** loading/video/game 时是哪一种素材；idle 为 null */
  kind: 'video' | 'game' | null;
  /** 每次进入 loading 递增：旧素材的加载回调按代次丢弃 */
  generation: number;
  /** error 状态的可读原因 */
  reason?: string;
}

export type LocalStageTrialEvent =
  | { type: 'request-video' }
  | { type: 'request-game' }
  | { type: 'exit' }
  | { type: 'loaded-video' }
  | { type: 'loaded-game' }
  | { type: 'failed'; reason: string }
  /** 宿主侧失效源：正式开播、输出代次变化、失联 */
  | { type: 'invalidate' };

/** 纯状态机：同一代次内 loaded/failed 才生效；切换请求使旧素材加载回调失效；退出与失效幂等 */
export function transitionLocalStageTrial(machine: LocalStageTrialMachine, event: LocalStageTrialEvent): LocalStageTrialMachine {
  switch (event.type) {
    case 'request-video':
      return { state: 'loading', kind: 'video', generation: machine.generation + 1 };
    case 'request-game':
      return { state: 'loading', kind: 'game', generation: machine.generation + 1 };
    case 'exit':
    case 'invalidate':
      return machine.state === 'idle' ? machine : { state: 'idle', kind: null, generation: machine.generation + 1 };
    case 'loaded-video':
      return machine.state === 'loading' && machine.kind === 'video' ? { state: 'video', kind: 'video', generation: machine.generation } : machine;
    case 'loaded-game':
      return machine.state === 'loading' && machine.kind === 'game' ? { state: 'game', kind: 'game', generation: machine.generation } : machine;
    case 'failed':
      return machine.state === 'idle' ? machine : { state: 'error', kind: machine.kind, generation: machine.generation, reason: event.reason.slice(0, MAX_TEXT) };
  }
}

export const initialLocalStageTrial: LocalStageTrialMachine = { state: 'idle', kind: null, generation: 0 };

// ── 连接失效事件（T002）────────────────────────────────────────────
// store 的拆链路径（SSE 断开、pagehide）同步广播；舞台页会话（main.tsx useLocalStageSession）
// 订阅后在途 attach 与打开凭证即焚。放共享模块避免对 store 新增导出（页面级 store mock 的
// 既有测试不受影响），共享模块是叶子、无循环依赖。

let localStageDisconnectHandler: (() => void) | null = null;

/** 舞台页注册连接失效回调（SSE 断开、pagehide 同步触发） */
export function registerLocalStageDisconnect(handler: () => void): void {
  localStageDisconnectHandler = handler;
}

/** store 拆链路径调用：同步广播连接失效（回调异常不打断连接清理） */
export function notifyLocalStageDisconnect(): void {
  try { localStageDisconnectHandler?.(); } catch { /* 失效回调不得打断连接清理 */ }
}
