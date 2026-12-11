// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Console, bindConsole, sessionContextStartBlockReason } from '../src/console/console';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * 正式评审 R2：损坏的保存记录（invalid）不同于真正无配置的 legacy——
 * 开始动作的守卫在两层验证：导出的拒绝理由函数（回调层，任何副作用前拒绝）
 * 与真实组件（invalid 时按钮禁用 + 点击零 native/preset/broadcast/onair 副作用）。
 */

const corruptedBySchema = { sessionContext: { invalid: '不支持的 schemaVersion' } };
const corruptedByBindings = { sessionContext: { invalid: '损坏的绑定' } };

describe('console start action refuses a corrupted session-context record before any side effect', () => {
  it('rejects corrupted records and accepts saved and legacy states at the callback guard', () => {
    expect(sessionContextStartBlockReason(corruptedBySchema)).toContain('会话设置已损坏');
    expect(sessionContextStartBlockReason(corruptedBySchema)).toContain('修正或关闭');
    expect(sessionContextStartBlockReason(corruptedByBindings)).toContain('会话设置已损坏');
    // saved 与真正无配置 legacy 都放行（返回 null）
    expect(sessionContextStartBlockReason({ sessionContext: { saved: { revision: 1 } } } as never)).toBeNull();
    expect(sessionContextStartBlockReason({ sessionContext: undefined })).toBeNull();
    expect(sessionContextStartBlockReason(null)).toBeNull();
  });

  describe('real component action', () => {
    let dir: string;
    let element: HTMLDivElement;
    let root: Root;
    let runtime: typeof import('../src/dsh/runtime');
    const env = { ...process.env };
    const routes = new Map<string, (request: Request) => Response | Promise<Response>>();
    const feedEvents = new Map<string, (event: MessageEvent) => void>();
    const calledPaths: string[] = [];
    const recorders = {
      workspacesSnapshots: 0,
      sessionsCreated: 0,
      presetSelected: 0,
      sessionsUsed: 0,
    };

    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), 'console-start-guard-'));
      process.env.DSH_HOME = dir;
      process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL = '0';
      const host = await import('../src/dsh/index');
      runtime = await import('../src/dsh/runtime');
      host.apply({
        effect(effect: () => unknown, label?: string) {
          if (['state', 'settings'].includes(label ?? '')) effect();
        },
        provide() {},
        connection: { fetch: { register(route: { path: string; fetch: (request: Request) => Response }) { routes.set(route.path, route.fetch); return () => {}; } } },
      });
      vi.stubGlobal('EventSource', class {
        onmessage?: (event: { data: string }) => void;
        addEventListener(name: string, listener: (event: MessageEvent) => void) {
          feedEvents.set(name, listener);
        }
        close() {}
      });
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input), 'http://localhost');
        calledPaths.push(url.pathname);
        const route = routes.get(url.pathname);
        if (!route) throw new Error(`unexpected route ${url.pathname}`);
        return route(new Request(url, init));
      }));
      bindConsole({
        workspaces: { list: { getSnapshot() { recorders.workspacesSnapshots += 1; return { items: [{ workspaceId: 'ws-guard' }] }; } } },
        uiWorkspace: { openSession() {} },
        sessions: {
          create() { recorders.sessionsCreated += 1; return Promise.resolve('legacy-session'); },
          using<T>(_target: string, _options: { source: string }, operation: (reference: { ready: Promise<{ session: any }> }) => T | Promise<T>): Promise<T> {
            recorders.sessionsUsed += 1;
            return Promise.resolve(operation({ ready: Promise.resolve({ session: { id: 'legacy-session' } }) }));
          },
        },
        remote: { agentPresets: { select() { recorders.presetSelected += 1; return Promise.resolve({ agentPreset: 'dsh-livestream' } as never); } } },
        layout: { selectPanel() {} },
      });
      Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
      element = document.createElement('div');
      document.body.append(element);
      root = createRoot(element);
    });

    afterAll(async () => {
      await act(async () => root.unmount());
      element.remove();
      runtime.show.dispose();
      vi.unstubAllGlobals();
      process.env = env;
      await rm(dir, { recursive: true, force: true });
    });

    /** 卸载旧根并新建：React 根 unmount 后不可复用，重挂载必须换新 root */
    const remount = async () => {
      await act(async () => root.unmount());
      root = createRoot(element);
      await act(async () => root.render(<Console />));
    };

    const startButton = () => [...element.querySelectorAll('button')].find((item) => item.textContent?.trim().includes('开始'));

    const assertNoSideEffects = (before: number) => {
      expect(recorders).toEqual({ workspacesSnapshots: 0, sessionsCreated: 0, presetSelected: 0, sessionsUsed: 0 });
      const sideEffectPaths = calledPaths.slice(before).filter((path) => /onair|\/sessions|broadcast/.test(path));
      expect(sideEffectPaths, `no native/broadcast/onair side effects expected, got ${sideEffectPaths.join(',')}`).toEqual([]);
    };

    it('describes a browser stage subscription without inferring OBS identity', async () => {
      runtime.updateSettings({ livePlatform: 'bilibili' });
      const off = runtime.show.stage.subscribe(() => {}, true);
      try {
        await remount();
        expect(element.textContent).toContain('舞台已连接 1 个');
        expect(element.textContent).not.toContain('OBS 已连上');
      } finally { off(); }
    });

    it('disables the start button for an unknown schemaVersion and records zero side effects on click', async () => {
      runtime.settings.sessionContext = { schemaVersion: 2, revision: 3, config: { enabled: false, cwd: '', skillSources: [], readRoots: [] }, bindings: { cwd: null, skills: [], roots: [] } };
      await remount();
      const button = startButton();
      expect(button).toBeDefined();
      expect(button!.disabled, 'corrupted record must disable the start button (supplementary guard)').toBe(true);
      const before = calledPaths.filter((path) => path !== '/api/dsh-livestream/state').length;
      await act(async () => { button!.click(); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      assertNoSideEffects(before);
    });

    it('disables the start button for corrupted bindings and records zero side effects on click', async () => {
      runtime.settings.sessionContext = { schemaVersion: 1, revision: 4, config: { enabled: true, cwd: '/tmp/guard', skillSources: [], readRoots: [] }, bindings: { cwd: null, skills: [{ path: 'not-absolute', dev: -1, ino: 0, index: 0 }], roots: [] } };
      await remount();
      const button = startButton();
      expect(button!.disabled).toBe(true);
      const before = calledPaths.filter((path) => path !== '/api/dsh-livestream/state').length;
      await act(async () => { button!.click(); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      assertNoSideEffects(before);
    });

    it('re-enables the managed start path after the owner explicitly replaces the corrupted record', async () => {
      runtime.settings.sessionContext = { schemaVersion: 1, revision: 0, config: { enabled: false, cwd: '', skillSources: [], readRoots: [] }, bindings: { cwd: null, skills: [], roots: [] } };
      await remount();
      const button = startButton();
      expect(button!.disabled).toBe(false);
      const before = calledPaths.filter((path) => path !== '/api/dsh-livestream/state').length;
      await act(async () => { button!.click(); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      // 显式替换损坏记录后：走管理创建路径（POST /sessions 已发出）
      expect(calledPaths.slice(before).some((path) => path.endsWith('/api/dsh-livestream/sessions'))).toBe(true);
    });

    it('starts platform-independent rehearsal from a local-only workbench', async () => {
      const statePath = '/api/dsh-livestream/state';
      const readState = routes.get(statePath)!;
      routes.set(statePath, async (request) => {
        const response = await readState(request);
        const state = await response.json();
        return Response.json({ ...state, runtime: { ...state.runtime, localRehearsal: true } });
      });
      try {
        await remount();
        const button = [...element.querySelectorAll('button')].find((item) => item.textContent?.trim() === '开始本机彩排');
        expect(button).toBeDefined();
        expect(button?.disabled).toBe(false);
        const before = vi.mocked(fetch).mock.calls.length;
        await act(async () => { button?.click(); });
        const calls = vi.mocked(fetch).mock.calls.slice(before);
        const session = calls.find(([path]) => String(path).endsWith('/api/dsh-livestream/sessions'));
        expect(JSON.parse(String(session?.[1]?.body))).toMatchObject({ intent: 'rehearsal' });
        expect(calls.some(([path]) => String(path).includes('/broadcast/'))).toBe(false);
      } finally {
        routes.set(statePath, readState);
      }
    });

    it('asks the owner host to create and start a Bilibili session when no context was saved', async () => {
      runtime.updateSettings({ livePlatform: 'bilibili', broadcast: false, sessionContext: undefined });
      const native = recorders.sessionsCreated;
      const selections = recorders.presetSelected;
      const requests: unknown[] = [];
      routes.set('/api/dsh-livestream/sessions', async (request) => {
        requests.push(await request.json());
        return Response.json({ ok: true, sessionId: 'owner-native-session' });
      });
      routes.set('/api/dsh-livestream/onair', async (request) => {
        requests.push(await request.json());
        return Response.json({ ok: true });
      });
      try {
        await remount();
        const start = [...element.querySelectorAll('button')].find((item) => item.textContent?.trim() === '开始彩排');
        expect(start).toBeDefined();
        expect(start?.disabled).toBe(false);
        await act(async () => { start!.click(); });
        expect(requests).toEqual([
          { workspaceId: 'ws-guard', intent: 'platform' },
          { sessionId: 'owner-native-session', intent: 'platform' },
        ]);
        expect(recorders.sessionsCreated).toBe(native);
        expect(recorders.presetSelected).toBe(selections);
      } finally {
        routes.delete('/api/dsh-livestream/sessions');
        routes.delete('/api/dsh-livestream/onair');
      }
    });

    it('passes the created native identity to the Bilibili push request', async () => {
      const previous = runtime.settings.broadcast;
      runtime.updateSettings({ livePlatform: 'bilibili', broadcast: true, sessionContext: undefined });
      const push = vi.fn(async (request: Request) => {
        expect(await request.json()).toEqual({ sessionId: 'owner-broadcast-session' });
        return Response.json({ ok: false, error: '推流准备失败' }, { status: 409 });
      });
      routes.set('/api/dsh-livestream/sessions', () => Response.json({ ok: true, sessionId: 'owner-broadcast-session' }));
      routes.set('/api/dsh-livestream/broadcast/start', push);
      try {
        await remount();
        const button = [...element.querySelectorAll('button')].find((item) => item.textContent?.trim() === '开播');
        expect(button?.disabled).toBe(false);
        await act(async () => { button!.click(); });
        expect(push).toHaveBeenCalledOnce();
        expect(element.textContent).toContain('推流准备失败');
      } finally {
        routes.delete('/api/dsh-livestream/sessions');
        routes.delete('/api/dsh-livestream/broadcast/start');
        runtime.updateSettings({ broadcast: previous });
      }
    });

    it('waits for streaming status of the Bilibili session created by this start', async () => {
      const previous = runtime.settings.broadcast;
      runtime.updateSettings({ livePlatform: 'bilibili', broadcast: true, sessionContext: undefined });
      const sessionId = 'owner-expected-broadcast-session';
      const onair = vi.fn(async (request: Request) => {
        expect(await request.json()).toEqual({ sessionId, intent: 'platform' });
        return Response.json({ ok: true });
      });
      routes.set('/api/dsh-livestream/sessions', () => Response.json({ ok: true, sessionId }));
      routes.set('/api/dsh-livestream/broadcast/start', () =>
        Response.json({ ok: true, broadcast: { phase: 'preparing', sessionId } }));
      routes.set('/api/dsh-livestream/onair', onair);
      vi.useFakeTimers();
      try {
        await remount();
        const button = [...element.querySelectorAll('button')].find((item) => item.textContent?.trim() === '开播');
        expect(button?.disabled).toBe(false);
        const broadcastEvent = feedEvents.get('broadcast');
        expect(broadcastEvent).toBeDefined();
        const update = (eventSessionId: string) => broadcastEvent?.(
          new MessageEvent('broadcast', { data: JSON.stringify({ phase: 'streaming', sessionId: eventSessionId }) }),
        );
        await act(async () => {
          button!.click();
          update('other-broadcast-session');
          await vi.advanceTimersByTimeAsync(1201);
        });
        expect(onair).not.toHaveBeenCalled();
        await act(async () => {
          update(sessionId);
          await vi.advanceTimersByTimeAsync(500);
        });
        expect(onair).toHaveBeenCalledOnce();
      } finally {
        await act(async () => {
          feedEvents.get('broadcast')?.(new MessageEvent('broadcast', { data: JSON.stringify({ phase: 'idle', sessionId }) }));
          await vi.advanceTimersByTimeAsync(501);
        });
        vi.useRealTimers();
        routes.delete('/api/dsh-livestream/sessions');
        routes.delete('/api/dsh-livestream/broadcast/start');
        routes.delete('/api/dsh-livestream/onair');
        runtime.updateSettings({ broadcast: previous });
      }
    });

    it('stops an earlier broadcast after a refresh before creating a new session', async () => {
      const previous = runtime.settings.broadcast;
      runtime.updateSettings({ livePlatform: 'bilibili', broadcast: true, sessionContext: undefined });
      const sessionId = 'new-broadcast-session';
      const original = {
        ...runtime.broadcast.status(), phase: 'streaming', sessionId: 'previous-broadcast-session',
        step: '推流中', ownedActivity: true,
      };
      let broadcast = original;
      const readState = routes.get('/api/dsh-livestream/state')!;
      const stateWithBroadcast = async (request: Request) =>
        Response.json({ ...await (await readState(request)).json(), broadcast });
      const stop = vi.fn()
        .mockImplementationOnce(async (request: Request) => {
          expect(await request.clone().json()).toEqual({ sessionId: original.sessionId });
          broadcast = { ...original, phase: 'error', step: '', error: '清理失败' };
          return stateWithBroadcast(request);
        })
        .mockImplementationOnce(async (request: Request) => {
          broadcast = { ...original, phase: 'idle', step: '', ownedActivity: false };
          return stateWithBroadcast(request);
        });
      const create = vi.fn(() => Response.json({ ok: true, sessionId }));
      const start = vi.fn(async (request: Request) => {
        expect(await request.json()).toEqual({ sessionId });
        return Response.json({ ok: true });
      });
      const onair = vi.fn(async (request: Request) => {
        expect(await request.json()).toEqual({ sessionId, intent: 'platform' });
        return Response.json({ ok: true });
      });
      routes.set('/api/dsh-livestream/state', stateWithBroadcast);
      routes.set('/api/dsh-livestream/broadcast/stop', stop);
      routes.set('/api/dsh-livestream/sessions', create);
      routes.set('/api/dsh-livestream/broadcast/start', start);
      routes.set('/api/dsh-livestream/onair', onair);
      const button = (label: string) => [...element.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);
      const broadcastEvent = (data: unknown) => feedEvents.get('broadcast')?.(new MessageEvent('broadcast', { data: JSON.stringify(data) }));
      vi.useFakeTimers();
      try {
        await remount();
        await act(async () => broadcastEvent(original));
        expect(element.textContent).toContain('推流中');
        const stopButton = button('停止推流');
        expect(stopButton?.disabled).toBe(false);
        expect(button('开播')).toBeUndefined();
        expect(button('开始本机彩排')?.disabled).toBe(true);
        await act(async () => stopButton!.click());
        expect(stop).toHaveBeenCalledOnce();
        expect(element.textContent).toContain('清理失败');
        expect(button('开播')).toBeUndefined();
        expect(create).not.toHaveBeenCalled();
        await act(async () => button('重试停止推流')!.click());
        expect(stop).toHaveBeenCalledTimes(2);
        expect(button('开播')?.disabled).toBe(false);
        await act(async () => {
          button('开播')!.click();
          await vi.advanceTimersByTimeAsync(0);
          broadcastEvent({ ...original, sessionId });
          await vi.advanceTimersByTimeAsync(1201);
        });
        expect(create).toHaveBeenCalledOnce();
        expect(start).toHaveBeenCalledOnce();
        expect(onair).toHaveBeenCalledOnce();
      } finally {
        await act(async () => {
          broadcastEvent({ ...original, phase: 'idle', sessionId, ownedActivity: false });
          await vi.advanceTimersByTimeAsync(1301);
        });
        vi.useRealTimers();
        routes.set('/api/dsh-livestream/state', readState);
        for (const path of ['broadcast/stop', 'sessions', 'broadcast/start', 'onair']) routes.delete(`/api/dsh-livestream/${path}`);
        runtime.updateSettings({ broadcast: previous });
      }
    });

    it('shows the original native identity when the host cannot finish preparing the session', async () => {
      runtime.updateSettings({ livePlatform: 'bilibili', broadcast: false, sessionContext: undefined });
      const used = recorders.sessionsUsed;
      routes.set('/api/dsh-livestream/sessions', () => Response.json({
        ok: false, code: 'session_unknown', sessionId: 'livestream-original-fixture',
        sessionOutcome: 'created', storeActivation: 'unconfirmed',
        error: '门店会话激活结果未确认。原会话 livestream-original-fixture 已创建，未放行开场，请在 DSH 核对',
      }, { status: 503 }));
      try {
        await remount();
        const button = startButton();
        expect(button?.disabled).toBe(false);
        const before = calledPaths.length;
        await act(async () => { button!.click(); });
        expect(element.textContent).toContain('livestream-original-fixture');
        expect(calledPaths.slice(before)).not.toContain('/api/dsh-livestream/onair');
        expect(recorders.sessionsUsed).toBe(used);
      } finally {
        routes.delete('/api/dsh-livestream/sessions');
      }
    });
  });
});
