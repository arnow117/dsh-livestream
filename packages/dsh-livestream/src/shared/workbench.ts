/**
 * 直播工作台的跨端契约（FEAT-018）。
 *
 * 浏览器与 Agent 只看到这里定义的字段：不含凭据、可执行路径、命令行、进程编号、
 * 目标地址或上游原始响应。宿主内部的身份与归属记录留在 dsh/ 侧的 journal 里。
 */

export type WorkbenchServiceId = 'collector' | 'voice';

export type WorkbenchServiceState = 'stopped' | 'starting' | 'running' | 'stopping' | 'failed' | 'unknown';

export interface WorkbenchServiceView {
  id: WorkbenchServiceId;
  state: WorkbenchServiceState;
  /** 实测到的组件版本（yovoice 0.3.1、audio.cpp v0.9.1…）；没测到时为 null */
  version: string | null;
  /** 当前能否接单 / 收数据 */
  accepting: boolean;
  /** 失败或未知的原因（脱敏，可直接给主人看） */
  reason: string | null;
  /** 下一步（脱敏） */
  nextStep: string | null;
  startedAt: number | null;
}

export type WorkbenchAssetState = 'ready' | 'missing' | 'preparing' | 'failed';

export interface WorkbenchAssetView {
  id: 'browser' | 'voice-model';
  state: WorkbenchAssetState;
  version: string | null;
  reason: string | null;
  nextStep: string | null;
}

export type WorkbenchEvidenceState = 'ready' | 'not_ready' | 'unknown';

export interface WorkbenchRoomEvidence {
  state: WorkbenchEvidenceState;
  roomId: string | null;
  reason: string | null;
  observedAt: number | null;
  expiresAt: number | null;
}

export interface WorkbenchVoiceEvidence {
  state: WorkbenchEvidenceState;
  model: string | null;
  /** 选中音色的公开标识（参考音色 id 或设计音色描述摘要），不是私有引用 */
  voiceId: string | null;
  voiceLabel: string | null;
  reason: string | null;
  observedAt: number | null;
  expiresAt: number | null;
}

export interface WorkbenchOperationView {
  opId: string;
  kind: string;
  state: 'running' | 'settled' | 'unknown';
  startedAt: number;
  detail: string | null;
}

/** 个人音色库条目：只给主人看逻辑 id 和名字，上游参考 id 不进浏览器。 */
export interface WorkbenchVoiceLibraryEntry {
  id: string;
  name: string;
  durationSec: number | null;
  applied: boolean;
  createdAt: number;
}

export interface WorkbenchView {
  candidate: { id: string; version: string | null; installedAt: number | null } | null;
  services: Record<WorkbenchServiceId, WorkbenchServiceView>;
  assets: WorkbenchAssetView[];
  room: WorkbenchRoomEvidence;
  voice: WorkbenchVoiceEvidence;
  operations: WorkbenchOperationView[];
  /** 两项证据都有效才为 true */
  startable: boolean;
  /** 不能开始的原因，每条一句 */
  blockers: string[];
  /**
   * 本机彩排的准备结论（FEAT-023）：彩排不需要选平台、保存房间或连采集器，
   * 只要求安装件可用、原操作没有未决结果、语音真的可用。
   */
  rehearsal: { startable: boolean; blockers: string[] };
  voices: WorkbenchVoiceLibraryEntry[];
}

/**
 * 开始意图（FEAT-023）：本机彩排与平台主持分开。
 * - rehearsal：本机彩排。不选平台、不存房间、不连采集器，只接本机模拟观众。
 * - platform：平台主持。房间与语音两项证据都必须有效。
 */
export type WorkbenchStartIntent = 'rehearsal' | 'platform';

export const WORKBENCH_START_INTENTS: readonly WorkbenchStartIntent[] = ['rehearsal', 'platform'];

export function isWorkbenchStartIntent(value: unknown): value is WorkbenchStartIntent {
  return typeof value === 'string' && (WORKBENCH_START_INTENTS as readonly string[]).includes(value);
}

/**
 * 工作台动作。每一项只有一个执行点。
 * FEAT-018 T004：语音与采集分步准备——「prepare-voice」只启动独占语音服务，
 * 采集只在「连接弹幕」（/connect）按需启动，不再有启动两项服务的动作。
 */
export type WorkbenchAction =
  | 'prepare'
  | 'prepare-voice'
  | 'stop-services'
  | 'check-room'
  | 'check-voice'
  | 'start-show'
  | 'stop-show';

/** 个人音色的最小闭环：上传、私有试听、保存、应用。 */
export type PersonalVoiceAction = 'upload' | 'preview' | 'save' | 'apply' | 'remove';

export const WORKBENCH_ACTIONS: readonly WorkbenchAction[] = [
  'prepare', 'prepare-voice', 'stop-services', 'check-room', 'check-voice', 'start-show', 'stop-show',
];

export const PERSONAL_VOICE_ACTIONS: readonly PersonalVoiceAction[] = ['upload', 'preview', 'save', 'apply', 'remove'];

export function isWorkbenchAction(value: unknown): value is WorkbenchAction {
  return typeof value === 'string' && (WORKBENCH_ACTIONS as readonly string[]).includes(value);
}

export function isPersonalVoiceAction(value: unknown): value is PersonalVoiceAction {
  return typeof value === 'string' && (PERSONAL_VOICE_ACTIONS as readonly string[]).includes(value);
}
