/**
 * 舞台页：OBS 的浏览器源打开它（1920×1080 或模板写的尺寸）。按模板摆挂件、套主题变量、加载模板自己的 style.css。
 * 窗口和画布不一样大时整体缩放（控制台里的小预览也是这一页）。
 * REQ-023：主人的舞台设计再分成主画布区和本机音视频（PC）层——百分比坐标相对同一块舞台区域，
 * 主画布整组等比挪动缩放（模板排布不变），PC 视频独立适配、不裁切输入；都没改时和原来逐像素一致。
 */

import React, { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { arrange, designRegions, forcedEditorMode, widgetDesignOf, type Mode, type Slot } from './layout';
import type { WidgetType } from './protocol';
import type { StageState } from './store';
import { assetUrl, confirmManagedDom, connect, currentWatcherId, preview, registerLocalStageCommand, registerLocalStageInvalidate, subscribe, token, unlockAudio } from './store';
import { registerLocalStageDisconnect } from '../shared/localStage';
import { designAssetUrl, designOf, lookOf } from './layout';
import {
  PcLayer, bindLocalStageSession, clearStageSession, detachLocalStage, handleLocalStageCommand, invalidateLocalStageTrial,
  notifyTrialFailed, readStageSession, releaseLocalStageTracks, resumeLocalStageMonitor, storeStageSession, useLocalStageSnapshot,
} from './pcMedia';
import { DesignHandle, designEditing, useDesignDrag, useDesignEditTarget } from './designEdit';
import { DESIGN_WIDGETS, type DesignWidget, type WidgetDesign, type DesignRect } from '../shared/stageDesign';
import { Effects } from './effects';
import { AiLabel, Alerts, Board, Character, Chat, Game, Notice, Orders, Reply, Rice, Scene, SlotMedia, Status, Subtitle, SUBTITLE_LINGER_MS, Terminal, useLinger, useSceneOverlayShown, useStage, Video } from './widgets';

/**
 * 本机舞台控制会话（T002）： attach 一次性凭证（只来自 URL fragment，取出即清除、首次使用即消费）、
 * 命令执行注册、连接失效/pagehide 同步清空绑定与设备状态。会话状态放模块级（单舞台页实例），
 * 失效回调在模块求值期、启动 SSE 之前注册（见文件底部）——注册前断开也不得把打开凭证
 * 留到下次连接。预览页与嵌入 iframe 不参与。
 * 同窗口续接（reattach）：attach 发回的窗口会话凭证存本窗口 sessionStorage，切换角色/主题的
 * 整页重载和手动刷新、SSE 抖动重连后凭它续接同一绑定；宿主拒绝（绑定已换/已清）即焚，
 * 回「从直播台重新打开」路径。打开凭证仍是一次性：失效后不自动重试。
 */
// 模块级会话状态：凭证、attach 代次与已消费 watcher（单页单实例，与 pcMedia 同一约定）
const openTokenRef: { current: string | null } = { current: null };
const attachedFor: { current: string } = { current: '' };
const attachGen: { current: number } = { current: 0 };
/** 打开凭证失效后：本页实例不再自动用它 attach（主播重新打开）；会话续接不受此标记影响 */
let stageCredentialVoided = false;

// #ls 凭证的读取与清除前移到连接初始化（P2）：模块求值期即从 URL 取出并清掉 fragment——
// 首次断线回调返回时 fragment 必须已是清除态，不得等到 React 初始化。
// 同窗口会话凭证（reattach）也在求值期读出：优先用 #ls 的一次性凭证（重开窗口/入口导航重绑），
// 没有才用会话凭证（切换角色/主题、手动刷新后的同窗口续接）。
const stageSessionRef: { current: { bindingId: string; sessionToken: string } | null } = { current: null };
if (!preview && window.self === window.top) {
  const openTokenMatch = /^#ls=(.+)$/.exec(location.hash);
  history.replaceState(null, '', location.pathname + location.search);
  if (openTokenMatch && !stageCredentialVoided) openTokenRef.current = openTokenMatch[1];
  if (!openTokenRef.current) stageSessionRef.current = readStageSession();
}

function invalidateStageSession(): void {
  attachGen.current += 1;
  attachedFor.current = '';
  openTokenRef.current = null;
  stageCredentialVoided = true;
  // 会话凭证保留：连接失效可能是 SSE 抖动或整页重载，回来后凭它续接（宿主拒绝才焚毁）
  detachLocalStage();
}

function useLocalStageSession(connected: boolean): void {
  useEffect(() => registerLocalStageCommand(handleLocalStageCommand), []);
  useEffect(() => registerLocalStageInvalidate(invalidateLocalStageTrial), []);
  useEffect(() => {
    const onHide = () => invalidateStageSession(); // pagehide：清凭证、作废在途 attach、清绑定与设备状态
    addEventListener('pagehide', onHide);
    return () => removeEventListener('pagehide', onHide);
  }, []);
  const watcherId = currentWatcherId(); // hello 到达会触发重渲染，这里随之读到新 watcher
  useEffect(() => {
    if (!connected || !watcherId || attachedFor.current === watcherId) return;
    const openToken = openTokenRef.current;
    const stageSession = openToken ? null : stageSessionRef.current; // 一次性凭证优先于会话续接
    if (openToken && stageCredentialVoided) return; // 打开凭证已失效：不再自动 attach（主播重新打开）
    if (!openToken && !stageSession) return;
    attachedFor.current = watcherId;
    openTokenRef.current = null; // 客户端凭证首次使用即消费：无论成败不再凭同一凭证二次 attach
    const gen = attachGen.current;
    // attach/reattach 每个 watcher 限一次尝试（宿主侧单次消费）；页面隐藏/断线即中止
    const controller = new AbortController();
    const onHide = () => controller.abort();
    addEventListener('pagehide', onHide);
    const path = openToken ? 'attach' : 'reattach';
    const body = openToken
      ? { openToken, watcherId }
      : { bindingId: stageSession!.bindingId, sessionToken: stageSession!.sessionToken, watcherId };
    void fetch(`/local-stage/${path}?token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    }).then(async (res) => {
      if (!res.ok) {
        // 续接被宿主拒绝（绑定已换/已清/会话无效）：凭证即焚，保持未绑定，主播从直播台重新打开
        if (path === 'reattach') { stageSessionRef.current = null; clearStageSession(); }
        return;
      }
      const data = await res.json().catch(() => null) as { ok?: boolean; bindingId?: string; reportToken?: string; sessionToken?: string } | null;
      if (!data?.ok || !data.bindingId || !data.reportToken) return;
      if (gen !== attachGen.current) return; // 忽略旧连接上迟到的 attach 结果
      if (openToken) {
        // 打开路径发窗口会话凭证：同窗口刷新/重连后续接同一绑定
        if (typeof data.sessionToken === 'string' && data.sessionToken) {
          stageSessionRef.current = { bindingId: data.bindingId, sessionToken: data.sessionToken };
          storeStageSession(data.bindingId, data.sessionToken);
        }
      } else if (stageSession && data.bindingId !== stageSession.bindingId) {
        return; // 续接回了别的绑定：不动当前会话（防御，宿主不会这样做）
      }
      bindLocalStageSession({ bindingId: data.bindingId, reportToken: data.reportToken });
    }).catch(() => { /* 网络失败/页面隐藏中止：保持未绑定 */ }).finally(() => removeEventListener('pagehide', onHide));
  }, [connected, watcherId]);
}

/** 试播期间不渲染正式内容的互动挂件（字幕/终端/TTS/角色照常消费正式 store） */
const TRIAL_INTERACTIVE_WIDGETS: WidgetType[] = ['chat', 'alerts', 'reply', 'orders'];

const WIDGETS: Record<WidgetType, React.ComponentType<{ options?: Record<string, unknown> }>> = {
  character: Character,
  subtitle: Subtitle,
  chat: Chat,
  alerts: Alerts,
  status: Status,
  'ai-label': AiLabel,
  reply: Reply,
  rice: Rice,
  terminal: Terminal,
  scene: Scene,
  effects: Effects,
  video: Video,
  board: Board,
  game: Game,
  orders: Orders,
};

function useViewport(): { width: number; height: number } {
  const [size, setSize] = useState({ width: innerWidth, height: innerHeight });
  useEffect(() => {
    const onResize = () => setSize({ width: innerWidth, height: innerHeight });
    addEventListener('resize', onResize);
    return () => removeEventListener('resize', onResize);
  }, []);
  return size;
}

/** 两块摆的地方重叠了一半以上（小的那块为准） */
function overlaps(a: Slot, b: Slot): boolean {
  if (a.w === undefined || a.h === undefined || b.w === undefined || b.h === undefined) return false;
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 && w * h > 0.5 * Math.min(a.w * a.h, b.w * b.h);
}

function Placed({ p, covered = false, locked = false, design, canvas, templateId, mode, masked = false }: { p: Slot; covered?: boolean; locked?: boolean; design?: WidgetDesign; canvas: [number, number]; templateId: string; mode: Mode; masked?: boolean }) {
  const Widget = WIDGETS[p.type];
  const editTarget = useDesignEditTarget();
  // 编辑跟随实际可见场景：等待等过场整屏（z 100）盖住画布时，底下的挂件不显示把手/虚线，
  // 也不参与指针与 Tab 编辑；过场退场（含淡出结束）后自动恢复（Scene 发布真实可见性）。
  // 只影响编辑装饰，不改变任何渲染：挂件照常渲染在过场下面，正式舞台零变化。
  const sceneCovered = useSceneOverlayShown();
  const editable = DESIGN_WIDGETS.includes(p.type as DesignWidget) && !p.hidden && !covered && !locked && !sceneCovered;
  // 只在「布置控件」模式下可拖：主画布模式里控件让出指针（CSS pointer-events: none），整幅拖动都归主画布
  const active = editable && designEditing && editTarget === 'widgets';
  const drag = useDesignDrag(p.type as DesignWidget, design, { template: templateId, mode, key: p.key });
  if (!Widget) return null;
  const [cw, ch] = canvas;
  const style: React.CSSProperties = design ? {
    left: design.rect.x * cw, top: design.rect.y * ch,
    width: design.base.w * cw, height: design.base.h * ch,
    transform: `scale(${design.rect.w / design.base.w}, ${design.rect.h / design.base.h})`,
  } : { left: p.x, top: p.y, width: p.w, height: p.h, transform: p.scale && p.scale !== 1 ? `scale(${p.scale})` : undefined };
  // 试播遮蔽（P1-8）：同一 Placed 实例常驻——包装元素类型与 key 稳定，遮蔽只经属性
  // （inert/aria-hidden/类名）与追加在末尾的兄弟盖板实现，原子树不卸载（AlertCard 计时器
  // 保留原定到期时间）；试播结束仅移除属性与盖板，DOM 节点身份不变。
  return <div {...(active ? drag : {})}
    {...(masked ? ({ inert: '' } as React.HTMLAttributes<HTMLDivElement>) : {})}
    aria-hidden={masked || undefined}
    data-design-target={active ? p.type : undefined}
    className={`ls-slot ls-slot-${p.type}${p.hidden || covered ? ' ls-hidden' : ''}${active ? ' ls-design-editable' : ''}${masked ? ' ls-trial-masked' : ''}`}
    style={style}>
    <Widget options={p.options} />{active && <DesignHandle />}{masked && <div className="ls-trial-mask-cover" />}
  </div>;
}

function EditablePc({ rect, canvas, children }: { rect: DesignRect; canvas: [number, number]; children: React.ReactNode }) {
  const editTarget = useDesignEditTarget();
  const active = designEditing && editTarget === 'widgets';
  const drag = useDesignDrag('pc', rect);
  return <div {...(active ? drag : {})} data-design-target={active ? 'pc' : undefined}
    className={`ls-pc-region${active ? ' ls-design-editable' : ''}`}
    style={{ left: Math.round(rect.x * canvas[0]), top: Math.round(rect.y * canvas[1]), width: Math.round(rect.w * canvas[0]), height: Math.round(rect.h * canvas[1]) }}>
    {children}{active && <DesignHandle />}
  </div>;
}

/** 整块画布去掉一个矩形（evenodd：外框和洞各画一圈） */
function holePath(s: Slot, cw: number, ch: number): string {
  const x1 = s.x, y1 = s.y, x2 = s.x + (s.w ?? cw), y2 = s.y + (s.h ?? ch);
  return `polygon(evenodd, 0 0, ${cw}px 0, ${cw}px ${ch}px, 0 ${ch}px, 0 0, ${x1}px ${y1}px, ${x1}px ${y2}px, ${x2}px ${y2}px, ${x2}px ${y1}px, ${x1}px ${y1}px)`;
}

/** 窗口游戏画面由 OBS 抓窗口垫在舞台下面：外部画面只认原始画布坐标，这时主画布保持铺满、PC 层让位 */
function gameWindowLocked(mode: Mode, game: StageState['game']): boolean {
  return mode === 'game' && !!game && 'window' in game;
}

function Stage() {
  const state = useStage();
  const { template, needsClick, media, game, line } = state;
  // 本机舞台控制（T002）：会话与命令执行在舞台页装配；画面摆进 PC 区域，控件在直播台
  useLocalStageSession(state.connected);
  const localStage = useLocalStageSnapshot();
  // 背景加载失败：回退到模板/简洁底色并显示错误（FR-02）。Hook 必须在 hello 前后的两次渲染里
  // 顺序一致——放在顶部（Stage 有「未连接」的提前返回）。
  const [backgroundFailed, setBackgroundFailed] = useState(false);
  const backgroundAssetId = state.design?.assets.background?.id;
  useEffect(() => setBackgroundFailed(false), [backgroundAssetId]);
  const design = designOf(state);
  const plain = lookOf(state) === 'plain';
  // 编辑器（preview=1）按 ?mode=chat|video|game 明确指定编辑的布局模式：三种模式都显式传递，
  // 进行中的视频/游戏事件不得挟持编辑目标（选「聊天布局」时，正在放的视频不会把它换成视频布局）。
  // 正式舞台不读这个参数，永远按实际事件切布局。
  const editorMode = preview ? forcedEditorMode() : null;
  const editorGamePinned = editorMode === 'game';
  // 本地试播（T002）：覆盖布局与素材选择（仅未开播的可控窗口；正式开始/输出代次变化即清除）
  const trialMode: Mode | null = localStage.trial.state !== 'idle' && localStage.trial.kind
    ? (localStage.trial.kind === 'video' ? 'video' : 'game')
    : null;
  const trialWantedType = localStage.trial.kind === 'game' ? 'game' : 'video';
  // 玩游戏的时候放视频：视频照放（游戏画面让给视频）；编辑器可用 ?mode= 预览指定布局
  const mode: Mode = trialMode ?? (editorMode ?? (media ? 'video' : game ? 'game' : 'chat'));
  const characterId = state.character?.id;
  const slots = useMemo(() => (template ? arrange(template, mode, characterId) : []), [template, mode, characterId]);
  // 试播要求当前布局里有该类型**可见**画面位：缺失或只剩隐藏槽即报失败，不把空框记成功（P1-7）
  useEffect(() => {
    if (localStage.trial.state !== 'loading' || !trialMode) return;
    const slot = slots.find((slot) => slot.type === trialWantedType && !slot.hidden);
    if (!slot) notifyTrialFailed('当前布局没有可用的画面位', localStage.trial.generation);
  }, [localStage.trial.state, localStage.trial.generation, trialMode, trialWantedType, slots]);
  // 字幕和终端摆在同一块（看视频、玩游戏的布局）：她说话时（和字幕退场那一会儿）只露字幕，说完换回终端
  const [lingeredSpeaking] = useLinger(line, SUBTITLE_LINGER_MS);
  const speaking = !line && lingeredSpeaking?.managed ? null : lingeredSpeaking;
  useLayoutEffect(() => { confirmManagedDom(); });
  const subtitle = slots.find((s) => s.type === 'subtitle' && !s.hidden);
  const sharesSubtitle = (p: Slot) => p.type === 'terminal' && !!subtitle && overlaps(p, subtitle);
  const { width, height } = useViewport();
  // 本地试播（T002）：试播布局判定与真实窗口源分离——窗口游戏进行中时试播示例仍按已保存布局渲染，
// 不随真实窗口源进入锁定/铺满/OBS 挖洞判定（示例与本机检查无关 OBS）
const trialOverridesLayout = localStage.trial.state !== 'idle';
const gameLocked = !trialOverridesLayout && gameWindowLocked(mode, game);
  // 编辑目标（REQ-023）：控件模式（默认）只布置挂件/等待卡/PC，主画布不参与任何指针；
  // 主画布模式整个预览区域都用于整组挪动/缩放。真实窗口游戏进行时主画布保持铺满对齐 OBS，不可编辑。
  const editTarget = useDesignEditTarget();
  const mainEditable = designEditing && editTarget === 'main' && !gameLocked;
  const mainDrag = useDesignDrag('main', design.layout.main);
  // 本机层被禁用（或窗口游戏锁让位给 OBS）时：本页持有的采集轨立即释放——
  // 宿主同时经命令通道回收并报告原因；再启用时设备默认未开始。
  // Stage 的所有 hook 都在这条 useEffect 之前（下方有「未连接」提前返回）。
  const pcEnabled = !gameLocked && design.layout.pcEnabled;
  useEffect(() => {
    if (!pcEnabled) releaseLocalStageTracks();
  }, [pcEnabled]);
  // 模板自己的样式：每次换模板、每次打开页面都重新取（服务器让浏览器缓存一小时，改了模板刷新一下就要看到）。
  // 样式里的相对路径（url("room.jpg")）换成带 token 的地址，模板就能直接引用自己目录里的图
  useEffect(() => {
    if (!template) return;
    const tag = document.createElement('style');
    let cancelled = false;
    void fetch(`${assetUrl('templates', template.id, 'style.css')}&v=${Date.now()}`)
      .then((res) => (res.ok ? res.text() : ''))
      .then((css) => {
        if (cancelled) return;
        tag.textContent = css.replace(/url\((['"]?)(?![a-z]+:|\/|#)([^'")]+)\1\)/gi, (_, _q, file: string) => `url("${assetUrl('templates', template.id, file)}")`);
        document.head.append(tag);
      })
      .catch(() => {});
    return () => { cancelled = true; tag.remove(); };
  }, [template?.id]);
  if (!template) return <div className="ls-loading">舞台连接中…</div>;
  const [cw, ch] = template.canvas;
  // 只在静音预览中提供模板原始背景，复用正式舞台的 CSS 与图层。
  if (preview && new URLSearchParams(location.search).get('slotBackground') === '1') {
    const plainBackground = new URLSearchParams(location.search).get('look') === 'plain';
    const backgroundScale = Math.min(width / cw, height / ch);
    return <div className="ls-viewport"><div className={`ls-stage-area${plainBackground ? ' ls-look-plain' : ''}`}
      style={{ width: cw, height: ch, transform: `scale(${backgroundScale})`, left: (width - cw * backgroundScale) / 2, top: (height - ch * backgroundScale) / 2, ...template.theme } as React.CSSProperties}>
      <div className={`ls-canvas ls-template-${template.id} ls-mode-chat${plainBackground ? ' ls-look-plain' : ''}`} style={{ width: cw, height: ch }}>
        <div className="ls-backdrop"><i className="ls-layer ls-layer-1" /><i className="ls-layer ls-layer-2" /><i className="ls-layer ls-layer-3" /></div>
        <div className="ls-overlay"><i className="ls-layer ls-layer-1" /><i className="ls-layer ls-layer-2" /></div>
      </div>
    </div></div>;
  }
  // 主画布区：默认 [0,0,1,1]（铺满、缩放 1）时和原布局逐像素一致；窗口游戏锁回铺满，保住 OBS 外部画面对齐
  const regions = designRegions(gameLocked
    ? { main: { x: 0, y: 0, w: 1, h: 1 }, pc: design.layout.pc, pcEnabled: false }
    : design.layout, template.canvas);
  const { main } = regions;
  const pcRect = regions.pc;
  // 游戏窗口由 OBS 垫在舞台下面：背景和前景在游戏位挖个洞，透出窗口
  // 本地试播（T002）：挖洞/锁定判定与真实窗口源分离——试播期间不按正式 game.window 挖洞
  const gameSlot = !trialOverridesLayout && mode === 'game' && game && 'window' in game ? slots.find((s) => s.type === 'game') : undefined;
  const hole: React.CSSProperties | undefined = gameSlot ? { clipPath: holePath(gameSlot, cw, ch) } : undefined;
  const scale = Math.min(width / cw, height / ch);
  const background = designAssetUrl(design, 'background');
  const backgroundType = design.assets.background?.type;
  return (
    <div className="ls-viewport">
      <div
        className={`ls-stage-area${plain ? ' ls-look-plain' : ''}${designEditing ? ' ls-design-editing' : ''}`}
        {...(designEditing ? { 'data-edit-target': editTarget } : {})}
        style={{ width: cw, height: ch, transform: `scale(${scale})`, left: (width - cw * scale) / 2, top: (height - ch * scale) / 2, ...template.theme } as React.CSSProperties}
      >
        {/* 主画布区：模板挂件和过场整组挪进来（窗口游戏时铺满）。只在「调整主画布」模式下可编辑：
            整幅拖动整组移动（控件已让出指针），右下角把手或 Shift+方向键缩放
            （把手按舞台缩放反向补偿，窄窗口也可见可命中）；控件模式下不挂任何指针交互 */}
        <div {...(mainEditable ? mainDrag : {})} data-design-target={mainEditable ? 'main' : undefined}
          className={`ls-main-region${mainEditable ? ' ls-design-editable' : ''}`}
          style={{ left: main.x, top: main.y, width: main.w, height: main.h, ...(mainEditable ? { '--ls-design-unscale': scale > 0 ? 1 / scale : 1 } : {}) } as React.CSSProperties}>
          <div
            className={`ls-canvas ls-template-${template.id} ls-mode-${mode}${plain ? ' ls-look-plain' : ''}`}
            style={{ width: cw, height: ch, transform: `scale(${main.fit})`, transformOrigin: '0 0', left: main.fitX, top: main.fitY, position: 'absolute' } as React.CSSProperties}
          >
            {background && backgroundType && !backgroundFailed && <SlotMedia src={background} type={backgroundType} className="ls-design-bg" onFailed={() => setBackgroundFailed(true)} />}
            {background && backgroundFailed && <span className="ls-media-error" role="status">背景素材加载失败，已回退默认底色</span>}
            {/* 背景和前景各几层空的 div：模板拿它们（和各自的 ::before / ::after）画光、气泡、云……，挂件在中间 */}
            <div className="ls-backdrop" style={hole}><i className="ls-layer ls-layer-1" /><i className="ls-layer ls-layer-2" /><i className="ls-layer ls-layer-3" /></div>
            {slots.map((p) => {
              const gamePinned = (gameLocked || editorGamePinned) && p.type === 'game';
              // 本地试播（T002）：互动挂件经 masked 属性视觉遮蔽，Placed 实例与 DOM 节点常驻
              // （计时器不重置）；inert + aria-hidden 把子树移出 Tab 序与无障碍树。试播只存在
              // 于持凭证的可控窗口，编辑器预览不进该态，R5 编辑目标行为不受影响。
              return <Placed key={p.key} p={p} canvas={template.canvas} templateId={template.id} mode={mode}
                design={gamePinned ? undefined : widgetDesignOf(design.layout, template.id, mode, p)} locked={gamePinned}
                covered={!!speaking && sharesSubtitle(p)}
                masked={localStage.trial.state !== 'idle' && TRIAL_INTERACTIVE_WIDGETS.includes(p.type)} />;
            })}
            <div className="ls-overlay" style={hole}><i className="ls-layer ls-layer-1" /><i className="ls-layer ls-layer-2" /></div>
            <Notice />
          </div>
          {mainEditable && <DesignHandle variant="main" />}
        </div>
        {/* 本机音视频层：独立叠放、独立适配（只在启用时渲染；启停与选择在直播台经宿主命令） */}
        {pcRect && <EditablePc rect={design.layout.pc} canvas={template.canvas}><PcLayer /></EditablePc>}
      </div>
      {/* 本地试播角标（T002）：舞台画面标明「本地试播」；退出/正式开播即消失 */}
      {localStage.trial.state !== 'idle' && <div className="ls-trial-badge">本地试播</div>}
      {/* 声音解锁（OBS 的浏览器源不需要）：TTS 被拦，或监听在舞台等待出声授权 */}
      {(needsClick || localStage.monitorNeedsUnlock) && !preview && (
        <button className="ls-unlock" onClick={() => { unlockAudio(); resumeLocalStageMonitor(); }}>
          {localStage.monitorNeedsUnlock && !needsClick ? '点一下这里开启声音（本机监听要在这个窗口出声）' : '点一下这里开启声音（OBS 的浏览器源不需要）'}
        </button>
      )}
    </div>
  );
}

function App() {
  return <Stage />;
}

// 连接失效回调在启动 SSE 之前挂好（P1-2 注册时序）：首次连接若在 React effect 注册前断开，
// 也必须作废打开凭证与在途 attach，不得把凭证留到下次连接。
registerLocalStageDisconnect(invalidateStageSession);
connect();
createRoot(document.getElementById('root')!).render(<App />);
