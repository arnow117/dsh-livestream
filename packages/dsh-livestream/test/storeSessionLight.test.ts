import { afterEach, expect, it, vi } from 'vitest';
import { StoreSessionControl } from '../src/dsh/storeSessionControl';
import type { StoreBinding } from '../src/dsh/storeChannel';
import { StoreAdmissionRejected } from '../src/shared/storeAdmission';

const binding: StoreBinding = { status: 'bound', endpointId: 'live-a', channel: 'live', storeId: 'store-a', bindingId: 'a', bindingRevision: 1, skillBundleVersion: '1.0.0' };
const config = { url: 'http://127.0.0.1:9999', token: 'fixture', endpointId: 'live-a', skillRoot: '/unused' };
afterEach(() => vi.unstubAllGlobals());
it('registers the native session in light mode without a lock or strict routes', async () => {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: URL, init: RequestInit) => {
    calls.push(`${init.method} ${url.pathname}`);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const result = url.pathname.endsWith('/binding') ? binding
      : init.method === 'GET' ? { protocolVersion: 2, hostRunId: null, sessions: [], sessionsNextCursor: null, transition: null }
      : url.pathname.endsWith('/session-control') ? { protocolVersion: 2, hostRunId: body.hostRunId, synchronized: false }
      : url.pathname.endsWith('/status') ? { sessionKey: 'native-a', status: 'active' } : { sessionKey: body.sessionKey, status: 'creating' };
    return new Response(JSON.stringify(result), { status: 200 });
  }));
  const control = new StoreSessionControl(config, null);
  await control.ready({});
  await control.register('native-a', binding);
  await control.activate('native-a', binding);
  expect(control.isActive('native-a', binding)).toBe(true);
  expect(calls).toEqual(['GET /v1/channel/session-control', 'PUT /v1/channel/session-control', 'POST /v1/channel/sessions', 'PUT /v1/channel/sessions/native-a/status', 'GET /v1/channel/binding']);
  control.close();
  expect(control.isActive('native-a', binding)).toBe(false);
});
it('does not downgrade a strict server when locks are absent', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ protocolVersion: 2, hostRunId: null, sessions: [], sessionsNextCursor: null, transition: null, lockIdentifiers: {} }))));
  await expect(new StoreSessionControl(config, null).ready({})).rejects.toThrow();
});
it('rejects an explicitly invalid lock configuration before contacting the service', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await expect(new StoreSessionControl(config, null, false, undefined, true).ready({})).rejects.toThrow('store locks invalid');
  expect(fetch).not.toHaveBeenCalled();
});
it('admits only while the current light binding and native session still match', async () => {
  let actual: unknown = binding;
  vi.stubGlobal('fetch', vi.fn(async (url: URL, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const result = url.pathname.endsWith('/binding') ? actual
      : init.method === 'GET' ? { protocolVersion: 2, hostRunId: null, sessions: [], sessionsNextCursor: null, transition: null }
      : url.pathname.endsWith('/session-control') ? { protocolVersion: 2, hostRunId: body.hostRunId, synchronized: false }
      : url.pathname.endsWith('/status') ? { sessionKey: 'native-a', status: 'active' } : { sessionKey: body.sessionKey, status: 'creating' };
    return new Response(JSON.stringify(result));
  }));
  const control = new StoreSessionControl(config, null);
  await control.ready({});
  await control.register('native-a', binding);
  await control.activate('native-a', binding);
  const commit = vi.fn();
  await control.admit('native-a', binding, 'm', 'epoch', 1, () => true, commit);
  expect(commit).toHaveBeenCalledTimes(1);
  actual = { ...binding, bindingRevision: 2 };
  await expect(control.admit('native-a', binding, 'm', 'epoch', 1, () => true, commit)).rejects.toBeInstanceOf(StoreAdmissionRejected);
  actual = binding;
  await expect(control.admit('native-a', binding, 'm', 'epoch', 1, () => false, commit)).rejects.toBeInstanceOf(StoreAdmissionRejected);
  expect(commit).toHaveBeenCalledTimes(1);
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network failed'); }));
  await expect(control.admit('native-a', binding, 'm', 'epoch', 1, () => true, commit)).rejects.toThrow('network failed');
  control.close();
});

it('does not commit an old message when its session changes during the binding request', async () => {
  let release!: (value: Response) => void;
  let blockBinding = false;
  vi.stubGlobal('fetch', vi.fn(async (url: URL, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (url.pathname.endsWith('/binding')) return blockBinding ? new Promise<Response>((resolve) => { release = resolve; }) : new Response(JSON.stringify(binding));
    const result = url.pathname.endsWith('/binding') ? binding
      : init.method === 'GET' ? { protocolVersion: 2, hostRunId: null, sessions: [], sessionsNextCursor: null, transition: null }
      : url.pathname.endsWith('/session-control') ? { protocolVersion: 2, hostRunId: body.hostRunId, synchronized: false }
      : url.pathname.endsWith('/status') ? { sessionKey: 'native-a', status: 'active' } : { sessionKey: body.sessionKey, status: 'creating' };
    return new Response(JSON.stringify(result));
  }));
  const control = new StoreSessionControl(config, null);
  await control.ready({}); await control.register('native-a', binding); await control.activate('native-a', binding);
  let current = true;
  blockBinding = true;
  const commit = vi.fn();
  const pending = control.admit('native-a', binding, 'old', 'epoch-a', 1, () => current, commit);
  current = false;
  release(new Response(JSON.stringify(binding)));
  await expect(pending).rejects.toBeInstanceOf(StoreAdmissionRejected);
  expect(commit).not.toHaveBeenCalled();
  control.close();
});

it('rechecks identity during activation while permitting a new publication', async () => {
  let actual: unknown = { ...binding, skillBundleVersion: '2.0.0' };
  vi.stubGlobal('fetch', vi.fn(async (url: URL, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const result = url.pathname.endsWith('/binding') ? actual
      : init.method === 'GET' ? { protocolVersion: 2, hostRunId: null, sessions: [], sessionsNextCursor: null, transition: null }
      : url.pathname.endsWith('/session-control') ? { protocolVersion: 2, hostRunId: body.hostRunId, synchronized: false }
      : url.pathname.endsWith('/status') ? { sessionKey: url.pathname.includes('native-b') ? 'native-b' : 'native-a', status: 'active' } : { sessionKey: body.sessionKey, status: 'creating' };
    return new Response(JSON.stringify(result));
  }));
  const control = new StoreSessionControl(config, null);
  await control.ready({}); await control.register('native-a', binding); await control.activate('native-a', binding);
  expect(control.isActive('native-a', binding)).toBe(true);
  actual = { ...binding, storeId: 'other' };
  await expect(control.activate('native-b', binding)).rejects.toThrow('binding changed during activation');
  expect(control.isActive('native-b', binding)).toBe(false);
  control.close();
});
