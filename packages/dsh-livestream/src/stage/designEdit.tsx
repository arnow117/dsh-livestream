import React, { useRef, useSyncExternalStore } from 'react';
import { parseRect, type DesignMode, type DesignRect, type DesignWidget, type WidgetDesign } from '../shared/stageDesign';

const params = new URLSearchParams(location.search);
export const designEditing = params.get('preview') === '1' && params.get('draft') === '1' && !!params.get('draftOrigin') && window.parent !== window;
const origin = params.get('draftOrigin') ?? '';
type Target = DesignWidget | 'pc' | 'main';

// ── 编辑目标（REQ-023 / FEAT-020）：布局挂件/控件与调整主画布分成两个显式模式 ──
// 满幅主画布和挂件、PC 层在画布上合法重叠，靠把手摆位或层级永远分不出「这一下想调谁」；
// 编辑器用可见的模式切换区分：控件模式（默认）主画布完全不参与指针，主画布模式整个预览
// 区域都用于整组挪动/缩放（控件让出指针）。正式舞台不挂任何编辑交互，不受影响。

/** 编辑目标：widgets=布置控件（挂件、等待卡、本机音视频），main=调整主画布 */
export type DesignEditTarget = 'widgets' | 'main';

let editTarget: DesignEditTarget = 'widgets';
const editTargetSubscribers = new Set<() => void>();

/** 宿主切模式（store.ts 的消息监听转发）；编辑中重渲染，控件和主画布的交互面随之切换 */
export function setDesignEditTarget(target: DesignEditTarget): void {
  if (editTarget === target) return;
  editTarget = target;
  for (const notify of editTargetSubscribers) notify();
  // 诊断与 e2e 可见：根节点记录当前编辑目标
  try { document.documentElement.dataset.designEditTarget = target; } catch { /* 非浏览器环境 */ }
}

export function subscribeDesignEditTarget(notify: () => void): () => void {
  editTargetSubscribers.add(notify);
  return () => { editTargetSubscribers.delete(notify); };
}

export function currentDesignEditTarget(): DesignEditTarget {
  return editTarget;
}

// 编辑器预览页根节点记录当前编辑目标（初始即 widgets；诊断与 e2e 可见）
if (designEditing) {
  try { document.documentElement.dataset.designEditTarget = editTarget; } catch { /* 非浏览器环境 */ }
}

/** 渲染层读当前编辑目标（舞台页 Stage / 挂件槽共用） */
export function useDesignEditTarget(): DesignEditTarget {
  return useSyncExternalStore(subscribeDesignEditTarget, currentDesignEditTarget);
}

/** 宿主 → 编辑器预览：切换编辑目标（布置控件 ↔ 调整主画布） */
export interface StageEditTargetMessage {
  type: 'dsh-stage-edit-target';
  target: DesignEditTarget;
}
const TARGET_NAMES: Record<Target, string> = {
  status: '状态', 'ai-label': 'AI 标识', board: '告示板', chat: '弹幕', character: '角色', subtitle: '字幕',
  rice: '米粒', alerts: '提醒', terminal: '终端', reply: '回复', video: '视频', game: '游戏', orders: '点单',
  waiting: '等待内容', notice: '滚动通知', pc: '本机音视频', main: '主画布',
};

/** 模板挂件实例的覆盖值坐标：编辑器按 模板|模式|实例 区分写入（waiting/notice/pc/main 不带） */
export interface DesignEditInstance {
  template: string;
  mode: DesignMode;
  key: string;
}

/** 编辑器预览 → 宿主：拖拽/键盘改出的挂件或区域矩形 */
export interface StageLayoutEditMessage {
  type: 'dsh-stage-layout-edit';
  target: Target;
  rect: DesignRect;
  base: DesignRect;
  instance?: DesignEditInstance;
}

/** 宿主 → 编辑器预览：保存提交期间的编辑锁（指针与键盘编辑都停，失败解锁保留草稿） */
export interface StageDraftLockMessage {
  type: 'dsh-stage-draft-lock';
  locked: boolean;
}

/** 提交期间的编辑锁：宿主在保存开始/结束时经 postMessage 同步（store.ts 转发） */
let draftLocked = false;
/** 在途拖拽的指针捕获：锁到来时立刻释放，不等下一次移动 */
let activeCapture: { element: HTMLElement; pointerId: number } | null = null;
/** 锁每开始一次就换一个纪元：解锁后旧手势（同指针还在移动）按纪号作废，不会意外恢复 */
let lockEpoch = 0;

export function setDesignLocked(locked: boolean): void {
  if (locked) {
    if (!draftLocked) lockEpoch++;
    const capture = activeCapture;
    activeCapture = null;
    if (capture) {
      try { capture.element.releasePointerCapture(capture.pointerId); } catch { /* 指针已经不在捕获状态 */ }
    }
  }
  draftLocked = locked;
  // 测试与诊断可见的锁状态（编辑器预览页根节点）
  try { document.documentElement.dataset.designLocked = String(locked); } catch { /* 非浏览器环境 */ }
}

/** 主画布区和 PC 层相对舞台区域取归一化坐标；模板挂件相对画布 */
function frameSelectorOf(target: Target): string {
  return target === 'pc' || target === 'main' ? '.ls-stage-area' : '.ls-canvas';
}

/** 只由编辑器预览调用，实际画布元素在相同缩放坐标下测量。 */
export function useDesignDrag(target: Target, value?: WidgetDesign | DesignRect, instance?: DesignEditInstance) {
  const ref = useRef<HTMLDivElement>(null);
  const active = useRef<{ id: number; x: number; y: number; rect: DesignRect; base: DesignRect; width: number; height: number; resize: boolean; epoch: number } | null>(null);
  const post = (rect: DesignRect, base: DesignRect) => {
    // 编辑器预览页的诊断计数（e2e 用）：子页实际发出的布局编辑消息数
    try { const w = window as { __designPostCount?: number }; w.__designPostCount = (w.__designPostCount ?? 0) + 1; } catch { /* 非浏览器环境 */ }
    window.parent.postMessage({ type: 'dsh-stage-layout-edit', target, rect, base, ...(instance ? { instance } : {}) } satisfies StageLayoutEditMessage, origin);
  };
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!designEditing || draftLocked || (event.pointerType === 'mouse' && event.button !== 0)) return;
    const element = ref.current;
    const canvas = element?.closest(frameSelectorOf(target));
    if (!element || !canvas) return;
    const frame = canvas.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    if (!frame.width || !frame.height || !box.width || !box.height) return;
    const measured = { x: Math.max(0, (box.left - frame.left) / frame.width), y: Math.max(0, (box.top - frame.top) / frame.height), w: Math.min(1, box.width / frame.width), h: Math.min(1, box.height / frame.height) };
    measured.x = Math.min(measured.x, 1 - measured.w);
    measured.y = Math.min(measured.y, 1 - measured.h);
    const current = value && 'rect' in value ? value.rect : value;
    const rect = current ?? measured;
    const base = value && 'base' in value ? value.base : measured;
    active.current = { id: event.pointerId, x: event.clientX, y: event.clientY, rect, base, width: frame.width, height: frame.height, resize: (event.target as HTMLElement).closest('[data-design-resize]') !== null, epoch: lockEpoch };
    activeCapture = { element, pointerId: event.pointerId };
    element.setPointerCapture(event.pointerId);
    // 真实点选聚焦：pointerdown 的 preventDefault 会拦下浏览器默认焦点，这里显式补上（方向键编辑跟手）
    element.focus({ preventScroll: true });
    event.preventDefault(); event.stopPropagation();
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = active.current;
    if (!drag || drag.id !== event.pointerId) return;
    // 提交已开始（或已经结束）：这个手势按开始时的纪号作废——锁立即释放过捕获，解锁后也不恢复
    if (draftLocked || drag.epoch !== lockEpoch) { active.current = null; return; }
    const dx = (event.clientX - drag.x) / drag.width;
    const dy = (event.clientY - drag.y) / drag.height;
    const clamp = (v: number, min: number, max: number) => Math.round(Math.max(min, Math.min(max, v)) * 1e6) / 1e6;
    const rect = drag.resize
      ? { ...drag.rect, w: clamp(drag.rect.w + dx, 0.01, 1 - drag.rect.x), h: clamp(drag.rect.h + dy, 0.01, 1 - drag.rect.y) }
      : { ...drag.rect, x: clamp(drag.rect.x + dx, 0, 1 - drag.rect.w), y: clamp(drag.rect.y + dy, 0, 1 - drag.rect.h) };
    const base = parseRect(drag.base);
    if (base && parseRect(rect)) post(rect, base);
    event.preventDefault(); event.stopPropagation();
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!designEditing || draftLocked || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    const element = ref.current;
    const canvas = element?.closest(frameSelectorOf(target));
    if (!element || !canvas) return;
    const frame = canvas.getBoundingClientRect(), box = element.getBoundingClientRect();
    if (!frame.width || !frame.height || !box.width || !box.height) return;
    const measured = { x: Math.max(0, (box.left - frame.left) / frame.width), y: Math.max(0, (box.top - frame.top) / frame.height), w: Math.min(1, box.width / frame.width), h: Math.min(1, box.height / frame.height) };
    measured.x = Math.min(measured.x, 1 - measured.w); measured.y = Math.min(measured.y, 1 - measured.h);
    const rect = value && 'rect' in value ? value.rect : value ?? measured;
    const base = value && 'base' in value ? value.base : measured;
    const dx = event.key === 'ArrowRight' ? .01 : event.key === 'ArrowLeft' ? -.01 : 0;
    const dy = event.key === 'ArrowDown' ? .01 : event.key === 'ArrowUp' ? -.01 : 0;
    const clamp = (n: number, min: number, max: number) => Math.round(Math.max(min, Math.min(max, n)) * 1e6) / 1e6;
    const next = event.shiftKey
      ? { ...rect, w: clamp(rect.w + dx, .01, 1 - rect.x), h: clamp(rect.h + dy, .01, 1 - rect.y) }
      : { ...rect, x: clamp(rect.x + dx, 0, 1 - rect.w), y: clamp(rect.y + dy, 0, 1 - rect.h) };
    if (parseRect(base) && parseRect(next)) post(next, base);
    event.preventDefault(); event.stopPropagation();
  };
  const finish = (event: React.PointerEvent<HTMLDivElement>) => {
    if (active.current?.id === event.pointerId) active.current = null;
    if (activeCapture?.pointerId === event.pointerId) activeCapture = null;
  };
  return { ref, onPointerDown, onPointerMove, onPointerUp: finish, onPointerCancel: finish, onKeyDown, tabIndex: 0, role: 'button' as const, 'aria-label': `${TARGET_NAMES[target]}：方向键移动，Shift 加方向键缩放` };
}

export function DesignHandle({ variant }: { variant?: 'main' }) {
  const main = variant === 'main';
  return designEditing ? <span className={`ls-design-handle${main ? ' ls-design-handle-main' : ''}`} data-design-resize="true" aria-label={main ? '拖动缩放主画布' : '拖动右下角缩放'} /> : null;
}
