/**
 * 分层骨骼动画的纯求值层：rig / 动作文件的解析校验、姿态采样、混合。
 * 不碰 DOM（组件在 PuppetCharacter.tsx），vitest 直接喂 fixture。
 *
 * 坐标系：rig.canvas 是角色框（决定宽高比），层的位置/枢轴都是框内像素。
 * 动作轨迹值：rot（度，CSS 顺时针）、tx/ty（框内像素，屏幕方向）、sx（水平缩放）。
 * 时间毫秒；循环动作在 duration 处回卷（首尾关键帧相等 = 接缝无跳变）。
 */

export interface PuppetLayer {
  id: string;
  file: string;
  z: number;
  x: number;
  y: number;
  w: number;
  h: number;
  pivot: [number, number];
  /** 静态层（底板、胯）：组件跳过它的逐帧写入 */
  static?: boolean;
}

export interface PuppetRig {
  version: number;
  canvas: [number, number];
  layers: PuppetLayer[];
}

export type TrackKeys = Array<[number, number]>;

export interface MotionDef {
  version: number;
  loop: boolean;
  duration: number;
  tracks: Record<string, Partial<Record<'rot' | 'tx' | 'ty' | 'sx', TrackKeys>>>;
}

/** 一帧姿态：层 id → 变换；没有轨迹的层缺省为静止 */
export type Pose = Record<string, { rot: number; tx: number; ty: number; sx: number }>;

const MAX_TRACKS_PER_LAYER = 4;
const MAX_LAYERS = 32;
const MAX_KEYS = 64;
const MAX_DURATION_MS = 30_000;

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** 解析轨迹关键帧：升序毫秒 + 有限数值，超界拒收（防坏包把播放器卡死） */
function parseKeys(raw: unknown): TrackKeys | null {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > MAX_KEYS) return null;
  const out: TrackKeys = [];
  let prev = -1;
  for (const point of raw) {
    if (!Array.isArray(point) || point.length !== 2 || !finite(point[0]) || !finite(point[1])) return null;
    const [t, v] = point;
    if (t < 0 || t <= prev) return null;
    prev = t;
    out.push([t, v]);
  }
  return out;
}

export function parseRig(raw: unknown): PuppetRig | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.version !== 1 || !Array.isArray(r.canvas) || r.canvas.length !== 2 || !r.canvas.every(finite)) return null;
  const [w, h] = r.canvas as number[];
  if (w <= 0 || h <= 0 || w > 8192 || h > 8192) return null;
  if (!Array.isArray(r.layers) || r.layers.length === 0 || r.layers.length > MAX_LAYERS) return null;
  const layers: PuppetLayer[] = [];
  for (const item of r.layers) {
    if (typeof item !== 'object' || item === null) return null;
    const l = item as Record<string, unknown>;
    if (typeof l.id !== 'string' || !l.id || typeof l.file !== 'string' || !l.file) return null;
    if (!['z', 'x', 'y', 'w', 'h'].every((k) => finite(l[k]))) return null;
    if (!Array.isArray(l.pivot) || l.pivot.length !== 2 || !l.pivot.every(finite)) return null;
    const { z, x, y, w: lw, h: lh } = l as unknown as Record<'z' | 'x' | 'y' | 'w' | 'h', number>;
    if (lw <= 0 || lh <= 0) return null;
    layers.push({ id: l.id, file: l.file, z, x, y, w: lw, h: lh, pivot: l.pivot as [number, number], static: l.static === true });
  }
  return { version: 1, canvas: [w, h], layers };
}

export function parseMotion(raw: unknown): MotionDef | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const m = raw as Record<string, unknown>;
  if (m.version !== 1 || !finite(m.duration) || (m.duration as number) <= 0 || (m.duration as number) > MAX_DURATION_MS) return null;
  if (typeof m.loop !== 'boolean' || typeof m.tracks !== 'object' || m.tracks === null) return null;
  const tracks: MotionDef['tracks'] = {};
  for (const [layer, props] of Object.entries(m.tracks)) {
    if (typeof props !== 'object' || props === null) return null;
    const entries = Object.entries(props as Record<string, unknown>);
    if (entries.length === 0 || entries.length > MAX_TRACKS_PER_LAYER) return null;
    const parsed: Partial<Record<'rot' | 'tx' | 'ty' | 'sx', TrackKeys>> = {};
    for (const [prop, keys] of entries) {
      if (prop !== 'rot' && prop !== 'tx' && prop !== 'ty' && prop !== 'sx') return null;
      const parsedKeys = parseKeys(keys);
      if (!parsedKeys) return null;
      parsed[prop] = parsedKeys;
    }
    tracks[layer] = parsed;
  }
  return { version: 1, loop: m.loop, duration: m.duration, tracks };
}

/** 余弦缓动（两端静止、中段最快），关键帧之间的默认手感 */
export function ease(t: number): number {
  return 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, t)));
}

/**
 * 原生画布 → 渲染盒的等比投影系数（盒宽 / 画布宽）。
 * rig 坐标都是框内原生像素；渲染盒宽由槽位摆位（模板、按角色覆盖、舞台设计实例覆盖）决定，
 * 可能远小于画布——层盒和位移必须一起按这个系数缩放，动作几何才不裁切、不变形。
 * 盒宽或画布宽无效（0/负/非有限）返回 null：调用方保持上一次的系数。
 */
export function puppetScale(boxWidth: number, canvasWidth: number): number | null {
  if (!finite(boxWidth) || !finite(canvasWidth) || boxWidth <= 0 || canvasWidth <= 0) return null;
  return boxWidth / canvasWidth;
}

/** 采样一条轨迹；t 已在 [0, duration] 内 */
export function sampleTrack(keys: TrackKeys, t: number): number {
  if (t <= keys[0][0]) return keys[0][1];
  const last = keys[keys.length - 1];
  if (t >= last[0]) return last[1];
  for (let i = 1; i < keys.length; i += 1) {
    const [t1, v1] = keys[i];
    if (t <= t1) {
      const [t0, v0] = keys[i - 1];
      const f = (t - t0) / Math.max(1e-6, t1 - t0);
      return v0 + (v1 - v0) * ease(f);
    }
  }
  return last[1];
}

const ZERO_PART = { rot: 0, tx: 0, ty: 0, sx: 1 } as const;

/** 动作在 t 毫秒的姿态。循环动作回卷；一次性动作尾部保持（最后关键帧值） */
export function poseOf(motion: MotionDef, tMs: number, base: Pose = {}): Pose {
  const t = motion.loop ? ((tMs % motion.duration) + motion.duration) % motion.duration : Math.min(Math.max(0, tMs), motion.duration);
  const pose: Pose = { ...base };
  for (const [layer, props] of Object.entries(motion.tracks)) {
    const p: { rot: number; tx: number; ty: number; sx: number } = { ...ZERO_PART, ...pose[layer] };
    for (const [prop, keys] of Object.entries(props)) {
      if (keys) p[prop as 'rot' | 'tx' | 'ty' | 'sx'] = sampleTrack(keys, t);
    }
    pose[layer] = p;
  }
  return pose;
}

/** 两个姿态的线性混合（切换动作时的过渡）；only 层缺省按静止补齐 */
export function blendPose(from: Pose, to: Pose, f: number): Pose {
  const k = Math.min(1, Math.max(0, f));
  const out: Pose = { ...to };
  for (const layer of new Set([...Object.keys(from), ...Object.keys(to)])) {
    const a = { ...ZERO_PART, ...from[layer] };
    const b = { ...ZERO_PART, ...to[layer] };
    out[layer] = {
      rot: a.rot + (b.rot - a.rot) * k,
      tx: a.tx + (b.tx - a.tx) * k,
      ty: a.ty + (b.ty - a.ty) * k,
      sx: a.sx + (b.sx - a.sx) * k,
    };
  }
  return out;
}
