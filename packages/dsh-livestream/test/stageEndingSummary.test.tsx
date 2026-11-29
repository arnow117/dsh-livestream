// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('keeps the finished show in the real ending DOM through target reload and starts the next show empty', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let source!: FakeEventSource;
  class FakeEventSource {
    onmessage?: (message: { data: string }) => void;
    constructor() { source = this; }
    send(event: unknown) { this.onmessage?.({ data: JSON.stringify(event) }); }
    close() {}
  }
  vi.stubGlobal('EventSource', FakeEventSource);
  const store = await import('../src/stage/store');
  const { Scene } = await import('../src/stage/widgets');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const send = (event: unknown) => act(() => source.send(event));
  try {
    store.connect();
    act(() => root.render(<Scene />));
    send({ type: 'room', onAir: true, online: 12 });
    act(() => vi.advanceTimersByTime(store.OPENING_MS));
    send({ type: 'live', event: { kind: 'chat', id: 'chat', user: { id: '1', name: 'Alice' }, text: 'hello' }, isUpdate: false });
    send({ type: 'live', event: { kind: 'gift', id: 'gift', user: { id: '1', name: 'Alice' }, gift: 'flower', count: 1, yuan: 5 }, isUpdate: false });
    send({ type: 'usage', tokens: 10000 });
    send({ type: 'room', onAir: false, online: 0 });
    const summary = store.getState().endingSummary;
    expect(summary).toMatchObject({ stats: { chats: 1, viewers: 1, peakOnline: 12, supporters: [{ name: 'Alice', yuan: 5 }] }, tokens: 10000 });
    const initialStats = [...container.querySelectorAll('.ls-end-stats > div')].map((node) => node.textContent);
    send({ type: 'reload', scope: 'target' });
    send({ type: 'usage', tokens: 0 });
    act(() => vi.advanceTimersByTime(3000));
    send({ type: 'room', onAir: false, online: 0 });
    expect(store.getState().stats).toMatchObject({ chats: 0, viewers: 0, peakOnline: 0, supporters: [] });
    expect(store.getState().endingSummary).toEqual(summary);
    const stats = [...container.querySelectorAll('.ls-end-stats > div')].map((node) => node.textContent);
    expect(stats).toEqual(initialStats);
    expect(stats[1]).toBe('1条弹幕');
    expect(stats[2]).toBe('1位观众');
    expect(container.querySelector('.ls-end-names')?.textContent).toBe('Alice');

    send({ type: 'room', onAir: true, online: 0 });
    expect(store.getState()).toMatchObject({ endingSummary: null, stats: { chats: 0, viewers: 0, peakOnline: 0, supporters: [] }, tokens: 0 });
    act(() => vi.advanceTimersByTime(store.OPENING_MS));
    send({ type: 'room', onAir: false, online: 0 });
    expect([...container.querySelectorAll('.ls-end-stats > div')].map((node) => node.textContent).slice(1, 3)).toEqual(['0条弹幕', '0位观众']);
    expect(container.querySelector('.ls-end-names')).toBeNull();
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
