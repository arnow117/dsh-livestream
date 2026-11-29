/**
 * 同一个模板里换布局：平时是聊天布局，放视频时换成模板写的 video 布局，玩游戏时换成 game 布局（见 protocol.ts 的 layouts）。
 * 另带 REQ-023 舞台设计的投影框：主画布区整组等比适配，PC 层独立适配不裁切。
 */

import { ASSET_SLOTS, defaultStageDesign, designInstanceKey, effectiveBrand, type AssetSlot, type AssetType, type DesignMode, type DesignRect, type DesignWidget, type StageDesignLayout, type StageLook, type StageDesignSnapshot, type WidgetDesign } from '../shared/stageDesign';
import type { LayoutPlacement, TemplateManifest, WidgetPlacement } from './protocol';
import { type StageState } from './store';

export type Mode = 'chat' | 'video' | 'game';

/** 一个投影框：画布像素坐标（主画布区附带整组适配的缩放和居中偏移） */
export interface RegionRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface MainRegionRect extends RegionRect {
  /** 主内容整组等比缩放（默认布局时为 1） */
  fit: number;
  fitX: number;
  fitY: number;
}

// ── 舞台设计投影（REQ-023）：纯函数，浏览器端从 layout 取，不扩大 store 的对外面 ──

/** 舞台地址里的 token（素材请求用；与 store 的 token 同源同值） */
export function stageToken(): string {
  return new URLSearchParams(location.search).get('token') ?? '';
}

// ── 编辑器草稿预览（REQ-023）：跨窗口草稿通道，绑定可信嵌入上下文 ──
// 草稿是独立于已保存快照（state.design）的瞬态渲染层：hello/SSE/重连只更新已保存，
// 草稿覆盖渲染；生命周期按页面导航计算；对象 URL 由本模块持有并在清空/替换时撤销。

const previewBlobUrls = new Map<string, { url: string; file: File }>();
let previewDraft: StageDesignSnapshot | null = null;
let notifyDraftChanged: (() => void) | null = null;

export interface StagePreviewDraftMessage {
  type: 'dsh-stage-preview-draft';
  draft: StageDesignSnapshot | null;
  files: Record<string, File>;
}

/** 由 store 注册订阅通知（避免 store↔layout 的运行时反向依赖以外的耦合） */
export function registerDraftNotifier(notify: () => void): void {
  notifyDraftChanged = notify;
}
function updateStageDesignLayer(): void { notifyDraftChanged?.(); }

/** 草稿本地素材的 blob URL（仅编辑器预览页有内容）；已保存素材返回 null 走正常资产路径 */
export function previewBlobUrl(id: string): string | null {
  return previewBlobUrls.get(id)?.url ?? null;
}

/** 当前瞬态草稿（仅编辑器预览页非空）；渲染层优先于已保存快照 */
export function activePreviewDraft(): StageDesignSnapshot | null {
  return previewDraft;
}

export function clearPreviewDraft(): void {
  for (const entry of previewBlobUrls.values()) URL.revokeObjectURL(entry.url);
  previewBlobUrls.clear();
  if (previewDraft !== null) {
    previewDraft = null;
    updateStageDesignLayer();
  }
}

export function applyPreviewDraft(draft: StageDesignSnapshot, files: Record<string, File>): void {
  const nextUrls = new Map<string, { url: string; file: File }>();
  for (const slot of ASSET_SLOTS) {
    const ref = draft.assets[slot as AssetSlot];
    if (!ref) continue;
    const file = files[ref.id];
    if (!(file instanceof File)) continue;
    const reused = previewBlobUrls.get(ref.id);
    nextUrls.set(ref.id, reused ?? { url: URL.createObjectURL(file), file });
  }
  for (const [id, entry] of previewBlobUrls) {
    if (!nextUrls.has(id)) URL.revokeObjectURL(entry.url);
  }
  previewBlobUrls.clear();
  for (const [id, entry] of nextUrls) previewBlobUrls.set(id, entry);
  previewDraft = draft;
  updateStageDesignLayer();
}

/** 设计快照：编辑器预览页优先渲染瞬态草稿（已保存快照独立、不受草稿影响）；
 * 没连上（hello 没到）时按默认设计渲染。 */
export function designOf(s: StageState): StageDesignSnapshot {
  return activePreviewDraft() ?? s.design ?? defaultStageDesign();
}

export function lookOf(s: StageState): StageLook {
  return designOf(s).look;
}

/** 实际显示的品牌文案（空值落回角色包默认，呼叫提示替换 {name} 占位） */
export function brandOf(s: StageState): ReturnType<typeof effectiveBrand> {
  return effectiveBrand(designOf(s), s.character?.name ?? '她');
}

/** 主人上传的素材地址：已保存素材走清单资产路径（ID 在当前提交清单内才存在）；
 * 预览页的草稿本地素材走本页 blob URL（仅编辑器预览页有内容）。带 revision 让更新立刻可见。 */
export function designAssetUrl(design: StageDesignSnapshot, slot: AssetSlot): string | null {
  const ref = design.assets[slot];
  if (!ref) return null;
  return previewBlobUrl(ref.id) ?? `/stage-design-assets/${ref.id}?token=${encodeURIComponent(stageToken())}&r=${design.revision}`;
}

/** 编辑器预览用 ?scene=waiting|live 强制过场：预览页能只看等待画面或直播画面 */
export function forcedStageScene(): 'waiting' | 'live' | null {
  const scene = new URLSearchParams(location.search).get('scene');
  return scene === 'waiting' || scene === 'live' ? scene : null;
}

/** 等待画面活值勤摆位（character.json puppet.waiting，画布像素） */
export interface WaitingPose {
  /** 水平中心 */
  cx: number;
  /** 靴底 */
  footY: number;
  /** 目标身高 */
  height: number;
}

/**
 * 等待画面活值勤的画布像素矩形：按身高算等比盒，靴底落在 footY、水平居中在 cx。
 * 输入不合法（尺寸/身高非正）返回 null，调用方回退静态合成图。
 */
export function waitingPuppetRect(
  size: [number, number],
  waiting: WaitingPose,
): { left: number; top: number; width: number; height: number } | null {
  const [w0, h0] = size;
  if (!(w0 > 0) || !(h0 > 0) || !(waiting.height > 0)) return null;
  if (!Number.isFinite(waiting.cx) || !Number.isFinite(waiting.footY)) return null;
  const scale = waiting.height / h0;
  const width = w0 * scale;
  const height = waiting.height;
  return { left: waiting.cx - width / 2, top: waiting.footY - height, width, height };
}

/**
 * 编辑器专用的布局模式（?mode=chat|video|game，仅 preview=1 页面）：编辑器明确传哪个模式就编辑哪个模式，
 * 三种模式都要能显式指定——聊天布局是编辑目标时，进行中的视频/游戏事件不得把它挟持成别的布局。
 * 正式舞台永远按实际事件（media/game）切布局，从不读这个参数。
 */
export function forcedEditorMode(): DesignMode | null {
  if (typeof location === 'undefined') return null;
  const mode = new URLSearchParams(location.search).get('mode');
  return mode === 'chat' || mode === 'video' || mode === 'game' ? mode : null;
}

/** 归一化设计矩形 → 画布像素矩形 */
export function designRectPx(rect: DesignRect, canvas: [number, number]): RegionRect {
  const [cw, ch] = canvas;
  return { x: Math.round(rect.x * cw), y: Math.round(rect.y * ch), w: Math.round(rect.w * cw), h: Math.round(rect.h * ch) };
}

/**
 * 舞台设计的两个投影框。main：整组等比适配进区域、居中（默认 [0,0,1,1] 时 fit=1、偏移 0，和旧布局逐像素一致）。
 * pc：pcEnabled 才有；视频在其中独立 contain，不裁切输入。外部 OBS 窗口画面只在原始画布坐标有效，
 * 调用方在窗口游戏时传铺满的布局（见 stage/main.tsx 的游戏锁）。
 */
export function designRegions(layout: StageDesignLayout, canvas: [number, number]): { main: MainRegionRect; pc: RegionRect | null } {
  const px = designRectPx(layout.main, canvas);
  const [cw, ch] = canvas;
  const fit = Math.min(px.w / cw, px.h / ch);
  const main: MainRegionRect = { ...px, fit, fitX: Math.round(((px.w - cw * fit) / 2) * 100) / 100, fitY: Math.round(((px.h - ch * fit) / 2) * 100) / 100 };
  return { main, pc: layout.pcEnabled ? designRectPx(layout.pc, canvas) : null };
}

/** 聊天布局以外的布局 */
const SPECIAL: Array<Exclude<Mode, 'chat'>> = ['video', 'game'];

export interface Slot extends WidgetPlacement {
  key: string;
  scale?: number;
  hidden?: boolean;
  /** 该槽是否是本类型在模板挂件里的第一个实例（历史 v1 类型键只作用于它） */
  firstOfType?: boolean;
  /**
   * 历史 v1 类型键在这个布局模式生效：基础挂件按 chat（旧编辑器默认视图）；
   * 只由某个布局提供的槽（视频画面、游戏画面、点单栏）按提供它的模式——旧数据只可能是在那个布局里拖出来的。
   */
  legacyMode: Mode;
}

/** 模板没写 video 布局：视频摆在画布中间偏上，别的挂件不动 */
function defaultVideoLayout(t: TemplateManifest): LayoutPlacement[] {
  const [cw, ch] = t.canvas;
  const w = Math.round(cw * 0.6);
  return [{ type: 'video', x: Math.round((cw - w) / 2), y: Math.round(ch * 0.08), w, h: Math.round((w * 9) / 16) }];
}

/** 一种布局里写的位置；game 没写就借 video 的，视频的位置给游戏画面 */
export function layoutOf(t: TemplateManifest, mode: Exclude<Mode, 'chat'>): LayoutPlacement[] {
  if (mode === 'video') return t.layouts?.video ?? defaultVideoLayout(t);
  return t.layouts?.game ?? layoutOf(t, 'video').map((l) => (l.type === 'video' ? { ...l, type: 'game' as const } : l));
}

/**
 * 这个布局下每个挂件摆哪：平时的布局，按 type 套上当前布局里写的位置。
 * character 槽还支持按角色覆盖默认摆位（LayoutPlacement.characters）：当前角色的键命中时逐项
 * 覆盖 x/y/w/scale——高宽比不同的角色（全身骨骼包）有自己的小窗角落位，其他角色（大肥鱼等）
 * 保持模板默认位置不动。编辑器拖过的实例覆盖值（设计快照）比这层更优先（Placed 里 design 先行）。
 * 只在某个布局里有的挂件（视频画面、游戏画面、点单栏）平时也摆着、藏起来：切换时挂件平滑挪动，新出现的淡入。
 * 每个槽同时带上历史类型键的归属模式（legacyMode）与「本类型第一个实例」标记——
 * 布局专属槽（视频/游戏/点单）也会标 firstOfType：旧数据里的视频位置正是在这个槽上拖出来的。
 */
export function arrange(t: TemplateManifest, mode: Mode, characterId?: string): Slot[] {
  const layouts = SPECIAL.map((m) => ({ mode: m, list: layoutOf(t, m), matched: new Set<number>() }));
  const seenTypes = new Set<string>();
  const slots: Slot[] = t.widgets.map((p, i) => {
    const firstOfType = !seenTypes.has(p.type);
    seenTypes.add(p.type);
    const { characters: defaults, ...base } = p;
    const geometry = characterId ? defaults?.[characterId] : undefined;
    let placed: Slot = { ...base, ...geometry, key: `${p.type}-${i}`, firstOfType, legacyMode: 'chat' };
    for (const l of layouts) {
      const j = l.list.findIndex((x, k) => x.type === p.type && !l.matched.has(k));
      if (j < 0) continue;
      l.matched.add(j);
      if (l.mode === mode) {
        const { characters, ...entry } = l.list[j];
        const per = characterId && characters?.[characterId];
        placed = { ...placed, ...entry, ...(per ?? null) };
      }
    }
    return placed;
  });
  for (const l of layouts) {
    l.list.forEach((x, k) => {
      if (!l.matched.has(k)) {
        const firstOfType = !seenTypes.has(x.type);
        seenTypes.add(x.type);
        slots.push({ x: 0, y: 0, ...x, key: `${l.mode}-${x.type}-${k}`, hidden: mode !== l.mode || x.hidden, firstOfType, legacyMode: l.mode });
      }
    });
  }
  return slots;
}

/**
 * 该槽位当前生效的挂件覆盖值：`模板|模式|实例` 键优先（编辑器按模式、按实例区分写入）。
 * 历史 v1 的类型键兜底只命中一次：该类型的第一个实例，且只在它被布置时的布局模式生效
 * （基础挂件=chat；视频/游戏/点单=提供它的模式）——旧数据不再广播到其他布局模式
 * （旧「切到游戏也套用聊天拖的位置」的串位，以及升级后视频位置丢失，都由这条规则消除）。
 * 类型键不带模板出处：换到没有实例键的其他模板时仍按同一规则兜底（v1 起就是跨模板跟随，
 * 这里保持不变，避免升级即丢位置；取舍记录见任务交付说明）。
 */
export function widgetDesignOf(layout: StageDesignLayout, templateId: string, mode: Mode, slot: Slot): WidgetDesign | undefined {
  return layout.instances?.[designInstanceKey(templateId, mode, slot.key)]
    ?? (slot.firstOfType && slot.legacyMode === mode ? layout.widgets?.[slot.type as DesignWidget] : undefined);
}

/** 游戏画面在画布上的位置（OBS 把游戏窗口叠在这一块上） */
export function gameRect(t: TemplateManifest): { x: number; y: number; w: number; h: number } {
  const slot = arrange(t, 'game').find((s) => s.type === 'game');
  const [cw, ch] = t.canvas;
  return slot ? { x: slot.x, y: slot.y, w: slot.w ?? cw, h: slot.h ?? ch } : { x: 0, y: 0, w: cw, h: ch };
}
