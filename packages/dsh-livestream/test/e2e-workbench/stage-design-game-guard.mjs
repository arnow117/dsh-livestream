/** 窗口游戏 OBS 约束 + 切视频/网页游戏/窗口游戏的布局与透出验证（隔离 fixture）。 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
const origin = process.env.DSH_DRAG_ORIGIN;
const executablePath = process.env.DSH_TEST_HEADLESS;
if (!origin || !executablePath) throw new Error('task-owned fixture and browser required');
const browser = await chromium.launch({executablePath, headless: true, args:['--no-sandbox','--use-mock-keychain']});
try {
 const context = await browser.newContext({viewport:{width:1440,height:900}});
 const state = await (await context.request.get(`${origin}/api/dsh-livestream/state`)).json();
 const design = state.stageDesign.design;
 assert.ok(design.layout.pcEnabled, 'pc enabled by prior drag journey');
 const gameChatKey = Object.keys(design.layout.instances ?? {}).find((k) => /\|game\|chat-\d+$/.test(k));
 assert.ok(gameChatKey, 'game-mode chat instance saved by prior drag journey');
 const chatBoardKey = Object.keys(design.layout.instances ?? {}).find((k) => /\|chat\|board-\d+$/.test(k));
 assert.ok(chatBoardKey, 'chat-mode board instance saved by prior drag journey');
 assert.ok(design.layout.widgets.waiting, 'legacy waiting type key still present');
 const allowed = new Set([origin, new URL(state.stageUrl).origin]);
 await context.route(/^https?:/i, r => allowed.has(new URL(r.request().url()).origin) ? r.continue() : r.abort());
 const page = await context.newPage();
 await page.goto(state.stageUrl + '&scene=live');
 await page.locator('.ls-slot-board').waitFor({state:'visible'});
 // 基线（聊天布局）：board 用聊天布局实例键投影
 const chatBoardLeft = await page.locator('.ls-slot-board').evaluate(el => parseFloat(el.style.left));
 assert.ok(Math.abs(chatBoardLeft / 1920 - design.layout.instances[chatBoardKey].rect.x) < .001, 'chat instance key projects on program stage');
 await context.request.post(`${origin}/__test/window-game`);
 await page.locator('.ls-game-window').waitFor({state:'visible'});
 const info = await page.evaluate(() => {
  const game = document.querySelector('.ls-slot-game'), main = document.querySelector('.ls-main-region'), backdrop = document.querySelector('.ls-backdrop'), overlay = document.querySelector('.ls-overlay');
  return { game: game?.getAttribute('style'), main: main?.getAttribute('style'), backdrop: backdrop?.style.clipPath, overlay: overlay?.style.clipPath, pc: !!document.querySelector('.ls-pc-region'), pcRegion: !!document.querySelector('.ls-pc-region'), edit: game?.hasAttribute('data-design-target') };
 });
 // OBS 约束不变：游戏框、主画布铺满、背景/前景挖洞一致、PC 让位、游戏位不可被草稿挪动
 assert.match(info.game, /left: 480px/); assert.match(info.game, /top: 96px/); assert.match(info.game, /width: 1400px/); assert.match(info.game, /height: 788px/);
 assert.match(info.main, /left: 0px/); assert.match(info.main, /width: 1920px/); assert.ok(info.backdrop && info.backdrop === info.overlay); assert.equal(info.pc, false); assert.equal(info.edit, false);
 // 窗口游戏期间，游戏布局实例覆盖值照常作用于其他挂件（chat 在游戏布局的保存位置）
 const gameChatLeft = await page.locator('.ls-slot-chat').evaluate(el => ({ left: parseFloat(el.style.left), top: parseFloat(el.style.top) }));
 const gameChatRect = design.layout.instances[gameChatKey].rect;
 assert.ok(Math.abs(gameChatLeft.left / 1920 - gameChatRect.x) < .001, 'game-mode chat instance applies during window game');
 assert.ok(Math.abs(gameChatLeft.top / 1080 - gameChatRect.y) < .001);
 await page.screenshot({path: process.env.DSH_PREVIEW_OUTPUT ? process.env.DSH_PREVIEW_OUTPUT + '/game-guard.png' : 'game-guard.png'});
 // 撤游戏回到聊天布局
 await context.request.post(`${origin}/__test/game-stop`);
 await page.locator('.ls-slot-board').waitFor({state:'visible'});

 // ── 网页游戏：舞台自己放，主画布不锁、不挖洞、PC 不让位 ──
 await context.request.post(`${origin}/__test/url-game`);
 await page.locator('.ls-game-frame').waitFor({state:'attached'});
 const urlGame = await page.evaluate(() => {
  const game = document.querySelector('.ls-slot-game'), main = document.querySelector('.ls-main-region'), backdrop = document.querySelector('.ls-backdrop');
  return { game: game?.getAttribute('style'), frame: !!document.querySelector('.ls-game-frame'), main: main?.getAttribute('style'), hole: backdrop?.style.clipPath || '', pc: !!document.querySelector('.ls-pc-region') };
 });
 assert.ok(urlGame.frame, 'url game renders its own iframe');
 assert.ok(!urlGame.hole, 'url game cuts no OBS hole');
 assert.match(urlGame.main, /width: 1920px/); // 本例主画布未被设计挪动（重置过）
 assert.equal(urlGame.pc, true, 'pc layer stays for url game');
 await context.request.post(`${origin}/__test/game-stop`);
 await page.locator('.ls-slot-board').waitFor({state:'visible'});

 // ── 放视频：舞台切 video 布局（模板 video 布局位置），rice 藏起来 ──
 await context.request.post(`${origin}/__test/media-play`);
 await page.waitForTimeout(600);
 const videoMode = await page.evaluate(() => {
  const subtitle = document.querySelector('.ls-slot-subtitle'), rice = document.querySelector('.ls-slot-rice'), canvas = document.querySelector('.ls-canvas');
  return { subtitle: subtitle?.getAttribute('style'), riceHidden: rice?.classList.contains('ls-hidden'), mode: canvas?.className.match(/ls-mode-(\w+)/)?.[1] };
 });
 assert.equal(videoMode.mode, 'video', 'stage switches to video layout on media play');
 assert.match(videoMode.subtitle ?? '', /left: 490px/);
 assert.match(videoMode.subtitle ?? '', /top: 786px/);
 assert.equal(videoMode.riceHidden, true);
 await context.request.post(`${origin}/__test/media-stop`);
 await page.locator('.ls-slot-board').waitFor({state:'visible'});
 console.log(JSON.stringify({ok:true, design:{pcEnabled:design.layout.pcEnabled, gameChatKey, board:design.layout.widgets.board}, observed:info, gameChatLeft, urlGame, videoMode}, null, 2));
 await context.close();
} finally { await browser.close(); }
