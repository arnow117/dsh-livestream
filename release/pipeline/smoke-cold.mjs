#!/usr/bin/env node
/**
 * 冷隔离冒烟：在专用 Harness 工作区上以沙箱和随机端口启动一次宿主，
 * 核对归档舞台字节与鉴权行为，然后完整退出。绝不触碰 3080/7390 等现场端口。
 *
 *   node release/pipeline/smoke-cold.mjs --archive <candidate.tar.gz> \
 *     --harness-root <Harness 工作区> --expect-identity <安装身份> \
 *     [--allow-reseed] [--workdir <目录>]
 *
 * 前提：--harness-root 已按 INSTALL.md 安装好同身份版本，且 node_modules/.bin/dsh
 * 可用。--allow-reseed 只允许在自有的冷试根上使用，会重写 .dsh/dsh-livestream/settings.json。
 */
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveIdentity, archiveMemberStream, assertHex64, exists, run } from './lib.mjs';

const READY_TIMEOUT_MS = 90 * 1000;
const POLL_INTERVAL_MS = 300;
const EXIT_GRACE_MS = 9 * 1000;
const STAGE_DIGEST_TIMEOUT_MS = 60 * 1000;

/** 现场端口与既有服务端口一律回避。 */
const RESERVED_PORTS = new Set([3080, 3081, 7390, 8757]);
const HOST_PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
const SANDBOX_PROFILE = '(version 1)(allow default)(deny network-outbound)(deny network-inbound)'
  + '(allow network-outbound (remote ip "localhost:*"))(allow network-inbound (local ip "localhost:*"))';
/** 随包唯一角色与默认主题；冒烟种子即公开版的冷装默认配置。 */
const DEFAULT_CHARACTER = 'dafeiyu';
const DEFAULT_TEMPLATE = 'default';
const OWNER_URL_PATTERN = (port) =>
  new RegExp(`dsh web:\\s*(http://127\\.0\\.0\\.1:${port}/\\?token=[A-Za-z0-9_-]+)`);

const BOOLEAN_FLAGS = new Set(['allow-reseed']);

function parseFlags(argv) {
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith('--')) throw new Error(`未知参数：${key}`);
    const name = key.slice(2);
    if (BOOLEAN_FLAGS.has(name)) { flags[name] = true; continue; }
    flags[name] = argv[++index] ?? '';
  }
  return flags;
}

async function pickFreePort() {
  const net = await import('node:net');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = await new Promise((done) => {
      const server = net.createServer();
      server.listen(0, '127.0.0.1', () => {
        const { port: picked } = server.address();
        server.close(() => done(picked));
      });
    });
    if (!RESERVED_PORTS.has(port)) return port;
  }
  throw new Error('连续 20 次都拿到被保留的端口，放弃');
}

async function memberDigest(archive, member) {
  const child = archiveMemberStream(archive, member);
  const hash = createHash('sha256');
  const ended = new Promise((done, reject) => { child.once('error', reject); child.once('close', done); });
  for await (const chunk of child.stdout) hash.update(chunk);
  const status = await ended;
  if (status !== 0) throw new Error(`归档成员不可读：${member}`);
  return hash.digest('hex');
}

/** 宿主进程当前监听的本地 TCP 端口（无监听时 lsof 退出非零）。 */
async function listeningPorts(pid) {
  const out = await run('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN']);
  const ports = new Set();
  for (const line of out.split('\n')) {
    const match = line.match(/127\.0\.0\.1:(\d+)/);
    if (match) ports.add(Number(match[1]));
  }
  return [...ports].sort((a, b) => a - b);
}

/**
 * node_modules/.bin/dsh 的两种安装形态：pnpm 低版本/软链形态是直指 JS 入口的
 * 可执行脚本（node shebang），pnpm 12 可能落成 POSIX sh shim。按首行 shebang
 * 选择解释器，两种形态都能以同一命令行冷启动。
 */
async function dshLaunchCommand(harnessRoot) {
  const binPath = 'node_modules/.bin/dsh';
  const head = Buffer.alloc(80);
  const handle = await open(join(harnessRoot, binPath), 'r');
  try { await handle.read(head, 0, 80, 0); } finally { await handle.close(); }
  const firstLine = head.toString('utf8').split('\n')[0].trim();
  const isShellShim = firstLine.startsWith('#!') && /\bsh\b/.test(firstLine) && !firstLine.includes('node');
  return isShellShim ? ['/bin/sh', [binPath]] : ['node', [binPath]];
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const required = ['archive', 'harness-root', 'expect-identity'];
  const missing = required.filter((name) => !flags[name]);
  if (missing.length) throw new Error(`缺少参数：--${missing.join(' --')}`);
  const archive = flags.archive;
  const harnessRoot = flags['harness-root'];
  const expected = assertHex64(flags['expect-identity'], 'expect-identity');

  const identity = await archiveIdentity(archive);
  if (identity !== expected) throw new Error(`安装身份不符：实际 ${identity}，期望 ${expected}`);
  const stageSha = await memberDigest(archive, 'plugin/lib/stage.js');

  if (!await exists(join(harnessRoot, 'node_modules', '.bin', 'dsh'))) {
    throw new Error('Harness 工作区缺少 node_modules/.bin/dsh；请先完成安装');
  }

  // 优先用 /private/tmp 的物理短路径：长 TMPDIR 会撞上 Chrome 的
  // Unix 单实例套接字路径长度限制（local-trial 实测）。
  let shortTemp = tmpdir();
  try { if ((await stat('/private/tmp')).isDirectory()) shortTemp = '/private/tmp'; } catch { /* 保留默认 */ }
  const workdir = flags.workdir
    ? await mkdtemp(join(flags.workdir, 'dsh-smoke-'))
    : await mkdtemp(join(shortTemp, 'dsh-smoke-'));
  const home = join(workdir, 'home');
  const dataDir = join(harnessRoot, '.dsh', 'dsh-livestream');
  await mkdir(home, { recursive: true, mode: 0o700 });
  await mkdir(dataDir, { recursive: true, mode: 0o700 });

  const webPort = await pickFreePort();
  const stagePort = await pickFreePort();
  const result = { identity, webPort, stagePort, stageSha256: stageSha };
  const logPattern = OWNER_URL_PATTERN(webPort);
  const settingsPath = join(dataDir, 'settings.json');
  // 舞台凭据取自 settings.json（种子或既有值）；宿主 web API 不接受 ?token=，
  // 这与 local-trial 的现场口径一致：owner/stage URL 自带舞台 token。
  let settings;
  if (await exists(settingsPath)) {
    if (!flags['allow-reseed']) {
      settings = JSON.parse(await readFile(settingsPath, 'utf8'));
      result.reusedSettings = true;
    } else {
      settings = {
        stagePort, stageToken: `isolated-${randomBytes(12).toString('hex')}`,
        character: DEFAULT_CHARACTER, template: DEFAULT_TEMPLATE, livePlatform: 'douyin',
      };
      await writeFile(settingsPath, JSON.stringify(settings, null, 2), { mode: 0o600 });
    }
  } else {
    settings = {
      stagePort, stageToken: `isolated-${randomBytes(12).toString('hex')}`,
      character: DEFAULT_CHARACTER, template: DEFAULT_TEMPLATE, livePlatform: 'douyin',
    };
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeFile(settingsPath, JSON.stringify(settings, null, 2), { mode: 0o600 });
  }
  if (!settings.stageToken || typeof settings.stageToken !== 'string') {
    throw new Error('settings.json 缺少可用的 stageToken');
  }
  const stageQuery = `?token=${encodeURIComponent(settings.stageToken)}`;

  const logPath = join(workdir, 'host.log');
  const log = openSync(logPath, 'w');
  const exitInfo = { code: null, signal: null };
  const [launchBin, launchArgs] = await dshLaunchCommand(harnessRoot);
  const child = spawn('sandbox-exec', ['-p', SANDBOX_PROFILE, launchBin, ...launchArgs, 'web',
    '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], {
    cwd: harnessRoot, detached: true, stdio: ['ignore', log, log],
    env: {
      PATH: HOST_PATH, HOME: home, TMPDIR: workdir, DSH_HOME: join(harnessRoot, '.dsh'),
      DSH_TELEMETRY_MODE: 'DISABLED', DSH_LIVESTREAM_LOCAL_REHEARSAL: '1',
      DSH_LIVESTREAM_TTS_BACKEND: 'macos', LC_ALL: 'en_US.UTF-8',
    },
  });
  child.once('exit', (code, signal) => { exitInfo.code = code; exitInfo.signal = signal; });
  const waitForExit = (ms) => new Promise((done) => {
    if (exitInfo.code !== null || exitInfo.signal !== null) done(true);
    else {
      const timer = setTimeout(() => done(false), ms);
      child.once('exit', () => { clearTimeout(timer); done(true); });
    }
  });
  let mainError = null;
  let killError = null;
  try {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    let ownerUrl = null;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`冷宿主提前退出，code=${child.exitCode} signal=${child.signalCode}；日志：${logPath}`);
      }
      const text = await readFile(logPath, 'utf8').catch(() => '');
      const match = text.match(logPattern);
      if (match) { ownerUrl = match[1]; break; }
      await new Promise((done) => setTimeout(done, POLL_INTERVAL_MS));
    }
    if (!ownerUrl) throw new Error(`冷宿主 ${READY_TIMEOUT_MS}ms 内未就绪；日志：${logPath}`);

    // 以宿主实际监听为准（settings 的 stagePort 只是预期值；0 表示随机）。
    const discovered = await listeningPorts(child.pid);
    result.discoveredListeners = discovered;
    const stageOriginPort = discovered.find((port) => port !== webPort) ?? stagePort;
    result.stageOriginPort = stageOriginPort;
    const stageOrigin = `http://127.0.0.1:${stageOriginPort}`;

    const authorized = await fetch(`${stageOrigin}/stage.js${stageQuery}`, { signal: AbortSignal.timeout(15_000) });
    if (!authorized.ok) throw new Error(`带凭据舞台请求失败：HTTP ${authorized.status}`);
    const body = Buffer.from(await authorized.arrayBuffer());
    result.servedStageSha256 = createHash('sha256').update(body).digest('hex');
    if (result.servedStageSha256 !== stageSha) throw new Error('所服舞台字节与归档不符');

    const unauthorized = await fetch(`${stageOrigin}/stage.js`, { signal: AbortSignal.timeout(15_000) });
    result.unauthorizedStatus = unauthorized.status;
    if (unauthorized.status !== 401) throw new Error(`无凭据舞台应 401，实际 ${unauthorized.status}`);
  } catch (error) {
    mainError = error;
  }
  // 收尾：SIGTERM → 宽限 → SIGKILL；组已消失（ESRCH）说明宿主已自行退出。
  if (exitInfo.code === null && exitInfo.signal === null) {
    try { process.kill(-child.pid, 'SIGTERM'); } catch (error) { killError = error; }
    const exited = await waitForExit(EXIT_GRACE_MS);
    if (!exited) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 组已消失 */ }
      await waitForExit(EXIT_GRACE_MS);
    }
  }
  result.hostExit = exitInfo.code !== null ? exitInfo.code : `signal:${exitInfo.signal}`;
  const stillListening = await listeningPorts(child.pid).catch(() => []);
  result.ownedListenersReleased = exitInfo.code !== null || exitInfo.signal !== null
    ? stillListening.length === 0 : false;
  if (mainError) {
    const text = await readFile(logPath, 'utf8').catch(() => '');
    const redacted = text.replace(/([?&](?:token|ls)=)[^\s&]+/g, '$1<redacted>');
    console.error(`冒烟失败：${mainError.message}\n宿主退出：${result.hostExit} kill=${killError ? killError.code : 'sent'}\n日志尾部：\n${redacted.slice(-2000)}`);
    await rm(workdir, { recursive: true, force: true });
    process.exit(1);
  }
  if (!result.ownedListenersReleased) throw new Error('冷宿主退出后仍有监听残留');
  await rm(workdir, { recursive: true, force: true });
  console.log(JSON.stringify(result));
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
