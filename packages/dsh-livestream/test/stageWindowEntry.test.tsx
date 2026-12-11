// @vitest-environment jsdom
/** 预览旁唯一可控舞台入口（REQ-023 / FEAT-020-T002 入口整合）：相位推导、单窗口、失败收尾与聚焦行为。 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StageWindowEntry, useLocalStageController, type LocalStageController } from '../src/console/LocalStageWindow';
import type { LocalStageState } from '../src/shared/localStage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const stateOf = (patch: Partial<LocalStageState> = {}): LocalStageState => ({
  bindingId: '', ready: false, revision: 0,
  camera: 'off', mic: 'off', monitor: 'off',
  micOptions: { selected: 'default', items: [{ key: 'default', label: '默认麦克风' }] },
  trial: { state: 'idle' }, pending: null,
  reason: '尚未打开可控舞台窗口：点直播台预览旁的「打开舞台」',
  ...patch,
});

interface FakeHandle {
  closed: boolean;
  opener: null;
  focus: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  location: { href: string };
}

describe('预览旁唯一可控舞台入口', () => {
  let element: HTMLElement;
  let root: Root | null = null;
  let controller: LocalStageController | null = null;
  let currentState: () => LocalStageState;
  let openSpecs: Array<{ ok: boolean; url?: string; error?: string; status?: number; rejectName?: string }>;
  const openMock = vi.fn<() => FakeHandle | null>();
  let handles: FakeHandle[] = [];

  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const path = new URL(String(input), 'http://localhost').pathname;
    if (path !== '/api/dsh-livestream/local-stage') return new Response(JSON.stringify({ ok: false, error: `unexpected ${path}` }), { status: 404 });
    if (method === 'GET') return new Response(JSON.stringify({ ok: true, localStage: currentState() }), { status: 200 });
    const spec = openSpecs.shift();
    if (!spec) return new Response(JSON.stringify({ ok: false, error: 'no queued open' }), { status: 500 });
    if (spec.rejectName) throw Object.assign(new Error(spec.error ?? 'timeout'), { name: spec.rejectName });
    if (!spec.ok) return new Response(JSON.stringify({ ok: false, error: spec.error }), { status: spec.status ?? 500 });
    return new Response(JSON.stringify({ ok: true, url: spec.url }), { status: 200 });
  });

  const makeHandle = (): FakeHandle => {
    const handle: FakeHandle = { closed: false, opener: null, focus: vi.fn(), close: vi.fn(), location: { href: '' } };
    handle.close = vi.fn(() => { handle.closed = true; }); // 真实窗口 close 后句柄 closed 翻转
    return handle;
  };

  const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

  const button = () => [...element.querySelectorAll('button')].find((item) => ['打开舞台', '回到舞台'].includes(item.textContent?.trim() ?? '')) as HTMLButtonElement;
  const status = () => element.querySelector('.dl-stage-status')?.textContent ?? '';

  const mount = async () => {
    element = document.createElement('div');
    document.body.append(element);
    root = createRoot(element);
    const Harness = () => {
      controller = useLocalStageController();
      return <StageWindowEntry controller={controller} />;
    };
    await act(async () => {
      root!.render(<Harness />);
      await vi.advanceTimersByTimeAsync(0);
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('crypto', { randomUUID: () => 'req-1' });
    (window as unknown as { open: unknown }).open = openMock;
    currentState = () => stateOf();
    openSpecs = [];
    handles = [];
    fetchMock.mockClear();
    openMock.mockReset().mockImplementation(() => handles.shift() ?? null);
  });
  afterEach(async () => {
    await act(async () => { root?.unmount(); root = null; });
    element.remove();
    delete (window as unknown as { open?: unknown }).open;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('未绑定时显示「打开舞台」与宿主原因', async () => {
    await mount();
    expect(button().textContent).toBe('打开舞台');
    expect(button().disabled).toBe(false);
    expect(status()).toContain('尚未打开可控舞台窗口');
  });

  it('打开走用户手势内的同步 window.open，成功后连接中、按钮仍可用', async () => {
    const handle = makeHandle();
    handles = [handle];
    openSpecs = [{ ok: true, url: 'http://127.0.0.1:7391/?token=t#ls=tok' }];
    await mount();
    await act(async () => { button().click(); });
    await flush(0);
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(openMock).toHaveBeenCalledWith('about:blank', '_blank', 'popup,width=960,height=720');
    expect(handle.opener).toBeNull();
    expect(handle.location.href).toBe('http://127.0.0.1:7391/?token=t#ls=tok');
    // 窗口已打开但宿主还没绑定：连接中；绑定没建立前按钮不再是 disabled（打开已结束，可再点）
    expect(status()).toContain('连接中');
    expect(button().disabled).toBe(false);
  });

  it('连续点击只产生一个窗口和一次签发', async () => {
    handles = [makeHandle()];
    const first = handles[0];
    openSpecs = [{ ok: true, url: 'http://127.0.0.1:7391/?token=t#ls=tok' }];
    await mount();
    await act(async () => { button().click(); button().click(); button().click(); await vi.advanceTimersByTimeAsync(0); });
    expect(openMock).toHaveBeenCalledTimes(1);
    const posts = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
    expect(posts).toHaveLength(1);
    // 三次点击共用同一个窗口，窗口只被导航一次
    expect(first.location.href).toBe('http://127.0.0.1:7391/?token=t#ls=tok');
    expect(first.close).not.toHaveBeenCalled();
  });

  it('弹窗被拦截时给出打开失败反馈，不签发凭证', async () => {
    openMock.mockImplementation(() => null);
    await mount();
    await act(async () => { button().click(); await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'POST')).toBe(false);
    expect(status()).toBe('弹窗被浏览器拦截：请允许弹窗后重试。');
    expect(button().disabled).toBe(false);
    // 允许弹窗后可重试
    openMock.mockReset().mockImplementation(() => handles.shift() ?? null);
    handles = [makeHandle()];
    openSpecs = [{ ok: true, url: 'http://127.0.0.1:7391/?token=t#ls=tok' }];
    await act(async () => { button().click(); await vi.advanceTimersByTimeAsync(0); });
    expect(status()).toContain('连接中');
  });

  it('签发失败收尾空白窗口并显示原因', async () => {
    const blank = makeHandle();
    handles = [blank];
    openSpecs = [{ ok: false, error: '打开凭证无效', status: 401 }];
    await mount();
    await act(async () => { button().click(); await vi.advanceTimersByTimeAsync(0); });
    expect(blank.close).toHaveBeenCalledTimes(1);
    expect(status()).toBe('打开凭证无效');
  });

  it('签发超时按超时提示并收尾空白窗口', async () => {
    const blank = makeHandle();
    handles = [blank];
    openSpecs = [{ ok: false, rejectName: 'TimeoutError' }];
    await mount();
    await act(async () => { button().click(); await vi.advanceTimersByTimeAsync(0); });
    expect(blank.close).toHaveBeenCalledTimes(1);
    expect(status()).toBe('打开凭证签发超时：请重试。');
  });

  it('绑定建立后入口变「回到舞台」并只聚焦同一窗口', async () => {
    const handle = makeHandle();
    handles = [handle];
    openSpecs = [{ ok: true, url: 'http://127.0.0.1:7391/?token=t#ls=tok' }];
    await mount();
    await act(async () => { button().click(); await vi.advanceTimersByTimeAsync(0); });
    // 下一轮轮询读到绑定：按钮变「回到舞台」，状态已连接
    currentState = () => stateOf({ bindingId: 'b1', ready: true, revision: 2 });
    await flush(1_000);
    expect(button().textContent).toBe('回到舞台');
    expect(status()).toBe('已连接');
    // 回到舞台只聚焦，不再打开新窗口
    await act(async () => { button().click(); await vi.advanceTimersByTimeAsync(0); });
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(handle.focus).toHaveBeenCalledTimes(1);
  });

  it('关窗后入口回到「打开舞台」，状态显示宿主的关窗/断开原因，可重新打开', async () => {
    const handle = makeHandle();
    handles = [handle];
    openSpecs = [{ ok: true, url: 'http://127.0.0.1:7391/?token=t#ls=tok' }];
    await mount();
    await act(async () => { button().click(); await vi.advanceTimersByTimeAsync(0); });
    currentState = () => stateOf({ bindingId: 'b1', ready: true, revision: 2 });
    await flush(1_000);
    expect(button().textContent).toBe('回到舞台');
    // 主播关窗：句柄死亡由轮询检测清掉；服务端 watcherGone 拆绑定并给出原因
    handle.closed = true;
    currentState = () => stateOf({ reason: '舞台窗口已关闭或断开：点直播台预览旁的「打开舞台」重新打开' });
    await flush(1_000);
    expect(button().textContent).toBe('打开舞台');
    expect(status()).toContain('舞台窗口已关闭或断开');
    // 可重新打开（回退候选场景）：重开不经过旧绑定
    const reopen = makeHandle();
    handles = [reopen];
    openSpecs = [{ ok: true, url: 'http://127.0.0.1:7391/?token=t2#ls=tok2' }];
    await act(async () => { button().click(); await vi.advanceTimersByTimeAsync(0); });
    expect(openMock).toHaveBeenCalledTimes(2);
    expect(reopen.location.href).toBe('http://127.0.0.1:7391/?token=t2#ls=tok2');
  });

  it('孤儿窗口（句柄仍开但未绑定）重开：同一窗口导航重绑，不另开新窗口', async () => {
    const handle = makeHandle();
    handles = [handle];
    openSpecs = [{ ok: true, url: 'http://127.0.0.1:7391/?token=t#ls=tok' }];
    await mount();
    await act(async () => { button().click(); await vi.advanceTimersByTimeAsync(0); });
    expect(openMock).toHaveBeenCalledTimes(1);
    // 绑定失效回到「打开舞台」，但窗口句柄还活着（旧版本遗留/宽限后续接失败的孤儿窗口）
    currentState = () => stateOf({ reason: '舞台窗口已关闭或断开：点直播台预览旁的「打开舞台」重新打开' });
    await flush(1_000);
    expect(button().textContent).toBe('打开舞台');
    openSpecs = [{ ok: true, url: 'http://127.0.0.1:7391/?token=t2#ls=tok2' }];
    await act(async () => { button().click(); await vi.advanceTimersByTimeAsync(0); });
    // 复用同一句柄导航重绑：不产生第二个窗口，也不收尾既有窗口
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(handle.location.href).toBe('http://127.0.0.1:7391/?token=t2#ls=tok2');
    expect(handle.close).not.toHaveBeenCalled();
  });

  it('绑定存在但句柄随页面刷新丢失：不重开新窗口，聚焦只刷新状态', async () => {
    currentState = () => stateOf({ bindingId: 'b1', ready: true, revision: 2 });
    await mount();
    expect(button().textContent).toBe('回到舞台');
    expect(status()).toBe('已连接');
    const gets = fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/api/dsh-livestream/local-stage')).length;
    await act(async () => { button().click(); await vi.advanceTimersByTimeAsync(0); });
    expect(openMock).toHaveBeenCalledTimes(0);
    const getsAfter = fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/api/dsh-livestream/local-stage')).length;
    expect(getsAfter).toBeGreaterThan(gets);
    expect(button().textContent).toBe('回到舞台');
  });
});
