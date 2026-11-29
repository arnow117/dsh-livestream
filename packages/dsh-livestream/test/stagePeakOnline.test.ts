import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveShow } from '../src/body/show';

// Drive the actual LiveShow publisher and Stage replay/subscribe through the browser store's SSE handler.
describe('stage peak online per show', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function setup() {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));
    const dir = mkdtempSync(join(tmpdir(), 'dsh-stage-peak-'));
    const show = new LiveShow({ push: async () => true, synthesize: async () => null }, { dataDir: dir, names: [] });
    let online = 12;
    const hub = (show as any).hub;
    const actualStatus = hub.status.bind(hub);
    vi.spyOn(hub, 'status').mockImplementation(() => {
      const status = actualStatus();
      return { ...status, stats: { ...status.stats, online } };
    });
    let source!: FakeEventSource;
    class FakeEventSource {
      onmessage?: (message: { data: string }) => void;
      constructor() { source = this; }
      close() {}
    }
    vi.stubGlobal('location', { search: '?token=test', reload: vi.fn() });
    vi.stubGlobal('sessionStorage', { getItem: () => null, removeItem: () => {}, setItem: () => {} });
    vi.stubGlobal('EventSource', FakeEventSource);
    const store = await import('../src/stage/store');
    store.connect();
    const unsubscribe = show.stage.subscribe((event) => source.onmessage?.({ data: JSON.stringify(event) }), false);
    const flush = () => vi.runAllTicks();
    // The periodic production sync publishes the pre-show state before goLive.
    (show as any).syncRoom();
    flush();
    return {
      show, store, flush,
      setOnline(value: number) { online = value; },
      sync() { (show as any).syncRoom(); flush(); },
      cleanup() { unsubscribe(); source.close(); show.dispose(); rmSync(dir, { recursive: true, force: true }); },
    };
  }

  it('keeps the first live room peak when subsequent updates are lower', async () => {
    const t = await setup();
    try {
      t.show.goLive('first'); t.flush();
      expect(t.store.getState().stats.peakOnline).toBe(12);
      t.setOnline(5); t.sync();
      expect(t.store.getState().stats.peakOnline).toBe(12);
      t.show.endLiveImmediately(); t.flush();
      expect(t.store.getState()).toMatchObject({ phase: 'ending', stats: { peakOnline: 12 } });
    } finally { t.cleanup(); }
  });

  it('retains the first peak when no later live room event is published', async () => {
    const t = await setup();
    try {
      const events: string[] = [];
      const unsubscribe = t.show.stage.subscribe((event) => { if (event.type === 'room') events.push(JSON.stringify(event)); }, false);
      t.flush(); events.length = 0;
      t.show.goLive('first'); t.flush();
      t.sync(); // unchanged status is deduplicated by the production publisher
      expect(events).toHaveLength(1);
      expect(t.store.getState().stats.peakOnline).toBe(12);
      t.show.endLiveImmediately(); t.flush();
      expect(t.store.getState().stats.peakOnline).toBe(12);
      unsubscribe();
    } finally { t.cleanup(); }
  });

  it('resets the previous show peak before counting the next show first room', async () => {
    const t = await setup();
    try {
      t.show.goLive('first'); t.flush();
      t.setOnline(90); t.sync();
      expect(t.store.getState().stats.peakOnline).toBe(90);
      t.show.endLiveImmediately(); t.flush();
      t.setOnline(3); t.sync();
      t.show.goLive('second'); t.flush();
      expect(t.store.getState().stats.peakOnline).toBe(3);
      t.setOnline(2); t.sync();
      expect(t.store.getState().stats.peakOnline).toBe(3);
    } finally { t.cleanup(); }
  });
});
