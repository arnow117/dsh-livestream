/** 隔离 fixture 的真实浏览器拖拽/缩放验证（FEAT-020 回归）。DSH_DRAG_ORIGIN 指向任务自有 start.mjs。
 *  本轮新增：主画布缩放把手（鼠标/触摸、初始满宽起步）、真实点选聚焦键盘、事件型空挂件占位拖拽保存、
 *  播放中事件不挟持编辑模式、旧类型键按槽位归属映射、保存手势立即取消（指针按住时提交）。
 *  顺序要点：旧类型键种子在重置之后、任何实例键写入之前落地（纯 widgets 布局），
 *  后续实例键按模式叠加并优先，两套语义互不污染。 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
const origin = process.env.DSH_DRAG_ORIGIN;
const executablePath = process.env.DSH_TEST_HEADLESS;
if (!origin || !executablePath) throw new Error('task-owned fixture and browser required');
const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
const results = [];
try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    console.error(`VIEWPORT ${viewport.width}x${viewport.height} START`);
    const context = await browser.newContext({ viewport, hasTouch: true });
    const initialState = await (await context.request.get(origin + '/api/dsh-livestream/state')).json();
    const allowed = new Set([origin, new URL(initialState.stageUrl).origin]);
    await context.route(/^https?:/i, route => allowed.has(new URL(route.request().url()).origin) ? route.continue() : route.abort());
    const page = await context.newPage();
    await page.goto(origin);
    await page.getByRole('button', { name: '运营后台', exact: true }).click();
    await page.getByRole('button', { name: '舞台与互动', exact: true }).click();
    await page.getByRole('button', { name: '套用默认', exact: true }).click();
    await page.getByRole('button', { name: '保存舞台设计', exact: true }).click();
    await page.getByText('已保存', { exact: true }).waitFor();
    const resetState = (await (await page.request.get(origin + '/api/dsh-livestream/state')).json()).stageDesign.design;
    assert.deepEqual(resetState.layout.widgets ?? {}, {});
    assert.deepEqual(resetState.layout.instances ?? {}, {});
    assert.equal(resetState.layout.pcEnabled, false);
    const pcEnabled = page.getByLabel('启用本机音视频层（独立舞台里由主播主动开启摄像头/麦克风）');
    if (!await pcEnabled.isChecked()) await pcEnabled.check();
    const iframe = page.locator('iframe[title="舞台设计预览（静音）"]');
    await iframe.scrollIntoViewIfNeeded();
    const frame = page.frameLocator('iframe[title="舞台设计预览（静音）"]');
    const stage = await context.newPage();
    await stage.goto(initialState.stageUrl + '&scene=live');
    await stage.locator('.ls-slot-board').waitFor({state:'visible'});
    const originalProgram = await stage.locator('.ls-slot-board').getAttribute('style');
    await frame.locator('[data-design-target="waiting"]').waitFor({ state: 'visible' });
    // 子页记录每次 pointerdown 命中的挂件目标（诊断拖拽是否被别的挂件接走）；
    // 场景切换等会让 iframe 重载，helper 里按需重挂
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
    await ensureRecorder();
    /** 在目标框内按候选比例找一个未被其他挂件盖住的按下点（挂件间堆叠时自动换点） */
    async function pressPointFor(selector, box, resize = false) {
      if (resize) return { fx: .8, fy: .8 };
      const fractions = [[.25, .25], [.5, .2], [.6, .35], [.4, .4], [.2, .2], [.5, .5], [.7, .3], [.3, .6], [.15, .15], [.35, .25], [.2, .8], [.5, .85], [.3, .75], [.6, .7], [.8, .2], [.2, .5], [.65, .15], [.15, .4]];
      const target = frame.locator(`[data-design-target="${selector}"]`);
      let lastChain = [];
      for (const [fx, fy] of fractions) {
        const probe = await target.evaluate((el, pt) => {
          const rect = el.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width * pt.fx, rect.top + rect.height * pt.fy);
          const chain = [];
          let n = hit;
          while (n && chain.length < 5) { chain.push(String(n.className || n.tagName).slice(0, 50)); n = n.parentElement; }
          return { ok: !!hit && !!hit.closest(`[data-design-target="${pt.selector}"]`), chain };
        }, { fx, fy, selector }).catch(() => ({ ok: false, chain: ['evaluate-failed'] }));
        if (probe.ok) return { fx, fy };
        lastChain = probe.chain;
      }
      throw new Error(`${selector} press point covered by another widget at all candidates: ${JSON.stringify(lastChain)}`);
    }
    async function drag(selector, dx, dy, resize = false) {
      const target = frame.locator(`[data-design-target="${selector}"]`);
      const locator = resize ? target.locator('[data-design-resize]').first() : target;
      const box = await locator.boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0, `${selector} missing`);
      const { fx, fy } = await pressPointFor(selector, box, resize);
      const x = box.x + fx * box.width, y = box.y + fy * box.height;
      await ensureRecorder();
      const downCountBefore = await frame.locator('body').evaluate(() => (window.__downTargets ?? []).length);
      await page.mouse.move(x, y); await page.mouse.down();
      const downState = await frame.locator('body').evaluate(() => ({ targets: (window.__downTargets ?? []).slice(-1), len: (window.__downTargets ?? []).length, recorderAlive: Array.isArray(window.__downTargets) }));
      if (!downState.recorderAlive || downState.len !== downCountBefore + 1 || downState.targets[0] !== selector) {
        const topHit = await page.evaluate((pt) => {
          const el = document.elementFromPoint(pt.x, pt.y);
          const chain = [];
          let n = el;
          while (n && chain.length < 5) { chain.push(String(n.className || n.tagName).slice(0, 50)); n = n.parentElement; }
          return { at: [Math.round(pt.x), Math.round(pt.y)], chain, isIframe: !!el && (el.tagName === 'IFRAME' || !!el.querySelector?.('iframe')) };
        }, { x, y }).catch(() => ({ error: 'top-evaluate failed' }));
        throw new Error(`${selector} pointerdown did not register: ${JSON.stringify({ downCountBefore, ...downState, topHit })}`);
      }
      await page.mouse.move(x + dx, y + dy, { steps: 8 }); await page.mouse.up();
      await page.waitForTimeout(250);
    }
    /** 触摸版拖拽（CDP 真实触摸事件）：按下点同样按候选自适应 */
    async function touchDrag(selector, dx, dy) {
      const target = frame.locator(`[data-design-target="${selector}"]`);
      const box = await target.boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0, `${selector} touch target missing`);
      const { fx, fy } = await pressPointFor(selector, box);
      const tx = box.x + fx * box.width, ty = box.y + fy * box.height;
      const cdp = await context.newCDPSession(page);
      await ensureRecorder();
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tx, y: ty }] });
      const downState = await frame.locator('body').evaluate(() => ({ targets: (window.__downTargets ?? []).slice(-1) }));
      if (downState.targets.length && downState.targets[0] !== selector) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        throw new Error(`${selector} touch press landed on: ${JSON.stringify(downState.targets)}`);
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: tx + dx, y: ty + dy }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(250);
    }
    /** 旧类型键种子：只有历史 widgets（无 instances），模拟升级前保存的布局 */
    const seedLegacyLayout = async (revision) => {
      const form = new FormData();
      form.append('design', new Blob([JSON.stringify({
        expectedRevision: revision,
        look: 'pack',
        brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
        slots: { background: 'keep', waitingCover: 'keep', idle: 'keep', speaking: 'keep' },
        layout: {
          main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: false,
          widgets: {
            character: { rect: { x: 0.35, y: 0.55, w: 0.3, h: 0.3 }, base: { x: 0.35, y: 0.55, w: 0.3, h: 0.3 } },
            video: { rect: { x: 0.1, y: 0.12, w: 0.5, h: 0.5 }, base: { x: 0.1, y: 0.12, w: 0.5, h: 0.5 } },
            orders: { rect: { x: 0.02, y: 0.2, w: 0.2, h: 0.3 }, base: { x: 0.02, y: 0.2, w: 0.2, h: 0.3 } },
          },
        },
      })], { type: 'application/json' }), 'design.json');
      const posted = await (await page.request.post(origin + '/api/dsh-livestream/stage-design', { multipart: form })).json();
      assert.ok(posted.ok, `legacy seed save failed: ${JSON.stringify(posted)}`);
      return posted.stageDesign.design;
    };

    // ── 旧类型键映射：种子落在任何实例键之前；编辑器三种模式各自接住该模式的旧数据 ──
    const legacyState = await seedLegacyLayout(resetState.revision);
    assert.deepEqual(Object.keys(legacyState.layout.instances ?? {}), []);
    await page.reload();
    await page.getByRole('button', { name: '运营后台', exact: true }).click();
    await page.getByRole('button', { name: '舞台与互动', exact: true }).click();
    await page.getByRole('radio', { name: '直播画面' }).check();
    await page.getByRole('radio', { name: '聊天布局' }).check();
    // reload 把草稿重置回已保存值（PC 层关闭）：重新勾选，后续 PC 拖拽才有目标
    const pcEnabledAgain = page.getByLabel('启用本机音视频层（独立舞台里由主播主动开启摄像头/麦克风）');
    if (!await pcEnabledAgain.isChecked()) await pcEnabledAgain.check();
    await iframe.scrollIntoViewIfNeeded();
    await frame.locator('[data-design-target="character"]').waitFor({ state: 'visible' });
    const legacyChatChar = await frame.locator('[data-design-target="character"]').getAttribute('style');
    assert.match(legacyChatChar, /left: 672px/, `legacy character rect applies in chat layout: ${legacyChatChar}`);
    assert.match(legacyChatChar, /top: 594px/, `legacy character rect top: ${legacyChatChar}`);
    await page.getByRole('radio', { name: '游戏布局' }).check();
    await iframe.scrollIntoViewIfNeeded();
    const legacyGameChar = await frame.locator('[data-design-target="character"]').getAttribute('style');
    assert.match(legacyGameChar, /left: 1690px/, `legacy character must not broadcast into game layout: ${legacyGameChar}`);
    const legacyOrders = frame.locator('.ls-slot-orders');
    await legacyOrders.waitFor({ state: 'visible' });
    const legacyOrdersStyle = await legacyOrders.getAttribute('style');
    assert.match(legacyOrdersStyle, /left: 38\.4px/, `legacy orders rect applies to game-layout slot: ${legacyOrdersStyle}`);
    await page.getByRole('radio', { name: '视频布局' }).check();
    await iframe.scrollIntoViewIfNeeded();
    const legacyVideo = frame.locator('.ls-slot-video');
    await legacyVideo.waitFor({ state: 'visible' });
    const legacyVideoStyle = await legacyVideo.getAttribute('style');
    assert.match(legacyVideoStyle, /left: 192px/, `legacy video rect applies to video slot: ${legacyVideoStyle}`);
    await page.getByRole('radio', { name: '聊天布局' }).check();
    await iframe.scrollIntoViewIfNeeded();

    // ── 编辑目标切换（REQ-023）：控件模式（默认）主画布不参与任何指针；主画布模式满幅挪动缩放 ──
    const mainHandle = frame.locator('.ls-design-handle-main');
    assert.equal(await frame.locator('[data-design-target="main"]').count(), 0, '控件模式不得暴露主画布拖拽目标');
    assert.equal(await mainHandle.count(), 0, '控件模式不得渲染主画布把手');
    await page.getByRole('radio', { name: '调整主画布', exact: true }).check();
    await mainHandle.waitFor({ state: 'visible' });
    await mainHandle.waitFor({ state: 'visible' });
    const handleBox = await mainHandle.boundingBox();
    assert.ok(handleBox && handleBox.width >= 18 && handleBox.height >= 18, `main handle must stay hittable on screen: ${JSON.stringify(handleBox)}`);
    const mainStyleBefore = await frame.locator('.ls-main-region').getAttribute('style');
    const widthOf = (style) => parseFloat(style.match(/width: ([\d.]+)px/)[1]);
    assert.equal(widthOf(mainStyleBefore), 1920, 'main canvas starts full width');
    const hx = handleBox.x + handleBox.width / 2, hy = handleBox.y + handleBox.height / 2;
    await page.mouse.move(hx, hy); await page.mouse.down();
    await page.mouse.move(hx - 90, hy - 60, { steps: 8 }); await page.mouse.up();
    await page.waitForTimeout(250);
    const mainStyleShrunk = await frame.locator('.ls-main-region').getAttribute('style');
    assert.ok(widthOf(mainStyleShrunk) < 1920 - 60, `main canvas did not shrink via mouse handle: ${mainStyleBefore} -> ${mainStyleShrunk}`);
    // 缩小后整组移动：拖空白处（避开挂件）
    const frameBox = await iframe.boundingBox();
    assert.ok(frameBox, 'editor iframe visible');
    const canvasPoint = (fx, fy) => ({ x: frameBox.x + fx * frameBox.width, y: frameBox.y + fy * frameBox.height });
    const blankAt = canvasPoint(.5, .02);
    const hit = await frame.locator('.ls-canvas').evaluate((_element, point) => {
      const canvas = document.querySelector('.ls-canvas').getBoundingClientRect();
      const el = document.elementFromPoint(canvas.left + canvas.width * point.fx, canvas.top + canvas.height * point.fy);
      const chain = [];
      let node = el;
      while (node && chain.length < 6) { chain.push(String(node.className || node.tagName).slice(0, 60)); node = node.parentElement; }
      return { chain, inMainRegion: !!el?.closest('.ls-main-region') };
    }, { fx: .5, fy: .02 });
    assert.ok(hit.inMainRegion, `main drag point must hit the main region: ${JSON.stringify({ blankAt, hit, frameBox })}`);
    const mainStyleShrunk2 = await frame.locator('.ls-main-region').getAttribute('style');
    await page.mouse.move(blankAt.x, blankAt.y); await page.mouse.down();
    await page.mouse.move(blankAt.x + 34, blankAt.y + 16, { steps: 6 }); await page.mouse.up();
    await page.waitForTimeout(250);
    const mainStyleMoved = await frame.locator('.ls-main-region').getAttribute('style');
    assert.notEqual(mainStyleShrunk2, mainStyleMoved, 'main region must move after shrinking via handle');
    // 触摸从满宽起步：先重置回铺满（等草稿同步到预览），再用真实触摸从把手缩小
    await page.getByRole('button', { name: '重置主画布', exact: true }).click();
    let mainStyleReset = '';
    for (let i = 0; i < 50; i++) {
      mainStyleReset = await frame.locator('.ls-main-region').getAttribute('style');
      if (widthOf(mainStyleReset) === 1920) break;
      await page.waitForTimeout(100);
    }
    assert.equal(widthOf(mainStyleReset), 1920, 'main reset restores full width');
    const handleBox2 = await mainHandle.boundingBox();
    const tx0 = handleBox2.x + handleBox2.width / 2, ty0 = handleBox2.y + handleBox2.height / 2;
    const touchCdp = await context.newCDPSession(page);
    await touchCdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tx0, y: ty0 }] });
    await touchCdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: tx0 - 70, y: ty0 - 50 }] });
    await touchCdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(250);
    const mainStyleTouch = await frame.locator('.ls-main-region').getAttribute('style');
    assert.ok(widthOf(mainStyleTouch) < 1920 - 40, `main canvas did not shrink via touch handle: ${mainStyleReset} -> ${mainStyleTouch}`);

    // ── 真实点选聚焦键盘：点空白处（不用程序 focus）后 Shift+方向键继续缩小 ──
    await page.mouse.click(blankAt.x, blankAt.y);
    await page.keyboard.press('Shift+ArrowLeft');
    await page.waitForTimeout(150);
    await page.keyboard.press('Shift+ArrowLeft');
    await page.waitForTimeout(250);
    const mainStyleKeyed = await frame.locator('.ls-main-region').getAttribute('style');
    assert.ok(widthOf(mainStyleKeyed) < widthOf(mainStyleTouch) - 20, `click-focus keyboard resize failed: ${mainStyleTouch} -> ${mainStyleKeyed}`);

    // 切回控件模式：主画布把手立刻退场，等待卡可拖、主画布不动
    await page.getByRole('radio', { name: '布置控件', exact: true }).check();
    await mainHandle.waitFor({ state: 'detached' });
    assert.equal(await frame.locator('[data-design-target="main"]').count(), 0, '切回控件模式后主画布目标必须消失');

    // 等待画面的等待卡拖拽（类型键）：切回等待画面场景
    await page.getByRole('radio', { name: '等待画面' }).check();
    await iframe.scrollIntoViewIfNeeded();
    await frame.locator('[data-design-target="waiting"]').waitFor({ state: 'visible' });
    await drag('waiting', 20, -10);
    await drag('waiting', 15, 10, true);
    await page.getByRole('radio', { name: '直播画面' }).check();
    await page.getByRole('radio', { name: '聊天布局' }).check();
    await iframe.scrollIntoViewIfNeeded();
    await frame.locator('[data-design-target="board"]').waitFor({state:'visible'});
    const board = frame.locator('[data-design-target="board"]');
    const initial = await board.boundingBox();
    await drag('board', 25, 10);
    const moved = await board.boundingBox();
    assert.ok(moved.x > initial.x + 8, `board did not move: ${JSON.stringify({initial,moved})}`);
    await drag('board', 12, 8, true);
    const resized = await board.boundingBox();
    assert.ok(resized.width > moved.width + 3, `board did not resize: ${JSON.stringify({moved,resized})}`);
    const touchBox = await board.boundingBox();
    const cdp = await context.newCDPSession(page);
    const tx = touchBox.x + touchBox.width * .3, ty = touchBox.y + touchBox.height * .3;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tx, y: ty }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: tx + 12, y: ty + 6 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(250);
    const touched = await board.boundingBox();
    assert.ok(touched.x > resized.x + 5, `touch did not move board: ${JSON.stringify({resized,touched})}`);
    // 键盘：真实点选挂件（点击已聚焦），方向键移动、Shift 缩放
    const keyedPt = await pressPointFor('board', touched);
    await page.mouse.click(touched.x + keyedPt.fx * touched.width, touched.y + keyedPt.fy * touched.height);
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(100);
    await page.keyboard.press('Shift+ArrowRight');
    await page.waitForTimeout(100);
    const keyed = await board.boundingBox();
    assert.ok(keyed.x > touched.x && keyed.width > touched.width, 'keyboard move and resize');
    await drag('chat', 15, -8);
    await drag('rice', -12, 12);
    // PC 层默认位置压住终端/告示板一带：按舞台缩放精确折算，把 PC 挪到画布右上空带（画布坐标 1400,20），
    // 以「不再压住告示板按下点」为准迭代（面板宽度不同、屏幕位移折算不同，实测值比固定值可靠）
    for (let attempt = 0; attempt < 4; attempt++) {
      const stageBox = await frame.locator('.ls-stage-area').boundingBox();
      const scale = stageBox.width / 1920;
      const pcNow = await frame.locator('[data-design-target="pc"]').boundingBox();
      const boardNow = await board.boundingBox();
      const pressPt = await pressPointFor('board', boardNow);
      const press = { x: boardNow.x + pressPt.fx * boardNow.width, y: boardNow.y + pressPt.fy * boardNow.height };
      const covers = press.x > pcNow.x - 6 && press.x < pcNow.x + pcNow.width + 6 && press.y > pcNow.y - 6 && press.y < pcNow.y + pcNow.height + 6;
      if (!covers) break;
      const dxCanvas = 1400 - (pcNow.x - stageBox.x) / scale;
      const dyCanvas = 20 - (pcNow.y - stageBox.y) / scale;
      await drag('pc', Math.round(dxCanvas * scale), Math.round(dyCanvas * scale));
    }
    await drag('pc', 10, 8, true);    await drag('terminal', -12, -12);
    await drag('character', 12, 10);

    // ── 事件型空挂件占位：没有事件时真实可选、可拖、可保存（提醒/滚动通知；default 模板没有 reply 槽） ──
    await frame.locator('.ls-design-placeholder').first().waitFor({ state: 'visible' });
    await drag('alerts', -30, 18);
    await drag('notice', 18, -26);
    assert.equal(await stage.locator('.ls-design-placeholder').count(), 0, 'official stage must not render editor placeholders');

    // ── 延迟保存：提交期间父/子页同步锁住指针和键盘编辑，回执不覆盖草稿 ──
    await context.route('**/api/dsh-livestream/stage-design', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      await new Promise((resolve) => setTimeout(resolve, 2500));
      return route.continue();
    });
    // 按住挂件触发保存：真实指针按住 board（拖动一笔成为提交前最后一笔），键盘 Enter 触发保存按钮
    const holdBox = await board.boundingBox();
    const holdPt = await pressPointFor('board', holdBox);
    const holdX = holdBox.x + holdPt.fx * holdBox.width, holdY = holdBox.y + holdPt.fy * holdBox.height;
    await ensureRecorder();
    const holdDownBefore = await frame.locator('body').evaluate(() => ({ downs: (window.__downTargets ?? []).length, posts: window.__designPostCount ?? 0 }));
    const heldStyleBefore = await board.getAttribute('style');
    await page.mouse.move(holdX, holdY); await page.mouse.down();
    const holdDown = await frame.locator('body').evaluate(() => ({ downs: (window.__downTargets ?? []).length, last: (window.__downTargets ?? []).slice(-1) }));
    assert.ok(holdDown.downs === holdDownBefore.downs + 1 && holdDown.last[0] === 'board', `gesture pointerdown must register on board: ${JSON.stringify({ holdDownBefore, holdDown })}`);
    await page.mouse.move(holdX + 14, holdY + 6, { steps: 4 });
    await page.waitForTimeout(200);
    const gesturePosts = await frame.locator('body').evaluate(() => window.__designPostCount ?? 0);
    assert.ok(gesturePosts > holdDownBefore.posts, `gesture drag must post layout edits: ${JSON.stringify({ holdDownBefore, gesturePosts })}`);
    const heldDraftStyle = await board.getAttribute('style');
    assert.notEqual(heldDraftStyle, heldStyleBefore, 'gesture drag must move the board before save');
    const saveButton = page.getByRole('button', { name: '保存舞台设计', exact: true });
    await saveButton.focus();
    // focus 会把控制台页滚到保存区：把预览 iframe 滚回视口（按钮焦点不受滚动影响），
    // 否则保存期间与之后的指针移动落在视口外，锁手势验证全部空转
    await iframe.scrollIntoViewIfNeeded();
    await page.keyboard.press('Enter');
    await page.getByText('保存中', { exact: true }).waitFor();
    assert.match(await iframe.getAttribute('style') ?? '', /pointer-events/, 'iframe must lock pointer while saving');
    // 提交期间按住指针继续移动：手势必须被立即取消（捕获已释放），拖动不恢复
    await page.mouse.move(holdX + 60, holdY + 40, { steps: 6 });
    await page.waitForTimeout(400);
    const heldDuringSave = await board.getAttribute('style');
    assert.equal(heldDuringSave, heldDraftStyle, `held gesture must freeze during save: ${JSON.stringify({ heldDraftStyle, heldDuringSave })}`);
    // 提交期间键盘编辑同样被锁：聚焦挂件后按方向键不得产生新编辑
    await board.focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(300);
    assert.equal(await board.getAttribute('style'), heldDuringSave, 'keyboard edits must be locked during save');
    await page.getByText('已保存', { exact: true }).waitFor({ timeout: 20000 });
    // 解锁后同一指针继续移动：旧手势不得恢复
    await page.mouse.move(holdX + 100, holdY + 70, { steps: 6 });
    await page.waitForTimeout(400);
    const heldAfterSave = await board.getAttribute('style');
    assert.equal(heldAfterSave, heldDraftStyle, `old gesture must not resume after unlock: ${JSON.stringify({ heldDraftStyle, heldAfterSave })}`);
    await page.mouse.up();
    // 防御性复位指针状态，避免残留按下状态吞掉后续 pointerdown
    await page.mouse.up().catch(() => {});
    await page.mouse.move(6, 6);
    await context.unroute('**/api/dsh-livestream/stage-design');
    const savedDuring = (await (await page.request.get(origin + '/api/dsh-livestream/state')).json()).stageDesign.design;
    assert.ok(savedDuring.revision > legacyState.revision);
    // 等待画面/滚动通知的类型键仍在；拖过的挂件按 模板|chat|实例 落库
    assert.ok(savedDuring.layout.widgets?.waiting, 'waiting keeps legacy type key');
    assert.ok(savedDuring.layout.widgets?.notice, 'notice keeps legacy type key');
    const instanceKeys = Object.keys(savedDuring.layout.instances ?? {});
    for (const type of ['board', 'chat', 'rice', 'terminal', 'character', 'alerts']) {
      assert.ok(instanceKeys.some((k) => new RegExp(`\\|chat\\|${type}-\\d+$`).test(k)), `missing chat instance key for ${type}: ${instanceKeys.join(',')}`);
    }
    assert.ok(instanceKeys.every((k) => !/\|game\|/.test(k)), 'no game keys yet');
    // 旧类型键数据保留（回退到旧包仍按旧语义可读）
    assert.ok(savedDuring.layout.widgets?.character, 'legacy character type key preserved for rollback');
    assert.ok(savedDuring.layout.widgets?.video, 'legacy video type key preserved for rollback');
    // 主画布区保存读回：把手缩小并拖动后的 main 不再是默认铺满
    assert.ok(savedDuring.layout.main.w < 1 || savedDuring.layout.main.x > 0, 'main rect persisted');
    // 保存的 board 位置 = 按住指针提交前的最后一笔（手势取消后不产生新编辑）
    const savedBoardRect = savedDuring.layout.instances[instanceKeys.find((k) => /\|chat\|board-\d+$/.test(k))].rect;
    const draftLeft = parseFloat(heldDraftStyle.match(/left: ([\d.]+)px/)[1]);
    assert.ok(Math.abs(savedBoardRect.x - draftLeft / 1920) < .001, `saved board rect must equal held draft: ${JSON.stringify({ savedBoardRect, draftLeft })}`);
    // 回执不覆盖草稿：保存后预览仍是提交时的挂件位置
    assert.equal(await board.getAttribute('style'), heldDraftStyle, 'receipt must not change the submitted draft');

    // ── 保存失败：解锁、保留草稿，可继续编辑 ──
    const postCountBefore = await frame.locator('body').evaluate(() => window.__designPostCount ?? 0);
    await drag('board', 18, 9); // 失败前再编辑一笔
    const failedBox = await board.boundingBox();
    const probeState = async () => ({
      state: await page.locator('.dl-stage-state').textContent().catch(() => ''),
      saveDisabled: await page.getByRole('button', { name: '保存舞台设计', exact: true }).isDisabled().catch(() => null),
      boardStyle: await board.getAttribute('style').catch(() => ''),
      childLocked: await frame.locator('html').getAttribute('data-design-locked').catch(() => ''),
      postCount: await frame.locator('body').evaluate(() => window.__designPostCount ?? 0).catch(() => -1),
      downTail: await frame.locator('body').evaluate(() => (window.__downTargets ?? []).slice(-3)).catch(() => []),
    });
    const saveEnabled = await page.waitForFunction(() => {
      const button = [...document.querySelectorAll('button')].find((b) => b.textContent === '保存舞台设计');
      return !!(button && !button.disabled);
    }, undefined, { timeout: 8000 }).then(() => true).catch(() => false);
    assert.ok(saveEnabled, `save button never enabled after edit: postCountBefore=${JSON.stringify(postCountBefore)} ${JSON.stringify(await probeState())}`);
    await context.route('**/api/dsh-livestream/stage-design', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      await route.abort();
    });
    await page.getByRole('button', { name: '保存舞台设计', exact: true }).click();
    // 失败提示出现在消息行（草稿仍在，状态片显示「待保存」）
    await page.getByText(/Failed to fetch|保存失败|HTTP \d+/).waitFor({ timeout: 15000 });
    await page.waitForTimeout(300);
    const afterFailBox = await board.boundingBox();
    assert.ok(Math.abs(afterFailBox.x - failedBox.x) < 3 && Math.abs(afterFailBox.y - failedBox.y) < 3, 'draft must survive failed save');
    assert.ok(!/pointer-events/.test(await iframe.getAttribute('style') ?? ''), 'iframe unlocked after failure');
    await drag('board', 14, 7); // 失败解锁后能继续拖
    const resumedBox = await board.boundingBox();
    assert.ok(resumedBox.x > afterFailBox.x + 5, 'editing resumed after failed save');
    await context.unroute('**/api/dsh-livestream/stage-design');

    // ── 游戏布局预览（仅编辑器）：实例键按模式区分，游戏位按 OBS 约束固定 ──
    await page.getByRole('radio', { name: '游戏布局' }).check();
    await iframe.scrollIntoViewIfNeeded();
    const gameCharacter = frame.locator('[data-design-target="character"]');
    await gameCharacter.waitFor({ state: 'visible' });
    const gameCharStyle = await gameCharacter.getAttribute('style');
    assert.match(gameCharStyle, /left: 1690px/, `game character keeps template x: ${gameCharStyle}`);
    assert.match(gameCharStyle, /top: 530px/, `game character keeps template y: ${gameCharStyle}`);
    assert.match(gameCharStyle, /scale\(0\.36\)/, `game character keeps template scale: ${gameCharStyle}`);
    assert.equal(await frame.locator('[data-design-target="board"]').count(), 0, 'board is hidden in game layout');
    // 游戏位按 OBS 约束固定：不出现可编辑目标，占位在模板游戏框
    const gameSlot = frame.locator('.ls-slot-game');
    await gameSlot.waitFor({ state: 'visible' });
    const gameSlotStyle = await gameSlot.getAttribute('style');
    assert.match(gameSlotStyle, /left: 480px/); assert.match(gameSlotStyle, /top: 96px/);
    assert.equal(await frame.locator('[data-design-target="game"]').count(), 0, 'game slot pinned to OBS constraint');
    // 游戏布局里拖过的挂件写入自己的模式键
    await drag('chat', -20, 12);
    const gameChatStyle = await frame.locator('[data-design-target="chat"]').getAttribute('style');
    assert.match(gameChatStyle, /scale\(/, 'game chat dragged from template placement');
    await page.getByRole('button', { name: '保存舞台设计', exact: true }).click();
    await page.getByText('已保存', { exact: true }).waitFor({ timeout: 20000 });
    const savedBoth = (await (await page.request.get(origin + '/api/dsh-livestream/state')).json()).stageDesign.design;
    const keysAfterGame = Object.keys(savedBoth.layout.instances ?? {});
    assert.ok(keysAfterGame.some((k) => /\|chat\|chat-\d+$/.test(k)), 'chat-mode chat key kept');
    assert.ok(keysAfterGame.some((k) => /\|game\|chat-\d+$/.test(k)), 'game-mode chat key written');
    assert.ok(!keysAfterGame.some((k) => /\|game\|game-/.test(k)), 'pinned game slot stores nothing');

    // ── 播放中事件不挟持编辑目标：放视频时编辑器停在聊天布局，拖拽落 chat 实例键；
    //    独立舞台切到视频布局，视频槽按旧 video 类型键摆位（升级不丢旧视频位置） ──
    await page.getByRole('radio', { name: '聊天布局' }).check();
    await iframe.scrollIntoViewIfNeeded();
    await context.request.post(origin + '/__test/media-play');
    // 视频槽在聊天模式也以隐藏态存在：等正式舞台画布真正切到视频模式再读样式
    await stage.waitForFunction(() => document.querySelector('.ls-canvas')?.classList.contains('ls-mode-video'), undefined, { timeout: 15000 });
    const stageVideoStyle = await stage.locator('.ls-slot-video').getAttribute('style');
    assert.match(stageVideoStyle, /left: 192px/, `stage video slot uses legacy rect while playing: ${stageVideoStyle}`);
    // 编辑器（mode=chat 显式传递）：实时 media 事件不得切走布局
    await frame.locator('[data-design-target="board"]').waitFor({ state: 'visible' });
    const editorCanvasClass = await frame.locator('.ls-canvas').getAttribute('class');
    assert.match(editorCanvasClass, /ls-mode-chat/, `editor stays in chat layout while media plays: ${editorCanvasClass}`);
    assert.doesNotMatch(editorCanvasClass, /ls-mode-video/, 'editor must not follow live media layout');
    await drag('board', 16, 8);
    await page.getByRole('button', { name: '保存舞台设计', exact: true }).click();
    await page.getByText('已保存', { exact: true }).waitFor({ timeout: 20000 });
    const savedDuringMedia = (await (await page.request.get(origin + '/api/dsh-livestream/state')).json()).stageDesign.design;
    assert.ok(Object.keys(savedDuringMedia.layout.instances ?? {}).some((k) => /\|chat\|board-\d+$/.test(k)), 'dragging during playback still lands in chat instance key');
    await context.request.post(origin + '/__test/media-stop');
    await stage.waitForFunction(() => document.querySelector('.ls-slot-video')?.classList.contains('ls-hidden'));

    // ── 重开编辑器读回（含游戏布局），保存刷新一致 ──
    await page.reload();
    await page.getByRole('button', { name: '运营后台', exact: true }).click();
    await page.getByRole('button', { name: '舞台与互动', exact: true }).click();
    await page.getByRole('radio', { name: '直播画面' }).check();
    await page.getByRole('radio', { name: '游戏布局' }).check();
    await iframe.scrollIntoViewIfNeeded();
    const reopenedGameChat = await frame.locator('[data-design-target="chat"]').getAttribute('style');
    assert.ok(reopenedGameChat.includes('scale('), 'reopened editor must display saved game-mode geometry');
    await page.getByRole('radio', { name: '聊天布局' }).check();
    await iframe.scrollIntoViewIfNeeded();
    const reopenedChatBoard = await frame.locator('[data-design-target="board"]').getAttribute('style');
    assert.ok(reopenedChatBoard.includes('scale('), 'reopened editor must display saved chat-mode geometry');

    // ── 独立舞台（同包正式舞台）只读已保存、按模式投影；占位与空内容不出现 ──
    const state = await (await page.request.get(origin + '/api/dsh-livestream/state')).json();
    await stage.reload();
    await stage.locator('.ls-slot-board').waitFor({state:'visible'});
    const projected = await stage.locator('.ls-slot-board').evaluate(el => ({left: parseFloat(el.style.left), top:parseFloat(el.style.top), transform:el.style.transform, edit:!!el.dataset.designTarget}));
    const boardKey = Object.keys(state.stageDesign.design.layout.instances ?? {}).find(k => /\|chat\|board-\d+$/.test(k));
    assert.ok(Math.abs(projected.left / 1920 - state.stageDesign.design.layout.instances[boardKey].rect.x) < .001);
    assert.equal(projected.edit, false);
    assert.equal(await stage.locator('.ls-design-placeholder').count(), 0, 'official stage must not render placeholders');
    const projectedPc = await stage.locator('.ls-pc-region').evaluate(el => ({ left: parseFloat(el.style.left), width: parseFloat(el.style.width) }));
    assert.ok(Math.abs(projectedPc.left / 1920 - state.stageDesign.design.layout.pc.x) < .001);
    assert.ok(Math.abs(projectedPc.width / 1920 - state.stageDesign.design.layout.pc.w) < .001);
    // 主画布投影：正式舞台 main region 按保存值挪动
    const projectedMain = await stage.locator('.ls-main-region').evaluate(el => ({ left: parseFloat(el.style.left), top: parseFloat(el.style.top), width: parseFloat(el.style.width) }));
    assert.ok(Math.abs(projectedMain.left / 1920 - state.stageDesign.design.layout.main.x) < .001);
    assert.ok(Math.abs(projectedMain.width / 1920 - state.stageDesign.design.layout.main.w) < .001);
    await stage.goto(state.stageUrl + '&scene=waiting');
    const waiting = await stage.locator('.ls-wait-card').evaluate(el => ({ left: parseFloat(el.style.left), transform: el.style.transform }));
    assert.ok(Math.abs(waiting.left / 1920 - state.stageDesign.design.layout.widgets.waiting.rect.x) < .001);
    assert.ok(waiting.transform.startsWith('scale('));
    await stage.goto(state.stageUrl + '&scene=live');
    await stage.reload();
    await stage.locator('.ls-slot-board').waitFor({state:'visible'});
    const again = await stage.locator('.ls-slot-board').evaluate(el => el.style.left);
    assert.equal(parseFloat(again), projected.left);

    // ── 分别重置两个边框（REQ-023 FR-03） ──
    await page.getByRole('button', { name: '重置主画布', exact: true }).click();
    await page.getByRole('button', { name: '保存舞台设计', exact: true }).click();
    await page.getByText('已保存', { exact: true }).waitFor({ timeout: 20000 });
    const afterMainReset = (await (await page.request.get(origin + '/api/dsh-livestream/state')).json()).stageDesign.design;
    assert.deepEqual(afterMainReset.layout.main, { x: 0, y: 0, w: 1, h: 1 });
    assert.ok(Object.keys(afterMainReset.layout.instances ?? {}).length > 0, 'main reset keeps widget instance rects');
    assert.ok(afterMainReset.layout.pcEnabled, 'main reset keeps pc border');
    await page.getByRole('button', { name: '重置本机音视频', exact: true }).click();
    await page.getByRole('button', { name: '保存舞台设计', exact: true }).click();
    await page.getByText('已保存', { exact: true }).waitFor({ timeout: 20000 });
    const afterPcReset = (await (await page.request.get(origin + '/api/dsh-livestream/state')).json()).stageDesign.design;
    assert.deepEqual(afterPcReset.layout.pc, { x: 0.72, y: 0.62, w: 0.26, h: 0.26 });
    assert.ok(afterPcReset.layout.pcEnabled, 'pc reset keeps enabled flag');

    results.push({viewport, initial, moved, resized, touched, keyed, legacyChatChar, mainHandle: {before: mainStyleBefore, shrunk: mainStyleShrunk, moved: mainStyleMoved, touch: mainStyleTouch, keyed: mainStyleKeyed}, heldGesture: {draft: heldDraftStyle, frozenDuringSave: heldDuringSave === heldDraftStyle, noResumeAfterSave: heldAfterSave === heldDraftStyle}, savedLayout: savedDuring.layout, savedBothLayout: savedBoth.layout, legacyDuringMediaLayout: savedDuringMedia.layout, projected, projectedMain, projectedPc, waiting});
    await context.close();
  }
  console.log(JSON.stringify({ok:true,results}, null, 2));
} finally { await browser.close(); }
