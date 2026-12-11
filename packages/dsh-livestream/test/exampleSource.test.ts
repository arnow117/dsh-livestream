import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LiveShow } from '../src/body/show';
import { LiveHub } from '../src/core/hub';
import type { StageLiveEvent } from '../src/stage/protocol';

const sample = { roomId: 'room-1', viewerId: '123', eventId: 'event-1', name: '小鱼', text: '你喜欢什么颜色？' };

describe('local example source', () => {
  it('admits only the current rehearsal, preserves original IDs and retires its input', () => {
    const dir = mkdtempSync(join(tmpdir(), 'example-source-'));
    const hub = new LiveHub();
    const show = new LiveShow({ push: vi.fn(async () => true), synthesize: vi.fn(async () => null) }, { dataDir: dir, names: [] }, hub);
    const visible: StageLiveEvent[] = [];
    const trustedIngress = vi.fn();
    const stopIngress = hub.onDouyinSourceEvent(trustedIngress);
    const off = show.stage.subscribe((event) => { if (event.type === 'live') visible.push(event.event); }, false);
    try {
      expect(show.sendExample('first', sample)).toBe(false);
      show.goLive('first', undefined, undefined, { rehearsal: true });
      expect(show.sendExample('stale', sample)).toBe(false);
      expect(show.sendExample('first', sample)).toBe(true);
      expect(visible).toHaveLength(1);
      expect(visible[0]).toMatchObject({ origin: 'example', example: { roomId: 'room-1', viewerId: '123', eventId: 'event-1' }, text: sample.text });
      expect(hub.recentEvents()[0].user.id).not.toBe('123');
      expect(show.lookupViewer('123').kind).toBe('example');
      expect(show.status().pending.chats).toBe(1);
      expect(trustedIngress).not.toHaveBeenCalled();
      hub.ingest({ id: 'forged', origin: 'example', platform: 'bilibili', kind: 'chat', ts: Date.now(), user: { id: 'x', name: 'fake' }, text: 'fake' });
      expect(visible).toHaveLength(1);
      show.goLive('second', undefined, undefined, { rehearsal: true });
      expect(show.status().pending.chats).toBe(0);
      expect(hub.recentEvents().filter((e) => e.origin === 'example')).toHaveLength(0);
      expect(show.sendExample('first', sample)).toBe(false);
      expect(show.sendExample('second', sample)).toBe(true);
      show.endLiveImmediately();
      expect(show.sendExample('second', sample)).toBe(false);
      show.goLive('formal');
      expect(show.sendExample('formal', sample)).toBe(false);
    } finally { stopIngress(); off(); show.endLiveImmediately(); show.dispose(); rmSync(dir, { recursive: true, force: true }); }
  });
});
