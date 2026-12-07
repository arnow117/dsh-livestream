/**
 * 主人控制台：连直播间、开播下播、OBS 地址、换模板和角色、舞台预览、看弹幕、跟她说话、模拟观众。
 *
 * 开播 = 开一个「大肥鱼直播」会话 + 身体开播（/onair，带上这个会话）。之后往会话里推事情的是身体（宿主端），
 * 这一页关掉也不影响直播。
 */

import React, { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import QRCode from 'qrcode';
import type { TtsSettings } from '../shared/ttsSettings';
import type { QueryResult, QuerySettings } from '../shared/readOnlyQuery';
import type { RoomControlSnapshot } from '../shared/roomControl';
import type { SessionContextStateView } from '../shared/sessionContext';
import { parseDouyinRoomId } from '../shared/liveTarget';
import { usesNewConsole } from '../body/voices';
import { SessionContextSettingsPanel } from './SessionContextSettingsPanel';
import { WorkbenchPanel } from './WorkbenchPanel';
import { RehearsalPanel } from './RehearsalPanel';
import { PersonalVoicePanel } from './PersonalVoicePanel';
import { CurrentProduct, OperationsConsole, PrivateRegistration } from './OperationsConsole';
import { StageDesignPanel, STAGE_DESIGN_CSS } from './StageDesignPanel';
import { LocalStagePanel } from './LocalStagePanel';
import { StageWindowEntry, useLocalStageController } from './LocalStageWindow';
import type { StageDesignView } from '../shared/stageDesign';
import type { WorkbenchView } from '../shared/workbench';
import { PublicChatSettingsPanel, type PublicChatView } from '../publicChat/PublicChatSettingsPanel';
import type { PublicChatSettings } from '../publicChat/settings';
import { shareGameSummary } from './ownerGameShare';

// ── DSH 服务 ──────────────────────────────────────────

export interface ConsoleServices {
  workspaces: { list: { getSnapshot(): { items: readonly { workspaceId: string }[] } } };
  uiWorkspace: { openSession(sessionId: string): void };
  sessions: {
    using<T>(target: string, options: { source: string }, operation: (reference: { ready: Promise<{ session: any }> }) => T | Promise<T>): Promise<T>;
  };
  layout: { selectPanel(panelId: string | null): void };
}

export interface Credentials {
  describe(refs: string[]): Promise<{ ok: boolean; value?: Record<string, { configured?: boolean } | undefined> }>;
  set(ref: string, value: string): Promise<unknown>;
}

let services: ConsoleServices | null = null;
let credentials: Credentials | null = null;
const serviceListeners = new Set<() => void>();
let serviceVersion = 0;

export function bindConsole(next: ConsoleServices): void {
  services = next;
  serviceVersion += 1;
  for (const l of serviceListeners) l();
}

export function bindCredentials(next: Credentials | null): void {
  credentials = next;
  serviceVersion += 1;
  for (const l of serviceListeners) l();
}

function useCredentials(): Credentials | null {
  useSyncExternalStore((l) => { serviceListeners.add(l); return () => serviceListeners.delete(l); }, () => serviceVersion);
  return credentials;
}

function useServices(): ConsoleServices | null {
  useSyncExternalStore((l) => { serviceListeners.add(l); return () => serviceListeners.delete(l); }, () => serviceVersion);
  return services;
}

// ── 宿主接口 ──────────────────────────────────────────

const SECRET_REFS = { cookie: 'BILIBILI_COOKIE', tts: 'DOUBAO_TTS_API_KEY', appId: 'DOUBAO_TTS_APP_ID', accessKey: 'DOUBAO_TTS_ACCESS_KEY', glm: 'GLM_CODING_PLAN_API_KEY' } as const;
const COLLECTOR_TEXT: Record<RoomControlSnapshot['collector'], string> = {
  unknown: '状态未确认',
  missing: '未接入',
  connecting: '连接中',
  live: '采集中',
  closed: '已结束',
  error: '出错',
  stopped: '已停止',
};

interface PackEntry { id: string; name: string; builtin: boolean }
interface SpokenLine { text: string; mood: string; at: number }
interface ShowStatus {
  live: { state: string; room?: { title?: string; anchorName?: string; realRoomId?: number }; loggedIn: boolean; stats: { online?: number; live?: boolean }; perMinute: Record<string, number>; lastError?: string };
  onAir: boolean;
  /** 本场是本机彩排；真实来源须另行显式接入。 */
  rehearsal?: boolean;
  rehearsalSource?: { platform: 'bilibili' | 'douyin'; roomId: string | number } | null;
  brain: 'off' | 'listening' | 'thinking' | 'speaking' | 'away';
  brainSession: string | null;
  shareGeneration: string | null;
  heat: string;
  audience: boolean;
  pending: Record<string, number>;
  lines: SpokenLine[];
  stageWatchers: number;
  outputCapabilities?: { capableSpeakers: number; legacySpeakers: number; capablePreviews: number; legacyPreviews: number };
  query?: QueryResult | { kind: QueryResult['kind']; status: 'searching'; queryId: string } | null;
  turnFailure?: { kind: 'missing_credential' | 'model_error' | 'store_unavailable' } | null;
  roomId: number | null;
}
interface BroadcastStatus {
  phase: 'idle' | 'preparing' | 'face' | 'streaming' | 'stopping' | 'error';
  step: string;
  roomId: number | null;
  sessionId?: string | null;
  faceQr: string | null;
  error: string | null;
  health: { active: boolean; timecode: string; skipped: number; total: number; renderSkipped: number; outputSkipped: number; kbps: number } | null;
  startedAt: number | null;
  ownedActivity?: boolean;
}
export interface HostState {
  ok: boolean;
  show: ShowStatus;
  broadcast: BroadcastStatus;
  queryCredential?: 'configured' | 'unconfigured' | 'error';
  queryService?: 'unverified' | 'available' | 'incompatible';
  runtime?: { localRehearsal: boolean; ttsBackend: 'macos' | 'yovoice' | 'doubao' };
  douyinBridgeUrl?: string;
  roomControl: RoomControlSnapshot;
  settings: { livePlatform: 'bilibili' | 'douyin'; douyinRoomId: string; roomId: number | null; character: string; template: string; voice: string; tts: TtsSettings; readOnlyQueries: QuerySettings; rehearsalVideoEnabled: boolean; exampleSourceEnabled: boolean; exampleToolEnabled: boolean; stagePort: number; idleAfterSec: number; gameChatGapSec?: number; distillModel: string; ownRooms: number[]; broadcast: boolean; areaId: number | null; liveTitle: string; pushProtocol: 'srt' | 'rtmp'; streamKbps: number; asrPython: string; asrModel: string; boardText: string; noticeText?: string; pace?: { welcomeSec?: number | 'off'; thanksSec?: number; followSec?: number; chatPicks?: number }; blocked?: BlockedViewer[] };
  /** FEAT-006：会话上下文视图（saved/health/active），内部 bindings 不回显 */
  sessionContext?: SessionContextStateView;
  workbench?: WorkbenchView;
  publicChatSettings?: PublicChatSettings;
  stageUrl: string;
  characters: PackEntry[];
  templates: PackEntry[];
  asr: { available: boolean };
  defaultBoard: string;
  douyinDefaultBoard?: string;
  /** REQ-023：舞台设计只读视图（已保存快照 + 当前外观默认文案） */
  stageDesign?: StageDesignView;
}

async function api<T = HostState>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`/api/dsh-livestream/${path}`, body === undefined
    ? { cache: 'no-store' }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data as T;
}

const readPublicChat = async () => (await api<{ publicChat: PublicChatView }>('public-chat')).publicChat;
const publicChatAction = async (input: Record<string, unknown>) =>
  api<{ ok?: boolean; reason?: string; result?: { status: string; reason?: string } }>('public-chat', input);
const publicChatTarget = (state: HostState) => state.settings.livePlatform === 'douyin'
  ? `douyin:${state.settings.douyinRoomId}` : `bilibili:${state.settings.roomId ?? ''}`;

// ── 事件流 ────────────────────────────────────────────

interface FeedRow { key: string; kind: string; uid: string; name: string; text: string; yuan?: number; origin?: 'simulated' | 'example'; at: number }

interface Live {
  status: ShowStatus | null;
  broadcast: BroadcastStatus | null;
  feed: FeedRow[];
  focus: Set<string>;
  brainDetail: string;
}

let live: Live = { status: null, broadcast: null, feed: [], focus: new Set(), brainDetail: '' };
const liveListeners = new Set<() => void>();
let source: EventSource | null = null;
let feedSeq = 0;

function setLive(change: (l: Live) => Live): void {
  live = change(live);
  for (const l of liveListeners) l();
}

function connectFeed(): void {
  if (source) return;
  source = new EventSource('/api/dsh-livestream/events');
  source.addEventListener('status', (m) => setLive((l) => ({ ...l, status: JSON.parse((m as MessageEvent).data) as ShowStatus })));
  source.addEventListener('broadcast', (m) => setLive((l) => ({ ...l, broadcast: JSON.parse((m as MessageEvent).data) as BroadcastStatus })));
  source.onmessage = (m) => {
    const e = JSON.parse(m.data);
    if (e.type === 'live') {
      const ev = e.event;
      if (e.isUpdate && ev.kind !== 'gift') return;
      const text = ev.kind === 'chat' || ev.kind === 'superchat' ? ev.text
        : ev.kind === 'gift' ? `送出 ${ev.gift} ×${ev.count}${ev.valueKnown === false ? '（金额未知）' : ''}`
          : ev.kind === 'membership' ? `开通了${ev.level}`
            : ev.kind === 'enter' ? '进入直播间' : '关注了直播间';
      setLive((l) => {
        const key = JSON.stringify([ev.origin ?? 'platform', ev.platform ?? '', ev.id]);
        const existing = l.feed.findIndex((r) => r.key === key);
        const row: FeedRow = { key, kind: ev.kind, uid: ev.user.id, name: ev.user.name, text, yuan: ev.yuan, origin: ev.origin, at: Date.now() };
        const feed = existing >= 0 ? l.feed.map((r, i) => (i === existing ? row : r)) : [...l.feed, row].slice(-200);
        return { ...l, feed };
      });
    } else if (e.type === 'say') {
      setLive((l) => ({ ...l, feed: [...l.feed, { key: `say-${++feedSeq}`, kind: 'her', uid: '', name: '她', text: e.text, at: Date.now() }].slice(-200) }));
    } else if (e.type === 'reload' && e.scope === 'target') {
      setLive((l) => ({ ...l, feed: [], focus: new Set() }));
    } else if (e.type === 'focus') {
      setLive((l) => ({ ...l, focus: new Set(e.userIds) }));
    } else if (e.type === 'brain') {
      setLive((l) => ({ ...l, brainDetail: e.detail ?? '' }));
    }
  };
}

function useLive(): Live {
  useEffect(connectFeed, []);
  return useSyncExternalStore((l) => { liveListeners.add(l); return () => liveListeners.delete(l); }, () => live);
}

// ── 开播：会话 ────────────────────────────────────────

/**
 * FEAT-006（正式评审 R2）：损坏的保存记录（invalid）不同于真正无配置的 legacy。
 * 开始动作共用这一守卫：invalid 状态返回拒绝理由（调用方在任何 native/preset/broadcast/onair
 * 副作用之前抛出）；saved/legacy 返回 null。导出供真实组件动作与单元双层验证。
 */
export function sessionContextStartBlockReason(state: { sessionContext?: { invalid?: string } | null } | null): string | null {
  const invalid = state?.sessionContext?.invalid;
  if (!invalid) return null;
  return `会话设置已损坏，无法开始直播（${invalid}）；请修正或关闭会话设置后再开始`;
}

/** 宿主按当前设置与门店绑定决定如何创建原生主播会话。 */
async function createBrainSession(svc: ConsoleServices, intent: 'platform' | 'rehearsal', operationId?: string, replaceSessionId?: string): Promise<string> {
  const workspace = svc.workspaces.list.getSnapshot().items[0];
  const result = await api<{ sessionId: string }>('sessions', { ...(workspace ? { workspaceId: workspace.workspaceId } : {}), ...(operationId ? { operationId } : {}), ...(replaceSessionId ? { replaceSessionId } : {}), intent });
  const d = new Date();
  const title = `直播 · ${d.getMonth() + 1}月${d.getDate()}日 ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  await svc.sessions.using(result.sessionId, { source: 'controllerOperation' }, async (reference) => {
    const { session } = await reference.ready;
    await session.rename?.(title)?.catch?.(() => {});
  });
  return result.sessionId;
}

async function cancel(svc: ConsoleServices, sessionId: string): Promise<void> {
  await svc.sessions.using(sessionId, { source: 'controllerOperation' }, async (reference) => {
    const { session } = await reference.ready;
    await session.cancel();
  });
}

// ── 小组件 ────────────────────────────────────────────

function Dot({ tone }: { tone: 'ok' | 'warn' | 'bad' | 'idle' }) {
  return <i className={`dl-dot dl-${tone}`} />;
}

const BRAIN_TEXT = { off: '没在播', listening: '在听弹幕', thinking: '正在想', speaking: '在说话', away: '暂时走开了' } as const;
const CONN_TEXT: Record<string, string> = { idle: '没连接', connecting: '连接中', connected: '已连上', reconnecting: '重连中', error: '连接出错' };

function useBusy(): [boolean, string, (run: () => Promise<unknown>) => void] {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    fn().catch((e) => setError((e as Error).message)).finally(() => setBusy(false));
  };
  return [busy, error, run];
}

/** 两个密钥配好没有（开播前准备清单和设置里都用）；保存后 bump 一下大家重新问 */
let secretVersion = 0;
const secretListeners = new Set<() => void>();
function bumpSecrets(): void {
  secretVersion += 1;
  for (const l of secretListeners) l();
}

function useSecrets(includeBili: boolean): Record<string, boolean | null> {
  const creds = useCredentials();
  const version = useSyncExternalStore((l) => { secretListeners.add(l); return () => secretListeners.delete(l); }, () => secretVersion);
  const [state, setState] = useState<Record<string, boolean | null>>({ cookie: null, tts: null });
  useEffect(() => {
    if (!creds) return;
    const refs = includeBili ? Object.values(SECRET_REFS) : [SECRET_REFS.tts, SECRET_REFS.appId, SECRET_REFS.accessKey, SECRET_REFS.glm];
    void creds.describe(refs).then((r) => setState({ cookie: !!r.value?.[SECRET_REFS.cookie]?.configured, tts: !!r.value?.[SECRET_REFS.tts]?.configured, appId: !!r.value?.[SECRET_REFS.appId]?.configured, accessKey: !!r.value?.[SECRET_REFS.accessKey]?.configured, glm: !!r.value?.[SECRET_REFS.glm]?.configured })).catch(() => {});
  }, [creds, version, includeBili]);
  return state;
}

function SecretField({ label, ref_, hint, configured }: { label: string; ref_: string; hint: string; configured: boolean | null }) {
  const [value, setValue] = useState('');
  const inputId = useId();
  const [busy, error, run] = useBusy();
  const creds = useCredentials();
  if (!creds) return <div className="dl-field"><label>{label}</label><p className="dl-hint">这个 DSH 没有凭据服务：用环境变量 {ref_} 提供。</p></div>;
  return (
    <div className="dl-field">
      <label htmlFor={inputId}>{label} {configured === null ? null : configured ? <span aria-hidden="true" className="dl-tag dl-ok-tag">已配置</span> : <span aria-hidden="true" className="dl-tag">未配置</span>}</label>
      <div className="dl-row">
        <input id={inputId} type="password" value={value} placeholder={configured ? '已保存（重新填写会覆盖）' : hint} onChange={(e) => setValue(e.target.value)} />
        <button disabled={busy || !value.trim()} onClick={() => run(async () => {
          await creds.set(ref_, value.trim());
          setValue('');
          bumpSecrets();
        })}>保存</button>
      </div>
      {error && <p className="dl-error">{error}</p>}
    </div>
  );
}

const QUERY_STATUS: Record<string, string> = {
  searching: '正在查询', evidence: '已取得资料', limited: '资料不足', needs_clarification: '需要澄清',
  empty: '没有结果', unavailable: '查询不可用', busy: '查询繁忙', timeout: '查询超时',
  failed: '查询失败', unsupported_response: '服务返回不兼容', cancelled: '查询已取消',
};

function displayQueryTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return '时间未知';
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return date.toISOString().slice(0, 10) === value ? value : '时间未知';
  }
  return date.toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai' });
}

function QueryEvidence({ query }: { query: ShowStatus['query'] }) {
  if (!query) return <p className="dl-hint">尚无查询结果</p>;
  return (
    <div className="dl-query-result" aria-live="polite">
      <p className="dl-query-status">{query.kind === 'weather' ? '天气' : '公开资料'}：{QUERY_STATUS[query.status] ?? query.status}</p>
      {'limitation' in query && query.limitation && <p>{query.limitation}</p>}
      {query.kind === 'weather' && 'evidenceText' in query && query.evidenceText && <p>{query.evidenceText}</p>}
      {'sources' in query && query.sources.length > 0 && <ul className="dl-query-sources">
        {query.sources.map((source) => <li key={source.url}>
          <a href={source.url} target="_blank" rel="noopener noreferrer">{source.title || source.name}</a>
          <span>检索：{displayQueryTime(source.retrievedAt)}；{source.providerTime.kind === 'unknown' ? '来源未提供更新时间' : source.providerTime.kind === 'observed' ? `观测：${displayQueryTime(source.providerTime.value)}` : `预报适用时间：${displayQueryTime(source.providerTime.value)}`}</span>
        </li>)}
      </ul>}
    </div>
  );
}

export function TtsSettingsPanel({ initial, onSaved, onSavingChange, secrets }: { initial: TtsSettings; onSaved: (state: HostState) => void; onSavingChange?: (saving: boolean) => void; secrets: Record<string, boolean | null> }) {
  const [draft, setDraft] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [text, setText] = useState('你好，欢迎来到我的直播间。');
  const knownVoices = ['', 'zh_female_mengyatou_uranus_bigtts', 'zh_female_zhixingnv_uranus_bigtts'];
  const [customVoice, setCustomVoice] = useState(!knownVoices.includes(initial.doubaoVoice));
  const [status, setStatus] = useState('');
  const [saving, setSaving] = useState(false);
  const [audioUrl, setAudioUrl] = useState('');
  const controller = useRef<AbortController | null>(null);
  const saveController = useRef<AbortController | null>(null);
  const currentUrl = useRef('');
  const sequence = useRef(0);
  const audio = useRef<HTMLAudioElement>(null);

  const clearPreview = () => {
    sequence.current += 1;
    controller.current?.abort();
    controller.current = null;
    audio.current?.pause();
    if (currentUrl.current) URL.revokeObjectURL(currentUrl.current);
    currentUrl.current = '';
    setAudioUrl('');
  };
  useEffect(() => () => {
    sequence.current += 1;
    controller.current?.abort();
    saveController.current?.abort();
    onSavingChange?.(false);
    audio.current?.pause();
    if (currentUrl.current) URL.revokeObjectURL(currentUrl.current);
  }, []);

  const change = (patch: Partial<TtsSettings>) => {
    clearPreview();
    setStatus('');
    setDraft((old) => ({ ...old, ...patch }));
  };
  const preview = async () => {
    clearPreview();
    const id = sequence.current;
    const request = new AbortController();
    controller.current = request;
    setStatus('正在生成试听');
    try {
      const response = await fetch('/api/dsh-livestream/tts/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, tts: draft }),
        signal: request.signal,
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || '试听失败');
      }
      const blob = await response.blob();
      if (sequence.current !== id || request.signal.aborted) return;
      currentUrl.current = URL.createObjectURL(blob);
      setAudioUrl(currentUrl.current);
      setStatus('试听已准备好');
    } catch (error) {
      if (sequence.current !== id) return;
      setStatus(request.signal.aborted ? '试听已取消' : (error as Error).message);
    } finally {
      if (sequence.current === id) controller.current = null;
    }
  };
  const save = async () => {
    if (saveController.current) return;
    clearPreview();
    const request = new AbortController();
    saveController.current = request;
    setSaving(true);
    onSavingChange?.(true);
    setStatus('正在保存声音');
    try {
      const result = await api('settings', { tts: draft }, request.signal);
      if (request.signal.aborted) return;
      setDraft(result.settings.tts);
      setSaved(result.settings.tts);
      onSaved(result);
      setStatus('声音设置已保存，后续语音会使用新设置');
    } catch (error) {
      if (!request.signal.aborted) setStatus((error as Error).message);
    } finally {
      if (!request.signal.aborted) {
        saveController.current = null;
        setSaving(false);
        onSavingChange?.(false);
      }
    }
  };
  const dirty = draft.backend !== saved.backend
    || draft.yovoiceModel !== saved.yovoiceModel
    || draft.yovoiceVoice !== saved.yovoiceVoice
    || draft.macosVoice !== saved.macosVoice
    || draft.doubaoVoice !== saved.doubaoVoice
    || draft.doubaoRate !== saved.doubaoRate;
  const newConsole = !draft.doubaoVoice || usesNewConsole(draft.doubaoVoice);
  return (
    <section className="dl-voice">
      <h3>声音</h3>
      <fieldset className="dl-voice-fields" disabled={saving}>
        <div className="dl-field">
          <label>语音后端
            <select value={draft.backend} onChange={(e) => change({ backend: e.target.value as TtsSettings['backend'] })}>
              <option value="yovoice">yovoice 本地</option>
              <option value="macos">Mac 本地语音</option>
              <option value="doubao">豆包云语音</option>
            </select>
          </label>
          {draft.backend === 'yovoice' && <>
            <label>模型<select value={draft.yovoiceModel} onChange={(e) => change({ yovoiceModel: e.target.value as TtsSettings['yovoiceModel'] })}>
              {!['voxcpm2-q8', 'voxcpm2-bf16'].includes(draft.yovoiceModel) && <option value={draft.yovoiceModel}>不支持的模型，请重新选择</option>}
              <option value="voxcpm2-q8">VoxCPM2 q8</option>
              <option value="voxcpm2-bf16">VoxCPM2 BF16（需事先安装）</option>
            </select></label>
            <label>音色描述<textarea value={draft.yovoiceVoice} maxLength={1000} rows={3} onChange={(e) => change({ yovoiceVoice: e.target.value })} /></label>
          </>}
          {draft.backend === 'macos' && <label>Mac 音色名<input value={draft.macosVoice} onChange={(e) => change({ macosVoice: e.target.value })} /></label>}
          {draft.backend === 'doubao' && <>
            <label>豆包音色<select value={customVoice ? 'custom' : draft.doubaoVoice} onChange={(e) => { setCustomVoice(e.target.value === 'custom'); change({ doubaoVoice: e.target.value === 'custom' ? '' : e.target.value }); }}>
              <option value="">跟随角色默认</option>
              <option value="zh_female_mengyatou_uranus_bigtts">萌丫头 2.0</option>
              <option value="zh_female_zhixingnv_uranus_bigtts">知性女 2.0</option>
              <option value="custom">自定义 ID</option>
            </select></label>
            <label>豆包音色 ID<input value={draft.doubaoVoice} onChange={(e) => { setCustomVoice(!knownVoices.includes(e.target.value)); change({ doubaoVoice: e.target.value }); }} placeholder="留空跟随角色" /></label>
            <label>语速<input type="number" min={-50} max={100} value={draft.doubaoRate} onChange={(e) => change({ doubaoRate: Number(e.target.value) })} /></label>
          </>}
          <label>试听文字<textarea value={text} maxLength={400} rows={2} onChange={(e) => { clearPreview(); setStatus(''); setText(e.target.value); }} /></label>
          <div className="dl-row">
            <button type="button" disabled={!text.trim()} onClick={() => void preview()}>试听</button>
            <button type="button" onClick={() => { clearPreview(); setStatus('试听已取消'); }}>取消试听</button>
            <button type="button" onClick={() => void save()}>保存声音</button>
          </div>
          <p className="dl-hint" aria-live="polite">声音设置：{dirty ? '未保存' : '已生效'}</p>
          {!text.trim() && <p className="dl-hint">请填写试听文字。</p>}
          {status && <p role="status">{status}</p>}
          {audioUrl && <audio ref={audio} controls src={audioUrl} onPlay={() => setStatus('正在播放试听')} onPause={() => setStatus('试听已准备好')} onEnded={() => setStatus('试听已准备好')} />}
        </div>
        {draft.backend === 'doubao' && <>
          {(newConsole || !draft.doubaoVoice) && <SecretField label="豆包语音 API Key" ref_={SECRET_REFS.tts} configured={secrets.tts} hint="新版控制台 API Key" />}
          {(!newConsole || !draft.doubaoVoice) && <>
            <SecretField label="豆包 APP ID" ref_={SECRET_REFS.appId} configured={secrets.appId} hint="旧版控制台 APP ID" />
            <SecretField label="豆包 Access Key" ref_={SECRET_REFS.accessKey} configured={secrets.accessKey} hint="旧版控制台 Access Key" />
          </>}
        </>}
      </fieldset>
    </section>
  );
}

/** 舞台服务器上的文件（角色插画、模板预览图）：控制台用 OBS 地址里的 token 去取 */
function stageFile(stageUrl: string | undefined, kind: 'characters' | 'templates', id: string, file: string): string {
  if (!stageUrl) return '';
  const url = new URL(stageUrl);
  return `${url.origin}/${kind}/${id}/${encodeURIComponent(file)}?token=${url.searchParams.get('token') ?? ''}`;
}

function Img({ src, className, fallback = null }: { src: string; className: string; fallback?: React.ReactNode }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [src]);
  if (!src || broken) return <>{fallback}</>;
  return <img className={className} src={src} alt="" onError={() => setBroken(true)} />;
}

// ── 控制台 ────────────────────────────────────────────

export function Console() {
  const svc = useServices();
  const { status, feed, focus, brainDetail, broadcast: liveBc } = useLive();
  const [host, setHost] = useState<HostState | null>(null);
  const latestHost = useRef<HostState | null>(null);
  latestHost.current = host;
  const [busy, error, run] = useBusy();
  const [room, setRoom] = useState('');
  const [platformDraft, setPlatformDraft] = useState<'bilibili' | 'douyin'>('bilibili');
  const [sourceDrafts, setSourceDrafts] = useState({ douyin: '', bilibili: '' });
  const [roomControl, setRoomControl] = useState<RoomControlSnapshot | null>(null);
  const [connectPending, setConnectPending] = useState(false);
  const [roomError, setRoomError] = useState('');
  const [confirmStop, setConfirmStop] = useState(false);
  const roomActionSequence = useRef(0);
  const roomPollInFlight = useRef(false);
  const pendingBiliConnect = useRef<{ id: string; revision: string } | null>(null);
  const draftInitialized = useRef(false);
  const [copied, setCopied] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [settingsGroup, setSettingsGroup] = useState<'voice' | 'tools' | 'platform' | 'context'>('voice');
  const [page, setPage] = useState<'live' | 'operations'>('live');
  const [operationsTab, setOperationsTab] = useState<'script' | 'voice'>('script');
  const [workbenchBusy, setWorkbenchBusy] = useState(false);
  const [rehearsalOpen, setRehearsalOpen] = useState(false);
  const [voiceSaving, setVoiceSaving] = useState(false);
  const [voiceReady, setVoiceReady] = useState(false);
  const [voiceError, setVoiceError] = useState('');
  const [voiceReload, setVoiceReload] = useState(0);
  const [dock, setDock] = useState<'owner' | 'sim'>('owner');
  const previewRef = useRef<HTMLDivElement>(null);
  // 预览旁唯一可控舞台入口的共享控制器：打开句柄与每秒状态轮询只此一份，
  // 预览旁入口和「本机音视频」设备卡共用（REQ-023 / FEAT-020-T002 入口整合）
  const localStage = useLocalStageController();
  const secrets = useSecrets(host?.settings.livePlatform === 'bilibili');

  const refresh = () => api('state').then((s) => {
    setHost(s);
    if (!draftInitialized.current) {
      draftInitialized.current = true;
      setPlatformDraft(s.settings.livePlatform);
      setRoom(s.settings.livePlatform === 'douyin' ? s.settings.douyinRoomId : s.settings.roomId ? String(s.settings.roomId) : '');
      setSourceDrafts({ douyin: s.settings.douyinRoomId, bilibili: s.settings.roomId ? String(s.settings.roomId) : '' });
    }
  });
  useEffect(() => { void refresh().catch(() => {}); }, []);
  useEffect(() => { setConfirmStop(false); }, [host?.roomControl?.controlRevision]);
  useEffect(() => {
    const expected = host?.roomControl;
    if (!expected) return;
    let active = true;
    let sequence = 0;
    const query = async () => {
      const requested = latestHost.current?.roomControl;
      if (!active || !requested || roomPollInFlight.current) return;
      roomPollInFlight.current = true;
      const current = ++sequence;
      try {
        const result = await api<{ roomControl: RoomControlSnapshot }>('room-control');
        const snapshot = result.roomControl;
        const stillCurrent = () => {
          const latest = latestHost.current?.roomControl;
          return active && current === sequence && latest?.controlRevision === requested.controlRevision
            && latest.target.platform === requested.target.platform && latest.target.roomId === requested.target.roomId;
        };
        if (!stillCurrent()) return;
        if (snapshot.target.platform !== requested.target.platform || snapshot.target.roomId !== requested.target.roomId) {
          const fresh = await api('state');
          if (stillCurrent() && fresh.roomControl.controlRevision === snapshot.controlRevision) {
            setRoomControl(snapshot);
            setHost(fresh);
          }
        } else {
          setRoomControl(snapshot);
          setHost((previous) => previous && previous.roomControl.controlRevision === requested.controlRevision
            ? { ...previous, roomControl: snapshot } : previous);
        }
      } catch {
        if (active && current === sequence) setRoomControl(null);
      } finally {
        roomPollInFlight.current = false;
      }
    };
    void query();
    const timer = setInterval(() => void query(), 1_000);
    return () => { active = false; clearInterval(timer); };
  }, [host?.roomControl?.controlRevision, host?.roomControl?.target.platform, host?.roomControl?.target.roomId]);
  useEffect(() => {
    if (!drawer) {
      setVoiceReady(false);
      return;
    }
    let active = true;
    setVoiceReady(false);
    setVoiceError('');
    void api('state').then((state) => {
      if (!active) return;
      setHost(state);
      setVoiceReady(true);
    }).catch(() => {
      if (active) setVoiceError('读取声音设置失败，请重试');
    });
    return () => { active = false; };
  }, [drawer, voiceReload]);

  const show = status ?? host?.show ?? null;
  const settings = host?.settings;
  const douyin = settings?.livePlatform === 'douyin';
  const unknownOperation = roomControl?.operation.state === 'unknown' ? roomControl.operation : null;
  const protectedRoom = unknownOperation?.target ?? settings?.douyinRoomId;
  const unknownDetail = unknownOperation?.error ?? roomError;
  let roomIsSaved = false;
  try {
    roomIsSaved = platformDraft === settings?.livePlatform && (platformDraft === 'douyin'
      ? parseDouyinRoomId(room) === settings?.douyinRoomId
      : Number(room) === settings?.roomId && !!settings?.roomId);
  } catch {
    roomIsSaved = false;
  }
  const localRehearsal = host?.runtime?.localRehearsal === true;
  const bc = liveBc ?? host?.broadcast ?? null;
  const canControlBroadcast = !!host && !douyin && !localRehearsal;
  const broadcastWithoutStage = canControlBroadcast && !show?.onAir && !!bc
    && (bc.ownedActivity || (bc.phase !== 'idle' && bc.phase !== 'error'));
  const localVoice = host?.runtime?.ttsBackend === 'macos' || host?.runtime?.ttsBackend === 'yovoice';
  const localVoiceLabel = host?.runtime?.ttsBackend === 'yovoice' ? 'yovoice / VoxCPM2' : 'Mac 本地语音';

  /**
   * FEAT-023：开始动作分两类。
   * - platform：原来的平台主持（B 站开播、抖音本地舞台）。
   * - rehearsal：本机彩排。不选平台、不存房间、不连采集器，只接本机模拟观众。
   */
  const startShow = (intent: 'platform' | 'rehearsal', replaceSessionId?: string) => {
    setRehearsalOpen(false);
    return run(async () => {
    if (!svc) throw new Error('插件还没准备好，刷新一下页面再试。');
    // FEAT-006（正式评审 R2）：损坏的保存记录（invalid）不同于真正无配置的 legacy——
    // 开始动作在任何 native create / preset select / broadcast / onair 副作用之前拒绝；按钮禁用仅作补充
    const blocked = sessionContextStartBlockReason(host);
    if (blocked) throw new Error(blocked);
    const rehearsal = intent === 'rehearsal';
    // FEAT-018 T004：开始本地舞台前由宿主复核房间与语音；语音没准备或证据过期时
    // start-show 动作内按需准备并重新检查，不需要先单独「检查声音」。
    // FEAT-023：本机彩排不查房间——彩排与平台、房间无关。
    let operationId: string | undefined;
    if (replaceSessionId || ((douyin || rehearsal) && host?.workbench?.candidate)) {
      if (workbenchBusy) throw new Error('工作台操作正在进行，请稍候');
      if (!rehearsal && !replaceSessionId && host?.workbench?.voice.state === 'unknown') throw new Error(host.workbench.voice.reason ?? '语音状态未确认，请先核对原操作');
      const prepared = await api<{ ok: true; operationId: string }>('workbench', { action: 'start-show', intent, ...(replaceSessionId ? { replaceSessionId } : {}) });
      operationId = prepared.operationId;
    }
    const sessionId = await createBrainSession(svc, intent, operationId, replaceSessionId);
    // 推流到 B 站：先开播拿推流码、OBS 推上流（可能要扫码人脸认证），推上了她再开口
    if (!replaceSessionId && !douyin && !rehearsal && settings?.broadcast) {
      await api('broadcast/start', { sessionId });
      await waitBroadcast(sessionId);
    }
    await api('onair', { sessionId, intent, ...(replaceSessionId ? { replaceSessionId, operationId } : {}) });
    await refresh();
    });
  };

  const endLive = () => run(async () => { await api('offair', { intent: show?.rehearsal ? 'rehearsal' : 'platform' }); await refresh(); });
  const stopBroadcast = () => run(async () => {
    const next = await api('broadcast/stop', { sessionId: bc?.sessionId ?? null });
    setHost(next);
    setLive((current) => ({ ...current, broadcast: next.broadcast }));
  });

  const saveRoom = () => run(async () => {
    const target = platformDraft === 'douyin' ? { douyinRoomId: parseDouyinRoomId(room) } : { roomId: Number(room) };
    setHost(await api('settings', { livePlatform: platformDraft, ...target, controlRevision: host?.roomControl?.controlRevision }));
  });

  const roomAction = (path: 'connect' | 'disconnect' | 'collector/stop', extra: Record<string, unknown> = {}) => {
    const sequence = ++roomActionSequence.current;
    let revision = host?.roomControl?.controlRevision;
    const sourcePlatform = (extra.source as { platform?: string } | undefined)?.platform;
    if (path === 'connect' && (sourcePlatform ?? (douyin ? 'douyin' : 'bilibili')) === 'bilibili' && extra.action !== 'adopt' && revision) {
      const id = crypto.randomUUID();
      pendingBiliConnect.current = { id, revision };
      extra = { ...extra, connectId: id };
    } else if (path === 'disconnect' && pendingBiliConnect.current) {
      revision = pendingBiliConnect.current.revision;
      extra = { ...extra, cancelConnectId: pendingBiliConnect.current.id };
      pendingBiliConnect.current = null;
    }
    setRoomError('');
    if (path === 'connect') setConnectPending(true);
    else setConnectPending(false);
    void api(path, { controlRevision: revision, ...extra }).then((result) => {
      if (sequence === roomActionSequence.current) {
        setHost(result);
        setRoomControl(result.roomControl);
        setLive((current) => ({ ...current, status: result.show }));
      }
    }).catch(async (reason) => {
      if (sequence !== roomActionSequence.current) return;
      setRoomError((reason as Error).message);
      try {
        const fresh = await api('state');
        if (sequence === roomActionSequence.current) setHost(fresh);
      } catch { /* Preserve the actionable error. */ }
    }).finally(() => {
      if (sequence === roomActionSequence.current) {
        setConnectPending(false);
        pendingBiliConnect.current = null;
      }
    });
  };

  const choose = (patch: Record<string, unknown>) => run(async () => setHost(await api('settings', patch)));
  // 换了主题：预览重新打开、演示一遍开场动画和直播中的样子（直播中不演示，直接换）
  const [demo, setDemo] = useState(0);
  const chooseTheme = (id: string) => run(async () => {
    setHost(await api('settings', { template: id }));
    if (!(status ?? host?.show)?.onAir) setDemo((n) => n + 1);
  });

  const copyUrl = () => {
    if (!host) return;
    void navigator.clipboard.writeText(host.stageUrl).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); });
  };

  const conn = show?.live.state ?? 'idle';
  const sourceSettings = (prefix: string) => <div className="dl-field">
    <h3>来源房间</h3>
    <p className="dl-hint">保存房间、连接订阅和接入本场分别操作。连接不代表发送授权。</p>
    {(['douyin', 'bilibili'] as const).map((platform) => {
      const saved = platform === 'douyin' ? settings?.douyinRoomId || null : settings?.roomId ?? null;
      const active = !!saved && roomControl?.target.platform === platform && roomControl.target.roomId === saved && conn !== 'idle';
      const adopted = !!saved && show?.rehearsalSource?.platform === platform && show.rehearsalSource.roomId === saved;
      const label = platform === 'douyin' ? '抖音' : 'B 站';
      return <div className="dl-field" key={platform}>
        <label htmlFor={`${prefix}-${platform}-source`}>{label}房间</label>
        <div className="dl-row">
          <input id={`${prefix}-${platform}-source`} value={sourceDrafts[platform]} disabled={!host || busy} onChange={(event) => {
            const value = platform === 'bilibili' ? event.target.value.replace(/\D/g, '') : event.target.value;
            setSourceDrafts((current) => ({ ...current, [platform]: value }));
          }} />
          <button type="button" disabled={!host || busy || !!unknownOperation} onClick={() => run(async () => {
            const value = sourceDrafts[platform].trim();
            const field = platform === 'douyin' ? { douyinRoomId: value ? parseDouyinRoomId(value) : '' } : { roomId: value ? Number(value) : null };
            const previousRoom = platform === 'douyin' ? settings?.douyinRoomId ?? '' : settings?.roomId ? String(settings.roomId) : '';
            const updated = await api('settings', { sourceIntent: platform, ...field, controlRevision: host?.roomControl.controlRevision });
            setHost(updated);
            if (platformDraft === platform) {
              const savedRoom = platform === 'douyin' ? updated.settings.douyinRoomId : updated.settings.roomId ? String(updated.settings.roomId) : '';
              setRoom((draft) => draft === previousRoom ? savedRoom : draft);
            }
          })}>保存{label}</button>
          {show?.rehearsal && saved && !active && <button type="button" disabled={busy || connectPending || conn !== 'idle' || !!unknownOperation || (localRehearsal && platform === 'bilibili')} onClick={() => roomAction('connect', { action: 'connect', source: { platform, roomId: saved } })}>连接{label}</button>}
          {show?.rehearsal && active && conn === 'connected' && !adopted && <button type="button" disabled={busy || !!unknownOperation} onClick={() => roomAction('connect', { action: 'adopt', source: { platform, roomId: saved } })}>接入本场</button>}
          {show?.rehearsal && active && <button type="button" onClick={() => roomAction('disconnect')}>断开{label}订阅</button>}
        </div>
        <p className="dl-hint" aria-live="polite">{saved ? `已配置 ${saved}` : '未配置'} · {active ? CONN_TEXT[conn] ?? conn : '未连接'}{adopted ? ' · 已接入本场（只读）' : ' · 未接入本场'}</p>
      </div>;
    })}
    {roomError && <p role="alert" className="dl-error">{roomError}</p>}
  </div>;
  const canRehearse = douyin && !!host?.workbench?.candidate && !show?.onAir;
  const connTone = conn === 'connected' ? 'ok' : conn === 'error' ? 'bad' : conn === 'idle' ? 'idle' : 'warn';
  // FEAT-018 T004 / DEC-006：四段自检状态条的真实数据。
  // 开始动作在宿主核对已保存的房间，按需准备并重查语音。
  const workbenchStageBlock = !!douyin && !!host?.workbench?.candidate
    && (!settings?.douyinRoomId || host.workbench.voice.state === 'unknown');
  // FEAT-023：本机彩排的缺项：房间、采集与平台都不算缺，只看安装件、原操作与语音。
  const rehearsalBlockers = host?.workbench?.rehearsal?.blockers ?? [];
  const workbenchDanmaku = douyin && host?.workbench?.candidate ? (() => {
    if (unknownOperation) return { label: '待核对', detail: unknownOperation.error ?? '上一次采集操作结果未确认，请先核对原操作', connected: false, failed: false, connecting: false, connectDisabled: true };
    if (!roomIsSaved && conn === 'idle') return { label: '待保存房间', detail: '保存房间后可连接弹幕', connected: false, failed: false, connecting: false, connectDisabled: true };
    if (connectPending) return { label: '连接中', detail: '正在启动采集并订阅房间', connected: false, failed: false, connecting: true };
    if (conn === 'connected' && roomControl?.collector === 'live') return { label: '已连接', detail: null, connected: true, failed: false, connecting: false };
    if (conn === 'connected') return { label: '直播状态待确认', detail: '已订阅，等待该房间的在播状态', connected: true, failed: false, connecting: false };
    if (conn === 'error' || roomError || roomControl?.collector === 'error') return { label: '连接失败', detail: show?.live.lastError ?? roomError ?? '请核对抖音开播状态后重试', connected: false, failed: true, connecting: false, connectDisabled: !roomIsSaved };
    return { label: '待连接', detail: '在直播伴侣确认正在直播后，点击「连接弹幕」', connected: false, failed: false, connecting: false };
  })() : null;
  const workbenchVoiceLabel = (() => {
    const voice = host?.workbench;
    if (!voice) return null;
    if (voice.voice.state === 'ready') return '已就绪';
    if (voice.voice.state === 'unknown') return '待核对';
    if (voice.voice.reason?.includes('过期')) return '已过期';
    if (voice.voice.reason?.includes('失败')) return '失败';
    return '待准备';
  })();
  const previewUrl = host ? `${host.stageUrl}&preview=1${demo ? `&demo=${demo}` : ''}` : '';
  const brainTone = !show?.onAir ? 'idle' : show.brain === 'away' ? 'bad' : show.brain === 'speaking' ? 'warn' : 'ok';
  const brainText = show?.onAir ? (show.brain === 'thinking' && brainDetail ? brainDetail : BRAIN_TEXT[show.brain]) : '没在播';
  const pending = show ? (show.pending.chats ?? 0) + (show.pending.gifts ?? 0) + (show.pending.thanks ?? 0) + (show.pending.superchats ?? 0) : 0;
  const character = settings?.character ?? '';
  // 舞台显示名：主人的显示名优先，没有用角色包名（直播台标题和默认告示跟着走）
  const stageName = host?.stageDesign?.design.brand.displayName.trim()
    || host?.characters.find((c) => c.id === character)?.name || '她';
  // 默认告示的展示文本按当前显示名落名字（宿主发布时同样只替换默认告示；保存过的自定义告示按原文）
  const displayBoard = (text: string): string => {
    const pack = host?.stageDesign?.defaults.displayName;
    const effective = host?.stageDesign?.design.brand.displayName.trim() || pack;
    return pack && effective && effective !== pack ? text.split(pack).join(effective) : text;
  };
  const stageControls = <section className="dl-field">
    <h2>舞台与互动</h2>
      <h3>告示板</h3>
      <BoardField
        value={douyin && settings?.boardText === host?.defaultBoard ? displayBoard(host?.douyinDefaultBoard ?? '') : settings?.boardText ?? ''}
        fallback={displayBoard(douyin ? host?.douyinDefaultBoard ?? '' : host?.defaultBoard ?? '')}
        restoreValue={host?.defaultBoard}
        onSave={(boardText) => choose({ boardText: douyin && boardText === displayBoard(host?.douyinDefaultBoard ?? '') ? host!.defaultBoard : boardText })}
      />
      <h3>滚动通知</h3>
      <div className="dl-field">
        <div className="dl-row">
          <input key={settings?.noticeText ?? ''} defaultValue={settings?.noticeText ?? ''} placeholder="比如：游戏画面卡住了，主人在修，马上回来" onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} onBlur={(e) => { if (e.target.value.trim() !== (settings?.noticeText ?? '')) choose({ noticeText: e.target.value }); }} />
          <button type="button" onClick={() => choose({ noticeText: '' })}>收起</button>
        </div>
        <p className="dl-hint">写了就在画面最底下滚动，告诉观众现在出了什么状况；回车生效，「收起」就不显示了。</p>
      </div>
      <h3>节奏</h3>
      <div className="dl-field">
        <div className="dl-row">
          <input defaultValue={settings?.idleAfterSec ?? 45} inputMode="numeric" title="找话说（秒）" onBlur={(e) => choose({ idleAfterSec: Number(e.target.value.replace(/\D/g, '')) || 45 })} />
          <span className="dl-meta">秒：直播间没动静这么久，她自己找话说</span>
        </div>
        <div className="dl-pace">
          {PACE_FIELDS.map(([key, label]) => (
            <label key={key}>
              <span>{label}</span>
              <input key={String(settings?.pace?.[key] ?? '')} defaultValue={String(settings?.pace?.[key] ?? '')} placeholder="自动"
                onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
                onBlur={(e) => { const v = e.target.value.trim(); if (v !== String(settings?.pace?.[key] ?? '')) choose({ pace: { [key]: key === 'welcomeSec' && /^(off|关)$/i.test(v) ? 'off' : v } as never }); }} />
            </label>
          ))}
        </div>
        <p className="dl-hint">都是改了马上生效，不用重启。留空就按直播间热闹程度自动（人少时回得勤、人多时攒一攒）；现场不合适就直接填：间隔填秒数，「欢迎」填 off 就不欢迎新进来的观众。{douyin ? '礼物金额未知时仍按节奏安排感谢。' : '大礼物、醒目留言、上舰不受这些间隔限制。'}</p>
      </div>
  </section>;

  // 开播前准备：缺什么一眼看到，点一下打开设置
  const steps = localRehearsal || douyin ? [
    { key: 'localVoice', done: localVoice, text: localVoiceLabel, hint: localVoice ? '已选择；合成时检查语音服务' : '启动时选择本地语音后端' },
    { key: 'stage', done: !!show?.stageWatchers, text: '打开本地舞台', hint: '在浏览器打开下面的舞台地址' },
  ] : [
    { key: 'tts', done: secrets.tts === true, text: '豆包语音 Key', hint: '她要出声' },
    { key: 'obs', done: !!show?.stageWatchers, text: 'OBS 打开舞台', hint: '复制下面的舞台地址' },
    { key: 'room', done: conn === 'connected', text: '连上直播间', hint: '不连也能用模拟观众彩排' },
    { key: 'cookie', done: secrets.cookie === true, text: 'B 站 Cookie', hint: '看到观众的完整名字' },
  ];
  const doneCount = steps.filter((s) => s.done).length;

  return (
    <div className={`dl-room${show?.onAir ? ' dl-live' : ''}`}>
      <nav aria-label="直播导航" className="dl-navigation">
        <button aria-pressed={page === 'live' && !drawer} disabled={drawer && voiceSaving} onClick={() => { setDrawer(false); setPage('live'); }}>直播台</button>
        <button aria-pressed={page === 'operations' && !drawer} disabled={drawer && voiceSaving} onClick={() => { setDrawer(false); setOperationsTab('script'); setPage('operations'); }}>运营后台</button>
        <button aria-pressed={drawer} onClick={() => setDrawer(true)}>设置</button>
      </nav>
      {page === 'operations' && <OperationsConsole initialTab={operationsTab} hidden={drawer}
        voice={host?.workbench?.candidate ? <PersonalVoicePanel view={host.workbench} refresh={refresh} disabled={busy || drawer} workbenchBusy={workbenchBusy} /> : null}
        stageDesign={host?.stageDesign ? <StageDesignPanel view={host.stageDesign} stageUrl={host.stageUrl} onSaved={(updated) => setHost((previous) => previous ? { ...previous, stageDesign: updated } : previous)} /> : null}
        stage={stageControls}
      />}
      <div className="dl-page" style={{ display: page === 'live' && !drawer ? undefined : 'none' }}>
        <section className="dl-preparation-card">
        <header className="dl-top">
          <div className="dl-brand">
            <span className="dl-avatar">
              <Img className="dl-avatar-img" src={stageFile(host?.stageUrl, 'characters', character, 'art/portrait.webp')} fallback={<BroadcastGlyph />} />
            </span>
            <div className="dl-brand-text">
              <h1>{stageName}直播{show?.onAir ? <span className="dl-onair"><i />LIVE</span> : <span className="dl-offair">未开播</span>}</h1>
              <div className="dl-pills">
                <span className="dl-pill"><Dot tone={brainTone} />{brainText}</span>
                {douyin
                  ? <span className="dl-pill"><Dot tone={connTone} />抖音只读接入 · {CONN_TEXT[conn] ?? conn}</span>
                  : localRehearsal
                  ? <span className="dl-pill"><Dot tone="ok" />本地模拟互动</span>
                  : <span className="dl-pill"><Dot tone={connTone} />直播间{CONN_TEXT[conn] ?? conn}{show?.live.room?.title ? ` · ${show.live.room.title}` : ''}</span>}
                {/* FEAT-023：彩排中的这一场只接本机模拟观众 */}
                {show?.rehearsal && <span className="dl-pill dl-pill-rehearsal"><Dot tone="ok" />本机彩排 · 模拟观众</span>}
                {localRehearsal && (
                  <span className="dl-pill">
                    <Dot tone={localVoice ? 'ok' : 'warn'} />
                    {localVoice ? `已选择 ${localVoiceLabel}` : '未选择本地语音'}
                  </span>
                )}
                <span className="dl-pill"><Dot tone={show?.stageWatchers ? 'ok' : 'idle'} />{show?.stageWatchers ? `舞台已连接 ${show.stageWatchers} 个` : '舞台尚未打开'}</span>
                {bc && bc.phase !== 'idle' && <BroadcastPill bc={bc} />}
              </div>
            </div>
          </div>
          <div className="dl-top-actions">
            {!show?.onAir && !localRehearsal && !douyin && (
              <button className={`dl-switch${settings?.broadcast ? ' dl-on' : ''}`} disabled={busy || broadcastWithoutStage} title="关着：只在本地彩排（OBS 不推流）；开着：开播时真的推流到 B 站" onClick={() => choose({ broadcast: !settings?.broadcast })}>
                <i /><span>{settings?.broadcast ? '推流到 B 站' : '本地彩排'}</span>
              </button>
            )}
            {canRehearse && <button className="dl-btn" aria-expanded={rehearsalOpen} onClick={() => setRehearsalOpen((open) => !open)}>开播前彩排</button>}
            {show?.onAir
              ? <button className="dl-btn dl-danger" disabled={busy} onClick={endLive}>下播（先让她道别）</button>
              : broadcastWithoutStage
                ? <button className="dl-btn dl-danger" disabled={busy || bc?.phase === 'stopping'} onClick={stopBroadcast}>{bc?.phase === 'error' ? '重试停止推流' : '停止推流'}</button>
                : <button className="dl-btn dl-primary" disabled={!host || busy || workbenchBusy || !!host?.sessionContext?.invalid || workbenchStageBlock} title={host?.sessionContext?.invalid ? '会话设置已损坏：请修正或关闭会话设置后再开始' : workbenchStageBlock ? host?.workbench?.voice.reason ?? '语音状态未确认，请先核对原操作' : undefined} onClick={() => startShow('platform')}><i className="dl-go-dot" />{douyin ? '开始本地舞台' : settings?.broadcast ? '开播' : '开始彩排'}</button>}
            {/* FEAT-023：本机彩排是独立入口：不需要选平台、保存房间或连采集器。 */}
            {!show?.onAir && (
              <button className="dl-btn dl-rehearsal-start" disabled={!host || busy || workbenchBusy || !!host?.sessionContext?.invalid || broadcastWithoutStage} title="本机彩排：只接本机模拟观众，不需要选平台、保存房间或连采集器；不连平台、不发言、不推流" onClick={() => startShow('rehearsal')}>开始本机彩排</button>
            )}
          </div>
        </header>
        {canRehearse && page === 'live' && !drawer && rehearsalOpen && <RehearsalPanel />}
        {douyin && host?.workbench?.candidate && <WorkbenchPanel
          view={host.workbench}
          roomSavedId={settings?.douyinRoomId ?? ''}
          voiceLabel={workbenchVoiceLabel ?? '待准备'}
          danmaku={workbenchDanmaku ?? { label: '待抖音开播', detail: null, connected: false, failed: false, connecting: false }}
          stage={{
            onAir: !!show?.onAir,
            preparing: busy && !show?.onAir,
            startable: !!host.workbench.startable,
            stageUrl: host.stageUrl ?? '',
          }}
          locateRoom={() => {
            const input = document.getElementById('live-room');
            input?.scrollIntoView({ block: 'center', behavior: 'smooth' });
            (input as HTMLInputElement | null)?.focus({ preventScroll: true });
          }}
          onDanmakuAction={(kind) => {
            if (kind === 'connect') roomAction('connect', { action: conn === 'error' ? 'retry' : 'connect' });
            else roomAction('disconnect');
          }}
          onEndShow={endLive}
          refresh={refresh}
          disabled={busy}
          onBusyChange={setWorkbenchBusy}
        />}
        {/* FEAT-023：本机彩排的缺项直接写在这一步：房间与采集都不在彩排的前提里。 */}
        {!show?.onAir && !localRehearsal && rehearsalBlockers.length > 0 && (
          <p className="dl-hint dl-rehearsal-hint">本机彩排还差：{rehearsalBlockers.join('；')}</p>
        )}
        </section>
        {error && <p className="dl-error dl-banner">{error}</p>}
        {bc?.phase === 'error' && bc.error && error !== bc.error && <p className="dl-error dl-banner">{bc.error}</p>}
        {canControlBroadcast && show?.onAir && bc?.phase === 'error' && bc.ownedActivity && (
          <button className="dl-btn" disabled={busy} onClick={stopBroadcast}>重试停止推流</button>
        )}
        {bc?.phase === 'face' && bc.faceQr && <FaceModal qr={bc.faceQr} onCancel={stopBroadcast} />}

        <section className="dl-field dl-room-control" aria-labelledby="room-control-title">
          {sourceSettings('live')}
          <div className="dl-room-heading">
            <h2 id="room-control-title">直播间</h2>
          <p className="dl-hint">已保存：{settings?.livePlatform === 'douyin' ? '抖音' : 'B 站'} {settings?.livePlatform === 'douyin' ? settings.douyinRoomId || '未设置' : settings?.roomId ?? '未设置'}</p>
          </div>
          <div className="dl-room-fields">
          <div className="dl-room-field">
          <label htmlFor="live-platform">平台</label>
          <select id="live-platform" value={platformDraft} disabled={busy} onChange={(event) => {
            const platform = event.target.value as 'bilibili' | 'douyin';
            setPlatformDraft(platform);
            setRoom(platform === 'douyin' ? settings?.douyinRoomId ?? '' : settings?.roomId ? String(settings.roomId) : '');
          }}>
            <option value="bilibili">B 站</option>
            <option value="douyin">抖音只读接入 / 本地舞台</option>
          </select>
          </div>
          <div className="dl-room-field">
          <label htmlFor="live-room">{platformDraft === 'douyin' ? '抖音房间号或完整直播间地址' : 'B 站直播间房间号'}</label>
          <div className="dl-row">
            <input id="live-room" value={room} placeholder={platformDraft === 'douyin' ? '数字房间号或 https://live.douyin.com/数字' : '直播间网址最后那串数字'} onChange={(event) => setRoom(platformDraft === 'douyin' ? event.target.value : event.target.value.replace(/\D/g, ''))} />
            <button disabled={busy || !room || !!unknownOperation} onClick={saveRoom}>保存</button>
            {!workbenchDanmaku && (conn === 'idle' && !connectPending
              ? <button disabled={busy || !roomIsSaved || (!!roomControl && roomControl.operation.state !== 'idle') || (localRehearsal && !douyin)} onClick={() => roomAction('connect', { action: 'connect' })}>连接</button>
              : <button onClick={() => roomAction('disconnect')}>{roomControl && roomControl.target.platform !== settings?.livePlatform ? '断开当前订阅' : '断开订阅'}</button>)}
            {!workbenchDanmaku && douyin && conn === 'error' && <button disabled={busy || !!roomControl?.operation && roomControl.operation.state !== 'idle'} onClick={() => roomAction('connect', { action: 'retry' })}>重试连接</button>}
          </div>
          </div>
          </div>
          {!workbenchDanmaku && <div className="dl-room-status">
          <p className="dl-hint" aria-live="polite">连接状态：{connectPending ? '连接中' : conn !== 'idle' && roomControl && roomControl.target.platform !== settings?.livePlatform
            ? `当前订阅 ${roomControl.target.platform === 'douyin' ? '抖音' : 'B 站'} ${roomControl.target.roomId ?? ''}（${CONN_TEXT[conn] ?? conn}）`
            : CONN_TEXT[conn] ?? conn}</p>
          {douyin && <p className="dl-hint">采集服务：{roomControl?.bridge === 'online' ? '可用' : roomControl?.bridge === 'offline' ? '不可用' : '正在检查'}；房间状态：{COLLECTOR_TEXT[roomControl?.collector ?? 'unknown']}</p>}
          {douyin && settings?.douyinRoomId && <p className="dl-hint">实际开播状态在这里核对：<a href={`https://live.douyin.com/${settings.douyinRoomId}`} target="_blank" rel="noreferrer">打开抖音直播间</a>（或在直播伴侣确认「正在直播」）。</p>}
          </div>}
          {douyin && conn !== 'idle' && <p className="dl-hint">断开订阅只停止本插件接收，采集可能继续运行。</p>}
          {unknownOperation && (
            <div role="alert" className="dl-error">
              <strong>操作结果未确认</strong>
              <p>抖音房间 {protectedRoom || '未确定'} 受到保护：结果未确认前不能更换目标、重试或停止采集。</p>
              {unknownDetail && <p>{unknownDetail}</p>}
              {unknownOperation.recoveryHint && <p>{unknownOperation.recoveryHint}</p>}
            </div>
          )}
          {douyin && settings?.douyinRoomId && <div className="dl-row">
            <label className="dl-check"><input type="checkbox" checked={confirmStop} onChange={(event) => setConfirmStop(event.target.checked)} /> 确认停止抖音 {settings.douyinRoomId} 的采集，会影响使用该房间的其他程序</label>
            <button disabled={!confirmStop || busy || roomControl?.operation.state !== 'idle'} onClick={() => roomAction('collector/stop', { confirmSharedEffect: true })}>停止此房间采集</button>
          </div>}
          {roomError && !unknownOperation && !workbenchDanmaku && <p role="alert" className="dl-error">{roomError}</p>}
          {!roomIsSaved && <p className="dl-hint">请先保存房间，再连接。</p>}
          {localRehearsal && platformDraft === 'bilibili' && <p className="dl-hint">本地彩排模式不能连接 B 站直播间。</p>}
          {!douyin && settings?.roomId ? (
            <label className="dl-check"><input type="checkbox" checked={settings.ownRooms.includes(settings.roomId)} onChange={(event) => choose({ ownRoom: event.target.checked })} /> 这是我自己的直播间：记住常来的观众（别人的直播间只旁观，不记）</label>
          ) : null}
          {!douyin && roomControl?.target.platform === 'bilibili' && show?.live.state === 'connected' && !show.live.loggedIn && <p className="dl-hint">匿名连接：部分观众的名字会被 B 站打码。</p>}
          {show?.live.lastError && <p role="alert" className="dl-error">{show.live.lastError}</p>}
        </section>

        {!show?.onAir && !(douyin && host?.workbench?.candidate) && doneCount < steps.length && (
          <div className="dl-checklist">
            <b>{localRehearsal ? '彩排准备' : '开播前准备'} <em>{doneCount}/{steps.length}</em></b>
            {steps.map((s) => (
              <button key={s.key} className={s.done ? 'dl-step dl-step-done' : 'dl-step'} onClick={() => { if (s.key === 'obs' || s.key === 'stage') copyUrl(); else if (s.key !== 'localVoice') setDrawer(true); }}>
                <i>{s.done ? '✓' : ''}</i><span>{s.text}</span><small>{s.hint}</small>
              </button>
            ))}
          </div>
        )}

        <div className="dl-grid">
          <main className="dl-main">
            <section className="dl-monitor">
              <div className="dl-preview" ref={previewRef}>
                {previewUrl && <iframe src={previewUrl} title="舞台预览" />}
                <button className="dl-fullscreen" title="全屏看舞台（Esc 退出）" onClick={() => void previewRef.current?.requestFullscreen?.()}><FullscreenGlyph /><span>全屏</span></button>
                <span className={`dl-preview-tag${show?.onAir ? ' dl-preview-live' : ''}`}><i />{localRehearsal || douyin
                  ? (show?.onAir ? '彩排中 · 预览静音' : '彩排预览 · 打开本地舞台可听到声音')
                  : (show?.onAir ? '直播中 · 和 OBS 里一样（静音）' : '预览：开播后的样子 · OBS 里现在是「马上开始」的等待画面')}</span>
              </div>
              <div className="dl-monitor-bar">
                <div className="dl-obs">
                  <span className="dl-label">{localRehearsal || douyin ? '本地舞台地址' : 'OBS 浏览器源'}</span>
                  <code onClick={copyUrl} title="点一下复制">{host?.stageUrl ?? ''}</code>
                  <button className={copied ? 'dl-done' : ''} onClick={copyUrl}>{copied ? '已复制' : '复制 OBS 地址'}</button>
                  {/* 预览旁唯一舞台入口（REQ-023 / FEAT-020-T002）：未绑定打开并绑定可控舞台，已绑定聚焦同一窗口；
                      普通输出兼容不变——复制的地址继续供 OBS 浏览器源使用 */}
                  {host?.stageUrl && <StageWindowEntry controller={localStage} />}
                  <span className="dl-meta">1920 × 1080</span>
                </div>
              </div>
              {show?.onAir && <CurrentProduct key={`${show.brainSession ?? "live"}-${page}`} />}
              {host?.workbench?.candidate && <button className="dl-link dl-manage-voice" onClick={() => { setOperationsTab('voice'); setPage('operations'); }}>管理我的音色</button>}
              <div className="dl-skins">
                <span className="dl-label">主题</span>
                <div className="dl-skin-list">
                  {host && [...host.templates].sort((a, b) => Number(b.id === 'default') - Number(a.id === 'default')).map((t) => (
                    <button key={t.id} className={`dl-skin${t.id === settings?.template ? ' dl-on' : ''}`} onClick={() => chooseTheme(t.id)}>
                      <Img className="dl-skin-img" src={stageFile(host.stageUrl, 'templates', t.id, 'preview.jpg')} fallback={<span className="dl-skin-img dl-skin-blank" />} />
                      <b>{t.name}</b>{t.builtin ? null : <small>自定义</small>}
                    </button>
                  ))}
                </div>
                {host && host.characters.length > 1 && (
                  <>
                    <span className="dl-label">角色</span>
                    <div className="dl-chips">
                      {host.characters.map((c) => <button key={c.id} className={c.id === settings?.character ? 'dl-on' : ''} onClick={() => choose({ character: c.id })}>{c.name}</button>)}
                    </div>
                  </>
                )}
              </div>
              {/* 主题旁的本机音视频与本地试播（REQ-023 / FEAT-020-T002）：设备授权与输出都在独立舞台窗口；
                  连接状态复用预览旁唯一控制器的同一份投影 */}
              <LocalStagePanel controller={localStage} onAir={!!show?.onAir} />
            </section>

          </main>

          <aside className="dl-side">
            <h2 className="dl-side-title">互动</h2>
            <section className="dl-dock">
              <nav className="dl-tabs">
                <button className={dock === 'owner' ? 'dl-on' : ''} onClick={() => setDock('owner')}>跟她说话</button>
                <button className={dock === 'sim' ? 'dl-on' : ''} onClick={() => setDock('sim')}>模拟观众</button>
                <span className="dl-meta">{dock === 'owner' ? (douyin ? '本地舞台会播放她的回答' : '观众也会听到她的回答') : canRehearse ? '' : '不开直播间也能彩排'}</span>
              </nav>
              {dock === 'owner' ? <OwnerSay show={show} /> : canRehearse ? <p className="dl-hint">未开播时请使用顶栏「开播前彩排」试听回答。</p> : <Simulator douyin={!!douyin} exampleEnabled={settings?.exampleSourceEnabled === true} sessionId={show?.rehearsal ? show.brainSession : null} />}
            </section>

            <div className="dl-side-head">
              <div className="dl-now"><Dot tone={brainTone} /><b>{brainText}</b></div>
              <div className="dl-stats">
                <div><b>{show?.live.stats.online ?? '–'}</b><span>在线</span></div>
                <div><b>{show?.live.perMinute.chat ?? 0}</b><span>弹幕/分</span></div>
                <div><b>{show ? { quiet: '冷清', normal: '一般', busy: '热闹' }[show.heat] ?? show.heat : '–'}</b><span>热度</span></div>
                <div className={pending ? 'dl-hot' : ''}><b>{pending}</b><span>待回应</span></div>
              </div>
            </div>
            <Feed feed={feed} focus={focus} sleep={stageFile(host?.stageUrl, 'characters', character, 'art/sleep.webp')} />
            {show?.onAir && show.turnFailure && <section className="dl-query-card" role="alert">
              <h3>这次回应没有完成</h3>
              <p>{show.turnFailure.kind === 'store_unavailable'
                ? '门店资料当前不可用。请新开直播会话，或下播后重新开播。'
                : show.turnFailure.kind === 'missing_credential'
                  ? '模型缺少凭据。请在宿主的 Models 页面配置当前模型的凭据，然后在本场重新发送消息。'
                  : '主播回合出错。请打开直播会话查看原因，修复后在本场重新发送消息。'}</p>
              {show.turnFailure.kind === 'store_unavailable' && show.brainSession && <button className="dl-link" disabled={busy} onClick={() => startShow(show.rehearsal ? 'rehearsal' : 'platform', show.brainSession!)}>新开直播会话</button>}
              {show.turnFailure.kind !== 'store_unavailable' && show.brainSession && <button className="dl-link" onClick={() => svc?.uiWorkspace.openSession(show.brainSession!)}>打开直播会话查看 →</button>}
            </section>}
            <section className="dl-query-card" aria-label="查询状态与来源">
              <h3>查询状态与来源</h3>
              <QueryEvidence query={show?.query} />
              {show?.brainSession && show.query?.queryId && show.query.status !== 'cancelled' && <>
                <button className="dl-link" disabled={busy} onClick={() => run(async () => {
                  await api('query/cancel', { sessionId: show.brainSession, queryId: show.query?.queryId });
                })}>停止查询回复</button>
                <p className="dl-hint">停止查询回复也会撤销尚未播放的查询语音；会话里的停止生成只停止正在生成的内容。</p>
              </>}
              {show?.outputCapabilities && <p className="dl-hint">
                {show.outputCapabilities.capableSpeakers > 0 ? '舞台已连接。' : show.outputCapabilities.legacySpeakers > 0 ? '需要刷新舞台。' : '舞台未连接。'}
                {show.outputCapabilities.legacySpeakers > 0 && show.outputCapabilities.capableSpeakers > 0 ? ' 有旧舞台需要刷新。' : ''}
                {show.outputCapabilities.capablePreviews + show.outputCapabilities.legacyPreviews > 0 ? ' 预览静音。' : ''}
              </p>}
            </section>
            {show?.brainSession && (
              <div className="dl-links">
                <button className="dl-link" onClick={() => svc?.uiWorkspace.openSession(show.brainSession!)}>打开她直播的会话 →</button>
                {show.onAir && <button className="dl-link" onClick={() => svc && void cancel(svc, show.brainSession!)}>让她停下这一轮</button>}
              </div>
            )}
          </aside>
        </div>
      </div>

      {drawer && (
        <section className="dl-drawer-wrap" aria-labelledby="livestream-settings-title">
          <nav className="dl-operations-nav" aria-label="设置分组">
            <h2 id="livestream-settings-title">设置</h2>
            {([['voice', '语音服务'], ['tools', 'Agent 工具'], ['platform', '平台与公屏'], ['context', '会话环境']] as const).map(([id, label]) =>
              <button key={id} type="button" aria-controls={`livestream-settings-${id}`} aria-pressed={settingsGroup === id} onClick={() => setSettingsGroup(id)}>{label}</button>
            )}
            <button type="button" className="dl-link" disabled={voiceSaving} onClick={() => setDrawer(false)}>关闭</button>
          </nav>
          <div className="dl-drawer">
            <section className="dl-editor-card dl-settings-group" id="livestream-settings-voice" hidden={settingsGroup !== 'voice'} tabIndex={-1}>
            {voiceReady && settings?.tts
              ? <TtsSettingsPanel initial={settings.tts} onSaved={setHost} onSavingChange={setVoiceSaving} secrets={secrets} />
              : <section className="dl-voice"><h3>声音</h3>{voiceError
                ? <div className="dl-field"><p role="alert">{voiceError}</p><button onClick={() => setVoiceReload((value) => value + 1)}>重试</button></div>
                : <p role="status">正在读取声音设置</p>}</section>}
            </section>
            <section className="dl-editor-card dl-settings-group dl-query-settings" id="livestream-settings-tools" hidden={settingsGroup !== 'tools'} aria-labelledby="query-settings-title" tabIndex={-1}>
              <h3 id="query-settings-title">Agent 工具</h3>
              <PrivateRegistration />
              <h4>天气与公开资料</h4>
              <p className="dl-hint">默认关闭。查询与模型共用 GLM Coding Plan 凭据；修改凭据会影响模型。服务是否可用需要实际查询确认。</p>
              <label><input type="checkbox" checked={settings?.readOnlyQueries?.weather ?? false} disabled={busy} onChange={(event) => { const enabled = event.target.checked; run(async () => { await api('settings', { readOnlyQueries: { weather: enabled } }); await refresh(); }); }} /> 启用天气查询</label>
              <label><input type="checkbox" checked={settings?.readOnlyQueries?.publicSearch ?? false} disabled={busy} onChange={(event) => { const enabled = event.target.checked; run(async () => { await api('settings', { readOnlyQueries: { publicSearch: enabled } }); await refresh(); }); }} /> 启用公开资料搜索</label>
              <SecretField label="GLM Coding Plan API Key" ref_={SECRET_REFS.glm} configured={secrets.glm ?? null} hint="GLM Coding Plan API Key" />
              <p>凭据：{host?.queryCredential === 'error' ? '读取失败' : (secrets.glm ?? (host?.queryCredential === 'configured')) ? '已配置' : '未配置'}；服务：{host?.queryService === 'available' ? '上次可用' : host?.queryService === 'incompatible' ? '返回不兼容' : '未验证'}</p>
              <h4>B 站视频点播（本机彩排）</h4>
              <p className="dl-hint">默认关闭。开启后本机彩排的主播可以匿名搜索、播放、停止 B 站公开视频（只读公开访问，不使用开播账号，也没有公屏发送、私信等账号操作）。只在未开始直播时可改；正式 B 站和抖音直播场次不提供这个开关的能力。</p>
              <label><input type="checkbox" checked={settings?.rehearsalVideoEnabled ?? false} disabled={busy} onChange={(event) => { const enabled = event.target.checked; run(async () => { await api('settings', { rehearsalVideoEnabled: enabled }); await refresh(); }); }} /> 启用 B 站视频点播</label>
              <p className="dl-hint">FEAT-023：开关本身随时可存；能力只在本机彩排的场次里生效（媒体来源与观众来源互相独立），正式 B 站和抖音直播场次不提供这个开关的能力。</p>
              <h4>示例工具（文本变换）</h4>
              <p className="dl-hint">默认关闭。开启后本场主播多一个公开示例工具 <code>example_text_transform</code>：只在本机做文本变换，不访问网络、不改变任何设置，也不需要平台账号。使用方法见公开贡献指南里的示例工具说明。</p>
              <label><input type="checkbox" checked={settings?.exampleToolEnabled ?? false} disabled={busy} onChange={(event) => { const enabled = event.target.checked; run(async () => { await api('settings', { exampleToolEnabled: enabled }); await refresh(); }); }} /> 启用示例文本变换工具</label>
            </section>
            <section className="dl-editor-card dl-settings-group" id="livestream-settings-platform" hidden={settingsGroup !== 'platform'} tabIndex={-1}>
            <label><input type="checkbox" checked={settings?.exampleSourceEnabled ?? false} disabled={busy} onChange={(event) => choose({ exampleSourceEnabled: event.target.checked })} /> 启用本地示例来源（只用于本机彩排）</label>
            <h3>平台与公屏</h3>
            {sourceSettings('settings')}
            {host?.publicChatSettings && <PublicChatSettingsPanel saved={host.publicChatSettings} targetKey={publicChatTarget(host)} onView={readPublicChat} onAction={publicChatAction} onSave={async (value) => {
              const target = publicChatTarget(host);
              const updated = await api('settings', { publicChat: value });
              setHost((previous) => previous && publicChatTarget(previous) === target
                ? { ...previous, publicChatSettings: updated.publicChatSettings } : previous);
            }} />}
            {!douyin && <>
            <h3>推流到 B 站</h3>
            <ObsCheck />
            <div className="dl-field">
              <label>直播标题（开播前改成这个；空着就用 B 站上现在的）</label>
              <input defaultValue={settings?.liveTitle ?? ''} maxLength={40} placeholder="比如：大肥鱼的深夜食堂" onBlur={(e) => choose({ liveTitle: e.target.value })} />
            </div>
            <div className="dl-field">
              <label>直播分区 id（子分区；空着就用 B 站给这个账号准备的默认分区）</label>
              <input defaultValue={settings?.areaId ?? ''} inputMode="numeric" placeholder="比如 371（虚拟日常）" onBlur={(e) => { const digits = e.target.value.replace(/\D/g, ''); choose({ areaId: digits ? Number(digits) : null }); }} />
              <div className="dl-row">
                <select value={settings?.pushProtocol ?? 'srt'} onChange={(e) => choose({ pushProtocol: e.target.value })}>
                  <option value="srt">SRT（推荐：跨境、Wi-Fi 更稳）</option>
                  <option value="rtmp">RTMP</option>
                </select>
                <input defaultValue={settings?.streamKbps ?? 4500} inputMode="numeric" title="码率 kbps" onBlur={(e) => choose({ streamKbps: Number(e.target.value.replace(/\D/g, '')) || 4500 })} />
                <span className="dl-meta">kbps</span>
              </div>
              <p className="dl-hint">开播时：没有直播间会自动开通；B 站要人脸认证时这里弹出二维码，用 B 站 App 扫一下；推流码自动填进 OBS（专用配置「dsh-livestream」，1080p30、NVENC、CBR，RTMP 网络堵时自动降码率），不用手动配 OBS。推流时上面会显示码率和丢帧，丢帧多就换 SRT 或调低码率。</p>
            </div>
            </>}
            {!douyin && <>
            <h3>黑名单</h3>
            <div className="dl-field">
              <textarea key={blockedText(settings?.blocked)} defaultValue={blockedText(settings?.blocked)} rows={3} placeholder="一行一位：UID 名字 原因"
                onBlur={(e) => { if (e.target.value.trim() !== blockedText(settings?.blocked)) choose({ blocked: parseBlocked(e.target.value, settings?.blocked ?? []) }); }} />
              <p className="dl-hint">一行一位：UID、名字、原因，空格隔开。名单上的人进直播间、发弹幕、送礼物她都看不到，不欢迎、不回、不记、不私信；改了马上生效。</p>
            </div>
            </>}
            {!douyin && <>
            <h3>看视频</h3>
            <div className="dl-field">
              <label>语音识别用的 Python {host?.asr.available ? <span className="dl-tag dl-ok-tag">能用</span> : <span className="dl-tag">没配好</span>}</label>
              <input defaultValue={settings?.asrPython ?? ''} placeholder="装了 faster-whisper 的 python.exe 的完整路径" onBlur={(e) => choose({ asrPython: e.target.value })} />
              <div className="dl-row">
                <input defaultValue={settings?.asrModel ?? 'large-v3-turbo'} title="whisper 模型" onBlur={(e) => choose({ asrModel: e.target.value })} />
                <span className="dl-meta">模型：有 N 卡用 large-v3-turbo，只有 CPU 用 small</span>
              </div>
              <p className="dl-hint">她看的 B 站视频没有字幕时，用本机的 faster-whisper 听一段（5 分钟一段，显卡上几秒）写成字幕给她看。不填就只告诉她「没有字幕」。装法：<code>python -m venv asr-venv</code>，再 <code>asr-venv\Scripts\python -m pip install faster-whisper nvidia-cublas-cu12 nvidia-cudnn-cu12</code>（没有 N 卡只装 faster-whisper）。模型第一次用时自动下载（约 1.6 GB，走 hf-mirror 镜像）。</p>
            </div>
            <h3>密钥</h3>
            <LoginField />
            <SecretField label="B 站 Cookie（不想扫码时手填）" ref_={SECRET_REFS.cookie} configured={secrets.cookie} hint="浏览器里登录 B 站后复制的 Cookie；扫码登录会自动填这一项" />
            </>}
            <h3>舞台</h3>
            <div className="dl-field">
              <label>{localRehearsal || douyin ? '本地舞台地址（在浏览器打开）' : 'OBS 舞台地址（来源 → 浏览器 → 粘贴，宽 1920 高 1080）'}</label>
              <div className="dl-row">
                <input readOnly value={host?.stageUrl ?? ''} onFocus={(e) => e.currentTarget.select()} />
                <button className={copied ? 'dl-done' : ''} onClick={copyUrl}>{copied ? '已复制' : '复制'}</button>
                  {host?.stageUrl && <a href={host.stageUrl} target="_blank" rel="noreferrer">打开独立舞台</a>}
              </div>
              <p className="dl-hint">想做自己的主题：把插件里 assets/templates/default 复制到 DSH 主目录的 dsh-livestream/templates/&lt;新名字&gt;/，改 template.json 的 id 和 name。</p>
            </div>
            </section>
            <section className="dl-editor-card dl-settings-group" id="livestream-settings-context" hidden={settingsGroup !== 'context'} tabIndex={-1}>
              <h3>会话环境</h3>
              {host?.sessionContext && <SessionContextSettingsPanel view={host.sessionContext} onSaved={setHost} />}
            </section>
          </div>
        </section>
      )}
    </div>
  );
}

/** 等本次会话推上流；其他会话的推流状态不放行这次开场。 */
async function waitBroadcast(sessionId: string): Promise<void> {
  const deadline = Date.now() + 7 * 60_000;
  await new Promise((r) => setTimeout(r, 1200));
  while (Date.now() < deadline) {
    const bc = live.broadcast;
    if (bc?.sessionId === sessionId) {
      if (bc.phase === 'streaming') return;
      if (bc.phase === 'error') throw new Error(bc.error ?? '推流失败');
      if (bc.phase === 'idle' || bc.phase === 'stopping') throw new Error('推流取消了');
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('等推流等太久了');
}

const PHASE_TEXT = { idle: '', preparing: '准备推流', face: '等人脸认证', streaming: '推流中', stopping: '正在下播', error: '推流出错' } as const;

function BroadcastPill({ bc }: { bc: BroadcastStatus }) {
  const tone = bc.phase === 'streaming' ? 'ok' : bc.phase === 'error' ? 'bad' : 'warn';
  const h = bc.health;
  const dropped = h && h.total ? ((h.skipped / h.total) * 100).toFixed(1) : null;
  return (
    <span className="dl-pill" title={bc.step}>
      <Dot tone={tone} />B 站 · {bc.phase === 'streaming' && h ? `${h.kbps} kbps · 丢帧 ${dropped ?? 0}% · ${h.timecode.slice(0, 8)}` : bc.step || PHASE_TEXT[bc.phase]}
    </span>
  );
}

/** 开播账号：现在登的是谁；扫码登录（B 站 App 扫一下，Cookie 由插件自己存进凭据） */
function LoginField() {
  const [account, setAccount] = useState<{ uid: number; name: string } | null | undefined>(undefined);
  const [qr, setQr] = useState<{ img: string; key: string } | null>(null);
  const [status, setStatus] = useState('');
  const refresh = () => void api<{ ok: boolean; account: { uid: number; name: string } | null }>('account').then((r) => setAccount(r.account)).catch(() => setAccount(null));
  useEffect(refresh, []);
  useEffect(() => {
    if (!qr) return;
    let stopped = false;
    const tick = async () => {
      if (stopped) return;
      try {
        const r = await api<{ ok: boolean; state: string; message?: string; account?: { uid: number; name: string } }>('login/poll', { key: qr.key });
        if (r.state === 'ok') { setQr(null); setStatus(''); setAccount(r.account ?? null); return; }
        if (r.state === 'expired') { setQr(null); setStatus('二维码过期了，再点一次扫码登录'); return; }
        if (r.state === 'error') { setQr(null); setStatus(r.message ?? '登录失败'); return; }
        setStatus(r.state === 'scanned' ? '扫好了，在 App 上点确认登录' : '用 B 站 App 扫这个码（开播用的那个账号）');
      } catch (err) {
        setStatus((err as Error).message);
      }
      setTimeout(tick, 2000);
    };
    void tick();
    return () => { stopped = true; };
  }, [qr?.key]);
  const start = async () => {
    setStatus('');
    try {
      const r = await api<{ ok: boolean; url: string; key: string }>('login/start', {});
      setQr({ img: await QRCode.toDataURL(r.url, { margin: 1, width: 200 }), key: r.key });
    } catch (err) {
      setStatus((err as Error).message);
    }
  };
  return (
    <div className="dl-field">
      <label>开播账号 {account ? <span className="dl-tag dl-ok-tag">已登录</span> : account === null ? <span className="dl-tag">没登录</span> : null}</label>
      <div className="dl-row">
        <span className="dl-meta" style={{ flex: 1 }}>{account ? `${account.name}（UID ${account.uid}）` : account === null ? '开播、私信、评论都要先登录' : '查询中…'}</span>
        <button onClick={() => void start()}>{account ? '换个账号' : '扫码登录'}</button>
      </div>
      {qr && <img src={qr.img} alt="B 站登录二维码" style={{ width: 200, height: 200, borderRadius: 12, marginTop: 8, background: '#fff' }} />}
      {status && <p className="dl-hint">{status}</p>}
    </div>
  );
}

/** 告示板：主人想让观众知道的。改完离开输入框就换到舞台上 */
interface BlockedViewer { uid: string; name: string; why: string; at: number }

function blockedText(list: BlockedViewer[] | undefined): string {
  return (list ?? []).map((b) => [b.uid, b.name, b.why].filter(Boolean).join(' ')).join('\n');
}

/** 「UID 名字 原因」一行一位；原来就在名单上的保留拉黑时间 */
function parseBlocked(text: string, before: BlockedViewer[]): BlockedViewer[] {
  return text.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const [uid = '', name = '', ...why] = line.split(/\s+/);
    return { uid, name, why: why.join(' '), at: before.find((b) => b.uid === uid)?.at ?? Date.now() };
  });
}

/** 节奏里主人可以改的几项（秒；一次回几位是人数） */
const PACE_FIELDS = [['welcomeSec', '欢迎新观众间隔'], ['thanksSec', '谢小礼物间隔'], ['followSec', '谢关注间隔'], ['chatPicks', '一次回几位']] as const;

function BoardField({ value, fallback, restoreValue, onSave }: { value: string; fallback: string; /** 展示的默认文案可能是替换过名字的；恢复默认存回原始默认，保留「默认」语义 */ restoreValue?: string; onSave: (text: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <div className="dl-field">
      <label>直播画面上的告示板（空行分页，每页第一行是标题；清空就不显示）</label>
      <textarea value={text} rows={10} onChange={(e) => setText(e.target.value)} onBlur={() => text !== value && onSave(text)} />
      <div className="dl-row">
        <button disabled={text === fallback} onClick={() => { setText(fallback); onSave(restoreValue ?? fallback); }}>恢复默认</button>
        <span className="dl-meta">几页轮着放；开播时她也会知道上面写了什么</span>
      </div>
    </div>
  );
}

/** 检查 OBS：打开 OBS、设好专用配置和场景，看一帧节目画面（不推流） */
function ObsCheck() {
  const [busy, error, run] = useBusy();
  const [result, setResult] = useState<{ image: string; profile: string; collection: string } | null>(null);
  return (
    <div className="dl-field">
      <div className="dl-row">
        <button disabled={busy} onClick={() => run(async () => setResult(await api<{ ok: boolean; image: string; profile: string; collection: string }>('obs/check', {})))}>{busy ? '正在打开 OBS…' : '检查 OBS'}</button>
        <span className="dl-meta">打开 OBS、设好画质和舞台，看一帧画面；不推流</span>
      </div>
      {error && <p className="dl-error">{error}</p>}
      {result && (
        <>
          <img src={result.image} alt="OBS 节目画面" style={{ width: '100%', borderRadius: 10, marginTop: 8 }} />
          <p className="dl-hint">OBS 配置「{result.profile}」· 场景集合「{result.collection}」</p>
        </>
      )}
    </div>
  );
}

/** 人脸认证：用开播账号的 B 站 App 扫这个码 */
function FaceModal({ qr, onCancel }: { qr: string; onCancel: () => void }) {
  const [img, setImg] = useState('');
  useEffect(() => { void QRCode.toDataURL(qr, { margin: 1, width: 240 }).then(setImg).catch(() => setImg('')); }, [qr]);
  return (
    <div className="dl-modal-wrap">
      <div className="dl-modal">
        <h2>B 站要人脸认证</h2>
        <p>用<b>开播账号</b>登录的 B 站 App 扫这个码，按提示刷脸。认证通过后会自动开播，不用再点。</p>
        {img ? <img className="dl-qr" src={img} alt="人脸认证二维码" /> : <code className="dl-qr-text">{qr}</code>}
        <button className="dl-link" onClick={onCancel}>不开了</button>
      </div>
    </div>
  );
}

function OwnerSay({ show }: { show: ShowStatus | null }) {
  const onAir = !!show?.onAir;
  const currentShow = useRef(show);
  currentShow.current = show;
  const [shareMessage, setShareMessage] = useState('');
  const [text, setText] = useState('');
  const [busy, error, run] = useBusy();
  const send = () => run(async () => {
    if (!text.trim()) return;
    await api('owner', { text });
    setText('');
  });
  const share = () => run(async () => {
    setShareMessage('');
    await shareGameSummary(currentShow.current, () => currentShow.current, async () => {
      const res = await fetch('/api/dsh-game/state', { cache: 'no-store' });
      if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? '没有读取游戏状态的权限' : '游戏状态不可用，请确认游戏插件已启用');
      return res.json();
    }, (input) => api('owner/game-summary', input));
    setShareMessage('已分享当前游戏概要');
  });
  return (
    <div className="dl-dock-body">
      <div className="dl-row">
        <input value={text} placeholder={onAir ? '比如：给大家讲讲你今天学到的东西' : '开播以后才能跟她说话'} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') send(); }} />
        <button className="dl-send" disabled={busy || !onAir || !text.trim()} onClick={send}>说</button>
      </div>
      <button disabled={busy || !onAir} onClick={share}>把当前游戏状态告诉主播</button>
      {shareMessage && <p className="dl-hint">{shareMessage}</p>}
      {error && <p className="dl-error">{error}</p>}
    </div>
  );
}

function BroadcastGlyph() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="2.2" />
      <path d="M8.2 15.8a5.4 5.4 0 0 1 0-7.6M15.8 8.2a5.4 5.4 0 0 1 0 7.6" />
      <path d="M5.2 18.8a9.6 9.6 0 0 1 0-13.6M18.8 5.2a9.6 9.6 0 0 1 0 13.6" />
    </svg>
  );
}

function FullscreenGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
    </svg>
  );
}

/** 醒目留言按金额分档（和舞台一样的 B 站配色） */
function scTier(yuan: number): string {
  if (yuan >= 2000) return 'red';
  if (yuan >= 1000) return 'orange';
  if (yuan >= 500) return 'pink';
  if (yuan >= 100) return 'yellow';
  if (yuan >= 50) return 'cyan';
  return 'blue';
}

/** 头像底色按名字换 */
function hue(name: string): number {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

function Feed({ feed, focus, sleep }: { feed: FeedRow[]; focus: Set<string>; sleep: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => feed.filter((r) => r.kind !== 'enter').slice(-80), [feed]);
  useEffect(() => { ref.current?.scrollTo({ top: ref.current.scrollHeight, behavior: 'smooth' }); }, [rows.length]);
  if (!rows.length) {
    return (
      <div className="dl-feed dl-feed-empty">
        <Img className="dl-empty-art" src={sleep} />
        <p>还没有动静。连上直播间，或者在「模拟观众」里发一条试试。</p>
      </div>
    );
  }
  return (
    <div className="dl-feed" ref={ref}>
      {rows.map((r) => {
        const focused = !!r.uid && focus.has(r.uid);
        return (
          <div key={r.key} className={`dl-feed-row dl-k-${r.kind}${focused ? ' dl-focus' : ''}${r.kind === 'superchat' && r.yuan ? ` dl-sc-${scTier(r.yuan)}` : ''}`}>
            {r.kind === 'her'
              ? <span className="dl-feed-avatar dl-her-avatar">鲸</span>
              : <span className="dl-feed-avatar" style={{ '--h': hue(r.name) } as React.CSSProperties}>{[...r.name][0] ?? '?'}</span>}
            <div className="dl-feed-main">
              <span className="dl-feed-name">{r.kind === 'her' ? '她' : r.name}{r.origin && <em className="dl-feed-origin">{r.origin === 'simulated' ? '模拟' : '示例'}</em>}{focused && <em>她在回</em>}{r.yuan ? <b>¥{r.yuan}</b> : null}</span>
              <span className="dl-feed-text">{r.text}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function Simulator({ douyin, exampleEnabled, sessionId }: { douyin: boolean; exampleEnabled: boolean; sessionId: string | null | undefined }) {
  const [name, setName] = useState('测试观众');
  const [text, setText] = useState('');
  const [exampleRoom, setExampleRoom] = useState('sample-room');
  const [exampleViewer, setExampleViewer] = useState('viewer-1');
  const [exampleEvent, setExampleEvent] = useState('event-1');
  const [gift, setGift] = useState('小心心');
  const [giftCount, setGiftCount] = useState('1');
  const [busy, error, run] = useBusy();
  const send = (kind: string, extra: Record<string, unknown> = {}) => run(() => api('simulate', { kind, name, text, ...extra }).then(() => { if (kind === 'chat' || kind === 'superchat') setText(''); }));
  const count = Number(giftCount);
  const validGift = gift.trim().length > 0;
  const validCount = /^[1-9]\d*$/.test(giftCount) && Number.isSafeInteger(count) && count <= 9999;
  const sendGift = () => {
    if (validGift && validCount) send('gift', { gift: gift.trim(), count });
  };
  return (
    <div className="dl-dock-body">
      <div className="dl-row">
        <input className="dl-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="观众名" />
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="弹幕内容（醒目留言也用这里的字）" onKeyDown={(e) => { if (e.key === 'Enter' && text.trim()) send('chat'); }} />
        <button className="dl-send" disabled={busy || !text.trim()} onClick={() => send('chat')}>发弹幕</button>
      </div>
      {exampleEnabled && <div className="dl-sim">
        <p>本地示例来源（不连接平台）</p>
        <div className="dl-row">
          <input aria-label="示例房间 ID" value={exampleRoom} onChange={(e) => setExampleRoom(e.target.value)} />
          <input aria-label="示例观众 ID" value={exampleViewer} onChange={(e) => setExampleViewer(e.target.value)} />
          <input aria-label="示例原事件 ID" value={exampleEvent} onChange={(e) => setExampleEvent(e.target.value)} />
          <button disabled={busy || !sessionId || !text.trim() || !name.trim() || !exampleRoom.trim() || !exampleViewer.trim() || !exampleEvent.trim()}
            onClick={() => run(() => api('example-source', { sessionId, roomId: exampleRoom, viewerId: exampleViewer, eventId: exampleEvent, name, text }))}>发送示例弹幕</button>
        </div>
        <p className="dl-hint">每条新消息请更换原事件 ID；仅当前本机彩排接收。</p>
      </div>}
      <div className="dl-sim">
        <span>礼物</span>
        {douyin ? (
          <div className="dl-sim-gift">
            <div className="dl-row">
              <label htmlFor="sim-gift">礼物名称</label>
              <input
                id="sim-gift"
                list="sim-gift-options"
                maxLength={200}
                value={gift}
                onChange={(e) => setGift(e.target.value)}
              />
              <datalist id="sim-gift-options">
                {['小心心', '玫瑰', '棒棒糖', '嘉年华'].map((option) => (
                  <option key={option} value={option} />
                ))}
              </datalist>
              <label htmlFor="sim-gift-count">数量</label>
              <input
                id="sim-gift-count"
                type="text"
                inputMode="numeric"
                value={giftCount}
                onChange={(e) => setGiftCount(e.target.value)}
                aria-describedby="sim-gift-help"
              />
              <button
                className="dl-chip-gift"
                disabled={busy || !validGift || !validCount}
                onClick={sendGift}
              >
                发送礼物
              </button>
            </div>
            <p id="sim-gift-help">可选常见礼物或输入名称；数量为 1 到 9999 的整数。</p>
          </div>
        ) : <div className="dl-chips">
            <button className="dl-chip-gift" onClick={() => send('gift', { gift: '小花花', count: 5, yuan: 0.5 })}>小花花 ×5</button>
            <button className="dl-chip-gift" onClick={() => send('gift', { gift: '情书', count: 1, yuan: 5.2 })}>情书 ¥5.2</button>
            <button className="dl-chip-gift dl-chip-big" onClick={() => send('gift', { gift: '小电视飞船', count: 1, yuan: 1245 })}>小电视飞船 ¥1245</button>
          </div>}
        {!douyin && <>
        <span>醒目留言</span>
        <div className="dl-chips">
          {[30, 100, 500, 2000].map((yuan) => (
            <button key={yuan} className={`dl-chip-sc dl-sc-${scTier(yuan)}`} disabled={!text.trim()} title={text.trim() ? '' : '先在上面写留言内容'} onClick={() => send('superchat', { yuan })}>¥{yuan}</button>
          ))}
        </div>
        </>}
        <span>其他</span>
        <div className="dl-chips">
          <button onClick={() => send('enter')}>进场</button>
          <button onClick={() => send('follow')}>关注</button>
          {!douyin && <button className="dl-chip-guard" onClick={() => send('membership', { guard: 3 })}>上舰</button>}
        </div>
      </div>
      {error && <p className="dl-error">{error}</p>}
    </div>
  );
}

export const CONSOLE_CSS = STAGE_DESIGN_CSS + `
.dl-switch{display:inline-flex;align-items:center;gap:8px;padding:9px 14px !important;border-radius:999px !important;font-size:13px}
.dl-switch i{width:30px;height:17px;border-radius:999px;background:rgba(120,130,150,.35);position:relative;transition:background .2s}
.dl-switch i::after{content:'';position:absolute;left:2px;top:2px;width:13px;height:13px;border-radius:50%;background:#fff;transition:transform .2s;box-shadow:0 1px 3px rgba(0,0,0,.3)}
.dl-switch.dl-on i{background:#ff5d7a}
.dl-switch.dl-on i::after{transform:translateX(13px)}
.dl-switch.dl-on span{color:#ff5d7a;font-weight:600}
.dl-modal-wrap{position:fixed;inset:0;z-index:80;display:grid;place-items:center;background:rgba(10,14,30,.45);backdrop-filter:blur(6px)}
.dl-modal{width:min(380px,90vw);padding:26px 28px;border-radius:22px;text-align:center;background:#fff;color:#1d2433;box-shadow:0 30px 80px -20px rgba(0,0,0,.5)}
.dl-modal h2{margin:0 0 8px;font-size:18px}
.dl-modal p{margin:0 0 16px;font-size:13px;line-height:1.7;color:#5b6475}
.dl-qr{width:240px;height:240px;border-radius:12px;background:#fff;padding:8px;box-shadow:inset 0 0 0 1px rgba(0,0,0,.08)}
.dl-qr-text{display:block;word-break:break-all;font-size:11px;margin-bottom:12px}
/* 颜色跟着 DSH 的亮色 / 暗色走：底色、文字、边框用 DSH 的主题变量，自己只管强调色（light-dark 按 DSH 设在页面上的 color-scheme 取值） */
.dl-room{--dl-blue:#3fa3ff;--dl-pink:#ff7fa8;--dl-gold:light-dark(#c98200,#ffc65c);
  --dl-bg:light-dark(#f4f7fb,var(--dsw-alias-bg-base,#0f131e));
  --dl-surface:light-dark(#ffffff,var(--dsw-alias-bg-layer-1,#161b29));
  --dl-surface-2:light-dark(#eef3fa,var(--dsw-alias-bg-layer-3,#1c2233));
  --dl-sunken:light-dark(#f4f7fb,var(--dsw-alias-bg-base,#0f131e));
  --dl-hover:light-dark(#e2eaf6,#252c41);
  --dl-text:var(--dsw-alias-label-primary,light-dark(#1d2433,#e9eefb));
  --dl-dim:var(--dsw-alias-label-secondary,light-dark(#55607a,rgba(225,232,250,.64)));
  --dl-faint:var(--dsw-alias-label-caption,light-dark(#8a93a8,rgba(225,232,250,.4)));
  --dl-line:var(--dsw-alias-border-l2,light-dark(rgba(0,0,0,.1),rgba(255,255,255,.08)));
  --dl-shadow:0 10px 30px -18px light-dark(rgba(40,70,130,.35),rgba(0,0,0,.6));
  --dl-mono:"JetBrains Mono","Cascadia Code",Consolas,monospace;
  position:relative;height:100%;overflow:hidden;color:var(--dl-text);background:var(--dl-bg);container-type:inline-size;
  background-image:radial-gradient(900px 380px at 70% -120px,light-dark(rgba(63,163,255,.12),rgba(92,182,255,.14)),transparent 70%),radial-gradient(700px 320px at 0% 0%,light-dark(rgba(255,127,168,.1),rgba(255,143,182,.08)),transparent 70%)}
.dl-page{height:calc(100% - 66px);overflow:auto;padding:18px 20px 32px;box-sizing:border-box;display:flex;flex-direction:column;gap:16px;max-width:1240px;margin:0 auto}

/* 顶栏：她是谁、现在怎样、开播 */
.dl-top{display:flex;align-items:center;justify-content:space-between;gap:20px}
.dl-brand{display:flex;align-items:center;gap:16px;min-width:0}
.dl-avatar{position:relative;flex:none;display:grid;place-items:center;width:58px;height:58px;border-radius:50%;overflow:hidden;color:#eaf6ff;
  background:linear-gradient(135deg,#bfe3ff,#ffd3e3);box-shadow:0 0 0 3px var(--dl-bg),0 0 0 5px rgba(63,163,255,.55)}
.dl-avatar-img{width:118%;height:118%;object-fit:cover;object-position:50% 12%}
.dl-live .dl-avatar{box-shadow:0 0 0 3px var(--dl-bg),0 0 0 5px #ff5c7c}
.dl-live .dl-avatar::after{content:'';position:absolute;inset:0;border-radius:50%;box-shadow:0 0 0 2px #ff5c7c;animation:dl-ping 1.8s ease-out infinite}
@keyframes dl-ping{to{transform:scale(1.35);opacity:0}}
.dl-top h1{display:flex;align-items:center;gap:12px;margin:0;font-size:22px;font-weight:750;letter-spacing:1px}
.dl-onair{display:inline-flex;align-items:center;gap:7px;font:700 12px var(--dl-mono);letter-spacing:2px;padding:4px 11px;border-radius:999px;color:#fff;background:#ff4d6d}
.dl-onair i{width:7px;height:7px;border-radius:50%;background:#fff;animation:dl-rec 1.6s ease-out infinite}
@keyframes dl-rec{0%{box-shadow:0 0 0 0 rgba(255,255,255,.8)}100%{box-shadow:0 0 0 7px rgba(255,255,255,0)}}
.dl-offair{font-size:12px;font-weight:600;padding:3px 10px;border-radius:999px;color:var(--dl-faint);background:var(--dl-surface-2)}
.dl-pills{display:flex;flex-wrap:wrap;gap:14px;margin-top:7px}
.dl-pill{display:inline-flex;align-items:center;gap:7px;font-size:12px;color:var(--dl-dim)}
.dl-top-actions{flex:none;display:flex;align-items:center;gap:10px}
.dl-dot{width:8px;height:8px;border-radius:50%;display:inline-block;flex:none;background:var(--dl-faint)}
.dl-ok{background:#5fe0a8}.dl-warn{background:#ffc65c;animation:dl-blink 1.2s ease-in-out infinite}.dl-bad{background:#ff7a8a}
@keyframes dl-blink{50%{opacity:.4}}

/* 按钮、输入框 */
.dl-room input,.dl-room select{flex:1;min-width:0;padding:10px 12px;border-radius:12px;border:1px solid var(--dl-line);background:var(--dl-sunken);color:var(--dl-text);font-size:13px;outline:none;transition:border-color .2s,box-shadow .2s}
.dl-room textarea{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:12px;border:1px solid var(--dl-line);background:var(--dl-sunken);color:var(--dl-text);font:13px/1.6 inherit;outline:none;resize:vertical}
.dl-pace{display:grid;grid-template-columns:1fr 1fr;gap:8px 12px;margin-top:8px}
.dl-pace label{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12.5px;color:var(--dl-dim)}
.dl-pace input{width:64px;text-align:center}
.dl-room textarea:focus{border-color:rgba(63,163,255,.6);box-shadow:0 0 0 3px rgba(63,163,255,.14)}
.dl-room input:focus{border-color:rgba(63,163,255,.6);box-shadow:0 0 0 3px rgba(63,163,255,.14)}
.dl-room input.dl-name{flex:0 0 120px}
.dl-room button{padding:9px 14px;border-radius:12px;border:1px solid var(--dl-line);background:var(--dl-surface-2);color:var(--dl-text);font-size:13px;cursor:pointer;white-space:nowrap;transition:background .2s,border-color .2s,transform .15s}
.dl-room button:hover:not(:disabled){background:var(--dl-hover);border-color:rgba(92,182,255,.4)}
.dl-room button:active:not(:disabled){transform:translateY(1px) scale(.98)}
.dl-room button:disabled{opacity:.4;cursor:default}
.dl-room button.dl-done{color:light-dark(#1f9e68,#5fe0a8);border-color:rgba(95,224,168,.5)}
.dl-room button.dl-send{min-width:64px;color:#fff;font-weight:700;background:var(--dl-blue);border-color:transparent}
.dl-room button.dl-send:hover:not(:disabled){background:#62b5ff}
.dl-room .dl-icon-btn{display:inline-flex;align-items:center;gap:7px;color:var(--dl-dim);background:transparent}
.dl-btn{display:inline-flex;align-items:center;gap:9px;font-size:15px !important;font-weight:750;letter-spacing:1px;padding:11px 26px !important;border-radius:999px !important}
.dl-room .dl-primary{color:#fff;background:linear-gradient(100deg,#ff6b8f,#ff8fb6);border-color:transparent;box-shadow:0 8px 24px -8px rgba(255,107,143,.8)}
.dl-room .dl-primary:hover:not(:disabled){background:linear-gradient(100deg,#ff7d9c,#ffa0c2);border-color:transparent}
.dl-go-dot{width:9px;height:9px;border-radius:50%;background:#fff;animation:dl-rec 1.6s ease-out infinite}
.dl-room .dl-danger{color:light-dark(#d42d52,#ffd9e0);background:rgba(255,77,109,.14);border-color:rgba(255,120,140,.45)}
/* FEAT-023：本机彩排入口与状态 */
.dl-room .dl-rehearsal-start{color:var(--dl-dim);background:transparent;border-color:var(--dl-line)}
.dl-room .dl-rehearsal-start:hover:not(:disabled){color:var(--dl-text);border-color:var(--dl-blue)}
.dl-pill-rehearsal{color:var(--dl-blue)}
.dl-rehearsal-hint{margin:0 0 4px}

/* 开播前准备 */
.dl-checklist{display:flex;align-items:center;flex-wrap:wrap;gap:10px;padding:12px 16px;border-radius:16px;background:linear-gradient(100deg,rgba(63,163,255,.1),rgba(255,127,168,.08));border:1px solid rgba(63,163,255,.2)}
.dl-checklist>b{font-size:13px;margin-right:6px}
.dl-checklist>b em{font-style:normal;color:var(--dl-blue);font-family:var(--dl-mono);margin-left:4px}
.dl-room button.dl-step{display:inline-flex;align-items:center;gap:8px;padding:6px 12px 6px 6px;border-radius:999px;background:var(--dl-surface)}
.dl-step i{display:grid;place-items:center;width:20px;height:20px;border-radius:50%;font-style:normal;font-size:12px;border:1.5px dashed var(--dl-faint)}
.dl-step small{font-size:11px;color:var(--dl-faint)}
.dl-step-done{opacity:.7}
.dl-step-done i{border:0;background:#5fe0a8;color:#08261a;font-weight:800}

/* 主区：左边监视器 + 导播台，右边直播间 */
.dl-grid{flex:1;min-height:0;display:grid;grid-template-columns:minmax(0,1fr) minmax(300px,380px);gap:16px}
@container (max-width:760px){.dl-grid{grid-template-columns:1fr}.dl-side{min-height:520px}}
@container (max-width:600px){.dl-top{align-items:stretch;flex-direction:column}.dl-brand{width:100%}.dl-brand-text{min-width:0}.dl-top-actions{flex-wrap:wrap}.dl-room-control .dl-row{flex-wrap:wrap}.dl-room-control .dl-row input:not([type="checkbox"]){flex-basis:100%}}
.dl-main{display:flex;flex-direction:column;gap:16px;min-width:0}
.dl-label{font-size:12px;color:var(--dl-faint);letter-spacing:1px;white-space:nowrap}
.dl-meta{font-size:12px;color:var(--dl-faint)}

.dl-monitor{border-radius:20px;background:var(--dl-surface);border:1px solid var(--dl-line);box-shadow:var(--dl-shadow);overflow:hidden}
.dl-preview{position:relative;aspect-ratio:16/9;background:#05070c}
.dl-preview iframe{position:absolute;inset:0;width:100%;height:100%;border:0}
.dl-preview:fullscreen{aspect-ratio:auto;width:100vw;height:100vh;background:#000}
.dl-room .dl-fullscreen{position:absolute;right:12px;top:12px;display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:999px;font-size:12px;font-weight:600;
  color:#fff;background:rgba(10,14,24,.6);border-color:rgba(255,255,255,.18);backdrop-filter:blur(6px);opacity:.75}
.dl-room .dl-fullscreen:hover:not(:disabled){opacity:1;background:rgba(10,14,24,.8)}
.dl-preview:fullscreen .dl-fullscreen,.dl-preview:fullscreen .dl-preview-tag{display:none}
.dl-preview-tag{position:absolute;left:12px;top:12px;display:inline-flex;align-items:center;gap:7px;font-size:11px;font-weight:600;padding:4px 10px;border-radius:999px;color:#fff;background:rgba(10,14,24,.6);backdrop-filter:blur(6px);pointer-events:none}
.dl-preview-tag i{width:6px;height:6px;border-radius:50%;background:var(--dl-faint)}
.dl-preview-live i{background:#ff4d6d;animation:dl-rec 1.6s ease-out infinite}
.dl-monitor-bar{padding:12px 16px;border-top:1px solid var(--dl-line)}
.dl-obs{display:flex;align-items:center;gap:10px;min-width:0}
/* 预览旁唯一可控舞台入口：按钮 + 单条状态文案（关窗/连接中/已连接/失败各显示当前状态） */
.dl-stage-entry{display:inline-flex;align-items:center;gap:8px;min-width:0}
.dl-stage-entry button{white-space:nowrap}
.dl-stage-status{font-size:12px;font-style:normal;color:var(--dl-dim);min-width:0}
.dl-stage-status.dl-stage-connected{color:var(--dl-ok,#2a8f6d)}
.dl-stage-status.dl-stage-connecting,.dl-stage-status.dl-stage-opening{color:var(--dl-warn,#b9822b)}
.dl-stage-status.dl-stage-failed{color:var(--dl-bad,#b3423f)}
.dl-obs code{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:12px var(--dl-mono);color:var(--dl-dim);padding:8px 12px;border-radius:10px;background:var(--dl-sunken);cursor:pointer}
.dl-skins{display:grid;grid-template-columns:auto 1fr;align-items:center;gap:12px 14px;padding:4px 16px 16px}
.dl-skin-list{display:flex;flex-wrap:wrap;gap:10px}
.dl-room button.dl-skin{display:flex;flex-direction:column;align-items:flex-start;gap:6px;padding:6px 6px 8px;border-radius:14px;background:var(--dl-sunken)}
.dl-skin-img{display:block;width:150px;aspect-ratio:16/9;border-radius:9px;object-fit:cover}
.dl-skin-blank{background:linear-gradient(135deg,#2a3350,#3a2f4f)}
.dl-skin b{font-size:12px;font-weight:600;padding:0 4px}
.dl-skin small{font-size:10px;color:var(--dl-faint);padding:0 4px;margin-top:-4px}
.dl-room button.dl-skin.dl-on{border-color:var(--dl-blue);box-shadow:0 0 0 1px var(--dl-blue)}
.dl-skin.dl-on b{color:var(--dl-blue)}

.dl-dock{border-radius:20px;background:var(--dl-surface);border:1px solid var(--dl-line);box-shadow:var(--dl-shadow)}
.dl-tabs{display:flex;align-items:center;gap:4px;padding:10px 12px 0}
.dl-room .dl-tabs button{border:0;background:transparent;color:var(--dl-dim);font-weight:600;border-radius:10px 10px 0 0;padding:9px 14px}
.dl-room .dl-tabs button.dl-on{color:var(--dl-text);background:var(--dl-surface-2);box-shadow:inset 0 -2px 0 var(--dl-blue)}
.dl-tabs .dl-meta{margin-left:auto;padding-right:6px}
.dl-dock-body{padding:14px 16px 16px;border-top:1px solid var(--dl-line)}
.dl-row{display:flex;gap:10px;align-items:center}
.dl-sim{display:grid;grid-template-columns:auto 1fr;gap:10px 14px;align-items:center;margin-top:14px}
.dl-sim>span{font-size:12px;color:var(--dl-faint)}
.dl-sim-gift .dl-row{flex-wrap:wrap}
.dl-sim-gift label,.dl-sim-gift p{font-size:12px;color:var(--dl-faint)}
.dl-sim-gift p{margin:6px 0 0}
.dl-sim-gift input{min-width:100px}
.dl-chips{display:flex;flex-wrap:wrap;gap:8px}
.dl-chips button{font-size:12px !important;padding:6px 13px !important;border-radius:999px !important}
.dl-room .dl-chips button.dl-on{border-color:var(--dl-blue);color:var(--dl-blue)}
.dl-room .dl-chips .dl-chip-gift{color:light-dark(#9a6200,#ffe1a6);border-color:rgba(255,190,80,.45);background:rgba(255,198,92,.1)}
.dl-room .dl-chips .dl-chip-big{color:#2a1b02;font-weight:700;border-color:transparent;background:linear-gradient(90deg,#ffe1a6,#ffb547)}
.dl-room .dl-chips .dl-chip-sc{color:#fff;font-weight:700;border-color:transparent;background:var(--sc)}
.dl-room .dl-chips .dl-chip-guard{color:#fff;border-color:transparent;background:linear-gradient(90deg,#3d8bff,#a58bff)}
.dl-sc-blue{--sc:#2a7bd8}.dl-sc-cyan{--sc:#19a8bd}.dl-sc-yellow{--sc:#d39a17}.dl-sc-pink{--sc:#e0609f}.dl-sc-orange{--sc:#ef7a2a}.dl-sc-red{--sc:#e0393f}

/* 右栏：直播间，像观众看到的弹幕栏 */
.dl-side{display:flex;flex-direction:column;min-height:0;border-radius:20px;background:var(--dl-surface);border:1px solid var(--dl-line);box-shadow:var(--dl-shadow);overflow:hidden}
.dl-side-head{padding:14px 16px 12px;border-bottom:1px solid var(--dl-line)}
.dl-query-card{padding:14px 16px;border-top:1px solid var(--dl-line);font-family:system-ui,-apple-system,"PingFang SC",sans-serif;font-size:13px;color:var(--dl-dim)}
.dl-query-card h3{margin:0 0 8px;font-size:13px;font-weight:600;color:var(--dl-text)}
.dl-query-result p{margin:0 0 6px;line-height:1.5}
.dl-query-status{font-weight:600;color:var(--dl-text)}
.dl-query-sources{display:flex;flex-direction:column;gap:8px;margin:8px 0;padding:0;list-style:none}
.dl-query-sources li{display:flex;flex-direction:column;gap:2px;overflow-wrap:anywhere}
.dl-query-sources a{color:var(--dl-blue);text-decoration:underline}
.dl-query-sources span{font-size:11px;line-height:1.5;color:var(--dl-faint)}
.dl-query-settings{font-family:system-ui,-apple-system,"PingFang SC",sans-serif}.dl-query-settings h3{margin:4px 0;color:var(--dl-text)}
.dl-session-context .dl-row{flex-wrap:wrap;align-items:flex-start}
.dl-session-context .dl-row input:not([type="checkbox"]){flex:1;min-width:180px}
.dl-session-context .dl-check{flex:none;margin:0}
.dl-session-context fieldset legend{padding:4px 0}
.dl-now{display:flex;align-items:center;gap:9px;font-size:14px}
.dl-stats{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-top:12px}
.dl-stats div{padding:8px 4px;border-radius:12px;background:var(--dl-sunken);text-align:center}
.dl-stats b{display:block;font-size:17px;font-weight:750;font-family:var(--dl-mono)}
.dl-stats span{font-size:10px;color:var(--dl-faint)}
.dl-stats .dl-hot b{color:var(--dl-gold)}
.dl-feed{flex:1;min-height:260px;overflow:auto;display:flex;flex-direction:column;gap:10px;padding:14px 14px 10px}
.dl-feed::-webkit-scrollbar{width:6px}.dl-feed::-webkit-scrollbar-thumb{background:var(--dl-line);border-radius:3px}
.dl-feed-empty{align-items:center;justify-content:center;text-align:center}
.dl-feed-empty p{margin:0;font-size:12px;color:var(--dl-faint);max-width:220px;line-height:1.6}
.dl-empty-art{width:150px;opacity:.9}
.dl-feed-row{display:flex;gap:9px;align-items:flex-start;font-size:13px;line-height:1.5;animation:dl-row-in .3s ease-out}
@keyframes dl-row-in{from{opacity:0;transform:translateY(6px)}}
.dl-feed-avatar{flex:none;display:grid;place-items:center;width:28px;height:28px;border-radius:50%;font-size:12px;font-weight:700;color:#fff;
  background:linear-gradient(135deg,hsl(var(--h,200) 70% 62%),hsl(calc(var(--h,200) + 40) 70% 55%))}
.dl-her-avatar{background:linear-gradient(135deg,var(--dl-blue),var(--dl-pink))}
.dl-feed-main{display:flex;flex-direction:column;align-items:flex-start;min-width:0;flex:1}
.dl-feed-name{display:flex;align-items:center;gap:7px;font-size:11px;color:var(--dl-faint);max-width:100%;white-space:nowrap;overflow:hidden}
.dl-feed-name em{font-style:normal;font-size:10px;font-weight:700;padding:0 7px;border-radius:999px;color:#fff;background:var(--dl-blue)}
.dl-feed-name em.dl-feed-origin{color:var(--dl-faint);background:transparent;border:1px solid var(--dl-line);padding:0 5px}
.dl-feed-name b{color:var(--dl-gold);font-family:var(--dl-mono)}
.dl-feed-text{max-width:100%;box-sizing:border-box;padding:6px 11px;border-radius:4px 14px 14px 14px;background:var(--dl-surface-2);word-break:break-word}
.dl-k-her{flex-direction:row-reverse}
.dl-k-her .dl-feed-main{align-items:flex-end}
.dl-k-her .dl-feed-text{border-radius:14px 4px 14px 14px;color:#06121f;background:linear-gradient(120deg,#9fd5ff,#ffc4da)}
.dl-k-gift .dl-feed-text,.dl-k-membership .dl-feed-text{color:light-dark(#8a5800,#ffe1a6);background:rgba(255,198,92,.16)}
.dl-k-superchat .dl-feed-text{color:#fff;background:var(--sc,#2a7bd8)}
.dl-k-follow .dl-feed-text{color:light-dark(#c8457a,#ffc4da);background:rgba(255,143,182,.12)}
.dl-focus .dl-feed-text{box-shadow:0 0 0 2px var(--dl-blue)}
.dl-links{display:flex;gap:16px;padding:10px 16px 14px;border-top:1px solid var(--dl-line)}
.dl-room .dl-link{background:none;border:none;color:var(--dl-blue);padding:2px 0;font-size:12px}

/* 设置在直播插件内使用同样的侧栏和内容区域。 */
.dl-drawer{display:flex;flex-direction:column;gap:14px;min-width:0}
.dl-settings-group{scroll-margin-block-start:18px;overflow-wrap:anywhere}
.dl-settings-group h3{margin:0;font-size:16px}
.dl-settings-group h4{margin:0;font-size:14px}
.dl-settings-group .dl-row{flex-wrap:wrap}
.dl-field{display:flex;flex-direction:column;gap:7px;margin-top:10px;min-width:0}
.dl-operations nav,.dl-workbench .dl-row{display:flex;flex-wrap:wrap;gap:8px}
.dl-operations fieldset{min-width:0}
.dl-field label{font-size:12px;color:var(--dl-dim);display:flex;align-items:center;gap:8px}
.dl-voice-fields{border:0;padding:0;margin:0;min-width:0}
.dl-voice .dl-field > label{align-items:stretch;flex-direction:column}
.dl-voice .dl-field > label > input,.dl-voice .dl-field > label > select,.dl-voice .dl-field > label > textarea{box-sizing:border-box;width:100%;min-width:0}
.dl-voice .dl-row{flex-wrap:wrap}
.dl-public-chat{min-width:0;max-width:100%}
.dl-public-chat img{display:block;width:min(256px,100%);height:auto}
.dl-public-chat .dl-row{flex-wrap:wrap}
.dl-public-chat input:not([type="checkbox"]),.dl-public-chat textarea,.dl-public-chat select{box-sizing:border-box;min-width:0;max-width:100%}
.dl-public-chat p,.dl-public-chat h4,.dl-public-chat dt,.dl-public-chat dd{min-width:0;overflow-wrap:anywhere}
.dl-room :focus-visible{outline:2px solid var(--dl-accent, #3fa3ff);outline-offset:2px}
.dl-check{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dl-dim);margin:8px 0 2px}
.dl-check input{flex:none}
.dl-room-control .dl-check{flex:1 1 210px}
.dl-room-control > .dl-check{flex:0 0 auto}
.dl-room-control .dl-check input{flex:none}
.dl-tag{font-size:11px;padding:1px 8px;border-radius:999px;border:1px solid var(--dl-line);color:var(--dl-faint)}
.dl-ok-tag{color:light-dark(#1f9e68,#5fe0a8);border-color:rgba(95,224,168,.45)}
.dl-hint{margin:0;font-size:12px;color:var(--dl-faint);line-height:1.6}
.dl-error{margin:6px 0 0;font-size:12px;color:light-dark(#d43a4f,#ffb4b4)}
.dl-banner{margin:0;padding:10px 14px;border-radius:12px;background:rgba(255,90,120,.1);border:1px solid rgba(255,120,140,.35)}
/* Console layout follows the space available inside the Harness panel. */
.dl-navigation{box-sizing:border-box;display:flex;align-items:center;gap:8px;max-width:1240px;margin:0 auto;padding:12px 20px 0;min-height:66px;overflow-x:auto}
.dl-room .dl-navigation button{border-color:transparent;background:transparent;color:var(--dl-dim);font-weight:650}
.dl-room .dl-navigation button[aria-pressed="true"],.dl-room .dl-operations-nav button[aria-pressed="true"],.dl-room .dl-catalog-list button[aria-pressed="true"]{color:light-dark(#145aaf,#a8d4ff);background:light-dark(#e6f1ff,#193c61);border-color:light-dark(#bad7fb,#396c9d)}
.dl-preparation-card,.dl-room-control,.dl-editor-card,.dl-operations-nav{box-sizing:border-box;border:1px solid var(--dl-line);border-radius:18px;background:var(--dl-surface);box-shadow:var(--dl-shadow);padding:18px}
.dl-preparation-card{display:flex;flex-direction:column;gap:12px}
.dl-workbench h2,.dl-room-control h2,.dl-editor-card h2,.dl-operations-nav h2,.dl-side-title{margin:0;font-size:16px}
.dl-rehearsal{min-width:0}
.dl-rehearsal h2{font-size:16px;margin:0 0 8px}
.dl-rehearsal-row{flex-wrap:wrap}
.dl-rehearsal-row input{flex:1 1 200px;min-width:0}
.dl-rehearsal audio{max-width:100%}
.dl-workbench{display:flex;flex-direction:column;gap:9px;min-width:0}
.dl-workbench p,.dl-workbench details p{margin:4px 0;overflow-wrap:anywhere}
.dl-workbench-actions,.dl-editor-card .dl-row{flex-wrap:wrap}
.dl-workbench details{color:var(--dl-dim);font-size:13px}
/* DEC-006 四段自检状态条：桌面横排四列，窄屏折成两列/一列；状态、原因和动作放同一段。 */
.dl-checkline{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}
.dl-seg{display:flex;flex-direction:column;gap:6px;min-width:0;padding:10px 12px;border-radius:12px;background:var(--dl-sunken)}
.dl-seg-name{font-size:12px;color:var(--dl-dim)}
.dl-seg strong{font-size:14px;font-weight:700}
.dl-seg p{margin:0}
.dl-seg .dl-row{flex-wrap:wrap;gap:6px}
.dl-seg .dl-row button{font-size:12px;padding:6px 10px}
.dl-seg-link{font-size:12px;color:var(--dl-blue);white-space:nowrap}
@container (max-width:760px){.dl-checkline{grid-template-columns:repeat(2,minmax(0,1fr))}}
@container (max-width:480px){.dl-checkline{grid-template-columns:minmax(0,1fr)}}
.dl-status-row,.dl-version-row{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.dl-status-row>div,.dl-version-row>div{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border-radius:12px;background:var(--dl-sunken)}
.dl-status-row span,.dl-version-row span{font-size:12px;color:var(--dl-dim)}
.dl-room-control{margin:0;gap:9px}
.dl-room-heading,.dl-room-status{display:flex;align-items:center;flex-wrap:wrap;gap:6px 16px}
.dl-room-heading{justify-content:space-between}
.dl-room-fields{display:grid;grid-template-columns:minmax(170px,220px) minmax(0,1fr);gap:12px}
.dl-room-field{display:grid;align-content:start;gap:6px;min-width:0}
.dl-room-control select{flex:none;width:100%}
.dl-room-control .dl-hint{color:var(--dl-dim)}
@container (max-width:600px){.dl-room-fields{grid-template-columns:minmax(0,1fr)}}
.dl-operations,.dl-drawer-wrap{height:calc(100% - 66px);overflow:auto;box-sizing:border-box;max-width:1240px;margin:0 auto;padding:18px 20px 32px;display:grid;grid-template-columns:200px minmax(0,1fr);gap:16px;align-items:start;align-content:start}
.dl-operations-nav{display:flex;flex-direction:column;gap:6px}
.dl-drawer-wrap .dl-operations-nav{position:sticky;top:0}
.dl-room .dl-operations-nav button,.dl-room .dl-catalog-list button{text-align:left;white-space:normal}
.dl-operations-content,.dl-editor-card,.dl-catalog-grid,.dl-product-editor{min-width:0}
.dl-editor-card{display:flex;flex-direction:column;gap:14px}
.dl-editor-card p{margin:0;overflow-wrap:anywhere}
.dl-editor-card .dl-hint,.dl-workbench .dl-hint{color:var(--dl-dim)}
.dl-editor-card label,.dl-voice-library label{display:flex;flex-direction:column;align-items:stretch;gap:6px;color:var(--dl-dim);font-size:13px}
.dl-editor-card input:not([type="checkbox"]),.dl-editor-card textarea,.dl-editor-card select{box-sizing:border-box;width:100%;min-width:0}
.dl-editor-card textarea{min-height:150px;font:inherit}
.dl-operations-content textarea[aria-label="下一场开场白"]{min-height:72px}
.dl-settings-group[hidden]{display:none}
.dl-settings-group{gap:10px}
.dl-settings-group label:has(> input[type="checkbox"]){flex-direction:row;align-items:center;gap:8px;min-height:28px;width:fit-content;max-width:100%}
.dl-settings-group input[type="checkbox"]{appearance:auto;width:16px;height:16px;min-width:16px;max-width:16px;flex:none;margin:0}
.dl-settings-group button{width:auto;align-self:flex-start}
.dl-settings-group h3,.dl-settings-group h4{margin:0}
.dl-settings-group .dl-field{margin-top:6px}
.dl-settings-group .dl-session-context .dl-row input:not([type="checkbox"]){width:auto;flex:1 1 180px;min-width:0}
.dl-settings-group .dl-voice-fields > button{margin-top:6px}
.dl-editor-heading{display:flex;justify-content:space-between;align-items:start;gap:12px}
.dl-catalog-grid{display:grid;grid-template-columns:minmax(130px,200px) minmax(0,1fr);gap:16px}
.dl-catalog-list,.dl-product-editor,.dl-voice-library{display:flex;flex-direction:column;gap:10px}
.dl-product-editor{border:0;padding:0;margin:0}
.dl-product-editor legend{font-weight:700;margin-bottom:8px}
.dl-voice-library h2,.dl-voice-library h3{margin:0}
.dl-voice-library audio{max-width:100%}
.dl-voice-recording{padding:14px;border:1px solid var(--dl-line);border-radius:10px}.dl-voice-recording p{margin:8px 0}.dl-voice-recording blockquote{margin:10px 0;padding:10px 12px;background:var(--dl-bg);border-left:3px solid var(--dl-accent, #3fa3ff);line-height:1.7}
.dl-room .dl-primary{background:#2376cc;box-shadow:none}
.dl-room .dl-primary:hover:not(:disabled){background:#1764b3}
.dl-side-title{padding:16px 16px 0}
.dl-side .dl-dock{border:0;border-radius:0;box-shadow:none}
.dl-side .dl-tabs{flex-wrap:wrap}
.dl-obs{flex-wrap:wrap}
.dl-room .dl-manage-voice{margin:4px 16px 12px}
@container (max-width:760px){.dl-operations,.dl-drawer-wrap{grid-template-columns:minmax(0,1fr)}.dl-drawer-wrap .dl-operations-nav{position:static}.dl-operations-nav{flex-direction:row;flex-wrap:wrap}.dl-operations-nav h2{width:100%}.dl-catalog-grid{grid-template-columns:1fr}.dl-catalog-list{flex-direction:row;flex-wrap:wrap}}
@container (max-width:480px){.dl-page,.dl-operations,.dl-drawer-wrap{padding-left:12px;padding-right:12px}.dl-navigation{padding-left:12px;padding-right:12px}.dl-editor-heading{flex-wrap:wrap}.dl-obs code{flex-basis:100%}.dl-tabs .dl-meta{width:100%;margin:0}.dl-pace{grid-template-columns:1fr}}

`;
