/**
 * 舞台设计 v1（REQ-023 / FEAT-020）：主人可配置的舞台品牌、素材槽与布局。
 * 浏览器（舞台页、控制台）和宿主（存储、owner 路由）共用的纯数据契约与解析；
 * 不含进程、文件或网络逻辑。完整快照一次保存、一次发布（stage-design-v1.json）。
 *
 *   brand：显示名、房间标题、等待标题、呼叫提示，都是纯文本；空值用当前外观默认。
 *   assets：background / waitingCover / idle / speaking 四个槽，存服务端生成的资产 ID 与受控媒体类型。
 *   layout：主画布和本机音视频（PC）层的归一化 {x,y,w,h}，相对同一个舞台区域。
 */

/** 素材槽：背景、等待封面是图片；待机、说话另收浏览器支持的静音视频 */
export type AssetSlot = 'background' | 'waitingCover' | 'idle' | 'speaking';
export const ASSET_SLOTS: readonly AssetSlot[] = ['background', 'waitingCover', 'idle', 'speaking'];

export type AssetType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | 'video/webm' | 'video/mp4';
export const ASSET_TYPES: readonly AssetType[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'video/webm', 'video/mp4'];

export function isVideoType(type: AssetType): boolean {
  return type === 'video/webm' || type === 'video/mp4';
}

/** 首版上限：图片每件 4 MiB、片段每件 8 MiB、请求合计 20 MiB（含表单开销）、设计 JSON 32 KiB */
export const ASSET_LIMITS = {
  imageBytes: 4 * 1024 * 1024,
  videoBytes: 8 * 1024 * 1024,
  requestBytes: 20 * 1024 * 1024,
  metadataBytes: 32 * 1024,
} as const;

export function assetLimitOf(type: AssetType): number {
  return isVideoType(type) ? ASSET_LIMITS.videoBytes : ASSET_LIMITS.imageBytes;
}

/** 每个槽接受什么（控制台 file 控件的 accept 和界面提示共用） */
export const SLOT_ACCEPT: Record<AssetSlot, string> = {
  background: 'image/png,image/jpeg,image/webp,image/gif',
  waitingCover: 'image/png,image/jpeg,image/webp,image/gif',
  idle: 'image/png,image/jpeg,image/webp,image/gif,video/webm,video/mp4',
  speaking: 'image/png,image/jpeg,image/webp,image/gif,video/webm,video/mp4',
};

/** 保存表单里一个槽的意图：保留已保存、清空回默认、或者用请求里的哪个文件替换 */
export type SlotIntent = 'keep' | 'clear' | { name: string };

export interface StageBrandTexts {
  /** 空串用「{显示名}的直播间」 */
  roomTitle: string;
  /** 空串用角色包名；也是字幕默认名、界面标题和点名别名 */
  displayName: string;
  /** 空串用「直播马上开始」 */
  waitingTitle: string;
  /** 空串用默认呼叫提示；自定义时用 {name} 占位显示名 */
  callout: string;
}

export interface AssetRef {
  id: string;
  type: AssetType;
}

/** 归一化矩形：有限数值、在舞台边界内、宽高大于零（0..1，6 位小数） */
export interface DesignRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 可选的挂件独立布局：base 是首次编辑时的自然大小，rect 是目标位置与大小。 */
export const DESIGN_WIDGETS = ['status', 'ai-label', 'board', 'chat', 'character', 'subtitle', 'rice', 'alerts', 'terminal', 'reply', 'video', 'game', 'orders', 'waiting', 'notice'] as const;
export type DesignWidget = typeof DESIGN_WIDGETS[number];
export interface WidgetDesign { rect: DesignRect; base: DesignRect }

/** 实例覆盖值的布局模式（与舞台 layout 的三种排布一致） */
export type DesignMode = 'chat' | 'video' | 'game';

/**
 * 挂件实例覆盖值的键：`模板id|布局模式|槽位键`（槽位键由舞台 arrange 生成，如 `character-4`）。
 * 同一挂件类型在不同模板、不同布局模式（聊天/视频/游戏）和同类多实例下各有独立覆盖值；
 * 历史 v1 的按类型覆盖值继续生效（只作用于该类型的第一个模板实例，见 stage/layout.ts 的 widgetDesignOf）。
 */
export const DESIGN_INSTANCE_KEY = /^[\w-]{1,64}\|(?:chat|video|game)\|[\w-]{1,80}$/;

/** 拼实例覆盖值的键（编辑器写入与舞台渲染用同一拼法） */
export function designInstanceKey(templateId: string, mode: DesignMode, slotKey: string): string {
  return `${templateId}|${mode}|${slotKey}`;
}

export interface StageDesignLayout {
  /** v1 类型键：waiting、notice 等场景挂件与历史数据（渲染只作用于该类型第一个实例） */
  widgets?: Partial<Record<DesignWidget, WidgetDesign>>;
  /** 按 模板|模式|实例 区分的覆盖值（同类多挂件、切布局互不覆盖） */
  instances?: Record<string, WidgetDesign>;
  main: DesignRect;
  pc: DesignRect;
  pcEnabled: boolean;
}

export type StageLook = 'pack' | 'plain';

/** 保存请求的完整表单：槽位带保留／清空／替换意图（不进快照） */
export interface StageDesignForm {
  look: StageLook;
  brand: StageBrandTexts;
  slots: Record<AssetSlot, SlotIntent>;
  layout: StageDesignLayout;
}

/** 宿主与舞台之间流动的完整快照：revision 唯一标识一次已提交的保存 */
export interface StageDesignSnapshot {
  version: 1;
  revision: number;
  look: StageLook;
  brand: StageBrandTexts;
  assets: Record<AssetSlot, AssetRef | null>;
  layout: StageDesignLayout;
}

/**
 * owner 视图里的槽位默认投影：槽位留空时（以及「恢复默认」之后）舞台会显示的真实效果。
 * 只带包内相对文件与受控媒体类型，不带 URL 和 token——控制台用舞台地址自行组资产 URL。
 */
export type SlotDefault =
  | { kind: 'media'; packKind: 'characters' | 'templates'; packId: string; file: string; type: AssetType; label: string }
  | { kind: 'backdrop'; label: string }
  | { kind: 'plain'; label: string }
  | { kind: 'none'; label: string };

/** owner GET / state 视图：快照 + 当前外观默认文案 + 两种外观各自的槽位默认效果（编辑器跟着草稿外观切换） */
export interface StageDesignView {
  design: StageDesignSnapshot;
  defaults: StageBrandTexts;
  slotDefaults: Record<StageLook, Record<AssetSlot, SlotDefault>>;
}

/** 按文件名推断受控媒体类型（预览展示与默认投影用；宿主保存仍按文件签名复核） */
export function assetTypeByName(name: string): AssetType | null {
  const types: Record<string, AssetType> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
    webm: 'video/webm', mp4: 'video/mp4',
  };
  return types[name.split('.').pop()?.toLowerCase() ?? ''] ?? null;
}

const DEFAULT_WAITING_TITLE = '直播马上开始';
/** 编辑器「插入显示名」用的默认模板（占位未替换的原始文本） */
export const DEFAULT_CALLOUT_TEMPLATE = '弹幕里叫「{name}」，她会回你哦';
export const CALLOUT_PLACEHOLDER = '{name}';

/** 主画布默认铺满；PC 层初选右下角（工程默认值，不遮默认字幕区） */
export const DEFAULT_MAIN_RECT: DesignRect = { x: 0, y: 0, w: 1, h: 1 };
export const DEFAULT_PC_RECT: DesignRect = { x: 0.72, y: 0.62, w: 0.26, h: 0.26 };

export function defaultStageDesign(): StageDesignSnapshot {
  return {
    version: 1,
    revision: 0,
    look: 'pack',
    brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
    assets: { background: null, waitingCover: null, idle: null, speaking: null },
    layout: { main: { ...DEFAULT_MAIN_RECT }, pc: { ...DEFAULT_PC_RECT }, pcEnabled: false },
  };
}


/** 当前外观的默认文案（已把 {name} 换成传入的名字）：宿主 GET 和舞台投影都用它补空值 */
export function stageDesignDefaults(packName: string): StageBrandTexts {
  const name = packName || '她';
  return { roomTitle: `${name}的直播间`, displayName: name, waitingTitle: DEFAULT_WAITING_TITLE, callout: calloutText(DEFAULT_CALLOUT_TEMPLATE, name) };
}

/** 呼叫提示里的 {name} 全部换成显示名（多占位都替换，避免存下旧名字） */
export function calloutText(callout: string, displayName: string): string {
  return callout.split(CALLOUT_PLACEHOLDER).join(displayName);
}

/** 舞台实际显示的品牌文案：空值落回默认，呼叫提示替换占位 */
export function effectiveBrand(design: Pick<StageDesignForm, 'brand'>, packName: string): StageBrandTexts & { displayName: string } {
  const defaults = stageDesignDefaults(packName);
  const displayName = design.brand.displayName.trim() || defaults.displayName;
  return {
    displayName,
    roomTitle: design.brand.roomTitle.trim() || `${displayName}的直播间`,
    waitingTitle: design.brand.waitingTitle.trim() || defaults.waitingTitle,
    callout: design.brand.callout.trim() ? calloutText(design.brand.callout, displayName) : calloutText(DEFAULT_CALLOUT_TEMPLATE, displayName),
  };
}

// ── 解析 ─────────────────────────────────────────────

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/** 纯文本：限长、不带孤立代理对（严格 UTF-8 之后仍可能以代理对出现在字符串里） */
function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max
    && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value);
}

const BRAND_LIMITS: Record<keyof StageBrandTexts, number> = { roomTitle: 80, displayName: 32, waitingTitle: 80, callout: 160 };

function parseBrand(value: unknown): StageBrandTexts | null {
  if (!record(value) || !exact(value, ['roomTitle', 'displayName', 'waitingTitle', 'callout'])) return null;
  for (const key of Object.keys(BRAND_LIMITS) as Array<keyof StageBrandTexts>) {
    if (!validText(value[key], BRAND_LIMITS[key])) return null;
  }
  return { roomTitle: value.roomTitle as string, displayName: value.displayName as string, waitingTitle: value.waitingTitle as string, callout: value.callout as string };
}

/** 矩形：有限数值、必须在 0..1 内（越界拒绝，不静默夹取），量化到 6 位小数；宽高大于零、整块在舞台边界内 */
export function parseRect(value: unknown): DesignRect | null {
  if (!record(value) || !exact(value, ['x', 'y', 'w', 'h'])) return null;
  const out: Record<string, number> = {};
  for (const key of ['x', 'y', 'w', 'h']) {
    const n = value[key];
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1) return null;
    out[key] = Math.round(n * 1e6) / 1e6;
  }
  // 量化后的浮点和（0.123457 + 0.876543）允许一个极小余量，正好贴边的矩形不误拒
  if (out.w <= 0 || out.h <= 0 || out.x + out.w > 1 + 1e-9 || out.y + out.h > 1 + 1e-9) return null;
  return { x: out.x, y: out.y, w: out.w, h: out.h };
}

function parseLayout(value: unknown): StageDesignLayout | null {
  if (!record(value)) return null;
  const base = ['main', 'pc', 'pcEnabled'];
  const shapeOk = exact(value, base) || exact(value, [...base, 'widgets']) || exact(value, [...base, 'instances']) || exact(value, [...base, 'widgets', 'instances']);
  if (!shapeOk) return null;
  const main = parseRect(value.main);
  const pc = parseRect(value.pc);
  if (!main || !pc || typeof value.pcEnabled !== 'boolean') return null;
  let widgets: Partial<Record<DesignWidget, WidgetDesign>> | undefined;
  if (value.widgets !== undefined) {
    if (!record(value.widgets)) return null;
    widgets = {};
    for (const [key, entry] of Object.entries(value.widgets)) {
      if (!DESIGN_WIDGETS.includes(key as DesignWidget) || !record(entry) || !exact(entry, ['rect', 'base'])) return null;
      const rect = parseRect(entry.rect);
      const base = parseRect(entry.base);
      if (!rect || !base) return null;
      widgets[key as DesignWidget] = { rect, base };
    }
  }
  let instances: Record<string, WidgetDesign> | undefined;
  if (value.instances !== undefined) {
    if (!record(value.instances)) return null;
    instances = {};
    for (const [key, entry] of Object.entries(value.instances)) {
      if (!DESIGN_INSTANCE_KEY.test(key) || !record(entry) || !exact(entry, ['rect', 'base'])) return null;
      const rect = parseRect(entry.rect);
      const entryBase = parseRect(entry.base);
      if (!rect || !entryBase) return null;
      instances[key] = { rect, base: entryBase };
    }
  }
  return { ...(widgets ? { widgets } : {}), ...(instances ? { instances } : {}), main, pc, pcEnabled: value.pcEnabled };
}

function parseLook(value: unknown): StageLook | null {
  return value === 'pack' || value === 'plain' ? value : null;
}

/** 资产 ID：服务端生成（小写十六进制），不接受别的写法 */
const ASSET_ID = /^[\da-f]{32}$/;

function parseAssetRef(value: unknown): AssetRef | null {
  if (!record(value) || !exact(value, ['id', 'type'])) return null;
  if (typeof value.id !== 'string' || !ASSET_ID.test(value.id)) return null;
  if (!ASSET_TYPES.includes(value.type as AssetType)) return null;
  return { id: value.id, type: value.type as AssetType };
}

/** 槽位类型匹配：背景和等待封面只收图片，角色槽另收视频（宿主与预览接收方共用） */
export function slotAcceptsType(slot: AssetSlot, type: AssetType): boolean {
  return slot === 'background' || slot === 'waitingCover' ? !isVideoType(type) : true;
}

function parseAssets(value: unknown): Record<AssetSlot, AssetRef | null> | null {
  if (!record(value) || !exact(value, ASSET_SLOTS as unknown as string[])) return null;
  const out = {} as Record<AssetSlot, AssetRef | null>;
  for (const slot of ASSET_SLOTS) {
    const raw = value[slot];
    if (raw === null) { out[slot] = null; continue; }
    const ref = parseAssetRef(raw);
    if (!ref || !slotAcceptsType(slot, ref.type)) return null;
    out[slot] = ref;
  }
  return out;
}

/** 存储文件与 SSE 里的完整快照 */
export function parseStageDesignSnapshot(value: unknown): StageDesignSnapshot | null {
  if (!record(value) || !exact(value, ['version', 'revision', 'look', 'brand', 'assets', 'layout'])) return null;
  if (value.version !== 1 || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 0) return null;
  const look = parseLook(value.look);
  const brand = parseBrand(value.brand);
  const assets = parseAssets(value.assets);
  const layout = parseLayout(value.layout);
  if (!look || !brand || !assets || !layout) return null;
  return { version: 1, revision: value.revision, look, brand, assets, layout };
}

/**
 * 保存表单：slots 每个槽是 'keep' / 'clear' / {name: 文件部件名}。
 * 文件部件名只用于本轮请求内引用，不进入存储。
 */
export function parseStageDesignForm(value: unknown): StageDesignForm | null {
  if (!record(value) || !exact(value, ['look', 'brand', 'slots', 'layout'])) return null;
  const look = parseLook(value.look);
  const brand = parseBrand(value.brand);
  const layout = parseLayout(value.layout);
  if (!look || !brand || !layout) return null;
  if (!record(value.slots) || !exact(value.slots, ASSET_SLOTS as unknown as string[])) return null;
  const slots = {} as Record<AssetSlot, SlotIntent>;
  const names = new Set<string>();
  for (const slot of ASSET_SLOTS) {
    const raw = value.slots[slot];
    if (raw === 'keep' || raw === 'clear') { slots[slot] = raw; continue; }
    if (!record(raw) || !exact(raw, ['name']) || typeof raw.name !== 'string' || !/^[\w-]{1,64}$/.test(raw.name)) return null;
    if (names.has(raw.name)) return null;
    names.add(raw.name);
    slots[slot] = { name: raw.name };
  }
  return { look, brand, slots, layout };
}

// ── 几何辅助 ─────────────────────────────────────────

/**
 * 角色素材槽选择（正式舞台渲染与编辑器参考预览共用）：发言中且配了说话素材才用说话槽，
 * 其余情况（包括说话槽清空后）跟随待机槽。两处必须走同一函数，参考预览才和舞台一致。
 */
export function characterSlotOf(assets: Record<AssetSlot, AssetRef | null>, duringLine: boolean): AssetSlot {
  return duringLine && assets.speaking ? 'speaking' : 'idle';
}

/** 两块矩形相交面积（归一化坐标） */
export function rectIntersection(a: DesignRect, b: DesignRect): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/**
 * PC 层和当前模板字幕区重叠过多（超过 PC 层的一半）时给编辑器的提示：
 * 字幕在 video/game 布局里通常更宽，取平时和放视频时两个位置里更靠下的一条。
 */
export function subtitleOverlapRatio(pc: DesignRect, subtitleRects: DesignRect[]): number {
  const area = pc.w * pc.h;
  if (area <= 0) return 0;
  return Math.max(0, ...subtitleRects.map((r) => rectIntersection(pc, r))) / area;
}

/** 布局值是否和已保存的一致（保存按钮的未修改判定用） */
export function sameRect(a: DesignRect, b: DesignRect): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

// ── 编辑器草稿预览校验（REQ-023）：结构与 v1 快照一致，素材 id 为编辑器本地引用 ──

const PREVIEW_DRAFT_ID = /^draft-(background|waitingCover|idle|speaking)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SERVER_ASSET_ID = /^[\da-f]{32}$/;

/**
 * 编辑器推给预览页的草稿校验（复用快照结构校验与槽位规则）：
 * 形状与 parseStageDesignSnapshot 相同；素材 id 允许两种——服务端资产 id（32 位十六进制，
 * 「保留已保存槽」）或编辑器本地引用（`draft-<槽位名>`，本地文件对象 URL）；
 * 槽位素材类型按槽位规则复核。返回校验通过的草稿与引用的本地 id 集合。
 */
export function parseStagePreviewDraft(value: unknown): { draft: StageDesignSnapshot; localIds: string[] } | null {
  if (!record(value) || !exact(value, ['version', 'revision', 'look', 'brand', 'assets', 'layout'])) return null;
  if (value.version !== 1 || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 0) return null;
  const look = parseLook(value.look);
  const brand = parseBrand(value.brand);
  const layout = parseLayout(value.layout);
  if (!look || !brand || !layout) return null;
  if (!record(value.assets) || !exact(value.assets, ASSET_SLOTS as unknown as string[])) return null;
  const assets = {} as Record<AssetSlot, AssetRef | null>;
  const localIds: string[] = [];
  for (const slot of ASSET_SLOTS) {
    const raw = value.assets[slot];
    if (raw === null) { assets[slot] = null; continue; }
    if (!record(raw) || !exact(raw, ['id', 'type'])) return null;
    if (typeof raw.id !== 'string' || !(PREVIEW_DRAFT_ID.exec(raw.id)?.[1] === slot || SERVER_ASSET_ID.test(raw.id))) return null;
    if (!ASSET_TYPES.includes(raw.type as AssetType)) return null;
    const ref = { id: raw.id as string, type: raw.type as AssetType };
    if (!slotAcceptsType(slot, ref.type)) return null;
    assets[slot] = ref;
    if (PREVIEW_DRAFT_ID.test(ref.id)) localIds.push(ref.id);
  }
  return { draft: { version: 1, revision: value.revision, look, brand, assets, layout }, localIds };
}
