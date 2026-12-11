import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { LiveShow } from '../src/body/show';
import { StoreAdmissionRejected } from '../src/shared/storeAdmission';

it('keeps store recovery after the same native turn ends with an error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'store-recovery-priority-'));
  const show = new LiveShow({ push: async () => true, synthesize: async () => null }, { dataDir: dir, names: [] });
  try {
    show.goLive('a', undefined, undefined, { rehearsal: true });
    const generation = show.currentSessionGeneration;
    const topic = show.currentTopicSequence;
    show.storeTurnUnavailable('a', generation, topic, 3);
    show.failedTurn('a', generation, topic, 'UNKNOWN', true, 3);
    expect(show.status().turnFailure).toEqual({ kind: 'store_unavailable' });
    expect(() => show.replaceUnavailableStoreSession('b', undefined, { rehearsal: true })).not.toThrow();
  } finally { show.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

it('does not attribute a different native turn error to the store failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'store-recovery-other-turn-'));
  const show = new LiveShow({ push: async () => true, synthesize: async () => null }, { dataDir: dir, names: [] });
  try {
    show.goLive('a', undefined, undefined, { rehearsal: true });
    const generation = show.currentSessionGeneration;
    const topic = show.currentTopicSequence;
    show.storeTurnUnavailable('a', generation, topic, 3);
    show.failedTurn('a', generation, topic, 'MISSING_CREDENTIAL', true, 4);
    expect(show.status().turnFailure).toEqual({ kind: 'missing_credential' });
  } finally { show.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

it('starts a fresh stage after invalidating the old store session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'store-recovery-stage-'));
  const push = vi.fn(async () => { throw new StoreAdmissionRejected(); });
  const distill = vi.fn(async () => '');
  const show = new LiveShow({ push, synthesize: async () => null, distill }, { dataDir: dir, names: ['测试'] });
  try {
    show.goLive('a');
    show.ownerSay('价格');
    await (show as any).direct();
    expect(show.status().turnFailure?.kind).toBe('store_unavailable');
    const epoch = show.stage.outputEpoch;
    const generation = show.currentSessionGeneration;
    const topic = show.currentTopicSequence;
    show.replaceUnavailableStoreSession('b', 'B', { rehearsal: true });
    expect(show.currentSession).toBe('b');
    expect(show.stage.outputEpoch).not.toBe(epoch);
    expect(show.status()).toMatchObject({ onAir: true, rehearsal: true, turnFailure: null, brain: 'listening' });
    expect((show as any).automaticTurnsPaused).toBe(false);
    expect((show as any).priority).toEqual([{ kind: 'opening', text: 'B' }]);
    show.storeTurnUnavailable('a', generation, topic);
    expect(show.status().turnFailure).toBeNull();
    expect(distill).not.toHaveBeenCalled();
  } finally { show.dispose(); rmSync(dir, { recursive: true, force: true }); }
});

it('invalidates in-flight old speech without waiting for a playback receipt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'store-recovery-speech-'));
  let release!: (value: { audio: Uint8Array; timeline: [] }) => void;
  let started!: () => void;
  const pending = new Promise<void>((resolve) => { started = resolve; });
  const show = new LiveShow({ push: async () => true, synthesize: () => new Promise((resolve) => { release = resolve; started(); }) }, { dataDir: dir, names: [] });
  const speech: string[] = [];
  const unsubscribe = show.stage.subscribe((event) => { if (event.type === 'say') speech.push(event.text); }, false);
  try {
    show.goLive('a');
    const oldSpeech = show.say('旧店语音', '', new AbortController().signal);
    await pending;
    show.storeTurnUnavailable('a', show.currentSessionGeneration, show.currentTopicSequence);
    show.replaceUnavailableStoreSession('b', 'B', { rehearsal: true });
    expect(show.currentSession).toBe('b');
    release({ audio: new Uint8Array([1]), timeline: [] });
    expect(await oldSpeech).toBe('');
    expect(speech).toEqual([]);
  } finally { unsubscribe(); show.dispose(); rmSync(dir, { recursive: true, force: true }); }
});
