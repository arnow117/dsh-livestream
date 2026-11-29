import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('owner waits for the initial operations read and saves after it completes', async ({ app, screen, browser }) => {
  const blocked: string[] = [];
  const state = await (await fetch(`${app.baseUrl}/api/dsh-livestream/state`)).json();
  const allowed = new Set([app.baseUrl, new URL(state.stageUrl).origin]);
  let holdNextRead = false;
  let held = false;
  let releaseRead = () => {};
  const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
  await browser.route(/^https?:/i, async (route) => {
    const url = new URL(route.request.url);
    if (!allowed.has(url.origin)) { blocked.push(url.origin); await route.abort(); return; }
    if (url.origin === app.baseUrl && url.pathname === '/api/dsh-livestream/operations' && route.request.method === 'GET') {
      if (holdNextRead) { holdNextRead = false; held = true; await readGate; }
    }
    await route.fallback();
  });
  try {
    await app.open('/');
    holdNextRead = true;
    await screen.getByRole('button', '运营后台').press('Enter');
    await expect.poll(() => held).toBe(true);
    await expect(screen.getByRole('status')).toContainText('正在读取运营资料');
    await expect(screen.getByLabel('下一场话术')).toBeDisabled();
    await expect(screen.getByRole('button', '保存给下一场')).toBeDisabled();
    await screen.getByRole('button', '商品列表').tap();
    await expect(screen.getByRole('button', '新增商品')).toBeDisabled();
    await expect(screen.getByRole('button', '保存商品')).toBeDisabled();
    releaseRead();
    await expect(screen.getByRole('button', '新增商品')).toBeEnabled();
    await screen.getByRole('button', '直播话术').tap();
    await expect(screen.getByLabel('下一场话术')).toBeEnabled();
    await expect(screen.getByText('本场使用', { exact: true })).toBeVisible();
    await expect(screen.getByText('下一场使用', { exact: true })).toBeVisible();
    const layout = await browser.evaluate(() => {
      const panel = document.querySelector<HTMLElement>('.dl-room');
      const navigation = document.querySelector('[aria-label="运营内容"]')?.getBoundingClientRect();
      const editor = document.querySelector('[aria-label="下一场话术"]')?.getBoundingClientRect();
      if (!panel || !navigation || !editor) throw new Error('运营页布局元素缺失');
      const pane = panel.getBoundingClientRect();
      return {
        inset: navigation.left >= pane.left + 12,
        editorUsable: editor.height >= 140,
        navigationPosition: pane.width > 760 ? navigation.right < editor.left : navigation.bottom <= editor.top,
        fitsPane: panel.scrollWidth <= panel.clientWidth + 1,
      };
    });
    expect(layout).toEqual({ inset: true, editorUsable: true, navigationPosition: true, fitsPane: true });
    await screen.getByLabel('下一场话术').fill('隔离话术');
    await screen.getByRole('button', '保存给下一场').tap();
    await expect(screen.getByRole('status')).toContainText('已保存');
    await screen.getByRole('button', '商品列表').tap();
    await screen.getByRole('button', '新增商品').tap();
    await screen.getByLabel('名称').fill('隔离茶');
    await screen.getByLabel('常用叫法（逗号分隔）').fill('绿茶');
    await screen.getByLabel('商品详情').fill('产地：隔离样例');
    await screen.getByRole('button', '保存商品').tap();
    await expect(screen.getByRole('status')).toContainText('已保存');
    await app.open('/');
    await screen.getByRole('button', '运营后台').tap();
    await expect(screen.getByLabel('下一场话术')).toHaveValue('隔离话术');
    await screen.getByRole('button', '商品列表').tap();
    await expect(screen.getByLabel('名称')).toHaveValue('隔离茶');
    expect(await browser.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(blocked).toEqual([]);
  } finally { releaseRead(); }
});

test('failed reads can be retried and a conflicting save keeps the draft', async ({ app, screen, browser }) => {
  const state = await (await fetch(`${app.baseUrl}/api/dsh-livestream/state`)).json();
  const allowed = new Set([app.baseUrl, new URL(state.stageUrl).origin]);
  let mode: 'pass' | 'fail-read' | 'fail-save' | 'hold-read' = 'pass';
  let held = false;
  let releaseRead = () => {};
  const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
  let posts = 0;
  await browser.route(/^https?:/i, async (route) => {
    const url = new URL(route.request.url);
    if (!allowed.has(url.origin)) { await route.abort(); return; }
    if (url.origin === app.baseUrl && url.pathname === '/api/dsh-livestream/operations') {
      if (route.request.method === 'GET') {
        if (mode === 'fail-read') {
          mode = 'pass';
          await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ ok: false, error: '读取失败，请重试' }) });
          return;
        }
        if (mode === 'hold-read') { mode = 'pass'; held = true; await readGate; }
      } else if (route.request.method === 'POST') {
        posts++;
        if (mode === 'fail-save') {
          mode = 'pass';
          await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ ok: false, error: '资料已被修改，请刷新后重试' }) });
          return;
        }
      }
    }
    await route.fallback();
  });
  try {
    await app.open('/');
    mode = 'fail-read';
    await screen.getByRole('button', '运营后台').tap();
    await expect(screen.getByRole('status')).toContainText('读取失败');
    await expect(screen.getByLabel('下一场话术')).toBeDisabled();
    await screen.getByRole('button', '重新读取').tap();
    await expect(screen.getByLabel('下一场话术')).toBeEnabled();
    await screen.getByLabel('下一场话术').fill('冲突后保留的草稿');
    mode = 'fail-save';
    await screen.getByRole('button', '保存给下一场').tap();
    await expect(screen.getByRole('status')).toContainText('请刷新');
    await expect(screen.getByLabel('下一场话术')).toHaveValue('冲突后保留的草稿');
    mode = 'hold-read';
    await screen.getByRole('button', '重新读取').tap();
    await expect.poll(() => held).toBe(true);
    await expect(screen.getByRole('status')).toContainText('正在读取运营资料');
    await expect(screen.getByLabel('下一场话术')).toBeDisabled();
    await expect(screen.getByRole('button', '保存给下一场')).toBeDisabled();
    releaseRead();
    await expect(screen.getByLabel('下一场话术')).toBeEnabled();
    await expect(screen.getByLabel('下一场话术')).toHaveValue('冲突后保留的草稿');
    await expect(screen.getByRole('status')).toContainText('草稿已保留');
    await expect(screen.getByText('查看当前已保存内容')).toBeVisible();
    await screen.getByRole('button', '保存给下一场').tap();
    await expect(screen.getByRole('status')).toContainText('已保存');
    expect(posts).toBe(2);
    const saved = await (await fetch(`${app.baseUrl}/api/dsh-livestream/operations`)).json();
    expect(saved.operations.script.text).toBe('冲突后保留的草稿');
  } finally { releaseRead(); }
});

test('ignores a read from an operations page that was closed', async ({ app, screen, browser }) => {
  const state = await (await fetch(`${app.baseUrl}/api/dsh-livestream/state`)).json();
  const allowed = new Set([app.baseUrl, new URL(state.stageUrl).origin]);
  let holdNextRead = false;
  let held = false;
  let oldSettled = false;
  let releaseRead = () => {};
  const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
  await browser.route(/^https?:/i, async (route) => {
    const url = new URL(route.request.url);
    if (!allowed.has(url.origin)) { await route.abort(); return; }
    if (url.origin === app.baseUrl && url.pathname === '/api/dsh-livestream/operations' && route.request.method === 'GET') {
      if (holdNextRead) {
        holdNextRead = false;
        held = true;
        await readGate;
        // Closing the old page aborts its fetch; the route may already be gone.
        try { await route.fallback(); } catch { /* aborted on unmount */ } finally { oldSettled = true; }
        return;
      }
    }
    await route.fallback();
  });
  try {
    await app.open('/');
    holdNextRead = true;
    await screen.getByRole('button', '运营后台').tap();
    await expect.poll(() => held).toBe(true);
    await screen.getByRole('button', '直播台', { exact: true }).tap();
    await screen.getByRole('button', '运营后台').tap();
    await expect(screen.getByLabel('下一场话术')).toBeEnabled();
    await screen.getByLabel('下一场话术').fill('新页面草稿');
    releaseRead();
    await expect.poll(() => oldSettled).toBe(true);
    await expect(screen.getByLabel('下一场话术')).toHaveValue('新页面草稿');
  } finally { releaseRead(); }
});
