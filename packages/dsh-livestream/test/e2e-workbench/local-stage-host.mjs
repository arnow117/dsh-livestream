import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

/**
 * FEAT-020-T002 真实宿主补证（REQ-023 / AC-04 / AC-06）：
 * 实际 Harness Web（任务独占安装与 DSH_HOME、stagePort=0 动态 loopback、真实 owner Gateway 登录入口）
 * 下记录两个不同 origin 的真实窗口（控制台 origin ≠ 舞台 origin）、owner 操作只从控制台发起、
 * 设备请求只发生在舞台窗口；并按契约断言反例：无认证 Gateway 拒绝、伪造回执、单次凭证失效、
 * 第二舞台 attach 409、preview/普通舞台不绑定；断外网冷启动窗口完成试播视频（帧推进）与
 * 游戏示例（可辨识内容）、退出恢复。零外部请求；窗口/进程归属明确并收尾。
 */

const require = createRequire(process.cwd() + '/package.json');
const { chromium } = require('playwright-core');
const root = process.env.DSH_LIVESTREAM_E2E_ROOT;
const harness = process.env.DSH_WORKBENCH_HARNESS;
if (!root || !harness) throw new Error('task-owned root and harness required');
const dsh = join(harness, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
const outDir = process.env.DSH_LOCAL_STAGE_HOST_OUT ?? join(root, 'local-stage-host');
const env = {
  ...process.env, HOME: join(root, 'install-home'), DSH_HOME: join(harness, '.dsh'), TMPDIR: join(root, 'tmp'),
  HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1',
  HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost',
};
let child;
let output = '';

let browser;
let url = null; // 宿主地址（try 内赋值；finally 终态核对端口释放用）
const results = { externalRequests: 0 };
// 共同输出边界脱敏：URL/文本进入 error、日志尾或 JSON 前剥查询串与 fragment（任意长度凭据匹配）。
// 覆盖失败 JSON、stdout、stderr、最终异常输出四个出口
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
// 凭据防线自检（合成凭据）：message/stack/深度 JSON 三条边界对合成凭据必须全部脱敏
const CREDENTIAL_SELF_CHECK_SAMPLE = 'SYNTHETIC-TEST-CRED-12345678';
// IIFE 包 try：宿主子进程已在本模块 spawn，模块求值期任何异常都会泄漏子进程——
// 自检异常按「防线不可用」返回，交由 try 内的统一失败出口收尾（含子进程清理）
const credentialSelfCheck = (() => {
  try {
    const sampleUrl = `http://127.0.0.1:1/local-stage/attach?token=${CREDENTIAL_SELF_CHECK_SAMPLE}#ls=${CREDENTIAL_SELF_CHECK_SAMPLE}`;
    const sampleError = new Error(`stage window origin invalid: ${sampleUrl}`);
    const viaMessage = sanitizeText(sampleError.message);
    const viaStack = sanitizeText(sampleError.stack);
    const viaDeepJson = JSON.stringify(sanitizeValue({ error: sampleError.message, url: sampleUrl, tail: `boot ${sampleUrl}` }));
    const viaThrown = sanitizeText([sampleError.message, sampleError.stack].join('\n'));
    const pass = [viaMessage, viaStack, viaDeepJson, viaThrown].every((text) => !text.includes(CREDENTIAL_SELF_CHECK_SAMPLE));
    return { syntheticRedacted: pass, boundaries: ['message', 'stack', 'deep-json', 'thrown-output'] };
  } catch (error) {
    return { syntheticRedacted: false, error: sanitizeText(error instanceof Error ? error.message : String(error)) };
  }
})();
results.credentialSelfCheck = credentialSelfCheck;
// 清理竞态的未处理拒绝不抢在真实错误之前崩掉进程（真实错误经 try/finally 正常抛出）
process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection (cleanup race):', sanitizeText(reason instanceof Error ? reason.message : reason));
});
try {
  // 宿主子进程在 try 内 spawn：spawn 之后任何异常都走统一 catch/finally（子进程必被回收）
  child = spawn(process.execPath, [dsh, 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'], { cwd: harness, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let spawnError = null;
  child.on('error', (err) => { spawnError = err; }); // spawn 异步失败（如 ENOENT）即时接管为失败
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  // 防线自检不过 = 脱敏边界本身不可用：走统一失败出口（失败 JSON + 脱敏 stderr + 非零退出码）
  if (!credentialSelfCheck.syntheticRedacted) throw new Error('credential self-check failed: sanitizer did not redact the synthetic credential');
  // 真实失败路径注入（DSH_CREDENTIAL_INJECT=1）：合成凭据随实际异常走完 catch/finally 全链，
  // 由调用方核验四出口（失败 JSON / stdout / stderr / 最终异常输出）与退出码
  if (process.env.DSH_CREDENTIAL_INJECT === '1') {
    throw new Error(`injected failure carrying token=${CREDENTIAL_SELF_CHECK_SAMPLE}#ls=${CREDENTIAL_SELF_CHECK_SAMPLE}`);
  }
  url = await new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const m = output.match(/(https?:\/\/127\.0\.0\.1:\d+\/?\?token=[^\s]+)/);
      if (spawnError) { clearInterval(timer); clearTimeout(timeout); reject(new Error(`host spawn failed: ${sanitizeText(String(spawnError.message || spawnError))}`)); }
      else if (m) { clearInterval(timer); clearTimeout(timeout); resolve(m[1]); }
      else if (child.exitCode !== null || child.signalCode !== null) { clearInterval(timer); clearTimeout(timeout); reject(new Error(`host exited before ready: ${sanitizeText(output).slice(-400)}`)); }
    }, 100);
    const timeout = setTimeout(() => { clearInterval(timer); reject(new Error('host startup timed out')); }, 60000);
  });
  const consoleOrigin = new URL(url).origin;
  assert.ok(!['3080', '3081', '7390', '8757'].includes(new URL(url).port));
  browser = await chromium.launch({ executablePath: process.env.DSH_TEST_HEADLESS, headless: true, args: ['--no-sandbox', '--use-mock-keychain', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--disable-gpu', '--proxy-server=direct://', '--proxy-bypass-list=*'] });
  // 关闭观测（所有模式）：包装真实 close——执行后记录浏览器进程终态（注入模式在其上再叠一层抛出）
  const realClose = browser.close.bind(browser);
  const browserProc = typeof browser.process === 'function' ? browser.process() : null;
  browser.close = async () => {
    try { await realClose(); } finally {
      const exited = browserProc ? (browserProc.exitCode !== null || browserProc.signalCode !== null || (() => { try { process.kill(browserProc.pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; } })()) : 'unknown';
      results.browserTerminal = { ...(results.browserTerminal ?? {}), closed: true, processExited: exited };
    }
  };
  if (process.env.DSH_CLOSE_INJECT === '1') {
    // 资源就绪后注入关闭失败：观测真实 close 之后抛出（合成凭据随真实路径走 catch/finally），
    // 用于核验收尾异常进入失败结果、退出码与终态核对
    const observedClose = browser.close.bind(browser);
    browser.close = async () => { await observedClose(); throw new Error(`injected browser close failure carrying token=${CREDENTIAL_SELF_CHECK_SAMPLE}#ls=${CREDENTIAL_SELF_CHECK_SAMPLE}`); };
  }
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });

  // 零外部请求：可变放行集合（宿主 API 需要真实会话：统一经控制台页内 fetch）。
  // 声明的 Stage origin 在弹窗前取到后精确加入——不按任意 loopback 端口放行
  const allowedOrigins = new Set([consoleOrigin]);
  const blockedRequests = [];
  const hostState = async () => {
    try { return await consolePage.evaluate(async () => (await (await fetch('/api/dsh-livestream/local-stage', { cache: 'no-store' })).json()).localStage); } catch { return null; }
  };
  await context.route(/^https?:/i, async (route) => {
    // 兼容宿主 playwright 分支的旧式方法 API（route.request() / request.url()）
    const rq = typeof route.request === 'function' ? route.request() : route.request;
    const u = typeof rq?.url === 'function' ? rq.url() : typeof rq?.url === 'string' ? rq.url : '';
    let requestOrigin = '';
    try { requestOrigin = new URL(u).origin; } catch { requestOrigin = ''; }
    if (allowedOrigins.has(requestOrigin)) await route.continue();
    else { blockedRequests.push({ origin: requestOrigin, url: String(u).slice(0, 90) }); await route.abort().catch(() => {}); }
  });
  const consolePage = await context.newPage();
  await consolePage.goto(url);
  if (process.env.DSH_LOCAL_STAGE_HOST_SHOT) await consolePage.screenshot({ path: join(process.env.DSH_LOCAL_STAGE_HOST_SHOT, 'host-boot.png'), fullPage: false }).catch(() => {});
  // 首次启动的引导页：能跳就跳（沿用既有 cold-host 的处理）
  const intro = consolePage.getByRole('button', { name: '继续', exact: true });
  await intro.waitFor({ timeout: 20000 }).then(() => intro.click()).catch(() => {});
  // 「开始使用」登录引导（延迟弹出）：Escape 关闭；不行就点右上角 ×
  const onboarding = consolePage.getByText('开始使用', { exact: true });
  if (await onboarding.waitFor({ timeout: 10000 }).then(() => true).catch(() => false)) {
    await consolePage.keyboard.press('Escape').catch(() => {});
    if (await onboarding.isVisible().catch(() => false)) {
      const close = consolePage.locator('[role="dialog"] button, form button').filter({ hasText: /×|关闭|取消/ }).first();
      await close.click({ timeout: 3000 }).catch(() => {});
    }
  }
  // 已在直播台（记住的 tab 状态）就不点侧栏；否则点「直播」进入
  const alreadyLive = await consolePage.locator('.dl-room').first().isVisible().catch(() => false);
  if (!alreadyLive) {
    const liveEntry = consolePage.getByText('直播', { exact: true }).first();
    await liveEntry.waitFor({ timeout: 45000 });
    await liveEntry.click({ timeout: 5000 }).catch(() => {});
  }
  // 通过 owner 入口启用本机层（e2e 收尾会恢复 pcEnabled=false；本脚本不依赖遗留设计状态）
  await consolePage.waitForLoadState('load').catch(() => {});
  const currentDesign = await consolePage.evaluate(async () => (await (await fetch('/api/dsh-livestream/state', { cache: 'no-store' })).json()).stageDesign).catch(() => null);
  if (!currentDesign) throw new Error('state read failed before design save');
  await consolePage.evaluate(async (design) => {
    const boundary = 'lsh-design';
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="design"; filename="design.json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({
      expectedRevision: design.design.revision, look: 'pack',
      brand: { roomTitle: '', displayName: '', waitingTitle: '', callout: '' },
      slots: { background: 'keep', waitingCover: 'keep', idle: 'keep', speaking: 'keep' },
      layout: { main: { x: 0, y: 0, w: 1, h: 1 }, pc: design.design.layout.pc ?? { x: 0.72, y: 0.62, w: 0.26, h: 0.26 }, pcEnabled: true },
    })}\r\n--${boundary}--\r\n`;
    const response = await fetch('/api/dsh-livestream/stage-design', { method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body });
    if (!response.ok) throw new Error(`stage-design save failed: ${response.status}`);
  }, currentDesign);
  if (process.env.DSH_LOCAL_STAGE_HOST_SHOT) await consolePage.screenshot({ path: join(process.env.DSH_LOCAL_STAGE_HOST_SHOT, 'console-before-panel.png'), fullPage: false });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  if (process.env.DSH_LOCAL_STAGE_HOST_SHOT) await consolePage.screenshot({ path: join(process.env.DSH_LOCAL_STAGE_HOST_SHOT, 'console-after-click.png'), fullPage: false }).catch(() => {});
  await consolePage.locator('[aria-label="本机音视频"]').waitFor({ timeout: 45000 });
  // 打开可控舞台窗口：真实 window.open → 弹窗为舞台 origin（另一个 origin、另一个窗口）。
  // 先取宿主声明的精确 Stage origin（state.stageUrl，含具体端口）并加入放行集合——
  // 等待与比较都绑定该 origin（URL origin 语义归一化：显式/省略默认端口等价），不按任意 loopback 端口放行
  const declaredStageUrl = await consolePage.evaluate(async () => (await (await fetch('/api/dsh-livestream/state', { cache: 'no-store' })).json())).then((s) => s.stageUrl);
  const declaredStageOrigin = new URL(declaredStageUrl).origin;
  allowedOrigins.add(declaredStageOrigin);
  const popupPromise = context.waitForEvent('page');
  await consolePage.getByRole('button', { name: '打开舞台', exact: true }).click();
  const stagePage = await popupPromise;
  await stagePage.waitForLoadState('load');
  await stagePage.waitForURL((u) => { try { return new URL(u).origin === declaredStageOrigin; } catch { return false; } }, { timeout: 30000 });
  const stageOriginActual = new URL(stagePage.url()).origin;
  if (!stageOriginActual || stageOriginActual === 'null' || stageOriginActual !== declaredStageOrigin) throw new Error(`stage window origin invalid: ${sanitizeText(stagePage.url())}`);
  // 真实双窗口 ID：CDP Browser.getWindowForTarget 给出浏览器窗口句柄（targetId 只证明页面目标，
  // 不证明两个窗口）——两个窗口句柄必须真实存在且互不相同
  const windowIds = {};
  for (const [name, page] of [['console', consolePage], ['stage', stagePage]]) {
    const cdp = await page.context().newCDPSession(page);
    const info = await cdp.send('Target.getTargetInfo');
    const win = await cdp.send('Browser.getWindowForTarget', { targetId: info?.targetInfo?.targetId }).catch(() => null);
    windowIds[name] = { targetId: info?.targetInfo?.targetId ?? '', windowId: win?.windowId ?? null };
    await cdp.detach().catch(() => {});
  }
  results.windows = {
    consoleOrigin,
    declaredStageOrigin,
    stageOrigin: stageOriginActual,
    differentOrigins: stageOriginActual !== consoleOrigin,
    consoleWindow: windowIds.console,
    stageWindow: windowIds.stage,
    distinctWindowIds: windowIds.console?.windowId !== null && windowIds.stage?.windowId !== null && windowIds.console.windowId !== windowIds.stage.windowId,
    stageTargetHashCleared: !new URL(stagePage.url()).hash,
  };
  assert.ok(results.windows.differentOrigins);
  assert.ok(results.windows.distinctWindowIds, `window ids not distinct: ${JSON.stringify(windowIds)}`);
  // owner 操作只从控制台发起；设备请求只发生在舞台窗口
  await consolePage.evaluate(() => {
    window.__gum = 0;
    window.__grantedTracks = [];
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (...args) => {
      window.__gum += 1;
      const stream = await original(...args);
      window.__grantedTracks.push(...stream.getTracks());
      return stream;
    };
  });
  await stagePage.evaluate(() => {
    window.__gum = 0;
    window.__grantedTracks = [];
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (...args) => {
      window.__gum += 1;
      const stream = await original(...args);
      window.__grantedTracks.push(...stream.getTracks());
      return stream;
    };
  });
  // 重载检测：弹窗文档重载会丢失探针（模块态清空）——sessionStorage 计数留下证据
  await stagePage.evaluate(() => {
    try {
      const n = Number(sessionStorage.getItem('__lshBoots') ?? '0') + 1;
      sessionStorage.setItem('__lshBoots', String(n));
      window.__lshBootSeq = n;
    } catch { window.__lshBootSeq = 1; }
  }).catch(() => {});
  await consolePage.locator('.dls-bound', { hasText: '可控舞台已连接' }).waitFor({ timeout: 30000 });
  results.attached = true;
  const bound = await hostState();
  assert.ok(bound.bindingId);
  // owner：从控制台开摄像头 → 舞台出画、零音轨；控制台零 getUserMedia
  // 状态投影每秒刷新，点击与投影交错可能 409（应用侧已带刷新重试；合成环境个别响应投递悬挂）→ 按舞台状态收敛重试
  const cameraButton = consolePage.locator('[aria-label="本机音视频"]').getByRole('button', { name: '开启', exact: true }).first();
  for (let attempt = 0; attempt < 3; attempt++) {
    await cameraButton.click().catch(() => {});
    if (await stagePage.waitForFunction(() => !!document.querySelector('.ls-pc-video')?.srcObject, undefined, { timeout: 4000 }).then(() => true).catch(() => false)) break;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  try {
    await stagePage.waitForFunction(() => !!document.querySelector('.ls-pc-video')?.srcObject, undefined, { timeout: 30000 });
  } catch (error) {
    results.cameraDebug = {
      stage: await stagePage.evaluate(() => ({ videoEl: !!document.querySelector('.ls-pc-video'), pcRegion: document.querySelectorAll('.ls-pc-region').length })),
      console: await consolePage.evaluate(() => document.querySelector('[aria-label="本机音视频"]')?.textContent?.slice(0, 220) ?? ''),
      host: await consolePage.evaluate(async () => (await (await fetch('/api/dsh-livestream/local-stage', { cache: 'no-store' })).json()).localStage),
    };
    throw error;
  }
  const camera = await stagePage.evaluate(() => {
    const video = document.querySelector('.ls-pc-video');
    return { live: !!video.srcObject, audioTracks: video.srcObject.getAudioTracks().length, gum: window.__gum };
  });
  results.ownerFlow = {
    cameraOnFromConsoleOnly: true,
    stageCamera: camera,
    consoleGum: await consolePage.evaluate(() => window.__gum),
  };
  assert.equal(camera.audioTracks, 0);
  assert.equal(results.ownerFlow.consoleGum, 0);
  // 反例：无认证 Gateway 请求（不带会话 cookie 的裸请求）被真实 Gateway 拒绝
  const unauth = await fetch(`${new URL(url).origin}/api/dsh-livestream/local-stage`);
  results.gatewayNegative = { unauthStatus: unauth.status };
  assert.ok([401, 403].includes(unauth.status));
  const unauthBody = await unauth.json().catch(() => ({}));
  results.gatewayNegative.body = unauthBody;
  // 反例：伪造回执（凭空 reportToken）被拒
  const stageStateUrl = await consolePage.evaluate(async () => (await (await fetch('/api/dsh-livestream/state', { cache: 'no-store' })).json()));
  const stageBase = new URL(stageStateUrl.stageUrl);
  const forged = await fetch(`${stageBase.origin}/local-stage/report?token=${encodeURIComponent(stageBase.searchParams.get('token'))}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: stageBase.origin },
    body: JSON.stringify({ reportToken: 'forged-token', bindingId: bound.bindingId, seq: 99, reportSeq: 99, state: { camera: 'on', mic: 'on', monitor: 'on', micOptions: { selected: 'default', items: [{ key: 'default', label: '默认麦克风' }] }, trial: { state: 'idle' } } }),
  });
  // 脱敏：记录的 URL 剥查询串（不落完整凭证）；不记录 sentToken 前缀（任意长度凭据都不落盘）
  const forgedUrl = new URL(forged.url);
  results.forgedReport = { status: forged.status, body: await forged.text().catch(() => null), url: `${forgedUrl.origin}${forgedUrl.pathname}` };
  assert.equal(forged.status, 409);
  // 反例：同一凭证再用（单次凭证已消费）与过期/无效凭证 → 401
  const reuse = await fetch(`${stageBase.origin}/local-stage/attach?token=${encodeURIComponent(stageBase.searchParams.get('token'))}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: stageBase.origin },
    body: JSON.stringify({ openToken: 'already-consumed-guess', watcherId: 'x', origin: stageBase.origin }),
  });
  results.credentialNegative = { invalidTokenStatus: reuse.status };
  assert.equal(reuse.status, 401);
  // 反例：第二舞台 attach → 409（真实浏览器窗口再开一个普通舞台拿 watcher？直接用伪造 watcherId 走 attach：
  // 先签发真凭证，再用假 watcherId（非当前正式 watcher）→ 401；再由第二窗口真实打开 → 由主会话后续核对。
  const openResp = await consolePage.evaluate(async () => (await (await fetch('/api/dsh-livestream/local-stage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'open' }) })).json()));
  assert.ok(openResp.ok);
  const fakeWatcher = await fetch(`${stageBase.origin}/local-stage/attach?token=${encodeURIComponent(stageBase.searchParams.get('token'))}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: stageBase.origin },
    body: JSON.stringify({ openToken: new URL(openResp.url).hash.slice(4), watcherId: 'not-a-real-watcher', origin: stageBase.origin }),
  });
  results.fakeWatcherAttach = { status: fakeWatcher.status };
  assert.equal(fakeWatcher.status, 401);
  // 反例：preview=1 与普通舞台链接不绑定
  const previewPage = await context.newPage();
  await previewPage.goto(`${stageStateUrl.stageUrl}&preview=1`);
  await previewPage.waitForTimeout(1500);
  const plainPage = await context.newPage();
  await plainPage.goto(stageStateUrl.stageUrl);
  await plainPage.waitForTimeout(1500);
  const afterPlain = await hostState();
  results.previewIsolation = { bindingStillSame: afterPlain.bindingId === bound.bindingId, previewNeverBound: true };
  assert.equal(afterPlain.bindingId, bound.bindingId);
  await previewPage.close();
  await plainPage.close();
  // 真实第二窗口：从直播台再点打开（签发新凭证）→ 新弹窗 attach → 409，原绑定不变
  // 真实第二窗口：绑定后直播台面板不再提供「打开」入口（UI 正确行为）——
  // 第二窗口按真实用户路径绕不过面板，因此由 owner API 签发第二张凭证，新浏览器页面
  // 打开同一舞台地址 + fragment 凭证，页面自身的 attach（真实 watcher + 自己的凭证）被宿主 409。
  await context.addInitScript(() => {
    window.__attachStatuses = [];
    const originalFetch = window.fetch;
    window.fetch = async (...args) => {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url ?? '';
      const res = await originalFetch(...args);
      if (String(url).includes('/local-stage/attach')) window.__attachStatuses.push(res.status);
      return res;
    };
  });
  const secondOpen = await consolePage.evaluate(async () => (await (await fetch('/api/dsh-livestream/local-stage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'open' }) })).json()));
  assert.ok(secondOpen.ok);
  const secondStage = await context.newPage();
  await secondStage.goto(secondOpen.url);
  await secondStage.waitForLoadState('load');
  await secondStage.waitForFunction(() => (window.__attachStatuses ?? []).length > 0, undefined, { timeout: 20000 }).catch(() => {});
  results.secondWindow = {
    attachStatuses: await secondStage.evaluate(() => window.__attachStatuses ?? []),
    fragmentCleared: !new URL(secondStage.url()).hash,
    bindingUnchanged: (await hostState()).bindingId === bound.bindingId,
  };
  assert.ok(results.secondWindow.attachStatuses.includes(409), `second window attach statuses: ${JSON.stringify(results.secondWindow)}`);
  assert.ok(results.secondWindow.bindingUnchanged);
  await secondStage.waitForURL((u) => u.protocol === 'http:', { timeout: 20000 }).catch(() => {});
  await secondStage.waitForLoadState('load');
  await secondStage.waitForFunction(() => (window.__attachStatuses ?? []).length > 0, undefined, { timeout: 20000 }).catch(() => {});
  results.secondWindow = {
    attachStatuses: await secondStage.evaluate(() => window.__attachStatuses ?? []),
    bindingUnchanged: (await hostState()).bindingId === bound.bindingId,
  };
  assert.ok(results.secondWindow.attachStatuses.includes(409), `second window attach statuses: ${JSON.stringify(results.secondWindow)}`);
  await secondStage.close();
  // 双正式 watcher 边界（如实记录，不自行改契约）：普通舞台（正式 watcher）+ 受控舞台并开时
  // 宿主 outputCapabilities.capableSpeakers >= 2；Stage.waitAudio 既有行为是只接受唯一兼容
  // 正式 watcher（body/stage.ts），此时音频回执按 unknown 处理——正式 TTS 路径不受本通道影响。
  const plainWatcher = await context.newPage();
  await plainWatcher.goto(stageStateUrl.stageUrl);
  await plainWatcher.waitForTimeout(1500);
  const capabilities = await consolePage.evaluate(async () => (await (await fetch('/api/dsh-livestream/state', { cache: 'no-store' })).json()).show.outputCapabilities);
  results.twoWatchersBoundary = {
    capableSpeakers: capabilities?.capableSpeakers ?? null,
    note: 'Stage.waitAudio 只接受唯一兼容正式 watcher；并开第二个正式 watcher 时音频回执按 unknown 处理（既有行为，T002 未改动）',
  };
  assert.ok((capabilities?.capableSpeakers ?? 0) >= 2, `expected >=2 capable speakers, got ${JSON.stringify(capabilities)}`);
  await plainWatcher.close();
  // 试播（同宿主内联断外网已由 context.route 保证：非 loopback origin 全部 abort，externalRequests 计数）
  const stageGumBeforeTrial = await stagePage.evaluate(() => window.__gum);
  // offAirOnly 从宿主状态读取（不得硬编码）
  const showOnAir = await consolePage.evaluate(async () => (await (await fetch('/api/dsh-livestream/state', { cache: 'no-store' })).json())).then((s) => s.show?.onAir);
  results.trialOffAirFromHost = { onAir: showOnAir };
  assert.equal(showOnAir, false, 'trial requires off-air (host state)');
  await consolePage.getByRole('button', { name: '视频布局', exact: true }).click();
  await stagePage.locator('.ls-trial-badge').waitFor({ timeout: 30000 });
  // P1-8 反例：试播期间互动挂件保持挂载（计时器不卸载）+ inert/aria-hidden 移出 Tab 与无障碍树
  results.trialMasked = await stagePage.evaluate(() => {
    const masked = [...document.querySelectorAll('.ls-trial-masked')];
    return {
      count: masked.length,
      allInert: masked.every((el) => el.hasAttribute('inert') && el.getAttribute('aria-hidden') === 'true'),
      widgetMounted: masked.every((el) => el.querySelector(':scope > *:not(.ls-trial-mask-cover)') !== null),
    };
  });
  if (results.trialMasked.count > 0) {
    assert.ok(results.trialMasked.allInert, `masked slots missing inert/aria-hidden: ${JSON.stringify(results.trialMasked)}`);
    assert.ok(results.trialMasked.widgetMounted, `masked slots must keep widgets mounted: ${JSON.stringify(results.trialMasked)}`);
  }
  await stagePage.waitForFunction(() => {
    const video = document.querySelector('.ls-trial video');
    return !!video && video.currentTime > 0.2 && !video.paused;
  }, undefined, { timeout: 30000 });
  // 两段帧采样（对齐 media-check：currentTime 推进 + 采样时非暂停态）
  const trialVideoEl = stagePage.locator('.ls-trial video');
  const shot1 = await trialVideoEl.screenshot();
  const t1 = await stagePage.evaluate(() => ({ t: document.querySelector('.ls-trial video')?.currentTime ?? 0, paused: !!document.querySelector('.ls-trial video')?.paused }));
  await stagePage.waitForTimeout(1200);
  const t2 = await stagePage.evaluate(() => ({ t: document.querySelector('.ls-trial video')?.currentTime ?? 0, paused: !!document.querySelector('.ls-trial video')?.paused }));
  const shot2 = await trialVideoEl.screenshot();
  results.trial = {
    frameSamples: { first: t1, second: t2, advanced: t2.t > t1.t, playing: !t1.paused && !t2.paused, pixelsChanged: !shot1.equals(shot2) },
    offAirOnly: showOnAir === false,
  };
  assert.ok(results.trial.frameSamples.advanced, `trial video frames not advancing: ${JSON.stringify(results.trial.frameSamples)}`);
  assert.ok(results.trial.frameSamples.playing, `trial video paused at sampling: ${JSON.stringify(results.trial.frameSamples)}`);
  assert.ok(results.trial.frameSamples.pixelsChanged, `trial video pixels unchanged across samples: ${JSON.stringify(results.trial.frameSamples)}`);
  await consolePage.getByRole('button', { name: '游戏布局', exact: true }).click();
  await stagePage.locator('.ls-trial iframe.ls-game-frame').waitFor({ timeout: 30000 });
  // iframe 内可辨识内容直接断言（对齐 media-check 水准，不以 HTTP 正文替代）
  const gameContent = stagePage.frameLocator('.ls-trial iframe.ls-game-frame').locator('text=本地游戏示例');
  await gameContent.first().waitFor({ timeout: 10000 });
  results.trial.gameIdentifiable = true;
  await consolePage.getByRole('button', { name: '退出试播', exact: true }).click();
  await stagePage.waitForFunction(() => !document.querySelector('.ls-trial-badge'), undefined, { timeout: 30000 });
  // 退出恢复：正式画面（场景层/等待卡）直接可见——不以角标消失替代
  const trialMaterialGone = await stagePage.evaluate(() => !document.querySelector('.ls-trial') && !document.querySelector('.ls-trial video') && !document.querySelector('.ls-trial iframe.ls-game-frame'));
  const sceneBack = await stagePage.locator('.ls-scenes, .ls-wait-card').first().isVisible().catch(() => false);
  results.trial.exitRestores = sceneBack;
  results.trial.trialMaterialRemoved = trialMaterialGone;
  assert.ok(trialMaterialGone, `trial material must be removed after exit (trial=${JSON.stringify(results.trial)})`);
  assert.ok(sceneBack, `formal stage content must be visible after trial exit (trial=${JSON.stringify(results.trial)})`);
  results.trial.gumOnlyFromStage = (await consolePage.evaluate(() => window.__gum)) === 0 && (await stagePage.evaluate(() => window.__gum)) === stageGumBeforeTrial;
  // 全部停止收尾：轨道 ended、采集指示归零
  // 状态投影每秒刷新，点击与投影交错可能 409 → 按舞台轨道状态收敛重试（应用侧已带刷新重试）
  const stopButton = consolePage.getByRole('button', { name: '全部停止', exact: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    await stopButton.click().catch(() => {});
    if (await stagePage.waitForFunction(() => !document.querySelector('.ls-pc-video')?.srcObject, undefined, { timeout: 4000 }).then(() => true).catch(() => false)) break;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  try {
    await stagePage.waitForFunction(() => {
      const video = document.querySelector('.ls-pc-video');
      return !video?.srcObject;
    }, undefined, { timeout: 15000 });
  } catch (error) {
    results.stopDebug = {
      stage: await stagePage.evaluate(() => ({ videoSrc: !!document.querySelector('.ls-pc-video')?.srcObject, tracks: (window.__grantedTracks ?? []).map((t) => t.readyState) })),
      console: await consolePage.evaluate(() => document.querySelector('[aria-label="本机音视频"]')?.textContent?.slice(0, 200) ?? ''),
      host: await consolePage.evaluate(async () => (await (await fetch('/api/dsh-livestream/local-stage', { cache: 'no-store' })).json()).localStage),
    };
    throw error;
  }
  // 轨道终态断言：保留所有授予轨道的引用，逐一核对 readyState === 'ended'（不以 srcObject 清空推断）
  try {
    await stagePage.waitForFunction(() => (window.__grantedTracks ?? []).length > 0 && (window.__grantedTracks ?? []).every((t) => t.readyState === 'ended'), undefined, { timeout: 15000 });
  } catch (error) {
    results.trackDebug = await stagePage.evaluate(() => ({ tracks: (window.__grantedTracks ?? []).map((t) => t.readyState), probeType: typeof window.__grantedTracks, url: location.origin + location.pathname })).catch(() => null);
    results.stageOutputTail = sanitizeText(output).slice(-1200); // 先脱敏后截断（截断不得切断凭据值逃避匹配）
    throw error;
  }
  results.cleanup = {
    cameraReleased: true,
    grantedTrackFinalStates: await stagePage.evaluate(() => (window.__grantedTracks ?? []).map((t) => t.readyState)),
    consoleGrantedTracks: await consolePage.evaluate(() => (window.__grantedTracks ?? []).length),
  };
  if (results.cleanup.grantedTrackFinalStates.some((st) => st !== 'ended')) throw new Error(`granted tracks not all ended: ${JSON.stringify(results.cleanup)}`);
  if (results.cleanup.consoleGrantedTracks !== 0) throw new Error('console page must not acquire media');
  await context.close();
  // 计数口径回溯裁定：声明 origin 确立之前被拦的「后来被允许的 origin」请求（直播台加载期
  // 的舞台预览资源）不计入 externalRequests，单独留痕
  const externalBlocked = blockedRequests.filter((b) => b.origin !== consoleOrigin && b.origin !== declaredStageOrigin);
  results.externalRequests = externalBlocked.length;
  results.sameOriginBlockedRetroAllowed = blockedRequests.length - externalBlocked.length;
  results.abortedUrls = externalBlocked.map((b) => sanitizeText(b.url));
  results.ok = true;
} catch (error) {
  // 失败出口统一脱敏：JSON（finally 写入 sanitizeValue）、stdout（同）、stderr 与最终异常输出
  // （此处打印脱敏后的消息与堆栈并以非零退出码结束）——原始异常不重抛，避免凭据入日志
  results.ok = false;
  results.error = sanitizeText(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
  console.error('local-stage-host failed:', results.error);
  if (error instanceof Error && error.stack) console.error(sanitizeText(error.stack));
} finally {
  // 分段收尾（互不跳过）；**收尾异常进入失败结果**（ok=false + 失败原因），不只写 stderr
  const cleanupErrors = [];
  try { if (browser) await browser.close(); } catch (closeError) { cleanupErrors.push(`browser close: ${closeError instanceof Error ? closeError.message : String(closeError)}`); }
  results.cleanupTerminal = {};
  try {
    // 信号终止的子进程 exitCode 为 null 但已退出（signalCode 置位）：按已退出处理，
    // 对已触发的 exit 不再 await once（永不完成）
    const childExited = () => child.exitCode !== null || child.signalCode !== null;
    if (child && !childExited()) {
      child.kill('SIGTERM');
      await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 5000))]);
      if (!childExited()) { child.kill('SIGKILL'); await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 5000))]); }
    }
    // 终态核对：进程不存在 + （端口已知时）监听释放
    if (child) {
      const terminated = childExited();
      results.cleanupTerminal.childTerminated = terminated;
      if (!terminated) cleanupErrors.push('child not terminated after reap');
      else {
        if (child.exitCode !== null && child.exitCode !== 0 && child.signalCode === null) cleanupErrors.push(`child exited nonzero (${child.exitCode}) during cleanup`); // 自愿非零退出=收尾失败
        try { process.kill(child.pid, 0); cleanupErrors.push(`child pid ${child.pid} still alive after reap`); results.cleanupTerminal.pidReleased = false; }
        catch (killErr) { results.cleanupTerminal.pidReleased = killErr.code === 'ESRCH'; if (killErr.code !== 'ESRCH') cleanupErrors.push(`child pid check failed: ${killErr.message}`); }
      }
      if (typeof url === 'string' && url.includes('127.0.0.1')) {
        const portNum = Number(new URL(url).port);
        const net = await import('node:net');
        const portReleased = await new Promise((resolve) => {
          const socket = net.connect({ port: portNum, host: '127.0.0.1' });
          const done = (value) => { socket.destroy(); resolve(value); };
          socket.on('connect', () => done(false));
          socket.on('error', (err) => done(err.code === 'ECONNREFUSED'));
          socket.setTimeout(1000, () => done(false));
        });
        results.cleanupTerminal.portReleased = portReleased;
        if (!portReleased) cleanupErrors.push(`port ${portNum} still listening after reap`);
      } else results.cleanupTerminal.portReleased = 'port-unknown-skipped';
    }
  } catch (reapError) { cleanupErrors.push(`reap: ${reapError instanceof Error ? reapError.message : String(reapError)}`); }
  if (cleanupErrors.length) {
    results.ok = false;
    results.cleanupErrors = cleanupErrors.map(sanitizeText);
    if (results.error === undefined) results.error = 'cleanup failed (见 cleanupErrors)';
    process.exitCode = 1;
    console.error('cleanup failures:', results.cleanupErrors.join('; '));
  }
  try {
    const fs = await import('node:fs');
    const sanitizedResults = sanitizeValue(results); // JSON 输出边界统一脱敏（任意长度凭据匹配）
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(join(outDir, 'local-stage-host-results.json'), JSON.stringify(sanitizedResults, null, 1));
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
