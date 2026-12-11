/**
 * 直播事件的统一格式：各平台适配器把自己的协议翻译成这里的类型，
 * 下游（注意力、记忆、舞台、控制台）只认这一套，不关心来自哪个平台。
 */

export type LivePlatform = 'bilibili' | 'douyin';

/**
 * 事件来源（FEAT-023）：真实平台订阅、本机模拟观众、本地示例来源。
 *
 * 缺省按 'platform' 解释——只有宿主自己注入的输入才带其它取值。这样平台适配器
 * 不必改动，而下游（话题、能力说明、界面）能分清「这条弹幕来自真实观众还是
 * 本机模拟」，模拟输入因此不能当作真实观众身份或真实来源证明。
 */
export type LiveEventOrigin = 'platform' | 'simulated' | 'example';

/** 缺省来源：真实平台订阅。 */
export const PLATFORM_ORIGIN: LiveEventOrigin = 'platform';

/** 事件的来源判定；未标注的按真实平台处理。 */
export function eventOrigin(event: { origin?: LiveEventOrigin }): LiveEventOrigin {
  return event.origin ?? PLATFORM_ORIGIN;
}

export interface LiveUser {
  /** 平台内的用户 id；平台隐藏身份时为空串 */
  id: string;
  name: string;
  face?: string;
  /** 平台把名字打了码（如 B 站未登录时的「小***」） */
  masked?: boolean;
  /** 粉丝牌：ofThisRoom 表示是本直播间主播的牌子 */
  medal?: { name: string; level: number; ofThisRoom: boolean };
  /** 大航海等级：1 总督、2 提督、3 舰长；0/缺省为无 */
  guardLevel?: number;
  /** 本房间房管 */
  isAdmin?: boolean;
}

interface LiveEventBase {
  /** 同一条事件的稳定 id：礼物连击合并后仍沿用第一条的 id */
  id: string;
  platform: LivePlatform;
  /** 来源标记：缺省按真实平台处理；模拟与示例输入必须显式标注 */
  origin?: LiveEventOrigin;
  /** 原始示例身份；绝不作为平台身份或发送凭据。 */
  example?: { roomId: string; viewerId: string; eventId: string };
  /** 毫秒时间戳 */
  ts: number;
  user: LiveUser;
}

export interface LiveChatEvent extends LiveEventBase {
  kind: 'chat';
  text: string;
  /** 整条都是表情（表情包弹幕或纯 [表情] 文字） */
  emoteOnly?: boolean;
  /** 表情包弹幕的图片 */
  stickerUrl?: string;
  /** 文字里的小表情：「[大笑]」→ 图片地址 */
  emotes?: Record<string, string>;
}

export interface LiveGiftEvent extends LiveEventBase {
  kind: 'gift';
  giftName: string;
  count: number;
  /** 折合人民币（元）；免费礼物为 0 */
  valueYuan: number;
  valueKnown?: boolean;
}

export interface LiveSuperChatEvent extends LiveEventBase {
  kind: 'superchat';
  text: string;
  valueYuan: number;
}

export interface LiveMembershipEvent extends LiveEventBase {
  kind: 'membership';
  /** 平台的会员等级名（舰长 / 提督 / 总督） */
  levelName: string;
  level: number;
  count: number;
  valueYuan: number;
}

/** 进场、关注、分享、点赞：量大、单条价值低，弹幕姬里按计数展示 */
export interface LiveActionEvent extends LiveEventBase {
  kind: 'enter' | 'follow' | 'share' | 'like';
}

export type LiveEvent =
  | LiveChatEvent
  | LiveGiftEvent
  | LiveSuperChatEvent
  | LiveMembershipEvent
  | LiveActionEvent;

export type LiveEventKind = LiveEvent['kind'];

/** 直播间的整体状态，平台推送时更新 */
export interface LiveRoomStats {
  /** 当前在线（B 站为高能榜在线人数） */
  online?: number;
  /** 本场累计看过 */
  watched?: number;
  /** 本场累计点赞 */
  likes?: number;
  /** 正在开播 */
  live?: boolean;
}

export type LiveConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error';

export interface LiveRoomInfo {
  platform: LivePlatform;
  /** 用户填写的房间号（可能是短号） */
  roomId: number | string;
  /** 平台的真实房间号 */
  realRoomId?: number;
  title?: string;
  anchorId?: string;
  anchorName?: string;
}

export interface LiveStatus {
  state: LiveConnectionState;
  room?: LiveRoomInfo;
  /** 以登录身份连接；未登录时平台会给部分观众名字打码 */
  loggedIn: boolean;
  stats: LiveRoomStats;
  /** 最近一分钟各类事件的数量 */
  perMinute: Partial<Record<LiveEventKind, number>>;
  connectedAt?: number;
  lastError?: string;
}

/** 推给弹幕姬窗口的增量：同 id 的事件再次出现表示更新（礼物连击累加） */
export interface LiveUpdate {
  events: LiveEvent[];
  status: LiveStatus;
}

/** 连一个直播间要的参数 */
export type LiveConnection =
  | { platform: 'bilibili'; roomId: number; cookie: string }
  | { platform: 'douyin'; roomId: string; bridgeUrl: string; onInitialized?: (result: 'connected' | 'error') => void };

/**
 * 订阅证据（FEAT-018）：「这个房间真的在播」的实测观察。
 *
 * 连接回执、识别到房间、初始 connecting 都不算；只有采集服务对同一个订阅实例
 * 报告该目标为 live 的那次状态观察才作数。换房、重连或重开采集都会换 providerId，
 * 旧证据因此自然失效。
 */
export interface SubscriptionEvidence {
  /** 订阅实例 id：换房、重连、重启都会换 */
  providerId: string;
  roomId: string;
  /** 采集服务最近一次报告该目标为 live */
  live: boolean;
  /** 订阅使用的传输还活着 */
  connected: boolean;
  /** 最近一次同代状态观察 */
  observedAt: number;
  /** 观察代数：换房或重连后递增 */
  generation: number;
}

export interface SubscriptionEvidenceSource {
  readonly roomId: string;
  evidence(): SubscriptionEvidence | null;
}

const evidenceSources = new Set<SubscriptionEvidenceSource>();

/** 注册一个订阅证据来源；返回注销函数。 */
export function registerSubscriptionEvidenceSource(source: SubscriptionEvidenceSource): () => void {
  evidenceSources.add(source);
  return () => { evidenceSources.delete(source); };
}

/** 某个房间当前的订阅证据；没有来源时为 null（不是"未就绪"的证据本身）。 */
export function currentSubscriptionEvidence(roomId: string): SubscriptionEvidence | null {
  let latest: SubscriptionEvidence | null = null;
  let matches = 0;
  for (const source of evidenceSources) {
    if (source.roomId !== roomId) continue;
    matches++;
    if (matches > 1) return null;
    const evidence = source.evidence();
    if (!evidence) continue;
    if (!latest || evidence.observedAt >= latest.observedAt) latest = evidence;
  }
  return latest;
}
