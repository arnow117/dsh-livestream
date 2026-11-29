/**
 * 分层骨骼动画（puppet）：rig/动作解析校验、姿态采样与混合、动作决策状态机、
 * 渲染器分发与原版回退基线（puppet 资产坏 → clips 照常；无 puppet 字段的旧包不变）。
 */

// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { blendPose, ease, parseMotion, parseRig, poseOf, puppetScale, sampleTrack } from '../src/stage/puppetRig';
import { advanceIfDue, decideMotion, type DirectorInputs, type PuppetDirectorState } from '../src/stage/puppetDirector';
import type { CharacterManifest } from '../src/stage/protocol';

const RIG = {
  version: 1,
  canvas: [670, 800],
  layers: [
    { id: 'base', file: 'layers/base.webp', z: 0, x: 0, y: 64, w: 670, h: 737, pivot: [335, 368], static: true },
    { id: 'torso', file: 'layers/torso.webp', z: 4, x: 156, y: 204, w: 386, h: 537, pivot: [187, 509] },
    { id: 'head', file: 'layers/head.webp', z: 9, x: 213, y: 3, w: 300, h: 263, pivot: [131, 262] },
  ],
};

const LOOP = {
  version: 1, loop: true, duration: 5200,
  tracks: { head: { rot: [[0, 0], [1300, -0.5], [2600, 0], [5200, 0]] } },
};
const ONESHOT = {
  version: 1, loop: false, duration: 900,
  tracks: { head: { ty: [[0, 0], [280, -5], [900, -5]] } },
};

describe('parseRig / parseMotion 校验', () => {
  it('收下合法 rig 与动作', () => {
    expect(parseRig(RIG)?.layers).toHaveLength(3);
    expect(parseMotion(LOOP)?.duration).toBe(5200);
    expect(parseMotion(ONESHOT)?.loop).toBe(false);
  });

  it.each([
    ['缺 layers', { ...RIG, layers: [] }],
    ['层宽非正', { ...RIG, layers: [{ ...RIG.layers[0], w: 0 }] }],
    ['pivot 不是二元组', { ...RIG, layers: [{ ...RIG.layers[0], pivot: [1] }] }],
    ['画布缺失', { ...RIG, canvas: [670] }],
    ['非对象', 'rig'],
  ])('坏 rig 拒收：%s', (_name, raw) => {
    expect(parseRig(raw)).toBeNull();
  });

  it.each([
    ['时长非正', { ...LOOP, duration: 0 }],
    ['时长超界', { ...LOOP, duration: 31_000 }],
    ['关键帧未按时间升序', { ...LOOP, tracks: { head: { rot: [[100, 1], [50, 2], [3000, 0]] } } }],
    ['轨迹属性不认识', { ...LOOP, tracks: { head: { skew: [[0, 0], [100, 1]] } } }],
    ['单关键帧', { ...LOOP, tracks: { head: { rot: [[0, 0]] } } }],
    ['tracks 缺失', { version: 1, loop: true, duration: 1000 }],
  ])('坏动作拒收：%s', (_name, raw) => {
    expect(parseMotion(raw)).toBeNull();
  });
});

describe('姿态采样', () => {
  it('余弦缓动两端为 0、中点为 0.5', () => {
    expect(ease(0)).toBe(0);
    expect(ease(0.5)).toBeCloseTo(0.5);
    expect(ease(1)).toBe(1);
  });

  it('关键帧间插值、两端钳制', () => {
    const keys: Array<[number, number]> = [[0, 0], [1000, 10]];
    expect(sampleTrack(keys, 500)).toBeCloseTo(5);
    expect(sampleTrack(keys, -5)).toBe(0);
    expect(sampleTrack(keys, 2000)).toBe(10);
  });

  it('循环动作在 duration 处与 0 时刻接缝一致（无跳变）', () => {
    const atZero = poseOf(LOOP, 0);
    const atEnd = poseOf(LOOP, 5200);
    expect(atEnd.head.rot).toBe(atZero.head.rot);
    const nearEnd = poseOf(LOOP, 5150);
    const justAfter = poseOf(LOOP, 5250); // 回卷到 50ms
    expect(Math.abs(nearEnd.head.rot - justAfter.head.rot)).toBeLessThan(0.2);
  });

  it('一次性动作尾部保持最后一帧', () => {
    expect(poseOf(ONESHOT, 5000).head.ty).toBe(-5);
    expect(poseOf(ONESHOT, -1).head.ty).toBe(0);
  });

  it('混合是线性插值', () => {
    const from = { head: { rot: 0, tx: 0, ty: 0, sx: 1 } };
    const to = { head: { rot: 10, tx: -6, ty: 4, sx: 0.95 } };
    const mid = blendPose(from, to, 0.5);
    expect(mid.head.rot).toBeCloseTo(5);
    expect(mid.head.tx).toBeCloseTo(-3);
    expect(mid.head.sx).toBeCloseTo(0.975);
    expect(blendPose(from, to, 1).head.rot).toBe(10);
  });
});

function inputs(over: Partial<DirectorInputs> = {}): DirectorInputs {
  return {
    line: null,
    reaction: null,
    reactionMotions: { nod: 'ack', alert: 'alert' },
    available: new Set(['duty', 'attend', 'talk', 'talk-long', 'settle', 'ack', 'alert']),
    idle: 'duty',
    intro: 'attend',
    settle: 'settle',
    talkShort: 'talk',
    talkLong: 'talk-long',
    longMs: 6500,
    durations: { duty: 0, attend: 900, talk: 0, 'talk-long': 0, settle: 2600, ack: 1600, alert: 2400 },
    ...over,
  };
}

const shortLine = { id: 'l1', durationMs: 3000 };
const longLine = { id: 'l2', durationMs: 9000 };

describe('动作决策状态机', () => {
  it('挂载后进值勤待机', () => {
    const s = decideMotion(null, inputs(), 0);
    expect(s.motion).toBe('duty');
    expect(s.autoNext).toBeNull();
    expect(s.lineId).toBeNull();
  });

  it('开口：先 intro 再接短句说话', () => {
    const s = decideMotion(null, inputs({ line: shortLine }), 100);
    expect(s.motion).toBe('attend');
    expect(s.autoNext).toBe('talk');
    expect(s.lineId).toBe('l1');
    const due = advanceIfDue(s, inputs({ line: shortLine }), 1100);
    expect(due?.motion).toBe('talk');
    expect(due?.autoNext).toBeNull();
  });

  it('长句直接点名 talk-long', () => {
    const intro = decideMotion(null, inputs({ line: longLine }), 100);
    expect(intro.autoNext).toBe('talk-long');
  });

  it('同一句决策幂等（不重播 intro）', () => {
    const inp = inputs({ line: shortLine });
    const first = decideMotion(null, inp, 100);
    expect(decideMotion(first, inp, 300)).toBe(first);
  });

  it('连续两句：保持说话动作、不重播 intro', () => {
    const inp = inputs({ line: shortLine });
    let s: PuppetDirectorState | null = decideMotion(null, inp, 0);
    s = advanceIfDue(s!, inp, 1000); // intro 完 → talk
    const second = inputs({ line: { id: 'l1b', durationMs: 3200 } });
    const next = decideMotion(s!, second, 4000);
    expect(next.motion).toBe('talk'); // 还是短句
    expect(next.lineId).toBe('l1b');
    expect(next.seq).toBe(s!.seq); // 状态没变
  });

  it('连续句变长句：直接切 talk-long，无 intro', () => {
    const inp = inputs({ line: shortLine });
    let s: PuppetDirectorState | null = decideMotion(null, inp, 0);
    s = advanceIfDue(s!, inp, 1000);
    const next = decideMotion(s!, inputs({ line: longLine }), 4000);
    expect(next.motion).toBe('talk-long');
    expect(next.autoNext).toBeNull();
  });

  it('说完进收势，收势完回待机', () => {
    const inp = inputs({ line: shortLine });
    let s = decideMotion(null, inp, 0);
    s = advanceIfDue(s!, inp, 1000); // talk 中
    const settled = decideMotion(s!, inputs(), 9000);
    expect(settled.motion).toBe('settle');
    expect(settled.autoNext).toBe('duty');
    const done = advanceIfDue(settled, inputs(), 12000);
    expect(done?.motion).toBe('duty');
    expect(done?.autoNext).toBeNull();
  });

  it('收势未完又开口：优先接话（直接说话动作）', () => {
    const inp = inputs({ line: shortLine });
    let s = decideMotion(null, inp, 0);
    s = advanceIfDue(s!, inp, 1000);
    const settled = decideMotion(s!, inputs(), 9000);
    const resumed = decideMotion(settled, inputs({ line: { id: 'l3', durationMs: 2000 } }), 9800);
    expect(resumed.motion).toBe('talk');
    expect(resumed.autoNext).toBeNull();
  });

  it('没说话时的反应：关注→ack、大礼物→alert，播完回待机', () => {
    const ack = decideMotion(null, inputs({ reaction: { key: 'r1', mood: 'nod' } }), 100);
    expect(ack.motion).toBe('ack');
    expect(ack.autoNext).toBe('duty');
    const alert = decideMotion(null, inputs({ reaction: { key: 'r2', mood: 'alert' } }), 100);
    expect(alert.motion).toBe('alert');
    expect(advanceIfDue(alert, inputs(), 3000)?.motion).toBe('duty');
  });

  it('说话时的反应不抢戏（store 也会拦，这里双保险）', () => {
    const inp = inputs({ line: shortLine });
    const intro = decideMotion(null, inp, 100);
    const during = decideMotion(intro, inputs({ line: shortLine, reaction: { key: 'r3', mood: 'alert' } }), 200);
    expect(during).toBe(intro);
  });

  it('嘉宾说话不算她开口：保持待机', () => {
    const s = decideMotion(null, inputs({ line: { id: 'g1', durationMs: 3000, speaker: 'Claude 小姐' } }), 100);
    expect(s.motion).toBe('duty');
  });

  it('配置坏了落回可播的 idle，不空转', () => {
    const bad = inputs({ available: new Set(['duty']), intro: 'attend', settle: 'settle' });
    const s = decideMotion(null, { ...bad, line: shortLine }, 100);
    expect(s.motion).toBe('duty');
  });

  it('一次性动作没到时间不自动接续', () => {
    const s = decideMotion(null, inputs({ reaction: { key: 'r', mood: 'nod' } }), 100);
    expect(advanceIfDue(s, inputs(), 800)).toBeNull();
  });
});

// ── 渲染分发与回退 ──

const manifest: CharacterManifest = {
  format: 1, id: 'demo-character', name: '示例角色', names: [],
  renderer: 'clips',
  puppet: {
    version: 1, size: [670, 800], rig: 'motion/rig.json',
    motions: { duty: 'motion/duty.json', talk: 'motion/talk.json' },
    talk: { short: 'talk', long: 'talk-long', longMs: 6500 },
    idle: 'duty', intro: 'attend', settle: 'settle',
    reactions: { nod: 'ack' },
  },
  clips: { size: [670, 800], idle: 'idle.webm', talk: 'talk.webm', moods: {} },
};

const store = vi.hoisted(() => {
  let fetchError = false;
  return {
    fetchError,
    setFetchError(v: boolean) { fetchError = v; },
  };
});

vi.mock('../src/stage/store', () => {
  // 快照必须是稳定引用：useSyncExternalStore 每次渲染都比对，每次新对象会死循环
  const snapshot = { line: null, reaction: null };
  return {
    getState: () => snapshot,
    subscribe: () => () => {},
    assetUrl: (_kind: string, id: string, file: string) => `/packs/${id}/${file}`,
  };
});

import { PackCharacter } from '../src/stage/widgets';
import { writePoseVars } from '../src/stage/PuppetCharacter';

describe('PackCharacter 分发', () => {
  let root: Root;
  let host: HTMLElement;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    store.setFetchError(false);
    // jsdom 没实现媒体播放（play 返回 undefined，.catch 直接炸）：补原型桩
    const proto = HTMLMediaElement.prototype as unknown as Record<string, unknown>;
    proto.play = () => Promise.resolve();
    proto.pause = () => {};
    proto.load = () => {};
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const jsonOf = (url: string): unknown => {
    if (url.includes('rig.json')) return RIG;
    if (url.includes('duty.json')) return LOOP;
    return LOOP;
  };

  it('带 puppet 字段：渲染骨骼层（每层一个 img，静态层也在）', async () => {
    const fetchMock = vi.fn(async (url: string) => ({ ok: true, json: async () => jsonOf(url) }) as Response);
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => { root.render(React.createElement(PackCharacter, { character: manifest })); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    const layers = host.querySelectorAll('.ls-puppet-layer');
    expect(layers.length).toBe(RIG.layers.length);
    expect(host.querySelector('.ls-puppet')).not.toBeNull();
    expect((host.querySelector('.ls-character') as HTMLElement).style.aspectRatio).toBe('670 / 800');
    vi.unstubAllGlobals();
  });

  it('puppet 资产失败：回退 clips（video 元素照常播）', async () => {
    const fetchMock = vi.fn(async () => { throw new Error('network'); });
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => { root.render(React.createElement(PackCharacter, { character: manifest })); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(host.querySelector('.ls-clips')).not.toBeNull();
    expect(host.querySelectorAll('video').length).toBeGreaterThan(0);
    vi.unstubAllGlobals();
  });

  it('没有 puppet 字段的角色包完全走原路（大肥鱼兼容）', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const old = { ...manifest, puppet: undefined } as CharacterManifest;
    await act(async () => { root.render(React.createElement(PackCharacter, { character: old })); });
    await act(async () => { await Promise.resolve(); });
    expect(host.querySelector('.ls-clips')).not.toBeNull();
    // clips 自己会预取 webm；断言没有任何 puppet 资产请求
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes('/motion/'))).toBe(false);
    vi.unstubAllGlobals();
  });
});

// ── 原生画布 → 渲染盒的等比投影（全身 720×1260 rig 摆进 540 宽聊天槽/更小的视频游戏小窗不裁切）──

describe('puppetScale 投影系数', () => {
  it('盒宽/画布宽', () => {
    expect(puppetScale(540, 720)).toBeCloseTo(0.75);
    expect(puppetScale(156, 720)).toBeCloseTo(156 / 720);
    expect(puppetScale(720, 720)).toBe(1);
  });
  it.each([
    ['盒宽 0', 0, 720],
    ['盒宽负', -5, 720],
    ['画布宽 0', 540, 0],
    ['非有限', Number.NaN, 720],
  ])('无效输入返回 null：%s', (_name, box, canvas) => {
    expect(puppetScale(box, canvas)).toBeNull();
  });
});

describe('writePoseVars 位移投影', () => {
  const el = () => document.createElement('div');
  it('tx/ty 按系数缩放，rot/sx 原样', () => {
    const e = el();
    writePoseVars(e, { rot: 92, tx: -263.5, ty: 8, sx: 0.95 }, 0.5);
    expect(e.style.getPropertyValue('--rot')).toBe('92.000deg');
    expect(e.style.getPropertyValue('--tx')).toBe('-131.75px');
    expect(e.style.getPropertyValue('--ty')).toBe('4.00px');
    expect(e.style.getPropertyValue('--sx')).toBe('0.9500');
  });
  it('系数 1 时与原生坐标一致（缺省层静止）', () => {
    const e = el();
    writePoseVars(e, undefined, 1);
    expect(e.style.getPropertyValue('--rot')).toBe('0.000deg');
    expect(e.style.getPropertyValue('--tx')).toBe('0.00px');
    expect(e.style.getPropertyValue('--sx')).toBe('1.0000');
  });
});

describe('层盒投影渲染', () => {
  let root: Root;
  let host: HTMLElement;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const proto = HTMLMediaElement.prototype as unknown as Record<string, unknown>;
    proto.play = () => Promise.resolve();
    proto.pause = () => {};
    proto.load = () => {};
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    delete (HTMLElement.prototype as unknown as { clientWidth?: number }).clientWidth;
  });

  const jsonOf = (url: string): unknown => (url.includes('rig.json') ? RIG : LOOP);
  const renderPuppet = async () => {
    const fetchMock = vi.fn(async (url: string) => ({ ok: true, json: async () => jsonOf(url) }) as Response);
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => { root.render(React.createElement(PackCharacter, { character: manifest })); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  };

  it('层盒坐标写成带 var 的 calc（未知盒宽前按 1 兜底）', async () => {
    await renderPuppet();
    const torso = host.querySelectorAll('.ls-puppet-layer')[1] as HTMLElement;
    // RIG 第二层 torso：x156 y204 w386 h537 pivot[187,509]
    expect(torso.style.left).toBe('calc(156px * var(--ls-puppet-s, 1))');
    expect(torso.style.top).toBe('calc(204px * var(--ls-puppet-s, 1))');
    expect(torso.style.width).toBe('calc(386px * var(--ls-puppet-s, 1))');
    expect(torso.style.height).toBe('calc(537px * var(--ls-puppet-s, 1))');
    expect(torso.style.transformOrigin).toBe('calc(187px * var(--ls-puppet-s, 1)) calc(509px * var(--ls-puppet-s, 1))');
    expect(torso.style.zIndex).toBe('4');
    // jsdom 没有布局：clientWidth 0 → 系数不落盘，变量保持缺省
    const puppet = host.querySelector('.ls-puppet') as HTMLElement;
    expect(puppet.style.getPropertyValue('--ls-puppet-s')).toBe('');
  });

  it('ResizeObserver 量到盒宽后：系数 = 盒宽/画布宽 写进变量', async () => {
    class FakeRO {
      static last: FakeRO | null = null;
      cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) { this.cb = cb; FakeRO.last = this; }
      observe() { this.cb([], this as unknown as ResizeObserver); }
      disconnect() {} unobserve() {}
    }
    vi.stubGlobal('ResizeObserver', FakeRO);
    // 335 / 670 = 0.5：半宽聊天槽
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { get: () => 335, configurable: true });
    await renderPuppet();
    const puppet = host.querySelector('.ls-puppet') as HTMLElement;
    expect(puppet.style.getPropertyValue('--ls-puppet-s')).toBe(String(335 / 670));
    FakeRO.last = null;
  });
});
