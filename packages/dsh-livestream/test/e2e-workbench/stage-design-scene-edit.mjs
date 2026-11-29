/** 隔离 fixture 的真实浏览器回归（FEAT-020 编辑跟随实际场景）。DSH_DRAG_ORIGIN 指向任务自有 start.mjs。
 *  用户反馈修复验证：后台选「等待画面」+「布置控件」时，被过场整屏盖住的告示板/弹幕/角色等直播控件
 *  不再穿出蓝色缩放把手/虚线，不能鼠标触摸或 Tab 编辑；等待卡、本机音视频层与主画布照常可拖缩；
 *  等待→直播→等待切换，编辑目标随之停用与恢复；独立舞台与控制台常驻预览无任何编辑装饰。
 *  断言全部落在实际命中（elementFromPoint / pointerdown 命中目标）、实际可见性与真实拖缩几何上。
 *  桌面 1440×900 与窄屏 390×844 跑同一份旅程。 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const origin = process.env.DSH_DRAG_ORIGIN;
const executablePath = process.env.DSH_TEST_HEADLESS;
const output = process.env.DSH_PREVIEW_OUTPUT;
if (!origin || !executablePath || !output) throw new Error('task-owned fixture, browser and output dir required');
const state0 = await (await fetch(origin + '/api/dsh-livestream/state')).json();
const stageOrigin = new URL(state0.stageUrl).origin;
for (const url of [origin, stageOrigin]) {
  const parsed = new URL(url);
  if (parsed.hostname !== '127.0.0.1' || [3080, 3081, 7390, 8757].includes(Number(parsed.port))) throw new Error(`invalid fixture origin: ${url}`);
}
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--use-mock-keychain', '--disable-background-networking'] });
const results = [];
const failures = [];
try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const tag = `${viewport.width}x${viewport.height}`;
    console.error(`VIEWPORT ${tag} START`);
    const context = await browser.newContext({ viewport, hasTouch: true });
    const observations = { viewport: tag };
    try {
      await context.route(/^https?:/i, (route) => [origin, stageOrigin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
      const page = await context.newPage();
      const pageErrors = [];
      page.on('pageerror', (error) => pageErrors.push(`pageerror: ${String(error).slice(0, 160)}`));
      const stateOf = async () => (await (await page.request.get(origin + '/api/dsh-livestream/state')).json()).stageDesign.design;
      await page.goto(origin);
      await page.getByRole('button', { name: '运营后台', exact: true }).click();
      await page.getByRole('button', { name: '舞台与互动', exact: true }).click();
      await page.getByRole('button', { name: '套用默认', exact: true }).click();
      await page.getByRole('button', { name: '保存舞台设计', exact: true }).click();
      await page.getByText('已保存', { exact: true }).waitFor();
      const resetState = await stateOf();
      assert.deepEqual(resetState.layout.widgets ?? {}, {});
      assert.deepEqual(resetState.layout.instances ?? {}, {});

      const selector = 'iframe[title="舞台设计预览（静音）"]';
      const iframe = page.locator(selector);
      const frame = page.frameLocator(selector);
      const settle = async () => { await iframe.scrollIntoViewIfNeeded(); await page.waitForTimeout(700); };

      // 子页 pointerdown 命中记录：验证「看不见的目标真的接不到指针」
      const ensureRecorder = async () => {
        const alive = await frame.locator('body').evaluate(() => Array.isArray(window.__downTargets)).catch(() => false);
        if (alive) return;
        await frame.locator('body').evaluate(() => {
          window.__downTargets = [];
          document.addEventListener('pointerdown', (event) => {
            const owner = event.target?.closest?.('[data-design-target]')?.getAttribute('data-design-target');
            window.__downTargets.push(owner ?? `unclaimed:${String(event.target?.className || event.target?.tagName).slice(0, 40)}`);
          }, true);
        });
      };
      const framePoint = async (loc, fx, fy) => {
        await iframe.scrollIntoViewIfNeeded();
        const frameBox = await iframe.boundingBox();
        const box = await loc.evaluate((el, [a, b]) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; }, [fx, fy]);
        const point = { x: frameBox.x + box.x + box.width * fx, y: frameBox.y + box.y + box.height * fy };
        const viewport = page.viewportSize();
        assert.ok(point.x >= 0 && point.y >= 0 && point.x < viewport.width && point.y < viewport.height,
          `press point must stay inside the viewport: ${JSON.stringify({ point, viewport, frameBox, box })}`);
        return point;
      };
      const dragReal = async (from, to) => {
        await page.mouse.move(from.x, from.y); await page.mouse.down();
        await page.mouse.move(to.x, to.y, { steps: 6 }); await page.mouse.up();
        await page.waitForTimeout(400);
      };
      const geomOf = (style) => ['left', 'top', 'width', 'height'].map((name) => Number((style ?? '').match(new RegExp(`(?:^|;)\\s*${name}: (-?[\\d.]+)px`))?.[1] ?? NaN));
      const scaleXOf = (style) => parseFloat((style ?? '').match(/transform: scale\(([\d.]+)/)?.[1] ?? '1');
      const waitForGeometry = async (loc, oldStyle, timeout = 6000) => {
        const deadline = Date.now() + timeout;
        for (;;) {
          const style = await loc.getAttribute('style');
          if (style !== oldStyle) return style;
          if (Date.now() > deadline) throw new Error(`No geometry update within ${timeout}ms`);
          await page.waitForTimeout(150);
        }
      };
      /** 目标框内 9×9 采样实际命中：data-design-target 归属分布 */
      const hitMapOf = (loc) => loc.evaluate((el) => {
        const b = el.getBoundingClientRect();
        const hits = {};
        for (let y = 1; y < 10; y++) for (let x = 1; x < 10; x++) {
          const hit = document.elementFromPoint(b.x + b.width * x / 10, b.y + b.height * y / 10);
          const name = (hit?.closest('[data-design-target]')?.getAttribute('data-design-target') ?? 'none') + (hit?.hasAttribute('data-design-resize') ? ':resize' : '');
          hits[name] = (hits[name] ?? 0) + 1;
        }
        return hits;
      });

      // ── ① 默认等待截图路径：后台打开即 等待画面+布置控件，被盖住的直播控件零编辑装饰 ──
      await page.getByRole('radio', { name: '等待画面', exact: true }).check();
      await settle();
      await frame.locator('[data-design-target="waiting"]').waitFor({ state: 'visible' });
      observations.defaultWaiting = {
        scene: await frame.locator('.ls-scenes').count(),
        handles: await frame.locator('.ls-design-handle').count(),
        editables: await frame.locator('.ls-design-editable').count(),
        liveTargets: {},
      };
      for (const type of ['board', 'chat', 'character', 'status', 'subtitle', 'terminal', 'rice', 'alerts', 'notice', 'video', 'game', 'orders', 'reply', 'main']) {
        const count = await frame.locator(`[data-design-target="${type}"]`).count();
        observations.defaultWaiting.liveTargets[type] = count;
        assert.equal(count, 0, `waiting scene must not expose ${type} edit target`);
      }
      assert.equal(observations.defaultWaiting.handles, 1, 'only the wait card handle may render');
      await page.screenshot({ path: join(output, `waiting-default-${tag}.png`) });
      // 实际命中：告示板槽 9×9 采样全部落在 none 或合法可编辑的等待卡上（默认模板两者重叠），
      // 决不允许出现 board/其他直播控件的编辑命中（内容被过场盖住）
      observations.boardHitMapWaiting = await hitMapOf(frame.locator('.ls-slot-board'));
      assert.ok(Object.keys(observations.boardHitMapWaiting).every((k) => k === 'none' || k === 'waiting' || k === 'waiting:resize'), `board must not be hit-editable under waiting scene: ${JSON.stringify(observations.boardHitMapWaiting)}`);
      // 指针：在告示板中央真实按下拖动，这一按必须真实发生（记录数 +1）且不落在 board 上，几何也不得变
      const boardBoxPoint = await framePoint(frame.locator('.ls-slot-board'), 0.5, 0.5);
      const boardStyleBefore = await frame.locator('.ls-slot-board').getAttribute('style');
      await ensureRecorder();
      const boardDownBefore = await frame.locator('body').evaluate(() => (window.__downTargets ?? []).length);
      await dragReal(boardBoxPoint, { x: boardBoxPoint.x + 30, y: boardBoxPoint.y + 18 });
      observations.boardPointerUnderWaiting = await frame.locator('body').evaluate(() => (window.__downTargets ?? []).slice(-3));
      assert.ok((await frame.locator('body').evaluate(() => (window.__downTargets ?? []).length)) === boardDownBefore + 1,
        `the board-area press must really register: ${JSON.stringify({ boardDownBefore, tail: observations.boardPointerUnderWaiting })}`);
      assert.equal(await frame.locator('.ls-slot-board').getAttribute('style'), boardStyleBefore, 'covered board must not move from a pointer drag');
      assert.ok(observations.boardPointerUnderWaiting.every((t) => t !== 'board'), `pointerdown must not register on covered board: ${JSON.stringify(observations.boardPointerUnderWaiting)}`);
      // Tab 焦点：画布内真实点击后焦点已进入子页文档，连续 Tab 只应到达 waiting（与 pc 若启用），
      // 从不落在被盖住的直播控件上（它们此时没有 tabindex）
      const tabTargets = [];
      for (let i = 0; i < 14; i++) {
        await page.keyboard.press('Tab');
        tabTargets.push(await frame.locator('body').evaluate(() => {
          const active = document.activeElement;
          return active?.closest?.('[data-design-target]')?.getAttribute('data-design-target') ?? (active === document.body ? 'body' : `other:${String(active?.tagName ?? '')}`);
        }));
      }
      observations.tabTargetsWaiting = tabTargets;
      assert.ok(tabTargets.includes('waiting'), `Tab traversal must reach the editable wait card: ${JSON.stringify(tabTargets)}`);
      assert.ok(tabTargets.every((t) => t === 'body' || t === 'waiting'), `Tab must skip covered widgets: ${JSON.stringify(tabTargets)}`);
      // 等待卡照常可拖缩（真实鼠标，几何实际变化）
      const waiting = frame.locator('[data-design-target="waiting"]');
      const waitingHandle = waiting.locator('[data-design-resize]');
      const waitingStyle0 = await waiting.getAttribute('style');
      const whPoint = await framePoint(waitingHandle, 0.5, 0.5);
      await dragReal(whPoint, { x: whPoint.x + 22, y: whPoint.y + 14 });
      const waitingGrown = await waitForGeometry(waiting, waitingStyle0);
      assert.ok(scaleXOf(waitingGrown) > scaleXOf(waitingStyle0), `wait card must resize in waiting scene: ${waitingStyle0} -> ${waitingGrown}`);
      const waitingStyle1 = await waiting.getAttribute('style');
      const wpPoint = await framePoint(waiting, 0.3, 0.3);
      await ensureRecorder();
      await dragReal(wpPoint, { x: wpPoint.x + 26, y: wpPoint.y + 10 });
      const waitingMoved = await waitForGeometry(waiting, waitingStyle1);
      assert.ok(geomOf(waitingMoved)[0] > geomOf(waitingStyle1)[0], `wait card must drag-move in waiting scene: ${waitingStyle1} -> ${waitingMoved}`);

      // ── ② 本机音视频层在等待画面照常可编辑（实际可见的本机层）──
      const pcEnabled = page.getByLabel('启用本机音视频层（独立舞台里由主播主动开启摄像头/麦克风）');
      if (!await pcEnabled.isChecked()) await pcEnabled.check();
      await settle();
      const pcTarget = frame.locator('[data-design-target="pc"]');
      await pcTarget.waitFor({ state: 'visible' });
      const pcStyle0 = await pcTarget.getAttribute('style');
      const pcPoint = await framePoint(pcTarget, 0.4, 0.4);
      await dragReal(pcPoint, { x: pcPoint.x + 18, y: pcPoint.y + 10 });
      const pcMoved = await waitForGeometry(pcTarget, pcStyle0);
      assert.ok(geomOf(pcMoved)[0] > geomOf(pcStyle0)[0], `pc region must stay editable in waiting scene: ${pcStyle0} -> ${pcMoved}`);

      // ── ③ 等待 → 直播：过场退场后直播控件恢复编辑目标，真实拖动落草稿 ──
      await page.getByRole('radio', { name: '直播画面', exact: true }).check();
      await settle();
      const board = frame.locator('[data-design-target="board"]');
      await board.waitFor({ state: 'visible' });
      observations.liveScene = {
        scene: await frame.locator('.ls-scenes').count(),
        handles: await frame.locator('.ls-design-handle').count(),
        boardTabindex: await board.getAttribute('tabindex'),
      };
      assert.equal(observations.liveScene.scene, 0, 'live scene must not render the transition overlay');
      assert.ok(observations.liveScene.handles >= 2, 'live widgets must render handles again');
      await ensureRecorder();
      const boardStyle0 = await board.getAttribute('style');
      const bp = await framePoint(board, 0.35, 0.3);
      await dragReal(bp, { x: bp.x + 30, y: bp.y + 12 });
      const boardMoved = await waitForGeometry(board, boardStyle0);
      assert.ok(geomOf(boardMoved)[0] > geomOf(boardStyle0)[0], `board must drag-move in live scene: ${boardStyle0} -> ${boardMoved}`);
      observations.boardDownInLive = await frame.locator('body').evaluate(() => (window.__downTargets ?? []).slice(-1));

      // ── ④ 直播 → 等待：编辑目标再次停用，草稿与把手状态一致 ──
      await page.getByRole('radio', { name: '等待画面', exact: true }).check();
      await settle();
      await frame.locator('[data-design-target="waiting"]').waitFor({ state: 'visible' });
      assert.equal(await frame.locator('[data-design-target="board"]').count(), 0, 'switching back to waiting must hide board edit target again');
      // 把手只能挂在实际可见目标上（等待卡 + 已启用的本机音视频层），不得出现在被盖住的直播控件上
      const handleOwners = await frame.locator('.ls-design-handle').evaluateAll((els) => els.map((el) => el.closest('[data-design-target]')?.getAttribute('data-design-target') ?? 'orphan'));
      assert.ok(handleOwners.length >= 1 && handleOwners.every((t) => t === 'waiting' || t === 'pc'), `handles must belong to waiting/pc only: ${JSON.stringify(handleOwners)}`);

      // ── ⑤ 两编辑目标在等待画面：主画布模式照常可拖缩，控件不参与 ──
      await page.getByRole('radio', { name: '调整主画布', exact: true }).check();
      const mainHandle = frame.locator('.ls-design-handle-main');
      await mainHandle.waitFor({ state: 'visible' });
      const mainRegion = frame.locator('.ls-main-region');
      const mainStyle0 = await mainRegion.getAttribute('style');
      const mhPoint = await framePoint(mainHandle, 0.5, 0.5);
      await dragReal(mhPoint, { x: mhPoint.x - 60, y: mhPoint.y - 40 });
      const mainShrunk = await waitForGeometry(mainRegion, mainStyle0);
      assert.ok(geomOf(mainShrunk)[2] < geomOf(mainStyle0)[2] - 20, `main canvas must shrink via handle in waiting scene: ${mainStyle0} -> ${mainShrunk}`);
      observations.mainModeWaitingTargets = await frame.locator('[data-design-target]').evaluateAll((els) => els.map((el) => el.getAttribute('data-design-target')));
      assert.ok(observations.mainModeWaitingTargets.every((t) => t === 'main' || t === 'pc'), `main mode must keep only main/pc targets: ${JSON.stringify(observations.mainModeWaitingTargets)}`);
      await page.getByRole('radio', { name: '布置控件', exact: true }).check();
      await mainHandle.waitFor({ state: 'detached' });

      // ── ⑥ 保存：等待卡覆盖值与直播拖动的 board 实例键真实落库 ──
      await page.getByRole('button', { name: '保存舞台设计', exact: true }).click();
      await page.getByText('已保存', { exact: true }).waitFor({ timeout: 20000 });
      const saved = await stateOf();
      observations.savedKeys = {
        waiting: !!saved.layout.widgets?.waiting,
        pc: !!saved.layout.pcEnabled,
        boardInstance: Object.keys(saved.layout.instances ?? {}).some((k) => /\|chat\|board-\d+$/.test(k)),
        mainShrunk: saved.layout.main.w < 1,
      };
      assert.ok(observations.savedKeys.waiting, 'waiting override must persist');
      assert.ok(observations.savedKeys.boardInstance, 'live-scene board drag must persist as chat instance key');
      assert.ok(observations.savedKeys.mainShrunk, 'main shrink in waiting scene must persist');

      // ── ⑦ 独立舞台与控制台常驻预览：零编辑装饰（等待与直播两个场景地址）──
      const official = await context.newPage();
      const officialChecks = {};
      for (const [name, url] of [['live', state0.stageUrl], ['waiting', `${state0.stageUrl}&scene=waiting`]]) {
        await official.goto(url);
        await official.locator(name === 'live' ? '.ls-slot-board' : '.ls-wait-card').waitFor({ state: 'visible' });
        officialChecks[name] = {
          handles: await official.locator('.ls-design-handle').count(),
          targets: await official.locator('[data-design-target]').count(),
          editables: await official.locator('.ls-design-editable').count(),
          placeholders: await official.locator('.ls-design-placeholder').count(),
        };
        assert.equal(officialChecks[name].handles, 0, `official stage (${name}) must not render handles`);
        assert.equal(officialChecks[name].targets, 0, `official stage (${name}) must not expose edit targets`);
        assert.equal(officialChecks[name].editables, 0, `official stage (${name}) must not render edit decorations`);
        assert.equal(officialChecks[name].placeholders, 0, `official stage (${name}) must not render editor placeholders`);
      }
      observations.official = officialChecks;
      await official.goto(`${state0.stageUrl}&scene=waiting`);
      await official.locator('.ls-wait-card').waitFor({ state: 'visible' });
      await official.screenshot({ path: join(output, `official-waiting-${tag}.png`) });
      await official.close();
      assert.deepEqual(pageErrors, [], `editor page must stay error-free: ${JSON.stringify(pageErrors)}`);

      // ── 还原默认设计，不影响下一视口 ──
      await page.getByRole('button', { name: '套用默认', exact: true }).click();
      await page.getByRole('button', { name: '保存舞台设计', exact: true }).click();
      await page.getByText('已保存', { exact: true }).waitFor({ timeout: 20000 });
      const restored = await stateOf();
      assert.deepEqual(restored.layout.widgets ?? {}, {});
      results.push(observations);
      await context.close();
    } catch (error) {
      failures.push({ viewport: tag, error: String(error && error.stack ? error.stack : error).slice(0, 2000), observations });
      throw error;
    }
  }
  writeFileSync(join(output, 'scene-edit-results.json'), JSON.stringify({ ok: true, results }, null, 2));
  console.log(JSON.stringify({ ok: true, viewports: results.map((r) => r.viewport) }));
} finally {
  await browser.close();
}
