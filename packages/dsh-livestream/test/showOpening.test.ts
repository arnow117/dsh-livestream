import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { LiveShow } from '../src/body/show';

it('speaks a fixed opening verbatim through the stage once, and falls back to the agent when empty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-opening-'));
  const push = vi.fn(async () => true);
  const synthesize = vi.fn(async () => ({ audio: new Uint8Array([1, 2]), timeline: [] }));
  const show = new LiveShow({ push, synthesize }, { dataDir: dir, names: [] });
  const events: Array<{ text: string; audio: string | null }> = [];
  const unsubscribe = show.stage.subscribe((event) => {
    if (event.type === 'say') { events.push({ text: event.text, audio: event.audio }); show.stage.said(event.id); }
  }, false);
  try {
    const text = '【开场】 你好\nhttps://example.test';
    show.goLive('first', undefined, text);
    await (show as any).direct();
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(synthesize.mock.calls[0][0]).toBe(text);
    expect(events).toEqual([{ text, audio: 'AQI=' }]);
    expect(push).not.toHaveBeenCalled();
    show.goLive('first', undefined, 'changed');
    expect(events).toHaveLength(1);
    show.endLiveImmediately();
    show.goLive('second', undefined, '');
    await (show as any).direct();
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0][3]?.kind).toBe('opening');
  } finally { unsubscribe(); show.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

it('does not emit a fixed opening after its session is retired during synthesis', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-opening-cancel-'));
  let release!: (value: { audio: Uint8Array; timeline: [] }) => void;
  let started!: () => void;
  const pending = new Promise<void>((resolve) => { started = resolve; });
  const show = new LiveShow({ push: async () => true, synthesize: () => new Promise((resolve) => { release = resolve; started(); }) }, { dataDir: dir, names: [] });
  const events: string[] = [];
  const unsubscribe = show.stage.subscribe((event) => { if (event.type === 'say') events.push(event.text); }, false);
  try {
    show.goLive('first', undefined, '旧开场');
    const directing = (show as any).direct();
    await pending;
    show.endLiveImmediately();
    release({ audio: new Uint8Array([1]), timeline: [] });
    await directing;
    expect(events).toEqual([]);
  } finally { unsubscribe(); show.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

it('resumes the same Bilibili show without repeating the opening', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-opening-resume-'));
  const push = vi.fn(async () => true);
  const synthesize = vi.fn(async () => ({ audio: new Uint8Array([1]), timeline: [] }));
  const show = new LiveShow({ push, synthesize }, { dataDir: dir, names: [] });
  try {
    show.resumeLive({ sessionId: 'first', platform: 'bilibili', roomId: null, streamId: null, logFile: null, at: Date.now(), robotEpoch: 'epoch' });
    await (show as any).direct();
    expect(synthesize).not.toHaveBeenCalled();
    expect(push.mock.calls[0][3]?.kind).toBe('resumed');
  } finally { show.dispose(); rmSync(dir, { recursive: true, force: true }); }
});
