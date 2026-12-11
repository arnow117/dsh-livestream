import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { readPublicChatGeometry } from './responsive-geometry';

const TOGGLE_LABEL = '对当前直播间的报名问询回复固定链接（仍需单独核查与授权发送）';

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

test('public build offers no registration entry: the panel states it and nothing is configurable', async ({ app, screen, browser }) => {
  let opened = false;
  try {
    await app.open('/');
    opened = true;
    await screen.getByRole('button', '设置').tap();
    await screen.getByRole('button', '平台与公屏', { exact: true }).tap();
    await expect(screen.getByRole('heading', '公屏文字')).toBeVisible();
    // 公开版默认无真实目标：登记区只显示不可用说明，无固定文案、无独立开关。
    await expect(screen.getByRole('heading', '报名链接回复（本构建不可用）')).toBeVisible();
    await expect(screen.getByText(/公开版不提供报名链接回复/)).toBeVisible();
    await expect(screen.getByLabel(TOGGLE_LABEL)).not.toBeVisible();
    const initial = await browser.evaluate(async () => (await fetch('/fixture-counts')).json());
    expect(initial).toMatchObject({ settingsPosts: 0, publicActions: 0 });
    // 刷新后保持同一公开默认面：仍无入口、无任何保存发生。
    await app.open('/');
    await screen.getByRole('button', '设置').tap();
    await screen.getByRole('button', '平台与公屏', { exact: true }).tap();
    await expect(screen.getByRole('heading', '报名链接回复（本构建不可用）')).toBeVisible();
    await expect(screen.getByText(/公开版不提供报名链接回复/)).toBeVisible();
    await expect(screen.getByLabel(TOGGLE_LABEL)).not.toBeVisible();
    const geometry = await browser.evaluate(readPublicChatGeometry);
    expect(geometry.document.scrollWidth).toBeLessThanOrEqual(geometry.document.clientWidth + 1);
    expect(geometry.drawer.scrollWidth).toBeLessThanOrEqual(geometry.drawer.clientWidth + 1);
    expect(geometry.panel.scrollWidth).toBeLessThanOrEqual(geometry.panel.clientWidth + 1);
    expect(geometry.clipped).toEqual([]);
    expect(geometry.textOverflow).toEqual([]);
    const text = await browser.evaluate(() => document.body.textContent ?? '');
    expect(text.includes('SYNTHETIC_SECRET_SENTINEL')).toBe(false);
    expect(text.includes('报名/登记请自愿填写：')).toBe(false);
    await app.screenshot(`registration-${geometry.viewport.width}`);
    const final = await browser.evaluate(async () => (await fetch('/fixture-counts')).json());
    expect(final).toMatchObject({ settingsPosts: 0, publicActions: 0 });
  } finally {
    if (opened) {
      await browser.goto(`${app.baseUrl}/fixture-counts`);
      await fetch(`${app.baseUrl}/fixture-finish`);
    }
  }
});
