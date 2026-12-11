import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LiveShow } from '../src/body/show';
import { LiveHub } from '../src/core/hub';
import type { LiveSourceListener } from '../src/core/platforms';

describe('explicit rehearsal source admission', () => {
  it('admits only the adopted current subscription and revokes it on loss or a new show', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rehearsal-source-'));
    let listener!: LiveSourceListener;
    const hub = new LiveHub(() => ({ platform: 'douyin', start: (next) => { listener = next; }, stop: vi.fn() }));
    const show = new LiveShow({ push: vi.fn(async () => true), synthesize: vi.fn(async () => null) }, { dataDir: dir, names: ['主播'] }, hub);
    const events: string[] = [];
    const unsubscribe = show.stage.subscribe((event) => { if (event.type === 'live' && event.event.kind === 'chat') events.push(event.event.text); }, false);
    const event = (id: string) => ({ id, platform: 'douyin' as const, kind: 'chat' as const, ts: Date.now(), user: { id, name: id }, text: id });
    try {
      show.goLive('first', undefined, undefined, { rehearsal: true });
      show.connectTarget({ platform: 'douyin', roomId: '123', bridgeUrl: 'http://127.0.0.1:8757' });
      expect(show.currentSession).toBe('first');
      expect(show.adoptRehearsalSource('douyin', '123')).toBe(false);
      listener.state('connected');
      listener.event(event('before'));
      listener.event({ ...event('forged-simulation'), origin: 'simulated' });
      expect(events).toEqual([]);
      expect(show.adoptRehearsalSource('douyin', 'wrong')).toBe(false);
      expect(show.adoptRehearsalSource('douyin', '123')).toBe(true);
      show.inject({ ...event('same-id'), origin: 'simulated', text: 'simulated' });
      listener.event({ ...event('same-id'), text: 'actual' });
      listener.event(event('accepted'));
      hub.ingest(event('forged'));
      expect(events).toEqual(['simulated', 'actual', 'accepted']);
      expect(show.adoptRehearsalSource('douyin', '123')).toBe(true);
      listener.event(event('accepted'));
      expect(events).toEqual(['simulated', 'actual', 'accepted']);
      expect(show.status().pending.chats).toBe(3);
      listener.state('error');
      expect(show.status().pending.chats).toBe(0);
      listener.state('connected');
      listener.event(event('after-loss'));
      expect(events).toEqual(['simulated', 'actual', 'accepted']);
      expect(show.adoptRehearsalSource('douyin', '123')).toBe(true);
      listener.event(event('queued-old-show'));
      expect(show.status().pending.chats).toBe(1);
      show.goLive('second', undefined, undefined, { rehearsal: true });
      expect(show.status().pending.chats).toBe(0);
      listener.event(event('old-adoption'));
      expect(events).toEqual(['simulated', 'actual', 'accepted', 'queued-old-show']);
      expect(show.currentSession).toBe('second');
    } finally {
      unsubscribe();
      show.endLiveImmediately();
      show.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a late callback from an old subscription after a different source is adopted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rehearsal-source-replacement-'));
    const listeners: LiveSourceListener[] = [];
    const hub = new LiveHub(() => ({ platform: 'douyin', start: (listener) => listeners.push(listener), stop: vi.fn() }));
    const show = new LiveShow({ push: vi.fn(async () => true), synthesize: vi.fn(async () => null) }, { dataDir: dir, names: [] }, hub);
    const visible: string[] = [];
    const off = show.stage.subscribe((e) => { if (e.type === 'live' && e.event.kind === 'chat') visible.push(e.event.text); }, false);
    const event = (id: string) => ({ id, platform: 'douyin' as const, kind: 'chat' as const, ts: Date.now(), user: { id, name: id }, text: id });
    try {
      show.goLive('current', undefined, undefined, { rehearsal: true });
      show.connectTarget({ platform: 'douyin', roomId: '123', bridgeUrl: 'http://127.0.0.1:8757' });
      listeners[0].state('connected');
      expect(show.adoptRehearsalSource('douyin', '123')).toBe(true);
      show.disconnect();
      show.connectTarget({ platform: 'douyin', roomId: '456', bridgeUrl: 'http://127.0.0.1:8757' });
      listeners[1].state('connected');
      expect(show.adoptRehearsalSource('douyin', '456')).toBe(true);
      listeners[0].event(event('late-old-room'));
      listeners[1].event(event('current-room'));
      expect(visible).toEqual(['current-room']);
      expect(show.currentSession).toBe('current');
    } finally {
      off();
      show.endLiveImmediately();
      show.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
