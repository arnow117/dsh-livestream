// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 等待画面活值勤（fix2）：未开播/零语音时右侧直接播值勤循环，干净背景避免与静态合成图重影。
// 优先级与回退语义：主人封面 > 活值勤 > 静态合成图 > 无插画；骨骼资产失败退回静态图；
// 无骨骼包（大肥鱼等）维持静态图行为不变。摆位数学（waitingPuppetRect）纯函数单测。

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const puppetCalls: Array<{ id: string; failed: boolean }> = [];
let puppetFailNext = false;

vi.mock('../src/stage/PuppetCharacter', () => ({
  // 桩：记录挂载；标志打开时提交后立即上报资产失败（模拟骨骼资产加载失败回退）
  PuppetCharacter: ({ character, onFailed }: { character: { id: string }; onFailed?: () => void }) => {
    const { useEffect } = React;
    puppetCalls.push({ id: character.id, failed: puppetFailNext });
    const failed = puppetFailNext;
    useEffect(() => {
      if (failed) onFailed?.();
    }, [failed, onFailed]);
    return <div className="puppet-stub" data-id={character.id} />;
  },
}));

const fixture = vi.hoisted(() => ({
  state: null as Record<string, unknown> | null,
  root: null as { unmount(): void } | null,
}));

vi.mock('../src/stage/store', () => ({
  confirmManagedDom: () => {},
  assetUrl: (_kind: string, id: string, file: string) => `/pkg/${id}/${file}`,
  connect: () => {},
  preview: false,
  unlockAudio: () => {},
  subscribe: () => () => {},
  getState: () => fixture.state,
  dropAlert: () => {},
  energy: () => 0,
  litChars: () => '',
  mediaUrl: () => '',
  riceOf: () => ({ grains: '0' }),
  reportMedia: () => {},
  token: '',
  currentWatcherId: () => '',
  registerLocalStageCommand: () => {},
  registerLocalStageInvalidate: () => {},
}));
vi.mock('../src/stage/effects', () => ({ Effects: () => null }));
vi.mock('react-dom/client', async (load) => {
  const actual = await load<typeof import('react-dom/client')>();
  return { ...actual, createRoot: (...args: Parameters<typeof actual.createRoot>) => {
    const root = actual.createRoot(...args);
    fixture.root = root;
    return root;
  } };
});

import { waitingPuppetRect } from '../src/stage/layout';
import { defaultStageDesign } from '../src/shared/stageDesign';
import type { CharacterManifest } from '../src/stage/protocol';

const puppetCharacter: CharacterManifest = {
  format: 1,
  id: 'demo-character',
  name: '示例角色',
  renderer: 'clips',
  puppet: {
    version: 1,
    size: [720, 1260],
    rig: 'motion/rig.json',
    motions: { duty: 'motion/duty.json' },
    talk: { short: 'duty', long: 'duty', longMs: 6500 },
    idle: 'duty',
    waiting: { cx: 1495, footY: 1058, height: 968 },
  },
  clips: { size: [720, 1260], idle: 'idle.webm', talk: 'talk.webm', moods: {} },
  art: {
    waiting: 'art/waiting.jpg',
    'waiting-clean': 'art/waiting-clean.jpg',
    sleep: 'art/sleep.webp',
  },
};

const plainCharacter: CharacterManifest = {
  format: 1,
  id: 'fatfish',
  name: '大肥鱼',
  renderer: 'clips',
  clips: { size: [670, 800], idle: 'idle.webm', talk: 'talk.webm', moods: {} },
  art: { waiting: 'art/waiting.jpg', sleep: 'art/sleep.webp' },
};

function stageState(character: CharacterManifest | null, design = defaultStageDesign()): Record<string, unknown> {
  return {
    template: {
      id: 'demo-character', canvas: [1920, 1080], theme: {},
      widgets: [
        { type: 'status', x: 40, y: 30 },
        { type: 'character', x: 760, y: 300, w: 400, h: 500 },
        { type: 'scene', x: 0, y: 0, w: 1920, h: 1080 },
      ],
      layouts: { video: [{ type: 'video', x: 0, y: 0 }], game: [{ type: 'game', x: 0, y: 0 }] },
    },
    needsClick: false, media: null, game: null, line: null,
    phase: 'waiting', online: 2, notice: '', board: '', orders: [], chats: [], term: [], alerts: [],
    character, design,
  };
}

async function renderStage(state: Record<string, unknown>): Promise<HTMLElement> {
  fixture.state = state;
  document.body.innerHTML = '<div id="root"></div>';
  // jsdom 没实现媒体播放（play 返回 undefined，.catch 直接炸）：补原型桩
  HTMLMediaElement.prototype.play = () => Promise.resolve();
  HTMLMediaElement.prototype.pause = () => {};
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => '' })));
  await act(async () => { await import('../src/stage/main'); });
  return document.getElementById('root')!;
}

afterEach(async () => {
  if (fixture.root) await act(async () => fixture.root?.unmount());
  fixture.root = null;
  document.body.replaceChildren();
  vi.resetModules();
  vi.unstubAllGlobals();
  puppetCalls.length = 0;
  puppetFailNext = false;
});

describe('waitingPuppetRect', () => {
  it('按身高等比、靴底落 footY、水平居中 cx', () => {
    const rect = waitingPuppetRect([720, 1260], { cx: 1495, footY: 1058, height: 968 });
    expect(rect).not.toBeNull();
    expect(rect!.height).toBe(968);
    expect(rect!.width).toBeCloseTo((720 / 1260) * 968, 6);
    expect(rect!.left).toBeCloseTo(1495 - rect!.width / 2, 6);
    expect(rect!.top).toBe(1058 - 968);
  });

  it('非法输入返回 null（尺寸或身高非正、坐标非有限）', () => {
    expect(waitingPuppetRect([0, 1260], { cx: 100, footY: 100, height: 100 })).toBeNull();
    expect(waitingPuppetRect([720, 0], { cx: 100, footY: 100, height: 100 })).toBeNull();
    expect(waitingPuppetRect([720, 1260], { cx: 100, footY: 100, height: 0 })).toBeNull();
    expect(waitingPuppetRect([720, 1260], { cx: Number.NaN, footY: 100, height: 100 })).toBeNull();
    expect(waitingPuppetRect([720, 1260], { cx: 100, footY: Number.POSITIVE_INFINITY, height: 100 })).toBeNull();
  });
});

describe('Waiting 活值勤回退语义', () => {
  it('骨骼包 + 干净背景：右侧播活值勤（无静态合成图、无重影），等待卡保留', async () => {
    const el = await renderStage(stageState(puppetCharacter));
    expect(el.querySelector('.ls-wait-live')).toBeTruthy();
    expect(el.querySelector('.ls-wait-puppet .puppet-stub')).toBeTruthy();
    const bg = el.querySelector<HTMLImageElement>('.ls-wait-live .ls-wait-live-bg');
    expect(bg?.getAttribute('src')).toBe('/pkg/demo-character/art/waiting-clean.jpg');
    expect(el.innerHTML).not.toContain('art/waiting.jpg');
    expect(el.querySelector('.ls-wait-card .ls-wait-room')).toBeTruthy();
    const box = el.querySelector<HTMLElement>('.ls-wait-puppet');
    expect(box?.style.width).toBe('553.1428571428572px');
    expect(box?.style.left).toBe('1218.4285714285713px');
  });

  it('主人上传等待封面时封面优先，活值勤与贴纸都不画（原有行为）', async () => {
    const design = { ...defaultStageDesign(), revision: 3, assets: { ...defaultStageDesign().assets, waitingCover: { id: 'cov1' } } };
    const el = await renderStage(stageState(puppetCharacter, design));
    expect(el.querySelector('.ls-wait-live')).toBeNull();
    // 直播画面角色槽（被过场盖住）不在此断言；等待画面里不挂活值勤
    expect(el.querySelector('.ls-wait-puppet')).toBeNull();
    expect(el.innerHTML).toContain('/stage-design-assets/cov1');
  });

  it('无骨骼包（大肥鱼等）：静态合成图行为不变', async () => {
    const el = await renderStage(stageState(plainCharacter));
    expect(el.querySelector('.ls-wait-live')).toBeNull();
    expect(el.querySelector('.puppet-stub')).toBeNull();
    const bg = el.querySelector<HTMLImageElement>('img.ls-scene-bg, video.ls-scene-bg');
    expect(bg?.getAttribute('src')).toBe('/pkg/fatfish/art/waiting.jpg');
    expect(el.innerHTML).toContain('/pkg/fatfish/art/sleep.webp');
  });

  it('骨骼资产加载失败回退静态合成图（onFailed 生效后不再挂载骨骼）', async () => {
    puppetFailNext = true;
    const el = await renderStage(stageState(puppetCharacter));
    expect(puppetCalls.length).toBeGreaterThan(0);
    await act(async () => { await Promise.resolve(); });
    expect(el.querySelector('.ls-wait-live')).toBeNull();
    expect(el.querySelector('.puppet-stub')).toBeNull();
    const bg = el.querySelector<HTMLImageElement>('img.ls-scene-bg');
    expect(bg?.getAttribute('src')).toBe('/pkg/demo-character/art/waiting.jpg');
  });
});
