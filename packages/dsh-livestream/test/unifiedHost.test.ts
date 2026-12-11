import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveShow } from '../src/body/show';
import { presetForPlatform } from '../src/dsh/sessionContextSessions';

describe('unified host and legacy player snapshots', () => {
  afterEach(() => vi.useRealTimers());

  it('uses one host preset for every new session and retains the old host preset', () => {
    expect(presetForPlatform('bilibili')).toBe('dsh-livestream');
    expect(presetForPlatform('douyin')).toBe('dsh-livestream');
    expect(presetForPlatform('bilibili', 'rehearsal')).toBe('dsh-livestream');
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
    expect(patch).toContain('id: dsh-livestream-douyin');
    expect(patch).not.toContain('id: dsh-livestream-game');
  });

  it('resumes the host without restarting or persisting a legacy player', async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'unified-host-'));
    const pushed: string[] = [];
    const snapshots: any[] = [];
    const show = new LiveShow({ push: async (id) => { pushed.push(id); return true; }, synthesize: async () => null, persist: (value) => snapshots.push(value) }, { dataDir: dir, names: ['host'] });
    try {
      show.resumeLive({ sessionId: 'host', gameSessionId: 'old-player', playing: true, roomId: null, streamId: null, logFile: null, at: Date.now() - 20000 });
      await vi.advanceTimersByTimeAsync(5000);
      expect(show.currentSession).toBe('host');
      expect(pushed).not.toContain('old-player');
      expect(snapshots.at(-1)).not.toHaveProperty('gameSessionId');
      expect(snapshots.at(-1)).not.toHaveProperty('playing');
    } finally { show.dispose(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('restores and updates the retained order queue from an old snapshot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'unified-host-orders-'));
    const snapshots: any[] = [];
    const show = new LiveShow({ push: async () => true, synthesize: async () => null, persist: (value) => snapshots.push(value) }, { dataDir: dir, names: ['host'] });
    const events: any[] = [];
    const unsubscribe = show.stage.subscribe((event) => events.push(event), false);
    try {
      show.resumeLive({ sessionId: 'host', gameSessionId: 'old-player', roomId: null, streamId: null, logFile: null, at: Date.now(), orders: { seq: 1, items: [{ id: 1, who: 'viewer', text: 'old request', state: 'queued', at: 1, changedAt: 1 }] } });
      expect(events.filter((event) => event.type === 'orders').at(-1)?.items).toEqual([{ id: 1, who: 'viewer', text: 'old request', state: 'queued' }]);
      expect(show.ownerOrders({ id: 1, state: 'done' })).toBe(true);
      expect(snapshots.at(-1)?.orders?.items[0].state).toBe('done');
      expect(snapshots.at(-1)).not.toHaveProperty('gameSessionId');
    } finally { unsubscribe(); show.dispose(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps the new host when an old host push resolves after replacement', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'unified-host-replace-'));
    let resolveOld!: (value: boolean) => void;
    const push = vi.fn((id: string) => id === 'old-host' ? new Promise<boolean>((resolve) => { resolveOld = resolve; }) : Promise.resolve(true));
    const show = new LiveShow({ push, synthesize: async () => null }, { dataDir: dir, names: ['host'] });
    try {
      show.goLive('old-host', 'old-player');
      const pending = (show as any).deliver({ kind: 'owner', text: 'old', id: 'old', priority: 200, heat: 0, createdAt: Date.now() }, Date.now());
      show.goLive('new-host', 'old-player');
      resolveOld(false);
      expect(await pending).toBe(false);
      expect(show.currentSession).toBe('new-host');
      expect(show.status().brain).not.toBe('away');
      await (show as any).deliver({ kind: 'owner', text: 'new', id: 'new', priority: 200, heat: 0, createdAt: Date.now() }, Date.now());
      expect(push).toHaveBeenLastCalledWith('new-host', expect.stringContaining('new'), false, expect.anything());
      expect(push.mock.calls.map(([id]) => id)).not.toContain('old-player');
    } finally { show.dispose(); rmSync(dir, { recursive: true, force: true }); }
  });
});
