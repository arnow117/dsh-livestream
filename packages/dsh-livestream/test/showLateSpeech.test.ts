import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { LiveShow } from '../src/body/show';

it.each(['finished', 'new-session', 'input-disconnected'] as const)(
  'drops late synthesis and queued speech after %s',
  async (transition) => {
    const directory = mkdtempSync(join(tmpdir(), 'feat010-late-speech-'));
    let release!: (value: { audio: Uint8Array; timeline: [] }) => void;
    let started!: () => void;
    const synthesizing = new Promise<void>((resolve) => { started = resolve; });
    const synthesize = vi.fn(() => new Promise<{ audio: Uint8Array; timeline: [] }>((resolve) => {
      release = resolve;
      started();
    }));
    const show = new LiveShow({ push: async () => true, synthesize }, { dataDir: directory, names: ['角色'] });
    const events: string[] = [];
    const unsubscribe = show.stage.subscribe((event) => {
      if (event.type === 'say') events.push(event.text);
    }, false);
    try {
      show.goLive('old');
      const first = show.say('旧音频', 'talk', new AbortController().signal);
      await synthesizing;
      const queued = show.say('旧待播音频', 'talk', new AbortController().signal);
      if (transition === 'input-disconnected') {
        show.disconnect();
      } else {
        show.endLive();
        (show as any).finish();
        if (transition === 'new-session') show.goLive('new');
      }
      release({ audio: new Uint8Array([1]), timeline: [] });
      await Promise.all([first, queued]);
      expect(events).toEqual([]);
      expect(synthesize).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
      show.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it('still permits ordinary farewell speech while the show is ending', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'feat010-farewell-'));
  const show = new LiveShow({
    push: async () => true,
    synthesize: async () => ({ audio: new Uint8Array([1]), timeline: [] }),
  }, { dataDir: directory, names: ['角色'] });
  const events: string[] = [];
  const unsubscribe = show.stage.subscribe((event) => {
    if (event.type !== 'say') return;
    events.push(event.text);
    show.stage.said(event.id);
  }, false);
  try {
    show.goLive('session');
    show.endLive();
    await show.say('再见', 'talk', new AbortController().signal);
    expect(events).toEqual(['再见']);
    expect(show.isEnding).toBe(true);
  } finally {
    unsubscribe();
    show.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('rechecks cancellation after an asynchronous local publication authorization', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'store-final-authorization-'));
  const show = new LiveShow({ push: async () => true, synthesize: async () => ({ audio: new Uint8Array([1]), timeline: [] }) }, { dataDir: directory, names: [] });
  const events: string[] = [];
  const unsubscribe = show.stage.subscribe((event) => { if (event.type === 'say') events.push(event.text); }, false);
  const controller = new AbortController();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  try {
    show.goLive('session');
    const result = show.say('取消的语音', '', controller.signal, 'live', undefined, false, async () => { entered(); await new Promise<void>((resolve) => { release = resolve; }); return true; });
    await started;
    controller.abort();
    release();
    expect(await result).toBe('');
    expect(events).toEqual([]);
    expect(show.stats().spokenChars).toBe(0);
  } finally { unsubscribe(); show.dispose(); rmSync(directory, { recursive: true, force: true }); }
});

it('uses the managed speech target and waits for its original receipt', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'feat024-managed-'));
  const show = new LiveShow({ push: async () => true, synthesize: async () => ({ audio: new Uint8Array([1]), timeline: [] }) }, { dataDir: directory, names: ['角色'] });
  show.goLive('session');
  const epoch = show.stage.outputEpoch!;
  let received: any;
  const unsubscribe = show.stage.subscribe((event) => { if (event.type === 'say') received = event; }, true, 'owned-live-v1', 'speaker', 'managed-stage-v1');
  try {
    const speaking = show.say('受管语句', '', new AbortController().signal, 'live', { target: 'managed-stage', identity: { operationId: 'operation', hostRunId: 'host', sessionKey: 'key', nativeSessionId: 'session', bindingId: 'binding', bindingRevision: 1, showEpoch: show.streamEpochId }, owner: { epoch, turn: 'turn' }, signal: new AbortController().signal, valid: () => true });
    await vi.waitFor(() => expect(received).toBeDefined());
    expect(received.managed.watcherId).toBe('speaker');
    expect(show.stage.acceptManagedReceipt({ protocol: 'managed-stage-v1', receiptId: 'receipt', watcherId: 'speaker', epoch, turn: 'turn', sayId: received.id, nonce: received.managed.nonce, subtitle: 'cleared', audio: 'ended' })).toBe(true);
    expect(await speaking).toBe('受管语句');
  } finally { unsubscribe(); show.dispose(); rmSync(directory, { recursive: true, force: true }); }
});

it('does not send managed speech if its watcher changes during synthesis', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'feat024-managed-'));
  let release!: (value: { audio: Uint8Array; timeline: [] }) => void;
  let started!: () => void;
  const pending = new Promise<void>((resolve) => { started = resolve; });
  const show = new LiveShow({ push: async () => true, synthesize: () => new Promise((resolve) => { release = resolve; started(); }) }, { dataDir: directory, names: ['角色'] });
  show.goLive('session');
  const epoch = show.stage.outputEpoch!;
  const events: any[] = [];
  const unsubscribe = show.stage.subscribe((event) => events.push(event), true, 'owned-live-v1', 'speaker', 'managed-stage-v1');
  let unsubscribeSecond = () => {};
  try {
    const speaking = show.say('不能发送', '', new AbortController().signal, 'live', { target: 'managed-stage', identity: { operationId: 'operation', hostRunId: 'host', sessionKey: 'key', nativeSessionId: 'session', bindingId: 'binding', bindingRevision: 1, showEpoch: show.streamEpochId }, owner: { epoch, turn: 'turn' }, signal: new AbortController().signal, valid: () => true });
    await pending;
    unsubscribeSecond = show.stage.subscribe(() => {}, true, 'owned-live-v1', 'second', 'managed-stage-v1');
    release({ audio: new Uint8Array([1]), timeline: [] });
    expect(await speaking).toBe('');
    expect(events.filter((event) => event.type === 'say')).toEqual([]);
  } finally { unsubscribeSecond(); unsubscribe(); show.dispose(); rmSync(directory, { recursive: true, force: true }); }
});

it('still invalidates the original managed turn if ownership is revoked after the local wait timed out', async () => {
  vi.useFakeTimers();
  const directory = mkdtempSync(join(tmpdir(), 'feat024-managed-timeout-'));
  const show = new LiveShow({ push: async () => true, synthesize: async () => ({ audio: new Uint8Array([1]), timeline: [] }) }, { dataDir: directory, names: ['角色'] });
  show.goLive('session');
  const epoch = show.stage.outputEpoch!;
  const events: any[] = [];
  const unsubscribe = show.stage.subscribe((event) => events.push(event), true, 'owned-live-v1', 'speaker', 'managed-stage-v1');
  const controller = new AbortController();
  try {
    const speaking = show.say('未确认', '', controller.signal, 'live', { target: 'managed-stage', identity: { operationId: 'operation', hostRunId: 'host', sessionKey: 'key', nativeSessionId: 'session', bindingId: 'binding', bindingRevision: 1, showEpoch: show.streamEpochId }, owner: { epoch, turn: 'turn' }, signal: controller.signal, valid: () => !controller.signal.aborted });
    await vi.advanceTimersByTimeAsync(30000);
    await speaking;
    controller.abort();
    expect(events.some((event) => event.type === 'invalidate' && event.owner.turn === 'turn')).toBe(true);
  } finally { unsubscribe(); show.dispose(); rmSync(directory, { recursive: true, force: true }); vi.useRealTimers(); }
});

it('drops a managed line revoked during synthesis and the one queued behind it', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'feat024-managed-queue-'));
  let release!: (value: { audio: Uint8Array; timeline: [] }) => void;
  let started!: () => void;
  const pending = new Promise<void>((resolve) => { started = resolve; });
  const synthesize = vi.fn(() => new Promise<{ audio: Uint8Array; timeline: [] }>((resolve) => { release = resolve; started(); }));
  const show = new LiveShow({ push: async () => true, synthesize }, { dataDir: directory, names: ['角色'] });
  show.goLive('session');
  const epoch = show.stage.outputEpoch!;
  const events: any[] = [];
  const unsubscribe = show.stage.subscribe((event) => events.push(event), true, 'owned-live-v1', 'speaker', 'managed-stage-v1');
  const controller = new AbortController();
  const identity = { operationId: 'op-one', hostRunId: 'host', sessionKey: 'key', nativeSessionId: 'session', bindingId: 'binding', bindingRevision: 1, showEpoch: show.streamEpochId };
  const owned = { target: 'managed-stage' as const, identity, owner: { epoch, turn: 'turn' }, signal: controller.signal, valid: () => !controller.signal.aborted };
  try {
    const first = show.say('旧语音', '', controller.signal, 'live', owned);
    await pending;
    const queued = show.say('旧队列', '', controller.signal, 'live', { ...owned, identity: { ...identity, operationId: 'op-two' } });
    controller.abort();
    release({ audio: new Uint8Array([1]), timeline: [] });
    expect(await Promise.all([first, queued])).toEqual(['', '']);
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event.type === 'say')).toEqual([]);
  } finally { unsubscribe(); show.dispose(); rmSync(directory, { recursive: true, force: true }); }
});

it('rejects stale host identity before dispatch', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'feat024-stale-identity-'));
  const show = new LiveShow({ push: async () => true, synthesize: async () => ({ audio: new Uint8Array([1]), timeline: [] }) }, { dataDir: directory, names: [] });
  show.goLive('session');
  const events: any[] = [];
  const unsubscribe = show.stage.subscribe((event) => events.push(event), true, 'owned-live-v1', 'speaker', 'managed-stage-v1');
  const controller = new AbortController();
  try {
    for (const identity of [
      { nativeSessionId: 'stale', showEpoch: show.streamEpochId },
      { nativeSessionId: 'session', showEpoch: 'stale' },
    ]) {
      const result = await show.say('旧身份', '', controller.signal, 'live', { target: 'managed-stage', owner: { epoch: show.stage.outputEpoch!, turn: 'turn' }, signal: controller.signal, valid: () => true, identity: { operationId: 'stale-op', hostRunId: 'host', sessionKey: 'key', bindingId: 'binding', bindingRevision: 1, ...identity } });
      expect(result).toBe('');
    }
    expect(events.filter((event) => event.type === 'say')).toEqual([]);
  } finally { unsubscribe(); show.dispose(); rmSync(directory, { recursive: true, force: true }); }
});

it('rejects a line when its unique target temporarily disappears, while the next line works', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'feat024-target-gap-'));
  let release!: () => void;
  let started!: () => void;
  const pending = new Promise<void>((resolve) => { started = resolve; });
  let hold = true;
  const show = new LiveShow({ push: async () => true, synthesize: async () => { if (hold) await new Promise<void>((resolve) => { release = resolve; started(); }); return { audio: new Uint8Array([1]), timeline: [] }; } }, { dataDir: directory, names: [] });
  show.goLive('session');
  const events: any[] = [];
  const unsubscribe = show.stage.subscribe((event) => { if (event.type === 'say') { events.push(event); show.stage.acceptManagedReceipt({ protocol: 'managed-stage-v1', receiptId: 'receipt-' + event.id, watcherId: event.managed!.watcherId, epoch: event.owner!.epoch, turn: event.owner!.turn, sayId: event.id, nonce: event.managed!.nonce, subtitle: 'cleared', audio: 'ended' }); } }, true, 'owned-live-v1', 'speaker', 'managed-stage-v1');
  const controller = new AbortController();
  const owned = (operationId: string) => ({ target: 'managed-stage' as const, owner: { epoch: show.stage.outputEpoch!, turn: operationId }, signal: controller.signal, valid: () => true, identity: { operationId, hostRunId: 'host', sessionKey: 'key', nativeSessionId: 'session', bindingId: 'binding', bindingRevision: 1, showEpoch: show.streamEpochId } });
  try {
    const old = show.say('旧句', '', controller.signal, 'live', owned('old'));
    await pending;
    const second = show.stage.subscribe(() => {}, true, 'owned-live-v1', 'second', 'managed-stage-v1');
    second();
    release();
    expect(await old).toBe('');
    expect(events).toHaveLength(0);
    hold = false;
    expect(await show.say('新句', '', controller.signal, 'live', owned('new'))).toBe('新句');
    expect(events.map((event) => event.text)).toEqual(['新句']);
  } finally { unsubscribe(); show.dispose(); rmSync(directory, { recursive: true, force: true }); }
});

it('keeps failed delivery unknown and accounts for a late receipt exactly once', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'feat024-delivery-unknown-'));
  const show = new LiveShow({ push: async () => true, synthesize: async () => null }, { dataDir: directory, names: [] });
  show.goLive('session');
  const controller = new AbortController();
  let attempted: any;
  const unsubscribe = show.stage.subscribe((event) => { if (event.type === 'say') { attempted = event; queueMicrotask(() => controller.abort()); throw new Error('send outcome unknown'); } }, true, 'owned-live-v1', 'speaker', 'managed-stage-v1');
  try {
    const text = '未确认';
    expect(await show.say(text, '', controller.signal, 'live', { target: 'managed-stage', owner: { epoch: show.stage.outputEpoch!, turn: 'turn' }, signal: controller.signal, valid: () => true, identity: { operationId: 'operation', hostRunId: 'host', sessionKey: 'key', nativeSessionId: 'session', bindingId: 'binding', bindingRevision: 1, showEpoch: show.streamEpochId } })).toBe('');
    expect(show.stats().spokenChars).toBe(0);
    expect(show.status().lines.some((line) => line.text === text)).toBe(false);
    const logfile = join(directory, 'shows', readdirSync(join(directory, 'shows'))[0]);
    expect(readFileSync(logfile, 'utf8')).not.toContain(text);
    const receipt = { protocol: 'managed-stage-v1', receiptId: 'receipt', watcherId: 'speaker', epoch: attempted.owner.epoch, turn: 'turn', sayId: attempted.id, nonce: attempted.managed.nonce, subtitle: 'cleared', audio: 'ended' };
    expect(show.stage.acceptManagedReceipt(receipt)).toBe(true);
    expect(show.stage.acceptManagedReceipt(receipt)).toBe(true);
    expect(show.stats().spokenChars).toBe([...text].length);
    expect(show.status().lines.filter((line) => line.text === text)).toHaveLength(1);
    expect(readFileSync(logfile, 'utf8').split('\n').filter((line) => line.includes(text))).toHaveLength(1);
  } finally { unsubscribe(); show.dispose(); rmSync(directory, { recursive: true, force: true }); }
});


it('keeps a late original receipt out of the replacement session statistics', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'feat024-replaced-'));
  const show = new LiveShow({ push: async () => true, synthesize: async () => null }, { dataDir: directory, names: [] });
  show.goLive('old');
  const controller = new AbortController();
  let event: any;
  const unsubscribe = show.stage.subscribe((value) => { if (value.type === 'say') { event = value; queueMicrotask(() => controller.abort()); } }, true, 'owned-live-v1', 'speaker', 'managed-stage-v1');
  try {
    const result = await show.say('原场次', '', controller.signal, 'live', { target: 'managed-stage', owner: { epoch: show.stage.outputEpoch!, turn: 'old' }, signal: controller.signal, valid: () => true, identity: { operationId: 'old-op', hostRunId: 'host', sessionKey: 'old-key', nativeSessionId: 'old', bindingId: 'binding', bindingRevision: 1, showEpoch: show.streamEpochId } });
    expect(result).toBe('');
    show.goLive('new');
    const receipt = { protocol: 'managed-stage-v1', receiptId: 'late-old', watcherId: 'speaker', epoch: event.owner.epoch, turn: 'old', sayId: event.id, nonce: event.managed.nonce, subtitle: 'cleared', audio: 'ended' };
    expect(show.stage.acceptManagedReceipt(receipt)).toBe(true);
    expect(show.stage.acceptManagedReceipt(receipt)).toBe(true);
    expect(show.status().lines).toEqual([]);
    expect(show.stats().spokenChars).toBe(0);
  } finally { unsubscribe(); show.dispose(); rmSync(directory, { recursive: true, force: true }); }
});
