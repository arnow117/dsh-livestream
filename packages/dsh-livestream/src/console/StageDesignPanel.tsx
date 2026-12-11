/**
 * 舞台设计编辑器（REQ-023 / FEAT-020）：运营后台「舞台与互动」里的三张编辑卡
 * （品牌文案 → 外观与素材 → 布局与本机音视频）加同一个保存区。
 *
 * 草稿留在本卡状态里：保存失败保留草稿；其他窗口先保存时提示冲突，读回最新版本后由主人决定再次提交。
 * 保存走 owner multipart 路由（design JSON + 槽替换文件），一次提交一个版本化快照；
 * 已打开的独立舞台和运营预览读回同一版本（舞台页通过 stage-design 事件就地更新）。
 * 素材在保存前先在浏览器里验证可解码性；本地预览用对象 URL 并及时释放。
 * 编辑器 iframe 静音呈现草稿；编辑目标分「布置控件」（默认，挂件/等待卡/PC 层）与「调整主画布」
 * （整组挪动缩放）两个显式模式，经消息通道同步到预览页，任意重叠位置都能准确区分编辑对象，
 * 可预览聊天/视频/游戏三种布局；保存提交期间与预览页同步锁住指针和键盘编辑，失败解锁保留草稿。
 * 正式舞台只读已保存设计。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ASSET_LIMITS, ASSET_SLOTS, DEFAULT_CALLOUT_TEMPLATE, SLOT_ACCEPT, assetLimitOf, sameRect, DESIGN_WIDGETS, parseRect,
  characterSlotOf, designInstanceKey, type DesignMode, type DesignWidget,
  subtitleOverlapRatio, CALLOUT_PLACEHOLDER, type AssetSlot, type AssetType, type StageBrandTexts,
  type StageDesignLayout, type StageDesignSnapshot, type StageDesignView, type StageLook, type SlotIntent, type SlotDefault,
} from '../shared/stageDesign';

type SlotDraft = 'keep' | 'clear' | File;

/** 编辑目标：widgets=布置控件（默认），main=调整主画布（与舞台页 designEdit 的 DesignEditTarget 同形） */
type EditTarget = 'widgets' | 'main';

interface Draft {
  look: StageLook;
  brand: StageBrandTexts;
  slots: Record<AssetSlot, SlotDraft>;
  layout: StageDesignLayout;
}

const SLOT_NAMES: Record<AssetSlot, string> = {
  background: '背景',
  waitingCover: '等待封面',
  idle: '待机素材',
  speaking: '说话素材',
};
const SLOT_HINTS: Record<AssetSlot, string> = {
  background: '直播和等待画面共用的背景（PNG、JPEG、WebP、GIF，≤ 4 MiB）',
  waitingCover: '等待画面整幅封面（PNG、JPEG、WebP、GIF，≤ 4 MiB）',
  idle: '平时显示的图片或静音片段（另收 WebM、MP4，≤ 8 MiB）',
  speaking: '发言期间显示的素材；没配就继续用待机素材',
};

const draftOf = (design: StageDesignSnapshot): Draft => ({
  look: design.look,
  brand: { ...design.brand },
  slots: { background: 'keep', waitingCover: 'keep', idle: 'keep', speaking: 'keep' },
  layout: structuredClone(design.layout),
});

const isDirty = (draft: Draft, design: StageDesignSnapshot): boolean =>
  draft.look !== design.look
  || Object.keys(draft.brand).some((key) => draft.brand[key as keyof StageBrandTexts] !== design.brand[key as keyof StageBrandTexts])
  || Object.values(draft.slots).some((slot) => slot !== 'keep')
  || !sameRect(draft.layout.main, design.layout.main) || !sameRect(draft.layout.pc, design.layout.pc)
  || draft.layout.pcEnabled !== design.layout.pcEnabled
  || JSON.stringify(draft.layout.widgets ?? {}) !== JSON.stringify(design.layout.widgets ?? {})
  || JSON.stringify(draft.layout.instances ?? {}) !== JSON.stringify(design.layout.instances ?? {});

/** 槽的描述文字：已保存的资产类型或「默认」 */
function slotLabel(design: StageDesignSnapshot, slot: AssetSlot, draft: SlotDraft): string {
  const ref = design.assets[slot];
  const base = ref ? `已自定义（${ref.type}）` : '默认';
  if (draft === 'keep') return base;
  if (draft === 'clear') return '将恢复默认';
  return `将替换为 ${draft.name}`;
}

const TYPE_BY_EXTENSION: Record<string, AssetType> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  webm: 'video/webm', mp4: 'video/mp4',
};

function formatSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MiB` : `${Math.round(bytes / 1024)} KiB`;
}

type PreviewMedia = { url: string; type: AssetType; label: string };

function stageResource(stageUrl: string, path: string, extra?: string): string {
  try {
    const base = new URL(stageUrl);
    const url = new URL(path, base.origin);
    url.searchParams.set('token', base.searchParams.get('token') ?? '');
    if (extra) url.searchParams.set('r', extra);
    return url.href;
  } catch { return ''; }
}

function SlotPreview({ slot, media, fallback, stageUrl, look, name }: {
  slot: AssetSlot; media?: PreviewMedia; fallback?: SlotDefault; stageUrl: string; look: StageLook; name: string;
}) {
  const [failed, setFailed] = useState(false);
  const url = media?.url || (fallback?.kind === 'media'
    ? stageResource(stageUrl, `/${fallback.packKind}/${encodeURIComponent(fallback.packId)}/${encodeURIComponent(fallback.file)}`) : '');
  const type = media?.type ?? (fallback?.kind === 'media' ? fallback.type : undefined);
  useEffect(() => setFailed(false), [url]);
  if (slot === 'background' && !media && stageUrl) {
    return <iframe className="dl-slot-preview dl-slot-background" title="默认背景预览（静音）"
      src={`${stageUrl}&preview=1&slotBackground=1&look=${look}`} />;
  }
  if (failed) return <p role="status" className="dl-error">素材加载失败，舞台会回退默认效果</p>;
  if (url && type) return type.startsWith('video/')
    ? <video className="dl-slot-preview" src={url} autoPlay loop muted playsInline controls aria-label={`${SLOT_NAMES[slot]}预览`} onError={() => setFailed(true)} />
    : <img className="dl-slot-preview" src={url} alt={`${SLOT_NAMES[slot]}预览`} onError={() => setFailed(true)} />;
  if (fallback?.kind === 'plain' && (slot === 'idle' || slot === 'speaking')) {
    return <div className={`dl-slot-plain${slot === 'speaking' ? ' dl-slot-plain-speaking' : ''}`} aria-label={fallback.label}>{[...name][0] ?? '她'}</div>;
  }
  return <div className="dl-slot-empty">{fallback?.label ?? '默认效果暂不可用'}</div>;
}

export function StageDesignPanel({ view, stageUrl, onSaved }: { view: StageDesignView; stageUrl: string; onSaved: (view: StageDesignView) => void }) {
  const { design } = view;
  const [draft, setDraft] = useState<Draft>(() => draftOf(design));
  /** 保存后再有新版本（别的窗口保存）时草稿不动，只提示冲突 */
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [message, setMessage] = useState('');
  const [slotErrors, setSlotErrors] = useState<Partial<Record<AssetSlot, string>>>({});
  const [scene, setScene] = useState<'waiting' | 'live'>('waiting');
  /** 仅编辑器预览的布局模式（正式舞台按实际事件切换）：分别编辑聊天/视频/游戏布局里的挂件位置 */
  const [mode, setMode] = useState<DesignMode>('chat');
  /** 编辑目标（REQ-023）：布置控件（默认，主画布不参与指针）↔ 调整主画布（满幅整组挪动缩放）；
   *  经 postMessage 同步到预览页，控件与主画布在任意重叠位置都准确区分，不靠把手摆位或层级。 */
  const [editTarget, setEditTarget] = useState<EditTarget>('widgets');
  const [conflict, setConflict] = useState<StageDesignView | null>(null);
  const previews = useRef(new Map<AssetSlot, string>());
  const mounted = useRef(true);
  const pendingFiles = useRef(new Map<AssetSlot, symbol>());
  const fileIds = useRef(new WeakMap<File, string>());

  const releasePreviews = () => {
    pendingFiles.current.clear();
    for (const url of previews.current.values()) URL.revokeObjectURL(url);
    previews.current.clear();
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      releasePreviews();
    };
  }, []);

  const setSlot = (slot: AssetSlot, next: SlotDraft) => {
    pendingFiles.current.delete(slot);
    const old = previews.current.get(slot);
    if (old) { URL.revokeObjectURL(old); previews.current.delete(slot); }
    setSlotErrors((errors) => ({ ...errors, [slot]: undefined }));
    setDraft((current) => ({ ...current, slots: { ...current.slots, [slot]: next } }));
  };

  const chooseFile = async (slot: AssetSlot, file: File | undefined) => {
    if (!file) return;
    const selection = Symbol();
    pendingFiles.current.set(slot, selection);
    const extension = /\.(png|jpe?g|webp|gif|webm|mp4)$/i.exec(file.name)?.[1]?.toLowerCase();
    const video = extension === 'webm' || extension === 'mp4';
    if (!extension) { setSlotErrors((e) => ({ ...e, [slot]: '只接受 PNG、JPEG、WebP、GIF（角色槽另收 WebM、MP4）' })); return; }
    const limit = video ? ASSET_LIMITS.videoBytes : ASSET_LIMITS.imageBytes;
    if (file.size > limit) { setSlotErrors((e) => ({ ...e, [slot]: `超过 ${formatSize(limit)} 上限（当前 ${formatSize(file.size)}）` })); return; }
    // 保存前先在浏览器里验证能真的解码；解不出来的素材不提交。校验用的临时对象 URL 用完即撤销
    const decodable = await (async () => {
      const probeUrl = URL.createObjectURL(file);
      try {
        if (video) {
          await new Promise<void>((resolve, reject) => {
            const video = document.createElement('video');
            video.preload = 'metadata';
            video.onloadedmetadata = () => resolve();
            video.onerror = () => reject(new Error('decode'));
            video.src = probeUrl;
          });
          return true;
        }
        const bitmap = await createImageBitmap(file);
        bitmap.close();
        return true;
      } catch { return false; } finally { URL.revokeObjectURL(probeUrl); }
    })();
    if (pendingFiles.current.get(slot) !== selection) return;
    if (!decodable) { setSlotErrors((e) => ({ ...e, [slot]: '浏览器解不了这个文件，请换一张（浏览器支持的）图片或片段' })); return; }
    fileIds.current.set(file, crypto.randomUUID());
    setSlot(slot, file);
    previews.current.set(slot, URL.createObjectURL(file));
  };

  /** 本次提交进行中：预览 iframe 的拖拽消息在此期间不落草稿（子页同样被锁） */
  const savingRef = useRef(false);

  const save = async () => {
    if (status === 'saving') return;
    setStatus('saving');
    savingRef.current = true;
    postDraftLock(true);
    setMessage('');
    try {
      const form = new FormData();
      const slots: Record<AssetSlot, SlotIntent> = {
        background: 'keep', waitingCover: 'keep', idle: 'keep', speaking: 'keep',
      };
      ASSET_SLOTS.forEach((slot) => {
        const value = draft.slots[slot];
        if (value === 'keep' || value === 'clear') slots[slot] = value;
        else { slots[slot] = { name: slot }; form.append(slot, value, value.name); }
      });
      form.append('design', new Blob([JSON.stringify({
        expectedRevision: design.revision, look: draft.look, brand: draft.brand, slots, layout: draft.layout,
      })], { type: 'application/json' }), 'design.json');
      const response = await fetch('/api/dsh-livestream/stage-design', { method: 'POST', body: form });
      const result = await response.json() as { ok: boolean; error?: string; stageDesign?: StageDesignView };
      if (!response.ok || !result.ok || !result.stageDesign) throw new Error(result.error || `保存失败（HTTP ${response.status}）`);
      onSaved(result.stageDesign);
      setDraft(draftOf(result.stageDesign.design));
      releasePreviews();
      setSlotErrors({});
      setStatus('saved');
      setMessage('已保存。打开着的舞台页和预览已就地更新。');
      savingRef.current = false;
      postDraftLock(false);
    } catch (error) {
      // 失败解锁并保留草稿（提交期间的编辑已被两侧拦下，草稿就是提交时的那份）
      savingRef.current = false;
      postDraftLock(false);
      setStatus('error');
      setMessage((error as Error).message);
    }
  };

  const reloadLatest = async (next: StageDesignView | null) => {
    const target = next ?? await (async () => {
      const response = await fetch('/api/dsh-livestream/stage-design');
      const result = await response.json() as { ok: boolean; stageDesign?: StageDesignView };
      return result.ok && result.stageDesign ? result.stageDesign : null;
    })();
    if (!target) return;
    onSaved(target);
    if (mounted.current) setMessage('已读取最新版本；草稿保留，核对后可再次保存。');
  };

  // 即时合成（REQ-023）：草稿经 postMessage 直达预览页（仅 preview 页接受），
  // 预览页的实际内容层（PC 位置、替换素材、品牌文案）随草稿变化；独立舞台只读已保存、不受影响。
  // 不广播、不写保存、无采集：blob 文件只在本页与预览页之间传递。
  const stageOrigin = useMemo(() => { try { return stageUrl ? new URL(stageUrl).origin : ''; } catch { return ''; } }, [stageUrl]);
  const draftFrameRef = useRef<HTMLIFrameElement | null>(null);
  // 保存开始/结束与预览 iframe 同步编辑锁：提交期间指针和键盘编辑都停，失败解锁保留草稿
  const postDraftLock = useCallback((locked: boolean) => {
    if (!stageOrigin) return;
    draftFrameRef.current?.contentWindow?.postMessage({ type: 'dsh-stage-draft-lock', locked }, stageOrigin);
  }, [stageOrigin]);
  // 编辑目标切换（布置控件 ↔ 调整主画布）同步到预览页；iframe 重载后重发当前选择
  const postEditTarget = useCallback(() => {
    if (!stageOrigin) return;
    draftFrameRef.current?.contentWindow?.postMessage({ type: 'dsh-stage-edit-target', target: editTarget }, stageOrigin);
  }, [stageOrigin, editTarget]);
  const postEditTargetRef = useRef(postEditTarget);
  postEditTargetRef.current = postEditTarget;
  useEffect(() => { postEditTargetRef.current(); }, [editTarget]);
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (!stageOrigin || event.origin !== stageOrigin || event.source !== draftFrameRef.current?.contentWindow) return;
      const data = event.data;
      if (!data || data.type !== 'dsh-stage-layout-edit' || typeof data.target !== 'string') return;
      const rect = parseRect(data.rect), base = parseRect(data.base);
      if (!rect || !base) return;
      if (savingRef.current) return; // 提交期间的拖拽消息不落草稿（回执不能被覆盖）
      if (data.target === 'pc') {
        setDraft((current) => current.layout.pcEnabled ? { ...current, layout: { ...current.layout, pc: rect } } : current);
      } else if (data.target === 'main') {
        setDraft((current) => ({ ...current, layout: { ...current.layout, main: rect } }));
      } else if (DESIGN_WIDGETS.includes(data.target as DesignWidget)) {
        const target = data.target as DesignWidget;
        // 模板挂件按 模板|模式|实例 区分覆盖值（同类多挂件、切布局互不覆盖）；waiting/notice 仍走类型键
        const raw = data.instance as { template?: unknown; mode?: unknown; key?: unknown } | undefined;
        const template = typeof raw?.template === 'string' && /^[\w-]{1,64}$/.test(raw.template) ? raw.template : null;
        const mode = raw?.mode === 'chat' || raw?.mode === 'video' || raw?.mode === 'game' ? raw.mode : null;
        const key = typeof raw?.key === 'string' && /^[\w-]{1,80}$/.test(raw.key) ? raw.key : null;
        if (template && mode && key) {
          const instanceKey = designInstanceKey(template, mode, key);
          setDraft((current) => ({ ...current, layout: { ...current.layout, instances: { ...current.layout.instances, [instanceKey]: { rect, base } } } }));
        } else {
          setDraft((current) => ({ ...current, layout: { ...current.layout, widgets: { ...current.layout.widgets, [target]: { rect, base } } } }));
        }
      }
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [stageOrigin]);
  const lastPostedDraft = useRef('');
  const postDraft = () => {
    if (!stageOrigin) return;
    const assets: Record<AssetSlot, { id: string; type: AssetType } | null> = {
      background: null, waitingCover: null, idle: null, speaking: null,
    };
    const files: Record<string, File> = {};
    for (const slot of ASSET_SLOTS) {
      const value = draft.slots[slot];
      if (value instanceof File) {
        const type = TYPE_BY_EXTENSION[value.name.split('.').pop()?.toLowerCase() ?? ''];
        if (!type) return; // 未识别类型的草稿不推送（chooseFile 已拦截，双保险）
        const id = `draft-${slot}-${fileIds.current.get(value)}`;
        assets[slot] = { id, type };
        files[id] = value;
      } else if (value === 'keep') {
        assets[slot] = design.assets[slot];
      }
    }
    const message = {
      type: 'dsh-stage-preview-draft',
      draft: { version: 1 as const, revision: design.revision, look: draft.look, brand: draft.brand, assets, layout: draft.layout },
      files,
      // 随每条草稿重申编辑锁：即使专门的锁消息撞上 iframe 重载丢失，下一条草稿也会把锁补上
      locked: savingRef.current,
    };
    const payload = JSON.stringify(message, (_, v) => (v instanceof File ? `${v.name}:${v.size}:${v.lastModified}` : v));
    if (payload === lastPostedDraft.current) return; // 内容未变不重发（iframe 旧消息持续有效）
    lastPostedDraft.current = payload;
    draftFrameRef.current?.contentWindow?.postMessage(message, stageOrigin);
  };
  const postDraftRef = useRef(postDraft);
  postDraftRef.current = postDraft;
  // 草稿每次变化（或面板重渲染）后推送到编辑器预览 iframe；payload 去重避免无关渲染引起 URL 抖动
  useEffect(() => { postDraftRef.current(); });

  const overlap = useMemo(() => {
    // 默认字幕区（画布坐标 580,720,760,330 / 490,786,1170,256 两种模板布局）→ 归一化后检查重叠
    const subtitles = [
      { x: 580 / 1920, y: 720 / 1080, w: 760 / 1920, h: 330 / 1080 },
      { x: 490 / 1920, y: 786 / 1080, w: 1170 / 1920, h: 256 / 1080 },
    ];
    return subtitleOverlapRatio(draft.layout.pc, subtitles);
  }, [draft.layout.pc]);

  // 编辑器自己的预览 iframe：draft=1 声明接受草稿、draftOrigin 声明可信控制台源。
  // 控制台常驻预览（.dl-preview）与独立舞台不带这两个参数，只读已保存。
  // mode= 始终显式传递（含 chat）：编辑器按指定模式编辑，实时视频/游戏事件不得挟持编辑目标。
  const editorPreviewUrl = stageUrl
    ? `${stageUrl}&preview=1&draft=1&draftOrigin=${encodeURIComponent(window.location.origin)}&scene=${scene}&mode=${mode}`
    : '';
  const lock = status === 'saving';
  const dirty = isDirty(draft, design);
  // 状态优先级：保存中 > 有草稿改动（待保存） > 上一轮结果（已保存/错误） > 未修改
  const statusText = status === 'saving' ? '保存中'
    : dirty ? '待保存'
    : status === 'saved' ? '已保存'
    : status === 'error' ? '错误'
    : '未修改';
  const hasConflict = !!conflict || /已被修改|刷新/.test(message);

  return (
    <section className="dl-stage-design" aria-labelledby="stage-design-title">
      <h2 id="stage-design-title">舞台设计</h2>
      <p className="dl-hint">改本机舞台的品牌、素材和布局。保存后开着的独立舞台和这里的预览就地更新；真实开播标题、基础人设和声音仍在原入口设置。</p>

      <fieldset className="dl-stage-card" disabled={lock}>
        <legend>品牌文案</legend>
        <label>显示名（字幕默认名、点名别名、等待画面和直播台标题都用它，≤ 32 字）
          <input maxLength={32} value={draft.brand.displayName} placeholder={view.defaults.displayName}
            onChange={(e) => setDraft((c) => ({ ...c, brand: { ...c.brand, displayName: e.target.value } }))} />
        </label>
        <label>房间标题（默认「显示名的直播间」，≤ 80 字）
          <input maxLength={80} value={draft.brand.roomTitle} placeholder={view.defaults.roomTitle}
            onChange={(e) => setDraft((c) => ({ ...c, brand: { ...c.brand, roomTitle: e.target.value } }))} />
        </label>
        <label>等待标题（默认「{view.defaults.waitingTitle}」，≤ 80 字）
          <input maxLength={80} value={draft.brand.waitingTitle} placeholder={view.defaults.waitingTitle}
            onChange={(e) => setDraft((c) => ({ ...c, brand: { ...c.brand, waitingTitle: e.target.value } }))} />
        </label>
        <label>呼叫提示（默认「{view.defaults.callout}」，≤ 160 字；{'{name}'} 是显示名占位）
          <textarea rows={2} maxLength={160} value={draft.brand.callout} placeholder={DEFAULT_CALLOUT_TEMPLATE}
            onChange={(e) => setDraft((c) => ({ ...c, brand: { ...c.brand, callout: e.target.value } }))} />
        </label>
        <div className="dl-row">
          <button type="button" onClick={() => setDraft((c) => {
            const area = c.brand.callout;
            return { ...c, brand: { ...c.brand, callout: area + CALLOUT_PLACEHOLDER } };
          })}>插入显示名</button>
          <span className="dl-meta">在提示文字里插入当前显示名的占位；显示名以后改了，这里不用跟着改。</span>
        </div>
      </fieldset>

      <fieldset className="dl-stage-card" disabled={lock}>
        <legend>外观与素材</legend>
        <div className="dl-row" role="radiogroup" aria-label="舞台外观">
          {([['pack', '角色包'], ['plain', '简洁（无角色素材）']] as const).map(([value, label]) => (
            <label key={value} className="dl-check">
              <input type="radio" name="stage-look" checked={draft.look === value} onChange={() => setDraft((c) => ({ ...c, look: value }))} /> {label}
            </label>
          ))}
        </div>
        <p className="dl-hint">{draft.look === 'plain'
          ? '简洁外观用中性底色和占位，等待与直播画面不请求角色包里的鲸鱼图片和动画；自传素材照常显示。'
          : '角色包外观沿用当前角色素材；下面的槽位留空时按角色包默认显示。'}</p>
        {ASSET_SLOTS.map((slot) => (
          <div className="dl-stage-slot" key={slot}>
            <div className="dl-stage-slot-head">
              <b>{SLOT_NAMES[slot]}</b>
              <span className="dl-meta">{slotLabel(design, slot, draft.slots[slot])}</span>
              {draft.slots[slot] instanceof File && <span className="dl-meta">{formatSize((draft.slots[slot] as File).size)}</span>}
            </div>
            <div className="dl-row">
              <input type="file" accept={SLOT_ACCEPT[slot]} aria-label={`替换${SLOT_NAMES[slot]}`}
                onChange={(e) => { void chooseFile(slot, e.target.files?.[0]); e.target.value = ''; }} />
              <button type="button" disabled={draft.slots[slot] === 'clear' || (!design.assets[slot] && draft.slots[slot] === 'keep')} onClick={() => setSlot(slot, 'clear')}>恢复默认</button>
            </div>
            {(() => {
              const value = draft.slots[slot];
              const ref = value === 'keep' ? design.assets[slot] : null;
              const fileUrl = value instanceof File ? previews.current.get(slot) : undefined;
              const type = value instanceof File ? TYPE_BY_EXTENSION[value.name.split('.').pop()?.toLowerCase() ?? ''] : ref?.type;
              let media: PreviewMedia | undefined = fileUrl && type ? { url: fileUrl, type, label: '未保存草稿' }
                : ref && type ? { url: stageResource(stageUrl, `/stage-design-assets/${ref.id}`, String(design.revision)), type, label: '已保存替换' } : undefined;
              // 角色槽只要有自定义素材，空说话槽在舞台上跟随待机槽。
              const idleValue = draft.slots.idle;
              const idleRef = idleValue === 'keep' ? design.assets.idle : null;
              const idleUrl = idleValue instanceof File ? previews.current.get('idle') : undefined;
              const idleType = idleValue instanceof File ? TYPE_BY_EXTENSION[idleValue.name.split('.').pop()?.toLowerCase() ?? ''] : idleRef?.type;
              const idleMedia = (): PreviewMedia | undefined => idleUrl && idleType ? { url: idleUrl, type: idleType, label: '未保存草稿' }
                : idleRef && idleType ? { url: stageResource(stageUrl, `/stage-design-assets/${idleRef.id}`, String(design.revision)), type: idleType, label: '跟随待机素材' } : undefined;
              const followsIdle = slot === 'speaking' && !media && !!(idleUrl || idleRef);
              if (followsIdle && idleType) media = idleMedia();
              // 恢复默认后的参考预览：说话槽清空后舞台的实际素材选择与正式舞台共用 characterSlotOf——
              // 发言时没有说话素材就跟随「清空后」的待机槽（待机和说话都自定义、只清说话槽时，
              // 参考预览必须显示清除后仍会显示的自定义待机素材，而不是角色包默认）。
              let afterMedia: PreviewMedia | undefined;
              if (slot === 'speaking' && media && characterSlotOf({ ...design.assets, speaking: null }, true) === 'idle') {
                afterMedia = idleMedia();
              }
              const fallback = view.slotDefaults?.[draft.look]?.[slot];
              return <div className="dl-slot-previews">
                <div><span className="dl-meta">当前效果{followsIdle ? ' · 跟随待机素材' : ''}</span>
                  <SlotPreview slot={slot} media={media} fallback={fallback} stageUrl={stageUrl} look={draft.look} name={draft.brand.displayName || view.defaults.displayName} />
                  {!media && fallback && <span className="dl-meta">{fallback.label}</span>}
                </div>
                {media && <div><span className="dl-meta">恢复默认后{slot === 'speaking' && afterMedia ? '（说话槽继续跟随待机素材）' : ''}</span>
                  <SlotPreview slot={slot} media={afterMedia} fallback={fallback} stageUrl={stageUrl} look={draft.look} name={draft.brand.displayName || view.defaults.displayName} />
                  {afterMedia ? <span className="dl-meta">{afterMedia.label}</span> : fallback && <span className="dl-meta">{fallback.label}</span>}
                </div>}
              </div>;
            })()}
            <p className="dl-hint">{SLOT_HINTS[slot]}</p>
            {slotErrors[slot] && <p role="alert" className="dl-error">{slotErrors[slot]}</p>}
          </div>
        ))}
      </fieldset>

      <fieldset className="dl-stage-card" disabled={lock}>
        <legend>布局与本机音视频</legend>
        <label className="dl-check">
          <input type="checkbox" checked={draft.layout.pcEnabled} onChange={(e) => setDraft((c) => ({ ...c, layout: { ...c.layout, pcEnabled: e.target.checked } }))} />
          启用本机音视频层（独立舞台里由主播主动开启摄像头/麦克风）
        </label>
        <div className="dl-row">
          <button type="button" onClick={() => setDraft((c) => ({ ...c, layout: { ...c.layout, main: { x: 0, y: 0, w: 1, h: 1 } } }))}>重置主画布</button>
          <button type="button" onClick={() => setDraft((c) => ({ ...c, layout: { ...c.layout, widgets: {}, instances: {} } }))}>重置挂件布局</button>
          <button type="button" disabled={!draft.layout.pcEnabled} onClick={() => setDraft((c) => ({ ...c, layout: { ...c.layout, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 } } }))}>重置本机音视频</button>
          {overlap > 0.5 && <span role="alert" className="dl-error">本机音视频层和字幕区重叠较多，建议挪开或缩小。</span>}
        </div>
        <div className="dl-stage-preview">
          <div className="dl-stage-scene-toggle" role="radiogroup" aria-label="编辑目标">
            {([['widgets', '布置控件'], ['main', '调整主画布']] as const).map(([value, label]) => (
              <label key={value} className="dl-check">
                <input type="radio" name="stage-edit-target" checked={editTarget === value} onChange={() => setEditTarget(value)} /> {label}
              </label>
            ))}
          </div>
          <div className="dl-stage-scene-toggle" role="radiogroup" aria-label="预览画面">
            {([['waiting', '等待画面'], ['live', '直播画面']] as const).map(([value, label]) => (
              <label key={value} className="dl-check">
                <input type="radio" name="stage-scene" checked={scene === value} onChange={() => setScene(value)} /> {label}
              </label>
            ))}
          </div>
          {scene === 'live' && (
            <div className="dl-stage-scene-toggle" role="radiogroup" aria-label="布局模式（仅编辑器预览）">
              {([['chat', '聊天布局'], ['video', '视频布局'], ['game', '游戏布局']] as const).map(([value, label]) => (
                <label key={value} className="dl-check">
                  <input type="radio" name="stage-mode" checked={mode === value} onChange={() => setMode(value)} /> {label}
                </label>
              ))}
            </div>
          )}
          <div className="dl-stage-frame">
            {editorPreviewUrl && <iframe ref={draftFrameRef} style={lock ? { pointerEvents: 'none' } : undefined}
              onLoad={() => { lastPostedDraft.current = ''; postDraftRef.current(); postEditTargetRef.current(); }}
              src={editorPreviewUrl} title="舞台设计预览（静音）" />}
          </div>
          <p className="dl-hint">默认选中「布置控件」。拖动控件调整位置，拖右下角把手缩放。切到「调整主画布」后，满幅时先拖右下角把手缩小，再从主画布边界内按住拖动整组。也可点选后用方向键移动、Shift 加方向键缩放。主画布、挂件和本机音视频分别重置。切换等待和直播画面可分别编辑；聊天/视频/游戏布局按当前选择的模式编辑，正式舞台按实际播放切换。游戏布局里的游戏位按 OBS 约束固定（窗口画面由 OBS 抓窗口、钉在模板游戏框）；窗口游戏进行时主画布保持铺满。保存提交期间预览暂停拖动，失败会解锁并保留草稿。</p>
        </div>
      </fieldset>

      <div className="dl-stage-save">
        <span className={`dl-stage-state dl-stage-state-${status === 'saving' ? 'saving' : dirty ? 'dirty' : status || 'idle'}`}>{statusText}</span>
        <button className="dl-primary" disabled={lock || !dirty} onClick={() => void save()}>保存舞台设计</button>
        <button disabled={lock} onClick={() => { releasePreviews(); setDraft(draftOf(design)); setSlotErrors({}); setMessage('已恢复已保存设计。'); setStatus('idle'); }}>恢复已保存</button>
        <button disabled={lock} onClick={() => {
          releasePreviews();
          setDraft((c) => ({
            ...c,
            look: 'pack',
            brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
            slots: { background: 'clear', waitingCover: 'clear', idle: 'clear', speaking: 'clear' },
            layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: false },
          }));
        }}>套用默认</button>
        <span className="dl-meta">当前版本 v{design.revision}</span>
      </div>
      {message && (
        <p role="status" className={status === 'error' ? 'dl-error' : 'dl-hint'}>
          {message} {hasConflict && <button disabled={lock} onClick={() => { setConflict(null); void reloadLatest(conflict); }}>读取最新版本</button>}
        </p>
      )}
      {hasConflict && status === 'error' && <p className="dl-hint">别的窗口已保存新版本。读取最新版本后，未保存草稿会保留，由你决定再次提交。</p>}
    </section>
  );
}

export const STAGE_DESIGN_CSS = `
.dl-stage-design{display:flex;flex-direction:column;gap:14px;min-width:0}
.dl-stage-design h2{margin:0;font-size:16px}
.dl-stage-card{display:flex;flex-direction:column;gap:10px;margin:0;min-width:0;border:1px solid var(--dl-line);border-radius:14px;padding:14px}
.dl-stage-card legend{font-weight:700;padding:0 6px}
.dl-stage-card label{display:flex;flex-direction:column;gap:6px;color:var(--dl-dim);font-size:13px}
.dl-stage-card input:not([type="radio"]):not([type="checkbox"]):not([type="file"]),.dl-stage-card textarea{box-sizing:border-box;width:100%;min-width:0}
.dl-stage-card textarea{min-height:56px;font:inherit}
.dl-stage-rect{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;max-width:520px}
.dl-stage-rect label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--dl-dim)}
.dl-stage-rect input{width:100%;min-width:0;padding:8px 10px;border-radius:10px;border:1px solid var(--dl-line);background:var(--dl-sunken);color:var(--dl-text);font-size:13px}
.dl-stage-slot{display:flex;flex-direction:column;gap:6px;padding:10px 0;border-top:1px dashed var(--dl-line)}
.dl-stage-slot:first-of-type{border-top:0}
.dl-stage-slot-head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.dl-stage-slot-head b{font-size:13px}
.dl-stage-slot input[type="file"]{max-width:320px;font-size:12px}
.dl-slot-previews{display:flex;flex-wrap:wrap;gap:12px}
.dl-slot-previews>div{display:flex;flex-direction:column;gap:4px;min-width:0;max-width:100%}
.dl-slot-preview{display:block;width:220px;max-width:100%;height:124px;object-fit:contain;background:#111b2b;border:1px solid var(--dl-line);border-radius:8px}
.dl-slot-background{border:1px solid var(--dl-line)}
.dl-slot-empty{width:220px;max-width:100%;min-height:80px;display:grid;place-items:center;background:#182131;border-radius:8px;color:#ddd;font-size:12px}
.dl-slot-plain{width:84px;height:84px;display:grid;place-items:center;border-radius:50%;background:#3b4857;color:white;font-size:36px}
.dl-slot-plain-speaking{box-shadow:0 0 16px #74c5fa}
.dl-stage-preview{display:flex;flex-direction:column;gap:8px;margin-top:4px}
.dl-stage-scene-toggle{display:flex;gap:14px}
.dl-stage-frame{position:relative;aspect-ratio:16/9;border-radius:12px;overflow:hidden;background:#05070c;border:1px solid var(--dl-line)}
.dl-stage-frame iframe{position:absolute;inset:0;width:100%;height:100%;border:0;max-width:none}
.dl-stage-save{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dl-stage-state{font-size:12px;padding:3px 10px;border-radius:999px;border:1px solid var(--dl-line);color:var(--dl-dim)}
.dl-stage-state-dirty{color:light-dark(#9a6200,#ffe1a6);border-color:rgba(255,190,80,.45)}
.dl-stage-state-saving{color:var(--dl-blue);border-color:rgba(63,163,255,.5)}
.dl-stage-state-saved{color:light-dark(#1f9e68,#5fe0a8);border-color:rgba(95,224,168,.5)}
.dl-stage-state-error{color:light-dark(#d43a4f,#ffb4b4);border-color:rgba(255,120,140,.45)}
@container (max-width:480px){.dl-stage-rect{grid-template-columns:repeat(2,minmax(0,1fr))}}
`;
