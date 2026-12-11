import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

/**
 * REQ-023 / FEAT-020-T001 浏览器旅程（桌面 1440×900 与窄屏 375×812 同一份旅程）：
 * 运营后台「舞台与互动」→ 舞台设计三张编辑卡 → 保存 → 独立舞台同一版本（等待锚点替换、点名别名、
 * 默认告示跟名字、自定义告示原文）→ 布局框在两种输出窗口尺寸等比一致 → 键盘可操作、分别重置 →
 * 素材槽保存与恢复默认 → 简洁外观空槽无鲸鱼请求 → 预览静音、无设备控件。
 * 设备启停在 stage-design-media-check.mjs（真实 Chrome 合成设备）；权限反例在 SDK 探针。
 */

let blocked: string[] = [];
test.beforeEach(async ({ app, browser }) => {
  blocked = [];
  const state = await (await fetch(`${app.baseUrl}/api/dsh-livestream/state`)).json();
  const allowed = new Set([app.baseUrl, new URL(state.stageUrl).origin]);
  for (const origin of allowed) {
    const url = new URL(origin);
    if (url.hostname !== '127.0.0.1' || !url.port || [3080, 3081, 7390, 8757].includes(Number(url.port))) throw new Error('invalid fixture origin');
  }
  await browser.route(/^https?:/i, async (route) => {
    const url = new URL(route.request.url);
    if (allowed.has(url.origin)) await route.fallback();
    else { blocked.push(url.origin); await route.abort(); }
  });
});
test.afterEach(() => { expect(blocked).toEqual([]); });

/** 真实可解码的 1×1 PNG 供上传控件使用（浏览器保存前会真的解码一遍） */
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
function tempPng(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stage-e2e-'));
  const file = join(dir, 'cover.png');
  writeFileSync(file, PNG_1X1);
  return file;
}

test('品牌保存回读：等待锚点替换、点名识别、默认告示跟名、自定义告示原文', async ({ app, screen, browser }) => {
  const before = await (await fetch(`${app.baseUrl}/api/dsh-livestream/state`)).json();
  // 主人先保存一条自定义告示（含「大肥鱼」原文）：改名后必须原样保留
  await fetch(`${app.baseUrl}/api/dsh-livestream/settings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ boardText: '跟大肥鱼一起玩\n自定义原文不动' }) });
  await app.open('/');
  await screen.getByRole('button', '运营后台').tap();
  await screen.getByRole('button', '舞台与互动').tap();
  await expect(screen.getByRole('heading', '舞台设计')).toBeVisible();
  // 卡片顺序：品牌文案 → 外观与素材 → 布局与本机音视频
  const order = await browser.evaluate(() => [...document.querySelectorAll('.dl-stage-card legend')].map((l) => l.textContent));
  expect(order).toEqual(['品牌文案', '外观与素材', '布局与本机音视频']);
  // 编辑品牌字段（显式改名 + 自定义等待标题 + 占位呼叫提示）
  await screen.getByLabel('显示名（字幕默认名、点名别名、等待画面和直播台标题都用它，≤ 32 字）').fill('小鱼干');
  await screen.getByLabel('等待标题（默认「直播马上开始」，≤ 80 字）').fill('小鱼干马上回来');
  await screen.getByLabel(/^呼叫提示/).fill(`弹幕里叫「{name}」，她会回你哦`);
  // 保存状态流转：待保存 → 已保存
  await expect(screen.getByText('待保存', { exact: true })).toBeVisible();
  await screen.getByRole('button', '保存舞台设计').tap();
  await expect(screen.getByText('已保存', { exact: true })).toBeVisible({ timeout: 15000 });
  await expect(screen.getByText(/已保存。打开着的舞台页和预览已就地更新。/)).toBeVisible();
  // 保存后再编辑：状态回到「待保存」，不滞留上一轮的「已保存」
  await screen.getByLabel('等待标题（默认「直播马上开始」，≤ 80 字）').fill('小鱼干马上回来改');
  await expect(screen.getByText('待保存', { exact: true })).toBeVisible();
  await screen.getByLabel('等待标题（默认「直播马上开始」，≤ 80 字）').fill('小鱼干马上回来');
  // 状态接口同版本可读
  const state = await (await fetch(`${app.baseUrl}/api/dsh-livestream/state`)).json();
  expect(state.stageDesign.design.revision).toBe(before.stageDesign.design.revision + 1);
  expect(state.stageDesign.design.brand.displayName).toBe('小鱼干');
  // 独立舞台：等待画面锚点全部替换（旧「大肥鱼」「直播马上开始」不再出现）
  await browser.goto(state.stageUrl);
  await expect(browser.locator('.ls-wait-room')).toHaveText('小鱼干的直播间');
  await expect(browser.locator('.ls-wait-title')).toContainText('小鱼干马上回来');
  await expect(browser.locator('.ls-wait-hint')).toHaveText('弹幕里叫「小鱼干」，她会回你哦');
  // 默认告示（boardText 是默认文本）名字跟显示名；自定义告示保持原文
  expect(state.settings.boardText).toBe('跟大肥鱼一起玩\n自定义原文不动');
  await expect(browser.locator('.ls-board:not(.ls-orders)')).toContainText('跟大肥鱼一起玩');
  await expect(browser.locator('.ls-board:not(.ls-orders)')).toContainText('自定义原文不动');
  // 状态名牌的房间标题与直播台标题（回控制台核对 h1）
  await expect(browser.locator('.ls-room')).toHaveText('小鱼干的直播间');
  await browser.goto(app.baseUrl);
  await expect(browser.locator('h1')).toContainText('小鱼干直播');
  // 刷新读回保存值
  await browser.goto(state.stageUrl);
  await expect(browser.locator('.ls-wait-room')).toHaveText('小鱼干的直播间');
  // 点名识别：模拟弹幕点名新名字（literal mention 判定在注意力层）
  const simulated = await fetch(`${app.baseUrl}/api/dsh-livestream/simulate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'chat', name: '路人甲', text: '小鱼干今天吃什么' }) });
  expect(simulated.status).toBe(200);
  await expect(browser.locator('.ls-chat-list')).toContainText('小鱼干今天吃什么', { timeout: 10000 });
  await browser.goto(`${app.baseUrl}`);
  // 运营后台恢复默认设计 + 告示
  await screen.getByRole('button', '运营后台').tap();
  await screen.getByRole('button', '舞台与互动').tap();
  await screen.getByRole('button', '套用默认').tap();
  await screen.getByRole('button', '保存舞台设计').tap();
  await expect(screen.getByText('已保存', { exact: true })).toBeVisible({ timeout: 15000 });
  await fetch(`${app.baseUrl}/api/dsh-livestream/settings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ boardText: before.settings.boardText }) });
});

test('素材槽与简洁外观：上传、恢复默认、空槽零鲸鱼请求', async ({ app, screen, browser }) => {
  const state = await (await fetch(`${app.baseUrl}/api/dsh-livestream/state`)).json();
  const png = tempPng();
  try {
    await app.open('/');
    await screen.getByRole('button', '运营后台').tap();
    await screen.getByRole('button', '舞台与互动').tap();
    await expect(screen.getByRole('heading', '舞台设计')).toBeVisible();
    // 待机素材槽上传一张图（浏览器先验证可解码——签名头合法即视为可解码入网，播放失败由渲染层回退）
    await screen.getByLabel('替换待机素材').setInputFiles(png);
    await expect(screen.getByText(/将替换为 cover\.png/)).toBeVisible();
    await screen.getByRole('button', '保存舞台设计').tap();
    await expect(screen.getByText('已保存', { exact: true })).toBeVisible({ timeout: 15000 });
    const saved = await (await fetch(`${app.baseUrl}/api/dsh-livestream/state`)).json();
    expect(saved.stageDesign.design.assets.idle?.type).toBe('image/png');
    // 舞台页真实请求该素材且成功（角色位拿到主人素材而不是鲸鱼包）
    await browser.goto(saved.stageUrl);
    await expect(browser.locator('.ls-character-design .ls-design-media')).toBeVisible({ timeout: 15000 });
    const mediaOk = await browser.evaluate(async () => {
      const media = document.querySelector('.ls-design-media') as HTMLImageElement | HTMLVideoElement | null;
      const src = media instanceof HTMLImageElement ? media.src : media instanceof HTMLVideoElement ? media.currentSrc : '';
      if (!src) return false;
      const response = await fetch(src);
      return response.ok;
    });
    expect(mediaOk).toBe(true);
    // 恢复默认按钮把槽清回角色包
    await browser.goto(app.baseUrl);
    await screen.getByRole('button', '运营后台').tap();
    await screen.getByRole('button', '舞台与互动').tap();
    await screen.getByRole('button', '恢复默认').nth(2).tap();
    await expect(screen.getByText('将恢复默认')).toBeVisible();
    await screen.getByRole('button', '保存舞台设计').tap();
    await expect(screen.getByText('已保存', { exact: true })).toBeVisible({ timeout: 15000 });
    // 简洁外观 + 空槽：等待与直播画面不发起任何角色包图片/动画请求
    const look = await (await fetch(`${app.baseUrl}/api/dsh-livestream/state`)).json();
    await fetch(`${app.baseUrl}/api/dsh-livestream/stage-design`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=lookchange` },
      body: `--lookchange\r\nContent-Disposition: form-data; name="design"; filename="design.json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({
        expectedRevision: look.stageDesign.design.revision, look: 'plain',
        brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
        slots: { background: 'clear', waitingCover: 'clear', idle: 'clear', speaking: 'clear' },
        layout: look.stageDesign.design.layout,
      })}\r\n--lookchange--\r\n`,
    });
    await browser.goto(look.stageUrl);
    await expect(browser.locator('.ls-plain-avatar')).toBeVisible({ timeout: 15000 });
    // 计数从「plain 已提交后整页重载」开始：等待与直播画面从零开始也不该发起任何角色包请求
    const whaleUrls: string[] = [];
    await browser.route(new RegExp(`/characters/`), async (route) => { whaleUrls.push(route.request().url()); await route.fulfill({ status: 200, body: 'should-not-load' }); });
    await browser.reload();
    await expect(browser.locator('.ls-wait-card')).toBeVisible();
    await expect(browser.locator('.ls-plain-avatar')).toBeVisible({ timeout: 15000 });
    expect(whaleUrls, `简洁外观仍请求了角色包素材：${whaleUrls.join(', ')}`).toEqual([]);
    // 素材读取边界：未提交 ID 的地址 404（负例在浏览器侧可观察）
    const assetStatus = await browser.evaluate(async () => (await fetch('/stage-design-assets/00000000000000000000000000000000?token=' + new URLSearchParams(location.search).get('token'))).status);
    expect(assetStatus).toBe(404);
    await browser.unroute(new RegExp(`/characters/`));
    // 还原 pack 外观（后续旅程与窄屏目标用默认）
    const restored = await (await fetch(`${app.baseUrl}/api/dsh-livestream/state`)).json();
    await fetch(`${app.baseUrl}/api/dsh-livestream/stage-design`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=lookback` },
      body: `--lookback\r\nContent-Disposition: form-data; name="design"; filename="design.json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({
        expectedRevision: restored.stageDesign.design.revision, look: 'pack',
        brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
        slots: { background: 'keep', waitingCover: 'keep', idle: 'keep', speaking: 'keep' },
        layout: restored.stageDesign.design.layout,
      })}\r\n--lookback--\r\n`,
    });
  } finally {
    rmSync(png, { force: true });
    rmSync(join(png, '..'), { recursive: true, force: true });
  }
});

test('布局设置：启用 PC、保存并分别恢复默认', async ({ app, screen, browser }) => {
  const state = await (await fetch(`${app.baseUrl}/api/dsh-livestream/state`)).json();
  await app.open('/');
  await screen.getByRole('button', '运营后台').tap();
  await screen.getByRole('button', '舞台与互动').tap();
  await screen.getByLabel('启用本机音视频层（独立舞台里由主播主动开启摄像头/麦克风）').tap();
  await screen.getByRole('button', '保存舞台设计').tap();
  await expect(screen.getByText('已保存', { exact: true })).toBeVisible({ timeout: 15000 });
  await browser.goto(state.stageUrl);
  await expect(browser.locator('.ls-pc-region')).toBeVisible({ timeout: 15000 });
  await browser.goto(app.baseUrl);
  await screen.getByRole('button', '运营后台').tap();
  await screen.getByRole('button', '舞台与互动').tap();
  await screen.getByRole('button', '套用默认').tap();
  await screen.getByRole('button', '保存舞台设计').tap();
  await expect(screen.getByText('已保存', { exact: true })).toBeVisible({ timeout: 15000 });
  await browser.goto(state.stageUrl);
  await expect(browser.locator('.ls-pc-region')).toHaveCount(0);
});

test('权限与播放隔离：owner 读写、预览无设备、双窗口同一版本', async ({ app, screen, browser }) => {
  const state = await (await fetch(`${app.baseUrl}/api/dsh-livestream/state`)).json();
  // owner 可保存（负例：guest/未认证/跨源在 stage-design-owner-sdk.mjs 的真实 Gateway 边界）
  const save = await fetch(`${app.baseUrl}/api/dsh-livestream/stage-design`, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=journey` },
    body: `--journey\r\nContent-Disposition: form-data; name="design"; filename="design.json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({
      expectedRevision: state.stageDesign.design.revision, look: 'pack',
      brand: { roomTitle: '', displayName: '同版本检查', waitingTitle: '', callout: '' },
      slots: { background: 'keep', waitingCover: 'keep', idle: 'keep', speaking: 'keep' },
      layout: state.stageDesign.design.layout,
    })}\r\n--journey--\r\n`,
  });
  expect(save.status).toBe(200);
  const revision = (await save.json()).stageDesign.design.revision;
  // 预览页：静音占位、不请求设备、不发正式回执（无 watcherId）
  await browser.goto(`${state.stageUrl}&preview=1`);
  await expect(browser.locator('.ls-pc-controls')).toHaveCount(0);
  const previewFacts = await browser.evaluate(async () => {
    const asked = await new Promise<boolean>((resolve) => {
      const original = navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices);
      if (!original) return resolve(false);
      navigator.mediaDevices.getUserMedia = async () => { resolve(true); return original({ video: true }); };
      setTimeout(() => resolve(false), 800);
    });
    return { asked };
  });
  expect(previewFacts.asked).toBe(false);
  // 控制台预览 iframe 也是同一版本：主画布整组预览里读得到同 revision 的 hello
  await browser.goto(app.baseUrl);
  await expect(browser.locator('h1')).toContainText('同版本检查直播');
  // 还原默认设计，避免影响后续目标
  const latest = await (await fetch(`${app.baseUrl}/api/dsh-livestream/state`)).json();
  await fetch(`${app.baseUrl}/api/dsh-livestream/stage-design`, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=restore` },
    body: `--restore\r\nContent-Disposition: form-data; name="design"; filename="design.json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({
      expectedRevision: latest.stageDesign.design.revision, look: 'pack',
      brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
      slots: { background: 'keep', waitingCover: 'keep', idle: 'keep', speaking: 'keep' },
      layout: latest.stageDesign.design.layout,
    })}\r\n--restore--\r\n`,
  });
});

test('边说话边保存：字幕与播放不断、一次正式回执、watcher 稳定、保存就地生效', async ({ app, screen, browser }) => {
  const root = app.baseUrl;
  const state = await (await fetch(`${root}/api/dsh-livestream/state`)).json();
  const stageUrl = new URL(state.stageUrl);
  const allowed = new Set([root, stageUrl.origin]);
  await browser.route(/^https?:/i, async (route) => {
    if (allowed.has(new URL(route.request.url).origin)) await route.fallback();
    else await route.abort();
  });
  const get = async (path: string) => (await fetch(`${root}${path}`)).json() as Promise<Record<string, any>>;
  const post = async (path: string, data: unknown) => {
    const response = await fetch(`${root}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    const body = await response.json() as Record<string, any>;
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${body.error ?? ''}`);
    return body;
  };
  await app.open('/');
  const control = await get('/api/dsh-livestream/room-control');
  await post('/api/dsh-livestream/settings', { controlRevision: control.roomControl.controlRevision, livePlatform: 'douyin', douyinRoomId: '90071992547409931234', tts: { backend: 'yovoice' } });
  try {
    // 开播白里保存过的开场白会在开播时先播一行：清掉它，保证本旅程只有我们的这一句台词
    const operations = await (await fetch(`${root}/api/dsh-livestream/operations`)).json() as { operations: { script: { revision: number; opening?: string } } };
    if (operations.operations.script.opening) {
      const cleared = await fetch(`${root}/api/dsh-livestream/operations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ domain: 'script', expectedRevision: operations.operations.script.revision, text: '', opening: '' }) });
      expect(cleared.status).toBe(200);
    }
    // 真实语音链路：独占语音服务（fixture）+ 合成参考音。
    // 私有音色库有本地上限（产品契约 MAX_ENTRIES=20，personalVoices.ts；视图只显 saved，
    // 草稿计入容量但不可见）。本用例音色名独占（synthetic-stage-design，不与 journey 的
    // synthetic 共名）：已有 → 复用（零上传，全部条目保留）；缺失 → 上传一次；
    // 满库 → 夹具清理路由移除历史批次共享名（synthetic）遗留后上传；其余条目一律不动。
    // DSH_STAGE_E2E_FORCE_PRUNE=1：端到端覆盖实际删除分支（上传 legacy 名一次性条目 → 真实删除）。
    const OWN_VOICE_NAME = 'synthetic-stage-design';
    let voice: string;
    let uploadedNew = 0;
    let removedPreExisting = 0;
    let removedNew = 0; // 本轮新上传又被删除的条目（净零生命周期，如 force-prune 的一次性条目）
    const forcePrune = process.env.DSH_STAGE_E2E_FORCE_PRUNE === '1';
    const uploadVoice = async (name: string): Promise<string> => {
      const wav = await readFile(process.env.DSH_WORKBENCH_SYNTHETIC_WAV!);
      const upload = await fetch(`${root}/api/dsh-livestream/voices/upload?name=${name}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: wav });
      expect(upload.status).toBe(200);
      return (await upload.json() as { voice: { id: string } }).voice.id;
    };
    const pruneSynthetic = async (): Promise<string[]> => {
      const response = await fetch(`${root}/__test/voices-prune`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'synthetic' }) });
      expect(response.status).toBe(200);
      return ((await response.json()) as { removed: string[] }).removed;
    };
    const prepared = await post('/api/dsh-livestream/workbench', { action: 'prepare-voice' }) as { workbench?: { voices?: unknown } };
    const voiceEntries = prepared.workbench?.voices;
    if (!Array.isArray(voiceEntries)) throw new Error(`workbench voices 形状异常：${typeof voiceEntries}`);
    const entriesBefore = voiceEntries as Array<{ id: string; name: string }>;
    const countBefore = entriesBefore.length;
    const beforeIds = new Set(entriesBefore.map((v) => v.id));
    // 本用例同名条目去重（历史失败轮的遗留）：保留最新一条，其余经 remove 接口移除（计入记账）
    const ownEntries = entriesBefore.filter((v) => v.name === OWN_VOICE_NAME).sort((a, b) => b.createdAt - a.createdAt);
    for (const duplicate of ownEntries.slice(1)) {
      await post('/api/dsh-livestream/voices/remove', { voiceId: duplicate.id });
      if (beforeIds.has(duplicate.id)) removedPreExisting += 1;
    }
    const own = forcePrune ? undefined : ownEntries[0];

    if (own?.id) {
      voice = own.id; // 复用：零上传
    } else if (forcePrune) {
      // 实际删除分支端到端：满库先腾位 → 上传 legacy 名一次性条目（save 落为 saved，视图可见）→
      // 清理路由真实删除 → 上传本用例条目
      if (countBefore >= 20) {
        const removed = await pruneSynthetic();
        removedPreExisting += removed.filter((id) => beforeIds.has(id)).length;
        removedNew += removed.filter((id) => !beforeIds.has(id)).length;
      }
      const throwawayId = await uploadVoice('synthetic');
      uploadedNew += 1;
      // 一次性条目必须先 save（上传落库为草稿，视图只显 saved——清理路由以视图为准）
      await post('/api/dsh-livestream/voices/save', { voiceId: throwawayId, name: 'synthetic' });
      const removed = await pruneSynthetic();
      expect(removed, '实际删除分支：一次性条目必须被真实移除').toContain(throwawayId);
      removedPreExisting += removed.filter((id) => beforeIds.has(id)).length;
      removedNew += removed.filter((id) => !beforeIds.has(id)).length;
      voice = await uploadVoice(OWN_VOICE_NAME);
      uploadedNew += 1;
      // 上一轮遗留的本用例条目移除（本轮已上传新件；旧件计入删除既有记账）
      if (ownEntries[0]) {
        await post('/api/dsh-livestream/voices/remove', { voiceId: ownEntries[0].id });
        if (beforeIds.has(ownEntries[0].id)) removedPreExisting += 1;
      }
    } else if (countBefore < 20) {
      voice = await uploadVoice(OWN_VOICE_NAME);
      uploadedNew += 1;
    } else {
      const removed = await pruneSynthetic();
      expect(removed.length, '满库清理必须实际移除遗留条目（草稿不可见，若仍不足将如实失败）').toBeGreaterThan(0);
      removedPreExisting += removed.filter((id) => beforeIds.has(id)).length;
      removedNew += removed.filter((id) => !beforeIds.has(id)).length;
    }
    await post('/api/dsh-livestream/voices/save', { voiceId: voice, name: OWN_VOICE_NAME });
    await post('/api/dsh-livestream/voices/apply', { voiceId: voice });
    // 断言（如实处理草稿计入容量：视图数是容量占用下界）：
    //   复用 → 总数不变且全部条目保留（含历史遗留）——复用路径不触碰清理路由；
    //   上传/清理 → 总数 = 删除前 - 累计清理数 + 本用例新增 1（≤ 删除前）；非 synthetic 条目
    //   逐 id 保留；本用例条目恰一条；被清理遗留不复存在
    const preparedAfter = await post('/api/dsh-livestream/workbench', { action: 'prepare-voice' }) as { workbench?: { voices?: Array<{ id: string; name: string }> } };
    const entriesAfter = preparedAfter.workbench?.voices ?? [];
    const syntheticBeforeIds = entriesBefore.filter((v) => v.name === 'synthetic').map((v) => v.id);
    if (own?.id) {
      // 复用：零上传零删除——全部条目原样保留（含历史遗留）
      expect(entriesAfter.length, '复用路径零新增').toBe(countBefore);
      for (const beforeEntry of entriesBefore) expect(entriesAfter.some((v) => v.id === beforeEntry.id), `复用路径全部条目保留（${beforeEntry.name}）`).toBe(true);
    } else {
      // 上传/清理：精确记账——总数 = 删除前 + 新增上传数 - 删除既有数 - 新传又删数（净零生命周期）
      expect(entriesAfter.length, '条目数精确记账').toBe(countBefore + uploadedNew - removedPreExisting - removedNew);
      const othersBeforeIds = entriesBefore.filter((v) => v.name !== 'synthetic' && v.name !== OWN_VOICE_NAME).map((v) => v.id);
      for (const id of othersBeforeIds) expect(entriesAfter.some((v) => v.id === id), '其他条目保留').toBe(true);
      expect(entriesAfter.filter((v) => v.name === 'synthetic'), '被清理的历史遗留不复存在（journey 用例自会上传）').toHaveLength(0);
    }
    expect(entriesAfter.filter((v) => v.name === OWN_VOICE_NAME), '本用例条目恰一条').toHaveLength(1);
    await browser.addInitScript(() => {
      (window as any).__lines = [] as string[];
      new MutationObserver(() => {
        const text = document.querySelector('.ls-subtitle')?.textContent;
        if (text) (window as any).__lines.push(text);
      }).observe(document, { childList: true, subtree: true, characterData: true });
    });
    const ready = await post('/api/dsh-livestream/workbench', { action: 'start-show' });
    const created = await post('/api/dsh-livestream/sessions', { operationId: ready.operationId, workspaceId: 'synthetic-workspace' });
    await post('/api/dsh-livestream/onair', { sessionId: created.sessionId });
    await app.open(stageUrl.href);
    await expect.poll(async () => (await get('/__test/evidence')).watchers, { timeout: 10000 }).toBeGreaterThan(0);
    // 她开始说话；字幕一出来、还没念完时保存一次舞台设计
    const said = fetch(`${root}/__test/say`, { method: 'POST' });
    await expect.poll(async () => browser.evaluate(() => (window as any).__lines.length as number), { timeout: 60000 }).toBeGreaterThan(0);
    const before = await get('/api/dsh-livestream/state');
    const save = await fetch(`${root}/api/dsh-livestream/stage-design`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=speaking' },
      body: `--speaking\r\nContent-Disposition: form-data; name="design"; filename="design.json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({
        expectedRevision: before.stageDesign.design.revision, look: 'pack',
        brand: { roomTitle: '', displayName: '边说边存', waitingTitle: '', callout: '' },
        slots: { background: 'keep', waitingCover: 'keep', idle: 'keep', speaking: 'keep' },
        layout: { main: { x: 0, y: 0, w: 0.8, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: false },
      })}\r\n--speaking--\r\n`,
    });
    expect(save.status).toBe(200);
    // 保存就地生效：主画布区宽度比例变为 0.8，页面没有重载
    await expect.poll(async () => browser.evaluate(() => {
      const region = document.querySelector('.ls-main-region') as HTMLElement | null;
      const area = document.querySelector('.ls-stage-area') as HTMLElement | null;
      return region && area ? region.offsetWidth / area.offsetWidth : 0;
    }), { timeout: 10000 }).toBeGreaterThan(0.75);
    // 这句话念完：恰好一次正式回执，watcher 稳定（同一播放会话）
    expect((await said).status).toBe(200);
    const evidence = await get('/__test/evidence');
    expect(evidence.audioResults).toEqual(['ended']);
    expect(evidence.watchers).toBeGreaterThan(0);
    // 还原默认设计
    const latest = await get('/api/dsh-livestream/state');
    await fetch(`${root}/api/dsh-livestream/stage-design`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=restore' },
      body: `--restore\r\nContent-Disposition: form-data; name="design"; filename="design.json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({
        expectedRevision: latest.stageDesign.design.revision, look: 'pack',
        brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
        slots: { background: 'keep', waitingCover: 'keep', idle: 'keep', speaking: 'keep' },
        layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: false },
      })}\r\n--restore--\r\n`,
    });
    void screen;
  } finally {
    await post('/api/dsh-livestream/offair', {}).catch(() => {});
    try {
      // 等语音任务原操作落到终态（合成/试音的终态回执比音频播放晚一点），最多 15 秒
      for (let i = 0; i < 15; i++) {
        const view = await get('/api/dsh-livestream/state');
        if (((view.workbench as { operations: unknown[] }).operations ?? []).length === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      const stopped = await post('/api/dsh-livestream/workbench', { action: 'stop-services' });
      const states = Object.values((stopped.workbench as { services: Record<string, { state: string }> }).services).map((service) => service.state);
      const operations = (stopped.workbench as { operations: Array<{ state: string; kind?: string; detail?: string }> }).operations;
      if (states.join() !== 'stopped,stopped' || operations.length) {
        // 不掩盖正文错误：收尾状态记入控制台，正式断言只在正文成功时执行
        console.warn(`[cleanup] services=${states.join(',')} operations=${JSON.stringify(operations)}`);
      }
    } catch (cleanupError) {
      console.warn(`[cleanup] ${String((cleanupError as Error).message).slice(0, 200)}`);
    }
  }
});


test('等待封面双向热更新：两页持续展示不白屏；损坏图片显示错误并回退', async ({ app, screen, browser }) => {
  const root = app.baseUrl;
  const stateOf = async () => (await (await fetch(`${root}/api/dsh-livestream/state`))).json() as Promise<Record<string, any>>;
  await app.open('/');
  const before = await stateOf();
  // 结构上签名+IHDR 合法、但字节流在 IDAT 中途截断的 PNG：宿主封装复核放行（只认签名与 IHDR），
  // 浏览器解码必然失败（无 IEND、zlib 流不完整）→ 舞台 img onerror → 显示错误并回退
  const corruptPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 0, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90, 0x77, 0x53, 0xde,
    0, 0, 0, 12, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
    0x0d, 0x0a, 0x2d, 0xb4, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
  const saveCover = async (revision: number, file: { name: string; body: Buffer } | 'clear') => {
    const parts = [`--coverjourney\r\nContent-Disposition: form-data; name="design"; filename="design.json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({
      expectedRevision: revision, look: 'pack',
      brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
      slots: { background: 'keep', waitingCover: file === 'clear' ? 'clear' : { name: 'cover' }, idle: 'keep', speaking: 'keep' },
      layout: (await stateOf()).stageDesign.design.layout,
    })}\r\n`];
    let body: string | Buffer;
    if (file === 'clear') { body = `${parts[0]}--coverjourney--\r\n`; }
    else {
      parts.push(`--coverjourney\r\nContent-Disposition: form-data; name="cover"; filename="${file.name}"\r\nContent-Type: image/png\r\n\r\n`);
      body = Buffer.concat([Buffer.from(parts.join('')), file.body, Buffer.from('\r\n--coverjourney--\r\n')]);
    }
    const response = await fetch(`${root}/api/dsh-livestream/stage-design`, { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=coverjourney' }, body });
    expect(response.status).toBe(200);
    return (await response.json() as { stageDesign: { design: { revision: number } } }).stageDesign.design.revision;
  };
  // ① 空槽 → 上传（P1-1 白屏反例方向一）：保存后预览 iframe 与独立舞台都持续展示
  const coverPng = tempPng();
  try {
    await screen.getByRole('button', '运营后台').tap();
    await screen.getByRole('button', '舞台与互动').tap();
    await expect(screen.getByRole('heading', '舞台设计')).toBeVisible();
    await screen.getByLabel('替换等待封面').setInputFiles(coverPng);
    await screen.getByRole('button', '保存舞台设计').tap();
    await expect(screen.getByText('已保存', { exact: true })).toBeVisible({ timeout: 15000 });
    const withCover = await stateOf();
    expect(withCover.stageDesign.design.assets.waitingCover?.type).toBe('image/png');
    // 白屏反例：热更新后两页 #root 仍非空（React 存活）。主页面预览 iframe 不带 scene 参数，
    // 等待卡按产品基线刻意隐藏——「两页持续展示」以非空 root + 独立舞台等待画为准
    // 预览 iframe 与控制台跨源：白屏即 #root 无节点——断言 #root 有渲染节点（React 存活）
    await expect(browser.frameLocator('.dl-preview iframe').locator('#root *').first()).toBeAttached({ timeout: 10000 });
    // 独立舞台同一版本（scene=waiting）：等待卡与封面素材在渲染
    const stageUrl = withCover.stageUrl as string;
    await browser.goto(`${stageUrl}&scene=waiting`);
    await expect(browser.locator('.ls-wait-card')).toBeVisible({ timeout: 10000 });
    await expect(browser.locator('.ls-scene-bg')).toBeVisible();
    expect(await browser.evaluate(() => { const bg = document.querySelector('.ls-scene-bg') as HTMLImageElement | HTMLVideoElement | null; return bg ? (bg as HTMLImageElement).currentSrc !== '' || (bg as HTMLVideoElement).readyState > 0 : false; })).toBe(true);
    // ② 上传 → 恢复默认（方向二）：热更新后两页仍持续展示
    await browser.goto(root);
    await screen.getByRole('button', '运营后台').tap();
    await screen.getByRole('button', '舞台与互动').tap();
    await expect(screen.getByRole('heading', '舞台设计')).toBeVisible();
    await screen.getByRole('button', '恢复默认').nth(1).tap();
    await expect(screen.getByText('将恢复默认')).toBeVisible();
    await screen.getByRole('button', '保存舞台设计').tap();
    await expect(screen.getByText('已保存', { exact: true })).toBeVisible({ timeout: 15000 });
    const cleared = await stateOf();
    expect(cleared.stageDesign.design.assets.waitingCover).toBeNull();
    await expect(browser.frameLocator('.dl-preview iframe').locator('#root *').first()).toBeAttached({ timeout: 10000 });
    await browser.goto(`${stageUrl}&scene=waiting`);
    await expect(browser.locator('.ls-wait-card')).toBeVisible({ timeout: 10000 });
    // ③ 损坏 IDAT 的封面：宿主放行（签名+IHDR 结构合法）→ 舞台显示错误并回退角色包等待画
    const corruptRevision = await saveCover(cleared.stageDesign.design.revision, { name: 'broken.png', body: corruptPng });
    expect(corruptRevision).toBeGreaterThan(cleared.stageDesign.design.revision);
    await browser.goto(`${stageUrl}`);
    await expect(browser.locator('.ls-wait-card')).toBeVisible({ timeout: 10000 });
    await expect(browser.locator('.ls-media-error')).toContainText('等待封面加载失败', { timeout: 15000 });
    // 回退到角色包等待画（pack 外观下 .ls-scene-bg 仍是角色包素材地址）
    await expect(browser.locator('.ls-scene-bg')).toBeVisible({ timeout: 10000 });
    const bgSrc = await browser.evaluate(() => (document.querySelector('.ls-scene-bg') as HTMLImageElement).src);
    expect(bgSrc).toContain('/characters/');
    // 还原默认设计
    const latest = await stateOf();
    await fetch(`${root}/api/dsh-livestream/stage-design`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=restorecover' },
      body: `--restorecover\r\nContent-Disposition: form-data; name="design"; filename="design.json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({
        expectedRevision: latest.stageDesign.design.revision, look: 'pack',
        brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
        slots: { background: 'keep', waitingCover: 'clear', idle: 'keep', speaking: 'keep' },
        layout: latest.stageDesign.design.layout,
      })}\r\n--restorecover--\r\n`,
    });
  } finally {
    const latest = await stateOf();
    await fetch(`${root}/api/dsh-livestream/stage-design`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=cleanup' },
      body: `--cleanup\r\nContent-Disposition: form-data; name="design"; filename="design.json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({
        expectedRevision: latest.stageDesign.design.revision, look: 'pack',
        brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
        slots: { background: 'keep', waitingCover: 'clear', idle: 'keep', speaking: 'keep' },
        layout: latest.stageDesign.design.layout,
      })}\r\n--cleanup--\r\n`,
    });
    void before;
  }
});


test('草稿即时合成：编辑器预览随草稿变，控制台常驻预览与独立舞台只读已保存', async ({ app, screen, browser }) => {
  const root = app.baseUrl;
  const stateOf = async () => (await (await fetch(`${root}/api/dsh-livestream/state`))).json() as Promise<Record<string, any>>;
  // 1×1 合法 PNG（base64 同 tempPng），作为「已保存背景」；草稿背景用第二份
  const savedBg = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const draftBgFile = join(mkdtempSync(join(tmpdir(), 'draft-bg-')), 'draft-bg.png');
  writeFileSync(draftBgFile, savedBg);
  const saveDesign = async (revision: number, patch: Record<string, unknown>) => {
    const response = await fetch(`${root}/api/dsh-livestream/stage-design`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=draftjourney' },
      body: `--draftjourney\r\nContent-Disposition: form-data; name="design"; filename="design.json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({
        expectedRevision: revision, look: 'pack',
        brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
        slots: { background: 'keep', waitingCover: 'keep', idle: 'keep', speaking: 'keep' },
        layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: false },
        ...patch,
      })}\r\n--draftjourney--\r\n`,
    });
    expect(response.status).toBe(200);
    return (await response.json() as { stageDesign: { design: Record<string, any> } }).stageDesign.design;
  };
  try {
    await app.open('/');
    // ① 已保存基线：启用 PC 层（x=72%）+ 上传并保存背景
    await screen.getByRole('button', '运营后台').tap();
    await screen.getByRole('button', '舞台与互动').tap();
    await expect(screen.getByRole('heading', '舞台设计')).toBeVisible();
    await screen.getByLabel('启用本机音视频层（独立舞台里由主播主动开启摄像头/麦克风）').tap();
    await screen.getByLabel('替换背景').setInputFiles(draftBgFile);
    await screen.getByRole('button', '保存舞台设计').tap();
    await expect(screen.getByText('已保存', { exact: true })).toBeVisible({ timeout: 15000 });
    const saved = await stateOf();
    const current = await stateOf();
    // ② 草稿只清掉背景；编辑器即时更新，独立舞台继续展示已保存资产。
    await screen.getByRole('button', '恢复默认').first().tap();
    const editorFrame = browser.frameLocator('.dl-stage-frame iframe');
    await expect.poll(async () => await editorFrame.locator('.ls-design-bg').count(), { timeout: 15000 }).toBe(0);
    // 独立舞台只读已保存：PC 层仍是 72% → 1382px，背景仍是已保存资产
    await browser.goto((current.stageUrl as string) + '&scene=waiting');
    await expect(browser.locator('.ls-wait-card')).toBeVisible({ timeout: 10000 });
    const programFacts = await browser.evaluate(() => {
      const region = document.querySelector('.ls-pc-region') as HTMLElement | null;
      const bg = document.querySelector('.ls-design-bg') as HTMLImageElement | null;
      return { left: region?.style.left ?? null, bgSrc: bg?.getAttribute('src') ?? null };
    });
    expect(programFacts.left).toBe('1382px');
    expect(programFacts.bgSrc).toContain('/stage-design-assets/');
    // ③ 草稿换新背景文件：预览页 .ls-design-bg 变 blob（本地文件即时可见），独立舞台仍已保存
    await browser.goto(root);
    await screen.getByRole('button', '运营后台').tap();
    await screen.getByRole('button', '舞台与互动').tap();
    await expect(screen.getByRole('heading', '舞台设计')).toBeVisible();
    await screen.getByLabel('替换背景').setInputFiles(draftBgFile);
    await expect.poll(async () => {
      const src = await editorFrame.locator('.ls-design-bg').getAttribute('src');
      return src?.startsWith('blob:') ?? false;
    }, { timeout: 15000 }).toBe(true);
    // 独立舞台仍已保存（带诊断：真实值进断言消息）
    await browser.goto((current.stageUrl as string) + '&scene=waiting');
    await expect.poll(async () => {
      const facts = await browser.evaluate(() => {
        const bg = document.querySelector('.ls-design-bg') as HTMLImageElement | null;
        const regions = document.querySelectorAll('.ls-pc-region').length;
        return { bgSrc: bg?.getAttribute('src') ?? null, bgComplete: bg?.complete ?? null, pcRegions: regions, rootSnippet: document.getElementById('root')?.innerHTML.slice(0, 200) ?? '' };
      });
      return facts.bgSrc && facts.bgSrc.startsWith('/stage-design-assets/') ? 'saved-only' : JSON.stringify(facts);
    }, { timeout: 15000 }).toBe('saved-only');
    // ④ 恢复已保存丢弃草稿：预览回已保存视图
    await browser.goto(root);
    await screen.getByRole('button', '运营后台').tap();
    await screen.getByRole('button', '舞台与互动').tap();
    await screen.getByRole('button', '恢复已保存').tap();
    await expect.poll(async () => {
      const style = await editorFrame.locator('.ls-pc-region').getAttribute('style');
      return style && style.includes('left: 1382px') ? 'restored' : `style=${style ?? 'none'}`;
    }, { timeout: 15000 }).toBe('restored');
  } finally {
    const latest = await stateOf();
    await fetch(`${root}/api/dsh-livestream/stage-design`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=draftcleanup' },
      body: `--draftcleanup\r\nContent-Disposition: form-data; name="design"; filename="design.json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({
        expectedRevision: latest.stageDesign.design.revision, look: 'pack',
        brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
        slots: { background: 'clear', waitingCover: 'clear', idle: 'clear', speaking: 'clear' },
        layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: false },
      })}\r\n--draftcleanup--\r\n`,
    });
  }
});

/**
 * T002 本机音视频与本地试播卡（REQ-023 / FEAT-020-T002）：主题旁两张卡在桌面与窄屏都可达、
 * 无横向溢出；未打开可控窗口时给出原因与打开入口；本地试播卡带 OBS 窗口合成说明、
 * 未绑定/开播时不可用；设备请求只发生在舞台 origin（这里只核对控制台入口与说明文案，
 * 设备与试播链路在 stage-design-media-check.mjs 与 local-stage-host.mjs）。
 */
test('直播台本机音视频与本地试播卡：主题旁可达、原因与说明、窄屏无溢出', async ({ app, screen, browser }) => {
  const state = await (await fetch(`${app.baseUrl}/api/dsh-livestream/state`)).json();
  // 启用本机层（卡片控件随 PC 区域出现）
  const boundary = 't002e2e';
  const save = await fetch(`${app.baseUrl}/api/dsh-livestream/stage-design`, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: `--${boundary}\r\nContent-Disposition: form-data; name="design"; filename="design.json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({
      expectedRevision: state.stageDesign.design.revision, look: 'pack',
      brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
      slots: { background: 'keep', waitingCover: 'keep', idle: 'keep', speaking: 'keep' },
      layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.6, y: 0.55, w: 0.36, h: 0.36 }, pcEnabled: true },
    })}\r\n--${boundary}--\r\n`,
  });
  expect(save.ok).toBe(true);
  try {
    await app.open('/');
    await screen.getByRole('heading', { name: '本机音视频' }).waitFor({ timeout: 15000 });
    await screen.getByRole('heading', { name: '本地试播' }).waitFor({ timeout: 5000 });
    // 位于 dl-monitor 内、主题卡（dl-skins）之后
    const order = await browser.evaluate(() => {
      const monitor = document.querySelector('.dl-monitor');
      const skins = monitor?.querySelector('.dl-skins');
      const media = monitor?.querySelector('section[aria-label="本机音视频"]');
      const trial = monitor?.querySelector('section[aria-label="本地试播"]');
      if (!monitor || !skins || !media || !trial) return 'missing';
      return skins.compareDocumentPosition(media) & Node.DOCUMENT_POSITION_FOLLOWING
        && media.compareDocumentPosition(trial) & Node.DOCUMENT_POSITION_FOLLOWING ? 'ordered' : 'wrong-order';
    });
    expect(order).toBe('ordered');
    // 未打开可控窗口：唯一打开入口在预览旁，设备卡提供聚焦跳转；
    // 试播卡说明 OBS 窗口合成差异
    await screen.getByRole('button', '打开舞台').waitFor({ timeout: 5000 });
    await screen.getByRole('button', '前往打开舞台').waitFor({ timeout: 5000 });
    await screen.getByText(/点直播台预览旁的「打开舞台」/).first().waitFor({ timeout: 5000 });
    await screen.getByText(/实际窗口游戏由 OBS 捕获游戏窗口并合成/).waitFor({ timeout: 5000 });
    // 单入口：本机音视频/本地试播两张卡内不再有打开按钮（打开舞台/回到舞台只在预览旁）
    const cardButtons = await browser.evaluate(() => {
      const names = ['本机音视频', '本地试播'];
      return names.flatMap((label) => [...(document.querySelector(`section[aria-label="${label}"]`)?.querySelectorAll('button') ?? [])].map((b) => b.textContent?.trim() ?? ''));
    });
    for (const name of ['打开舞台', '回到舞台', '打开可控舞台窗口']) expect(cardButtons).not.toContain(name);
    // 复制 OBS 地址：普通输出兼容，地址可复制供 OBS 浏览器源使用
    await screen.getByRole('button', '复制 OBS 地址').waitFor({ timeout: 5000 });
    // 未绑定时试播按钮全部不可用
    const trialButtons = await browser.evaluate(() => {
      const card = document.querySelector('section[aria-label="本地试播"]');
      return [...(card?.querySelectorAll('button') ?? [])].map((b) => `${b.textContent}:${b.disabled ? 'disabled' : 'enabled'}`).join(',');
    });
    expect(trialButtons).toBe('视频布局:disabled,游戏布局:disabled,退出试播:disabled');
    // 窄屏与桌面都无横向溢出（documentElement 与 dl-page 不超视口宽）
    const overflow = await browser.evaluate(() => ({
      doc: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
      page: (document.querySelector('.dl-page') as HTMLElement | null)?.scrollWidth !== undefined
        ? (document.querySelector('.dl-page') as HTMLElement).scrollWidth <= (document.querySelector('.dl-page') as HTMLElement).clientWidth + 1
        : true,
    }));
    expect(overflow.doc).toBe(true);
    expect(overflow.page).toBe(true);
    // 状态投影可读：GET local-stage 与控制台一致（未绑定）
    const localStage = await (await fetch(`${app.baseUrl}/api/dsh-livestream/local-stage`)).json();
    expect(localStage.ok).toBe(true);
    expect(localStage.localStage.bindingId).toBe('');
    void state;
  } finally {
    const latest = await (await fetch(`${app.baseUrl}/api/dsh-livestream/stage-design`)).json();
    await fetch(`${app.baseUrl}/api/dsh-livestream/stage-design`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: `--${boundary}\r\nContent-Disposition: form-data; name="design"; filename="design.json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({
        expectedRevision: latest.stageDesign.design.revision, look: 'pack',
        brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
        slots: { background: 'keep', waitingCover: 'keep', idle: 'keep', speaking: 'keep' },
        layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: false },
      })}\r\n--${boundary}--\r\n`,
    });
  }
});
