import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { LiveShow } from '../src/body/show';
import { StoreAdmissionRejected } from '../src/shared/storeAdmission';

it('shows a recovery notice when the active store can no longer accept a topic', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'store-unavailable-'));
  const push = vi.fn(async () => { throw new StoreAdmissionRejected(); });
  const show = new LiveShow({ push, synthesize: async () => null }, { dataDir: dir, names: ['测试'] });
  try {
    show.goLive('a');
    show.ownerSay('这款多少钱？');
    await (show as any).direct();
    expect(show.status()).toMatchObject({ onAir: true, brain: 'listening', turnFailure: { kind: 'store_unavailable' } });
    expect(push).toHaveBeenCalledTimes(1);
    show.goLive('b');
    expect(show.status().turnFailure).toBeNull();
  } finally { show.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

it('finishes an ending whose store authorization was retired without accepting it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'store-ending-'));
  const push = vi.fn(async () => { throw new StoreAdmissionRejected(); });
  const show = new LiveShow({ push, synthesize: async () => null }, { dataDir: dir, names: ['测试'] });
  try {
    show.goLive('a'); show.endLive();
    await (show as any).direct();
    expect(show.isOnAir).toBe(false);
    expect(push).toHaveBeenCalledTimes(1);
  } finally { show.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

it('does not hide an unrelated delivery failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'store-ending-'));
  const show = new LiveShow({ push: async () => { throw new Error('unexpected'); }, synthesize: async () => null }, { dataDir: dir, names: ['测试'] });
  try {
    show.goLive('a'); show.endLive();
    await expect((show as any).direct()).rejects.toThrow('unexpected');
    expect(show.isOnAir).toBe(true);
  } finally { show.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

it('does not end a replacement session when the old authorization settles late', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'store-ending-'));
  let reject!: (e: Error) => void;
  const show = new LiveShow({ push: () => new Promise((_, r) => { reject = r; }), synthesize: async () => null }, { dataDir: dir, names: ['测试'] });
  try {
    show.goLive('a'); show.endLive(); const pending = (show as any).direct();
    (show as any).finish(); show.goLive('b'); reject(new StoreAdmissionRejected());
    await pending;
    expect(show.isOnAir).toBe(true); expect(show.currentSession).toBe('b');
  } finally { show.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

it('pauses automatic model turns after a failure until an owner explicitly speaks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'store-ending-'));
  const push = vi.fn(async () => true);
  const show = new LiveShow({ push, synthesize: async () => null }, { dataDir: dir, names: ['测试'] });
  try {
    show.goLive('a'); await (show as any).direct();
    show.failedTurn('a', show.currentSessionGeneration, show.currentTopicSequence, 'RATE_LIMIT', true);
    show.turnEnded('a', false);
    const next = vi.spyOn(show as any, 'nextAttention').mockReturnValue({ kind: 'idle', id: 'idle', priority: 1, heat: 'quiet', createdAt: 0, silentMs: 999999 });
    for (let i = 0; i < 10; i++) await (show as any).direct();
    expect(push).toHaveBeenCalledTimes(1);
    show.ownerSay('重试'); await (show as any).direct();
    expect(push).toHaveBeenCalledTimes(2);
    next.mockRestore();
  } finally { show.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

it('keeps the existing automatic flow for a session without store binding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'unbound-failure-'));
  const push = vi.fn(async () => true);
  const show = new LiveShow({ push, synthesize: async () => null }, { dataDir: dir, names: ['测试'] });
  try {
    show.goLive('ordinary'); await (show as any).direct();
    show.failedTurn('ordinary', show.currentSessionGeneration, show.currentTopicSequence, 'RATE_LIMIT');
    show.turnEnded('ordinary', false);
    vi.spyOn(show as any, 'nextAttention').mockReturnValue({ kind: 'idle', id: 'idle', priority: 1, heat: 'quiet', createdAt: 0, silentMs: 999999 });
    await (show as any).direct();
    expect(push).toHaveBeenCalledTimes(2);
  } finally { show.dispose(); rmSync(dir, { recursive: true, force: true }); }
});
