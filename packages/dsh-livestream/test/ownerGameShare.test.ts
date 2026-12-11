import { describe, expect, it, vi } from 'vitest';
import { readGameSummary, shareGameSummary } from '../src/console/ownerGameShare';

describe('one-time owner game sharing', () => {
  it('selects only current title and enum status, never previous or extra fields', () => {
    expect(readGameSummary({ status: 'running', title: 'Minecraft', owner: 'secret', note: 'secret' })).toEqual({ title: 'Minecraft', status: 'running' });
    expect(readGameSummary({ status: 'none', title: 'previous' })).toBeNull();
    expect(readGameSummary({ status: 'unknown', title: 'x' })).toBeNull();
    expect(readGameSummary({ status: 'paused', title: ' \n ' })).toBeNull();
  });

  it('reads once, transmits selected fields, and rejects a changed show before delivery', async () => {
    const original = { onAir: true, brainSession: 'host', shareGeneration: 'epoch1' };
    let current = original;
    const get = vi.fn(async () => ({ status: 'paused', title: 'Game', owner: 'secret', note: 'secret' }));
    const send = vi.fn(async () => {});
    await shareGameSummary(original, () => current, get, send);
    expect(get).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({ sessionId: 'host', generation: 'epoch1', title: 'Game', status: 'paused' });
    current = { ...original, shareGeneration: 'epoch2' };
    await expect(shareGameSummary(original, () => current, get, send)).rejects.toThrow('场次已变化');
    expect(send).toHaveBeenCalledTimes(1);
  });
});
