// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { bindConsole, Console } from '../src/console/console';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('offers the failed show recovery and sends its identity through prepare, create and onair without broadcast', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'store-recovery-console-'));
  const previous = { ...process.env };
  process.env.DSH_HOME = dir;
  await mkdir(join(dir, 'dsh-livestream'));
  await writeFile(join(dir, 'dsh-livestream', 'settings.json'), JSON.stringify({ stagePort: 0, broadcast: true }));
  const runtime = await import('../src/dsh/runtime');
  const host = await import('../src/dsh/index');
  let stateRoute!: (r: Request) => Promise<Response> | Response;
  host.apply({ effect(fn: () => unknown, label?: string) { if (label === 'state') fn(); }, provide() {}, connection: { fetch: { register(route: any) { stateRoute = route.fetch; return () => {}; } } } });
  runtime.show.goLive('old', undefined, undefined, { rehearsal: true });
  runtime.show.storeTurnUnavailable('old', runtime.show.currentSessionGeneration, runtime.show.currentTopicSequence);
  const calls: Array<{ path: string; data: any }> = [];
  vi.stubGlobal('EventSource', class { onmessage?: unknown; addEventListener() {} close() {} });
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    if ((!init?.method || init.method === 'GET') && url.pathname.endsWith('/operations')) return new Response(JSON.stringify({ ok: true, catalog: { status: 'unavailable' }, active: null, operations: { products: { revision: 0, items: [] }, script: { revision: 0, text: '' } } }));
    if (!init?.method || init.method === 'GET') return stateRoute(new Request(url));
    const data = JSON.parse(String(init.body));
    calls.push({ path: url.pathname.split('/').at(-1)!, data });
    return new Response(JSON.stringify(url.pathname.endsWith('/workbench') ? { ok: true, operationId: 'op' }
      : url.pathname.endsWith('/sessions') ? { ok: true, sessionId: 'new' } : { ok: true }), { status: 200 });
  }));
  bindConsole({ workspaces: { list: { getSnapshot: () => ({ items: [{ workspaceId: 'ws' }] }) } }, uiWorkspace: { openSession() {} },
    sessions: { create: async () => 'unused', using: async (_id: string, _options: any, fn: any) => fn({ ready: Promise.resolve({ session: { rename: async () => {} } }) }) },
    remote: { agentPresets: { select: async () => ({ ok: true }) } }, layout: { selectPanel() {} } } as any);
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
  const element = document.createElement('div'); document.body.append(element); const root = createRoot(element);
  try {
    await act(async () => { root.render(<Console />); });
    const button = [...element.querySelectorAll('button')].find((item) => item.textContent?.trim() === '新开直播会话');
    expect(button).toBeDefined();
    await act(async () => { button!.click(); await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(calls).toEqual([
      { path: 'workbench', data: { action: 'start-show', intent: 'rehearsal', replaceSessionId: 'old' } },
      { path: 'sessions', data: { workspaceId: 'ws', operationId: 'op', replaceSessionId: 'old', intent: 'rehearsal' } },
      { path: 'onair', data: { sessionId: 'new', intent: 'rehearsal', replaceSessionId: 'old', operationId: 'op' } },
    ]);
  } finally {
    await act(async () => root.unmount()); element.remove(); runtime.show.dispose(); vi.unstubAllGlobals();
    process.env = previous; await rm(dir, { recursive: true, force: true });
  }
});
