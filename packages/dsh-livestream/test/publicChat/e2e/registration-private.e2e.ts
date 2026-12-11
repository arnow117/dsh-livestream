import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

const toggle = '对当前直播间的报名问询回复固定链接（仍需单独核查与授权发送）';

test('built private registration setting remains explicit across saves', async ({ app, screen, browser }) => {
  let opened = false;
  try {
    // No owner header: the actual SDK handler must reject this peer.
    const denied = await fetch(`${app.baseUrl}/api/dsh-livestream/settings`);
    expect(denied.status).toBe(401);
    await app.open('/'); opened = true;
    await screen.getByRole('button', '设置').tap();
    await screen.getByRole('button', '平台与公屏', { exact: true }).tap();
    await expect(screen.getByRole('heading', '报名链接回复（独立开关，默认关闭）')).toBeVisible();
    await expect(screen.getByLabel(toggle)).not.toBeChecked();
    await screen.getByLabel(toggle).check();
    await screen.getByRole('button', '保存公屏设置').tap();
    await expect(screen.getByText('设置已保存；尚未核查或授权发送')).toBeVisible();
    await app.open('/');
    await screen.getByRole('button', '设置').tap();
    await screen.getByRole('button', '平台与公屏', { exact: true }).tap();
    await expect(screen.getByLabel(toggle)).toBeChecked();
    await screen.getByLabel(toggle).uncheck();
    await screen.getByRole('button', '保存公屏设置').tap();
    await app.open('/');
    await screen.getByRole('button', '设置').tap();
    await screen.getByRole('button', '平台与公屏', { exact: true }).tap();
    await expect(screen.getByLabel(toggle)).not.toBeChecked();
    const counts = await browser.evaluate(async () => (await fetch('/fixture-counts')).json());
    expect(counts).toMatchObject({ settingsPosts: 2, publicActions: 0 });
  } finally {
    if (opened) await browser.evaluate(async () => { await fetch('/fixture-finish'); });
  }
});
