import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

it('reports only the current rehearsal topic’s native failed turn, clears focus and permits a later turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-turn-failure-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  vi.useFakeTimers();
  const events: any[] = [];
  const messages: any[] = [];
  const session = { seq: 0, snapshotEvents: (cursor = 0) => events.filter(e => e.seq > cursor) };
  const emit = (type: string, data: any) => { events.push({ type, data, seq: ++session.seq }); };
  const native = { followup: async (message: any) => { messages.push(message); } };
  let disposeWatch = () => {};
  const runtime = await import('../src/dsh/runtime');
  const agent = await import('../src/dsh/agent');
  const stageEvents: any[] = [];
  const unsubscribe = runtime.show.stage.subscribe((event: any) => stageEvents.push(event), false);
  try {
    agent.apply({
      effect(effect: () => () => void, label?: string) { if (label === 'dsh-livestream session watch') disposeWatch = effect(); },
      get(name: string) { return name === 'sessions' ? { get: () => session } : name === 'agents' ? { get: () => native } : undefined; },
    });
    runtime.show.goLive('live', undefined, undefined, { rehearsal: true });
    await vi.advanceTimersByTimeAsync(500);
    emit('turn/start', { turn: 1 });
    emit('user/message', messages[0]);
    emit('turn/end', { turn: 1, reason: { kind: 'completed' } });
    await vi.advanceTimersByTimeAsync(400);
    runtime.show.inject({ kind: 'chat', id: 'c1', platform: 'bilibili', origin: 'simulated', ts: Date.now(), user: { id: 'sim-1', name: '测试' }, text: '蓝杯容量多少？' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(messages.length).toBeGreaterThan(1);
    emit('turn/start', { turn: 2 });
    emit('user/message', messages.at(-1));
    emit('turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'MISSING_CREDENTIAL', message: 'secret internal error' } } });
    await vi.advanceTimersByTimeAsync(400);
    expect(runtime.show.status()).toMatchObject({ turnFailure: { kind: 'missing_credential' }, brain: 'listening' });
    expect(JSON.stringify(runtime.show.status())).not.toContain('secret internal error');
    expect(stageEvents.filter(event => event.type === 'focus').at(-1)).toMatchObject({ type: 'focus', userIds: [] });
    runtime.show.inject({ kind: 'chat', id: 'c2', platform: 'bilibili', origin: 'simulated', ts: Date.now(), user: { id: 'sim-2', name: '测试' }, text: '再试一次' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(runtime.show.status().turnFailure).toBeNull();
    emit('turn/start', { turn: 3 });
    emit('user/message', messages.at(-1));
    emit('turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'MISSING_CREDENTIAL' } } });
    await vi.advanceTimersByTimeAsync(400);
    expect(runtime.show.status().turnFailure).toBeNull();
    runtime.show.endLive();
    (runtime.show as any).finish();
    runtime.show.goLive('live', undefined, undefined, { rehearsal: true });
    emit('turn/end', { turn: 3, reason: { kind: 'error', error: { code: 'MISSING_CREDENTIAL' } } });
    await vi.advanceTimersByTimeAsync(400);
    expect(runtime.show.status().turnFailure).toBeNull();
  } finally {
    unsubscribe(); disposeWatch(); runtime.show.endLive(); runtime.show.dispose(); vi.useRealTimers();
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
