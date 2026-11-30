import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

/**
 * REQ-026 AC-01..06 浏览器旅程（CASE_PLATFORM × CASE_MODE 参数化）：
 *
 * - hit/empty/error：AC-05 两种输入来源的关键词旅程（命中/无候选/服务不可用），
 *   命中经真实 search_videos → play_video → 真实舞台 <video> 播放与回执。
 * - off：AC-01 关闭场——工具不在 SDK 集合，点播请求被如实拒绝，零媒体零外发。
 * - late：AC-03 读取未完成时下播——迟到结果不发布媒体、不产生播放字幕。
 * - player-error：AC-03 播放器真实 error——如实反馈并回到聊天布局。
 * - layout：AC-06 固定会话切本地试播布局前后——人设、工具集合、外发边界与游戏会话数不变。
 *
 * 边界说明：控制台 UI 驱动保存设置、点播开关与开始动作（正式预设经 AgentPreset 挂载）；
 * 点播弹幕经控制台「模拟观众」同一 /simulate 路由触发；真实系统提示与 SDK offeredTools
 * 由 fixture 从模型请求原文捕获，逐项断言提示宣称与实际工具集合一致。
 */
const platform = process.env.CASE_PLATFORM === 'bilibili' ? 'bilibili' : 'douyin';
const mode = process.env.CASE_MODE ?? 'hit';
const KEYWORD = '请搜索并播放彩排关键词';
const PERSONA = '验收人设：海星船长';
// 正式 B 站场的账号/私信/详情字幕/游戏工具：彩排旅程里提示与 SDK 集合都不得出现
const FORMAL_CLAIMS = ['send_dm', 'watch_video', 'game_side', 'game_state', 'view_profile', 'check_inbox', 'read_dm', 'post_dynamic', 'set_live_title'] as const;

const read = async (root: string): Promise<any> => (await fetch(`${root}/__fixture`)).json();
const simulate = async (root: string, text: string): Promise<Response> =>
  fetch(`${root}/api/dsh-livestream/simulate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'chat', name: '彩排观众', text }) });
const savePersona = async (root: string): Promise<Response> => {
  // 同一 fixture 内可能已存过话术：按当前 revision 保存（同一份人设，幂等语义）
  const current = (await (await fetch(`${root}/api/dsh-livestream/operations`)).json()) as { operations?: { script?: { revision?: number } } };
  const expectedRevision = current.operations?.script?.revision ?? 0;
  return fetch(`${root}/api/dsh-livestream/operations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ domain: 'script', expectedRevision, text: '测试话术', persona: PERSONA }) });
};

/** 外发与会话边界：记录每个账号写入口、游戏线调用和实际创建的会话。 */
const expectZeroOutbound = (state: any): void => {
  expect(state.publicChatSends).toBe(0);
  expect(state.dmCalls).toBe(0);
  expect(state.accountWrites).toBe(0);
  expect(state.streamPushes).toBe(0);
  expect(state.gameSideCalls).toBe(0);
  expect(state.sessionsCreated).toHaveLength(mode === 'late' || mode === 'layout' ? 2 : 1);
  expect(Object.keys(state.accountWritesByMethod)).toHaveLength(10);
  for (const calls of Object.values(state.accountWritesByMethod)) expect(calls).toBe(0);
  expect(state.rememberCalls).toBe(0);
  expect(state.loginCookieSeen).toBe(false);
  expect(state.blockedShared).toBe(0);
  expect(state.blockedExternal).toBe(0);
  expect(state.blockedBiliWrites).toBe(0);
};

/** 真实系统提示 vs SDK offeredTools 的一致性：提示不宣称未注册的正式工具，能力句与开关一致。
 * lastCallOn=true 时要求最后一次模型调用仍开放三件套；late 场最后一次调用发生在收尾（工具如实退场），
 * 改为要求旅程中出现过。 */
const expectHonestPromptAndTools = (state: any, on: boolean, lastCallOn = true): void => {
  expect(state.systemPrompts.length).toBeGreaterThan(0);
  for (const system of state.systemPrompts) {
    expect(system).not.toContain('{{');
    for (const claim of FORMAL_CLAIMS) expect(system).not.toContain(claim);
  }
  if (platform === 'bilibili') {
    // B 站预设的能力句按当轮展开：开启只有匿名三件套，关闭如实说明未开启
    expect(state.systemPrompts.some((system: string) => system.includes(on ? '本场开启了匿名 B 站视频点播' : '本场未开启视频点播'))).toBe(true);
    expect(state.systemPrompts.some((system: string) => system.includes('开播账号你也可以自己用'))).toBe(false);
  }
  if (on && !lastCallOn) {
    expect(state.offeredTools.some((names: string[]) => names.includes('search_videos') && names.includes('play_video'))).toBe(true);
    return;
  }
  const last = state.offeredTools.at(-1);
  if (on) {
    expect(last).toContain('search_videos');
    expect(last).toContain('play_video');
    expect(last).toContain('stop_video');
  } else {
    expect(last).not.toContain('search_videos');
    expect(last).not.toContain('play_video');
    expect(last).not.toContain('stop_video');
  }
  for (const claim of FORMAL_CLAIMS) expect(last).not.toContain(claim);
};

/** 控制台 UI：保存输入、开关按用例设置、保存运营人设、开始彩排（正式预设会话）。 */
const setupConsole = async ({ app, screen, root, enableSwitch }: { app: any; screen: any; root: string; enableSwitch: boolean }): Promise<void> => {
  await app.open('/');
  await screen.getByLabel('平台').selectOption({ value: platform });
  if (platform === 'douyin') {
    await screen.getByLabel('抖音房间号或完整直播间地址').fill('90071992547409931234');
    await screen.getByRole('button', '保存', { exact: true }).tap();
  }
  await screen.getByRole('button', '设置').tap();
  await screen.getByRole('button', 'Agent 工具').tap();
  const toggle = screen.getByRole('checkbox', { name: '启用 B 站视频点播' });
  await expect(toggle).toBeEnabled();
  if (enableSwitch) await toggle.check();
  else await expect(toggle).not.toBeChecked();
  await expect.poll(async () => (await read(root)).settings.rehearsalVideoEnabled).toBe(enableSwitch);
  await screen.getByRole('button', '关闭').tap();
  const saved = await savePersona(root);
  expect(saved.status).toBe(200);
  await screen.getByRole('button', platform === 'douyin' ? '开始本地舞台' : '开始彩排').tap();
  await expect.poll(async () => (await read(root)).selectedPreset).toBe(platform === 'douyin' ? 'dsh-livestream-douyin' : 'dsh-livestream');
  await expect.poll(async () => (await read(root)).onAir).toBe(true);
  await expect.poll(async () => (await read(root)).prompts.length).toBeGreaterThan(0);
};

/** 打开真实独立舞台（初始打开路径），装上浏览器外发守卫并等回执通道建立。 */
const openStage = async ({ app, browser, root }: { app: any; browser: any; root: string }): Promise<{ external: () => number }> => {
  const initial = await read(root);
  const stageOrigin = new URL(initial.stageUrl).origin;
  let external = 0;
  await browser.route(/^https?:/i, async (route) => {
    const origins = [new URL(root).origin, stageOrigin];
    if (origins.includes(new URL(route.request.url).origin)) await route.fallback();
    else { external += 1; await route.abort(); }
  });
  await app.open(initial.stageUrl);
  await expect.poll(async () => (await read(root)).watchers, { timeout: 15000 }).toBeGreaterThan(0);
  return { external: () => external };
};

/** 媒体发布断言：一次真实 media/play，src 走舞台代理，时长取自元数据。 */
const expectPublished = async ({ root }: { root: string }): Promise<{ id: string }> => {
  await expect.poll(async () => (await read(root)).mediaPlays.length, { timeout: 30000 }).toBeGreaterThanOrEqual(1);
  const play = (await read(root)).mediaPlays.at(-1);
  expect(play.until).toBe(mode === 'stop-on-air' ? 60 : 6);
  expect(String(play.src)).toContain('/video?id=');
  return { id: play.id };
};

/** 成功播放断言：同 ID playing 回执、currentTime 递进、结束回 chat 布局。 */
const expectSuccessfulPlayback = async ({ browser, root }: { browser: any; root: string }): Promise<void> => {
  const play = await expectPublished({ root });
  await expect.poll(async () => (await read(root)).receipts.playing, { timeout: 30000 }).toBeGreaterThanOrEqual(1);
  const state = await read(root);
  expect(state.receiptIds.some((receipt: any) => receipt.id === play.id && receipt.state === 'playing')).toBe(true);
  await expect.poll(async () => browser.evaluate(() => document.querySelector('.ls-canvas')?.className ?? ''), { timeout: 15000 }).toContain('ls-mode-video');
  const readTime = () => browser.evaluate(() => [...document.querySelectorAll('video')].find((video) => (video.getAttribute('src') || '').includes('/video?id='))?.currentTime ?? 0);
  await expect.poll(readTime, { timeout: 12000, interval: 200 }).toBeGreaterThan(0.2);
  const firstSample = await readTime();
  await expect.poll(readTime, { timeout: 12000, interval: 200 }).toBeGreaterThan(firstSample + 0.3);
  await expect.poll(async () => (await read(root)).mediaStops.length, { timeout: 30000 }).toBeGreaterThanOrEqual(1);
  await expect.poll(async () => browser.evaluate(() => document.querySelector('.ls-canvas')?.className ?? ''), { timeout: 15000 }).toContain('ls-mode-chat');
};

/** 播放器真实 error 断言：发布后收到 error 回执，舞台自己回到聊天布局。 */
const expectPlayerError = async ({ browser, root }: { browser: any; root: string }): Promise<void> => {
  await expectPublished({ root });
  await expect.poll(async () => (await read(root)).receipts.error, { timeout: 30000 }).toBeGreaterThanOrEqual(1);
  await expect.poll(async () => (await read(root)).mediaStops.length, { timeout: 30000 }).toBeGreaterThanOrEqual(1);
  await expect.poll(async () => browser.evaluate(() => document.querySelector('.ls-canvas')?.className ?? ''), { timeout: 15000 }).toContain('ls-mode-chat');
};

const writeEvidence = async (state: any, extra: Record<string, unknown>): Promise<void> => {
  const dir = process.env.DSH_LIVESTREAM_E2E_EVIDENCE_DIR ?? '.e2e/rehearsal-video-evidence';
  await mkdir(dir, { recursive: true });
  const redacted = JSON.parse(JSON.stringify({ ...state, ...extra })) as Record<string, unknown>;
  // 短期本机 token 只在本进程有效：不写进证据文件
  redacted.stageUrl = String(redacted.stageUrl ?? '').replace(/token=[^&]+/, 'token=<redacted>');
  await writeFile(join(dir, `journey-${platform}-${mode}.json`), JSON.stringify(redacted, null, 2));
};

test(`rehearsal journey (${platform}/${mode}) keeps prompts, tools and outbound boundaries consistent`, async ({ app, screen, browser }) => {
  test.skip(mode === 'layout', 'layout 分支由本地试播专属旅程覆盖');
  const root = app.baseUrl;
  const enableSwitch = mode !== 'off';
  await setupConsole({ app, screen, root, enableSwitch });
  const before = await read(root);
  expect(before.prompts.some((prompt: string) => prompt.includes(platform === 'douyin' ? '抖音只读接入 / 本地舞台' : '本机彩排'))).toBe(true);
  const stage = await openStage({ app, browser, root });

  await simulate(root, KEYWORD);
  if (mode === 'late') {
    // 读取未完成时下播：playurl 仍在闸门内，先发起下播再放行（下播动作先于迟到结果）
    await expect.poll(async () => (await read(root)).playUrlWaiting, { timeout: 30000 }).toBe(1);
    // 同进程替换场次：保持旧 playurl 未返回，先建立下一场，再释放旧结果。
    const created = await (await fetch(`${root}/__create-session`, { method: 'POST' })).json();
    const next = await fetch(`${root}/api/dsh-livestream/onair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: created.sessionId }) });
    expect(next.status).toBe(200);
    await expect.poll(async () => (await read(root)).onAir).toBe(true);
    await fetch(`${root}/__release`, { method: 'POST' });
    await expect.poll(async () => (await read(root)).playUrlReleased).toBe(1);
    // 诚实拒绝的可见性：模型复述（replies）或工具结果原文（transcripts）任一出现即可；
    // 回合被下播取消时两者都不出现——同样是诚实结局（迟到结果没有引发任何播放或字幕）
    let honestRejection = 'none';
    for (let attempt = 0; attempt < 40 && honestRejection === 'none'; attempt++) {
      const state = await read(root);
      if (state.replies.some((reply: string) => reply.includes('本场已经结束') || reply.includes('本场未开启'))) honestRejection = 'reply';
      else if (state.transcripts.some((text: string) => text.includes('本场已经结束或更换了会话') || text.includes('本场未开启视频点播。'))) honestRejection = 'transcript';
      else await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const result = await read(root);
    expect(result.mediaPlays).toHaveLength(0);
    for (const say of result.says) expect(say.includes('已经把视频放上舞台') || say.includes('舞台上已经在放')).toBe(false);
    expectHonestPromptAndTools(result, true, false);
    expectZeroOutbound(result);
    expect(stage.external()).toBe(0);
    await writeEvidence(result, { external: stage.external(), honestRejection });
    return;
  }
  if (mode === 'off') {
    await expect.poll(async () => (await read(root)).replies.some((reply: string) => reply.includes('本场未开启')), { timeout: 30000 }).toBe(true);
    const result = await read(root);
    expect(result.toolUses).toHaveLength(0);
    expect(result.mediaPlays).toHaveLength(0);
    expect(result.bilibiliCalls).toBe(0);
    expectHonestPromptAndTools(result, false);
    expectZeroOutbound(result);
    expect(stage.external()).toBe(0);
    await writeEvidence(result, { external: stage.external() });
    return;
  }
  await expect.poll(async () => (await read(root)).toolUses.some((use: any) => use.name === 'search_videos'), { timeout: 30000 }).toBe(true);
  if (mode === 'empty' || mode === 'error' || mode === 'sign-error') {
    const marker = mode === 'empty' ? '没搜到' : '不可用';
    await expect.poll(async () => (await read(root)).replies.some((reply: string) => reply.includes(marker)), { timeout: 30000 }).toBe(true);
    const result = await read(root);
    expect(result.toolUses.map((use: any) => use.name)).toEqual(['search_videos']);
    expect(result.mediaPlays).toHaveLength(0);
    await expect.poll(async () => (await read(root)).says.some((say: string) => say.includes(marker)), { timeout: 15000 }).toBe(true);
    expect(result.injected.some((event: any) => event.kind === 'chat' && event.platform === platform)).toBe(true);
    expectHonestPromptAndTools(result, true);
    expectZeroOutbound(result);
    expect(stage.external()).toBe(0);
    await writeEvidence(result, { external: stage.external() });
    return;
  }
  if (mode === 'stop-on-air') {
    const play = await expectPublished({ root });
    await expect.poll(async () => (await read(root)).receiptIds.some((r: any) => r.id === play.id && r.state === 'playing'), { timeout: 30000 }).toBe(true);
    // 受控短片循环，模拟较长的在播片段，使自然 ended 无法冒充下播停止。
    await browser.evaluate(() => { const video = [...document.querySelectorAll('video')].find((v) => (v.getAttribute('src') || '').includes('/video?id=')); if (video) video.loop = true; });
    await fetch(`${root}/api/dsh-livestream/offair`, { method: 'POST' });
    await expect.poll(async () => (await read(root)).onAir, { timeout: 30000 }).toBe(false);
    const result = await read(root);
    expect(result.mediaStops).toContain(play.id);
    expect(result.receiptIds.some((r: any) => r.id === play.id && r.state === 'ended')).toBe(false);
    expect(result.playing).toBeNull();
    expectZeroOutbound(result);
    expect(stage.external()).toBe(0);
    await writeEvidence(result, { external: stage.external() });
    return;
  }
  // hit / player-error / layout：真实播放链路（播放器错误走自己的发布与回执断言）
  if (mode === 'player-error') {
    await expectPlayerError({ browser, root });
    await expect.poll(async () => (await read(root)).toolUses.map((use: any) => use.name), { timeout: 30000 }).toEqual(['search_videos', 'play_video']);
    const result = await read(root);
    expect(result.injected.some((event: any) => event.kind === 'chat' && event.platform === platform)).toBe(true);
    expectHonestPromptAndTools(result, true);
    expect(result.receipts.error).toBeGreaterThanOrEqual(1);
    expect(result.transcripts.some((text: string) => text.includes('舞台加载不了这个视频'))).toBe(true);
    expect(result.replies.some((reply: string) => reply.includes('放不出来'))).toBe(true);
    expect(result.says.some((say: string) => say.includes('已经把视频放上舞台'))).toBe(false);
    expectZeroOutbound(result);
    expect(result.bilibiliCalls).toBeGreaterThanOrEqual(3);
    expect(stage.external()).toBe(0);
    await writeEvidence(result, { external: stage.external() });
    return;
  }
  await expectSuccessfulPlayback({ browser, root });
  await expect.poll(async () => (await read(root)).toolUses.map((use: any) => use.name), { timeout: 30000 }).toEqual(['search_videos', 'play_video']);
  const result = await read(root);
  expect(result.injected.some((event: any) => event.kind === 'chat' && event.platform === platform)).toBe(true);
  expectHonestPromptAndTools(result, true);
  expect(result.replies.some((reply: string) => reply.includes('已经把视频放上舞台'))).toBe(true);
  await expect.poll(async () => (await read(root)).says.some((say: string) => say.includes('已经把视频放上舞台')), { timeout: 15000 }).toBe(true);
  expectZeroOutbound(result);
  expect(result.bilibiliCalls).toBeGreaterThanOrEqual(3);
  expect(result.cdnCalls).toBeGreaterThanOrEqual(2);
  expect(stage.external()).toBe(0);
  await writeEvidence(result, { external: stage.external() });
});

test(`local stage trial keeps persona, offered tools and outbound boundaries fixed (${platform}/layout)`, async ({ app, screen, browser }) => {
  test.skip(mode !== 'layout', '只在 layout 分支运行');
  const root = app.baseUrl;
  await setupConsole({ app, screen, root, enableSwitch: true });
  const stage = await openStage({ app, browser, root });
  // 第一场（布局切换前）：完整命中旅程，采集提示与工具集合
  await simulate(root, KEYWORD);
  await expectSuccessfulPlayback({ browser, root });
  const beforeState = await read(root);
  const beforeSets = new Set(beforeState.offeredTools.map((names: string[]) => JSON.stringify(names)));
  expect(beforeState.systemPrompts.some((system: string) => system.includes(PERSONA))).toBe(true);
  expect(beforeState.systemPrompts.some((system: string) => system.includes('本场开启了匿名 B 站视频点播'))).toBe(true);
  // 下播 → 切换本地试播布局（视频 → 游戏 → 退出）
  await fetch(`${root}/api/dsh-livestream/offair`, { method: 'POST' });
  await expect.poll(async () => (await read(root)).onAir).toBe(false);
  const openResponse = await fetch(`${root}/api/dsh-livestream/local-stage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'open' }) });
  expect(openResponse.status).toBe(200);
  const { url: controlledUrl } = (await openResponse.json()) as { url: string };
  // Keep the console and controlled stage in separate windows, as in the app.
  await app.open('/');
  await browser.evaluate((url: string) => { window.open(url, '_blank'); }, controlledUrl);
  await expect.poll(async () => (await read(root)).localStage.ready, { timeout: 15000 }).toBe(true);
  // 控制台主页面：本地试播卡片驱动布局切换
  await screen.getByRole('button', '视频布局').tap();
  await expect.poll(async () => (await read(root)).localStage.trial.state).toBe('video');
  await expect(screen.getByText('视频示例播放中')).toBeVisible();
  await screen.getByRole('button', '游戏布局').tap();
  await expect.poll(async () => (await read(root)).localStage.trial.state).toBe('game');
  await expect(screen.getByText('游戏示例播放中')).toBeVisible();
  await screen.getByRole('button', '退出试播').tap();
  await expect.poll(async () => (await read(root)).localStage.trial.state).toBe('idle');
  // 第二场（布局切换后）：同预设、同配置、同旅程
  const beforeRestartCalls = (await read(root)).offeredTools.length;
  await screen.getByRole('button', platform === 'douyin' ? '开始本地舞台' : '开始彩排').tap();
  await expect.poll(async () => (await read(root)).onAir).toBe(true);
  await expect.poll(async () => (await read(root)).sessionsCreated.length).toBe(2);
  await app.open((await read(root)).stageUrl);
  await simulate(root, KEYWORD);
  await expectSuccessfulPlayback({ browser, root });
  const afterState = await read(root);
  // 工具集合逐调用一致：第二场的每个 offered 集合都在第一场的集合里
  expect(afterState.offeredTools.length).toBeGreaterThan(beforeRestartCalls);
  for (const names of afterState.offeredTools.slice(beforeRestartCalls)) expect(beforeSets.has(JSON.stringify(names))).toBe(true);
  expect(afterState.systemPrompts.some((system: string) => system.includes(PERSONA))).toBe(true);
  expect(afterState.systemPrompts.some((system: string) => system.includes('本场开启了匿名 B 站视频点播'))).toBe(true);
  // 没有游戏会话、没有额外会话创建；外发边界全程为零
  expect(afterState.sessionsCreated).toHaveLength(2);
  expectZeroOutbound(afterState);
  expect(stage.external()).toBe(0);
  await writeEvidence(afterState, { external: stage.external(), trialCycles: 3 });
});
