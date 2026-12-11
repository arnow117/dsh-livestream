import { createRehearsalHandler } from './rehearsal';
import { storeChannel, storeSessionControl } from './runtime';
import { sameStoreBinding } from './storeChannel';

// Do not create bound sessions until the host owns the v2 coordination lifecycle.
import { mergeQuerySettings } from '../shared/readOnlyQuery';
import { parseOperationsSave } from '../shared/operations';
import { OperationsConflict } from './operations';
import { installPrivateRegistration, registrationReader } from './registrationPrivate';
import { useStandaloneSession, validateSessionContextSaveRequest, type SessionContextRecord, type SessionContextStateView } from '../shared/sessionContext';
import {
  SESSION_CONTEXT_ISSUE_TEXT,
  currentRecord,
  readSnapshot,
  refreshHealth,
  removeSnapshotFile,
  recheckSessionContext,
  snapshotForSession,
  snapshotView,
  wasSkillLoaded,
  stateView as sessionContextStateView,
  setResumeNote,
  validateSaveCandidate,
  verifyManagedOnair,
} from './sessionContext';
import { createManagedSession, generateSessionId, nativeCreateFailure, type CreateSessionOutcome } from './sessionContextSessions';
import { isAgentEntryStarted } from './agentHealth';

/** 宿主没有装载直播预设时给主人的话：说清事实与可做的动作，不回显内部组成。 */
const PRESET_UNAVAILABLE_MESSAGE = '宿主没有装载直播预设（安装件缺少宿主依赖或预设未就绪）：请重新安装或重新加载工作台后重试';
import type { SessionCreateRecord, SessionPlatformTarget } from './workbenchJournal';
import { bumpQueryCredentialGeneration, resolveQueryCredential } from './queryCredential';
import { queryTurns, type QueryTurn } from './queryTurns';
/**
 * dsh-livestream 根插件（宿主端）：开舞台服务器，给控制台（网页端 client.tsx）用的路由。
 *
 *   GET  /api/dsh-livestream/state      直播状态、设置、舞台地址、能选的角色和模板
 *   POST /api/dsh-livestream/settings   改设置（房间号、角色、模板、音色……）
 *   POST /api/dsh-livestream/connect    连直播间（用 DSH 凭据里的 B 站 Cookie）    /disconnect 断开
 *   POST /api/dsh-livestream/onair      开播 { sessionId }：她直播用的会话（控制台开好的），身体先推开场    /offair 下播（先道别）
 *   POST /api/dsh-livestream/owner      主人跟她说话（排在弹幕前面）
 *   POST /api/dsh-livestream/simulate   模拟观众：不开直播间也能试（弹幕、礼物、进场……）
 *   GET  /api/dsh-livestream/events     控制台的事件流（SSE）：直播间事件、她说的话、大脑状态
 *
 * 盯她的会话、念她说的话、往会话里推事情的部分在 agent 子插件（./agent.ts），挂在「大肥鱼直播」预设下。
 */

import { checkObs, connectObs } from '../body/obs';
import { pollQrLogin, startQrLogin, whoIs } from '../body/biliLogin';
import { SIMULATED_PREFIX } from '../body/show';
import type { LiveEvent, LiveUser } from '../core/live';
import type { GameSource, StageEvent } from '../stage/protocol';
import { splitByMood } from '../core/moodText';
import { speakable } from '../core/speakable';
import { GUEST_VOICE } from '../body/voices';
import { mergeTtsSettings } from '../shared/ttsSettings';
import { synthesizeYovoice } from '../body/yovoiceTts';
import { parseDouyinRoomId } from '../shared/liveTarget';
import { assertBiliCurrent, beginBiliOperation, biliOperationsActive, inBiliOperation, invalidateTarget } from '../shared/biliOperations';
import { normalizeDouyinBridgeUrl } from '../core/platforms/douyin/douyinSource';
import { DouyinRoomControl } from './douyinRoomControl';
import { applySettingsPatch as applyPublicChatSettingsPatch, isRegistrationConfigured } from '../publicChat/settings';
import { PublicChatHost } from '../publicChat/publicChatHost';
import type { RoomControlSnapshot } from '../shared/roomControl';
import { isWorkbenchStartIntent, type WorkbenchStartIntent } from '../shared/workbench';
import { ASSET_LIMITS, ASSET_SLOTS } from '../shared/stageDesign';
import { parseStageDesignSave, parseStageDesignUpload, StageDesignConflict, StageDesignUnavailable } from './stageDesign';
import { activeOperations, frozenPersonas, legacyLiveSnapshot, archiveLegacyPersonaEvidence, agentReady, applyStageDesignNames, asr, broadcast, cookie, createRoomControl, dataDir, DEFAULT_BOARD, DOUYIN_BOARD, hooks, localRehearsal, localStage, operations, placeGame, publicChatBridge, publishBoard, publishNotice, publishStageDesign, reclaimLocalStageIfBlocked, rehearsalHostActive, SECRETS, sessionTools, setRehearsalHost, setRoomControl, social, stageDesignStore, stageDesignView, takeLive, currentCharacter, currentMoods, dm, packs, prepareSpeech, previewSpeech, queryServiceStatus, server, setActiveOperations, settings, show, updateSettings, workbench, type BlockedViewer, type Pace, type Settings } from './runtime';
import { localStageFailure } from './localStage';
import { parseLocalStageCommandBody, parseLocalStageOpenBody } from '../shared/localStage';

export const name = 'dsh-livestream';
export const inject = ['connection'];

type HostContext = {
  connection: {
    admit(request: Request): { peer: object } | { rejection: number };
    fetch: { register(route: unknown): () => void };
  };
  effect(effect: () => () => void | Promise<void>, label?: string): unknown;
  get?(name: string): any;
  plugin: any;
  [service: string]: any;
};

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const fail = (message: string, status = 400) => json({ ok: false, error: message }, status);
function makeRoomControlSnapshot(roomControl: DouyinRoomControl): RoomControlSnapshot {
  const active = show.hub.currentConfig;
  const platform = active?.platform ?? settings.livePlatform;
  return {
    controlRevision: roomControl.revision,
    target: { platform, roomId: active?.roomId ?? (platform === 'douyin' ? settings.douyinRoomId || null : settings.roomId) },
    bridge: 'unknown',
    collector: 'unknown',
    subscription: show.status().live.state,
    operation: roomControl.operation,
    targetLocked: roomControl.locked || show.isOnAir || !!show.hub.currentConfig || biliOperationsActive() || broadcast.hasActivity,
    ...(roomControl.locked ? { lockReason: '采集操作尚未完成或结果未确认' } : {}),
  };
}

async function body<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    return {} as T;
  }
}

async function controlBody<T>(request: Request): Promise<T | null> {
  if (!request.body) return {} as T;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 64 * 1024) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    if (!raw.trim()) return {} as T;
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as T : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

/** 有界的原始字节请求体（录音上传）：超过上限直接拒绝，不读完。 */
async function binaryBody(request: Request, limit: number): Promise<Uint8Array | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
  return size ? Buffer.concat(chunks) : null;
}

type BroadcastSession = { sessionId: string; confirmedTarget: SessionPlatformTarget | null };
let broadcastSession: BroadcastSession | null = null;

function activeBroadcastSession(): BroadcastSession | null {
  return broadcast.hasActivity ? broadcastSession : null;
}

function broadcastState() {
  return { ...broadcast.status(), sessionId: broadcastSession?.sessionId ?? null };
}

function currentSessionTarget(): SessionPlatformTarget {
  const platform = settings.livePlatform;
  const roomId = platform === 'douyin' ? settings.douyinRoomId || null
    : settings.roomId === null ? null : String(settings.roomId);
  return { platform, roomId, revision: settings.platformTargetRevision };
}

function makeState(roomControl: DouyinRoomControl) {
  let douyinBridgeUrl: string;
  try {
    douyinBridgeUrl = normalizeDouyinBridgeUrl(process.env.DSH_LIVESTREAM_DOUYIN_BRIDGE_URL ?? 'http://127.0.0.1:8757');
  } catch {
    douyinBridgeUrl = '采集地址无效，请检查部署配置';
  }
  return {
    ok: true,
    show: show.status(),
    broadcast: broadcastState(),
    settings: {
      livePlatform: settings.livePlatform, douyinRoomId: settings.douyinRoomId, roomId: settings.roomId,
      character: settings.character, template: settings.template, voice: settings.voice, tts: settings.tts,
      readOnlyQueries: settings.readOnlyQueries, publicChat: settings.publicChat, stagePort: settings.stagePort,
      rehearsalVideoEnabled: settings.rehearsalVideoEnabled, exampleSourceEnabled: settings.exampleSourceEnabled,
      exampleToolEnabled: settings.exampleToolEnabled,
      idleAfterSec: settings.idleAfterSec, gameChatGapSec: settings.gameChatGapSec, distillModel: settings.distillModel,
      ownRooms: settings.ownRooms, broadcast: localRehearsal ? false : settings.broadcast, areaId: settings.areaId,
      liveTitle: settings.liveTitle, pushProtocol: settings.pushProtocol, streamKbps: settings.streamKbps,
      liveCover: settings.liveCover, asrPython: settings.asrPython, asrModel: settings.asrModel,
      boardText: settings.boardText, noticeText: settings.noticeText, pace: settings.pace, blocked: settings.blocked,
    },
    publicChatSettings: settings.publicChat,
    runtime: { localRehearsal, ttsBackend: settings.tts.backend },
    // REQ-023：舞台设计只读视图（已保存快照 + 当前外观默认文案）
    stageDesign: stageDesignView(),
    douyinBridgeUrl,
    roomControl: makeRoomControlSnapshot(roomControl),
    // FEAT-018：直播工作台的两项服务、两项证据、缺项与原操作。
    workbench: workbench.view(),
    // FEAT-006：显式去掉内部 bindings，owner 只见 saved/config/health/active 视图
    sessionContext: sessionContextStateView() as SessionContextStateView,
    stageUrl: server.url,
    characters: packs.list('characters'),
    templates: packs.list('templates'),
    asr: { available: asr.available },
    defaultBoard: DEFAULT_BOARD,
    douyinDefaultBoard: DOUYIN_BOARD,
  };
}

/** dsh-game 给的画面来源：只认约定里的两种，别的当没有 */
/** 控制台填的节奏：空的项删掉（回到自动），秒数夹在 0～600，一次回几位 1～5，欢迎可以填 off */
function cleanPace(raw: Record<string, unknown>): Pace {
  const sec = (v: unknown) => (v === '' || v === null || v === undefined || !Number.isFinite(Number(v)) ? undefined : Math.max(0, Math.min(600, Math.round(Number(v)))));
  const welcome = raw.welcomeSec === 'off' ? 'off' : sec(raw.welcomeSec);
  const thanks = sec(raw.thanksSec), follow = sec(raw.followSec);
  const picks = sec(raw.chatPicks);
  return {
    ...(welcome !== undefined ? { welcomeSec: welcome } : {}),
    ...(thanks !== undefined ? { thanksSec: thanks } : {}),
    ...(follow !== undefined ? { followSec: follow } : {}),
    ...(picks !== undefined ? { chatPicks: Math.max(1, Math.min(5, picks)) } : {}),
  };
}

/** 控制台填的黑名单：UID 是数字串；同一个 UID 只留一条 */
function cleanBlocked(raw: unknown): BlockedViewer[] {
  const out = new Map<string, BlockedViewer>();
  for (const item of Array.isArray(raw) ? raw : []) {
    const b = item as Partial<BlockedViewer>;
    const uid = String(b.uid ?? '').trim();
    if (!/^\d{1,20}$/.test(uid)) continue;
    out.set(uid, { uid, name: String(b.name ?? '').trim().slice(0, 40), why: String(b.why ?? '').trim().slice(0, 200), at: Number(b.at) || Date.now() });
  }
  return [...out.values()];
}

function gameSource(value: unknown): GameSource | null {
  const v = value as { url?: unknown; window?: unknown; overlay?: unknown } | null;
  const web = (x: unknown): x is string => typeof x === 'string' && /^https?:\/\//.test(x);
  if (v && web(v.url)) return { url: v.url };
  if (v && typeof v.window === 'string' && v.window) return { window: v.window, ...(web(v.overlay) ? { overlay: v.overlay } : {}) };
  return null;
}

let simSeq = 0;
/** 模拟观众：控制台里填的名字和文字 → 一条直播事件 */
function simulated(input: { kind?: string; name?: string; text?: string; gift?: string; count?: number; yuan?: number; guard?: number }): LiveEvent | null {
  const name = (input.name ?? '').trim() || '模拟观众';
  const user: LiveUser = { id: `${SIMULATED_PREFIX}${name}`, name, ...(input.guard ? { guardLevel: input.guard } : {}) };
  // FEAT-023：模拟输入标明来源。它不是平台事件，也没有平台的原事件证明；
  // 本机彩排只接这种输入，舞台与话题都看得出它是模拟的。
  const base = { id: `sim-${Date.now()}-${++simSeq}`, platform: settings.livePlatform, origin: 'simulated' as const, ts: Date.now(), user };
  switch (input.kind) {
    case 'chat': return input.text?.trim() ? { ...base, kind: 'chat', text: input.text.trim() } : null;
    case 'gift': return { ...base, kind: 'gift', giftName: input.gift || '小花花', count: input.count ?? 1, valueYuan: settings.livePlatform === 'douyin' ? 0 : input.yuan ?? 0.1, ...(settings.livePlatform === 'douyin' ? { valueKnown: false } : {}) };
    case 'superchat': return settings.livePlatform === 'bilibili' && input.text?.trim() ? { ...base, kind: 'superchat', text: input.text.trim(), valueYuan: input.yuan ?? 30 } : null;
    case 'membership': return settings.livePlatform === 'douyin' ? null : { ...base, kind: 'membership', levelName: '舰长', level: 3, count: 1, valueYuan: 138 };
    case 'enter': return { ...base, kind: 'enter' };
    case 'follow': return { ...base, kind: 'follow' };
    default: return null;
  }
}

/** 舞台的谢幕画面放多久（stage/store.ts 的 ENDING_MS 是 16 秒）：放完再停推流 */
const ENDING_SCENE_MS = 17_000;

/** 断多久以内算重启（接着播）；更久就当上一场已经结束了 */
const RESUME_WITHIN_MS = 10 * 60_000;

/**
 * 插件起来时，上次停下的那一场还没收尾：恢复她的会话（DSH 的 sessionController 从磁盘接回来，
 * 她的 agent 起来以后推消息、念话的那套也就接上了）、重连直播间、接上还在推的 OBS，告诉她断了多久。
 */
async function resumeLive(ctx: HostContext, stopped: () => boolean): Promise<void> {
  if (localRehearsal || settings.livePlatform !== 'bilibili') return;
  if (storeChannel.configured && (await storeChannel.binding()).status !== 'unbound') return;
  const lease = beginBiliOperation();
  try {
    await inBiliOperation(lease, async () => {
      // A legacy Douyin snapshot may be needed to recover its session identity later.
      // Never consume it merely because the current setting changed to Bilibili.
      if ((legacyLiveSnapshot() as { platform?: unknown } | null)?.platform === 'douyin') return;
      const saved = takeLive();
      if (!saved || saved.platform === 'douyin' || typeof saved.roomId === 'string') return;
      // FEAT-006：管理会话显式跳过自动恢复；旧安装未使用新增配置时保留原恢复行为
      if (currentRecord() || readSnapshot(saved.sessionId).ok) {
        setResumeNote('已恢复直播会话设置，请手动开始新会话');
        show.closeStale(saved);
        return;
      }
      if (Date.now() - saved.at > RESUME_WITHIN_MS) {
        show.closeStale(saved);
        return;
      }
      // DSH 的服务和她的 agent 要一会儿才起来：最多等一分钟
      const deadline = Date.now() + 60_000;
      let resumed = false;
      while (!stopped() && Date.now() < deadline) {
        assertBiliCurrent();
        const controller = ctx.get?.('sessionController');
        if (controller?.agents?.resolveAgent) {
          const result = await controller.agents.resolveAgent(saved.sessionId).catch((err: Error) => ({ error: err }));
          if (!('error' in result)) { resumed = true; break; }
          console.warn(`[dsh-livestream] 恢复她的会话失败：${String(result.error?.message ?? result.error)}`);
          break;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
      if (!resumed || stopped()) {
        show.closeStale(saved);
        return;
      }
      // 等 agent 子插件把推消息的钩子装上
      while (!stopped() && Date.now() < deadline && !agentReady()) await new Promise((r) => setTimeout(r, 500));
      const roomCookie = saved.roomId ? await cookie() : '';
      assertBiliCurrent();
      if (stopped() || show.isOnAir || broadcast.hasActivity) return;
      if (saved.roomId) show.connect(saved.roomId, roomCookie, settings.ownRooms.includes(saved.roomId));
      assertBiliCurrent();
      if (saved.activeOperations) {
        try {
          if (frozenPersonas.read(saved.sessionId) === null) {
            const persona = saved.activeOperations.script.persona;
            frozenPersonas.write(saved.sessionId, sessionTools.persona?.(saved.sessionId, persona) ?? persona ?? '');
          }
        } catch (error) { hooks.log('warn', `恢复直播人设快照失败：${(error as Error).message}`); }
      }
      const previousOperations = activeOperations;
      setActiveOperations(saved.activeOperations);
      try { show.resumeLive(saved); }
      catch (error) { setActiveOperations(previousOperations); throw error; }
      if (saved.broadcasting && saved.roomId) {
        const target = currentSessionTarget();
        broadcastSession = {
          sessionId: saved.sessionId,
          confirmedTarget: target.roomId === String(saved.roomId) ? target : null,
        };
        await broadcast.adopt(saved.roomId);
      }
      assertBiliCurrent();
      const pushing = saved.broadcasting ? `，推流${broadcast.streaming ? '接上了' : '没接上（OBS 已经不在推了）'}` : '（彩排，没在推流）';
      console.warn(`[dsh-livestream] 接着播：会话 ${saved.sessionId}，断了 ${Math.round((Date.now() - saved.at) / 1000)} 秒${pushing}`);
    });
  } finally {
    lease.release();
  }
}

function cancelNativeQueryTurn(lease: QueryTurn): void {
  const agent = lease.agent as {
    status?: string;
    session?: { snapshotEvents(): Array<{ type: string; data?: { turn?: number } }> };
    cancel?: (cause: { kind: 'user' }, options: { keepInbox: true }) => void;
  };
  if (agent.status !== 'running' || !agent.session || !agent.cancel || lease.callerSignal.aborted) return;
  try {
    const events = agent.session.snapshotEvents();
    const lastStart = events.findLastIndex((event) => event.type === 'turn/start');
    if (lastStart < 0 || events[lastStart].data?.turn !== lease.turn) return;
    if (events.slice(lastStart + 1).some((event) => event.type === 'turn/end' && event.data?.turn === lease.turn)) return;
    agent.cancel({ kind: 'user' }, { keepInbox: true });
  } catch {
    // Local output is already invalidated; an unavailable native session must
    // not authorize cancelling a different turn or undo that invalidation.
  }
}

export function apply(ctx: HostContext): void {
  // Preserve legacy recovery evidence before any resume effect or route can consume it.
  archiveLegacyPersonaEvidence();
  ctx.effect(() => () => storeSessionControl.close(), 'dsh-livestream store coordination');
  // FEAT-023：本机彩排没有平台来源，也不提供对外发言能力——公屏主机整体不启用。
  const publicChat = new PublicChatHost(() => settings.publicChat.enabled && settings.livePlatform === 'douyin' && !localRehearsal && !show.isRehearsal,
    () => settings.publicChat.reply, () => show.currentSession,
    (kind) => kind === 'welcome' ? settings.publicChat.welcome : settings.publicChat.thanks,
    () => settings.douyinRoomId || null,
    // FEAT-016：登记只在总开关+登记开关+逐字固定入口齐备时认领肯定问询。
    () => settings.publicChat.enabled && isRegistrationConfigured(settings.publicChat.registration));
  const syncPublicChatLive = () => {
    const config = show.hub.currentConfig;
    const startedAtMs = show.liveEpochStartedAtMs;
    if (show.isOnAir && !show.isRehearsal && !show.isEnding && settings.livePlatform === 'douyin' && config?.platform === 'douyin'
      && config.roomId === settings.douyinRoomId && show.streamEpochId && startedAtMs !== null) {
      publicChat.setLive({ roomId: config.roomId, epoch: show.streamEpochId, startedAtMs });
    } else {
      publicChat.invalidate();
    }
  };
  ctx.effect(() => {
    publicChatBridge.onLiveStarted = syncPublicChatLive;
    const onInvalidated = () => publicChat.invalidate();
    const rememberReply = (messageId: string, agent: object, event: object) => publicChat.rememberReply(messageId, agent, event);
    const forgetReply = (messageId: string) => publicChat.forgetReply(messageId);
    const beginReply = (agent: object, turn: string, signal: AbortSignal, messages: Array<{ id?: string }>) =>
      publicChat.beginReply(agent, turn, signal, messages);
    const replyAvailable = (agent: object, signal: AbortSignal) => publicChat.replyAvailable(agent, signal);
    const sendReply = (agent: object, signal: AbortSignal, text: unknown) => publicChat.sendReply(agent, signal, text);
    Object.assign(publicChatBridge, { onLiveInvalidated: onInvalidated, rememberReply, forgetReply, beginReply, replyAvailable, sendReply });
    const offState = show.hub.onOutputInputState((state, previous) => {
      publicChat.inputChanged(state, previous);
      if (state === 'connected') syncPublicChatLive();
    });
    const offEvent = show.hub.onDouyinSourceEvent((event, ingress) => {
      if (!show.isRehearsal) publicChat.originalEvent(event, ingress);
    });
    if (show.hub.isConnected) publicChat.inputChanged('connected', 'idle');
    syncPublicChatLive();
    return async () => {
      if (publicChatBridge.onLiveStarted === syncPublicChatLive) publicChatBridge.onLiveStarted = null;
      if (publicChatBridge.onLiveInvalidated === onInvalidated) publicChatBridge.onLiveInvalidated = null;
      if (publicChatBridge.rememberReply === rememberReply) publicChatBridge.rememberReply = null;
      if (publicChatBridge.forgetReply === forgetReply) publicChatBridge.forgetReply = null;
      if (publicChatBridge.beginReply === beginReply) publicChatBridge.beginReply = null;
      if (publicChatBridge.replyAvailable === replyAvailable) publicChatBridge.replyAvailable = null;
      if (publicChatBridge.sendReply === sendReply) publicChatBridge.sendReply = null;
      offState();
      offEvent();
      await publicChat.close();
    };
  }, 'dsh-livestream public chat');
  const privateBinding = registrationReader(dataDir);
  const registrationState = () => ({
    enabled: settings.registrationEnabled === true,
    revision: Number.isSafeInteger(settings.registrationRevision ?? 0) && (settings.registrationRevision ?? 0) >= 0 ? settings.registrationRevision ?? 0 : null,
    state: settings.registrationEnabled !== true ? 'disabled' : privateBinding.capture() ? 'recheck' : 'unconfigured',
  });
  const privateRegistration = {
    capture() {
      const state = registrationState(); const binding = privateBinding.capture();
      return state.enabled && state.revision !== null && binding
        ? { ...binding, fingerprint: `${state.revision}:${binding.fingerprint}` } : null;
    },
    async current(snapshot: NonNullable<ReturnType<typeof privateBinding.capture>>, signal: AbortSignal) {
      const [revision, fingerprint] = snapshot.fingerprint.split(':');
      const state = registrationState();
      if (!state.enabled || String(state.revision) !== revision || !fingerprint) return false;
      const valid = await privateBinding.current({ ...snapshot, fingerprint }, signal);
      return valid && registrationState().enabled && String(registrationState().revision) === revision;
    },
    async read(snapshot: NonNullable<ReturnType<typeof privateBinding.capture>>, signal: AbortSignal) {
      const [revision, fingerprint] = snapshot.fingerprint.split(':');
      const state = registrationState();
      if (!state.enabled || String(state.revision) !== revision || !fingerprint) return null;
      const result = await privateBinding.read({ ...snapshot, fingerprint }, signal);
      return registrationState().enabled && String(registrationState().revision) === revision ? result : null;
    },
  };
  ctx.effect(() => {
    let stopped = false;
    let dispose: (() => void) | undefined;
    if (ctx.get?.('typert') && typeof ctx.plugin === 'function') {
      void installPrivateRegistration(ctx, privateRegistration).then((close) => { if (stopped) close(); else dispose = close; }).catch(() => {});
    }
    return () => { stopped = true; dispose?.(); };
  }, 'dsh-livestream private registration');
  const roomControl = createRoomControl();
  const roomControlSnapshot = () => makeRoomControlSnapshot(roomControl);
  const state = () => makeState(roomControl);
  ctx.effect(() => {
    setRoomControl(roomControl);
    return () => roomControl.dispose();
  }, 'dsh-livestream room control');
  ctx.effect(() => {
    const secret = async (name: string) => {
      const credentials = ctx.get?.('credentials');
      const hit = credentials ? await credentials.resolve(name).catch(() => undefined) : undefined;
      return hit?.value ?? process.env[name] ?? '';
    };
    const setSecret = async (name: string, value: string) => {
      const credentials = ctx.get?.('credentials');
      if (!credentials?.set) throw new Error('这个 DSH 没有凭据服务，存不了');
      await credentials.set(name, value);
    };
    const offReference = ctx.on?.('credentials/reference-updated', (ref: string) => {
      bumpQueryCredentialGeneration();
      if (ref === 'GLM_CODING_PLAN_API_KEY') queryTurns.invalidateAll();
    });
    const offRecord = ctx.on?.('credentials/record-updated', () => {
      bumpQueryCredentialGeneration();
      queryTurns.invalidateAll();
    });
    hooks.secret = secret;
    hooks.setSecret = setSecret;
    return () => {
      offReference?.();
      offRecord?.();
      if (hooks.secret === secret) hooks.secret = async (name) => process.env[name] ?? '';
      if (hooks.setSecret === setSecret) hooks.setSecret = async () => { throw new Error('这个 DSH 没有凭据服务，存不了'); };
    };
  }, 'dsh-livestream credentials');
  ctx.effect(() => {
    server.start().catch((err) => console.warn(`[dsh-livestream] 舞台服务器起不来（端口 ${settings.stagePort}）：${(err as Error).message}`));
    return () => server.stop();
  }, 'dsh-livestream stage server');
  let endingBroadcast: { broadcastGeneration: number; sessionGeneration: number; timer: NodeJS.Timeout } | null = null;
  function cancelBroadcastEnding(): void {
    if (endingBroadcast) clearTimeout(endingBroadcast.timer);
    endingBroadcast = null;
  }

  function stopBroadcastAfterEnding(): void {
    if (!broadcast.streaming) return;
    const broadcastGeneration = broadcast.currentGeneration;
    const sessionGeneration = show.currentSessionGeneration;
    if (endingBroadcast?.broadcastGeneration === broadcastGeneration && endingBroadcast.sessionGeneration === sessionGeneration) return;
    cancelBroadcastEnding();
    const ending = { broadcastGeneration, sessionGeneration, timer: setTimeout(waitForStage, 1000) };
    endingBroadcast = ending;

    const stillOriginal = () => broadcast.hasActivity && broadcast.currentGeneration === broadcastGeneration
      && show.currentSessionGeneration === sessionGeneration;
    function waitForStage() {
      if (endingBroadcast !== ending) return;
      if (!stillOriginal()) {
        endingBroadcast = null;
        return;
      }
      ending.timer = show.isOnAir ? setTimeout(waitForStage, 1000) : setTimeout(stopOriginal, ENDING_SCENE_MS);
    }
    function stopOriginal() {
      if (endingBroadcast !== ending) return;
      endingBroadcast = null;
      if (stillOriginal() && !show.isOnAir) {
        void broadcast.stop().catch((error) => hooks.log('warn', `谢幕后停推失败：${(error as Error).message}`));
      }
    }
  }
  ctx.effect(() => () => {
    cancelBroadcastEnding();
    show.dispose();
  }, 'dsh-livestream show');
  // 断点续播：上次停下时还在播（DSH 重启、更新插件），接着播
  ctx.effect(() => {
    let stopped = false;
    void resumeLive(ctx, () => stopped).catch((err) => console.warn(`[dsh-livestream] 接着播失败：${(err as Error).message}`));
    return () => { stopped = true; };
  }, 'dsh-livestream resume');
  ctx.effect(() => () => asr.close(), 'dsh-livestream asr');
  // 直播身体：给 dsh-game 用（约定见 docs/game-live-contract.md）。在播时她的话由这里念、游戏画面由这里放上舞台
  ctx.provide('liveBody', {
    get onAir() { return show.isOnAir; },
    attention: (signal: AbortSignal) => show.waitAttention(signal),
    showGame: (source: unknown) => show.showGame(gameSource(source)),
  });
  ctx.effect(() => () => show.showGame(null), 'dsh-livestream game screen');

  const biliRoutes = new Set(['account', 'login start', 'login poll', 'broadcast start', 'broadcast stop', 'obs check']);
  const route = (path: string, methods: string[], handler: (request: Request) => Response | Promise<Response>, label: string) =>
    ctx.effect(() => ctx.connection.fetch.register({
      path, methods, requestBody: 'buffered',
      fetch: async (request: Request) => {
        if (!biliRoutes.has(label)) return handler(request);
        if (settings.livePlatform !== 'bilibili' || localRehearsal) {
          if (label === 'account') return json({ ok: true, account: null });
          return fail('当前模式不使用 B 站或 OBS');
        }
        const lease = beginBiliOperation();
        try {
          const response = await inBiliOperation(lease, () => handler(request));
          if (label !== 'broadcast stop') lease.assertCurrent();
          return response;
        } finally {
          lease.release();
        }
      },
    }), label);


  // Connection Gateway authenticates the request and rejects non-owner peers before registered routes.
  const rehearsal = createRehearsalHandler({
    readInput: controlBody,
    available: () => !!workbench.candidate && settings.livePlatform === 'douyin'
      && settings.tts.backend === 'yovoice' && workbench.view().services.voice.state === 'running'
      && !!workbench.services?.voiceService(),
    onAir: () => show.isOnAir,
    epoch: () => show.streamEpochId,
    model: () => settings.distillModel,
    operations: () => operations.view(),
    legacyProductsAllowed: async () => !storeChannel.configured || (await storeChannel.binding()).status === 'unbound',
    tts: () => settings.tts,
    context: ctx,
    speech: previewSpeech,
  });
  route('/api/dsh-livestream/rehearsal', ['POST'], rehearsal, 'rehearsal');

  route('/api/dsh-livestream/state', ['GET'], async () => {
    const credential = await resolveQueryCredential(ctx.get?.('credentials'), process.env.GLM_CODING_PLAN_API_KEY);
    return json({ ...state(), queryCredential: credential.status, queryService: queryServiceStatus });
  }, 'state');

  // Never expose the legacy catalog when binding cannot be established. Recheck
  // after pagination so a late A response cannot be used after switching to B.
  type ProductPlan = { key: string; storeId?: string; ids: string[]; currentId: string | null };
  let plannedProducts: ProductPlan | null = null;
  let latestCreatedSession: string | null = null;
  const planKey = (catalog: { status: string; bindingId?: string; bindingRevision?: number }) =>
    catalog.status === 'local' ? 'local' : catalog.status === 'bound' ? `${catalog.bindingId}:${catalog.bindingRevision}` : null;
  const selectedPlan = (catalog: { status: string; storeId?: string; bindingId?: string; bindingRevision?: number }) => {
    const key = planKey(catalog);
    if (!key) return { ids: [] as string[], currentId: null as string | null };
    if (show.isOnAir && activeOperations?.sessionId === show.currentSession) {
      const expected = snapshotForSession(activeOperations.sessionId)?.storeBinding;
      if ((key === 'local' && expected) || (key !== 'local' && (!expected || expected.storeId !== catalog.storeId || `${expected.bindingId}:${expected.bindingRevision}` !== key))) return { ids: [] as string[], currentId: null as string | null };
      return { ids: activeOperations.productIds ?? (activeOperations.productId ? [activeOperations.productId] : []), currentId: activeOperations.productId };
    }
    return plannedProducts?.key === key && plannedProducts.storeId === catalog.storeId ? { ids: plannedProducts.ids, currentId: plannedProducts.currentId } : { ids: [] as string[], currentId: null as string | null };
  };
  const nativeSessionView = () => {
    const sessionId = (show.isOnAir ? show.currentSession : null) ?? latestCreatedSession;
    if (!sessionId) return { status: 'none' as const };
    const found = ctx.get?.('agents')?.get?.(sessionId);
    const agent = found?.session ? found : found?.agent;
    try {
      const header = agent?.session?.header?.cwd;
      const effective = agent?.session && ctx.get?.('workingDirectory')?.get?.(agent.session);
      if (typeof header === 'string' && header && header === effective) return { status: 'verified' as const, sessionId, cwd: header };
    } catch { /* report unknown below */ }
    return { status: 'unverified' as const, sessionId };
  };
  const ownerOperations = async () => {
    const local = operations.view();
    const empty = { revision: 0, items: [] };
    if (!storeChannel.configured) return { operations: local, catalog: { status: 'local' as const } };
    const binding = await storeChannel.binding();
    if (binding.status === 'unbound') return { operations: local, catalog: { status: 'local' as const } };
    if (binding.status !== 'bound') return { operations: { ...local, products: empty }, catalog: { status: 'unavailable' as const } };
    const catalog = await storeChannel.catalog(binding);
    const current = await storeChannel.binding();
    if (!catalog || current.status !== 'bound' || !sameStoreBinding(binding, current)) {
      return { operations: { ...local, products: empty }, catalog: { status: 'unavailable' as const } };
    }
    // The service origin comes only from host configuration, never the request.
    let origin: string | null = null;
    try {
      const url = new URL(process.env.DSH_STORE_WEB_URL || process.env.DSH_STORE_URL || '');
      if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) origin = url.origin;
    } catch { /* missing trusted origin: show catalog without edit links */ }
    const items = catalog.items.map((item) => ({
      id: item.skuId, name: item.name, aliases: item.aliases,
      details: `${item.priceFen === null ? '未设置直播价' : `直播价 ¥${(item.priceFen / 100).toFixed(2)}`} · ${item.onSale ? '在售' : '停售'}`,
      productId: item.productId, priceFen: item.priceFen, onSale: item.onSale,
      editUrl: origin ? `${origin}/admin/stores/${encodeURIComponent(binding.storeId)}?productId=${encodeURIComponent(item.productId)}` : null,
    }));
    return { operations: { ...local, products: { revision: catalog.catalogRevision, items } }, catalog: { status: 'bound' as const, storeId: binding.storeId, bindingId: binding.bindingId, bindingRevision: binding.bindingRevision } };
  };

  route('/api/dsh-livestream/operations', ['GET', 'POST'], async (request) => {
    try {
      const voice = () => ({ revision: settings.operationsVoiceRevision ?? 0, appliedId: settings.tts.yovoiceVoiceId || null });
      if (request.method === 'GET') {
        const result = await ownerOperations();
        let roles: 'available' | 'unavailable' = 'unavailable';
        if (result.catalog.status === 'bound') {
          const before = await storeChannel.binding();
          if (before.status === 'bound') { try { await storeChannel.skills(before); roles = 'available'; } catch { /* unavailable */ } }
          const actual = await storeChannel.binding();
          if (before.status !== 'bound' || !sameStoreBinding(before, actual) || before.storeId !== result.catalog.storeId || before.bindingId !== result.catalog.bindingId || before.bindingRevision !== result.catalog.bindingRevision) return json({ ok: true, operations: { ...result.operations, products: { revision: 0, items: [] } }, catalog: { status: 'unavailable' }, active: activeOperations ? { ...activeOperations, productId: null, productIds: [] } : activeOperations, selectionAvailable: false, plan: { ids: [], currentId: null }, sessionContext: sessionContextStateView(), nativeSession: nativeSessionView(), roles: { status: 'unavailable', greetingAvailable: false, salesAvailable: false, greetingLoaded: false, salesLoaded: false }, voice: voice(), registration: registrationState() });
        }
        const active = activeOperations;
        const sessionBinding = active && snapshotForSession(active.sessionId)?.storeBinding;
        const selectionAvailable = result.catalog.status === 'local' ? !sessionBinding
          : result.catalog.status === 'bound' && !!sessionBinding
            && sessionBinding.storeId === result.catalog.storeId && sessionBinding.bindingId === result.catalog.bindingId
            && sessionBinding.bindingRevision === result.catalog.bindingRevision;
        const native = nativeSessionView();
        const skillSession = native.status !== 'none' ? native.sessionId : null;
        const skillBinding = skillSession ? snapshotForSession(skillSession)?.storeBinding : null;
        const skillMatches = result.catalog.status === 'bound' && !!skillBinding && skillBinding.storeId === result.catalog.storeId && skillBinding.bindingId === result.catalog.bindingId && skillBinding.bindingRevision === result.catalog.bindingRevision;
        const tools = skillSession && skillMatches ? sessionTools.storeRoles?.(skillSession) : undefined;
        if (skillSession) roles = skillMatches && !!tools?.greeting && !!tools?.sales ? 'available' : 'unavailable';
        const greetingAvailable = skillSession ? !!skillMatches && tools?.greeting === true : roles === 'available';
        const salesAvailable = skillSession ? !!skillMatches && tools?.sales === true : roles === 'available';
        return json({ ok: true, ...result, voice: voice(), active: active && !selectionAvailable ? { ...active, productId: null } : active, selectionAvailable,
          plan: selectedPlan(result.catalog), nativeSession: native, sessionContext: sessionContextStateView(),
          roles: { status: roles, greetingAvailable, salesAvailable,
            greetingLoaded: !!skillSession && skillMatches && wasSkillLoaded(skillSession, 'store-greeting'),
            salesLoaded: !!skillSession && skillMatches && wasSkillLoaded(skillSession, 'store-sales-guide') }, registration: registrationState() });
      }
      const body = await controlBody<unknown>(request);
      if (body && typeof body === 'object' && !Array.isArray(body) && (body as Record<string, unknown>).domain === 'show-products') {
        const choice = body as Record<string, unknown>;
        if (Object.keys(choice).sort().join(',') !== 'currentId,domain,ids,key,revision' || !Array.isArray(choice.ids)
          || choice.ids.length > 500 || !choice.ids.every((id) => typeof id === 'string') || new Set(choice.ids).size !== choice.ids.length
          || !(choice.currentId === null || typeof choice.currentId === 'string') || (choice.currentId !== null && !choice.ids.includes(choice.currentId))) return fail('场次选品无效');
        const result = await ownerOperations();
        const key = planKey(result.catalog);
        if (!key || choice.key !== key || choice.revision !== result.operations.products.revision || choice.ids.some((id) => !result.operations.products.items.some((item) => item.id === id))) return fail('门店或商品已变化，请重新读取', 409);
        if (storeChannel.configured) {
          const binding = await storeChannel.binding();
          const latestKey = binding.status === 'unbound' ? 'local' : binding.status === 'bound' ? `${binding.bindingId}:${binding.bindingRevision}` : null;
          if (latestKey !== key || (binding.status === 'bound' && result.catalog.status === 'bound' && binding.storeId !== result.catalog.storeId)) return fail('门店已变化，请重新读取', 409);
        }
        if (show.isOnAir) {
          const active = activeOperations;
          const expected = active && snapshotForSession(active.sessionId)?.storeBinding;
          if (!active || active.sessionId !== show.currentSession || (key === 'local' ? !!expected : !expected || result.catalog.status !== 'bound' || expected.storeId !== result.catalog.storeId || `${expected.bindingId}:${expected.bindingRevision}` !== key)) return fail('门店或场次已变化，请新开会话', 409);
          setActiveOperations({ ...active, productIds: choice.ids as string[], productId: choice.currentId as string | null });
        } else {
          plannedProducts = { key, ...(result.catalog.status === 'bound' ? { storeId: result.catalog.storeId } : {}), ids: choice.ids as string[], currentId: choice.currentId as string | null };
        }
        return json({ ok: true, ...result, active: activeOperations, plan: selectedPlan(result.catalog) });
      }
      if (body && typeof body === 'object' && !Array.isArray(body) && (body as Record<string, unknown>).domain === 'current-product') {
        const choice = body as Record<string, unknown>;
        if (Object.keys(choice).length !== 2 || !Object.hasOwn(choice, 'id') || (choice.id !== null && typeof choice.id !== 'string')) return fail('商品选择无效');
        if (!show.isOnAir || !activeOperations || activeOperations.sessionId !== show.currentSession) return fail('请先开始场次', 409);
        const sessionId = activeOperations.sessionId;
        const result = await ownerOperations();
        if (!show.isOnAir || !activeOperations || activeOperations.sessionId !== sessionId || show.currentSession !== sessionId) return fail('场次已变化，请重新读取', 409);
        if (result.catalog.status === 'unavailable') return fail('门店商品不可用，请重新读取', 503);
        if (result.catalog.status === 'bound') {
          const sessionBinding = snapshotForSession(activeOperations.sessionId)?.storeBinding;
          const actual = await storeChannel.binding();
          if (!sessionBinding || actual.status !== 'bound' || !sameStoreBinding(sessionBinding, actual) || result.catalog.storeId !== actual.storeId || result.catalog.bindingId !== actual.bindingId || result.catalog.bindingRevision !== actual.bindingRevision) return fail('门店已变化，请新开会话', 409);
        }
        if (result.catalog.status === 'local' && snapshotForSession(sessionId)?.storeBinding) return fail('门店已变化，请新开会话', 409);
        if (choice.id !== null && !result.operations.products.items.some((item) => item.id === choice.id)) return fail('商品不存在', 409);
        if (!show.isOnAir || !activeOperations || activeOperations.sessionId !== sessionId || show.currentSession !== sessionId) return fail('场次已变化，请重新读取', 409);
        setActiveOperations({ ...activeOperations, productId: choice.id as string | null, productIds: choice.id && !activeOperations.productIds?.includes(choice.id as string) ? [...(activeOperations.productIds ?? []), choice.id as string] : activeOperations.productIds });
        return json({ ok: true, ...await ownerOperations(), active: activeOperations });
      }
      if (body && typeof body === 'object' && !Array.isArray(body) && (body as Record<string, unknown>).domain === 'registration') {
        const choice = body as Record<string, unknown>; const state = registrationState();
        if (Object.keys(choice).length !== 3 || typeof choice.enabled !== 'boolean' || !Number.isSafeInteger(choice.expectedRevision) || Number(choice.expectedRevision) < 0) return fail('登记设置无效');
        if (state.revision === null || state.revision >= Number.MAX_SAFE_INTEGER) return fail('登记版本无效', 503);
        if (choice.expectedRevision !== state.revision) return fail('登记设置已变化，请刷新后重试', 409);
        if (choice.enabled && !privateBinding.capture()) return fail('缺少已批准的本机登记绑定', 409);
        updateSettings({ registrationEnabled: choice.enabled, registrationRevision: state.revision + 1 });
        return json({ ok: true, ...await ownerOperations(), voice: voice(), active: activeOperations, registration: registrationState() });
      }
      if (body && typeof body === 'object' && !Array.isArray(body) && (body as Record<string, unknown>).domain === 'voice') {
        const choice = body as Record<string, unknown>;
        if (Object.keys(choice).length !== 3 || !Object.hasOwn(choice, 'expectedRevision') || !Object.hasOwn(choice, 'id')
          || !Number.isSafeInteger(choice.expectedRevision) || Number(choice.expectedRevision) < 0 || typeof choice.id !== 'string' || !choice.id) return fail('音色选择无效');
        if (!Number.isSafeInteger(voice().revision) || voice().revision < 0) return fail('音色版本无效', 503);
        if (choice.expectedRevision !== voice().revision) return fail('音色已被修改，请刷新后重试', 409);
        if (!workbench.voices.saved(choice.id)) return fail('没有这个音色', 404);
        workbench.applyVoice(choice.id);
        return json({ ok: true, ...await ownerOperations(), voice: voice(), active: activeOperations });
      }
      const input = parseOperationsSave(body);
      if (!input) return fail('运营资料无效');
      if (input.domain === 'products' && storeChannel.configured && (await storeChannel.binding()).status !== 'unbound') return fail('绑定门店时请在门店维护商品', 409);
      operations.save(input);
      return json({ ok: true, ...await ownerOperations(), active: activeOperations });
    } catch (error) {
      if (error instanceof OperationsConflict) return fail(error.message, 409);
      return fail('运营资料不可用；原文件已保留，请检查本机数据', 503);
    }
  }, 'operations');

  // ── 舞台设计（REQ-023 / FEAT-020）─────────────────────────────────────
  // owner 读写一个版本化快照；保存走有界 multipart（design JSON 部件 + 槽替换文件）。
  // 素材读取走舞台服务器的 /stage-design-assets/<id>（只有舞台 token，只读）。
  route('/api/dsh-livestream/stage-design', ['GET', 'POST'], async (request) => {
    try {
      if (request.method === 'GET') return json({ ok: true, stageDesign: stageDesignView() });
      const bytes = await binaryBody(request, ASSET_LIMITS.requestBytes);
      if (!bytes) return fail(`舞台设计保存请求超过 ${Math.round(ASSET_LIMITS.requestBytes / 1024 / 1024)} MiB 上限`, 413);
      const upload = parseStageDesignUpload(request.headers.get('content-type'), bytes);
      if (upload === 'bad-content-type') return fail('保存请求须为 multipart/form-data');
      if (upload === 'bad-metadata') return fail('设计表单超过大小上限');
      if (upload === 'bad-multipart') return fail('保存请求结构无效');
      const save = parseStageDesignSave(upload.form);
      if (!save) return fail('舞台设计表单无效');
      // 部件名只认表单引用的替换槽；多一件、少一件、对不上都拒绝
      const wanted = new Set(ASSET_SLOTS
        .map((slot) => save.slots[slot])
        .filter((intent) => intent !== 'keep' && intent !== 'clear')
        .map((intent) => (intent as { name: string }).name));
      for (const name of upload.files.keys()) {
        if (!wanted.has(name)) return fail('保存请求包含表单未引用的文件部件');
      }
      for (const name of wanted) {
        if (!upload.files.has(name)) return fail('替换槽位的素材文件缺失');
      }
      const snapshot = stageDesignStore.save(save, upload.files);
      // 显示名变化同步点名别名，并把新设计推给开着的舞台页（不重载、不动播放）；默认告示的名字跟着重发
      applyStageDesignNames();
      publishStageDesign();
      publishBoard();
      // 本机层被禁用时回收已绑定的设备并报告原因（T002）；正常位置热更新不回收
      reclaimLocalStageIfBlocked();
      return json({ ok: true, stageDesign: { ...stageDesignView(), design: snapshot } });
    } catch (error) {
      if (error instanceof StageDesignConflict) return fail(error.message, 409);
      if (error instanceof StageDesignUnavailable) return fail(`舞台设计不可保存：${error.message}`, 503);
      return fail(`舞台设计保存失败：${(error as Error).message}`, 400);
    }
  }, 'stage-design');

  // ── 本机舞台控制（REQ-023 / FEAT-020-T002）───────────────────────────
  // GET 读状态投影（直播台按现有节奏刷新）；POST {action:'open'} 签发 60 秒单次打开凭证；
  // 其余命令 {bindingId, expectedRevision, requestId, action} 走白名单，约束不满足 409，坏形状 400。
  route('/api/dsh-livestream/local-stage', ['GET', 'POST'], async (request) => {
    if (request.method === 'GET') return json({ ok: true, localStage: localStage.view() });
    const input = await controlBody<unknown>(request);
    if (parseLocalStageOpenBody(input)) {
      // 同一宿主至多保留一个待使用凭证（重签作废旧的）；凭证只放 URL fragment，舞台取出后立即清除
      const openToken = localStage.issueOpenCredential();
      return json({ ok: true, url: `${server.url}#ls=${openToken}` });
    }
    try {
      const command = parseLocalStageCommandBody(input);
      if (!command) return fail('命令无效');
      const result = localStage.command(command);
      return json({ ok: true, accepted: true, seq: result.seq }, 202);
    } catch (error) {
      const failure = localStageFailure(error);
      if (failure) return fail(failure.error, failure.status);
      return fail('本机舞台命令失败', 400);
    }
  }, 'local-stage');

  route('/api/dsh-livestream/room-control', ['GET'], async () => {
    const snapshot = roomControlSnapshot();
    if (snapshot.target.platform === 'douyin' || roomControl.hasJournal) {
      const result = await roomControl.query(snapshot.target.platform === 'douyin' ? String(snapshot.target.roomId ?? '') : '');
      const current = roomControlSnapshot();
      if (current.controlRevision !== snapshot.controlRevision) return json({ ok: true, roomControl: current });
      Object.assign(current, result);
      return json({ ok: true, roomControl: current });
    }
    return json({ ok: true, roomControl: snapshot });
  }, 'room control');

  route('/api/dsh-livestream/settings', ['POST'], async (request) => {
    const patch = await controlBody<Partial<Settings> & { controlRevision?: unknown; sourceIntent?: unknown }>(request);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return fail('设置无效');
    const sourceIntent = patch.sourceIntent;
    if (sourceIntent !== undefined) {
      if (sourceIntent !== 'douyin' && sourceIntent !== 'bilibili') return fail('来源无效');
      const field = sourceIntent === 'douyin' ? 'douyinRoomId' : 'roomId';
      if (!Object.hasOwn(patch, field) || Object.keys(patch).some((key) => ![field, 'sourceIntent', 'controlRevision'].includes(key))) {
        return fail('来源保存只能修改对应房间');
      }
      if (typeof patch.controlRevision !== 'string') return fail('来源状态已变化，请刷新后重试', 409);
    }
    const next: Partial<Settings> = {};
    if (patch.publicChat !== undefined) {
      const result = applyPublicChatSettingsPatch(settings.publicChat, patch.publicChat);
      if (!result.ok) return fail(result.error);
      next.publicChat = result.next;
    }
    if (patch.livePlatform !== undefined) {
      if (patch.livePlatform !== 'bilibili' && patch.livePlatform !== 'douyin') return fail('直播平台无效');
      next.livePlatform = patch.livePlatform;
    }
    if (patch.douyinRoomId !== undefined) {
      try { next.douyinRoomId = sourceIntent === 'douyin' && patch.douyinRoomId === '' ? '' : parseDouyinRoomId(patch.douyinRoomId); }
      catch { return fail('请输入抖音数字房间号或完整直播间地址'); }
    }
    if (patch.roomId !== undefined) {
      if (sourceIntent === 'bilibili' && patch.roomId === null) next.roomId = null;
      else {
        const room = Number(patch.roomId);
        if (!Number.isSafeInteger(room) || room <= 0) return fail('房间号要是正整数');
        next.roomId = room;
      }
    }
    if (patch.character !== undefined) {
      if (!packs.character(String(patch.character))) return fail('没有这个角色包');
      next.character = String(patch.character);
    }
    if (patch.template !== undefined) {
      if (!packs.template(String(patch.template))) return fail('没有这个模板');
      next.template = String(patch.template);
    }
    if (patch.voice !== undefined) next.voice = String(patch.voice).trim();
    if (patch.tts !== undefined) {
      try {
        if (Object.hasOwn(patch.tts, 'yovoiceVoiceId') && patch.tts.yovoiceVoiceId !== settings.tts.yovoiceVoiceId) return fail('请从音色库应用已保存的音色');
        next.tts = mergeTtsSettings(settings.tts, patch.tts);
        if (next.voice !== undefined && Object.hasOwn(patch.tts, 'doubaoVoice') && next.tts.doubaoVoice !== next.voice) return fail('音色设置冲突');
        if (next.voice !== undefined && !Object.hasOwn(patch.tts, 'doubaoVoice')) next.tts.doubaoVoice = next.voice;
      } catch {
        return fail('声音设置无效');
      }
    }
    if (patch.readOnlyQueries !== undefined) {
      try { next.readOnlyQueries = mergeQuerySettings(settings.readOnlyQueries, patch.readOnlyQueries); }
      catch { return fail('查询设置无效'); }
    }
    // FEAT-022：点播开关只接受严格布尔；实质变更只在未开播、未收尾时可提交（409 时整个设置更新不落地）
    if (patch.rehearsalVideoEnabled !== undefined) {
      if (typeof patch.rehearsalVideoEnabled !== 'boolean') return fail('点播开关无效');
      next.rehearsalVideoEnabled = patch.rehearsalVideoEnabled;
    }
    if (patch.exampleSourceEnabled !== undefined) {
      if (typeof patch.exampleSourceEnabled !== 'boolean') return fail('示例来源开关无效');
      next.exampleSourceEnabled = patch.exampleSourceEnabled;
    }
    // FEAT-023：示例工具开关只接受严格布尔；随时可存，是否可执行由当轮准入判定决定
    if (patch.exampleToolEnabled !== undefined) {
      if (typeof patch.exampleToolEnabled !== 'boolean') return fail('示例工具开关无效');
      next.exampleToolEnabled = patch.exampleToolEnabled;
    }
    if (patch.idleAfterSec !== undefined) next.idleAfterSec = Math.max(10, Math.min(600, Number(patch.idleAfterSec) || 45));
    if (patch.gameChatGapSec !== undefined) next.gameChatGapSec = Math.max(5, Math.min(120, Number(patch.gameChatGapSec) || 15));
    if (patch.pace !== undefined) next.pace = cleanPace({ ...settings.pace, ...patch.pace });
    if (patch.distillModel !== undefined) next.distillModel = String(patch.distillModel).trim() || settings.distillModel;
    if (patch.broadcast !== undefined) next.broadcast = !!patch.broadcast;
    if (patch.areaId !== undefined) next.areaId = patch.areaId ? Number(patch.areaId) : null;
    if (patch.liveTitle !== undefined) next.liveTitle = String(patch.liveTitle).slice(0, 40);
    if (patch.liveCover !== undefined) next.liveCover = String(patch.liveCover).trim().replace(/^"|"$/g, '');
    if (patch.pushProtocol !== undefined) next.pushProtocol = patch.pushProtocol === 'rtmp' ? 'rtmp' : 'srt';
    if (patch.streamKbps !== undefined) next.streamKbps = Math.max(1000, Math.min(12000, Number(patch.streamKbps) || 4500));
    if (patch.asrPython !== undefined) next.asrPython = String(patch.asrPython).trim().replace(/^"|"$/g, '');
    if (patch.asrModel !== undefined) next.asrModel = String(patch.asrModel).trim() || 'large-v3-turbo';
    if (patch.boardText !== undefined) next.boardText = String(patch.boardText).replace(/\r/g, '').slice(0, 1000);
    if (patch.noticeText !== undefined) next.noticeText = String(patch.noticeText).replace(/\s+/g, ' ').trim().slice(0, 200);
    if (patch.blocked !== undefined) next.blocked = cleanBlocked(patch.blocked);
    // FEAT-006：整组替换的会话上下文保存；同一请求混其他设置时任一字段无效则整体不提交
    let sessionContextRecord: SessionContextRecord | undefined;
    const rawSessionContext = (patch as { sessionContext?: unknown }).sessionContext;
    if (rawSessionContext !== undefined) {
      const validated = validateSessionContextSaveRequest(rawSessionContext);
      if (!validated.ok) {
        return json({ ok: false, error: SESSION_CONTEXT_ISSUE_TEXT[validated.issue.code] ?? validated.issue.code, issue: validated.issue }, 400);
      }
      const candidate = await validateSaveCandidate(validated.request);
      if (!candidate.ok) {
        return json({ ok: false, error: candidate.error, ...(candidate.issue ? { issue: candidate.issue } : {}) }, candidate.status);
      }
      // 最终同步临界区：再次比较 context revision；updateSettings 从当时最新 settings 合并 patch
      const current = currentRecord();
      const expected = validated.request.expectedRevision;
      if (!current) {
        if (expected !== 0) return json({ ok: false, error: '设置已变化，请刷新后重试', code: 'revision_conflict' }, 409);
      } else if (current.kind === 'saved') {
        if (current.record.revision !== expected) return json({ ok: false, error: '设置已变化，请刷新后重试', code: 'revision_conflict' }, 409);
      }
      // 损坏记录：显式替换即可恢复，不比较 revision
      sessionContextRecord = { ...candidate.record, revision: (current && current.kind === 'saved' ? current.record.revision : 0) + 1 };
    }
    const own = (patch as { ownRoom?: boolean }).ownRoom;
    if (own !== undefined && settings.roomId) {
      const rooms = new Set(settings.ownRooms);
      if (own) rooms.add(settings.roomId); else rooms.delete(settings.roomId);
      next.ownRooms = [...rooms];
    }
    const targetChanged = (next.livePlatform !== undefined && next.livePlatform !== settings.livePlatform)
      || (next.douyinRoomId !== undefined && next.douyinRoomId !== settings.douyinRoomId)
      || (next.roomId !== undefined && next.roomId !== settings.roomId);
    if ((targetChanged || sourceIntent !== undefined) && !roomControl.matches(patch.controlRevision)) {
      return json({ ok: false, error: '房间设置已变化，请刷新后重试', roomControl: roomControlSnapshot() }, 409);
    }
    const sourceInUse = sourceIntent !== undefined && show.hub.currentConfig?.platform === sourceIntent;
    const sourceSaveBlocked = sourceIntent !== undefined && (roomControl.locked || sourceInUse
      || (sourceIntent === settings.livePlatform && (biliOperationsActive() || broadcast.hasActivity || (show.isOnAir && !show.isRehearsal))));
    if (targetChanged && (sourceIntent === undefined
      ? roomControl.locked || show.isOnAir || show.hub.currentConfig || biliOperationsActive() || broadcast.hasActivity
      : sourceSaveBlocked)) {
      return fail('请先停止舞台、断开订阅，并等待旧操作和清理完成', 409);
    }
    if ((next.livePlatform ?? settings.livePlatform) === 'douyin'
      && (patch.blocked !== undefined || own !== undefined || patch.broadcast === true)) {
      return fail('抖音只读接入不支持 B 站账号或推流设置');
    }
    const rehearsalVideoChanged = next.rehearsalVideoEnabled !== undefined
      && next.rehearsalVideoEnabled !== settings.rehearsalVideoEnabled;
    if (rehearsalVideoChanged && (show.isOnAir || show.isEnding)) {
      return fail('点播开关只在未开始或未收尾的场次更改', 409);
    }
    const repaint = (next.character && next.character !== settings.character) || (next.template && next.template !== settings.template);
    // 换了 Python 或模型：关掉正在跑的识别进程，下次用新的
    const resetAsr = (next.asrPython !== undefined && next.asrPython !== settings.asrPython) || (next.asrModel !== undefined && next.asrModel !== settings.asrModel);
    if (sessionContextRecord !== undefined) next.sessionContext = sessionContextRecord;
    // FEAT-016：登记配置实质变化时在同一串行边界检查派发互斥并先本地失效；
    // 有登记原操作派发中时返回可操作忙状态并保留本次设置，不做部分保存。
    const registrationChanged = next.publicChat !== undefined &&
      (next.publicChat.registration.enabled !== settings.publicChat.registration.enabled ||
        next.publicChat.registration.shareUrl !== settings.publicChat.registration.shareUrl ||
        (next.publicChat.enabled !== settings.publicChat.enabled &&
          (next.publicChat.registration.enabled || settings.publicChat.registration.enabled)));
    if (registrationChanged) {
      if (publicChat.registrationDispatchInFlight()) {
        return json({ ok: false, error: '登记回复的原请求正在发送，请等待其按原身份收尾后再保存登记设置' }, 409);
      }
      publicChat.invalidateRegistrationForSettings();
    }
    if (next.publicChat && !next.publicChat.reply) publicChat.invalidateReplies();
    if (next.publicChat && !next.publicChat.welcome) publicChat.invalidateAutomatic('welcome');
    if (next.publicChat && !next.publicChat.thanks) publicChat.invalidateAutomatic('thanks');
    if (targetChanged && (sourceIntent === undefined || sourceIntent === settings.livePlatform)) publicChat.invalidateForSettings();
    else if (!registrationChanged && next.publicChat && !next.publicChat.enabled) publicChat.suspendForSettings();
    try {
      updateSettings(next);
    } catch {
      return fail('保存设置失败', 500);
    }
    if (sessionContextRecord !== undefined) await refreshHealth();
    if (targetChanged) {
      roomControl.advance();
      if (sourceIntent === undefined) {
        invalidateTarget();
        show.setPlatform(settings.livePlatform);
        publishBoard();
      }
    }
    if (resetAsr) asr.close();
    if (own !== undefined && settings.roomId) show.rememberViewers = own && show.status().roomId === settings.roomId;
    if (next.boardText !== undefined) publishBoard();
    if (next.noticeText !== undefined) publishNotice();
    if (next.character) show.setNames(currentCharacter()?.names ?? []);
    if (repaint) show.stage.broadcast({ type: 'reload' });
    // 换了主题，游戏位可能挪了：OBS 里的游戏画面跟着挪
    if (next.template && show.gameSource) placeGame(show.gameSource);
    return json(state());
  }, 'settings');

  route('/api/dsh-livestream/public-chat', ['GET', 'POST'], async (request) => {
    if (request.method === 'GET') return json({ ok: true, publicChat: await publicChat.view() });
    const input = await controlBody<Record<string, unknown>>(request);
    if (!input || typeof input.action !== 'string') return fail('公屏操作无效');
    const { action, ...args } = input;
    const empty = Object.keys(args).length === 0;
    if (action === 'login-start' && empty) return json(await publicChat.loginStart());
    if (action === 'login-cancel') return json(await publicChat.loginCancel(args));
    if (action === 'confirm-session') return json(await publicChat.confirmSession(args));
    if (action === 'maintain' && empty) return json(await publicChat.maintain());
    if (action === 'qualify' && empty) return json(await publicChat.qualify());
    // FEAT-016：空参数保持旧普通授权；显式登记模式携带发起时设置代次。
    if (action === 'authorize') return json(await publicChat.authorize(args));
    if (action === 'authorize-single') return json(await publicChat.authorizeSingle(args));
    if (action === 'revoke' && empty) { publicChat.revoke(); return json({ ok: true }); }
    if (action === 'send') return json({ ok: true, result: await publicChat.sendManual(args) });
    if (action === 'record-fact') return json(await publicChat.recordFact(args));
    if (action === 'reconcile-message') return json(await publicChat.reconcileMessage(args));
    if (action === 'reconcile-control') return json(await publicChat.reconcileControl(args));
    return fail('公屏操作无效');
  }, 'public chat');

  // FEAT-006：owner 显式重查（不保存、不创建会话）；最多每秒一次、单在途
  route('/api/dsh-livestream/session-context/recheck', ['POST'], async () => {
    const result = await recheckSessionContext();
    if (!result.ok) return json({ ok: false, error: result.note ?? '暂时不能重查' }, 429);
    return json(state());
  }, 'session context recheck');

  // One reservation per preparation, installed synchronously before any create can dispatch.
  type SessionResult = { status: number; body: Record<string, unknown> };
  const sessionResponse = ({ status, body }: SessionResult) => json(body, status);
  const sessionOperations = new Map<string, { workspaceId: unknown; promise: Promise<SessionResult>; result?: SessionResult }>();
  const sessionPreset = 'dsh-livestream';
  const sessionWaitMs = 10_000;

  type NativeSessionRequest = { sessionId: string; workspaceId?: unknown; cwd?: string; agentPreset: string };

  function nativeCreationConfirmed(
    native: { sessionId?: string; agentPreset?: string } | null | undefined,
    request: NativeSessionRequest,
    managed: boolean,
  ): boolean {
    return native?.sessionId === request.sessionId
      && (native.agentPreset === request.agentPreset || (managed && native.agentPreset === undefined));
  }

  function withSessionCreateReceipt(response: SessionResult, record: SessionCreateRecord, confirmed: boolean): SessionResult {
    const { sessionId } = record;
    const outcome = confirmed ? '已创建，未放行开场' : '已派发，创建结果未确认';
    return { ...response, body: {
      ...response.body,
      ...(record.unpreparedStageAllowed === undefined ? { operationId: record.preparationId } : {}),
      sessionId,
      sessionOutcome: confirmed ? 'created' : 'unknown',
      ...(record.storeActivation ? { storeActivation: record.storeActivation } : {}),
      error: `${response.body.error}。原会话 ${sessionId} ${outcome}，请在 DSH 核对`,
    } };
  }

  function expiredCreatedSessionReceipt(record: SessionCreateRecord): SessionResult {
    return withSessionCreateReceipt({
      status: 409, body: { ok: false, code: 'preparation_expired', error: '原会话已核对，请重新开始以创建当前授权的新会话' },
    }, record, true);
  }

  function sameSessionTarget(original: SessionPlatformTarget | undefined, current: SessionPlatformTarget): boolean {
    return original?.platform === current.platform && original.roomId === current.roomId && original.revision === current.revision;
  }

  function unpreparedSessionMatches(record: SessionCreateRecord, intent: WorkbenchStartIntent, target: SessionPlatformTarget): boolean {
    return record.unpreparedStageAllowed === true && record.intent === intent
      && (sameSessionTarget(record.platformTarget, target)
        || (broadcast.streaming && broadcastSession?.sessionId === record.sessionId
          && sameSessionTarget(broadcastSession.confirmedTarget ?? undefined, target)));
  }

  function sessionCreateRecord(preparationId: string, native: NativeSessionRequest, managed: boolean, intent: WorkbenchStartIntent, target: SessionPlatformTarget): SessionCreateRecord {
    const workspaceId = typeof native.workspaceId === 'string' ? native.workspaceId : null;
    const workspacePath = native.cwd ?? (workspaceId ? ctx.get?.('workspaceRegistry')?.get?.(workspaceId)?.path : null);
    return {
      preparationId, sessionId: native.sessionId, workspaceId, preset: native.agentPreset, managed,
      cwd: typeof workspacePath === 'string' ? workspacePath : null, intent,
      ...(intent === 'platform' ? { platformTarget: target } : {}),
      state: 'running', result: null,
    };
  }

  /** 原会话在宿主里的核对结果：只看真实证据，不替主人下结论。 */
  type SessionReconcile = 'created' | 'failed' | 'unconfirmed';

  function originalStoreBinding(record: SessionCreateRecord): 'bound' | 'unbound' | 'unknown' {
    if (record.storeActivation) return 'bound';
    if (!record.managed) return 'unbound';
    const active = snapshotForSession(record.sessionId);
    if (active) return active.storeBinding ? 'bound' : 'unbound';
    const saved = readSnapshot(record.sessionId);
    return saved.ok ? (saved.snapshot.storeBinding ? 'bound' : 'unbound') : 'unknown';
  }

  function workspaceRegistrationError(preparationId: string, workspaceId: string | null, created?: SessionCreateRecord): SessionResult | null {
    if (workspaceId === null) return null;
    let registered: boolean | undefined;
    try {
      const registry = ctx.get?.('workspaceRegistry');
      if (typeof registry?.get === 'function') registered = registry.get(workspaceId) !== undefined;
    } catch { /* A failed lookup cannot establish that the registration was removed. */ }
    if (registered === undefined) return { status: 503, body: { ok: false, error: '暂时无法核对会话的工作区，请恢复 DSH 工作区服务后重试' } };
    if (registered) return null;
    if (created) workbench.journal.saveSessionCreate({ ...created, state: 'settled', result: 'created' });
    workbench.invalidatePreparation(preparationId);
    return { status: 409, body: { ok: false, code: 'preparation_expired', error: '会话所属工作区已注销，请在 DSH 选择有效工作区后重新开始', operationId: preparationId } };
  }

  function preparationMismatch(): SessionResult {
    return { status: 409, body: { ok: false, error: '准备或会话归属已变化，请重新准备', code: 'preparation_mismatch', workbench: workbench.view() } };
  }

  function preparedSessionError(preparationId: string, sessionId: unknown): SessionResult | null {
    const binding = typeof sessionId === 'string' ? workbench.verifiedSessionBinding(sessionId) : null;
    if (binding?.operationId !== preparationId) return preparationMismatch();
    return workspaceRegistrationError(preparationId, binding.workspaceId);
  }

  /** 宿主明确说这个会话不存在（不是读取失败）。 */
  function sessionAbsent(error: unknown): boolean {
    const code = (error as { code?: unknown })?.code;
    if (typeof code === 'string' && /not[-_ ]?found/i.test(code)) return true;
    const text = error instanceof Error ? error.message : String(error ?? '');
    return /session[ -]?not[ -]?found|no such session|会话不存在/i.test(text);
  }

  /**
   * 按原身份核对一次会话创建。
   *
   * - created：会话在宿主里存在、身份（会话号、预设、工作目录）相符，
   *   且 Agent 确实发布过（原操作确实成功，可以按原身份接管）。
   * - failed：宿主里没有这个会话，或只剩一个没有发布的壳（原操作确实没成，
   *   按原身份收口即可，不必把主人永远挡在准备身份不匹配上）。
   * - unconfirmed：读不到或对不上（原因不明，不能替主人下结论，也不清记录）。
   *
   * FEAT-023 返修：旧记录只带会话号时无法核对工作目录（会话还没挂进工作区），
   * 因此创建时把实际使用的工作目录与开始意图一并记进台账。
   */
  async function reconcileSessionCreate(record: SessionCreateRecord): Promise<SessionReconcile> {
    // 门店激活未确认也保留已收到的原生回执。此类门店会话不会用于接管。
    if (record.storeActivation && record.result === 'created') return 'created';
    const query = ctx.get?.('sessionQuery');
    if (typeof query?.observeSession !== 'function') return 'unconfirmed';
    let expectedCwd = record.cwd ?? (record.managed ? snapshotForSession(record.sessionId)?.effectiveCwd : undefined);
    if (!expectedCwd && record.workspaceId) {
      try {
        const workspace = ctx.get?.('workspaceRegistry')?.get?.(record.workspaceId);
        if (workspace && typeof workspace.path === 'string') expectedCwd = workspace.path;
      } catch { return 'unconfirmed'; }
    }
    const attempt = (async (): Promise<SessionReconcile> => {
      let observed: any;
      try {
        observed = await query.observeSession(record.sessionId, { signal: AbortSignal.timeout(5_000) });
      } catch (error) {
        return sessionAbsent(error) ? 'failed' : 'unconfirmed';
      }
      try {
        if (observed?.header?.id !== record.sessionId || observed.header.agentPreset !== record.preset) return 'unconfirmed';
        if (!expectedCwd || observed.header.cwd !== expectedCwd) return 'unconfirmed';
        if (!Array.isArray(observed.events)) return 'unconfirmed';
        const selections = observed.events.filter((event: any) => event?.type === 'agent-preset/selected');
        if (selections.length && selections[selections.length - 1]?.data?.agentPreset !== record.preset) return 'unconfirmed';
        // 宿主发布 Agent 时会往会话里追加自己的事件；只有会话头说明创建在中途停下，
        // 没有可用的 Agent——原操作确实没成。
        return observed.events.length > 0 ? 'created' : 'failed';
      } catch { return 'unconfirmed'; }
      finally { observed?.[Symbol.dispose]?.(); }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<SessionReconcile>((resolve) => { timer = setTimeout(() => resolve('unconfirmed'), 5_000); });
    const result = await Promise.race([attempt, timeout]);
    if (timer) clearTimeout(timer);
    return result;
  }

  let storeRecovery: { oldSessionId: string; generation: number; epoch: string | null; intent: WorkbenchStartIntent; operationId: string; binding: import('./storeChannel').StoreBinding } | null = null;
  const recoveryCurrent = (recovery: NonNullable<typeof storeRecovery>) => show.isOnAir
    && show.currentSession === recovery.oldSessionId && show.currentSessionGeneration === recovery.generation
    && show.stage.outputEpoch === recovery.epoch && show.status().turnFailure?.kind === 'store_unavailable'
    && show.isRehearsal === (recovery.intent === 'rehearsal');
  const recoveryFor = (oldSessionId: unknown, intent: WorkbenchStartIntent, operationId: unknown) => {
    const recovery = storeRecovery;
    return recovery && oldSessionId === recovery.oldSessionId && intent === recovery.intent
      && operationId === recovery.operationId && recoveryCurrent(recovery) ? recovery : null;
  };

  route('/api/dsh-livestream/sessions', ['POST'], async (request) => {
    const input = await controlBody<{ workspaceId?: unknown; operationId?: unknown; intent?: unknown; replaceSessionId?: unknown }>(request);
    if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('新会话请求无效');
    const { operationId, workspaceId, replaceSessionId } = input;
    if (operationId !== undefined && (typeof operationId !== 'string' || !operationId)) return fail('准备标识无效');
    if (workspaceId !== undefined && (typeof workspaceId !== 'string' || !workspaceId || workspaceId.length > 128)) return fail('工作区标识无效');
    if (replaceSessionId !== undefined && (typeof replaceSessionId !== 'string' || !replaceSessionId)) return sessionResponse(preparationMismatch());
    // FEAT-023：本机彩排也是一个明确的开始意图：它用本地舞台预设，不带平台账号能力。
    // 彩排始终走准备路径（准备/创建防重与旧回执隔离对彩排同样成立），
    // 不因没装工作台而退化到没有准备身份的原生创建。
    const intent: WorkbenchStartIntent = isWorkbenchStartIntent(input.intent) ? input.intent : 'platform';
    const target = currentSessionTarget();
    const platform = target.platform;
    const targetCurrent = () => intent === 'rehearsal' || sameSessionTarget(target, currentSessionTarget());
    const platformNeedsPreparation = workbench.installed && platform === 'douyin';
    const requestedReplacement = replaceSessionId ?? null;
    const recovery = requestedReplacement === null ? null : recoveryFor(requestedReplacement, intent, operationId);
    const historicalReceipt = (): SessionResult | null => {
      if (operationId === undefined) return null;
      const original = workbench.journal.sessionCreates().find((entry) => entry.preparationId === operationId);
      if (!original || original.intent !== intent || original.replaceSessionId !== requestedReplacement
        || original.storeActivation !== 'unconfirmed' || original.result !== 'created' || original.state === 'running') return null;
      const operation = sessionOperations.get(operationId);
      // Older records prove the request workspace only when native creation used it.
      const savedWorkspaceId = original.requestedWorkspaceId === undefined ? original.workspaceId ?? undefined : original.requestedWorkspaceId;
      const sameWorkspace = operation ? operation.workspaceId === workspaceId : savedWorkspaceId === (workspaceId ?? null);
      if (!sameWorkspace) return null;
      return workspaceRegistrationError(operationId, original.workspaceId) ?? expiredCreatedSessionReceipt(original);
    };
    if (requestedReplacement !== null && !recovery) {
      return sessionResponse(historicalReceipt() ?? preparationMismatch());
    }
    const legacyRecovery = !!recovery && intent === 'platform' && !platformNeedsPreparation;
    // 直播预设没有装载时不创建会话：预设里的 agent 入口起不来时，
    // 宿主会开出一个没有直播能力的空会话，主人看不出问题在哪。
    // 这里按宿主自己的诊断给出可操作的原因（脱敏，不回显内部组成细节）。
    const presets = ctx.get?.('agentPresets');
    if (presets && typeof presets.resolve === 'function') {
      let usable = true;
      try {
        const resolved = await presets.resolve(sessionPreset);
        usable = !(typeof resolved?.broken === 'string' && resolved.broken);
      } catch {
        // 宿主连预设都答不上来：同样按"没装载"处理，不开空会话
        usable = false;
      }
      if (!usable) return json({ ok: false, code: 'preset_unavailable', error: PRESET_UNAVAILABLE_MESSAGE }, 409);
    }
    const requiresPreparation = !!recovery || intent === 'rehearsal' || platformNeedsPreparation;
    // A numbered request cannot switch to the unprepared path after a target change.
    if (operationId !== undefined && !requiresPreparation) return sessionResponse(preparationMismatch());
    if (!targetCurrent()) return sessionResponse(preparationMismatch());
    if (!requiresPreparation) {
      const binding = storeChannel.configured ? await storeChannel.binding() : null;
      if (!targetCurrent()) return sessionResponse(preparationMismatch());
      if (binding?.status === 'unavailable') return fail('店铺绑定不可用，无法创建会话', 503);
      const saved = sessionContextStateView();
      if (saved.invalid) return fail('会话设置已损坏，无法创建会话', 409);
      const storeBinding = binding?.status === 'bound' ? binding : undefined;
      const managed = !useStandaloneSession(saved.saved?.config ?? null, !!storeBinding);
      const controller = ctx.get?.('sessionController');
      if (typeof controller?.create !== 'function') {
        if (managed) return json({ ok: false, error: '宿主缺少公开会话创建服务，无法创建管理会话', sessionContext: saved }, 503);
        return fail('宿主缺少公开会话创建服务，无法创建会话', 503);
      }
      if (storeBinding) {
        try { await storeSessionControl.ready(ctx); } catch { return fail('店铺会话协调尚未就绪，无法创建会话', 503); }
        if (!targetCurrent()) return sessionResponse(preparationMismatch());
      }
      const creation: { original?: SessionCreateRecord; dispatched: boolean; confirmed: boolean } = { dispatched: false, confirmed: false };
      const dispatch = async (native: NativeSessionRequest) => {
        try {
          if (!targetCurrent()) throw new Error('live target changed before native creation');
          const original = { ...sessionCreateRecord(native.sessionId, native, managed, intent, target), unpreparedStageAllowed: false };
          workbench.journal.saveSessionCreate(original);
          creation.original = original;
          if (storeBinding) {
            await storeSessionControl.register(native.sessionId, storeBinding);
            if (!targetCurrent()) throw new Error('live target changed before native creation');
            storeSessionControl.assertOpen();
          }
        } catch (error) {
          if (managed) removeSnapshotFile(native.sessionId);
          throw error;
        }
        creation.dispatched = true;
        const result = await controller.create(native);
        creation.confirmed = nativeCreationConfirmed(result, native, managed);
        return result;
      };
      const finish = (response: SessionResult) => {
        const original = creation.original;
        if (!original) return sessionResponse(response);
        const sessionId = original.sessionId;
        const sessionOutcome = creation.confirmed ? 'created' : 'unknown';
        const startAllowed = creation.confirmed && response.status === 200;
        const nativeResult = creation.confirmed ? 'created' : creation.dispatched ? null : 'failed';
        try {
          workbench.journal.saveSessionCreate({
            ...original, state: nativeResult === null ? 'unknown' : 'settled',
            result: nativeResult, unpreparedStageAllowed: startAllowed,
          });
        } catch {
          if (!creation.dispatched) return fail('无法记录原操作结果。原生会话未派发，请先核对工作台台账', 503);
          return json({ ok: false, code: 'session_unknown', sessionId, sessionOutcome,
            error: `无法保存本次创建回执。请在 DSH 核对原会话 ${sessionId} 后再继续` }, 503);
        }
        if (!creation.dispatched) return sessionResponse(response);
        if (startAllowed) {
          latestCreatedSession = sessionId;
          return json({ ...response.body, state: state() });
        }
        return sessionResponse(withSessionCreateReceipt(response, original, creation.confirmed));
      };

      let outcome: CreateSessionOutcome | { ok: true; sessionId: string; sessionContext: null };
      try {
        if (managed) {
          const adapted = { get: (name: string) => name === 'sessionController' ? { create: dispatch } : ctx.get?.(name) };
          outcome = await createManagedSession(adapted, {
            workspaceId: input.workspaceId, platform, intent, canCreate: targetCurrent, storeBinding,
          });
        } else {
          const sessionId = generateSessionId();
          await dispatch({ sessionId, workspaceId: input.workspaceId, agentPreset: sessionPreset });
          outcome = creation.confirmed
            ? { ok: true, sessionId, sessionContext: null }
            : { ok: false, status: 409, error: '宿主返回的会话身份或预设不匹配' };
        }
      } catch (error) {
        outcome = { ok: false, status: 503, error: nativeCreateFailure(error).error };
      }
      if (!targetCurrent()) return finish(preparationMismatch());
      if (!outcome.ok) {
        return finish({ status: outcome.status, body: { ok: false, error: outcome.error,
          ...(managed && (outcome.status === 409 || outcome.status === 503) ? { sessionContext: sessionContextStateView() } : {}) } });
      }
      if (managed) {
        const verification = sessionTools.verify?.(outcome.sessionId);
        if (!verification?.bound) {
          const note = verification?.note ? `（${verification.note}）` : '';
          return finish({ status: 409, body: { ok: false, error: `受限工具绑定失败${note}，请重新创建会话`, sessionContext: outcome.sessionContext } });
        }
      }
      if (storeBinding) {
        try {
          await storeSessionControl.activate(outcome.sessionId, storeBinding);
        } catch {
          if (!targetCurrent()) return finish(preparationMismatch());
          return finish({ status: 503, body: { ok: false, error: '店铺会话登记结果未确认，无法使用会话' } });
        }
        if (!targetCurrent()) return finish(preparationMismatch());
      }
      return finish({ status: 200, body: { ok: true, sessionId: outcome.sessionId, sessionContext: outcome.sessionContext } });
    }
    const context = sessionContextStateView();
    if (context.invalid) return fail('会话设置已损坏，无法创建会话', 409);
    // 主机重启后，原操作可能仍未决。核对原操作期间须保留本次准备身份。
    const initialReadiness = workbench.verifyStart(intent, legacyRecovery, operationId);
    if (!initialReadiness.ok) {
      // A retry can outlive the preparation that produced this receipt.
      const receipt = initialReadiness.code === 'preparation_mismatch' ? historicalReceipt() : null;
      if (receipt) return sessionResponse(receipt);
      return json({ ok: false, error: initialReadiness.error, code: initialReadiness.code }, 409);
    }
    const preparationId = initialReadiness.operationId;
    const history = workbench.journal.sessionCreates();
    const original = history.find((entry) => entry.preparationId === preparationId);
    if ((storeRecovery?.operationId === preparationId && storeRecovery !== recovery)
      || (original?.replaceSessionId !== undefined && original.replaceSessionId !== requestedReplacement)) {
      return sessionResponse(preparationMismatch());
    }
    const preparationCurrent = () => targetCurrent() && workbench.verifyStart(intent, legacyRecovery, preparationId).ok
      && (!recovery || (storeRecovery === recovery && recoveryCurrent(recovery)));
    let adopted: SessionCreateRecord | null = null;
    for (const inherited of history) {
      if (inherited.state === 'settled' || inherited.unpreparedStageAllowed !== undefined || inherited.preparationId === preparationId) continue;
      const oldOperation = sessionOperations.get(inherited.preparationId);
      if (oldOperation && !oldOperation.result) return json({ ok: false, code: 'session_in_progress', error: `原会话创建仍在进行（准备身份 ${inherited.preparationId}），请稍后重试`, operationId: inherited.preparationId }, 409);
      const outcome = await reconcileSessionCreate(inherited);
      if (!preparationCurrent() || sessionOperations.get(inherited.preparationId) !== oldOperation) return fail('准备状态已变化，请重新开始', 409);
      if (outcome === 'unconfirmed') {
        return json({ ok: false, code: 'session_unknown', error: `原会话创建结果未确认（准备身份 ${inherited.preparationId}）：请在宿主里核对原会话后再开始`, operationId: inherited.preparationId }, 409);
      }
      const currentBinding = storeChannel.configured ? await storeChannel.binding().catch(() => ({ status: 'unavailable' as const })) : null;
      if (!preparationCurrent() || sessionOperations.get(inherited.preparationId) !== oldOperation) return fail('准备状态已变化，请重新开始', 409);
      const originalBinding = outcome === 'created' ? originalStoreBinding(inherited) : 'unbound';
      if (outcome === 'failed' || inherited.replaceSessionId || originalBinding === 'bound' || (currentBinding !== null && currentBinding.status !== 'unbound') || adopted) {
        // Record the original native outcome without granting it to this preparation.
        workbench.journal.saveSessionCreate({ ...inherited, state: 'settled', result: outcome === 'failed' ? 'failed' : 'created' });
      } else if (inherited.intent !== intent) {
        // The old shared preset does not distinguish platform sessions from rehearsals.
        workbench.journal.saveSessionCreate({ ...inherited, state: 'settled', result: 'created' });
        workbench.invalidatePreparation(preparationId);
        return json({ ok: false, code: 'preparation_expired', error: '原会话已核对，但创建意图缺失或与本次不同，请重新准备并创建新会话', operationId: preparationId }, 409);
      } else if (intent === 'platform' && !sameSessionTarget(inherited.platformTarget, target)) {
        workbench.journal.saveSessionCreate({ ...inherited, state: 'settled', result: 'created' });
      } else {
        const workspaceError = workspaceRegistrationError(preparationId, inherited.workspaceId, inherited);
        if (workspaceError) return sessionResponse(workspaceError);
        if (originalBinding === 'unknown') return json({ ok: false, code: 'session_unknown', error: `原会话授权无法核实（准备身份 ${inherited.preparationId}），请核对后重试`, operationId: inherited.preparationId }, 409);
        if (inherited.managed) {
          const verified = sessionTools.verify?.(inherited.sessionId);
          if (!verified?.bound || !(await verifyManagedOnair(inherited.sessionId, verified)).ok) return json({ ok: false, code: 'session_unknown', error: `原会话已存在但无法核实接管（准备身份 ${inherited.preparationId}），请核对后重试`, operationId: inherited.preparationId }, 409);
          if (!preparationCurrent()) return fail('准备状态已变化，请重新开始', 409);
        }
        if (storeChannel.configured) {
          const latest = await storeChannel.binding().catch(() => ({ status: 'unavailable' as const }));
          if (!preparationCurrent() || sessionOperations.get(inherited.preparationId) !== oldOperation) return fail('准备状态已变化，请重新开始', 409);
          if (latest.status !== 'unbound') return fail('店铺绑定已变化或不可用，请重新开始', 409);
        }
        adopted = inherited;
      }
      if (currentBinding?.status === 'unavailable') return fail('店铺绑定不可用，请恢复服务后重试', 503);
    }
    if (adopted && storeChannel.configured) {
      const latest = await storeChannel.binding().catch(() => ({ status: 'unavailable' as const }));
      if (!preparationCurrent()) return fail('准备状态已变化，请重新开始', 409);
      if (latest.status !== 'unbound') {
        workbench.journal.saveSessionCreate({ ...adopted, state: 'settled', result: 'created' });
        adopted = null;
        if (latest.status === 'unavailable') return fail('店铺绑定不可用，请恢复服务后重试', 503);
      }
    }
    const readiness = workbench.verifyStart(intent, legacyRecovery, preparationId);
    if (!readiness.ok) {
      if (adopted) return json({ ok: false, code: 'preparation_expired', error: `原会话已核对，但本次准备未就绪：${readiness.error}；请重新开始`, operationId: adopted.preparationId }, 409);
      return json({ ok: false, error: readiness.error, code: readiness.code }, 409);
    }
    const existing = sessionOperations.get(preparationId);
    const workspaceChanged = existing?.workspaceId !== input.workspaceId;
    if (existing?.result?.status === 200) {
      const preparationError = preparedSessionError(preparationId, existing.result.body.sessionId);
      if (preparationError) return sessionResponse(preparationError);
    }
    if (existing && workspaceChanged && existing.result?.body.code !== 'session_unknown') return fail('准备已归属其他工作区', 409);
    if (existing?.result) {
      if (existing.result.body.code === 'session_unknown') {
        const original = workbench.journal.sessionCreates().find((item) => item.preparationId === preparationId && item.state !== 'settled');
        if (original) {
          const outcome = await reconcileSessionCreate(original);
          if (!preparationCurrent() || sessionOperations.get(preparationId) !== existing) return fail('准备状态已变化，请重新开始', 409);
          if (outcome === 'created') {
            const workspaceError = workspaceRegistrationError(preparationId, original.workspaceId, original);
            if (workspaceError) return sessionResponse(workspaceError);
            if (workspaceChanged) return fail('准备已归属其他工作区', 409);
            const current = storeChannel.configured ? await storeChannel.binding().catch(() => ({ status: 'unavailable' as const })) : null;
            if (!preparationCurrent() || sessionOperations.get(preparationId) !== existing) return fail('准备状态已变化，请重新开始', 409);
            const originalBinding = originalStoreBinding(original);
            if ((intent === 'platform' && !sameSessionTarget(original.platformTarget, target))
              || originalBinding === 'bound' || (current && current.status !== 'unbound')) {
              workbench.journal.saveSessionCreate({ ...original, state: 'settled', result: 'created' });
              workbench.invalidatePreparation(preparationId);
              existing.result = expiredCreatedSessionReceipt(original);
              return sessionResponse(existing.result);
            }
            if (originalBinding === 'unknown') return json(existing.result.body, existing.result.status);
            if (original.managed) {
              const verified = sessionTools.verify?.(original.sessionId);
              if (!verified?.bound || !(await verifyManagedOnair(original.sessionId, verified)).ok || !preparationCurrent()) return json(existing.result.body, existing.result.status);
            }
            if (storeChannel.configured) {
              const latest = await storeChannel.binding().catch(() => ({ status: 'unavailable' as const }));
              if (!preparationCurrent() || sessionOperations.get(preparationId) !== existing || latest.status !== 'unbound') return fail('店铺绑定或准备已变化，请重新开始', 409);
            }
            const lastWorkspaceError = workspaceRegistrationError(preparationId, original.workspaceId, original);
            if (lastWorkspaceError) return sessionResponse(lastWorkspaceError);
            const snapshot = original.managed ? snapshotForSession(original.sessionId) : null;
            if (workbench.verifySession(original.sessionId) || workbench.bindSession(preparationId, original.sessionId, original.workspaceId)) {
              workbench.journal.saveSessionCreate({ ...original, state: 'settled', result: 'created' });
              existing.result = { status: 200, body: { ok: true, sessionId: original.sessionId, sessionContext: snapshot ? snapshotView(snapshot) : null, state: state() } };
            }
          } else if (outcome === 'failed') {
            // 原生创建确实没落成：收口这次准备并作废准备身份，主人下一次开始会重新准备
            workbench.journal.saveSessionCreate({ ...original, state: 'settled', result: 'failed' });
            workbench.invalidatePreparation(preparationId);
            existing.result = { status: 409, body: { ok: false, code: 'preparation_expired', error: '上一次会话创建没有落成，请重新开始', operationId: preparationId } };
            return json(existing.result.body, existing.result.status);
          }
        }
      }
      if (workspaceChanged) return fail('准备已归属其他工作区', 409);
      if (existing.result.status === 200 && storeChannel.configured) {
        const current = await storeChannel.binding();
        if (!preparationCurrent() || sessionOperations.get(preparationId) !== existing) return fail('准备状态已变化，请重新开始', 409);
        const cachedId = typeof existing.result.body.sessionId === 'string' ? existing.result.body.sessionId : null;
        const savedBinding = cachedId ? snapshotForSession(cachedId)?.storeBinding : undefined;
        if (current.status === 'unavailable' || (current.status === 'bound' && (!cachedId || !savedBinding || !storeSessionControl.isActive(cachedId, current))) || (current.status === 'unbound' && savedBinding)) return fail('原会话的店铺登记或绑定尚未核实', 409);
        const preparationError = preparedSessionError(preparationId, existing.result.body.sessionId);
        if (preparationError) return sessionResponse(preparationError);
      }
      return json(existing.result.body, existing.result.status);
    }
    if (existing) return json({ ok: false, code: 'session_in_progress', error: '正在查询本次会话创建结果', operationId: preparationId }, 409);
    if (adopted) {
      // 原会话确实落成：按原身份接管，重复提交本次准备时返回同一会话。
      const record = adopted;
      // Native creation selects either a workspace or a configured directory.
      // Keep an inherited operation recoverable under its original location.
      const snapshot = record.managed ? snapshotForSession(record.sessionId) : null;
      const current = currentRecord();
      if (current?.kind === 'invalid') return fail('会话设置已损坏，无法创建会话', 409);
      const configuredCwd = current?.kind === 'saved' && current.record.config.enabled && current.record.config.cwd !== '';
      const sameLocation = configuredCwd
        ? record.workspaceId === null && current.record.bindings.cwd !== null
          && (record.cwd ?? snapshot?.effectiveCwd) === current.record.bindings.cwd.path
        : record.workspaceId !== null && record.workspaceId === input.workspaceId;
      const workspaceError = workspaceRegistrationError(preparationId, record.workspaceId, record);
      if (workspaceError) return sessionResponse(workspaceError);
      if (!sameLocation) return fail('原会话的工作区或工作目录与当前设置不一致，请恢复创建时的设置后重试', 409);
      if (!workbench.bindSession(preparationId, record.sessionId, record.workspaceId)) {
        return json({ ok: false, code: 'preparation_mismatch', error: '原会话已核对，但本次准备已变化，请重新开始', operationId: record.preparationId }, 409);
      }
      workbench.journal.saveSessionCreate({ ...record, state: 'settled', result: 'created' });
      const result: SessionResult = { status: 200, body: { ok: true, sessionId: record.sessionId, sessionContext: snapshot ? snapshotView(snapshot) : null, state: state() } };
      sessionOperations.set(preparationId, { workspaceId: input.workspaceId, promise: Promise.resolve(result), result });
      return json(result.body, result.status);
    }
    if (!context.saved) {
      const registry = ctx.get?.('workspaceRegistry');
      if (typeof input.workspaceId !== 'string' || typeof registry?.get !== 'function' || !registry.get(input.workspaceId)) {
        return fail('默认工作区在宿主中不存在：请先在 DSH 打开一个工作区', 409);
      }
    }
    const controller = ctx.get?.('sessionController');
    if (typeof controller?.create !== 'function') return fail('宿主缺少公开会话创建服务', 503);

    let record: SessionCreateRecord | null = null;
    let dispatched = false;
    let nativeConfirmed = false;
    let preparationChanged = false;
    const savePreparedReceipt = (state: SessionCreateRecord['state'], result: SessionCreateRecord['result'],
      storeActivation = record?.storeActivation) => {
      if (!record) return;
      const next = { ...record, state, result, storeActivation };
      workbench.journal.saveSessionCreate(next);
      record = next;
    };
    const withPreparedReceipt = (response: SessionResult) =>
      record && dispatched ? withSessionCreateReceipt(response, record, nativeConfirmed) : response;
    const dispatch = async (nativeRequest: NativeSessionRequest) => {
      if (dispatched || typeof nativeRequest?.sessionId !== 'string') throw new Error('invalid session dispatch');
      if (!preparationCurrent()
        || !(recovery || intent === 'rehearsal' || (workbench.installed && settings.livePlatform === 'douyin'))) {
        preparationChanged = true;
        throw new Error('preparation changed before dispatch');
      }
      record = {
        ...sessionCreateRecord(preparationId, nativeRequest, !useStandaloneSession(context.saved?.config ?? null, managedStore), intent, target),
        requestedWorkspaceId: workspaceId ?? null,
        replaceSessionId: requestedReplacement,
      };
      workbench.journal.saveSessionCreate(record);
      if (dispatchBinding) await storeSessionControl.register(nativeRequest.sessionId, dispatchBinding);
      if (!preparationCurrent()) {
        preparationChanged = true;
        workbench.journal.saveSessionCreate({ ...record, state: 'settled', result: 'failed' });
        throw new Error('preparation changed before native creation');
      }
      if (dispatchBinding) storeSessionControl.assertOpen();
      dispatched = true;
      const native = await controller.create(nativeRequest);
      nativeConfirmed = nativeCreationConfirmed(native, nativeRequest, record.managed);
      if (nativeConfirmed) savePreparedReceipt('running', 'created');
      return native;
    };
    // Schedule after the reservation has been installed, including the synchronous native path.
    let managedStore = false;
    let dispatchBinding: import('./storeChannel').StoreBinding | null = null;
    const promise: Promise<SessionResult> = Promise.resolve().then(async () => {
      try {
        let sessionId: string;
        let sessionContext: unknown = null;
        const binding = storeChannel.configured ? await storeChannel.binding() : null;
        if (recovery && (!binding || !sameStoreBinding(recovery.binding, binding) || !recoveryCurrent(recovery) || storeRecovery !== recovery)) return { status: 409, body: { ok: false, error: '门店或原场次已变化，请重新开始' } };
        if (binding?.status === 'unavailable') return { status: 503, body: { ok: false, error: '店铺绑定不可用，无法创建会话' } };
        if (binding?.status === 'bound') {
          try { await storeSessionControl.ready(ctx); } catch { return { status: 503, body: { ok: false, error: '店铺会话协调尚未就绪，无法创建会话' } }; }
          dispatchBinding = binding;
        }
        managedStore = binding?.status === 'bound';
        if (!useStandaloneSession(context.saved?.config ?? null, managedStore)) {
          const adapted = { get: (name: string) => name === 'sessionController' ? { create: dispatch } : ctx.get?.(name) };
          const outcome = await createManagedSession(adapted, {
            workspaceId: input.workspaceId, platform: intent === 'platform' ? platform : settings.livePlatform, intent,
            canCreate: preparationCurrent, ...(binding?.status === 'bound' ? { storeBinding: binding } : {}),
          });
          if (!outcome.ok) {
            if (!record && !preparationCurrent()) return preparationMismatch();
            if (preparationChanged) return { status: 409, body: { ok: false, code: 'preparation_mismatch', error: '准备状态已变化，会话未创建' } };
            const unknown = !!record && (dispatched || outcome.status !== 409);
            savePreparedReceipt(unknown ? 'unknown' : 'settled', nativeConfirmed ? 'created' : unknown ? null : 'failed');
            return withPreparedReceipt({ status: outcome.status, body: { ok: false, error: outcome.error, ...(unknown ? { code: 'session_unknown' } : {}) } });
          }
          sessionId = outcome.sessionId;
          sessionContext = outcome.sessionContext;
          const verification = sessionTools.verify?.(sessionId);
          if (!verification?.bound) {
            savePreparedReceipt('unknown', 'created');
            return withPreparedReceipt({ status: 409, body: { ok: false, code: 'session_unknown', error: '受限工具绑定失败', operationId: preparationId } });
          }
          if (binding?.status === 'bound') {
            if (!preparationCurrent()) {
              savePreparedReceipt('settled', 'created');
              return withPreparedReceipt(preparationMismatch());
            }
            savePreparedReceipt('running', 'created', 'unconfirmed');
            try { await storeSessionControl.activate(sessionId, binding); } catch {
              savePreparedReceipt('unknown', 'created');
              return withPreparedReceipt({ status: 503, body: { ok: false, code: 'session_unknown', error: '门店会话激活结果未确认', operationId: preparationId } });
            }
            savePreparedReceipt('settled', 'created', 'confirmed');
          }
        } else {
          sessionId = generateSessionId();
          await dispatch({ sessionId, workspaceId: input.workspaceId, agentPreset: sessionPreset });
          if (!nativeConfirmed) {
            savePreparedReceipt('unknown', null);
            return withPreparedReceipt({ status: 409, body: { ok: false, code: 'session_unknown', error: '宿主返回的会话身份或预设不匹配' } });
          }
        }
        if (record?.state !== 'settled') savePreparedReceipt('settled', 'created');
        if (!preparationCurrent()) return withPreparedReceipt(preparationMismatch());
        const nativeWorkspaceId = record?.workspaceId ?? null;
        const workspaceError = workspaceRegistrationError(preparationId, nativeWorkspaceId);
        if (workspaceError) {
          // Native creation is settled. A fresh preparation can retry once the workspace is usable.
          workbench.invalidatePreparation(preparationId);
          return workspaceError;
        }
        if (!workbench.bindSession(preparationId, sessionId, nativeWorkspaceId)) {
          return withPreparedReceipt(preparationMismatch());
        }
        latestCreatedSession = sessionId;
        return { status: 200, body: { ok: true, sessionId, sessionContext, state: state() } };
      } catch (error) {
        if (preparationChanged) return { status: 409, body: { ok: false, code: 'preparation_mismatch', error: '准备状态已变化，会话未创建' } };
        if (record) {
          try { savePreparedReceipt('unknown', nativeConfirmed ? 'created' : null); } catch { /* retain durable native receipt */ }
          // 脱敏的宿主侧原因：主人能据此判断是缺模型、缺预设还是别的
          const failure = nativeCreateFailure(error);
          return withPreparedReceipt({ status: 503, body: { ok: false, code: 'session_unknown',
            error: nativeConfirmed ? '会话已创建，无法完成本次准备' : `原会话创建结果未确认：${failure.error}`,
            operationId: preparationId } });
        }
        return { status: 503, body: { ok: false, error: '原操作记录无法保存，未创建会话' } };
      }
    });
    const operation: { workspaceId: unknown; promise: Promise<SessionResult>; result?: SessionResult } = { workspaceId: input.workspaceId, promise };
    sessionOperations.set(preparationId, operation);
    void promise.then((result) => {
      operation.result = result;
      // A failed prerequisite left no native creation record. Let the owner
      // prepare a new attempt after fixing it, without invalidating a newer attempt.
      if (!record && result.status !== 200) workbench.invalidatePreparation(preparationId);
    });
    // A timeout does not cancel or repeat the original dispatch; retain its late result.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<SessionResult>((resolve) => { timer = setTimeout(() => {
      if (record && dispatched) {
        try { savePreparedReceipt('unknown', nativeConfirmed ? 'created' : null); } catch { /* retain durable native receipt */ }
      }
      resolve(withPreparedReceipt({ status: 409, body: { ok: false, code: 'session_unknown', error: '本次准备尚未完成', operationId: preparationId } }));
    }, sessionWaitMs); });
    const outcome = await Promise.race([promise, timeout]);
    if (timer) clearTimeout(timer);
    if (recovery && outcome.status !== 200 && outcome.body.code !== 'session_unknown' && storeRecovery === recovery) {
      storeRecovery = null;
      workbench.invalidatePreparation(preparationId);
    }
    // FEAT-023 返修：预设挂着的直播入口没装载时，宿主会开出一个没有直播能力的
    // 空会话（主人看不出问题在哪）。这里按真实装载状态给出可操作的原因。
    if (outcome.status === 200) {
      if (presets && !isAgentEntryStarted()) return json({ ok: false, code: 'preset_unavailable', error: PRESET_UNAVAILABLE_MESSAGE }, 409);
      const preparationError = preparedSessionError(preparationId, outcome.body.sessionId);
      if (preparationError) return sessionResponse(preparationError);
    }
    return json(outcome.body, outcome.status);
  }, 'sessions');

  route('/api/dsh-livestream/query/cancel', ['POST'], async (request) => {
    const input = await controlBody<{ sessionId?: unknown; queryId?: unknown }>(request);
    if (!input || typeof input.sessionId !== 'string' || !input.sessionId || input.sessionId.length > 256
      || typeof input.queryId !== 'string' || !input.queryId || input.queryId.length > 128) return fail('查询身份无效');
    const epoch = show.stage.outputEpoch;
    if (!epoch || show.currentSession !== input.sessionId || show.status().query?.queryId !== input.queryId) return fail('查询已变化，请刷新后重试', 409);
    const result = queryTurns.cancel(input.sessionId, input.queryId, epoch);
    if (!result) return fail('查询已变化，请刷新后重试', 409);
    if (!result.alreadyCancelled) cancelNativeQueryTurn(result.lease);
    return json(state());
  }, 'query cancel');

  route('/api/dsh-livestream/tts/preview', ['POST'], async (request) => {
    const patch = await body<{ text?: unknown; tts?: unknown } | null>(request);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || typeof patch.text !== 'string') return fail('试听文字无效');
    const text = patch.text.trim();
    const characters = [...text];
    const malformed = characters.some((character) => character.length === 1 && character.charCodeAt(0) >= 0xd800 && character.charCodeAt(0) <= 0xdfff);
    if (!text || malformed || characters.length > 200) return fail('试听文字须为 1 至 200 个字');
    let tts;
    try {
      tts = mergeTtsSettings(settings.tts, patch.tts === undefined ? {} : patch.tts);
    } catch {
      return patch.tts === undefined ? fail('声音配置不可用，请在设置中修正', 503) : fail('声音设置无效');
    }
    if (tts.backend === 'yovoice' && (!process.env.YOVOICE_URL || !process.env.YOVOICE_API_TOKEN || !['voxcpm2-q8', 'voxcpm2-bf16'].includes(tts.yovoiceModel))) return fail('yovoice 配置不可用', 503);
    const timeout = AbortSignal.timeout(90_000);
    try {
      const result = await previewSpeech(text, AbortSignal.any([request.signal, timeout]), tts);
      if (!result) return fail('未配置该音色所需的凭据', 503);
      request.signal.throwIfAborted();
      return new Response(new Uint8Array(result.audio), { headers: { 'content-type': 'audio/mpeg', 'cache-control': 'no-store' } });
    } catch {
      if (timeout.aborted) return fail('试听超时', 504);
      if (request.signal.aborted) throw request.signal.reason;
      return fail('语音服务不可用，请检查配置后重试', 502);
    }
  }, 'tts preview');

  // ── 直播工作台（FEAT-018）─────────────────────────────────────────────
  // 管理动作单在途：启动、停止、试音检查同时只跑一个，避免互相踩状态。
  let workbenchBusy = false;
  const withWorkbenchLock = async (task: () => Promise<Response>): Promise<Response> => {
    if (workbenchBusy) return fail('工作台操作正在进行，请稍候', 409);
    workbenchBusy = true;
    try {
      return await task();
    } finally {
      workbenchBusy = false;
    }
  };

  route('/api/dsh-livestream/workbench', ['POST'], async (request) => {
    const input = await controlBody<{ action?: unknown; intent?: unknown; replaceSessionId?: unknown }>(request);
    if (!input || typeof input.action !== 'string') return fail('工作台操作无效');
    const action = input.action;
    if (action === 'prepare') return json({ ok: true, workbench: await workbench.prepare() });
    if (action === 'prepare-voice') {
      // FEAT-018 T004：只启动独占语音服务；不隐式启动采集。
      return withWorkbenchLock(async () => json({ ok: true, workbench: await workbench.prepareVoice() }));
    }
    if (action === 'stop-services') {
      return withWorkbenchLock(async () => json({ ok: true, workbench: await workbench.stopServices() }));
    }
    if (action === 'check-room') {
      await workbench.checkRoom();
      return json({ ok: true, workbench: workbench.view() });
    }
    if (action === 'check-voice') {
      return withWorkbenchLock(async () => {
        await workbench.checkVoice();
        return json({ ok: true, workbench: workbench.view() });
      });
    }
    if (action === 'start-show') {
      return withWorkbenchLock(async () => {
        // FEAT-023：意图决定前提。本机彩排不查房间、不连采集器；平台主持仍查房间。
        const intent: WorkbenchStartIntent = isWorkbenchStartIntent(input.intent) ? input.intent : 'platform';
        const replacing = input.replaceSessionId !== undefined;
        let oldSessionId: string | null = null;
        let generation = 0;
        let epoch: string | null = null;
        let binding: import('./storeChannel').StoreBinding | null = null;
        if (replacing) {
          if (typeof input.replaceSessionId !== 'string' || !input.replaceSessionId || !storeChannel.configured
            || !show.isOnAir || show.currentSession !== input.replaceSessionId || show.isRehearsal !== (intent === 'rehearsal')
            || show.status().turnFailure?.kind !== 'store_unavailable' || !snapshotForSession(input.replaceSessionId)?.storeBinding) {
            return fail('原场次不可恢复，请刷新后重试', 409);
          }
          oldSessionId = input.replaceSessionId;
          generation = show.currentSessionGeneration;
          epoch = show.stage.outputEpoch;
          const current = await storeChannel.binding();
          if (current.status !== 'bound') return fail('门店资料当前不可用，请稍后重试或下播后重开', 409);
          binding = current;
          if (!show.isOnAir || show.currentSession !== oldSessionId || show.currentSessionGeneration !== generation
            || show.stage.outputEpoch !== epoch || show.status().turnFailure?.kind !== 'store_unavailable') return fail('原场次已变化，请刷新后重试', 409);
        }
        const legacyRecovery = replacing && intent === 'platform' && !(workbench.installed && settings.livePlatform === 'douyin');
        if (intent === 'platform' && !legacyRecovery) {
          const room = await workbench.checkRoom();
          if (room.state !== 'ready') return json({ ok: false, error: room.reason ?? '请先保存抖音房间', code: 'room_not_ready', workbench: workbench.view() }, 409);
        }
        // T004：语音没准备、证据过期或配置变化时，在开始动作内按需准备并重新检查。
        if (!legacyRecovery) {
          const voice = await workbench.refreshVoiceForStart(intent);
          if (!voice.ok) return json({ ok: false, error: voice.error, code: 'voice_not_ready', workbench: workbench.view() }, 409);
        }
        if (replacing && (!show.isOnAir || show.currentSession !== oldSessionId || show.currentSessionGeneration !== generation
          || show.stage.outputEpoch !== epoch || show.status().turnFailure?.kind !== 'store_unavailable')) return fail('原场次已变化，请刷新后重试', 409);
        if (replacing && (!storeRecovery || !recoveryCurrent(storeRecovery) || storeRecovery.oldSessionId !== oldSessionId || storeRecovery.intent !== intent || !binding || !sameStoreBinding(storeRecovery.binding, binding))) {
          workbench.invalidatePreparation();
          storeRecovery = null;
        }
        const readiness = workbench.verifyStart(intent, legacyRecovery);
        if (!readiness.ok) return json({ ok: false, error: readiness.error, code: readiness.code, workbench: workbench.view() }, 409);
        if (replacing && storeRecovery && storeRecovery.operationId !== readiness.operationId) storeRecovery = null;
        if (replacing && oldSessionId && binding && !storeRecovery) storeRecovery = { oldSessionId, generation, epoch, intent, operationId: readiness.operationId, binding };
        return json({ ok: true, operationId: readiness.operationId, workbench: workbench.view() });
      });
    }
    if (action === 'stop-show') {
      return withWorkbenchLock(async () => {
        const result = await workbench.stopShow({ keepRoomSubscription: isWorkbenchStartIntent(input.intent) && input.intent === 'rehearsal' });
        return json({ ok: true, ...result, workbench: workbench.view() });
      });
    }
    return fail('工作台操作无效');
  }, 'workbench');

  // ── 我的音色（FEAT-018）：上传、私有试听、命名保存、应用 ──────────────
  const voiceEntryView = (entry: { id: string; name: string; durationSec: number | null; createdAt: number }, applied: boolean) => ({
    id: entry.id,
    name: entry.name,
    durationSec: entry.durationSec,
    applied,
    createdAt: entry.createdAt,
  });

  route('/api/dsh-livestream/voices/upload', ['POST'], async (request) => {
    const name = new URL(request.url).searchParams.get('name') ?? '';
    const bytes = await binaryBody(request, 20 * 1024 * 1024);
    if (!bytes) return fail('录音无效或超过 20 MiB');
    try {
      const entry = await workbench.uploadVoice(name, bytes, request.signal);
      return json({ ok: true, voice: voiceEntryView(entry, false) });
    } catch (error) {
      return fail(`上传录音失败：${(error as Error).message}`, 502);
    }
  }, 'voice upload');

  route('/api/dsh-livestream/voices/preview', ['POST'], async (request) => {
    const input = await controlBody<{ voiceId?: unknown; text?: unknown }>(request);
    const voiceId = typeof input?.voiceId === 'string' ? input.voiceId.trim() : '';
    const text = typeof input?.text === 'string' ? input.text.trim() : '';
    if (!voiceId) return fail('音色无效');
    if (!text || [...text].length > 60) return fail('试听文字须为 1 至 60 个字');
    const entry = workbench.voices.find(voiceId);
    if (!entry) return fail('没有这个音色', 404);
    // 私有试听：同一个 YovoiceClient 串行执行，不进舞台、不进直播会话。
    try {
      const result = await synthesizeYovoice(
        text,
        AbortSignal.any([request.signal, AbortSignal.timeout(90_000)]),
        settings.tts.yovoiceModel,
        settings.tts.yovoiceVoice,
        entry.referenceId,
      );
      return new Response(new Uint8Array(result.audio), { headers: { 'content-type': 'audio/mpeg', 'cache-control': 'no-store' } });
    } catch (error) {
      return fail(`试听失败：${(error as Error).message}`, 502);
    }
  }, 'voice preview');

  route('/api/dsh-livestream/voices/save', ['POST'], async (request) => {
    const input = await controlBody<{ voiceId?: unknown; name?: unknown }>(request);
    const voiceId = typeof input?.voiceId === 'string' ? input.voiceId.trim() : '';
    const name = typeof input?.name === 'string' ? input.name : '';
    if (!voiceId) return fail('音色无效');
    try {
      const entry = workbench.voices.save(voiceId, name);
      return json({ ok: true, voice: voiceEntryView(entry, settings.tts.yovoiceVoiceId === entry.id) });
    } catch (error) {
      return fail((error as Error).message, 400);
    }
  }, 'voice save');

  route('/api/dsh-livestream/voices/apply', ['POST'], async (request) => {
    const input = await controlBody<{ voiceId?: unknown }>(request);
    const voiceId = typeof input?.voiceId === 'string' ? input.voiceId.trim() : '';
    if (!voiceId) return fail('音色无效');
    if (!workbench.voices.saved(voiceId)) return fail('没有这个音色', 404);
    workbench.applyVoice(voiceId);
    return json({ ok: true, workbench: workbench.view() });
  }, 'voice apply');

  route('/api/dsh-livestream/voices/remove', ['POST'], async (request) => {
    const input = await controlBody<{ voiceId?: unknown }>(request);
    const voiceId = typeof input?.voiceId === 'string' ? input.voiceId.trim() : '';
    if (!voiceId) return fail('音色无效');
    workbench.voices.remove(voiceId);
    if (settings.tts.yovoiceVoiceId === voiceId) workbench.applyVoice('');
    return json({ ok: true, workbench: workbench.view() });
  }, 'voice remove');

  let connectInFlight = false;
  let pendingBiliConnect: { id: string; revision: string } | null = null;
  let pendingSessionConnect: { sessionId: string; generation: number; sourceStarted: boolean } | null = null;
  const cancelPendingSessionConnect = () => {
    const pending = pendingSessionConnect;
    // An HTTP mutation may already have been dispatched: do not cancel or
    // clear its unknown result. Only an established local subscription can
    // be detached here; earlier phases settle under their original journal.
    if (!pending?.sourceStarted) return;
    roomControl.detach();
    if (show.hub.currentConfig && show.currentSession === pending.sessionId
      && show.currentSessionGeneration === pending.generation) show.disconnect();
  };
  route('/api/dsh-livestream/connect', ['POST'], async (request) => {
    const input = await controlBody<{ controlRevision?: unknown; action?: unknown; connectId?: unknown; source?: unknown }>(request);
    if (!input) return fail('连接请求无效');
    if (!roomControl.matches(input.controlRevision)) return json({ ok: false, error: '房间状态已变化，请刷新后重试', roomControl: roomControlSnapshot() }, 409);
    if (input.action !== undefined && input.action !== 'connect' && input.action !== 'retry' && input.action !== 'adopt') return fail('连接操作无效');
    if (input.connectId !== undefined && (typeof input.connectId !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(input.connectId))) return fail('连接标识无效');
    let platform = settings.livePlatform;
    let requestedRoom: string | number | null = platform === 'douyin' ? settings.douyinRoomId || null : settings.roomId;
    if (input.source !== undefined) {
      if (typeof input.controlRevision !== 'string' || !input.source || typeof input.source !== 'object' || Array.isArray(input.source)) return fail('来源意图无效');
      const source = input.source as { platform?: unknown; roomId?: unknown };
      if ((source.platform !== 'douyin' && source.platform !== 'bilibili') || Object.keys(source).some((key) => key !== 'platform' && key !== 'roomId')) return fail('来源意图无效');
      platform = source.platform;
      requestedRoom = platform === 'douyin' ? settings.douyinRoomId || null : settings.roomId;
      if (!requestedRoom || source.roomId !== requestedRoom) return fail('来源房间已变化，请刷新后重试', 409);
      if (!show.isOnAir || !show.isRehearsal) return fail('仅能在本机彩排中使用此来源意图', 409);
    }
    if (input.action === 'adopt') {
      if (input.source === undefined || roomControl.locked || connectInFlight || !requestedRoom
        || !show.adoptRehearsalSource(platform, requestedRoom)) return fail('当前房间没有可接入的有效订阅', 409);
      return json(state());
    }
    if (connectInFlight) return fail('连接正在进行，请稍候', 409);
    const session = input.source === undefined ? null : { sessionId: show.currentSession!, generation: show.currentSessionGeneration, sourceStarted: false };
    const sessionCurrent = () => !session || (show.isOnAir && show.isRehearsal
      && show.currentSession === session.sessionId && show.currentSessionGeneration === session.generation);
    const terminalRetry = platform === 'douyin' && input.action === 'retry' && show.status().live.state === 'error'
      && show.hub.currentConfig?.platform === platform && show.hub.currentConfig.roomId === requestedRoom;
    if (show.hub.currentConfig && !terminalRetry) return fail('请先断开当前订阅', 409);
    if (platform === 'douyin') {
      const roomId = String(requestedRoom ?? '');
      if (!roomId) return fail('先填抖音房间号');
      const revision = roomControl.revision;
      connectInFlight = true;
      pendingSessionConnect = session;
      try {
        if (workbench.installed) {
          await workbench.ensureCollector();
          // 采集进程启动期间，房间仍可能被修改、断开或下播。
          if (!sessionCurrent() || !roomControl.matches(revision) || (input.source === undefined && settings.livePlatform !== 'douyin') || settings.douyinRoomId !== roomId) {
            return json({ ok: false, error: '房间状态已变化，请重新连接', roomControl: roomControlSnapshot() }, 409);
          }
        }
        await roomControl.connect(roomId, (bridgeUrl) => new Promise((resolve) => {
          if (!sessionCurrent()) { resolve('error'); return; }
          if (terminalRetry) show.hub.disconnect();
          show.connectTarget({ platform: 'douyin', roomId, bridgeUrl, onInitialized: resolve });
          if (session) session.sourceStarted = true;
        }));
      } catch (error) { return json({ ok: false, error: (error as Error).message, roomControl: roomControlSnapshot() }, roomControl.locked ? 409 : 502); }
      finally { connectInFlight = false; if (pendingSessionConnect === session) pendingSessionConnect = null; }
    } else {
      if (localRehearsal) return fail('本地彩排模式不连接 B 站');
      if (typeof requestedRoom !== 'number') return fail('先填直播间房间号');
      if (roomControl.locked) return fail('采集操作尚未确认，不能切换目标', 409);
      const pending = typeof input.connectId === 'string' && typeof input.controlRevision === 'string'
        ? { id: input.connectId, revision: input.controlRevision } : null;
      pendingBiliConnect = pending;
      roomControl.advance();
      const lease = beginBiliOperation();
      connectInFlight = true;
      pendingSessionConnect = session;
      try {
        const currentCookie = await cookie();
        lease.assertCurrent();
        if (!sessionCurrent() || settings.roomId !== requestedRoom || (input.source === undefined && settings.livePlatform !== 'bilibili')) throw new Error('房间已变化');
        show.connect(requestedRoom, currentCookie, settings.ownRooms.includes(requestedRoom));
      } catch {
        return fail('连接已取消，请重新连接', 409);
      } finally {
        connectInFlight = false;
        if (pendingSessionConnect === session) pendingSessionConnect = null;
        if (pendingBiliConnect === pending) pendingBiliConnect = null;
        lease.release();
      }
    }
    return json(state());
  }, 'connect');

  route('/api/dsh-livestream/disconnect', ['POST'], async (request) => {
    const input = await controlBody<{ controlRevision?: unknown; cancelConnectId?: unknown }>(request);
    if (!input) return fail('断开请求无效');
    const matchesPending = pendingBiliConnect !== null && input.cancelConnectId === pendingBiliConnect.id
      && input.controlRevision === pendingBiliConnect.revision;
    if (!roomControl.matches(input.controlRevision) && !matchesPending) return json({ ok: false, error: '房间状态已变化，请刷新后重试', roomControl: roomControlSnapshot() }, 409);
    pendingBiliConnect = null;
    roomControl.detach();
    invalidateTarget();
    show.disconnect();
    return json(state());
  }, 'disconnect');

  route('/api/dsh-livestream/collector/stop', ['POST'], async (request) => {
    const input = await controlBody<{ controlRevision?: unknown; confirmSharedEffect?: unknown }>(request);
    if (!input) return fail('停止请求无效');
    if (!roomControl.matches(input.controlRevision)) return json({ ok: false, error: '房间状态已变化，请刷新后重试', roomControl: roomControlSnapshot() }, 409);
    if (input.confirmSharedEffect !== true) return fail('请确认停止会影响使用该房间采集的其他程序');
    if (settings.livePlatform !== 'douyin' || !settings.douyinRoomId) return fail('请先保存抖音房间');
    if (roomControl.locked) return json({ ok: false, error: '采集操作尚未确认，不能停止', roomControl: roomControlSnapshot() }, 409);
    invalidateTarget();
    show.disconnect();
    try {
      await roomControl.stop(settings.douyinRoomId);
      return json(state());
    } catch (error) {
      return json({ ok: false, error: (error as Error).message, roomControl: roomControlSnapshot() }, roomControl.locked ? 409 : 502);
    }
  }, 'collector stop');

  route('/api/dsh-livestream/onair', ['POST'], async (request) => {
    const { sessionId, intent: rawIntent, replaceSessionId, operationId } = await body<{ sessionId?: string; intent?: unknown; replaceSessionId?: unknown; operationId?: unknown }>(request);
    if (!sessionId) return fail('缺她直播用的会话');
    if (sessionId.startsWith('dsh-private-registration-')) return fail('私有回合不能用于直播', 409);
    const intent: WorkbenchStartIntent = isWorkbenchStartIntent(rawIntent) ? rawIntent : 'platform';
    const target = currentSessionTarget();
    const platform = target.platform;
    const recovery = replaceSessionId === undefined ? null : recoveryFor(replaceSessionId, intent, operationId);
    if (replaceSessionId !== undefined && !recovery) return fail('原场次或准备已变化，请重新开始', 409);
    const originalBroadcast = activeBroadcastSession();
    const broadcastAllowsStart = () => activeBroadcastSession() === originalBroadcast
      && (intent === 'platform' || !broadcast.hasActivity)
      && (!originalBroadcast || (broadcast.streaming
        && (originalBroadcast.sessionId === sessionId || originalBroadcast.sessionId === recovery?.oldSessionId)));
    if (!broadcastAllowsStart()) return fail('推流尚未确认或属于其他场次，请先在直播台核对当前推流', 409);
    const prepared = workbench.preparedIntent;
    if (prepared && prepared !== intent) return fail('准备身份与开始意图不一致，请重新准备', 409);
    if (sessionId.startsWith('livestream-') && workbench.journal.hasCorruptFile) {
      return fail('无法核对原会话创建台账，请恢复台账后重新开始', 503);
    }
    // A native creation receipt belongs to its original platform target.
    const original = workbench.journal.sessionCreates().find((record) => record.sessionId === sessionId);
    if (original?.unpreparedStageAllowed !== undefined
      && !unpreparedSessionMatches(original, intent, target)) {
      return sessionResponse(preparationMismatch());
    }
    // 已登记的准备会话在准备失效或宿主重启后仍归原工作台创建路径。
    const createdWithPreparation = !!original && original.unpreparedStageAllowed === undefined;
    const requiresPreparation = createdWithPreparation || !!recovery || intent === 'rehearsal' || (workbench.installed && platform === 'douyin');
    const preparedSession = requiresPreparation ? workbench.verifiedSessionBinding(sessionId) : null;
    if (storeChannel.configured) {
      const current = await storeChannel.binding();
      const expected = snapshotForSession(sessionId)?.storeBinding;
      if (expected && !sameStoreBinding(expected, current)) {
        return fail('店铺绑定不可用或已变化，请新开会话，或下播后重开', 409);
      }
      if (current.status !== 'unbound' && (!expected || !storeSessionControl.isLightActive(sessionId, expected))) return fail('店铺绑定不可用或已变化，请新开会话', 409);
    }
    // FEAT-006：管理会话核对绑定 ready、平台与 native cwd 后才开播；保存、重查、创建会话本身均不触发 onair。
    // onair 只核对：绝不在此补绑/恢复成 ready（未恢复、恢复首装失败、刷新失败的管理会话一律 409）。
    // 绑定 ready 经运行时回调由 agent 子插件核对（保持 index→agent 无静态依赖）
    const managed = await verifyManagedOnair(sessionId, sessionTools.verify?.(sessionId));
    if (!managed.ok) return fail(managed.error, 409);
    if (requiresPreparation && (!preparedSession || (recovery && recovery.operationId !== preparedSession.operationId))) {
      return sessionResponse(preparationMismatch());
    }
    let nextOperations: typeof activeOperations = null;
    if (!show.isOnAir || show.currentSession !== sessionId) {
      let script: ReturnType<typeof operations.view>['script'];
      try { script = operations.view().script; }
      catch { return fail('运营资料不可用；请检查本机数据', 503); }
      let plan: { ids: string[]; currentId: string | null } = { ids: [], currentId: null };
      if (plannedProducts) {
        const current = await ownerOperations();
        const expected = snapshotForSession(sessionId)?.storeBinding;
        const key = planKey(current.catalog);
        if (key === null || (key === 'local' ? !!expected : !expected || current.catalog.status !== 'bound' || expected.storeId !== current.catalog.storeId || `${expected.bindingId}:${expected.bindingRevision}` !== key)) return fail('门店已变化，请新开会话', 409);
        if (plannedProducts?.key === key && plannedProducts.storeId === (current.catalog.status === 'bound' ? current.catalog.storeId : undefined)) {
          const ids = plannedProducts.ids.filter((id) => current.operations.products.items.some((item) => item.id === id));
          plan = { ids, currentId: plannedProducts.currentId && ids.includes(plannedProducts.currentId) ? plannedProducts.currentId : null };
        }
      }
      nextOperations = { sessionId, script: { ...script }, productId: plan.currentId, productIds: plan.ids };
    }
    if (recovery) {
      const current = await storeChannel.binding();
      if (storeRecovery !== recovery || !recoveryCurrent(recovery)
        || !sameStoreBinding(recovery.binding, current) || !sameStoreBinding(recovery.binding, snapshotForSession(sessionId)?.storeBinding ?? { status: 'unavailable' })) {
        return fail('门店、准备或原场次已变化，请重新开始', 409);
      }
    }
    // 目录和门店检查可能跨越平台变更、工作区注销或另一场开播。
    if (intent === 'platform' ? !sameSessionTarget(target, currentSessionTarget())
      : platform !== settings.livePlatform && snapshotForSession(sessionId)) {
      return sessionResponse(preparationMismatch());
    }
    if (original?.unpreparedStageAllowed !== undefined && !unpreparedSessionMatches(original, intent, target)) {
      return sessionResponse(preparationMismatch());
    }
    if (!broadcastAllowsStart()) return fail('推流尚未确认或属于其他场次，请先在直播台核对当前推流', 409);
    if (original?.replaceSessionId && original.replaceSessionId !== recovery?.oldSessionId
      && (!show.isOnAir || show.currentSession !== sessionId)) {
      return sessionResponse(preparationMismatch());
    }
    if (show.isOnAir && !recovery) {
      if (preparedSession) {
        if (show.currentSession !== sessionId) return fail('已有活动场次', 409);
        if (workbench.verifiedSessionBinding(sessionId)?.operationId !== preparedSession.operationId) {
          return sessionResponse(preparationMismatch());
        }
        return json(state());
      }
      if (show.currentSession && show.currentSession !== sessionId && snapshotForSession(show.currentSession)?.storeBinding) {
        return fail('已有活动场次；请使用原场次的恢复操作', 409);
      }
    }
    if (preparedSession) {
      const preparationError = preparedSessionError(preparedSession.operationId, sessionId);
      if (preparationError) return sessionResponse(preparationError);
    }
    if (pendingSessionConnect && pendingSessionConnect.sessionId !== sessionId) cancelPendingSessionConnect();
    const previousOperations = activeOperations;
    if (nextOperations) {
      setActiveOperations(nextOperations);
      latestCreatedSession = sessionId;
    }
    let undoPersona: (() => void) | undefined;
    if (!show.isOnAir || show.currentSession !== sessionId) {
      try { undoPersona = frozenPersonas.write(sessionId, sessionTools.persona?.(sessionId, activeOperations?.script.persona) ?? activeOperations?.script.persona ?? ''); }
      catch { setActiveOperations(previousOperations); return fail('无法保存本场人设；请检查本机数据', 503); }
    }
    // FEAT-023：彩排宿主模式先切，再开播——这一场从第一轮起就没有账号工具，
    // 视频工具组换成不碰账号的匿名点播组。
    // 开播失败要把宿主模式还回去：否则彩排宿主模式会一直挂着，下一场正式场
    // 也拿不到账号工具（模式门禁会一直按彩排处理）。
    const previousRehearsalHost = rehearsalHostActive();
    setRehearsalHost(intent === 'rehearsal');
    try {
      const opening = activeOperations?.sessionId === sessionId ? activeOperations.script.opening : undefined;
      if (recovery) {
        show.replaceUnavailableStoreSession(sessionId, opening, { rehearsal: intent === 'rehearsal' });
        if (originalBroadcast) originalBroadcast.sessionId = sessionId;
        storeRecovery = null;
      } else {
        show.goLive(sessionId, undefined, opening, { rehearsal: intent === 'rehearsal' });
      }
    }
    catch (error) {
      setActiveOperations(previousOperations);
      try { undoPersona?.(); }
      catch (rollbackError) { hooks.log('warn', `恢复原人设快照失败：${(rollbackError as Error).message}`); }
      setRehearsalHost(previousRehearsalHost);
      throw error;
    }
    plannedProducts = null;
    // 先推上流、后开播的：这一场一开始就不是彩排
    if (broadcast.streaming) show.markBroadcast();
    if (settings.livePlatform === 'bilibili' && intent !== 'rehearsal') {
      dm.newShow();
      social.newShow();
    }
    return json(state());
  }, 'onair');

  route('/api/dsh-livestream/offair', ['POST'], async (request) => {
    const { intent: rawIntent } = await body<{ intent?: unknown }>(request);
    cancelPendingSessionConnect();
    const intent: WorkbenchStartIntent = isWorkbenchStartIntent(rawIntent) ? rawIntent : 'platform';
    // 本机彩排：直接收尾，舞台退出本场；房间订阅不是彩排的，主人自己连的房间保留。
    if (intent === 'rehearsal' || show.isRehearsal) {
      if (workbench.installed) await workbench.stopShow({ keepRoomSubscription: true });
      else {
        workbench.invalidatePreparation();
        show.endLiveImmediately();
      }
      // 彩排宿主模式解除：账号工具与正式视频组回到原位
      setRehearsalHost(false);
    }
    // 抖音直接收尾，避免先进入会创建新语音的 B 站道别流程。
    else if (workbench.installed && settings.livePlatform === 'douyin') await workbench.stopShow();
    else {
      show.endLive();
      stopBroadcastAfterEnding();
    }
    setActiveOperations(null);
    return json(state());
  }, 'offair');

  // 推流到 B 站：开播拿推流码、OBS 推流（在后台跑，进度看 state().broadcast）
  route('/api/dsh-livestream/broadcast/start', ['POST'], async (request) => {
    const input = await controlBody<{ sessionId?: unknown }>(request);
    if (localRehearsal || settings.livePlatform === 'douyin') return fail('当前模式不推流');
    // FEAT-023：本机彩排不推流——彩排只有本机模拟观众，没有对外的流。
    if (show.isRehearsal) return fail('本机彩排不推流');
    if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('推流请求无效');
    const { sessionId } = input;
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256)) {
      return fail('推流会话标识无效');
    }
    if (broadcast.hasActivity) {
      if (broadcastSession?.sessionId !== sessionId) return fail('已有另一场推流，请先结束原推流', 409);
      return json(state());
    }
    if (typeof sessionId === 'string') {
      const original = workbench.journal.sessionCreates().find((record) => record.sessionId === sessionId);
      if (!original || !unpreparedSessionMatches(original, 'platform', currentSessionTarget())) {
        return sessionResponse(preparationMismatch());
      }
      if (show.isOnAir && show.currentSession !== sessionId) return fail('已有另一场直播，请先结束原场次', 409);
    }
    const start: BroadcastSession | null = typeof sessionId === 'string' ? { sessionId, confirmedTarget: null } : null;
    broadcastSession = start;
    broadcast.start(start ? (roomId) => {
      const discovered = currentSessionTarget();
      if (broadcastSession === start && discovered.platform === 'bilibili' && discovered.roomId === String(roomId)) {
        start.confirmedTarget = discovered;
      }
    } : undefined);
    return json(state());
  }, 'broadcast start');

  route('/api/dsh-livestream/broadcast/stop', ['POST'], async (request) => {
    if (localRehearsal || settings.livePlatform === 'douyin') return fail('当前模式不使用 OBS');
    const input = await controlBody<{ sessionId?: unknown }>(request);
    if (!input) return fail('停止推流请求无效');
    const { sessionId } = input;
    if (sessionId !== undefined && sessionId !== null
      && (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256)) return fail('推流会话标识无效');
    if (sessionId !== undefined && broadcast.hasActivity && (broadcastSession?.sessionId ?? null) !== sessionId) {
      return fail('推流归属已变化，请在直播台核对后重试', 409);
    }
    await broadcast.stop();
    return json(state());
  }, 'broadcast stop');

  // 检查 OBS：没开就打开（在 DSH 所在的桌面会话里），设好专用配置和场景，回一帧节目画面；不推流
  route('/api/dsh-livestream/obs/check', ['POST'], async () => {
    if (localRehearsal || settings.livePlatform === 'douyin') return fail('当前模式不使用 OBS');
    try {
      const obs = await connectObs(true);
      try {
        return json({ ok: true, ...(await checkObs(obs, server.url, settings.streamKbps)) });
      } finally {
        obs.close();
      }
    } catch (err) {
      return fail((err as Error).message, 500);
    }
  }, 'obs check');

  // 开播账号：现在登的是谁；扫码登录（拿到的 Cookie 直接存进 DSH 凭据，不经过网页）
  route('/api/dsh-livestream/account', ['GET'], async () => json({ ok: true, account: localRehearsal || settings.livePlatform === 'douyin' ? null : await whoIs(await cookie()) }), 'account');
  route('/api/dsh-livestream/login/start', ['POST'], async () => {
    if (localRehearsal || settings.livePlatform === 'douyin') return fail('当前模式不登录 B 站');
    try {
      return json({ ok: true, ...(await startQrLogin()) });
    } catch (err) {
      return fail((err as Error).message, 502);
    }
  }, 'login start');
  route('/api/dsh-livestream/login/poll', ['POST'], async (request) => {
    if (localRehearsal || settings.livePlatform === 'douyin') return fail('当前模式不登录 B 站');
    const { key } = await body<{ key?: string }>(request);
    if (!key) return fail('缺 key');
    try {
      const result = await pollQrLogin(String(key));
      if (result.state !== 'ok') return json({ ok: true, state: result.state, ...(result.state === 'error' ? { message: result.message } : {}) });
      const account = await whoIs(result.cookie);
      if (!account) return json({ ok: true, state: 'error', message: '登录成功了，但用这个 Cookie 查不到账号' });
      assertBiliCurrent();
      await hooks.setSecret(SECRETS.cookie, result.cookie);
      return json({ ok: true, state: 'ok', account });
    } catch (err) {
      return fail((err as Error).message, 502);
    }
  }, 'login poll');

  // 点单队列：主人改一单的状态（{ id, state: queued|doing|done|dropped }），或者清空（{ clear: true }）
  route('/api/dsh-livestream/orders', ['POST'], async (request) => {
    const { id, state: to, clear } = await body<{ id?: number; state?: string; clear?: boolean }>(request);
    const ok = (['queued', 'doing', 'done', 'dropped'] as const).find((s) => s === to);
    return show.ownerOrders({ id: Number(id) || undefined, state: ok, clear: !!clear }) ? json(state()) : fail('没有这一单，或者状态不对');
  }, 'orders');

  route('/api/dsh-livestream/owner', ['POST'], async (request) => {
    const { text, who, line } = await body<{ text?: string; who?: string; line?: string }>(request);
    if (!text?.trim()) return fail('说点什么');
    if (line === 'game') return fail('这场没有独立游戏玩家');
    show.ownerSay(text, who ? String(who).slice(0, 20) : undefined);
    return json({ ok: true });
  }, 'owner');

  // 主人明确分享外部游戏状态；只接受当前场次的有限字段。
  route('/api/dsh-livestream/owner/game-summary', ['POST'], async (request) => {
    const input = await body<{ sessionId?: unknown; generation?: unknown; title?: unknown; status?: unknown }>(request);
    if (!show.isOnAir || !show.currentSession || input.sessionId !== show.currentSession
      || !show.stage.outputEpoch || input.generation !== show.stage.outputEpoch) return fail('场次已变化，请重新分享', 409);
    const status = input.status === 'running' ? '进行中' : input.status === 'paused' ? '已暂停' : input.status === 'finished' ? '已结束' : null;
    const title = typeof input.title === 'string' ? input.title.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 100) : '';
    if (!status || !title) return fail('没有可分享的游戏状态');
    show.ownerSay(`主人分享的外部游戏概要（仅供参考）：游戏名称 ${JSON.stringify(title)}；状态 ${status}。`);
    return json({ ok: true });
  }, 'owner game summary');

  // 嘉宾上直播间说话（Claude 小姐这些在电脑前帮忙管直播的人）：用嘉宾的音色念给观众听，字幕写嘉宾的名字；念完交给她回。念完才返回
  route('/api/dsh-livestream/guest', ['POST'], async (request) => {
    const { who, text, voice } = await body<{ who?: string; text?: string; voice?: string }>(request);
    if (!text?.trim()) return fail('说点什么');
    if (!show.isOnAir) return fail('没在播');
    const name = String(who ?? '').trim().slice(0, 20) || 'Claude小姐';
    const said = await show.guestSay(name, text.slice(0, 300), String(voice ?? '').trim() || GUEST_VOICE, AbortSignal.timeout(120_000));
    return json({ ok: true, said });
  }, 'guest');

  // 念稿：主人写好的话由她原样念出来（口播、公告、彩排台词），不经过她的会话；[mood] 标记照样换表情。念完才返回。
  // prepare: true 只提前合成好语音（一串台词先全部 prepare，念的时候句和句之间不用等合成）
  route('/api/dsh-livestream/say', ['POST'], async (request) => {
    const { text, prepare } = await body<{ text?: string; prepare?: boolean }>(request);
    if (!text?.trim()) return fail('念什么');
    if (prepare) {
      for (const part of splitByMood(text.slice(0, 500), currentMoods())) prepareSpeech(speakable(part.text));
      return json({ ok: true });
    }
    const said: string[] = [];
    for (const part of splitByMood(text.slice(0, 500), currentMoods())) said.push(await show.say(part.text, part.mood, AbortSignal.timeout(120_000)));
    return json({ ok: true, said: said.filter(Boolean) });
  }, 'say');

  route('/api/dsh-livestream/simulate', ['POST'], async (request) => {
    const event = simulated(await body(request));
    if (!event) return fail('模拟的事件不完整');
    show.inject(event);
    return json({ ok: true });
  }, 'simulate');

  // Owner-only, deliberately local example. The caller must name the current session.
  route('/api/dsh-livestream/example-source', ['POST'], async (request) => {
    if (!settings.exampleSourceEnabled) return fail('示例来源未启用', 403);
    const input = await controlBody<Record<string, unknown>>(request);
    const keys = ['sessionId', 'roomId', 'viewerId', 'eventId', 'name', 'text'];
    if (!input || Object.keys(input).some((key) => !keys.includes(key))
      || keys.some((key) => typeof input[key] !== 'string' || !(input[key] as string).trim()
        || (input[key] as string).length > (key === 'text' ? 300 : 80))) return fail('示例来源输入无效');
    const values = Object.fromEntries(keys.map((key) => [key, (input[key] as string).trim()])) as Record<string, string>;
    if (!show.sendExample(values.sessionId, { roomId: values.roomId, viewerId: values.viewerId, eventId: values.eventId, name: values.name, text: values.text })) {
      return fail('请先开始当前本机彩排并刷新场次', 409);
    }
    return json({ ok: true });
  }, 'example source');

  // 控制台的事件流：舞台事件（不带语音）+ 每秒一次状态
  route('/api/dsh-livestream/events', ['GET'], () => {
    let unsubscribe: (() => void) | null = null;
    let tick: NodeJS.Timeout | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        const send = (text: string) => { try { controller.enqueue(enc.encode(text)); } catch { /* 已关闭 */ } };
        unsubscribe = show.stage.subscribe((event: StageEvent) => {
          if (event.type === 'hello') return;
          send(`data: ${JSON.stringify(event.type === 'say' ? { ...event, audio: null } : event)}\n\n`);
        }, false);
        const status = () => {
          send(`event: status\ndata: ${JSON.stringify(show.status())}\n\n`);
          send(`event: broadcast\ndata: ${JSON.stringify(broadcastState())}\n\n`);
        };
        tick = setInterval(status, 1000);
        status();
      },
      cancel() {
        unsubscribe?.();
        if (tick) clearInterval(tick);
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
  }, 'events');
}
