import { createWeatherSource } from '../body/weather';
import { StoreChannel, storeConfigFromEnv } from './storeChannel';
import { StoreSessionControl, storeLocksFromEnv } from './storeSessionControl';
/**
 * 插件的共享状态：宿主根插件（index.ts）和 agent 子插件（agent.ts）用同一份（同一个进程，同一个模块实例）。
 *
 *   - show：这一场直播的身体
 *   - server：舞台服务器（OBS 打开的那个地址）
 *   - settings：房间号、角色、模板……存在 DSH_HOME/dsh-livestream/settings.json（控制台里改）
 *   - 机密（B 站 Cookie、豆包密钥）不在这里：走 DSH 的凭据服务，按名字取
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LiveShow, type LiveSnapshot } from '../body/show';
import { Whisper } from '../body/asr';
import { BiliAccount } from '../body/biliAccount';
import { BiliVideos } from '../body/biliVideo';
import { BiliSocial } from '../body/biliSocial';
import { VideoLibrary } from '../body/videoLibrary';
import { SocialManager } from '../body/social';
import { Broadcast } from '../body/broadcast';
import { DmManager } from '../body/dm';
import { Packs } from '../body/packs';
import { StageServer } from '../body/server';
import { canSpeak, subtitleTimeline, synthesize, type TtsAuth } from '../body/tts';
import { synthesizeMacos } from '../body/macosTts';
import { synthesizeYovoice, yovoiceClient } from '../body/yovoiceTts';
import { DEFAULT_VOICE } from '../body/voices';
import type { DistillLlm } from '../core/memory/distill';
import type { Topic } from '../core/attention/topics';
import type { CharacterManifest, GameSource, TemplateManifest } from '../stage/protocol';
import { gameRect } from '../stage/layout';
import { connectObs, showGameSources } from '../body/obs';
import type { OwnerPace } from '../core/attention/attention';
import { assertBiliCurrent, beginBiliOperation, inBiliOperation } from '../shared/biliOperations';
import { parseDouyinRoomId } from '../shared/liveTarget';
import type { LiveEvent, LivePlatform } from '../core/live';
import { parseOperationsSave, type OperationsView } from '../shared/operations';
import { mergeQuerySettings, type QuerySettings } from '../shared/readOnlyQuery';
import { assetTypeByName, isVideoType, stageDesignDefaults, type AssetSlot, type SlotDefault, type StageDesignView, type StageLook } from '../shared/stageDesign';
import { DouyinRoomControl } from './douyinRoomControl';
import { LocalStageController } from './localStage';
import { OperationsStore } from './operations';
import { FrozenPersonaStore, LegacyPersonaEvidenceStore } from './frozenPersona';
import { StageDesignStore } from './stageDesign';
import { Workbench } from './workbench';
import { defaultTtsSettings, mergeTtsSettings, type TtsSettings } from '../shared/ttsSettings';
import { parsePublicChatSettings, type PublicChatSettings } from '../publicChat/settings';

export interface Settings {
  livePlatform: LivePlatform;
  douyinRoomId: string;
  roomId: number | null;
  platformTargetRevision: string;
  character: string;
  template: string;
  /** 空串用角色包的默认音色 */
  voice: string;
  tts: TtsSettings;
  readOnlyQueries: QuerySettings;
  publicChat: PublicChatSettings;
  stagePort: number;
  stageToken: string;
  /** 下播提炼观众记忆用的模型（provider/model） */
  distillModel: string;
  /** 没话题多少秒后自己找话说 */
  idleAfterSec: number;
  /** 她在玩游戏时，弹幕至少隔多少秒推给她一次（越大回得越少、玩得越多） */
  gameChatGapSec: number;
  /** 主人说是自己的直播间（记住常来的观众）；别的房间只旁观、不建档 */
  ownRooms: number[];
  /** 开播时真的推流到 B 站（默认关：只在本地彩排） */
  broadcast: boolean;
  /** 开播用的分区（子分区 id）；null 用 B 站给账号准备的默认分区 */
  areaId: number | null;
  /** 开播前改成这个标题；空串不改 */
  liveTitle: string;
  /** 推流协议：srt（B 站给了就用，跨境、丢包的网络上比 rtmp 稳）或 rtmp */
  pushProtocol: 'srt' | 'rtmp';
  /** 推流码率（kbps） */
  streamKbps: number;
  /** 直播间封面图片的路径（本机文件）；空串不换 */
  liveCover: string;
  /** 装了 faster-whisper 的 Python（视频没字幕时听写用）；空串不听写 */
  asrPython: string;
  /** whisper 模型：large-v3-turbo（有显卡）、small（只有 CPU）…… */
  asrModel: string;
  /** 告示板：主人想让观众知道的。空行分页，每页第一行是标题；空串不显示告示板 */
  boardText: string;
  /** 滚动通知：画面最底下一条滚动的字，出状况时告诉观众（卡了、在修、马上回来）；空串不显示 */
  noticeText: string;
  /** 主人定的节奏（秒）：没填的项按直播间热度自动；欢迎填 off 就不欢迎新观众 */
  pace: Pace;
  /** 黑名单：主人拉黑的观众。她不欢迎、不回、不记、不看主页、不私信；别的程序（私信、运营）读这个文件也照着跳过 */
  blocked: BlockedViewer[];
  /** 直播会话上下文保存记录（FEAT-006）：结构见 shared/sessionContext；损坏值原样保留并显示 invalid */
  sessionContext?: unknown;
  operationsVoiceRevision?: number;
  registrationEnabled?: boolean;
  registrationRevision?: number;
  /** FEAT-022：本机彩排的匿名 B 站视频点播（默认关；只在未开播或未收尾时改）。 */
  rehearsalVideoEnabled: boolean;
  exampleSourceEnabled: boolean;
  /** FEAT-023：公开示例工具（文本变换）（默认关；由主人在正常设置里显式开启）。 */
  exampleToolEnabled: boolean;
}

export interface BlockedViewer {
  /** B 站 UID */
  uid: string;
  name: string;
  /** 为什么拉黑（主人自己看的） */
  why: string;
  at: number;
}

export interface Pace {
  welcomeSec?: number | 'off';
  thanksSec?: number;
  followSec?: number;
  chatPicks?: number;
}

/** 控制台填的节奏 → 注意力层用的（毫秒） */
function ownerPace(p: Pace | undefined): OwnerPace {
  if (!p) return {};
  return {
    ...(p.welcomeSec === 'off' ? { welcomeOff: true } : p.welcomeSec !== undefined ? { welcomeGapMs: p.welcomeSec * 1000 } : {}),
    ...(p.thanksSec !== undefined ? { thanksGapMs: p.thanksSec * 1000 } : {}),
    ...(p.followSec !== undefined ? { followGapMs: p.followSec * 1000 } : {}),
    ...(p.chatPicks !== undefined ? { chatPicks: p.chatPicks } : {}),
  };
}

/** 告示板默认写的：观众怎么跟她玩 */
export const DEFAULT_BOARD = [
  '想看什么，跟大肥鱼说',
  '说个大概：「想看猫猫」',
  '她自己去 B 站搜、挑来放',
  '找错了告诉她，她再找',
  '',
  '还可以这样玩',
  '让她「看看我的主页」',
  '常来的观众她会记住',
  '她靠字幕听，也会看一眼画面',
  '',
  '大肥鱼是怎么玩游戏的',
  '她自己看游戏画面、想好下一步',
  '下指令给游戏里的身体去做',
  '边玩边回弹幕，没人替她玩',
].join('\n');

const LOCAL_BOARD = '本地彩排\n和主人聊天，回应模拟观众的弹幕与礼物';
export const DOUYIN_BOARD = '和大肥鱼聊聊天\n发弹幕提问，一起聊聊有趣的事\n谢谢大家的陪伴与支持';

/** 机密的名字（DSH 凭据）。豆包的和 dsh-game 共用 */
export const SECRETS = {
  cookie: 'BILIBILI_COOKIE',
  ttsApiKey: 'DOUBAO_TTS_API_KEY',
  ttsAppId: 'DOUBAO_TTS_APP_ID',
  ttsAccessKey: 'DOUBAO_TTS_ACCESS_KEY',
} as const;

export const PRESET_ID = 'dsh-livestream';
export const localRehearsal = process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL === '1';

/**
 * FEAT-023：本机彩排宿主模式。
 *
 * 彩排场次期间，宿主把平台账号工具整组摘下，换上不碰账号的匿名点播组
 * （两组同名，同一层不能并存）。切换在开播前完成，所以这一场从第一轮起
 * 就只有彩排该有的能力。
 */
let rehearsalHost = false;
const rehearsalHostListeners = new Set<() => void>();

export function rehearsalHostActive(): boolean {
  return rehearsalHost;
}

/** 切换彩排宿主模式；同一状态不重复通知。 */
export function setRehearsalHost(on: boolean): void {
  if (rehearsalHost === on) return;
  rehearsalHost = on;
  for (const listener of [...rehearsalHostListeners]) {
    try { listener(); } catch (error) { console.error('[dsh-livestream] 彩排宿主切换出错：', error); }
  }
}

export function onRehearsalHostChange(listener: () => void): () => void {
  rehearsalHostListeners.add(listener);
  return () => { rehearsalHostListeners.delete(listener); };
}

export const dataDir = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'dsh-livestream');

/** Host-only configuration; neither token nor bundle path is exposed through the owner DTO. */
const storeConfig = storeConfigFromEnv(process.env);
export const storeChannel = new StoreChannel(storeConfig);
export const storeSessionControl = new StoreSessionControl(storeConfig, storeLocksFromEnv(process.env),
  process.platform === 'darwin' && process.env.DSH_STORE_TEST_ONLY_UNVERIFIED_COORDINATION === '1', dataDir,
  process.env.DSH_STORE_LOCKS !== undefined);

export const weatherSource = createWeatherSource({
  cacheFile: join(dataDir, 'weather-cache-v1.json'),
  geocoderUrl: process.env.DSH_LIVESTREAM_WEATHER_GEOCODER_URL,
  onDiagnostic: (code) => console.warn(`[dsh-livestream] weather: ${code}`),
});

/** 插件包目录（构建产物在 lib/ 或 lib/chunks/，往上找 package.json） */
export function packageDir(): string {
  // 组合/测试环境可显式指定包目录（深嵌套的私有构建输出超出向上查找范围时使用）
  const override = process.env.DSH_LIVESTREAM_PACKAGE_DIR;
  if (override && existsSync(join(override, 'package.json'))
    && (JSON.parse(readFileSync(join(override, 'package.json'), 'utf8')) as { name?: string }).name === 'dsh-livestream') {
    return override;
  }
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 4; i++) {
    const file = join(dir, 'package.json');
    if (existsSync(file) && (JSON.parse(readFileSync(file, 'utf8')) as { name?: string }).name === 'dsh-livestream') return dir;
    dir = dirname(dir);
  }
  throw new Error('dsh-livestream: 找不到插件包目录');
}

const SETTINGS_FILE = join(dataDir, 'settings.json');

function loadSettings(): Settings {
  let saved: Partial<Settings> = {};
  try {
    saved = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8')) as Partial<Settings>;
  } catch {
    // 第一次用
  }
  const settings: Settings = {
    livePlatform: 'bilibili',
    douyinRoomId: '',
    roomId: null,
    platformTargetRevision: '',
    character: 'dafeiyu',
    template: 'default',
    voice: '',
    tts: defaultTtsSettings(process.env, saved.voice ?? ''),
    readOnlyQueries: { weather: false, publicSearch: false },
    publicChat: parsePublicChatSettings(undefined),
    stagePort: 7390,
    stageToken: '',
    distillModel: 'deepseek-official/deepseek-flash',
    idleAfterSec: 45,
    gameChatGapSec: 15,
    ownRooms: [],
    broadcast: false,
    areaId: null,
    liveTitle: '',
    pushProtocol: 'srt',
    streamKbps: 4500,
    liveCover: '',
    asrPython: '',
    asrModel: 'large-v3-turbo',
    boardText: DEFAULT_BOARD,
    noticeText: '',
    pace: {},
    blocked: [],
    rehearsalVideoEnabled: false,
    exampleSourceEnabled: false,
    exampleToolEnabled: false,
    ...saved,
  };
  if (settings.livePlatform !== 'bilibili' && settings.livePlatform !== 'douyin') settings.livePlatform = 'bilibili';
  if (typeof settings.platformTargetRevision !== 'string' || !/^[a-f0-9]{24}$/.test(settings.platformTargetRevision)) {
    settings.platformTargetRevision = '';
  }
  // FEAT-022：缺字段或坏的旧值一律按 false（严格布尔），不做宽松解释
  settings.rehearsalVideoEnabled = settings.rehearsalVideoEnabled === true;
  settings.exampleSourceEnabled = settings.exampleSourceEnabled === true;
  settings.exampleToolEnabled = settings.exampleToolEnabled === true;
  settings.publicChat = parsePublicChatSettings(saved.publicChat);
  try {
    settings.douyinRoomId = settings.douyinRoomId ? parseDouyinRoomId(settings.douyinRoomId) : '';
  } catch {
    settings.douyinRoomId = '';
  }
  settings.tts = mergeTtsSettings(defaultTtsSettings(process.env, saved.voice ?? ''), saved.tts ?? {}, { allowInvalidCurrent: true });
  try {
    settings.readOnlyQueries = mergeQuerySettings(undefined, saved.readOnlyQueries ?? {});
  } catch {
    settings.readOnlyQueries = { weather: false, publicSearch: false };
  }
  settings.voice = settings.tts.doubaoVoice;
  if (!settings.stageToken) {
    settings.stageToken = randomBytes(12).toString('base64url');
    saveSettings(settings);
  }
  return settings;
}

function saveSettings(next: Settings): void {
  mkdirSync(dataDir, { recursive: true });
  const temporary = join(dataDir, `.settings-${randomBytes(16).toString('hex')}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, SETTINGS_FILE);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export const settings: Settings = loadSettings();
export const operations = new OperationsStore(dataDir);
/** 舞台设计（REQ-023）：独立于 settings 的版本化快照 + 私有素材目录；损坏时按默认设计显示并拒绝写入 */
export const stageDesignStore = new StageDesignStore(dataDir);
type ActiveOperations = { sessionId: string; script: OperationsView['script']; productId: string | null; productIds?: string[] };
export let activeOperations: ActiveOperations | null = null;
export function setActiveOperations(value: typeof activeOperations): void { activeOperations = value; }
const platformListeners = new Set<() => void>();
const querySettingsListeners = new Set<() => void>();
export let queryServiceStatus: 'unverified' | 'available' | 'incompatible' = 'unverified';
export function setQueryServiceStatus(status: typeof queryServiceStatus): void { queryServiceStatus = status; }
export function onQuerySettingsChange(listener: () => void): () => void {
  querySettingsListeners.add(listener);
  return () => querySettingsListeners.delete(listener);
}
export function onPlatformChange(listener: () => void): () => void {
  platformListeners.add(listener);
  return () => platformListeners.delete(listener);
}

export function updateSettings(patch: Partial<Settings>): Settings {
  let tts = patch.tts ? mergeTtsSettings(settings.tts, patch.tts) : settings.tts;
  if (patch.voice !== undefined) {
    if (patch.tts?.doubaoVoice !== undefined && patch.voice.trim() !== tts.doubaoVoice) throw new Error('音色设置冲突');
    tts = mergeTtsSettings(tts, { doubaoVoice: patch.voice });
  }
  const readOnlyQueries = patch.readOnlyQueries
    ? mergeQuerySettings(settings.readOnlyQueries, patch.readOnlyQueries)
    : settings.readOnlyQueries;
  const next = { ...settings, ...patch, tts, readOnlyQueries, voice: tts.doubaoVoice };
  const platformChanged = next.livePlatform !== settings.livePlatform;
  const platformRoomChanged = next.livePlatform === 'douyin' ? next.douyinRoomId !== settings.douyinRoomId : next.roomId !== settings.roomId;
  const targetChanged = platformChanged || platformRoomChanged;
  // The revision is committed with its room and survives restarts and switches back to that room.
  next.platformTargetRevision = targetChanged ? randomBytes(12).toString('hex') : settings.platformTargetRevision;
  saveSettings(next);
  const queryChanged = (settings.readOnlyQueries.weather && !next.readOnlyQueries.weather)
    || (settings.readOnlyQueries.publicSearch && !next.readOnlyQueries.publicSearch);
  Object.assign(settings, next);
  // A saved target change retires the old platform preparation, even if the owner later switches back.
  if (targetChanged && workbench.preparedIntent === 'platform') workbench.invalidatePreparation();
  if (queryChanged) for (const listener of querySettingsListeners) listener();
  if (platformChanged) {
    for (const listener of platformListeners) {
      try { listener(); } catch (error) { console.warn('[dsh-livestream] 更新平台工具失败：', error); }
    }
  }
  if (patch.tts || patch.voice !== undefined || patch.character !== undefined) {
    for (const entry of prepared.values()) entry.controller.abort();
    prepared.clear();
  }
  return settings;
}

/** agent 子插件接上 DSH 的服务后填这里：读机密、调模型 */
export const hooks: {
  secret: (name: string) => Promise<string>;
  /** 存一个机密（扫码登录拿到的 Cookie）；没有凭据服务时抛错 */
  setSecret: (name: string, value: string) => Promise<void>;
  push: (sessionId: string, text: string, now?: boolean, topic?: Topic) => Promise<boolean>;
  canSuggestVideo: (sessionId: string) => boolean;
  canUseTool: (sessionId: string, name: string) => boolean;
  initializeWatch: (sessionId: string) => void;
  complete: ((model: string, system: string, user: string) => Promise<string>) | null;
  log: (level: 'info' | 'warn', message: string) => void;
} = {
  secret: async (name) => process.env[name] ?? '',
  setSecret: async () => { throw new Error('这个 DSH 没有凭据服务，存不了'); },
  push: async () => false,
  canSuggestVideo: () => false,
  canUseTool: () => false,
  initializeWatch: () => {},
  complete: null,
  log: (level, message) => (level === 'warn' ? console.warn : console.log)(`[dsh-livestream] ${message}`),
};

/**
 * FEAT-006：管理会话受限绑定的接线点。agent 子插件加载后填这里：
 * - onCreated：preset-scoped 串行 agent/created 的实际处理器——原生创建/恢复在返回与首个工具集合解析前
 *   调用它完成快照恢复、校验与限制安装；listener 抛错让原生回滚该次创建/恢复。
 * - verify：创建/恢复返回后宿主路由（index.ts）核对绑定状态，不重新绑定、不补装权限。
 * 通过运行时回调接线而不是让 index.ts 静态 import agent 子插件（否则 dsh-tools 会进所有宿主端 bundle）。
 */
export const sessionTools: {
  onCreated: ((payload: { agent: any; source?: unknown }) => Promise<void>) | null;
  verify: ((sessionId: string) => { bound: boolean; note?: string }) | null;
  storeRoles: ((sessionId: string) => { greeting: boolean; sales: boolean } | undefined) | null;
  persona: ((sessionId: string, saved: string | undefined) => string) | null;
} = { onCreated: null, verify: null, storeRoles: null, persona: null };

export const publicChatBridge: {
  onLiveStarted: (() => void) | null;
  onLiveInvalidated: (() => void) | null;
  rememberReply: ((messageId: string, agent: object, event: object) => boolean) | null;
  forgetReply: ((messageId: string) => void) | null;
  beginReply: ((agent: object, turn: string, signal: AbortSignal, messages: Array<{ id?: string }>) => void) | null;
  replyAvailable: ((agent: object, signal: AbortSignal) => boolean) | null;
  sendReply: ((agent: object, signal: AbortSignal, text: unknown) => Promise<unknown>) | null;
} = { onLiveStarted: null, onLiveInvalidated: null, rememberReply: null, forgetReply: null,
  beginReply: null, replyAvailable: null, sendReply: null };

async function ttsAuth(voice: string): Promise<TtsAuth | null> {
  const [apiKey, appId, accessKey] = await Promise.all([hooks.secret(SECRETS.ttsApiKey), hooks.secret(SECRETS.ttsAppId), hooks.secret(SECRETS.ttsAccessKey)]);
  const auth = { apiKey, appId, accessKey };
  return canSpeak(auth, voice) ? auth : null;
}

export const packs = new Packs(packageDir(), dataDir);

export function currentCharacter(): CharacterManifest | null {
  return packs.character(settings.character);
}

export function currentVoice(): string {
  return settings.voice || currentCharacter()?.voice || DEFAULT_VOICE;
}

/** 她能用的表情：角色包里有的 */
export function currentMoods(): string[] {
  const c = currentCharacter();
  const moods = c?.clips?.moods ?? c?.image?.moods ?? {};
  return ['talk', ...Object.keys(moods)];
}

const distill: DistillLlm = async (system, user) => {
  if (!hooks.complete) throw new Error('DSH 的模型服务还没接上');
  return hooks.complete(settings.distillModel, system, user);
};

export const show = new LiveShow(
  {
    push: (sessionId, text, now, topic) => hooks.push(sessionId, text, now, topic),
    canSuggestVideo: (sessionId) => hooks.canSuggestVideo(sessionId),
    canUseTool: (sessionId, name) => hooks.canUseTool(sessionId, name),
    initializeWatch: (sessionId) => hooks.initializeWatch(sessionId),
    synthesize: (text, signal, voice) => {
      if (voice) return speech(text, signal, voice);
      const snapshot = speechSnapshot();
      const key = preparedKey(snapshot, text);
      const ready = prepared.get(key);
      if (ready) {
        prepared.delete(key);
        const abort = () => ready.controller.abort(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        return ready.promise.catch((error) => {
          if (signal.aborted) throw error;
          return speech(text, signal, undefined, snapshot);
        }).finally(() => signal.removeEventListener('abort', abort));
      }
      return speech(text, signal, undefined, snapshot);
    },
    synthTimeoutMs: () => settings.tts.backend === 'yovoice' ? 90_000 : 15_000,
    distill,
    log: (level, message) => hooks.log(level, message),
    persist: (snapshot) => saveLive(snapshot),
    onGame: (source) => {
      placeGame(source);
      // 真实 OBS 窗口游戏接管布局时回收本机设备（T002）；普通网页游戏与撤下不影响
      reclaimLocalStageIfBlocked();
    },
    onLiveInvalidated: (detail) => {
      publicChatBridge.onLiveInvalidated?.();
    },
    onLiveStarted: () => publicChatBridge.onLiveStarted?.(),
  },
  { dataDir, names: currentCharacter()?.names ?? [], idleAfterMs: () => settings.idleAfterSec * 1000, pace: () => ownerPace(settings.pace), board: currentBoard, title: () => settings.liveTitle, gameChatGapMs: () => (settings.gameChatGapSec ?? 15) * 1000, blocked: (uid) => settings.blocked.some((b) => b.uid === uid) },
);

show.setPlatform(settings.livePlatform);

// ── 本机舞台控制（REQ-023 / FEAT-020-T002）─────────────────────────────
// owner 路由和 StageServer 共用的进程内实例；绑定、凭证、命令与回执全是内存态。

export const localStage = new LocalStageController({
  isWatchable: (watcherId) => show.stage.isSpeaker(watcherId),
  sendToWatcher: (watcherId, event) => show.stage.sendToWatcher(watcherId, event),
  isOnAir: () => show.isOnAir,
});
show.stage.onSpeakerLeave((watcherId) => localStage.watcherGone(watcherId));
show.stage.onOutputChange(() => localStage.onOutputEpochChanged());

/**
 * 本机层被禁用（运营后台）或真实 OBS 窗口游戏接管布局时：回收设备并报告原因。
 * 正常位置热更新（main/pc 区域变化）不回收，保留轨道。
 */
export function reclaimLocalStageIfBlocked(): void {
  if (!stageDesignStore.view().layout.pcEnabled) {
    localStage.reclaim('本机音视频层已在运营后台禁用，设备已回收');
    return;
  }
  const game = show.gameSource;
  if (game && 'window' in game) localStage.reclaim('游戏窗口已接管布局，本机画面已回收');
}

// ── 舞台设计投影（REQ-023）──────────────────────────────

/** 角色包名（显示名的默认值） */
export function packDisplayName(): string {
  return currentCharacter()?.name ?? '她';
}

/** owner 控制台和状态接口读的只读视图：已保存快照 + 当前外观默认文案 + 各槽位默认效果投影 */
export function stageDesignView(): StageDesignView {
  return { design: stageDesignStore.view(), defaults: stageDesignDefaults(packDisplayName()), slotDefaults: stageSlotDefaults() };
}

/**
 * 各素材槽在两种外观下的默认效果（REQ-023 用户反馈）：编辑器按真实默认渲染槽位预览，
 * 「恢复默认后」参考图也用它——主人上传或已保存替换时仍能看到默认长什么样。
 * look='pack' 从当前角色包/模板清单解析（文件必须在包目录里真实存在，缺失就如实标注，不猜）；
 * look='plain' 是内置简洁占位（中性底色、显示名首字圆牌），与舞台渲染同一套语义。
 */
export function stageSlotDefaults(): Record<StageLook, Record<AssetSlot, SlotDefault>> {
  return slotDefaultProjection(currentCharacter(), packs.template(settings.template), (packKind, packId, file) => {
    const dir = packs.dir(packKind, packId);
    if (!dir || /(^|\/)\.\.?(\/|$)/.test(file) || file.startsWith('/') || file.includes('\\')) return null;
    try { return statSync(join(dir, file)).isFile() ? join(dir, file) : null; } catch { return null; }
  });
}

/** 纯投影（测试直接喂清单与文件解析器）：不给文件就落「缺失/未启用」的如实文案 */
export function slotDefaultProjection(
  character: CharacterManifest | null,
  template: TemplateManifest | null,
  fileOf: (packKind: 'characters' | 'templates', packId: string, file: string) => string | null,
): Record<StageLook, Record<AssetSlot, SlotDefault>> {
  const mediaOf = (packKind: 'characters' | 'templates', packId: string, file: string | undefined, label: string): SlotDefault => {
    if (!file) return { kind: 'none', label: `${label}（文件缺失）` };
    const type = assetTypeByName(file);
    if (!type || !fileOf(packKind, packId, file)) return { kind: 'none', label: `${label}（文件缺失）` };
    const mediaLabel = label.includes('待机') && isVideoType(type) ? label.replace('图', '动画') : label;
    return { kind: 'media', packKind, packId, file, type, label: mediaLabel };
  };
  const packIdle: SlotDefault = !character ? { kind: 'none', label: '未启用角色包' }
    : character.renderer === 'clips' && character.clips ? mediaOf('characters', character.id, character.clips.idle, '角色包待机图')
    : character.image ? mediaOf('characters', character.id, character.image.idle, '角色包待机图')
    : { kind: 'none', label: '角色包没有待机素材' };
  const packSpeaking: SlotDefault = !character ? { kind: 'none', label: '未启用角色包' }
    : character.renderer === 'clips' && character.clips?.talk ? mediaOf('characters', character.id, character.clips.talk, '角色包说话动画')
    : character.renderer === 'clips' && character.clips ? { ...packIdle, label: '与待机相同（缺说话片段）' }
    : character.image ? { ...packIdle, label: '与待机相同（发言时轻弹）' }
    : { kind: 'none', label: '角色包没有说话素材' };
  return {
    plain: {
      background: { kind: 'plain', label: '简洁中性底色' },
      waitingCover: { kind: 'plain', label: '简洁等待卡片（无封面）' },
      idle: { kind: 'plain', label: '简洁占位（显示名首字圆牌）' },
      speaking: { kind: 'plain', label: '简洁占位（发言时高亮）' },
    },
    pack: {
      background: template ? { kind: 'backdrop', label: `模板背景（${template.name}）` } : { kind: 'none', label: '未启用模板' },
      waitingCover: character?.art?.waiting ? mediaOf('characters', character.id, character.art.waiting, `角色包等待画面（${character.name}）`) : { kind: 'none', label: '无封面（模板背景与等待卡片）' },
      idle: packIdle,
      speaking: packSpeaking,
    },
  };
}

/**
 * 显示名进点名判断：自定义显示名排在角色包别名前面（字面提及识别为该角色）。
 * 整组替换 → 更新或清掉自定义名后，过期的自定义别名一并消失。
 */
export function applyStageDesignNames(): void {
  const packNames = currentCharacter()?.names ?? [];
  const custom = stageDesignStore.view().brand.displayName.trim();
  show.setNames(custom && !packNames.includes(custom) ? [custom, ...packNames] : packNames);
}

/** 保存后推给所有开着的舞台页（不重载、不动播放）；新连上的页面从 hello 拿 */
export function publishStageDesign(): void {
  show.stage.broadcast({ type: 'stage-design', design: stageDesignStore.view() });
}

applyStageDesignNames();

/**
 * 直播工作台（FEAT-018）：两项独占服务与两项就绪证据。
 *
 * 房间控制也在这里装配：工作台自己启动的采集器优先于部署配置的共享地址；
 * 没有独占实例时才用共享的兼容部署。宿主与 Agent 共用这一份实例。
 */
export const createRoomControl = (): DouyinRoomControl => new DouyinRoomControl(dataDir, {
  // FEAT-018 T004：已装工作台只允许本安装的独占采集——没有独占实例时不得回退
  // 共享采集地址（连接弹幕按需启动独占采集）。旧安装（无安装件）保持共享回退原行为。
  originProvider: (): string | null => {
    const endpoint = workbench.services?.collectorEndpoint ?? null;
    if (endpoint) return endpoint;
    if (workbench.installed) throw new Error('专属采集服务还没有启动，请在直播台点击「连接弹幕」启动采集');
    return null;
  },
});
export let roomControl: DouyinRoomControl = createRoomControl();
export function setRoomControl(control: DouyinRoomControl): void { roomControl = control; }

export const workbench: Workbench = new Workbench({
  dataDir,
  packageDir: packageDir(),
  log: (level, message) => hooks.log(level, message),
  host: {
    target: () => ({
      platform: settings.livePlatform,
      roomId: settings.livePlatform === 'douyin' ? settings.douyinRoomId || null : null,
    }),
    roomOperation: () => roomControl.operation,
    liveState: () => show.status().live.state,
    roomRevision: () => roomControl.revision,
    subscriptionMatches: (roomId) => {
      const config = show.hub.currentConfig;
      return config?.platform === 'douyin' && config.roomId === roomId
        && config.bridgeUrl === workbench.services?.collectorEndpoint;
    },
    voiceSnapshot: () => {
      const appliedVoiceId = settings.tts.yovoiceVoiceId;
      return {
        backend: settings.tts.backend,
        model: settings.tts.yovoiceModel,
        voice: settings.tts.yovoiceVoice,
        referenceId: workbench.voices.referenceIdFor(appliedVoiceId),
        appliedVoiceId,
      };
    },
    probeVoice: async (text, signal) => { await speech(text, signal); },
    applyVoice: (libraryId) => {
      const revision = settings.operationsVoiceRevision ?? 0;
      if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) throw new Error('音色版本无效，请检查本机数据');
      updateSettings({ tts: { ...settings.tts, yovoiceVoiceId: libraryId }, operationsVoiceRevision: revision + 1 });
    },
    cancelSpeech: async () => {
      abortPrepared();
      const { cancelCurrentYovoice } = await import('../body/yovoiceTts');
      await cancelCurrentYovoice('本场已结束');
    },
    endShow: () => { show.endLiveImmediately(); },
    disconnectRoom: () => { show.disconnect(); },
    detachRoom: () => { roomControl.detach(); },
  },
});

/**
 * 游戏画面上 OBS：窗口画面（Minecraft 摄像机客户端）由 OBS 抓，摆在舞台的游戏位上、垫在舞台下面；
 * 网页画面舞台自己放，OBS 里不用加东西。连不上 OBS（没开、只在本机预览）就算了
 */
export function placeGame(source: GameSource | null): void {
  if (localRehearsal || settings.livePlatform !== 'bilibili') return;
  const template = packs.template(settings.template);
  const windowSource = source && 'window' in source ? source : null;
  const lease = beginBiliOperation();
  void inBiliOperation(lease, async () => {
    let obs: Awaited<ReturnType<typeof connectObs>> | null = null;
    try {
      obs = await connectObs(false);
      assertBiliCurrent();
      await showGameSources(obs, windowSource, template ? gameRect(template) : { x: 0, y: 0, w: 1920, h: 1080 });
      hooks.log('info', windowSource ? `游戏画面上舞台：${windowSource.window}` : '游戏画面撤下');
    } catch (err) {
      hooks.log('warn', `游戏画面没能放进 OBS：${(err as Error).message}`);
    } finally {
      obs?.close();
      lease.release();
    }
  });
}

/**
 * 默认告示里的名字跟着当前显示名走（显式改名后「和大肥鱼聊聊天」变成当前名字）；
 * 主人保存过的自定义告示按原文使用，不做任何替换。
 */
export function substituteDefaultBoard(text: string): string {
  const packName = packDisplayName();
  const displayName = stageDesignStore.view().brand.displayName.trim();
  if (!packName || !displayName || displayName === packName) return text;
  return text.split(packName).join(displayName);
}

/** 告示板换了：舞台马上换（之后连上的舞台页也拿到最新的） */
function currentBoard(): string {
  if (settings.boardText !== DEFAULT_BOARD) return settings.boardText;
  if (settings.livePlatform === 'douyin') return substituteDefaultBoard(DOUYIN_BOARD);
  return localRehearsal ? LOCAL_BOARD : substituteDefaultBoard(settings.boardText);
}

export function publishBoard(): void {
  show.stage.broadcast({ type: 'board', text: currentBoard() });
}
publishBoard();

/** 滚动通知换了：舞台马上换 */
export function publishNotice(): void {
  show.stage.broadcast({ type: 'notice', text: settings.noticeText ?? '' });
}
publishNotice();

type SpeechSnapshot = { tts: TtsSettings; voice: string; referenceId: string | null };

function speechSnapshot(tts = settings.tts, override?: string): SpeechSnapshot {
  // 已应用的本人音色：合成用上游参考音色 id；在途合成持有自己的 snapshot，不受之后的换音色影响。
  const referenceId = tts.backend === 'yovoice' ? workbench.voices.referenceIdFor(tts.yovoiceVoiceId) : null;
  return {
    tts: { ...tts },
    voice: override || tts.doubaoVoice || currentCharacter()?.voice || DEFAULT_VOICE,
    referenceId,
  };
}

function preparedKey(snapshot: SpeechSnapshot, text: string): string {
  return JSON.stringify([snapshot.tts, snapshot.voice, snapshot.referenceId, text]);
}

export async function speech(text: string, signal: AbortSignal, voice?: string, snapshot = speechSnapshot(settings.tts, voice)): Promise<{ audio: Uint8Array; timeline: Array<{ chars: number; atMs: number }> } | null> {
  const { tts } = snapshot;
  if (tts.backend === 'yovoice') {
    if (!['voxcpm2-q8', 'voxcpm2-bf16'].includes(tts.yovoiceModel)) throw new Error('不支持的 yovoice 模型');
    const { audio, words } = await synthesizeYovoice(text, signal, tts.yovoiceModel, tts.yovoiceVoice, snapshot.referenceId);
    return { audio, timeline: subtitleTimeline(text, words) };
  }
  if (tts.backend === 'macos') {
    const { audio, words } = await synthesizeMacos(text, signal, tts.macosVoice);
    return { audio, timeline: subtitleTimeline(text, words) };
  }
  const auth = await ttsAuth(snapshot.voice);
  if (!auth) return null;
  const { audio, words } = await synthesize(auth, snapshot.voice, text, signal, tts.doubaoRate);
  return { audio, timeline: subtitleTimeline(text, words) };
}

export function previewSpeech(text: string, signal: AbortSignal, tts: TtsSettings) {
  return speech(text, signal, undefined, speechSnapshot(tts));
}

/** 提前合成好的句子（念稿时先合成、念的时候直接用，句和句之间不空等）：音色|文字 → 语音 */
const prepared = new Map<string, { controller: AbortController; promise: Promise<Awaited<ReturnType<typeof speech>>> }>();

/** 取消所有提前合成的句子（本场收尾用）：只取消本插件自己排的合成。 */
export function abortPrepared(): void {
  for (const entry of prepared.values()) entry.controller.abort();
  prepared.clear();
}

/** 提前合成一句（text 是 speakable 处理过的那段）；最多留 40 句，用掉就删 */
export function prepareSpeech(text: string): void {
  const snapshot = speechSnapshot();
  const key = preparedKey(snapshot, text);
  if (!text || prepared.has(key)) return;
  const controller = new AbortController();
  const timeout = snapshot.tts.backend === 'yovoice' ? 120_000 : 60_000;
  const promise = speech(text, AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]), undefined, snapshot);
  void promise.catch(() => {});
  prepared.set(key, { controller, promise });
  while (prepared.size > 40) {
    const oldest = prepared.keys().next().value!;
    prepared.get(oldest)?.controller.abort();
    prepared.delete(oldest);
  }
}

export const server = new StageServer({
  port: settings.stagePort,
  token: settings.stageToken,
  packageDir: packageDir(),
  packs,
  stage: show.stage,
  current: () => ({ character: settings.character, template: settings.template }),
  design: () => stageDesignStore.view(),
  designAsset: {
    // ID 必须在当前提交的清单内；清单损坏（failure 非空）时不认任何素材
    resolve: (id) => stageDesignStore.assetFile(id),
  },
  media: {
    source: (id) => show.player.source(id),
    report: (id, state, positionSec, detail) => show.player.report(id, state, positionSec, detail),
  },
  localStage: {
    attach: (input, expectedOrigin) => localStage.attach(input, expectedOrigin),
    reattach: (input, expectedOrigin) => localStage.reattach(input, expectedOrigin),
    report: (input) => localStage.report(input),
  },
  log: (level, message) => hooks.log(level, message),
});

export async function cookie(): Promise<string> {
  if (localRehearsal || settings.livePlatform !== 'bilibili') throw new Error('当前模式不使用 B 站 Cookie');
  assertBiliCurrent();
  const value = await hooks.secret(SECRETS.cookie);
  assertBiliCurrent();
  return value;
}

/** 推流到 B 站：开播拿推流码、OBS 推流、下播 */
export const broadcast = new Broadcast({
  cookie,
  stageUrl: () => server.url,
  areaId: () => settings.areaId,
  title: () => settings.liveTitle.trim() || null,
  protocol: () => settings.pushProtocol,
  kbps: () => settings.streamKbps,
  cover: () => {
    const file = settings.liveCover.trim();
    if (!file || !existsSync(file)) return null;
    const ext = extname(file).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    return { data: new Uint8Array(readFileSync(file)), mime };
  },
  // 开播账号的直播间：记下来、标成自己的直播间（记住观众），连上它的弹幕
  onRoom: (roomId) => {
    updateSettings({ roomId, ownRooms: [...new Set([...settings.ownRooms, roomId])] });
    const status = show.status();
    if (status.roomId !== roomId || status.live.state === 'idle' || status.live.state === 'error') {
      const lease = beginBiliOperation();
      void inBiliOperation(lease, async () => {
        const currentCookie = await cookie();
        lease.assertCurrent();
        show.connect(roomId, currentCookie, true);
      }).catch(() => {}).finally(() => lease.release());
    } else {
      show.rememberViewers = true;
    }
  },
  onStreaming: () => show.markBroadcast(),
  log: (level, message) => hooks.log(level, message),
});

/** 她给观众发私信（开播账号）：B 站「对方没关注只能发一条」等规矩在这里管 */
export const dm = new DmManager(new BiliAccount(cookie), join(dataDir, 'dm.json'));

// ── 断点续播：在播的这一场存在磁盘上，插件（DSH）重启后接着播 ──

const LIVE_FILE = join(dataDir, 'live.json');
export const frozenPersonas = new FrozenPersonaStore(dataDir);
export const legacyPersonaEvidence = new LegacyPersonaEvidenceStore(dataDir);
export function archiveLegacyPersonaEvidence(): void { legacyPersonaEvidence.archiveFile(LIVE_FILE); }
/** Read without consuming: legacy Douyin must never auto-resume its room. */
export function legacyLiveSnapshot(): unknown {
  try { return JSON.parse(readFileSync(LIVE_FILE, 'utf8')); } catch { return null; }
}

type SavedLive = LiveSnapshot & {
  broadcasting: boolean;
  activeScript?: { sessionId: string; robotEpoch: string; script: OperationsView['script'] };
};

function saveLive(snapshot: LiveSnapshot | null): void {
  try {
    if (!snapshot) {
      rmSync(LIVE_FILE, { force: true });
      return;
    }
    const activeScript = snapshot.platform === 'bilibili' && snapshot.robotEpoch && activeOperations?.sessionId === snapshot.sessionId
      ? { sessionId: snapshot.sessionId, robotEpoch: snapshot.robotEpoch, script: activeOperations.script }
      : undefined;
    const saved: SavedLive = { ...snapshot, broadcasting: broadcast.streaming, activeScript };
    const temporary = join(dataDir, `.live-${randomBytes(16).toString('hex')}.tmp`);
    try {
      writeFileSync(temporary, JSON.stringify(saved), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, LIVE_FILE);
    } finally {
      rmSync(temporary, { force: true });
    }
  } catch (err) {
    hooks.log('warn', `存不了直播状态：${(err as Error).message}`);
  }
}

/** agent 子插件（她的会话）起来、装好推消息的钩子了没有 */
let agentAttached = false;
export const agentReady = (): boolean => agentAttached;
export function markAgentReady(): void {
  agentAttached = true;
}

/** 上次停下时还在播的那一场（没有返回 null）；读了就删，接上以后会重新存 */
export function takeLive(): (LiveSnapshot & { broadcasting: boolean; activeOperations: ActiveOperations | null }) | null {
  try {
    const saved = JSON.parse(readFileSync(LIVE_FILE, 'utf8')) as SavedLive;
    rmSync(LIVE_FILE, { force: true });
    if (!saved?.sessionId) return null;
    const stored = saved.activeScript;
    const script = saved.platform === 'bilibili' && saved.robotEpoch
      && stored?.sessionId === saved.sessionId && stored.robotEpoch === saved.robotEpoch
      ? parseOperationsSave({ domain: 'script', expectedRevision: stored.script?.revision, text: stored.script?.text, ...(stored.script && Object.hasOwn(stored.script, 'opening') ? { opening: stored.script.opening } : {}), ...(stored.script && Object.hasOwn(stored.script, 'persona') ? { persona: stored.script.persona } : {}) })
      : null;
    const activeOperations = script?.domain === 'script'
      ? { sessionId: saved.sessionId, script: { revision: script.expectedRevision, text: script.text, ...(script.opening !== undefined ? { opening: script.opening } : {}), ...(script.persona !== undefined ? { persona: script.persona } : {}) }, productId: null }
      : null;
    return { ...saved, activeOperations };
  } catch {
    return null;
  }
}

/** 她点赞、看评论、发评论、看收件箱（开播账号） */
export const social = new SocialManager(new BiliSocial(cookie));

/** 直播时每隔一会儿看一眼收件箱：开播以后新来的私信、回复、@，没别的事时告诉她 */
const INBOX_EVERY_MS = 90_000;

/**
 * FEAT-023：本场模式门禁。
 *
 * 收件箱是开播账号的读操作，只有正式 B 站场次才允许发起：
 * 本机彩排场次（show.isRehearsal）、宿主彩排模式（rehearsalHostActive）和本机彩排
 * 部署（localRehearsal）都不读账号；抖音只读接入没有 B 站收件箱。
 */
function inboxPollAllowed(): boolean {
  if (!show.isOnAir) return false;
  if (localRehearsal || show.isRehearsal || rehearsalHostActive()) return false;
  return settings.livePlatform === 'bilibili';
}

/**
 * FEAT-023：跨场次迟到失效。
 *
 * 轮询发起时记下本场身份（show.currentSessionGeneration：换场就变），结果回来时身份
 * 已变就把结果丢掉——上一场的迟到私信不投给新场。身份没变也再看一眼本场模式：
 * 这一场期间变成彩排就不再投递。
 */
async function pollInbox(): Promise<void> {
  if (!inboxPollAllowed()) return;
  const session = show.currentSessionGeneration;
  const lease = beginBiliOperation();
  try {
    const lines = await inBiliOperation(lease, () => social.newSince());
    lease.assertCurrent();
    if (session !== show.currentSessionGeneration) return;
    if (!inboxPollAllowed()) return;
    if (lines.length) show.notifyInbox(lines);
  } catch {
    // 读不到就跳过这一轮，不影响直播。
  } finally {
    lease.release();
  }
}

setInterval(() => { void pollInbox(); }, INBOX_EVERY_MS).unref?.();

/** 她搜视频、看视频、在舞台上放视频（开播账号的 Cookie：AI 字幕要登录才给） */
export const videos = new BiliVideos(cookie);

/**
 * FEAT-022：本机彩排点播用的匿名 B 站客户端。Cookie 供给恒为空串：不读开播账号凭据、
 * 不回退到共享登录或浏览器；BiliVideos 自行申请匿名 buvid3 和 WBI key（createBiliSession('')）。
 */
export const anonymousVideos = new BiliVideos(async () => '');

/** 视频没字幕时听写（本机的 faster-whisper） */
export const asr = new Whisper({
  python: () => settings.asrPython,
  model: () => settings.asrModel.trim() || 'large-v3-turbo',
  script: join(packageDir(), 'assets', 'asr', 'whisper_worker.py'),
  dataDir,
  log: (level, message) => hooks.log(level, message),
});

/** 视频库：她看过、放过的视频（详情、字幕、原视频弹幕、每次看的记录），存在 <dataDir>/videos */
export const library = new VideoLibrary(join(dataDir, 'videos'), (message) => hooks.log('warn', message));
