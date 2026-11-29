/**
 * 本机媒体流来源与受控执行（REQ-023 / FEAT-020-T002）：舞台页拿摄像头/麦克风的唯一入口。
 *
 * T002 起控件在直播台（跨 origin，经宿主 owner 路由 + 定向 SSE + 回执），舞台页只执行命令、
 * 持有轨道与原始 deviceId，向宿主投影有界的临时选项键和可显示名称。原始设备数据、凭证
 * 不进事件流、不进保存、不进任何远端传输；本页也没有除 attach/report 外的本地舞台网络通道。
 * 本地试播（随包素材）在专用回执里报告，不进正式 /media、/said、/audio。
 */

import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { preview, token } from './store';
import {
  initialLocalStageTrial, transitionLocalStageTrial,
  type LocalStageAction, type LocalStageMicOptions, type LocalStageTrialMachine,
} from '../shared/localStage';

export interface MediaStreamSource {
  /** 显式动作之后才调用（命令保证不会自动请求权限）；constraints 决定要摄像头还是麦克风 */
  start(constraints: MediaStreamConstraints): Promise<MediaStream>;
  /** 释放这个来源启动过的全部轨道（页面隐藏、停止、禁用、迟到取消都走这里） */
  stop(): void;
}

/** PC 摄像头/麦克风：每次 start 都是一次独立的 getUserMedia，stop 统一收回 */
export function createPcMediaSource(): MediaStreamSource {
  const tracks = new Set<MediaStreamTrack>();
  return {
    async start(constraints: MediaStreamConstraints): Promise<MediaStream> {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('这个浏览器不支持摄像头/麦克风采集');
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      for (const track of stream.getTracks()) tracks.add(track);
      return stream;
    },
    stop(): void {
      for (const track of tracks) {
        try { track.stop(); } catch { /* 已停止 */ }
      }
      tracks.clear();
    },
  };
}

/** getUserMedia 错误名 → 可恢复的界面文案（拒绝、占用、找不到都能单独重试） */
export function mediaErrorMessage(error: unknown): string {
  const name = (error as { name?: string } | null)?.name ?? '';
  switch (name) {
    case 'NotAllowedError': case 'SecurityError': case 'NotSupportedError': return '权限被拒绝：在浏览器地址栏重新允许后可重试';
    case 'NotFoundError': return '找不到可用设备';
    case 'OverconstrainedError': return '设备不支持要求的参数';
    case 'NotReadableError': case 'TrackStartError': return '设备被其他程序占用';
    default: return '启动失败：当前浏览器不允许这次采集，可在直播台重试';
  }
}

// ── 受控执行（T002）：命令来自直播台，回执按 reportSeq 单调发布 ─────────────────

/** 等待授权的上限：超时不算「已停止」，按可重试错误报告 */
const AUTH_TIMEOUT_MS = 60_000;
const MAX_MIC_OPTIONS = 16;

type DevicePhase = { state: 'off' } | { state: 'starting' } | { state: 'on' } | { state: 'error'; reason: string };
type MonitorPhase = { state: 'off' } | { state: 'needs-audio-unlock' } | { state: 'on' } | { state: 'error'; reason: string };

/** 舞台页给 React 的快照：试播投影 + 监听是否要解锁（设备细节只进回执，不上屏） */
export interface LocalStageStageSnapshot {
  bound: boolean;
  trial: LocalStageTrialMachine;
  monitorNeedsUnlock: boolean;
}

interface Session { bindingId: string; reportToken: string }

// ── 窗口会话凭证（reattach，T002 后续）：attach 随回执发给本窗口、存本窗口 sessionStorage
// （刷新/整页重载存活，关窗即焚；复制标签页虽能读到，宿主按「原 watcher 仍在线」拒绝续接）。
// 回执凭证仍只在窗口内存，不进 sessionStorage。

const SESSION_STORAGE_KEY = 'ls-session';
const SESSION_KEY_MAX = 128;

/** 读取本窗口的会话凭证；缺 API（测试环境）、坏形状一律按没有处理 */
export function readStageSession(): { bindingId: string; sessionToken: string } | null {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object') return null;
    const { bindingId, sessionToken } = value as { bindingId?: unknown; sessionToken?: unknown };
    const ok = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= SESSION_KEY_MAX;
    return ok(bindingId) && ok(sessionToken) ? { bindingId, sessionToken } : null;
  } catch {
    return null;
  }
}

/** attach 成功后记录会话凭证（同窗口刷新后续接用） */
export function storeStageSession(bindingId: string, sessionToken: string): void {
  try { sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ bindingId, sessionToken })); } catch { /* 存不了就没有同窗口续接 */ }
}

/** 宿主拒绝续接（绑定已换/已清/会话无效）：凭证即焚，回正常打开路径 */
export function clearStageSession(): void {
  try { sessionStorage.removeItem(SESSION_STORAGE_KEY); } catch { /* 没存过 */ }
}

let session: Session | null = null;
let lastSeq = 0;
let reportSeq = 0;
let cameraPhase: DevicePhase = { state: 'off' };
let micPhase: DevicePhase = { state: 'off' };
let monitorPhase: MonitorPhase = { state: 'off' };
/** 舞台持有原始 deviceId；宿主只见这里的临时选项键 */
const micKeyByDeviceId = new Map<string, string>();
const deviceIdByMicKey = new Map<string, string>();
let nextMicKey = 1;
let selectedMicKey = 'default';
/** 选中麦失效后要求显式重选（选择默认项也是显式确认）：在途请求作废、迟到授权丢弃、mic-on 不得静默采默认设备 */
let micReselectRequired = false;
let micOptions: LocalStageMicOptions = { selected: 'default', items: [{ key: 'default', label: '默认麦克风' }] };
let trialMachine: LocalStageTrialMachine = initialLocalStageTrial;
// 设备媒体元素引用：模块级普通对象（不是 React ref —— 本模块单页单实例，命令执行器与 PcLayer 共用）
const videoRef: { current: HTMLVideoElement | null } = { current: null };
const audioRef: { current: HTMLAudioElement | null } = { current: null };

const snapshotSubscribers = new Set<() => void>();
let snapshot: LocalStageStageSnapshot = { bound: false, trial: trialMachine, monitorNeedsUnlock: false };

function currentSnapshot(): LocalStageStageSnapshot {
  return snapshot;
}

function notify(): void {
  snapshot = { bound: !!session, trial: trialMachine, monitorNeedsUnlock: monitorPhase.state === 'needs-audio-unlock' };
  for (const listener of snapshotSubscribers) listener();
}

/** React 读取试播/解锁投影（Scene、Video、Game、解锁按钮、试播角标） */
export function useLocalStageSnapshot(): LocalStageStageSnapshot {
  return useSyncExternalStore((listener) => {
    snapshotSubscribers.add(listener);
    return () => snapshotSubscribers.delete(listener);
  }, currentSnapshot);
}

function observedState(): Record<string, unknown> {
  const errorReason = [cameraPhase.state === 'error' ? cameraPhase.reason : '', micPhase.state === 'error' ? micPhase.reason : ''].find(Boolean);
  return {
    camera: cameraPhase.state,
    mic: micPhase.state,
    monitor: monitorPhase.state,
    micOptions: micReselectRequired ? { ...micOptions, needsReselect: true } : micOptions,
    trial: trialMachine.state === 'error' ? { state: trialMachine.state, reason: trialMachine.reason } : { state: trialMachine.state },
    ...(errorReason ? { reason: errorReason } : {}),
  };
}

/** 回执：有界 JSON、同源、固定路径；失败静默（宿主按 pending 超时标「结果未确认」） */
function report(): void {
  if (!session || preview) return;
  const body = JSON.stringify({
    reportToken: session.reportToken, bindingId: session.bindingId,
    seq: lastSeq, reportSeq: ++reportSeq, state: observedState(),
  });
  void fetch(`/local-stage/report?token=${encodeURIComponent(token)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }).catch(() => {});
}

function ensureSource(): MediaStreamSource {
  return createPcMediaSource();
}

// 每设备独立的请求代次：单设备停止不使另一设备的回调失效；迟到授权按代次丢弃并停轨
const cameraGen = { value: 0 };
const micGen = { value: 0 };
let cameraAuthTimer: ReturnType<typeof setTimeout> | null = null;
let micAuthTimer: ReturnType<typeof setTimeout> | null = null;

function clearAuthTimer(timer: ReturnType<typeof setTimeout> | null): ReturnType<typeof setTimeout> | null {
  if (timer) clearTimeout(timer);
  return null;
}

/** 枚举代次：并发枚举只有最新一次的结果生效（旧枚举晚到不得复活已拔设备） */
const enumerateGen = { value: 0 };

/** 枚举麦克风并重建有界有效选项集合：已消失的设备从有效集合剔除（键映射保留，设备回来沿用原键）；选中键失效回落默认 */
function refreshMicOptions(): void {
  const enumGen = ++enumerateGen.value;
  void navigator.mediaDevices?.enumerateDevices?.().then((devices) => {
    if (enumGen !== enumerateGen.value) return; // 旧枚举晚到：丢弃
    const items: Array<{ key: string; label: string }> = [{ key: 'default', label: '默认麦克风' }];
    const present = new Set<string>();
    for (const device of devices) {
      if (device.kind !== 'audioinput') continue;
      present.add(device.deviceId);
      let key = micKeyByDeviceId.get(device.deviceId);
      if (!key) {
        key = `k${nextMicKey}`;
        nextMicKey += 1;
        micKeyByDeviceId.set(device.deviceId, key);
        deviceIdByMicKey.set(key, device.deviceId);
      }
      items.push({ key, label: (device.label || '麦克风').slice(0, 120) });
      if (items.length >= MAX_MIC_OPTIONS) break;
    }
    // 有效键 = 默认项 + 本次枚举存在的设备；消失设备的键不再出现在列表（也不被选中）
    const validKeys = new Set(items.map((item) => item.key));
    const selected = validKeys.has(selectedMicKey) ? selectedMicKey : 'default';
    if (selected !== selectedMicKey) {
      // 当前选中麦消失（枚举确认）：授权等待期作废在途请求代次（迟到授权丢弃并停轨，不静默
      // 采默认）；采集中不等 track ended，立即清音频引用、复位监听并停轨（ended 稍后触发
      // 只会因 srcObject 已清而幂等返回）。两种情形都要求显式重选——直接重试不得静默改采默认设备。
      if (micPhase.state === 'starting') {
        micGen.value += 1;
        micAuthTimer = clearAuthTimer(micAuthTimer);
        if (audioRef.current) { audioRef.current.srcObject = null; audioRef.current.muted = true; }
        stopAllTracks(micStreams);
        micStreams.length = 0;
        micStream = null;
      } else if (micPhase.state === 'on') {
        if (audioRef.current) { audioRef.current.srcObject = null; audioRef.current.muted = true; }
        monitorGen.value += 1; // 作废在途监听播放回调
        monitorPhase = { state: 'off' };
        stopAllTracks(micStreams);
        micStreams.length = 0;
        micStream = null;
      }
      micReselectRequired = true;
      micPhase = { state: 'error', reason: '所选麦克风已失效：请在直播台重新选择' };
      selectedMicKey = 'default';
    }
    micOptions = { selected, items };
    report();
    notify();
  }).catch(() => { /* 枚举失败保留现有列表 */ });
}

// 设备插拔即时刷新有效集合（麦克风拔出后旧选项键失效）：摄像头开启、或麦克风在采集中/
// 等待授权（关摄像头后已开启的麦克风可继续采集）都必须走枚举确认+清理路径
if (typeof navigator !== 'undefined' && navigator.mediaDevices?.addEventListener) {
  try {
    navigator.mediaDevices.addEventListener('devicechange', () => {
      if (cameraPhase.state === 'on' || micPhase.state === 'on' || micPhase.state === 'starting') refreshMicOptions();
    });
  } catch { /* 不支持则按枚举时机刷新 */ }
}

// 本页持有已授权的流：停止/禁用/失联都要把流里的轨道逐条停掉（不只是解绑元素）。
// Streams 数组记录每一股已授权流（重试覆盖引用后 stop-all 仍能收旧流）。
const cameraStreams: MediaStream[] = [];
const micStreams: MediaStream[] = [];
let cameraStream: MediaStream | null = null;
let micStream: MediaStream | null = null;

function stopAllTracks(streams: (MediaStream | null)[]): void {
  for (const stream of streams) {
    if (!stream) continue;
    for (const track of stream.getTracks()) {
      try { track.stop(); } catch { /* 已停止 */ }
    }
  }
}

function releaseCamera(gen: { value: number } = cameraGen): void {
  gen.value += 1;
  cameraAuthTimer = clearAuthTimer(cameraAuthTimer);
  // 摄像头关了：等授权中的麦克风请求按界面规则一并取消，状态回「未开始」（可重试）
  if (micPhase.state === 'starting') {
    micGen.value += 1;
    micAuthTimer = clearAuthTimer(micAuthTimer);
    micPhase = { state: 'off' };
  }
  if (videoRef.current) videoRef.current.srcObject = null;
  stopAllTracks(cameraStreams);
  cameraStreams.length = 0;
  cameraStream = null;
  cameraPhase = { state: 'off' };
}

function releaseMic(): void {
  micGen.value += 1;
  micAuthTimer = clearAuthTimer(micAuthTimer);
  if (audioRef.current) { audioRef.current.srcObject = null; audioRef.current.muted = true; }
  stopAllTracks(micStreams);
  micStreams.length = 0;
  micStream = null;
  micPhase = { state: 'off' };
  monitorGen.value += 1; // 作废在途监听播放回调
  monitorPhase = { state: 'off' }; // 关麦与全部停止都复位监听；仅显式开监听后播放
}

function stopCameraCommand(): void {
  releaseCamera();
  report();
  notify();
}

function stopMicCommand(): void {
  releaseMic();
  report();
  notify();
}

function stopAllCommand(): void {
  releaseCamera();
  releaseMic();
  trialMachine = transitionLocalStageTrial(trialMachine, { type: 'exit' });
  report();
  notify();
}

function startCameraCommand(): void {
  if (cameraPhase.state === 'starting' || cameraPhase.state === 'on') { report(); return; } // 每设备只允许一个开启请求在途
  cameraPhase = { state: 'starting' };
  const gen = ++cameraGen.value;
  report(); // 权限请求阶段：5 秒内报告已接收
  const myAuthTimer = setTimeout(() => {
    if (gen !== cameraGen.value || cameraPhase.state !== 'starting') return;
    cameraGen.value += 1;
    if (cameraAuthTimer === myAuthTimer) cameraAuthTimer = clearAuthTimer(cameraAuthTimer);
    if (videoRef.current) videoRef.current.srcObject = null;
    cameraPhase = { state: 'error', reason: '等待授权超时：还没有在舞台窗口处理浏览器的摄像头询问' };
    report();
    notify();
  }, AUTH_TIMEOUT_MS);
  cameraAuthTimer = myAuthTimer;
  void ensureSource().start({ video: { width: { ideal: 640 }, height: { ideal: 480 } }, audio: false }).then((stream) => {
    if (cameraAuthTimer === myAuthTimer) cameraAuthTimer = clearAuthTimer(cameraAuthTimer);
    // 迟到授权：摄像头代次已变（停止/取消/超时）→ 立刻停掉整股流
    if (gen !== cameraGen.value) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    const video = videoRef.current;
    if (!video) {
      // 画面位不在（本机层被禁用或被窗口游戏接管）：授权到的轨道立即释放，不算成功
      for (const track of stream.getTracks()) track.stop();
      cameraPhase = { state: 'error', reason: '本机音视频层未启用或被接管：请在运营后台启用后再开' };
      report();
      notify();
      return;
    }
    video.srcObject = stream;
    cameraStreams.push(stream);
    cameraStream = stream;
    cameraPhase = { state: 'on' };
    refreshMicOptions(); // 摄像头授权后枚举的设备才有可用 label
    report();
    notify();
    const [track] = stream.getVideoTracks();
    track?.addEventListener('ended', () => {
      if (video.srcObject !== stream || gen !== cameraGen.value) return;
      video.srcObject = null;
      cameraPhase = { state: 'error', reason: '摄像头已断开或被移除' };
      refreshMicOptions();
      report();
      notify();
    });
  }).catch((error: unknown) => {
    if (cameraAuthTimer === myAuthTimer) cameraAuthTimer = clearAuthTimer(cameraAuthTimer);
    if (gen !== cameraGen.value) return;
    cameraPhase = { state: 'error', reason: mediaErrorMessage(error) };
    report();
    notify();
  });
}

function startMicCommand(): void {
  if (cameraPhase.state !== 'on') { // 防御：宿主已按约束 409；舞台侧不越过「先摄像头」
    micPhase = micPhase.state === 'on' ? micPhase : { state: 'error', reason: '先开启摄像头，再开启麦克风' };
    report();
    notify();
    return;
  }
  if (micPhase.state === 'starting' || micPhase.state === 'on') { report(); return; }
  if (micReselectRequired) {
    // 选中麦失效后必须显式重选：直接重试 mic-on 不得静默改采默认设备
    micPhase = { state: 'error', reason: '所选麦克风已失效：请先在直播台重新选择麦克风' };
    report();
    notify();
    return;
  }
  micPhase = { state: 'starting' };
  const gen = ++micGen.value;
  report();
  const myAuthTimer = setTimeout(() => {
    if (gen !== micGen.value || micPhase.state !== 'starting') return;
    micGen.value += 1;
    if (audioRef.current) { audioRef.current.srcObject = null; audioRef.current.muted = true; }
    micPhase = { state: 'error', reason: '等待授权超时：还没有在舞台窗口处理浏览器的麦克风询问' };
    report();
    notify();
  }, AUTH_TIMEOUT_MS);
  micAuthTimer = myAuthTimer;
  const deviceId = selectedMicKey === 'default' ? undefined : deviceIdByMicKey.get(selectedMicKey);
  void ensureSource().start({ audio: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}) } }).then((stream) => {
    if (micAuthTimer === myAuthTimer) micAuthTimer = clearAuthTimer(micAuthTimer); // 只清自己代次的定时器
    if (gen !== micGen.value) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    const audio = audioRef.current;
    if (!audio) {
      for (const track of stream.getTracks()) track.stop();
      micPhase = { state: 'error', reason: '本机音视频层未启用或被接管：请在运营后台启用后再开' };
      report();
      notify();
      return;
    }
    // 默认静音：主播显式打开「本机监听」才在这一个窗口出声
    stream.getAudioTracks().forEach((track) => { track.enabled = true; });
    audio.srcObject = stream;
    micStreams.push(stream);
    micStream = stream;
    audio.muted = monitorPhase.state !== 'on';
    micPhase = { state: 'on' };
    refreshMicOptions();
    report();
    notify();
    const [track] = stream.getAudioTracks();
    track?.addEventListener('ended', () => {
      if (audio.srcObject !== stream || gen !== micGen.value) return;
      audio.srcObject = null;
      audio.muted = true;
      micPhase = { state: 'error', reason: '麦克风已断开或被移除' };
      monitorGen.value += 1; // 麦轨断开：作废在途监听回调（迟到 play 不得报 on）
      monitorPhase = { state: 'off' };
      report();
      notify();
    });
  }).catch((error: unknown) => {
    if (micAuthTimer === myAuthTimer) micAuthTimer = clearAuthTimer(micAuthTimer);
    if (gen !== micGen.value) return;
    micPhase = { state: 'error', reason: mediaErrorMessage(error) };
    report();
    notify();
  });
}

/** 监听代次：开关/关麦都递增，作废在途的播放结果（旧回调不得在停止后报 on） */
const monitorGen = { value: 0 };

function monitorCommand(on: boolean): void {
  const gen = ++monitorGen.value;
  if (on) {
    if (micPhase.state !== 'on') { report(); return; }
    const audio = audioRef.current;
    if (!audio) { report(); return; }
    audio.muted = false;
    // 监听状态待实际播放确认：浏览器拦住出声时标 needs-audio-unlock，到舞台点「开启声音」解锁
    void audio.play().then(() => {
      if (gen !== monitorGen.value || micPhase.state !== 'on' || monitorPhase.state === 'on') return;
      monitorPhase = { state: 'on' };
      report();
      notify();
    }).catch(() => {
      if (gen !== monitorGen.value || micPhase.state !== 'on' || monitorPhase.state === 'on') return;
      audio.muted = true;
      monitorPhase = { state: 'needs-audio-unlock' };
      report();
      notify();
    });
    return;
  }
  // 关监听：立即静音（作废在途播放），不再仅因状态投影滞后而跳过
  if (audioRef.current) audioRef.current.muted = true;
  if (monitorPhase.state === 'off') { report(); notify(); return; }
  monitorPhase = { state: 'off' };
  report();
  notify();
}

/** 舞台解锁按钮：监听被浏览器拦住时，点「开启声音」恢复同一窗口播放 */
export function resumeLocalStageMonitor(): void {
  if (monitorPhase.state !== 'needs-audio-unlock') return;
  const audio = audioRef.current;
  if (!audio) return;
  const gen = ++monitorGen.value;
  audio.muted = false;
  void audio.play().then(() => {
    if (gen !== monitorGen.value) return;
    monitorPhase = { state: 'on' };
    report();
    notify();
  }).catch(() => {
    if (gen !== monitorGen.value) return;
    audio.muted = true;
    report();
    notify();
  });
}

function selectMicCommand(key: string): void {
  // 选择在关闭或可重试状态应用；开着的时候不换；键必须在**当前有效集合**里（拔出后拒绝并提示重选）
  if (micPhase.state === 'on' || micPhase.state === 'starting') { report(); return; }
  if (!micOptions.items.some((item) => item.key === key)) {
    // 失效键（宿主旧投影受理了舞台新清单里已消失的选项）：只影响麦克风——回报「请重新选择」，
    // 摄像头相位与轨道不动；**必须同时置重选门**（独立投影）：否则确认按钮消失、
    // 「重试」会静默改采默认设备（P1：失效选麦静默回退）
    micPhase = { state: 'error', reason: '所选麦克风已失效：请在直播台重新选择' };
    micReselectRequired = true;
    selectedMicKey = 'default';
    micOptions = { ...micOptions, selected: 'default' };
    report();
    notify();
    return;
  }
  selectedMicKey = key;
  if (micReselectRequired) {
    // 重选确认：解除重选门，并同步收敛设备行错误态（消失错误已被显式选择取代，不再滞留）
    micReselectRequired = false;
    micPhase = { state: 'off' };
  }
  micOptions = { ...micOptions, selected: key };
  report();
  notify();
}

/** 宿主定向命令入口（store 分发）：只处理当前绑定、按序递增的命令 */
export function handleLocalStageCommand(event: { bindingId: string; seq: number; action: LocalStageAction }): void {
  if (!session || event.bindingId !== session.bindingId) return;
  if (event.seq <= lastSeq) return;
  lastSeq = event.seq;
  const action = event.action;
  switch (action.kind) {
    case 'camera-on': return startCameraCommand();
    case 'camera-off': return stopCameraCommand();
    case 'mic-select': return selectMicCommand(action.key);
    case 'mic-on': return startMicCommand();
    case 'mic-off': return stopMicCommand();
    case 'monitor-on': return monitorCommand(true);
    case 'monitor-off': return monitorCommand(false);
    case 'stop-all': return stopAllCommand();
    case 'trial-video':
      trialMachine = transitionLocalStageTrial(trialMachine, { type: 'request-video' });
      report();
      notify();
      return;
    case 'trial-game':
      trialMachine = transitionLocalStageTrial(trialMachine, { type: 'request-game' });
      report();
      notify();
      return;
    case 'trial-exit':
      trialMachine = transitionLocalStageTrial(trialMachine, { type: 'exit' });
      report();
      notify();
      return;
  }
}

/** 正式开播、输出代次变化：试播清除（store 失效源） */
export function invalidateLocalStageTrial(): void {
  const next = transitionLocalStageTrial(trialMachine, { type: 'invalidate' });
  if (next === trialMachine) return;
  trialMachine = next;
  report();
  notify();
}

/** attach 成功：保存仅本窗口内存的回执凭证，并立刻回一次初始状态 */
export function bindLocalStageSession(binding: Session): void {
  session = binding;
  lastSeq = 0;
  reportSeq = 0;
  report();
  notify();
}

/** 连接失效、pagehide、卸载：清空绑定和设备状态（旧凭证不自动恢复） */
export function detachLocalStage(): void {
  if (!session && cameraPhase.state === 'off' && micPhase.state === 'off' && trialMachine.state === 'idle') return;
  session = null;
  lastSeq = 0;
  reportSeq = 0;
  releaseCamera();
  releaseMic();
  trialMachine = transitionLocalStageTrial(trialMachine, { type: 'exit' });
  notify();
}

/** 本机层被禁用或窗口游戏接管：只回收设备轨道，保留绑定（宿主会另行报告原因） */
export function releaseLocalStageTracks(): void {
  if (cameraPhase.state === 'off' && micPhase.state === 'off') return;
  releaseCamera();
  releaseMic();
  report();
  notify();
}

// ── 试播（T002）：随包素材的加载与释放；专用回执，不进正式媒体/游戏广播 ─────────

/** 试播素材加载成功（同一代次才生效；切换请求使旧回调失效） */
export function notifyTrialLoaded(kind: 'video' | 'game', generation: number): void {
  if (generation !== trialMachine.generation || trialMachine.state !== 'loading' || trialMachine.kind !== kind) return;
  trialMachine = transitionLocalStageTrial(trialMachine, kind === 'video' ? { type: 'loaded-video' } : { type: 'loaded-game' });
  report();
  notify();
}

/** 素材缺失或无法解码：不算成功，直播台可重试或退出 */
export function notifyTrialFailed(reason: string, generation: number): void {
  if (generation !== trialMachine.generation) return;
  const next = transitionLocalStageTrial(trialMachine, { type: 'failed', reason });
  if (next === trialMachine) return;
  trialMachine = next;
  report();
  notify();
}

function trialAssetUrl(file: 'video.webm' | 'game.html'): string {
  return `/local-stage-trial/${file}?token=${encodeURIComponent(token)}`;
}

/** 试播视频：随包静音片段，在本页播放；退出/切换即停轨释放。错误显示在画面位，不记成功。
 *  加载回调按试播代次重绑（同类型重试不重新挂载也换新一代次）；隐藏槽不报成功。 */
export function TrialVideo() {
  const { trial } = useLocalStageSnapshot();
  const ref = useRef<HTMLVideoElement | null>(null);
  const generation = trial.generation;
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const myGeneration = generation;
    // 隐藏槽（布局里 hidden 的残留槽）不算成功画面位
    if (video.closest('.ls-hidden')) return;
    const onPlaying = () => notifyTrialLoaded('video', myGeneration);
    const onError = () => notifyTrialFailed('试播素材无法解码或已缺失', myGeneration);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('error', onError);
    return () => {
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('error', onError);
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
  }, [generation]);
  if (trial.state === 'error') {
    return <div className="ls-video ls-trial"><div className="ls-trial-note" role="status">本地试播失败：{trial.reason ?? '素材加载失败'}。可在直播台重试或退出。</div></div>;
  }
  return (
    <div className="ls-video ls-trial">
      {/* generation 作 key：同类型重试强制重挂载，加载回调与新代次一一对应 */}
      <video key={generation} ref={ref} src={trialAssetUrl('video.webm')} muted loop playsInline autoPlay preload="auto" />
      <span className="ls-trial-tag">本地试播</span>
    </div>
  );
}

/** 试播游戏：GameSource 本地网页变体——无脚本、无外部资源的 sandbox iframe，无权访问父页面。
 *  成功以「一次成功读取（含示例标记的 200 正文）」为准渲染；iframe onLoad 仅确认挂载；
 *  按试播代次重跑预检（同类型重试不重新挂载也换新一代次）；隐藏槽不报成功。 */
export function TrialGame() {
  const { trial } = useLocalStageSnapshot();
  const generation = trial.generation;
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const myGeneration = generation;
    // 先读取并确认随包示例在位（404/断外网/错误页都不算成功），再挂 iframe。
    // 用 GET 不用 HEAD：部分浏览器/代理组合下 HEAD 错误响应不回传 JS，GET 的投递是实打实的。
    void fetch(trialAssetUrl('game.html')).then(async (res) => {
      if (cancelled) return;
      const text = res.ok ? await res.text().catch(() => '') : '';
      if (res.ok && text.includes('本地游戏示例')) setReady(true);
      else notifyTrialFailed(res.ok ? '试播示例内容校验失败' : '试播示例缺失', myGeneration);
    }).catch(() => {
      if (!cancelled) notifyTrialFailed('试播示例加载失败', myGeneration);
    });
    return () => { cancelled = true; setReady(false); };
  }, [generation]);
  if (trial.state === 'error') {
    return <div className="ls-game ls-trial"><div className="ls-trial-note" role="status">本地试播失败：{trial.reason ?? '素材加载失败'}。可在直播台重试或退出。</div></div>;
  }
  return (
    <div className="ls-game ls-trial">
      {ready && (
        <iframe
          key={generation}
          className="ls-game-frame"
          src={`${trialAssetUrl('game.html')}&v=${generation}`}
          title="本地试播游戏示例"
          sandbox=""
          referrerPolicy="no-referrer"
          onLoad={(event) => {
            const frame = event.currentTarget;
            if (frame.closest('.ls-hidden')) return;
            notifyTrialLoaded('game', generation);
          }}
        />
      )}
      <span className="ls-trial-tag">本地试播</span>
    </div>
  );
}

// ── PC 层画面（T002 后只剩输出）：摆在本机音视频区域里（随舞台缩放），控件在直播台 ──

export function PcLayer() {
  // 控制台预览（preview=1）和嵌入的 iframe（编辑器预览）不执行设备命令，也不会有任何采集
  const [embedded] = useState(() => preview || window.self !== window.top);
  useEffect(() => { if (embedded) detachLocalStage(); }, [embedded]);
  if (embedded) return null;
  return (
    <div className="ls-pc-region-media">
      <video ref={videoRef} className="ls-pc-video" autoPlay playsInline muted />
      <audio ref={audioRef} autoPlay />
    </div>
  );
}
