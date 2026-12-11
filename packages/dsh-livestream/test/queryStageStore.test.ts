import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

it('revokes pending owned audio when the SSE connection drops and never reauthorizes it on reconnect', async () => {
  let source!: FakeSource;
  let player!: FakeAudio;
  let resolvePlay!: () => void;
  class FakeSource {
    onmessage?: (message: { data: string }) => void;
    onerror?: () => void;
    constructor(public url: string) { source = this; }
    send(event: unknown) { this.onmessage?.({ data: JSON.stringify(event) }); }
  }
  class FakeAudio {
    duration = 2;
    onloadedmetadata?: () => void;
    onplaying?: () => void;
    onended?: () => void;
    onerror?: () => void;
    pause = vi.fn();
    constructor() { player = this; }
    play() { return new Promise<void>((resolve) => { resolvePlay = resolve; }); }
  }
  vi.stubGlobal('location', { search: '?token=test', reload: vi.fn() });
  vi.stubGlobal('sessionStorage', { getItem: () => null });
  vi.stubGlobal('EventSource', FakeSource);
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal('fetch', vi.fn(async () => ({})));
  const store = await import('../src/stage/store');
  store.connect();
  expect(source.url).toContain('outputProtocol=owned-live-v1');
  const hello = { type: 'hello', build: 'same', character: {}, template: {}, outputEpoch: 'epoch' };
  source.send(hello);
  source.send({ type: 'say', id: 'old', text: 'late', mood: '', audio: 'AQ==', estimateMs: 1000, owner: { epoch: 'epoch', turn: 'turn' } });
  source.onerror?.();
  source.send(hello);
  player.onloadedmetadata?.();
  resolvePlay();
  await Promise.resolve();
  player.onplaying?.();
  player.onerror?.();
  expect(player.pause).toHaveBeenCalled();
  expect(store.getState().line).toBeNull();
  expect(store.getState().needsClick).toBe(false);
});

it('lets an owned line already playing finish across a disconnect', async () => {
  let source!: FakeSource;
  let player!: FakeAudio;
  const receipts = vi.fn(async () => ({}));
  class FakeSource {
    onmessage?: (message: { data: string }) => void;
    onerror?: () => void;
    constructor() { source = this; }
    send(event: unknown) { this.onmessage?.({ data: JSON.stringify(event) }); }
  }
  class FakeAudio {
    duration = 2;
    onloadedmetadata?: () => void;
    onplaying?: () => void;
    onended?: () => void;
    onerror?: () => void;
    pause = vi.fn();
    constructor() { player = this; }
    play() { return Promise.resolve(); }
  }
  vi.stubGlobal('location', { search: '?token=test', reload: vi.fn() });
  vi.stubGlobal('sessionStorage', { getItem: () => null });
  vi.stubGlobal('EventSource', FakeSource);
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal('fetch', receipts);
  const store = await import('../src/stage/store');
  store.connect();
  source.send({ type: 'hello', character: {}, template: {}, outputEpoch: 'epoch' });
  source.send({ type: 'say', id: 'started', text: 'already playing', mood: '', audio: 'AQ==', estimateMs: 1000, owner: { epoch: 'epoch', turn: 'turn' } });
  player.onplaying?.();
  expect(store.getState().line?.id).toBe('started');
  source.onerror?.();
  expect(player.pause).not.toHaveBeenCalled();
  player.onended?.();
  expect(store.getState().line).toBeNull();
  expect(receipts).toHaveBeenCalledWith('/said?id=started&token=test', { method: 'POST' });
});

it('stops a started managed line on invalidate without recording its text in Terminal', async () => {
  let source!: FakeSource;
  let player!: FakeAudio;
  class FakeSource {
    onmessage?: (message: { data: string }) => void;
    onerror?: () => void;
    constructor() { source = this; }
    send(event: unknown) { this.onmessage?.({ data: JSON.stringify(event) }); }
  }
  class FakeAudio {
    duration = 2;
    onloadedmetadata?: () => void;
    onplaying?: () => void;
    onended?: () => void;
    onerror?: () => void;
    pause = vi.fn();
    removeAttribute = vi.fn();
    load = vi.fn();
    constructor() { player = this; }
    play() { return Promise.resolve(); }
  }
  const receipts = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal('location', { search: '?token=test', reload: vi.fn() });
  vi.stubGlobal('sessionStorage', { getItem: () => null });
  vi.stubGlobal('EventSource', FakeSource);
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal('fetch', receipts);
  const store = await import('../src/stage/store');
  store.connect();
  source.send({ type: 'hello', character: {}, template: {}, outputEpoch: 'epoch', watcherId: 'speaker', managedProtocol: 'managed-stage-v1' });
  source.send({ type: 'say', id: 'managed', text: 'sensitive fixture', mood: '', audio: 'AQ==', estimateMs: 1000, owner: { epoch: 'epoch', turn: 'turn' }, managed: { protocol: 'managed-stage-v1', watcherId: 'speaker', nonce: 'nonce' } });
  player.onplaying?.();
  expect(store.getState().line?.id).toBe('managed');
  const oldPlayer = player;
  const lateEnded = player.onended;
  const latePlaying = player.onplaying;
  const lateMetadata = player.onloadedmetadata;
  const lateError = player.onerror;
  source.send({ type: 'invalidate', owner: { epoch: 'epoch', turn: 'turn' } });
  expect(player.pause).toHaveBeenCalled();
  expect(player.removeAttribute).toHaveBeenCalledWith('src');
  expect(player.load).toHaveBeenCalled();
  expect(store.getState().line).toBeNull();
  expect(store.getState().term.some((line) => line.text.includes('sensitive fixture'))).toBe(false);
  source.send({ type: 'say', id: 'new', text: 'new fixture', mood: '', audio: 'AQ==', estimateMs: 1000, owner: { epoch: 'epoch', turn: 'new-turn' }, managed: { protocol: 'managed-stage-v1', watcherId: 'speaker', nonce: 'new-nonce' } });
  player.onplaying?.();
  lateEnded?.(); latePlaying?.(); lateMetadata?.(); lateError?.();
  expect(store.getState().line?.id).toBe('new');
  expect(player).not.toBe(oldPlayer);
  expect(player.pause).not.toHaveBeenCalled();
  expect(store.getState().needsClick).toBe(false);
  expect(receipts.mock.calls.some(([url]) => String(url).startsWith('/said'))).toBe(false);
});

it.each(['silent', 'error'] as const)('reports managed %s audio without inventing ended', async (mode) => {
  vi.useFakeTimers();
  let source!: FakeSource;
  let player!: FakeAudio;
  class FakeSource {
    onmessage?: (message: { data: string }) => void;
    constructor() { source = this; }
    send(event: unknown) { this.onmessage?.({ data: JSON.stringify(event) }); }
    close() {}
  }
  class FakeAudio {
    duration = 2;
    onloadedmetadata: (() => void) | null = null;
    onplaying: (() => void) | null = null;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    pause = vi.fn(); removeAttribute = vi.fn(); load = vi.fn();
    constructor() { player = this; }
    play() { return Promise.resolve(); }
  }
  const receipts = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal('location', { search: '?token=test', reload: vi.fn() });
  vi.stubGlobal('sessionStorage', { getItem: () => null });
  vi.stubGlobal('EventSource', FakeSource);
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal('fetch', receipts);
  vi.stubGlobal('document', { querySelector: () => null });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  try {
    const store = await import('../src/stage/store');
    store.connect();
    source.send({ type: 'hello', character: {}, template: {}, outputEpoch: 'epoch', watcherId: 'speaker', managedProtocol: 'managed-stage-v1' });
    source.send({ type: 'say', id: 'line', text: 'fixture', mood: '', audio: mode === 'silent' ? null : 'AQ==', estimateMs: 100, owner: { epoch: 'epoch', turn: 'turn' }, managed: { protocol: 'managed-stage-v1', watcherId: 'speaker', nonce: 'nonce' } });
    if (mode === 'error') player.onerror?.();
    store.confirmManagedDom();
    await vi.advanceTimersByTimeAsync(100);
    store.confirmManagedDom();
    expect(receipts).toHaveBeenCalledTimes(1);
    const body = JSON.parse((receipts.mock.calls[0] as any)[1].body);
    expect(body.audio).toBe(mode === 'silent' ? 'not_started' : 'failed');
    expect(body.subtitle).toBe('never_rendered');
  } finally { vi.useRealTimers(); }
});

it('cleans an expired managed player when a delayed media callback runs before the heartbeat timer', async () => {
  vi.useFakeTimers();
  let source!: FakeSource;
  let player!: FakeAudio;
  class FakeSource {
    onmessage?: (message: { data: string }) => void;
    constructor() { source = this; }
    send(event: unknown) { this.onmessage?.({ data: JSON.stringify(event) }); }
    close() {}
  }
  class FakeAudio {
    duration = 2;
    onloadedmetadata: (() => void) | null = null;
    onplaying: (() => void) | null = null;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    pause = vi.fn(); removeAttribute = vi.fn(); load = vi.fn();
    constructor() { player = this; }
    play() { return Promise.resolve(); }
  }
  vi.stubGlobal('location', { search: '?token=test', reload: vi.fn() });
  vi.stubGlobal('sessionStorage', { getItem: () => null });
  vi.stubGlobal('EventSource', FakeSource);
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));
  try {
    const store = await import('../src/stage/store');
    store.connect();
    source.send({ type: 'hello', character: {}, template: {}, outputEpoch: 'epoch', watcherId: 'speaker', managedProtocol: 'managed-stage-v1' });
    source.send({ type: 'say', id: 'late', text: 'fixture', mood: '', audio: 'AQ==', estimateMs: 100, owner: { epoch: 'epoch', turn: 'turn' }, managed: { protocol: 'managed-stage-v1', watcherId: 'speaker', nonce: 'nonce' } });
    player.onplaying?.();
    vi.setSystemTime(Date.now() + 36_000);
    player.onended?.();
    expect(player.pause).toHaveBeenCalled();
    expect(player.removeAttribute).toHaveBeenCalledWith('src');
    expect(store.getState().line).toBeNull();
  } finally { vi.useRealTimers(); }
});
