// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

// 过场整屏真实可见性（FEAT-020 编辑跟随实际场景）：等待画面盖住画布时，底下的告示板/弹幕/角色
// 等挂件与滚动通知不得出现编辑装饰与交互目标；等待→直播→等待来回，编辑目标随之停用与恢复。
// 编辑锁存交互（指针命中、真实拖缩）由 test/e2e-workbench/stage-design-scene-edit.mjs 在真实浏览器验证。

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const fixture = vi.hoisted(() => ({
  editing: false,
  state: {
    template: {
      id: 'scene-edit', canvas: [1920, 1080], theme: {},
      widgets: [
        { type: 'status', x: 40, y: 30 },
        { type: 'board', x: 40, y: 300, w: 420, h: 300 },
        { type: 'chat', x: 1460, y: 300, w: 420, h: 420 },
        { type: 'character', x: 760, y: 300, w: 400, h: 500 },
        { type: 'scene', x: 0, y: 0, w: 1920, h: 1080 },
      ],
      layouts: { video: [{ type: 'video', x: 0, y: 0 }], game: [{ type: 'game', x: 0, y: 0 }] },
    },
    needsClick: false, media: null, game: null, line: null,
    phase: 'waiting', online: 0, notice: '', board: '', orders: [], chats: [], term: [], alerts: [],
  },
  root: null as { unmount(): void } | null,
}));

vi.mock('../src/stage/store', () => ({
  confirmManagedDom: () => {},
  assetUrl: () => '', connect: () => {}, preview: true, unlockAudio: () => {},
  subscribe: () => () => {}, getState: () => fixture.state,
  dropAlert: () => {}, energy: () => 0, litChars: () => '', mediaUrl: () => '',
  riceOf: () => ({ grains: '0' }), reportMedia: () => {},
  // T002 本机舞台控制接线：预览页不参与，命令与失效注册为空实现
  token: '', currentWatcherId: () => '',
  registerLocalStageCommand: () => {}, registerLocalStageInvalidate: () => {},
}));
vi.mock('../src/stage/effects', () => ({ Effects: () => null }));
vi.mock('../src/stage/designEdit', async () => {
  const React = await import('react');
  return {
    get designEditing() { return fixture.editing; },
    DesignHandle: () => React.createElement('span', { className: 'ls-design-handle', 'data-design-resize': 'true' }),
    useDesignDrag: () => ({ tabIndex: 0, role: 'button' }),
    useDesignEditTarget: () => 'widgets',
  };
});
vi.mock('react-dom/client', async (load) => {
  const actual = await load<typeof import('react-dom/client')>();
  return { ...actual, createRoot: (...args: Parameters<typeof actual.createRoot>) => {
    const root = actual.createRoot(...args);
    fixture.root = root;
    return root;
  } };
});

afterEach(async () => {
  if (fixture.root) await act(async () => fixture.root?.unmount());
  fixture.root = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  vi.resetModules();
});

const setScene = (scene: 'waiting' | 'live') => {
  window.history.replaceState(null, '', `/?preview=1&mode=chat&scene=${scene}`);
};

async function renderApp() {
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => '' })));
  await act(async () => { await import('../src/stage/main'); });
}

const rerender = () => act(() => { window.dispatchEvent(new Event('resize')); });

it('等待画面盖住画布时被盖住的挂件不可编辑，退场后恢复，等待→直播→等待往返一致', async () => {
  vi.useFakeTimers();
  fixture.editing = true;
  setScene('waiting');
  await renderApp();
  // 默认编辑器路径（等待画面 + 布置控件）：等待卡可编辑，其余挂件与滚动通知零编辑装饰
  expect(document.querySelector('.ls-scenes')).not.toBeNull();
  expect(document.querySelector('[data-design-target="waiting"]')).not.toBeNull();
  for (const type of ['board', 'chat', 'character', 'status']) {
    expect(document.querySelector(`[data-design-target="${type}"]`)).toBeNull();
    expect(document.querySelector(`.ls-slot-${type}.ls-design-editable`)).toBeNull();
    expect(document.querySelector(`.ls-slot-${type} .ls-design-handle`)).toBeNull();
    expect(document.querySelector(`.ls-slot-${type}`)?.getAttribute('tabindex')).toBeNull();
  }
  // 滚动通知（z 60）同样被过场整屏（z 100）盖住：占位照常渲染但不参与编辑
  expect(document.querySelector('.ls-notice')).not.toBeNull();
  expect(document.querySelector('[data-design-target="notice"]')).toBeNull();
  // 把手只剩等待卡这一个；等待卡保持可拖、可聚焦
  const handles = [...document.querySelectorAll('.ls-design-handle')];
  expect(handles).toHaveLength(1);
  expect(handles[0].closest('.ls-wait-card')).not.toBeNull();
  const waitCard = document.querySelector('.ls-wait-card');
  expect(waitCard?.getAttribute('tabindex')).toBe('0');
  expect(waitCard?.classList.contains('ls-design-editable')).toBe(true);

  // 等待 → 直播：退场淡出（700ms linger）期间过场还盖着，编辑目标不放行；淡完才恢复
  setScene('live');
  rerender();
  expect(document.querySelector('.ls-scenes')).not.toBeNull();
  expect(document.querySelector('[data-design-target="board"]')).toBeNull();
  await act(async () => { vi.advanceTimersByTime(750); });
  expect(document.querySelector('.ls-scenes')).toBeNull();
  expect(document.querySelector('[data-design-target="board"]')).not.toBeNull();
  expect(document.querySelector('[data-design-target="notice"]')).not.toBeNull();
  expect(document.querySelector('.ls-slot-board')?.getAttribute('tabindex')).toBe('0');

  // 直播 → 等待：过场一挂上来（布局效果同步，不等淡入）挂件立刻停用
  setScene('waiting');
  rerender();
  expect(document.querySelector('[data-design-target="board"]')).toBeNull();
  expect(document.querySelector('[data-design-target="waiting"]')).not.toBeNull();
  expect(document.querySelector('.ls-slot-board.ls-design-editable')).toBeNull();
});

it('正式舞台（非编辑页）不受影响：同样的等待画面不出现任何编辑装饰', async () => {
  vi.useFakeTimers();
  fixture.editing = false;
  setScene('waiting');
  await renderApp();
  expect(document.querySelector('.ls-scenes')).not.toBeNull();
  expect(document.querySelector('.ls-design-handle')).toBeNull();
  expect(document.querySelector('.ls-design-editable')).toBeNull();
  expect(document.querySelector('[data-design-target]')).toBeNull();
  expect(document.querySelector('.ls-notice')).toBeNull();
});
