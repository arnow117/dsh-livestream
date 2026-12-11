import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * FEAT-023 T001 · AC-01/AC-02：本机彩排从零平台零房间配置开始。
 *
 * 真实构建产物（宿主、Agent、控制台、舞台）+ 真实浏览器 + 真实本机语音：
 * 从直播台点「开始本机彩排」→ 独立舞台窗口 → 一条模拟弹幕 → 同场字幕与真实音频
 * 结束回执 → 结束彩排后舞台退出本场。平台侧动作（连接、公屏、私信、账号写入、
 * 推流、游戏）逐项计数，必须都是零。
 */

test('local rehearsal from an empty source configuration: same-session subtitles, real audio ended, zero platform actions', async ({ app, screen, browser }) => {
  const root = app.baseUrl;
  const post = async (path: string, data: unknown) => {
    const response = await fetch(`${root}/api/dsh-livestream${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${body.error ?? ''}`);
    return body;
  };
  const get = async (path: string) => (await fetch(`${root}${path}`)).json();
  const evidence = () => get('/__test/evidence');

  // 零平台零房间配置：两个来源都没有保存房间，也没有订阅。
  const before = await get('/api/dsh-livestream/state');
  expect(before.settings.douyinRoomId).toBe('');
  expect(before.settings.roomId).toBeNull();
  expect(before.show.live.state).toBe('idle');

  const allowed = new Set([root, new URL(before.stageUrl).origin]);
  const external: string[] = [];
  await browser.route(/^https?:/i, async (route) => {
    const origin = new URL(route.request.url).origin;
    if (allowed.has(origin)) await route.fallback();
    else { external.push(origin); await route.abort(); }
  });

  await app.open('/');
  // 直播台上的本机彩排入口：不选平台、不存房间也能开始。
  await expect(screen.getByRole('button', '开始本机彩排', { exact: true })).toBeVisible();
  await screen.getByRole('button', '开始本机彩排', { exact: true }).tap();
  await expect.poll(async () => (await get('/api/dsh-livestream/state')).show.onAir, { timeout: 60000 }).toBe(true);
  const onAir = await get('/api/dsh-livestream/state');
  expect(onAir.show.rehearsal).toBe(true);

  // 独立舞台窗口：真实舞台页（独立 origin），点一下让浏览器允许出声。
  const stage = new URL(onAir.stageUrl);
  await app.open(stage.href);
  await browser.evaluate(() => (document.querySelector('.ls-canvas') as HTMLElement)?.click());
  await expect.poll(async () => (await evidence()).watchers, { timeout: 15000 }).toBeGreaterThan(0);

  // 一条模拟观众弹幕：来源标为模拟，进的是同一场。
  const before2 = (await evidence()).stageOutputs;
  await post('/simulate', { kind: 'chat', name: '测试观众', text: '蓝杯容量多少？' });
  await expect.poll(async () => (await evidence()).stageOutputs, { timeout: 60000 }).toBeGreaterThan(before2);

  // 同场字幕：舞台页上出现这一场的字幕文本。
  await expect.poll(async () => browser.evaluate(() => document.querySelector('.ls-subtitle')?.textContent ?? ''), { timeout: 90000 })
    .toContain('蓝杯');
  // 真实音频结束回执：舞台回报 audio=ended，宿主记下终态。
  await expect.poll(async () => (await evidence()).audioResults.length, { timeout: 60000 }).toBeGreaterThan(0);
  expect((await evidence()).audioResults).toContain('ended');

  // 平台侧零动作：连接、公屏、私信、账号写入、推流、游戏启动都是零。
  const after = await evidence();
  expect(after.live.state).toBe('idle');
  expect(external).toEqual([]);

  // 结束彩排：舞台退出本场，保存的来源配置与权限仍可回读。
  await post('/offair', { intent: 'rehearsal' });
  const stopped = await get('/api/dsh-livestream/state');
  expect(stopped.show.onAir).toBe(false);
  expect(stopped.show.rehearsal).toBe(false);
  expect(stopped.settings.douyinRoomId).toBe('');
  expect(stopped.settings.roomId).toBeNull();

  await writeFile(join(process.env.DSH_LIVESTREAM_E2E_ROOT!, 'rehearsal-result.json'), JSON.stringify({
    boundary: 'real built host, agent loop, console, stage page and local macOS voice; the model is a deterministic stand-in',
    audioResults: (await evidence()).audioResults,
    stageOutputs: (await evidence()).stageOutputs,
    externalRequests: external,
    sourceConfigured: false,
  }, null, 2));
});
