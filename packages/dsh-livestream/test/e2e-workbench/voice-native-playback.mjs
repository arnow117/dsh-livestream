import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

/**
 * 原生 TTS 试装与真实播放回执（REQ-023 / FEAT-020 R3）：
 * 1. 任务自有运行目录：voice runtime 的 runtime/server.json 模型路径若指向其他任务，改写为本任务内
 *    已核模型副本（models/voxcpm2-q8_0.gguf，随 fixture 复制），并记录改写。
 * 2. prepare-voice → check-voice 真实合成至 ready；从实际进程核对：监听端口 = server.json 端口、
 *    进程命令行含本任务 voice cli、模型 gguf 由该进程打开（lsof）。
 * 3. 正常独立舞台 + 合成摄像头（麦克风全程关闭）：/onair 后 /__test/say 真实合成——浏览器实际解码播放
 *    原生合成音频（Audio 实例 duration>0、currentTime 前进），/said 204 恰好一次，watcher 稳定。
 * 失败时按有界定位记录日志路径与现场；不上 3080、不接真实设备。
 */
const require = createRequire(process.cwd() + '/package.json');
const { chromium } = require('playwright-core');
const root = process.env.DSH_LIVESTREAM_E2E_ROOT;
const packageRoot = process.env.DSH_WORKBENCH_PACKAGE;
const harness = process.env.DSH_WORKBENCH_HARNESS;
if (!root || !packageRoot || !harness) throw new Error('task-owned root, package and harness required');
const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1 || [3080, 3081, 7390, 8757].includes(port)) throw new Error('invalid fixture port');

const results = { startedAt: new Date().toISOString() };
const log = [];
const fixture = spawn(process.execPath, ['test/e2e-workbench/start.mjs', String(port)], {
  cwd: process.cwd(), detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: join(root, 'tmp') },
});
fixture.stdout.on('data', (c) => log.push(String(c)));
fixture.stderr.on('data', (c) => log.push(String(c)));
const step = (name) => results.steps = [...(results.steps ?? []), { name, at: new Date().toISOString(), alive: !fixture.exitCode }];
const consoleBase = `http://127.0.0.1:${port}`;
const post = async (path, data) => {
  const response = await fetch(`${consoleBase}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
  const body = await response.json();
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${body.error ?? ''}`);
  return body;
};
const voiceDataDir = join(realpath(harness), 'workbench', 'runtime', 'voice-data-beb915a285d8d2e0');
// 上一次探针被终止后，厂商 CLI 的 service.lock 可能残留：启动前清掉（任务自有 fixture 目录）
try { const lockPath = join(voiceDataDir, 'service.lock'); if (existsSync(lockPath)) { execFileSync('rm', ['-f', lockPath]); } } catch { /* 无锁可清 */ }

function realpath(p) { return execFileSync('/bin/realpath', [p]).toString().trim(); }
function pidListeningOn(portNumber) {
  try {
    const out = execFileSync('lsof', ['-ti', `tcp:${portNumber}`, '-sTCP:LISTEN']).toString().trim();
    return out.split('\n')[0] || null;
  } catch { return null; }
}

try {
  // 1) 自有运行目录：改写跨任务模型路径为本任务已核模型副本
  const serverJsonPath = join(voiceDataDir, 'runtime', 'server.json');
  const taskModelsDir = join(voiceDataDir, 'models');
  // 模型注册（yovoice.db 的 models 表 + runtime/server.json）指向其他任务时，
  // 改写为本任务内已核模型副本（fixture 复制件），并记录改写前后的路径。
  const dbPath = join(voiceDataDir, 'yovoice.db');
  try {
    const out = execFileSync('sqlite3', [dbPath, "SELECT data FROM models WHERE key='voxcpm2-q8'"]).toString();
    const data = JSON.parse(out);
    if (typeof data.path === 'string' && !data.path.startsWith(voiceDataDir)) {
      const localCopy = join(taskModelsDir, data.path.split('/').pop() ?? '');
      if (!existsSync(localCopy)) throw new Error(`task-owned model copy missing: ${localCopy}`);
      results.modelPathRewritten = { from: data.path, to: localCopy };
      data.path = localCopy;
      execFileSync('sqlite3', [dbPath, `UPDATE models SET data='${JSON.stringify(data).replace(/'/g, "''")}' WHERE key='voxcpm2-q8'`]);
    }
  } catch (error) {
    throw error;
  }
  if (existsSync(serverJsonPath)) {
    const serverConfig = JSON.parse(readFileSync(serverJsonPath, 'utf8'));
    let rewritten = false;
    for (const model of serverConfig.models ?? []) {
      if (typeof model.path === 'string' && !model.path.startsWith(voiceDataDir) && existsSync(join(taskModelsDir, model.path.split('/').pop() ?? ''))) {
        results.serverJsonPathRewritten = { from: model.path, to: join(taskModelsDir, model.path.split('/').pop()) };
        model.path = results.serverJsonPathRewritten.to;
        rewritten = true;
      }
    }
    if (rewritten) writeFileSync(serverJsonPath, JSON.stringify(serverConfig));
    results.modelConfigAfter = (JSON.parse(readFileSync(serverJsonPath, 'utf8')).models ?? []).map((m) => ({ path: m.path, family: m.family, task: m.task }));
    for (const m of results.modelConfigAfter) {
      if (!existsSync(m.path)) throw new Error(`configured model missing: ${m.path}`);
    }
  } else {
    results.modelConfigAfter = 'server.json absent (service will create)';
  }
  mkdirSync(join(root, 'tmp'), { recursive: true });

  // 2) fixture 就绪
  step('fixture-spawned');
  let stageUrl = '';
  for (let i = 0; i < 150; i++) {
    if (fixture.exitCode !== null) throw new Error(`fixture exited early: ${fixture.exitCode}\n${log.join('').slice(-500)}`);
    try {
      const state = await (await fetch(`${consoleBase}/api/dsh-livestream/state`)).json();
      if (Number(new URL(state.stageUrl).port) > 0) { stageUrl = state.stageUrl; break; }
    } catch { /* 还没起来 */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!stageUrl) throw new Error('stage startup timed out');

  // 3) 清掉保存过的开场白（本旅程只播我们这一句）并准备语音
  const operations = await (await fetch(`${consoleBase}/api/dsh-livestream/operations`)).json();
  if (operations.operations.script.opening) {
    const cleared = await fetch(`${consoleBase}/api/dsh-livestream/operations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ domain: 'script', expectedRevision: operations.operations.script.revision, text: '', opening: '' }) });
    expectLike(cleared.status === 200, 'clear opening');
  }
  const control = await (await fetch(`${consoleBase}/api/dsh-livestream/room-control`)).json();
  await post('/api/dsh-livestream/settings', { controlRevision: control.roomControl.controlRevision, livePlatform: 'douyin', douyinRoomId: '90071992547409931234', tts: { backend: 'yovoice' } });
  step('prepare-voice-begin');
  const prepared = await post('/api/dsh-livestream/workbench', { action: 'prepare-voice' });
  step('prepare-voice-done');
  const runningState = await (await fetch(`${consoleBase}/api/dsh-livestream/state`)).json();
  results.voiceServiceState = runningState.workbench.services.voice.state;
  results.voiceVersion = runningState.workbench.services.voice.version ?? null;
  if (results.voiceServiceState !== 'running') {
    throw new Error(`prepare-voice did not start the voice service: state=${results.voiceServiceState} view=${JSON.stringify(prepared.workbench?.services?.voice ?? null)}`);
  }
  // check-voice 真实合成至 ready（voxcpm2 首次加载上限 10 分钟）
  results.readySeconds = 0;
  let lastVoiceEvidence = null;
  for (let i = 0; i < 120; i++) {
    const checked = await post('/api/dsh-livestream/workbench', { action: 'check-voice' });
    lastVoiceEvidence = checked.workbench?.voice ?? null;
    const state = await (await fetch(`${consoleBase}/api/dsh-livestream/state`)).json();
    results.readySeconds = i;
    if (state.workbench.voice.state === 'ready') { results.voiceState = 'ready'; break; }
    if (state.workbench.voice.state === 'unknown') { results.voiceUnknown = state.workbench.voice.reason ?? null; }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  results.lastVoiceEvidence = lastVoiceEvidence;
  if (results.voiceState !== 'ready') throw new Error(`voice never ready: ${JSON.stringify({ state: results.voiceState, unknown: results.voiceUnknown })}`);

  // 4) 从实际进程核对：端口、命令行
  const serverNow = JSON.parse(readFileSync(serverJsonPath, 'utf8'));
  results.serverPort = serverNow.port;
  results.serverHost = serverNow.host;
  const listenPid = pidListeningOn(serverNow.port);
  results.listenPid = listenPid;
  if (!listenPid) throw new Error(`no process listening on ${serverNow.port}`);
  results.processCommand = execFileSync('ps', ['-p', listenPid, '-o', 'command=']).toString().trim().slice(0, 400);
  // 实际进程是 audiocpp_server（yovoice CLI 拉起的推理服务），配置文件为本任务 runtime/server.json
  if (!results.processCommand.includes('audiocpp_server')) throw new Error(`listener is not the voice service: ${results.processCommand}`);
  if (!results.processCommand.includes(serverJsonPath)) throw new Error(`service config is not task-owned: ${results.processCommand}`);

  // 5) 正常独立舞台 + 合成摄像头（无麦克风采集）：真说一句
  step('start-show-begin');
  const ready = await post('/api/dsh-livestream/workbench', { action: 'start-show' });
  step('start-show-done');
  const created = await post('/api/dsh-livestream/sessions', { operationId: ready.operationId, workspaceId: 'synthetic-workspace' });
  await post('/api/dsh-livestream/onair', { sessionId: created.sessionId });
  step('onair-done');
  const browser = await chromium.launch({ headless: true, args: ['--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-sandbox', '--disable-gpu'] });
  const pageErrors = [];
  const consoleErrors = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    await context.addInitScript(`
      window.__said204 = 0;
      window.__audioPlayed = { samples: 0, lastTime: 0, duration: 0, ended: 0, error: null };
      const originalFetch = window.fetch;
      window.fetch = async (...args) => {
        const response = await originalFetch(...args);
        const url = typeof args[0] === 'string' ? args[0] : args[0]?.url ?? '';
        if (url.includes('/said') && response.status === 204) window.__said204++;
        return response;
      };
      const OriginalAudio = window.Audio;
      window.Audio = class extends OriginalAudio {
        constructor(...args) {
          super(...args);
          if (this.src.startsWith('data:audio/mpeg')) {
            window.__audioPlayed.duration = NaN;
            this.addEventListener('loadedmetadata', () => { window.__audioPlayed.duration = this.duration; });
            this.addEventListener('timeupdate', () => { window.__audioPlayed.samples++; window.__audioPlayed.lastTime = this.currentTime; });
            this.addEventListener('ended', () => { window.__audioPlayed.ended++; });
            this.addEventListener('error', () => { window.__audioPlayed.error = 'decode'; });
          }
        }
      };
      window.__subtitleSeen = false;
      new MutationObserver(() => {
        const text = document.querySelector('.ls-subtitle')?.textContent ?? '';
        if (text.includes('隔离试播')) window.__subtitleSeen = true;
      }).observe(document, { childList: true, subtree: true, characterData: true });
    `);
    const page = await context.newPage();
    page.on('pageerror', (error) => pageErrors.push(String(error?.stack ?? error).slice(0, 500)));
    page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 300)); });
    await page.goto(stageUrl);
    await page.waitForFunction(() => document.querySelector('.ls-canvas') !== null, undefined, { timeout: 15000 });
    // 等 watcher 接入并稳定（Node 侧轮询 fixture 证据；stage 页跨源不能 fetch console）
    let watchersBefore = 0;
    for (let i = 0; i < 50; i++) {
      watchersBefore = (await (await fetch(`${consoleBase}/__test/evidence`)).json()).watchers;
      if (watchersBefore >= 1) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    if (watchersBefore < 1) throw new Error('stage watcher never connected');
    await page.waitForTimeout(1000);
    // 合成摄像头保持关闭（不点任何设备控件）；直接真实合成一句
    step('say-begin');
    const said = fetch(`${consoleBase}/__test/say`, { method: 'POST' });
    await page.waitForFunction(() => window.__subtitleSeen === true, undefined, { timeout: 120000 });
    step('subtitle-seen');
    const sayBody = await (await said).json();
    results.sayText = sayBody.text ?? null;
    await page.waitForFunction(() => window.__audioPlayed.ended >= 1, undefined, { timeout: 120000 });
    step('audio-ended');
    results.playback = await page.evaluate(() => ({
      said204: window.__said204,
      duration: window.__audioPlayed.duration,
      samples: window.__audioPlayed.samples,
      lastTime: window.__audioPlayed.lastTime,
      error: window.__audioPlayed.error,
    }));
    const evidence = await (await fetch(`${consoleBase}/__test/evidence`)).json();
    results.audioResults = evidence.audioResults;
    results.watchersBefore = watchersBefore;
    results.watchersAfter = evidence.watchers;
    // 断言
    expectLike(results.playback.said204 === 1, `expected exactly one /said 204, got ${results.playback.said204}`);
    expectLike(results.playback.duration > 0, `audio duration ${results.playback.duration}`);
    expectLike(results.playback.samples > 0 && results.playback.lastTime > 0.1, `audio did not advance: ${JSON.stringify(results.playback)}`);
    results.pageErrors = pageErrors;
    results.consoleErrors = consoleErrors;
    expectLike(results.audioResults.filter((r) => r === 'ended').length >= 1, `audioResults ${JSON.stringify(results.audioResults)}`);
    expectLike(results.watchersAfter === results.watchersBefore && results.watchersAfter >= 1, `watcher changed ${results.watchersBefore}→${results.watchersAfter}`);
    // 6) 模型文件由该进程打开（真实加载证据；lazy_load 在首次合成后持有）
    const openFiles = execFileSync('lsof', ['-p', listenPid]).toString();
    const modelOpen = openFiles.split('\n').filter((line) => line.includes('.gguf'));
    results.modelOpenByProcess = modelOpen.map((line) => line.split(/\s+/).slice(-1)[0]);
    results.modelOwnedByTask = results.modelOpenByProcess.every((p) => p.startsWith(voiceDataDir));
  } finally { await browser.close(); }
  // 收尾：下播、停服务（等原操作落终态）、回收 fixture
  await post('/api/dsh-livestream/offair', {});
  for (let i = 0; i < 15; i++) {
    const view = await (await fetch(`${consoleBase}/api/dsh-livestream/state`)).json();
    if (((view.workbench ?? {}).operations ?? []).length === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  const stopped = await post('/api/dsh-livestream/workbench', { action: 'stop-services' });
  const states = Object.values(stopped.workbench.services).map((service) => service.state);
  results.cleanupStates = states;
  results.cleanupOperations = stopped.workbench.operations;
} catch (error) {
  results.ok = false;
  results.error = String(error?.message ?? error).slice(0, 1000);
  results.logTail = log.join('').slice(-2000);
} finally {
  const pid = fixture.pid;
  try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出 */ } }
  results.fixtureExit = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), 30000);
    fixture.once('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
}
results.ok ??= results.playback?.said204 === 1
  && results.playback?.duration > 0
  && results.modelOwnedByTask === true
  && results.cleanupStates?.join() === 'stopped,stopped';
// 资源终态：推理进程退出
results.listenProcessGone = !results.listenPid || pidListeningOn(results.serverPort ?? 0) === null;
results.logTail = log.join('').slice(-3000);
const outDir = process.env.VOICE_PROBE_OUT ?? join(root, 'report');
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'voice-native-playback.json'), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 1));
if (!results.ok) process.exitCode = 1;

function expectLike(condition, message) {
  if (!condition) throw new Error(message);
}
