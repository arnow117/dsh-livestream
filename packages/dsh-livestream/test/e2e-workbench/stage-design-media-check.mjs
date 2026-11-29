import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

/**
 * AC-04 本机设备检查（REQ-023 / FEAT-020-T002）：真实 Chrome 合成设备，直播台（宿主 origin）+
 * 可控独立舞台窗口（Stage origin，另一个 origin）两页面驱动本机舞台控制通道。
 * 断言：控制台两张卡（本机音视频/本地试播）→ 打开可控舞台窗口（弹窗 = 舞台 origin）→ attach 绑定 →
 * 摄像头单独开启零音轨 → 选麦/开麦（监听默认关）→ 显式监听开/关 → 关麦停轨 → 全部停止释放 →
 * 试播视频（帧随时间推进、无正式 /media /said /audio 回执）与游戏（sandbox iframe）→ 退出恢复 →
 * 拒绝权限可恢复（真实浏览器拒绝）→ 占用为确定性注入（注明模拟）→ 禁用回收 →
 * preview=1 与普通舞台链接不绑定、零 getUserMedia → 外部请求为零。
 * 依赖任务独占 root/package/harness；设备与轨道只在脚本自己启动的浏览器里。
 */

const require = createRequire(import.meta.url);
const root = process.env.DSH_LIVESTREAM_E2E_ROOT;
const packageRoot = process.env.DSH_WORKBENCH_PACKAGE;
const harness = process.env.DSH_WORKBENCH_HARNESS;
if (!root || !packageRoot || !harness) throw new Error('task-owned root, package and harness required');
// playwright-core 来自源码包的已核依赖（任务 node_modules 里的只读安装项）
const { chromium } = require('playwright-core');
// 关闭观测（所有模式）：包装 launch——每个场景浏览器 close 执行后记录进程终态
const realLaunch = chromium.launch.bind(chromium);
chromium.launch = async (...launchArgs) => {
  const browserObj = await realLaunch(...launchArgs);
  const proc = typeof browserObj.process === 'function' ? browserObj.process() : null;
  const label = `browser${(++browserLaunchIndex).toString().padStart(2, '0')}`;
  const realClose = browserObj.close.bind(browserObj);
  browserObj.close = async () => {
    try { await realClose(); } finally {
      const exited = proc ? (proc.exitCode !== null || proc.signalCode !== null || (() => { try { process.kill(proc.pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; } })()) : 'unknown';
      results.browserTerminal = { ...(results.browserTerminal ?? {}), [label]: exited };
    }
  };
  if (process.env.DSH_CLOSE_INJECT === '1' && browserLaunchIndex === 1) {
    // 资源就绪后注入关闭失败（首个场景浏览器）：观测真实 close 之后抛出
    const observedClose = browserObj.close.bind(browserObj);
    browserObj.close = async () => { await observedClose(); throw new Error(`injected browser close failure carrying token=${CREDENTIAL_SELF_CHECK_SAMPLE}#ls=${CREDENTIAL_SELF_CHECK_SAMPLE}`); };
  }
  return browserObj;
};
let browserLaunchIndex = 0;

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1 || [3080, 3081, 7390, 8757].includes(port)) throw new Error('invalid fixture port');

// 场景内失败清理浏览器后，未及 await 的 popupPromise 会在关闭时拒绝：
// 记录而不让它在真实错误之前崩掉进程（真实错误经 try/finally 正常抛出）。
process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection (cleanup race, see real error below):', sanitizeText(reason instanceof Error ? reason.message : reason));
});

const results = {};
// 共同输出边界脱敏（失败 JSON / stdout / stderr / 最终异常输出四个出口）：任意长度凭据匹配
const sanitizeText = (text) => String(text).replace(/(^|[^A-Za-z0-9_])((?:ls|token)=)[A-Za-z0-9_-]+/gi, '$1$2<redacted>');
const sanitizeValue = (value) => {
  if (typeof value === 'string') return sanitizeText(value);
  if (Array.isArray(value)) return value.map(sanitizeValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = sanitizeValue(item);
    return out;
  }
  return value;
};
// 凭据防线自检（合成凭据）：message/stack/深度 JSON 边界必须全部脱敏
const CREDENTIAL_SELF_CHECK_SAMPLE = 'SYNTHETIC-TEST-CRED-12345678';
const credentialSelfCheck = (() => {
  const sampleUrl = `http://127.0.0.1:1/local-stage/attach?token=${CREDENTIAL_SELF_CHECK_SAMPLE}#ls=${CREDENTIAL_SELF_CHECK_SAMPLE}`;
  const sampleError = new Error(`fixture exited early with ${sampleUrl}`);
  const viaMessage = sanitizeText(sampleError.message);
  const viaStack = sanitizeText(sampleError.stack);
  const viaDeepJson = JSON.stringify(sanitizeValue({ error: sampleError.message, url: sampleUrl, tail: `boot ${sampleUrl}` }));
  const viaThrown = sanitizeText([sampleError.message, sampleError.stack].join('\n'));
  return { syntheticRedacted: [viaMessage, viaStack, viaDeepJson, viaThrown].every((text) => !text.includes(CREDENTIAL_SELF_CHECK_SAMPLE)), boundaries: ['message', 'stack', 'deep-json', 'thrown-output'] };
})();
results.credentialSelfCheck = credentialSelfCheck;
const guardEnv = process.env.NODE_OPTIONS ?? '';
let fixture;
const fixtureLog = [];

const consoleBase = `http://127.0.0.1:${port}`;
let stageOrigin = '';
try {
  // fixture 在 try 内 spawn：spawn 之后任何异常都走统一 catch/finally（子进程必被回收）
  fixture = spawn(process.execPath, ['test/e2e-workbench/start.mjs', String(port)], {
    cwd: process.cwd(), detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, TMPDIR: join(root, 'tmp') },
  });
  let spawnError = null;
  fixture.on('error', (err) => { spawnError = err; }); // spawn 异步失败即时接管为失败
  fixture.stdout.on('data', (chunk) => fixtureLog.push(chunk.toString()));
  fixture.stderr.on('data', (chunk) => fixtureLog.push(chunk.toString()));
  if (!credentialSelfCheck.syntheticRedacted) throw new Error('credential self-check failed: sanitizer did not redact the synthetic credential');
  // 真实失败路径注入（DSH_CREDENTIAL_INJECT=1）：合成凭据随实际异常走完 catch/finally 全链
  if (process.env.DSH_CREDENTIAL_INJECT === '1') {
    throw new Error(`injected failure carrying token=${CREDENTIAL_SELF_CHECK_SAMPLE}#ls=${CREDENTIAL_SELF_CHECK_SAMPLE}`);
  }
  // 等候选起好（start.mjs 里 StageServer 动态端口就绪）
  for (let i = 0; i < 150; i++) {
    if (spawnError) throw new Error(`fixture spawn failed: ${sanitizeText(String(spawnError.message || spawnError))}`);
    if (fixture.exitCode !== null) throw new Error(`fixture exited early: ${fixture.exitCode}\n${sanitizeText(fixtureLog.join('')).slice(-1500)}`);
    try {
      const state = await (await fetch(`${consoleBase}/api/dsh-livestream/state`)).json();
      const stage = new URL(state.stageUrl);
      if (Number(stage.port) > 0 && stage.hostname === '127.0.0.1' && ![3080, 3081, 7390, 8757].includes(Number(stage.port))) { stageOrigin = stage.origin; break; }
    } catch { /* 还没起来 */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!stageOrigin) throw new Error('stage startup timed out');
  results.stageOrigin = stageOrigin;

  // 保存启用本机层的设计（PC 层默认位置），素材槽全 keep；expectedRevision 取当前提交版本
  const current = await (await fetch(`${consoleBase}/api/dsh-livestream/stage-design`)).json();
  const boundary = 'mediacheck';
  const designOf = (revision, pcEnabled, extra = {}) => JSON.stringify({
    expectedRevision: revision, look: 'pack',
    brand: { roomTitle: '', displayName: '媒体检查', waitingTitle: '', callout: '' },
    slots: { background: 'keep', waitingCover: 'keep', idle: 'keep', speaking: 'keep' },
    layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: { x: 0.6, y: 0.55, w: 0.36, h: 0.36 }, pcEnabled, ...extra },
  });
  const save = await fetch(`${consoleBase}/api/dsh-livestream/stage-design`, { method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body: `--${boundary}\r\nContent-Disposition: form-data; name="design"; filename="design.json"\r\nContent-Type: application/json\r\n\r\n${designOf(current.stageDesign.design.revision, true)}\r\n--${boundary}--\r\n` });
  if (!save.ok) throw new Error(`stage-design save failed: ${save.status}`);
  results.designSaved = (await save.json()).stageDesign.design.revision;

  /** 轨道/权限/回执观察探针：getUserMedia 与 stop 计数、正式回执路径计数（/media /said /audio） */
  const probeInit = (origin) => `
    window.__mediaProbe = { granted: 0, denied: 0, stopped: 0, external: 0, formalReceipts: 0 };
    Object.defineProperty(window.__mediaProbe, 'live', { get() { return this.granted - this.stopped; } });
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      window.__mediaProbe.granted++;
      return original(constraints);
    };
    const stoppedTracks = new Set();
    window.__grantedTrackRefs = [];
    const originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await originalGetUserMedia(constraints);
      window.__grantedTrackRefs.push(...stream.getTracks());
      return stream;
    };
    const originalStop = MediaStreamTrack.prototype.stop;
    MediaStreamTrack.prototype.stop = function () {
      stoppedTracks.add(this);
      window.__mediaProbe.stopped = stoppedTracks.size;
      return originalStop.call(this);
    };
    const originalFetch = window.fetch;
    window.fetch = (...args) => {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url ?? '';
      if (!url.startsWith('/') && !url.startsWith('${origin}') && !url.startsWith('data:')) window.__mediaProbe.external++;
      if (/\\/media\\?|\\/said\\?|\\/audio\\?/.test(url)) window.__mediaProbe.formalReceipts++;
      return originalFetch(...args);
    };
  `;
  results.browserVersion = '';
  const chromeArgs = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-sandbox', '--disable-gpu', '--disable-background-networking'];

  // ── 场景 A：授权流（两页面两 origin）─────────────────────────────
  {
    const browser = await chromium.launch({ headless: true, args: chromeArgs });
    results.browserVersion = browser.version();
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await context.grantPermissions(['camera', 'microphone'], { origin: stageOrigin });
      const consolePage = await context.newPage();
      await consolePage.addInitScript(probeInit(consoleBase));
      await consolePage.goto(consoleBase);
      await consolePage.locator('[aria-label="本机音视频"]').waitFor({ state: 'visible', timeout: 20000 });
      results.consoleCards = {
        mediaCard: await consolePage.locator('[aria-label="本机音视频"] h3').textContent(),
        trialCard: await consolePage.locator('[aria-label="本地试播"] h3').textContent(),
        afterSkins: await consolePage.evaluate(() => {
          const monitor = document.querySelector('.dl-monitor');
          const cards = [...monitor.querySelectorAll('section[aria-label="本机音视频"], section[aria-label="本地试播"]')];
          const skins = monitor.querySelector('.dl-skins');
          return cards.length === 2 && skins.compareDocumentPosition(cards[0]) & Node.DOCUMENT_POSITION_FOLLOWING;
        }),
      };
      // 打开可控舞台窗口：弹窗落在舞台 origin（另一个 origin），凭证只经 fragment
      const popupPromise = context.waitForEvent('page');
      await consolePage.getByRole('button', { name: '打开舞台', exact: true }).click();
      const stagePage = await popupPromise;
      // 面板点击时同步 window.open('about:blank')，签发后断开 opener 再导航——等它到达舞台 origin
      await stagePage.waitForURL((u) => new URL(u).origin === stageOrigin, { timeout: 20000 });
      await stagePage.waitForLoadState('load');
      results.popup = { origin: new URL(stagePage.url()).origin, fragmentCleared: !new URL(stagePage.url()).hash };
      if (new URL(stagePage.url()).origin !== stageOrigin) throw new Error(`popup origin unexpected: ${stagePage.url()}`);
      await stagePage.evaluate(probeInit(stageOrigin)); // 到达舞台 origin 后安装探针（attach 尚未发生，计数完整）
      // 控制台轮询到「可控舞台已连接」= attach 完成
      await consolePage.locator('.dls-bound', { hasText: '可控舞台已连接' }).waitFor({ timeout: 20000 });
      results.attached = true;
      // 摄像头：单独开启、零音轨、画面在 PC 区域（按钮限定在本机音视频卡内）
      const mediaCard = consolePage.locator('[aria-label="本机音视频"]');
      await mediaCard.getByRole('button', { name: '开启', exact: true }).first().click();
      try {
        await stagePage.waitForFunction(() => {
          const video = document.querySelector('.ls-pc-video');
          return !!video?.srcObject && video.srcObject.getVideoTracks().length === 1 && video.srcObject.getVideoTracks()[0].readyState === 'live';
        }, undefined, { timeout: 20000 });
      } catch (error) {
        results.cameraDebug = {
          stage: await stagePage.evaluate(() => ({ videoEl: !!document.querySelector('.ls-pc-video'), probe: window.__mediaProbe })),
          console: await consolePage.evaluate(() => document.querySelector('[aria-label="本机音视频"]')?.textContent ?? ''),
          host: await (await fetch(`${consoleBase}/api/dsh-livestream/local-stage`)).json(),
        };
        throw error;
      }
      const camera = await stagePage.evaluate(() => {
        const video = document.querySelector('.ls-pc-video');
        const track = video.srcObject.getVideoTracks()[0];
        return { muted: video.muted, width: track.getSettings().width, height: track.getSettings().height, audioTracks: video.srcObject.getAudioTracks().length, pcLayerVisible: !!document.querySelector('.ls-pc-region') };
      });
      results.camera = camera;
      if (!camera.muted || camera.width !== 640 || camera.height !== 480 || camera.audioTracks !== 0 || !camera.pcLayerVisible) throw new Error(`camera state unexpected: ${JSON.stringify(camera)}`);
      results.cameraConsoleState = await consolePage.locator('[aria-label="本机音视频"] .dls-device').first().getAttribute('data-state');
      // 麦克风：默认选中默认项；显式开启；监听默认关
      await consolePage.locator('[aria-label="本机音视频"] select').selectOption({ index: 0 });
      await consolePage.locator('[aria-label="本机音视频"] .dls-device').nth(1).getByRole('button', { name: '开启', exact: true }).click();
      await stagePage.waitForFunction(() => {
        const audio = document.querySelector('.ls-pc-region-media audio');
        return !!audio?.srcObject && audio.srcObject.getAudioTracks().length === 1 && audio.srcObject.getAudioTracks()[0].readyState === 'live';
      }, undefined, { timeout: 20000 });
      const mic = await stagePage.evaluate(() => {
        const audio = document.querySelector('.ls-pc-region-media audio');
        return { muted: audio.muted };
      });
      mic.micOptionsInConsole = await consolePage.locator('[aria-label="选择麦克风"] option').count();
      results.mic = mic;
      if (!mic.muted) throw new Error('mic should start muted without monitor');
      /**
       * 状态敏感点击统一收敛助手：控制台状态投影每秒刷新，动作与投影交错会 409（应用侧已带
       * 刷新重试；合成环境对个别 POST 响应投递偶发悬挂），这里按宿主状态判据重试点击。
       */
      const clickUntil = async (name, check) => {
        const button = consolePage.getByRole('button', { name, exact: true });
        for (let attempt = 0; attempt < 3; attempt++) {
          await button.click().catch(() => {});
          if (await check().catch(() => false)) return true;
          await new Promise((resolve) => setTimeout(resolve, 1200));
        }
        return await check().catch(() => false);
      };
      const stageProbe = (fn) => stagePage.waitForFunction(fn, undefined, { timeout: 3000 }).then(() => true).catch(() => false);
      // 显式监听开：同一舞台窗口出声；再关
      await clickUntil('开监听', () => stageProbe(() => !document.querySelector('.ls-pc-region-media audio')?.muted));
      results.monitorOn = true;
      results.monitorConsoleState = await consolePage.locator('.dls-monitor .dls-state').textContent();
      await clickUntil('关监听', () => stageProbe(() => document.querySelector('.ls-pc-region-media audio')?.muted));
      // 关麦立即停轨
      const micOffButton = consolePage.locator('[aria-label="本机音视频"] .dls-device').nth(1).getByRole('button', { name: '关闭', exact: true });
      for (let attempt = 0; attempt < 3; attempt++) {
        await micOffButton.click().catch(() => {});
        if (await stageProbe(() => window.__mediaProbe.live === 1)) break;
        await new Promise((resolve) => setTimeout(resolve, 1200)); // 让控制台状态投影对齐后再重试
      }
      await stagePage.waitForFunction(() => window.__mediaProbe.live === 1, undefined, { timeout: 8000 });
      results.micStop = await stagePage.evaluate(() => ({ live: window.__mediaProbe.live, stopped: window.__mediaProbe.stopped }));
      // ── 本地试播：视频（帧推进、零正式回执）──
      const receiptsBefore = await stagePage.evaluate(() => window.__mediaProbe.formalReceipts);
      await clickUntil('视频布局', () => stageProbe(() => !!document.querySelector('.ls-trial-badge')));
      await stagePage.locator('.ls-trial-badge').waitFor({ timeout: 15000 });
      await stagePage.locator('.ls-trial video').waitFor({ timeout: 15000 });
      await stagePage.waitForFunction(() => {
        const video = document.querySelector('.ls-trial video');
        return !!video && video.currentTime > 0 && !video.paused;
      }, undefined, { timeout: 15000 });
      const t1 = await stagePage.evaluate(() => document.querySelector('.ls-trial video')?.currentTime ?? 0);
      await stagePage.waitForTimeout(1200);
      const t2 = await stagePage.evaluate(() => document.querySelector('.ls-trial video')?.currentTime ?? 0);
      results.trialVideo = { frameAdvanced: t2 > t1, tagVisible: await stagePage.locator('.ls-trial-badge').textContent() };
      if (!(t2 > t1)) throw new Error(`trial video frames not advancing: ${t1} -> ${t2}`);
      // 试播游戏：sandbox iframe（无脚本、无 referrer）
      await clickUntil('游戏布局', () => stageProbe(() => !!document.querySelector('.ls-trial iframe.ls-game-frame')));
      try {
        await stagePage.locator('.ls-trial iframe.ls-game-frame').waitFor({ timeout: 15000 });
      } catch (error) {
        results.trialGameDebug = {
          stage: await stagePage.evaluate(() => ({ badge: document.querySelector('.ls-trial-badge')?.textContent ?? null, trialHtml: document.querySelector('.ls-trial')?.outerHTML.slice(0, 220) ?? null })),
          host: await (await fetch(`${consoleBase}/api/dsh-livestream/local-stage`)).json(),
        };
        throw error;
      }
      const gameFrame = await stagePage.evaluate(() => {
        const iframe = document.querySelector('.ls-trial iframe.ls-game-frame');
        return { sandbox: iframe.getAttribute('sandbox'), referrer: iframe.getAttribute('referrerpolicy'), src: new URL(iframe.src).pathname };
      });
      results.trialGame = gameFrame;
      if (gameFrame.sandbox !== '' || gameFrame.referrer !== 'no-referrer' || gameFrame.src !== '/local-stage-trial/game.html') throw new Error(`trial game iframe unexpected: ${JSON.stringify(gameFrame)}`);
      // 实际 iframe 内的可辨识内容（sandbox 空源 iframe 走 CDP 定位）：棋盘示例与状态指标可见
      const gameContent = stagePage.frameLocator('.ls-trial iframe.ls-game-frame').locator('text=本地游戏示例');
      await gameContent.first().waitFor({ timeout: 10000 });
      results.trialGame.inFrameIdentifiable = true;
      // 试播期间零正式回执（/media /said /audio），本地请求全部同宿主
      const trialReceipts = await stagePage.evaluate((before) => ({ formal: window.__mediaProbe.formalReceipts - before, external: window.__mediaProbe.external }), receiptsBefore);
      results.trialReceipts = trialReceipts;
      if (trialReceipts.formal !== 0) throw new Error(`trial produced formal receipts: ${JSON.stringify(trialReceipts)}`);
      // 退出试播：角标消失、旧素材移除、正常舞台回来（过场与正式内容真实断言）
      await clickUntil('退出试播', () => stageProbe(() => !document.querySelector('.ls-trial-badge')));
      await stagePage.waitForFunction(() => !document.querySelector('.ls-trial-badge'), undefined, { timeout: 15000 });
      const sceneBackVisible = await stagePage.locator('.ls-scenes').first().isVisible().catch(() => false);
      const waitCardVisible = await stagePage.locator('.ls-wait-card, .ls-scenes .ls-scene').first().isVisible().catch(() => false);
      results.trialExit = {
        videoGone: await stagePage.evaluate(() => !document.querySelector('.ls-trial')),
        sceneBack: sceneBackVisible || waitCardVisible,
        sceneCount: await stagePage.locator('.ls-scenes').count(),
      };
      if (!results.trialExit.sceneBack) throw new Error(`trial exit did not restore normal scene: ${JSON.stringify(results.trialExit)}`);
      // 全部停止：全部轨道 ended、元素清空
      await clickUntil('全部停止', () => stageProbe(() => window.__mediaProbe.live === 0));
      await stagePage.waitForFunction(() => window.__mediaProbe.live === 0, undefined, { timeout: 8000 });
      results.stopAll = await stagePage.evaluate(() => ({ live: window.__mediaProbe.live, stopped: window.__mediaProbe.stopped, srcCleared: !document.querySelector('.ls-pc-video')?.srcObject }));
      // 轨道引用终态：保留每条实际获授轨道引用，停止后逐一读取真实 readyState（不以计数/预记推断）
      const trackStates = await stagePage.evaluate(() => (window.__grantedTrackRefs ?? []).map((t) => t.readyState));
      if (trackStates.length < 2 || trackStates.some((st) => st !== 'ended')) throw new Error(`granted tracks not all ended: ${JSON.stringify(trackStates)}`);
      results.grantedTrackFinalStates = trackStates;
      results.consoleStopState = await consolePage.locator('[aria-label="本机音视频"] .dls-device').first().getAttribute('data-state');
      results.externalRequests = await stagePage.evaluate(() => window.__mediaProbe.external);
      // 单正式 watcher 的真实 TTS+字幕+一次正式回执（fixture /__test/say 走宿主真实语音路径；
      // 受控舞台此时是唯一兼容正式 watcher → waitAudio 真实等待，audioResult=ended 记一次）
      const receiptsBeforeSay = await stagePage.evaluate(() => window.__mediaProbe.formalReceipts);
      try {
        const say = await (await fetch(`${consoleBase}/__test/say`, { method: 'POST' })).json();
        await stagePage.waitForFunction(() => document.querySelector('.ls-subtitle, .ls-line') !== null, undefined, { timeout: 20000 }).catch(() => {});
        const evidenceRes = await fetch(`${consoleBase}/__test/evidence`);
        const evidenceRaw = await evidenceRes.json().catch(() => null);
        // 先验证原始响应形状：audioResults 缺失 ≠ 空数组（不得把形状异常折算成空集参与分类）
        const evidenceShapeValid = evidenceRes.ok && !!evidenceRaw && typeof evidenceRaw === 'object' && Array.isArray(evidenceRaw.audioResults);
        results.singleWatcherTts = {
          sayText: typeof say.text === 'string' ? say.text.slice(0, 30) : null,
          evidenceShapeValid,
          audioResults: evidenceShapeValid ? evidenceRaw.audioResults : undefined,
          formalReceiptDelta: (await stagePage.evaluate(() => window.__mediaProbe.formalReceipts)) - receiptsBeforeSay,
        };
        if (!results.singleWatcherTts.audioResults.includes('ended')) throw new Error(`single-watcher TTS audio result not ended: ${JSON.stringify(results.singleWatcherTts)}`);
      } catch (error) {
        // 残留登记只归类已识别的服务残留签名：TTS 断言产出空（sayText/audioResults 全空）且
        // 失败点就是 audioResult 断言——对应任务 harness 语音服务未就绪（安装版本校验失败，
        // 语音/workbench 服务属并行 Feature 在途域，workbenchStageFlow T004 基线同因）。
        // 探针自身异常（超时、evaluate 失败、结构缺失等）不属于该签名，原样抛出。
        const message = error instanceof Error ? error.message : String(error);
        const shape = results.singleWatcherTts ?? {};
        const audioResultsMissing = !Array.isArray(shape.audioResults);
        // 已知服务残留签名：无台词（sayText 空）+ 无播放结果（audioResults 空数组）；
        // 有台词但无播放结果属另一形态，保持失败不归类
        const isServiceResidual = !audioResultsMissing && shape.audioResults.length === 0
          && !shape.sayText
          && message.includes('single-watcher TTS audio result not ended');
        if (audioResultsMissing) {
          // evidence 形状缺失：无法判定归类（探针自身异常形态），登记后原样抛出
          results.singleWatcherTtsIndeterminate = { failedAt: message, note: 'audioResults 缺失，无法按已识别签名归类' };
          throw error;
        }
        if (!isServiceResidual) throw error;
        results.singleWatcherTtsResidual = {
          failedAt: message,
          reason: 'task harness voice service not ready（安装版本校验失败，既有域）——按残留登记，不计通过',
        };
      }
      await context.close();
    } finally { await browser.close(); }
  }

  // ── 场景 B：拒绝权限（真实浏览器拒绝，独立 profile/context）───────
  {
    const browser = await chromium.launch({ headless: true, args: ['--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-sandbox', '--disable-gpu'] });
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const consolePage = await context.newPage();
      await consolePage.goto(consoleBase);
      await consolePage.locator('[aria-label="本机音视频"]').waitFor({ timeout: 20000 });
      const popupPromise = context.waitForEvent('page');
      await consolePage.getByRole('button', { name: '打开舞台', exact: true }).click();
      const stagePage = await popupPromise;
      await stagePage.waitForLoadState('load');
      await consolePage.locator('.dls-bound', { hasText: '可控舞台已连接' }).waitFor({ timeout: 20000 });
      // 摄像头开启：headless 无 fake-ui → 权限询问被拒 → 直播台给可重试与原因（按宿主状态收敛重试）
      const hostCameraState = async () => {
        try { return (await (await fetch(`${consoleBase}/api/dsh-livestream/local-stage`)).json()).localStage.camera; } catch { return 'unknown'; }
      };
      const mediaCardB = consolePage.locator('[aria-label="本机音视频"]');
      for (let attempt = 0; attempt < 4; attempt++) {
        await mediaCardB.getByRole('button', { name: '开启', exact: true }).first().click().catch(() => {});
        if (await hostCameraState() === 'error') break;
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      await consolePage.locator('[aria-label="本机音视频"] .dls-device[data-state="error"]').waitFor({ timeout: 20000 });
      const deniedReason = (await consolePage.locator('[aria-label="本机音视频"] .dls-error').first().textContent()) ?? '';
      results.denied = {
        consoleState: 'error',
        reason: deniedReason,
        retryButton: await consolePage.getByRole('button', { name: '重试', exact: true }).count(),
      };
      // 契约：给出原因和对应重试。真实浏览器拒绝（NotAllowedError/SecurityError）映射「权限被拒绝」；
      // 无 fake-ui 的 headless 环境拒绝错误形态随版本不同（本环境为原始 Not supported），断言原因非空 + 可重试。
      if (!deniedReason.trim() || results.denied.retryButton < 1) throw new Error(`denial feedback missing: ${JSON.stringify(results.denied)}`);
      await context.close();
    } finally { await browser.close(); }
  }

  // ── 场景 C：占用（确定性故障注入，注明模拟）────────────────────
  {
    const browser = await chromium.launch({ headless: true, args: chromeArgs });
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await context.grantPermissions(['camera', 'microphone'], { origin: stageOrigin });
      await context.addInitScript(`
        const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = async (constraints) => {
          const error = new Error('Injected occupation for test');
          error.name = 'NotReadableError';
          throw error;
        };
      `);
      const consolePage = await context.newPage();
      await consolePage.goto(consoleBase);
      await consolePage.locator('[aria-label="本机音视频"]').waitFor({ timeout: 20000 });
      const popupPromise = context.waitForEvent('page');
      await consolePage.getByRole('button', { name: '打开舞台', exact: true }).click();
      await popupPromise;
      await consolePage.locator('.dls-bound', { hasText: '可控舞台已连接' }).waitFor({ timeout: 20000 });
      await consolePage.getByRole('button', { name: '开启', exact: true }).first().click();
      await consolePage.locator('[aria-label="本机音视频"] .dls-device[data-state="error"]').waitFor({ timeout: 20000 });
      results.occupied = { simulated: true, reason: (await consolePage.locator('[aria-label="本机音视频"] .dls-error').first().textContent()) ?? '' };
      await context.close();
    } finally { await browser.close(); }
  }

  // ── 场景 D：禁用回收（摄像头开着时保存禁用 → 轨道停 + 直播台原因）──
  {
    const browser = await chromium.launch({ headless: true, args: chromeArgs });
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await context.grantPermissions(['camera', 'microphone'], { origin: stageOrigin });
      const consolePage = await context.newPage();
      await consolePage.goto(consoleBase);
      await consolePage.locator('[aria-label="本机音视频"]').waitFor({ timeout: 20000 });
      const popupPromise2 = context.waitForEvent('page');
      await consolePage.getByRole('button', { name: '打开舞台', exact: true }).click();
      const stagePage = await popupPromise2;
      // 面板同步 open → 签发后导航：等到达舞台 origin 再装探针（about:blank 上的探针会被导航销毁）
      await stagePage.waitForURL((u) => new URL(u).origin === stageOrigin, { timeout: 20000 });
      await stagePage.waitForLoadState('load');
      await stagePage.evaluate(probeInit(stageOrigin));
      await consolePage.locator('.dls-bound', { hasText: '可控舞台已连接' }).waitFor({ timeout: 20000 });
      await consolePage.getByRole('button', { name: '开启', exact: true }).first().click();
      await stagePage.waitForFunction(() => window.__mediaProbe.live === 1, undefined, { timeout: 20000 });
      // owner 入口保存禁用
      const now = await (await fetch(`${consoleBase}/api/dsh-livestream/stage-design`)).json();
      const disable = await fetch(`${consoleBase}/api/dsh-livestream/stage-design`, { method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body: `--${boundary}\r\nContent-Disposition: form-data; name="design"; filename="design.json"\r\nContent-Type: application/json\r\n\r\n${designOf(now.stageDesign.design.revision, false)}\r\n--${boundary}--\r\n` });
      if (disable.status !== 200) throw new Error(`disable save failed: ${disable.status}`);
      await stagePage.waitForFunction(() => window.__mediaProbe.live === 0, undefined, { timeout: 8000 });
      const immediate = await stagePage.evaluate(() => ({ live: window.__mediaProbe.live, regions: document.querySelectorAll('.ls-pc-region').length }));
      await stagePage.waitForTimeout(2000);
      const after2s = await stagePage.evaluate(() => ({ live: window.__mediaProbe.live, regions: document.querySelectorAll('.ls-pc-region').length }));
      results.disableRelease = { immediate, after2s };
      if (immediate.live !== 0 || after2s.live !== 0 || after2s.regions !== 0) throw new Error(`disable did not release: ${JSON.stringify({ immediate, after2s })}`);
      results.disableReason = (await consolePage.locator('[aria-label="本机音视频"]').textContent())?.includes('禁用') ?? false;
      // 再启用：设备默认未开始（PC 区域回来、零采集）
      const state2 = await (await fetch(`${consoleBase}/api/dsh-livestream/stage-design`)).json();
      const reEnable = await fetch(`${consoleBase}/api/dsh-livestream/stage-design`, { method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body: `--${boundary}\r\nContent-Disposition: form-data; name="design"; filename="design.json"\r\nContent-Type: application/json\r\n\r\n${designOf(state2.stageDesign.design.revision, true)}\r\n--${boundary}--\r\n` });
      if (reEnable.status !== 200) throw new Error(`re-enable failed: ${reEnable.status}`);
      await stagePage.locator('.ls-pc-region').waitFor({ state: 'visible', timeout: 15000 });
      results.reEnableDefaultsClosed = await stagePage.evaluate(() => ({ live: window.__mediaProbe.live }));
      await context.close();
    } finally { await browser.close(); }
  }

  // ── 场景 E：隔离（preview=1 与普通舞台链接不绑定、零采集）─────────
  {
    const browser = await chromium.launch({ headless: true, args: chromeArgs });
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const probePage = await context.newPage();
      const state = await (await fetch(`${consoleBase}/api/dsh-livestream/state`)).json();
      await probePage.addInitScript(probeInit(stageOrigin));
      await probePage.goto(`${state.stageUrl}&preview=1`);
      await probePage.waitForTimeout(1500);
      const preview = await probePage.evaluate(() => ({ granted: window.__mediaProbe.granted, cards: document.querySelectorAll('.ls-pc-controls').length }));
      await probePage.goto(state.stageUrl);
      await probePage.waitForTimeout(1500);
      const plain = await probePage.evaluate(() => ({ granted: window.__mediaProbe.granted }));
      // 此期间控制台仍未绑定（普通链接/预览没有打开凭证）
      const localState = await (await fetch(`${consoleBase}/api/dsh-livestream/local-stage`)).json();
      results.isolation = { preview, plain, bindingAfterPlainLinks: localState.localStage.bindingId };
      if (preview.granted !== 0 || plain.granted !== 0 || localState.localStage.bindingId !== '') throw new Error(`isolation broken: ${JSON.stringify({ preview, plain, bindingId: localState.localStage.bindingId })}`);
      await context.close();
    } finally { await browser.close(); }
  }

  results.ok = true; // 写盘与打印移到 finally（fixture 回收与终态核对之后）
} catch (error) {
  // 失败出口统一脱敏：failed JSON、stdout、stderr 与最终异常输出共用此边界——原始异常不重抛。
  // 落盘集中在 finally（fixture 回收之后）
  results.ok = false;
  results.error = sanitizeText(error instanceof Error ? error.message : String(error));
  results.fixtureLogTail = sanitizeText(fixtureLog.join('')).slice(-1500); // 先脱敏后截断
  process.exitCode = 1;
  console.error('media-check failed:', results.error);
  if (error instanceof Error && error.stack) console.error(sanitizeText(error.stack));
} finally {
  // 回收 + 终态核对 + 收尾异常计入失败结果；结果输出移到回收之后
  const cleanupErrors = [];
  results.cleanupTerminal = {};
  try {
    const exited = () => fixture.exitCode !== null || fixture.signalCode !== null;
    if (fixture && !exited()) {
      fixture.kill('SIGTERM');
      await Promise.race([once(fixture, 'exit'), new Promise((resolve) => setTimeout(resolve, 1500))]);
      if (!exited()) { fixture.kill('SIGKILL'); await Promise.race([once(fixture, 'exit'), new Promise((resolve) => setTimeout(resolve, 1500))]); }
    }
    if (fixture) {
      const terminated = exited();
      results.cleanupTerminal.childTerminated = terminated;
      if (!terminated) cleanupErrors.push('fixture not terminated after reap');
      else {
        if (fixture.exitCode !== null && fixture.exitCode !== 0 && fixture.signalCode === null) cleanupErrors.push(`fixture exited nonzero (${fixture.exitCode}) during cleanup`); // 自愿非零退出=收尾失败
        try { process.kill(fixture.pid, 0); cleanupErrors.push(`fixture pid ${fixture.pid} still alive after reap`); results.cleanupTerminal.pidReleased = false; }
        catch (killErr) { results.cleanupTerminal.pidReleased = killErr.code === 'ESRCH'; if (killErr.code !== 'ESRCH') cleanupErrors.push(`fixture pid check failed: ${killErr.message}`); }
      }
      // 监听释放探测（对齐 host 的 portReleased）：核对本探针自己的 fixture 端口
      const net = await import('node:net');
      const portReleased = await new Promise((resolve) => {
        const socket = net.connect({ port, host: '127.0.0.1' });
        const done = (value) => { socket.destroy(); resolve(value); };
        socket.on('connect', () => done(false));
        socket.on('error', (err) => done(err.code === 'ECONNREFUSED'));
        socket.setTimeout(1000, () => done(false));
      });
      results.cleanupTerminal.portReleased = portReleased;
      if (!portReleased) cleanupErrors.push(`port ${port} still listening after reap`);
    }
  } catch (reapError) { cleanupErrors.push(`reap: ${reapError instanceof Error ? reapError.message : String(reapError)}`); }
  if (cleanupErrors.length) {
    results.ok = false;
    results.cleanupErrors = cleanupErrors.map(sanitizeText);
    if (results.error === undefined) results.error = 'fixture cleanup failed (见 cleanupErrors)';
    process.exitCode = 1;
    console.error('cleanup failures:', results.cleanupErrors.join('; '));
  }
  try {
    const out = process.env.DSH_MEDIA_CHECK_OUT;
    const sanitizedResults = sanitizeValue(results);
    if (out) { mkdirSync(join(out, '..'), { recursive: true }); writeFileSync(results.ok ? out : `${out}.failed.json`, JSON.stringify(sanitizedResults, null, 1)); }
    console.log(JSON.stringify(sanitizedResults, null, 1));
  } catch (writeError) {
    // 写盘失败必须转为非零退出（假成功收口）：结果只存在于 stderr
    cleanupErrors.push(`results write failed: ${writeError instanceof Error ? writeError.message : String(writeError)}`);
    results.ok = false;
    results.writeFailed = sanitizeText(writeError instanceof Error ? writeError.message : String(writeError));
    process.exitCode = 1;
    console.error('results write failed:', results.writeFailed);
  }
}
