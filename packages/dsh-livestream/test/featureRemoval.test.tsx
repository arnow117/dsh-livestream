// @vitest-environment jsdom
import React, { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const fixture = vi.hoisted(() => ({
  state: {
    template: {
      id: 'legacy', canvas: [1920, 1080], theme: {},
      widgets: [{ type: 'course', x: 0, y: 0 }, { type: 'chat', x: 0, y: 0 }],
      layouts: { video: [{ type: 'video', x: 0, y: 0 }], game: [{ type: 'game', x: 0, y: 0 }] },
    },
    needsClick: false, media: null as unknown, game: null as unknown, line: null,
  },
  root: null as { unmount(): void } | null,
}));

vi.mock('../src/stage/store', () => ({
  confirmManagedDom: () => {},
  assetUrl: () => '/fixture-style', connect: () => {}, preview: true, unlockAudio: () => {},
  // T002 本机舞台控制接线：预览页不参与，命令与失效注册为空实现
  token: '', currentWatcherId: () => '',
  registerLocalStageCommand: () => {}, registerLocalStageInvalidate: () => {},
}));
vi.mock('../src/stage/effects', () => ({ Effects: () => null }));
vi.mock('../src/stage/widgets', () => {
  const widget = () => null;
  return {
    AiLabel: widget, Alerts: widget, Board: widget, Character: widget, Chat: widget,
    Game: widget, Notice: widget, Orders: widget, Reply: widget, Rice: widget,
    Scene: widget, Status: widget, Subtitle: widget, Terminal: widget, Video: widget,
    SUBTITLE_LINGER_MS: 0, useLinger: () => [false], useStage: () => fixture.state,
    useSceneOverlayShown: () => false,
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
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('ignores a legacy course slot while retaining chat, game and video modes', async () => {
  document.body.innerHTML = '<div id="root"></div>';
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => '' })));
  await act(async () => { await import('../src/stage/main'); });
  expect(document.querySelector('.ls-slot-course')).toBeNull();
  expect(document.querySelector('.ls-slot-chat')).not.toBeNull();
  expect(document.querySelector('.ls-mode-chat')).not.toBeNull();
  fixture.state.game = { window: 'synthetic' };
  await act(async () => { window.dispatchEvent(new Event('resize')); });
  expect(document.querySelector('.ls-mode-game')).not.toBeNull();
  fixture.state.media = { id: 'synthetic' };
  await act(async () => { window.dispatchEvent(new Event('resize')); });
  expect(document.querySelector('.ls-mode-video')).not.toBeNull();
});
