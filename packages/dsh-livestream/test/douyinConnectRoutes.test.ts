import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const socketFixture = vi.hoisted(() => ({ hold: false, release: null as null | (() => void) }));
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  class Socket extends EventEmitter {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 0;
    constructor(url: URL) {
      super();
      const roomId = url.searchParams.get('roomId');
      const reply = () => {
        this.readyState = 1;
        this.emit('open');
        this.emit('message', Buffer.from(JSON.stringify({ type: '__connected', roomId, room: { roomId, status: 'live' } })));
      };
      if (socketFixture.hold) socketFixture.release = reply;
      else queueMicrotask(reply);
    }
    terminate() { this.readyState = 3; this.emit('close'); }
    ping() {}
  }
  return { default: Socket };
});

describe('explicit owner subscription', () => {
  let dir: string;
  let runtime: typeof import('../src/dsh/runtime');
  const env = { ...process.env };
  const routes = new Map<string, (request: Request) => Response | Promise<Response>>();
  const post = (path: string, value: object = {}) => routes.get(`/api/dsh-livestream/${path}`)!(new Request('http://localhost/', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
  }));
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'douyin-connect-'));
    process.env.DSH_HOME = dir;
    process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL = '1';
    process.env.DSH_LIVESTREAM_DOUYIN_BRIDGE_URL = 'http://127.0.0.1:1';
    vi.stubGlobal('fetch', async (input: URL | string) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/accounts') return Response.json({ accounts: [{ id: 'anon', name: 'dsh-livestream-anonymous-test', hasCookie: false, hasLogin: false }] });
      return Response.json({ room: { roomId: '1234567890123456789', status: 'connecting' } });
    });
    const host = await import('../src/dsh/index');
    runtime = await import('../src/dsh/runtime');
    host.apply({
      effect(effect: () => unknown, label?: string) {
        if (['state', 'settings', 'connect', 'disconnect', 'offair'].includes(label ?? '')) effect();
      },
      provide() {},
      connection: { fetch: { register(route: { path: string; fetch: (request: Request) => Response }) { routes.set(route.path, route.fetch); return () => {}; } } },
    });
  });
  afterAll(async () => {
    runtime.show.dispose();
    vi.unstubAllGlobals();
    process.env = env;
    await rm(dir, { recursive: true, force: true });
  });
  it('requires a saved room, then holds the target until explicit disconnect', async () => {
    expect((await post('settings', { livePlatform: 'douyin' })).status).toBe(200);
    expect((await post('connect')).status).toBe(400);
    expect((await post('settings', { douyinRoomId: '1234567890123456789' })).status).toBe(200);
    expect((await post('connect')).status).toBe(200);
    expect(runtime.show.hub.currentConfig).toMatchObject({ platform: 'douyin', roomId: '1234567890123456789' });
    expect((await post('connect')).status).toBe(409);
    expect((await post('settings', { livePlatform: 'bilibili' })).status).toBe(409);
    expect((await post('disconnect')).status).toBe(200);
    expect(runtime.show.hub.currentConfig).toBeNull();
    expect((await post('settings', { livePlatform: 'bilibili' })).status).toBe(200);
  });

  it('connects a saved source separately from explicitly adopting it into the current rehearsal', async () => {
    runtime.show.goLive('rehearsal', undefined, undefined, { rehearsal: true });
    try {
      const state = async () => (await routes.get('/api/dsh-livestream/state')!(new Request('http://localhost/'))).json();
      const before = await state();
      const source = { platform: 'douyin', roomId: '1234567890123456789' };
      expect((await post('connect', { action: 'connect', source, controlRevision: before.roomControl.controlRevision })).status).toBe(200);
      const connected = await state();
      expect(connected.settings.livePlatform).toBe('bilibili');
      expect(connected.show.rehearsalSource).toBeNull();
      expect(runtime.show.currentSession).toBe('rehearsal');
      expect((await post('connect', { action: 'adopt', source, controlRevision: before.roomControl.controlRevision })).status).toBe(409);
      expect((await post('connect', { action: 'adopt', source: { ...source, roomId: 'wrong' }, controlRevision: connected.roomControl.controlRevision })).status).toBe(409);
      expect((await post('connect', { action: 'adopt', source, controlRevision: connected.roomControl.controlRevision })).status).toBe(200);
      expect((await state()).show.rehearsalSource).toEqual(source);
      const active = await state();
      expect((await post('disconnect', { controlRevision: active.roomControl.controlRevision })).status).toBe(200);
      expect((await state()).show.rehearsalSource).toBeNull();
      expect(runtime.show.currentSession).toBe('rehearsal');
    } finally {
      runtime.show.disconnect();
      runtime.show.endLiveImmediately();
    }
  });

  it('does not connect a source when its originating rehearsal was replaced during collector startup', async () => {
    runtime.show.goLive('old', undefined, undefined, { rehearsal: true });
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { started = resolve; });
    const ready = new Promise<void>((resolve) => { release = resolve; });
    const installed = vi.spyOn(runtime.workbench, 'installed', 'get').mockReturnValue(true);
    const ensure = vi.spyOn(runtime.workbench, 'ensureCollector').mockImplementation(async () => { started(); await ready; });
    const connect = vi.spyOn(runtime.show.hub, 'connect');
    try {
      const before = await (await routes.get('/api/dsh-livestream/state')!(new Request('http://localhost/'))).json();
      const pending = post('connect', { action: 'connect', source: { platform: 'douyin', roomId: '1234567890123456789' }, controlRevision: before.roomControl.controlRevision });
      await waiting;
      runtime.show.goLive('replacement', undefined, undefined, { rehearsal: true });
      release();
      expect((await pending).status).toBe(409);
      expect(connect).not.toHaveBeenCalled();
      expect(runtime.show.currentSession).toBe('replacement');
    } finally {
      release();
      installed.mockRestore(); ensure.mockRestore(); connect.mockRestore();
      runtime.show.endLiveImmediately();
    }
  });

  it('cancels a pending subscription before ending a rehearsal and ignores its late receipt', async () => {
    runtime.show.goLive('old-pending', undefined, undefined, { rehearsal: true });
    socketFixture.hold = true;
    try {
      const before = await (await routes.get('/api/dsh-livestream/state')!(new Request('http://localhost/'))).json();
      const pending = post('connect', { action: 'connect', source: { platform: 'douyin', roomId: '1234567890123456789' }, controlRevision: before.roomControl.controlRevision });
      await vi.waitFor(() => expect(socketFixture.release).toBeTypeOf('function'));
      expect((await post('offair', { intent: 'rehearsal' })).status).toBe(200);
      runtime.show.goLive('replacement-after-offair', undefined, undefined, { rehearsal: true });
      socketFixture.release?.();
      expect((await pending).status).not.toBe(200);
      expect(runtime.show.currentSession).toBe('replacement-after-offair');
      expect(runtime.show.hub.currentConfig).toBeNull();
      expect(runtime.show.status().rehearsalSource).toBeNull();
    } finally {
      socketFixture.hold = false;
      socketFixture.release = null;
      runtime.show.disconnect();
      runtime.show.endLiveImmediately();
    }
  });

  it('retains an unknown dispatched collector mutation when its rehearsal ends', async () => {
    runtime.show.goLive('pending-mutation', undefined, undefined, { rehearsal: true });
    let dispatched!: () => void;
    let failRequest!: (reason: Error) => void;
    const sent = new Promise<void>((resolve) => { dispatched = resolve; });
    vi.stubGlobal('fetch', async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/stats') return Response.json({ uptimeSec: 1 });
      if (url.pathname === '/api/accounts') return Response.json({ accounts: [{ id: 'anon', name: 'dsh-livestream-anonymous-test', hasCookie: false, hasLogin: false }] });
      if (url.pathname === '/api/rooms/connect' && init?.method === 'POST') {
        dispatched();
        return new Promise<Response>((_, reject) => { failRequest = reject; });
      }
      return Response.json({}, { status: 404 });
    });
    try {
      const before = await (await routes.get('/api/dsh-livestream/state')!(new Request('http://localhost/'))).json();
      const pending = post('connect', { action: 'connect', source: { platform: 'douyin', roomId: '1234567890123456789' }, controlRevision: before.roomControl.controlRevision });
      await sent;
      expect((await post('offair', { intent: 'rehearsal' })).status).toBe(200);
      failRequest(new Error('unknown result'));
      expect((await pending).status).not.toBe(200);
      const after = await (await routes.get('/api/dsh-livestream/state')!(new Request('http://localhost/'))).json();
      expect(after.roomControl.operation).toMatchObject({ state: 'unknown', type: 'connect', target: '1234567890123456789' });
      expect(after.roomControl.targetLocked).toBe(true);
      expect(runtime.show.hub.currentConfig).toBeNull();
    } finally {
      runtime.show.endLiveImmediately();
    }
  });
});
