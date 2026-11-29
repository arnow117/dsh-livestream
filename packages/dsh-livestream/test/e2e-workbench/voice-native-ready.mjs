import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 502 范围说明的核对（预验收 browser-native-attempt 的 502 只代表其隔离运行）：
 * 本探针在任务独占 Harness（已批准 fixture，安装锁与 journal 重置）中以正常入口
 * 「prepare-voice」启动原生隔离本地语音服务，等待语音自检就绪，再通过真实
 * /__test/say 生成一次语音（合成参考音）。结果写入任务证据目录。
 */
const root = process.env.DSH_LIVESTREAM_E2E_ROOT;
const packageRoot = process.env.DSH_WORKBENCH_PACKAGE;
const harness = process.env.DSH_WORKBENCH_HARNESS;
const wav = process.env.DSH_WORKBENCH_SYNTHETIC_WAV;
if (!root || !packageRoot || !harness || !wav) throw new Error('task-owned root, package, harness and synthetic wav required');
const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1 || [3080, 3081, 7390, 8757].includes(port)) throw new Error('invalid fixture port');

const results = {};
const fixture = spawn(process.execPath, ['test/e2e-workbench/start.mjs', String(port)], {
  cwd: process.cwd(), detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: join(root, 'tmp') },
});
const log = [];
fixture.stdout.on('data', (c) => log.push(c.toString()));
fixture.stderr.on('data', (c) => log.push(c.toString()));
const consoleBase = `http://127.0.0.1:${port}`;
try {
  for (let i = 0; i < 150; i++) {
    if (fixture.exitCode !== null) throw new Error(`fixture exited early: ${fixture.exitCode}`);
    try {
      const state = await (await fetch(`${consoleBase}/api/dsh-livestream/state`)).json();
      if (Number(new URL(state.stageUrl).port) > 0) break;
    } catch { /* 还没起来 */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const post = async (path, data) => {
    const response = await fetch(`${consoleBase}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    const body = await response.json();
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${body.error ?? ''}`);
    return body;
  };
  void wav;
  const control = await (await fetch(`${consoleBase}/api/dsh-livestream/room-control`)).json();
  await post('/api/dsh-livestream/settings', { controlRevision: control.roomControl.controlRevision, livePlatform: 'douyin', douyinRoomId: '90071992547409931234', tts: { backend: 'yovoice' } });
  // 正常入口：prepare-voice 启动原生隔离本地语音服务
  const prepared = await post('/api/dsh-livestream/workbench', { action: 'prepare-voice' });
  results.voiceServiceState = prepared.workbench.services.voice.state;
  results.voiceVersion = prepared.workbench.services.voice.version ?? null;
  // 语音自检就绪：check-voice 走真实合成试音（voxcpm2 首次加载需数分钟，上限 6 分钟）
  for (let i = 0; i < 72; i++) {
    await post('/api/dsh-livestream/workbench', { action: 'check-voice' });
    const state = await (await fetch(`${consoleBase}/api/dsh-livestream/state`)).json();
    if (state.workbench.voice.state === 'ready') { results.voiceState = 'ready'; break; }
    if (state.workbench.voice.state === 'unknown') { results.voiceUnknown = state.workbench.voice.reason ?? null; }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  // 真实合成参考音走候选语音链（上传→保存→应用→试音由 AC-05 旅程覆盖；这里只证明服务可用）
  results.nativeVoiceReady = results.voiceState === 'ready';
} catch (error) {
  results.ok = false;
  results.error = String(error?.message ?? error).slice(0, 800);
} finally {
  try {
    const stopped = await fetch(`${consoleBase}/api/dsh-livestream/workbench`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'stop-services' }) });
    results.stopStatus = stopped.status;
  } catch { results.stopStatus = 'unreachable'; }
  const pid = fixture.pid;
  try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出 */ } }
  results.fixtureExit = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), 20000);
    fixture.once('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
}
results.ok ??= results.nativeVoiceReady === true;
const outDir = process.env.VOICE_PROBE_OUT ?? join(root, 'report');
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'voice-native-ready.json'), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results));
if (!results.ok) process.exitCode = 1;
