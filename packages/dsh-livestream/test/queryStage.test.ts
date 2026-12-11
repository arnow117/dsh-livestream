import { describe, expect, it, vi } from 'vitest';
import { Stage } from '../src/body/stage';

describe('owned stage output', () => {
  it('sends owned live events only to explicitly capable subscribers and never replays speech', () => {
    const stage = new Stage();
    const old: any[] = [];
    const current: any[] = [];
    const preview: any[] = [];
    stage.subscribe((event) => old.push(event), true);
    stage.subscribe((event) => current.push(event), true, 'owned-live-v1');
    stage.subscribe((event) => preview.push(event), false, 'owned-live-v1');
    stage.broadcast({ type: 'say', id: 'old', text: 'game', mood: '', audio: null, estimateMs: 1 });
    stage.broadcast({ type: 'say', id: 'owned', text: 'answer', mood: '', audio: null, estimateMs: 1, owner: { epoch: 'e1', turn: 't1' } });
    stage.broadcast({ type: 'invalidate', owner: { epoch: 'e1', turn: 't1' } });
    expect(old.map((event) => event.type)).toEqual(['say']);
    expect(current.map((event) => event.type)).toEqual(['say', 'say', 'invalidate']);
    expect(preview.map((event) => event.type)).toEqual(['say', 'say', 'invalidate']);
    expect(stage.outputCapabilities()).toEqual({ capableSpeakers: 1, legacySpeakers: 1, capablePreviews: 1, legacyPreviews: 0 });
    const reconnected: any[] = [];
    stage.subscribe((event) => reconnected.push(event), true, 'owned-live-v1');
    expect(reconnected).toEqual([]);
  });
});

it('filters capabilities at the real SSE handler, including preview and unknown clients', async () => {
  const { StageServer } = await import('../src/body/server');
  const { get } = await import('node:http');
  const stage = new Stage();
  stage.outputEpoch = 'epoch';
  const packs = { character: () => ({ id: 'c' }), template: () => ({ id: 't' }) } as any;
  const server = new StageServer({ port: 0, token: 'fixture', packageDir: '.', packs, stage, current: () => ({ character: 'c', template: 't' }) });
  await server.start();
  const port = (server as any).server.address().port;
  const clients: Array<{ request: ReturnType<typeof get>; events: any[] }> = [];
  async function connect(query: string) {
    const events: any[] = [];
    const request = get(`http://127.0.0.1:${port}/events?token=fixture${query}`);
    clients.push({ request, events });
    await new Promise<void>((resolve, reject) => {
      request.on('error', reject);
      request.on('response', (response) => {
        let text = '';
        response.on('data', (chunk) => {
          text += String(chunk);
          const blocks = text.split('\n\n');
          text = blocks.pop() ?? '';
          for (const block of blocks) {
            if (block.startsWith('data: ')) events.push(JSON.parse(block.slice(6)));
          }
          if (events.some((event) => event.type === 'hello')) resolve();
        });
      });
    });
    return events;
  }
  try {
    const legacy = await connect('');
    const unknown = await connect('&outputProtocol=unknown');
    const capable = await connect('&outputProtocol=owned-live-v1');
    const preview = await connect('&outputProtocol=owned-live-v1&preview=1');
    stage.broadcast({ type: 'say', id: 'owned', text: 'answer', mood: '', audio: null, estimateMs: 1, owner: { epoch: 'epoch', turn: 't' } });
    stage.broadcast({ type: 'say', id: 'guest', text: 'legacy', mood: '', audio: null, estimateMs: 1 });
    await vi.waitFor(() => expect(capable.filter((event) => event.type === 'say')).toHaveLength(2));
    expect(legacy.filter((event) => event.type === 'say').map((event) => event.id)).toEqual(['guest']);
    expect(unknown.filter((event) => event.type === 'say').map((event) => event.id)).toEqual(['guest']);
    expect(preview.filter((event) => event.type === 'say').map((event) => event.id)).toEqual(['owned', 'guest']);
    expect(capable[0].outputEpoch).toBe('epoch');
    expect(stage.outputCapabilities()).toEqual({ capableSpeakers: 1, legacySpeakers: 2, capablePreviews: 1, legacyPreviews: 0 });
  } finally {
    for (const client of clients) client.request.destroy();
    server.stop();
  }
});

it('delivers managed output to one negotiated speaker and accepts only its matching terminal receipt', () => {
  const stage = new Stage();
  const speaker: any[] = [];
  const preview: any[] = [];
  stage.setOutputEpoch('epoch');
  stage.subscribe((event) => speaker.push(event), true, 'owned-live-v1', 'speaker', 'managed-stage-v1');
  stage.subscribe((event) => preview.push(event), false, 'owned-live-v1', 'preview', 'managed-stage-v1');
  const output = stage.sendManagedSay({ type: 'say', id: 'say-1', text: 'fixture', mood: '', audio: 'AQ==', estimateMs: 1, owner: { epoch: 'epoch', turn: 'turn' } }, { operationId: 'operation', hostRunId: 'host', sessionKey: 'key', nativeSessionId: 'session', bindingId: 'binding', bindingRevision: 1, showEpoch: 'show' });
  expect(output?.watcherId).toBe('speaker');
  expect(speaker.filter((event) => event.type === 'say')).toHaveLength(1);
  expect(preview.filter((event) => event.type === 'say')).toHaveLength(0);
  const receipt = { protocol: 'managed-stage-v1', receiptId: 'receipt-1', watcherId: 'speaker', epoch: 'epoch', turn: 'turn', sayId: 'say-1', nonce: output!.nonce, subtitle: 'cleared', audio: 'ended' } as const;
  expect(stage.acceptManagedReceipt({ ...receipt, watcherId: 'preview' })).toBe(false);
  expect(stage.acceptManagedReceipt({ ...receipt, epoch: 'wrong' })).toBe(false);
  expect(stage.acceptManagedReceipt({ ...receipt, turn: 'wrong' })).toBe(false);
  expect(stage.acceptManagedReceipt({ ...receipt, nonce: 'wrong' })).toBe(false);
  expect(stage.acceptManagedReceipt(receipt)).toBe(true);
  expect(stage.acceptManagedReceipt(receipt)).toBe(true);
  expect(stage.acceptManagedReceipt({ ...receipt, audio: 'stopped' })).toBe(false);
  expect(stage.managedOutput('say-1')?.receipt).toEqual(receipt);
  stage.subscribe(() => {}, true, 'owned-live-v1', 'second', 'managed-stage-v1');
  expect(stage.sendManagedSay({ type: 'say', id: 'say-2', text: 'no duplicate', mood: '', audio: null, estimateMs: 1, owner: { epoch: 'epoch', turn: 'turn' } }, { operationId: 'operation', hostRunId: 'host', sessionKey: 'key', nativeSessionId: 'session', bindingId: 'binding', bindingRevision: 1, showEpoch: 'show' })).toBeNull();
});

it('accepts late managed receipts at the real HTTP boundary only for the original operation', async () => {
  const { StageServer } = await import('../src/body/server');
  const stage = new Stage();
  stage.setOutputEpoch('epoch');
  const packs = { character: () => ({ id: 'c' }), template: () => ({ id: 't' }) } as any;
  const server = new StageServer({ port: 0, token: 'fixture', packageDir: '.', packs, stage, current: () => ({ character: 'c', template: 't' }) });
  await server.start();
  const origin = new URL(server.url).origin;
  const unsubscribe = stage.subscribe(() => {}, true, 'owned-live-v1', 'old-watcher', 'managed-stage-v1');
  const output = stage.sendManagedSay({ type: 'say', id: 'say', text: 'fixture', mood: '', audio: null, estimateMs: 1, owner: { epoch: 'epoch', turn: 'turn' } }, { operationId: 'operation', hostRunId: 'host', sessionKey: 'key', nativeSessionId: 'session', bindingId: 'binding', bindingRevision: 1, showEpoch: 'show' })!;
  unsubscribe();
  const receipt = { protocol: 'managed-stage-v1', receiptId: 'receipt', watcherId: 'old-watcher', epoch: 'epoch', turn: 'turn', sayId: 'say', nonce: output.nonce, subtitle: 'cleared', audio: 'stopped' };
  const post = (body: object, requestOrigin = origin) => fetch(`${origin}/stage-output/ack?token=fixture`, { method: 'POST', headers: { origin: requestOrigin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    expect((await post(receipt, 'http://127.0.0.1:1')).status).toBe(401);
    expect((await post({ ...receipt, nonce: 'forged' })).status).toBe(409);
    expect((await post(receipt)).status).toBe(200);
    expect((await post(receipt)).status).toBe(200);
    expect((await post({ ...receipt, audio: 'ended' })).status).toBe(409);
    expect(stage.managedOutput('say')?.receipt?.audio).toBe('stopped');
  } finally { server.stop(); }
});

it('keeps managed output unknown when legacy acks or cancellation release its local wait', async () => {
  const stage = new Stage();
  stage.setOutputEpoch('epoch');
  stage.subscribe(() => {}, true, 'owned-live-v1', 'speaker', 'managed-stage-v1');
  const identity = { operationId: 'op-unknown', hostRunId: 'host', sessionKey: 'key', nativeSessionId: 'session', bindingId: 'binding', bindingRevision: 1, showEpoch: 'show' };
  stage.sendManagedSay({ type: 'say', id: 'unknown', text: 'fixture', mood: '', audio: 'AQ==', estimateMs: 10, owner: { epoch: 'epoch', turn: 'turn' } }, identity);
  const controller = new AbortController();
  const waiting = stage.waitManaged('unknown', 10, controller.signal);
  stage.said('unknown');
  stage.audioResult('unknown', 'ended', 'speaker');
  expect(stage.managedOutput('unknown')?.receipt).toBeNull();
  controller.abort();
  expect(await waiting).toBeNull();
  expect(stage.managedOutput('unknown')?.receipt).toBeNull();
});


it('does not accept a receipt after its original record has expired', () => {
  const stage = new Stage();
  stage.setOutputEpoch('epoch');
  stage.subscribe(() => {}, true, 'owned-live-v1', 'speaker', 'managed-stage-v1');
  const identity = { operationId: 'op-expired', hostRunId: 'host', sessionKey: 'key', nativeSessionId: 'session', bindingId: 'binding', bindingRevision: 1, showEpoch: 'show' };
  const output = stage.sendManagedSay({ type: 'say', id: 'expired', text: 'fixture', mood: '', audio: null, estimateMs: 1, owner: { epoch: 'epoch', turn: 'turn' } }, identity)!;
  stage.managedOutput('expired')!.expiresAt = Date.now() - 1;
  expect(stage.acceptManagedReceipt({ protocol: 'managed-stage-v1', receiptId: 'late', watcherId: 'speaker', epoch: 'epoch', turn: 'turn', sayId: 'expired', nonce: output.nonce, subtitle: 'cleared', audio: 'not_started' })).toBe(false);
  expect(stage.managedOutput('expired')?.receipt).toBeNull();
});

it('rejects a managed operation without a valid binding revision', () => {
  const stage = new Stage();
  stage.setOutputEpoch('epoch');
  const events: unknown[] = [];
  stage.subscribe((event) => events.push(event), true, 'owned-live-v1', 'speaker', 'managed-stage-v1');
  const identity = { operationId: 'op', hostRunId: 'host', sessionKey: 'key', nativeSessionId: 'session', bindingId: 'binding', bindingRevision: 0, showEpoch: 'show' };
  expect(stage.sendManagedSay({ type: 'say', id: 'say', text: 'fixture', mood: '', audio: null, estimateMs: 1, owner: { epoch: 'epoch', turn: 'turn' } }, identity)).toBeNull();
  expect(events).toEqual([]);
});
