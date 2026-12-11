import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { readPublicChatGeometry } from './responsive-geometry';

let blockedNetwork: string[] = [];
test.beforeEach(async ({ app, browser }) => {
  blockedNetwork = [];
  const appUrl = new URL(app.baseUrl);
  const metadata = await (await fetch(`${app.baseUrl}/fixture-stage-origin`)).json();
  const stageUrl = new URL(metadata.origin);
  const forbidden = new Set([3080, 3081, 7390, 8757]);
  const stagePort = Number(stageUrl.port);
  expect(appUrl.protocol).toBe('http:');
  expect(appUrl.hostname).toBe('127.0.0.1');
  expect(Number.isSafeInteger(metadata.pid) && metadata.pid > 0).toBe(true);
  expect(stageUrl.protocol).toBe('http:');
  expect(stageUrl.hostname).toBe('127.0.0.1');
  expect(Number.isSafeInteger(stagePort) && stagePort > 0 && !forbidden.has(stagePort)).toBe(true);
  const allowedOrigins = new Set([appUrl.origin, stageUrl.origin]);
  await browser.route(/^https?:/i, async (route) => {
    const url = new URL(route.request.url);
    if (allowedOrigins.has(url.origin)) {
      await route.fallback();
    } else {
      blockedNetwork.push(`${url.protocol}//${url.hostname}:${url.port}`);
      await route.abort();
    }
  });
});
test.afterEach(() => { expect(blockedNetwork).toEqual([]); });

test('owner can inspect, cancel and confirm a synthetic login while history is held', async ({ app, screen, browser }) => {
  let opened = false;
  try {
    await app.open('/');
    opened = true;
    await screen.getByRole('button', '设置').tap();
    await screen.getByRole('button', '平台与公屏', { exact: true }).tap();
    await expect(screen.getByRole('heading', '公屏文字')).toBeVisible();
    await expect(screen.getByText('历史：不可用')).toBeVisible();
    const tabFromDraftToLogin = async () => {
      // 草稿后第一个焦点是未变更时禁用的保存按钮（跳过）；公开版无报名独立
      // 开关，下一个可聚焦元素即登录发送账号。
      await screen.getByLabel('手动文字草稿').press('Tab');
    };
    const initial = await browser.evaluate(async () => (await fetch('/fixture-counts')).json());
    expect(initial).toMatchObject({ settingsPosts: 0, publicActions: 0 });
    await tabFromDraftToLogin();
    await expect(screen.getByRole('button', '登录发送账号')).toBeFocused();
    await browser.keyboard.press('Enter');
    await expect(screen.getByText('登录状态：请使用本人手机扫码')).toBeVisible();
    await expect(screen.getByRole('img', '使用本人手机扫描登录二维码')).toBeVisible();
    await tabFromDraftToLogin();
    await expect(screen.getByRole('button', '取消登录')).toBeFocused();
    await browser.keyboard.press('Enter');
    await expect(screen.getByRole('img', '使用本人手机扫描登录二维码')).not.toBeVisible();
    await browser.evaluate(async () => { await fetch('/fixture-login-failure'); });
    await expect(screen.getByText('登录状态：登录未完成，请重试')).toBeVisible();
    await tabFromDraftToLogin();
    await expect(screen.getByRole('button', '登录发送账号')).toBeFocused();
    await browser.keyboard.press('Enter');
    await browser.evaluate(async () => { await fetch('/fixture-confirm'); });
    await expect(screen.getByRole('button', '确认账号和房间')).toBeVisible();
    await expect(screen.getByText('发送账号：42；房间：101')).toBeVisible();
    await tabFromDraftToLogin();
    await expect(screen.getByRole('button', '取消登录')).toBeFocused();
    await screen.getByRole('button', '取消登录').press('Tab');
    await expect(screen.getByRole('button', '确认账号和房间')).toBeFocused();
    await browser.keyboard.press('Enter');
    await expect(screen.getByText('登录状态：账号已确认，等待直播连接')).toBeVisible();
    await expect(screen.getByRole('button', '开启本次公屏回复')).toBeDisabled();
    const geometry = await browser.evaluate(readPublicChatGeometry);
    expect(geometry.document.scrollWidth).toBeLessThanOrEqual(geometry.document.clientWidth + 1);
    expect(geometry.drawer.scrollWidth).toBeLessThanOrEqual(geometry.drawer.clientWidth + 1);
    expect(geometry.panel.scrollWidth).toBeLessThanOrEqual(geometry.panel.clientWidth + 1);
    expect(geometry.clipped).toEqual([]);
    expect(geometry.textOverflow).toEqual([]);
    const text = await browser.evaluate(() => document.body.textContent ?? '');
    expect(text.includes('SYNTHETIC_SECRET_SENTINEL')).toBe(false);
    await app.screenshot(`session-${geometry.viewport.width}`);
    const final = await browser.evaluate(async () => (await fetch('/fixture-counts')).json());
    expect(final).toMatchObject({ settingsPosts: 0, publicActions: 4 });
  } finally {
    if (opened) {
      // Leave the live preview first so its SSE closes before the owned server stops.
      await browser.goto(`${app.baseUrl}/fixture-counts`);
      await fetch(`${app.baseUrl}/fixture-finish`);
    }
  }
});
