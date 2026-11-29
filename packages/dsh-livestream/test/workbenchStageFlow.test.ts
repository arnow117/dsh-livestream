import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { OwnedServiceProcess } from '../src/dsh/workbenchServiceProcess';
import type { WorkbenchView } from '../src/shared/workbench';

/**
 * FEAT-018 T004 定向宿主主流程：同一实装（真实 src/dsh/index 宿主路由 + 真实独占
 * 服务进程）在采集停止时检查房间 → 从未开播开始本地舞台（开始动作内按需准备并
 * 真实试音）→ 舞台运行中点「连接弹幕」才启动采集并接通 → 采集进程死亡后舞台
 * 仍维持 → 下播收尾。合成采集桥与语音服务是本任务独占的本机 fixture（回环地址），
 * 安装布局沿用租约用例验证过的 versioned 结构，服务生命周期走同一原操作台账。
 */

const environment = { ...process.env };
let root = '';
let routes = new Map<string, (request: Request) => Response | Promise<Response>>();
let runtime: typeof import('../src/dsh/runtime');
const disposers: Array<() => void | Promise<void>> = [];
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

// 回环采集桥：/api/stats、匿名账号、房间 live，以及订阅用的 /ws（__connected + live）。
const collectorFixture = `const http=require('node:http');const {WebSocketServer}=require(process.env.WB_FIXTURE_WS_MODULE);
const server=http.createServer((req,res)=>{res.setHeader('content-type','application/json');
const url=new URL(req.url,'http://127.0.0.1');
if(url.pathname==='/api/stats')return res.end(JSON.stringify({uptimeSec:1}));
if(url.pathname==='/api/accounts')return res.end(JSON.stringify({accounts:[{id:'fixture-anonymous',name:'dsh-livestream-anonymous-fixture',hasCookie:false,hasLogin:false}]}));
if(url.pathname==='/__pid')return res.end(JSON.stringify({pid:process.pid}));
const room=/^\\/api\\/rooms\\/(\\d+)$/.exec(url.pathname);
if(room)return res.end(JSON.stringify({room:{roomId:room[1],status:'live',startedAt:Date.now()}}));
res.writeHead(404);res.end('{}')});
const sockets=new WebSocketServer({server});
sockets.on('connection',(socket,request)=>{
const roomId=new URL(request.url,'http://127.0.0.1').searchParams.get('roomId')||'0';
socket.send(JSON.stringify({type:'__connected',roomId,room:{roomId,status:'live'}}))});
server.listen(Number(process.env.DYHUB_PORT),'127.0.0.1');
process.on('SIGTERM',()=>server.close(()=>process.exit(0)))`;

// 回环语音服务：/v1/status 就绪；任务直接 completed；音频是一小段合法 WAV。
// 以绝对路径直接 spawn，需要 shebang。
const voiceFixture = `#!/usr/bin/env node
const http=require('node:http');
const argv=process.argv;const listen=argv[argv.indexOf('--listen')+1]||'';
const rate=16000;const samples=Math.floor(rate*0.3);
const wav=Buffer.alloc(44+samples*2);
wav.write('RIFF',0);wav.writeUInt32LE(wav.length-8,4);wav.write('WAVE',8);
wav.write('fmt ',12);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);
wav.writeUInt32LE(rate,24);wav.writeUInt32LE(rate*2,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);
wav.write('data',36);wav.writeUInt32LE(samples*2,40);
const server=http.createServer((req,res)=>{
const url=new URL(req.url,'http://127.0.0.1');
if(req.headers.authorization!==\`Bearer \${process.env.YOVOICE_API_TOKEN}\`){res.writeHead(401);return res.end('{}')}
if(url.pathname==='/v1/status')return res.end(JSON.stringify({ready:true,runtimeVersion:'fixture',engineVersion:'fixture'}));
const job=/^\\/v1\\/jobs\\/([0-9a-f]+)$/.exec(url.pathname);
if(job)return res.end(JSON.stringify({requestId:job[1],status:'completed',downloadPath:'/v1/audio/synth'}));
if(url.pathname==='/v1/audio/synth'){res.writeHead(200,{'content-type':'audio/wav'});return res.end(wav)}
res.writeHead(404);res.end('{}')});
server.listen(Number(listen.split(':')[1]),'127.0.0.1');
process.on('SIGTERM',()=>server.close(()=>process.exit(0)))`;

const call = async (path: string, init?: RequestInit) => {
  const handler = routes.get(`/api/dsh-livestream${path}`);
  if (!handler) throw new Error(`missing route ${path}`);
  return handler(new Request(`http://127.0.0.1/api/dsh-livestream${path}`, init));
};
const postJson = async (path: string, body: unknown) => (await call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json() as Promise<Record<string, any>>;
const readState = async () => (await (await call('/state')).json()) as Promise<Record<string, any>>;
const view = async () => (await readState()).workbench as WorkbenchView;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'wb-stage-flow-'));
  const home = join(root, '.dsh');
  mkdirSync(join(home, 'dsh-livestream'), { recursive: true });
  writeFileSync(join(home, 'dsh-livestream', 'settings.json'), JSON.stringify({
    livePlatform: 'douyin', douyinRoomId: '90071992547409931234', stagePort: 0,
  }));
  // 与租约用例一致的 versioned 安装布局：安装租约有效，服务生命周期与原操作台账真实运行。
  const launcherEntry = join(root, 'launcher.mjs');
  await build({ entryPoints: ['src/dsh/workbenchServiceProcess.ts'], outfile: launcherEntry, bundle: true, platform: 'node', format: 'esm', target: 'node22' });
  const base = join(root, 'workbench');
  const pluginPackage = JSON.stringify({ name: 'dsh-livestream', version: '0.0.0-stage-flow' });
  const index = 'fixture host';
  const contents = JSON.stringify({ files: { 'plugin/package.json': sha256(pluginPackage), 'plugin/lib/index.js': sha256(index) } });
  const identity = sha256(contents);
  const versionRoot = join(base, 'versions', identity);
  const plugin = join(versionRoot, 'plugin');
  mkdirSync(join(plugin, 'lib'), { recursive: true });
  mkdirSync(join(versionRoot, 'browser.app', 'Contents'), { recursive: true });
  mkdirSync(join(versionRoot, 'collector-data'), { recursive: true });
  mkdirSync(join(versionRoot, 'voice-data'), { recursive: true });
  writeFileSync(join(plugin, 'package.json'), pluginPackage);
  writeFileSync(join(plugin, 'lib', 'index.js'), index);
  writeFileSync(join(versionRoot, 'browser.app', 'Contents', 'browser'), 'fixture browser');
  writeFileSync(join(versionRoot, 'collector-fixture.cjs'), collectorFixture);
  writeFileSync(join(versionRoot, 'voice-fixture.cjs'), voiceFixture);
  chmodSync(join(versionRoot, 'voice-fixture.cjs'), 0o755);
  const manifest = {
    schemaVersion: 1, candidateId: 'stage-flow-fixture', candidateVersion: '0.0.0-stage-flow', installedAt: '2026-01-01T00:00:00Z',
    root: versionRoot, contract: '1',
    collector: { entry: 'collector-fixture.cjs', dataDir: 'collector-data', version: 'fixture' },
    voice: { cli: 'voice-fixture.cjs', dataDir: 'voice-data', version: 'fixture' },
    browser: { executable: 'browser.app/Contents/browser', version: 'fixture' },
    media: { ffmpeg: '/opt/homebrew/bin/ffmpeg', ffprobe: '/opt/homebrew/bin/ffprobe' },
  };
  const runtimeManifest = JSON.stringify(manifest);
  writeFileSync(join(versionRoot, 'workbench.json'), runtimeManifest);
  writeFileSync(join(versionRoot, '.contents-manifest.json'), contents);
  writeFileSync(join(versionRoot, '.publication-ready.json'), JSON.stringify({ identity, runtimeSha256: sha256(runtimeManifest) }));
  symlinkSync(`versions/${identity}`, join(base, 'current'));
  process.env.DSH_HOME = home;
  process.env.DSH_LIVESTREAM_PACKAGE_DIR = plugin;
  process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL = '1';
  process.env.DSH_LIVESTREAM_TTS_BACKEND = 'yovoice';
  process.env.WB_FIXTURE_WS_MODULE = createRequire(import.meta.url).resolve('ws');
  const host = await import('../src/dsh/index');
  runtime = await import('../src/dsh/runtime');
  // 与租约用例相同：两个服务槽用真实 launcher 句柄跑回环 fixture，收尾按原操作台账结算。
  for (const id of ['collector', 'voice']) Reflect.get(runtime.workbench.services, id).process = new OwnedServiceProcess(launcherEntry);
  // 生命周期 effect 与全部路由标签（fetch.register 过滤到本流程需要的路由）。
  const wanted = new Set([
    'dsh-livestream credentials', 'dsh-livestream stage server', 'dsh-livestream show', 'dsh-livestream room control',
    'rehearsal', 'state', 'operations', 'room control', 'settings', 'public chat', 'session context recheck',
    'sessions', 'query cancel', 'tts preview', 'workbench',
    'voice upload', 'voice preview', 'voice save', 'voice apply', 'voice remove',
    'connect', 'disconnect', 'collector stop', 'onair', 'offair', 'broadcast start', 'broadcast stop', 'obs check',
    'account', 'login start', 'login poll', 'orders', 'owner', 'guest', 'say', 'simulate', 'events',
  ]);
  const routesWanted = new Set(['/api/dsh-livestream/state', '/api/dsh-livestream/settings', '/api/dsh-livestream/workbench', '/api/dsh-livestream/sessions', '/api/dsh-livestream/onair', '/api/dsh-livestream/offair', '/api/dsh-livestream/connect', '/api/dsh-livestream/disconnect', '/api/dsh-livestream/room-control']);
  host.apply({
    effect(effect: () => unknown, label?: string) {
      if (!label || !wanted.has(label)) return;
      const dispose = effect() as () => void | Promise<void>;
      disposers.push(() => { try { void dispose?.(); } catch { /* fixture teardown */ } });
    },
    provide() {},
    get(name: string) {
      if (name === 'workspaceRegistry') return { get: (id: string) => id === 'fixture-workspace' ? { path: root, sessionIds: [] } : undefined };
      if (name === 'sessionController') return { create: async (request: { sessionId: string; agentPreset: string }) => ({ sessionId: String(request.sessionId), agentPreset: request.agentPreset }) };
      return undefined;
    },
    connection: { fetch: { register(route: { path: string; fetch: (request: Request) => Response | Promise<Response> }) {
      if (routesWanted.has(route.path)) routes.set(route.path, route.fetch);
      return () => {};
    } } },
  });
  for (let i = 0; i < 150 && !(new URL((await readState()).stageUrl).port > 0); i++) await new Promise((resolve) => setTimeout(resolve, 20));
}, 120_000);

afterAll(async () => {
  try { await runtime.workbench.stopServices(); } catch { /* offair already settled what it could */ }
  for (const dispose of disposers.reverse()) { try { await dispose(); } catch { /* fixture teardown */ } }
  vi.restoreAllMocks();
  process.env = environment;
  rmSync(root, { recursive: true, force: true });
});

describe('T004 分步准备：检查房间 → 开始本地舞台 → 连接弹幕', () => {
  it('同一实装：采集停止时检查房间并直接开始舞台，连接弹幕才启动采集，采集死亡后舞台维持', async () => {
    // 初始：两项独占服务都没跑、房间未检查
    expect((await view()).services.collector.state).toBe('stopped');
    expect((await view()).services.voice.state).toBe('stopped');
    // ① 检查房间只核对已保存的房间号，不启动采集，也不声称在播
    const checked = await postJson('/workbench', { action: 'check-room' });
    expect(checked.workbench.room).toMatchObject({ state: 'ready', roomId: '90071992547409931234' });
    expect(checked.workbench.services.collector.state).toBe('stopped');
    // ② 开始本地舞台：语音在开始动作内按需准备并真实试音（fixture 语音服务 + 实际编码）
    const start = await postJson('/workbench', { action: 'start-show' });
    expect(start.ok, JSON.stringify(start)).toBe(true);
    expect(typeof start.operationId).toBe('string');
    expect(start.workbench.voice.state).toBe('ready');
    expect(start.workbench.services.voice.state).toBe('running');
    expect(start.workbench.services.collector.state).toBe('stopped');
    // ③ 会话与开播：采集仍未运行、抖音未开播，舞台独立开始
    const created = await postJson('/sessions', { operationId: start.operationId, workspaceId: 'fixture-workspace' });
    expect(created.ok).toBe(true);
    const onair = await postJson('/onair', { sessionId: created.sessionId });
    expect(onair.ok).toBe(true);
    expect(runtime.show.isOnAir).toBe(true);
    // ④ 连接弹幕：舞台已运行时完成；采集在这个动作里才启动并接通
    expect((await view()).services.collector.state).toBe('stopped');
    const before = await readState();
    const prepareCollector = runtime.workbench.ensureCollector.bind(runtime.workbench);
    let reportStarted!: () => void;
    let releaseConnection!: () => void;
    const collectorStarted = new Promise<void>((resolve) => { reportStarted = resolve; });
    const waitForCancellation = new Promise<void>((resolve) => { releaseConnection = resolve; });
    vi.spyOn(runtime.workbench, 'ensureCollector').mockImplementationOnce(async () => {
      await prepareCollector();
      reportStarted();
      await waitForCancellation;
    });
    const cancelled = call('/connect', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ controlRevision: before.roomControl.controlRevision }),
    });
    await Promise.race([collectorStarted, cancelled.then(() => { throw new Error('采集未进入等待取消的阶段'); })]);
    try {
      expect((await postJson('/disconnect', { controlRevision: before.roomControl.controlRevision })).ok).toBe(true);
    } finally { releaseConnection(); }
    expect((await cancelled).status).toBe(409);
    expect(runtime.show.status().live.state).toBe('idle');
    expect(runtime.show.isOnAir).toBe(true);
    const current = await readState();
    const connected = await postJson('/connect', { controlRevision: current.roomControl.controlRevision });
    expect(connected.ok).toBe(true);
    await vi.waitFor(() => expect(runtime.show.status().live.state).toBe('connected'), { timeout: 20_000 });
    expect((await view()).services.collector.state).toBe('running');
    const polled = await (await call('/room-control')).json() as { roomControl: { collector: string } };
    expect(polled.roomControl.collector).toBe('live');
    // ⑤ 采集进程死亡：弹幕失效待核对，本地舞台保持运行，语音不受影响
    const endpoint = runtime.workbench.services?.collectorEndpoint;
    expect(endpoint).toBeTruthy();
    const pid = Number(((await (await fetch(`${endpoint}/__pid`)).json()) as { pid: number }).pid);
    process.kill(pid, 'SIGKILL');
    await vi.waitFor(() => expect(runtime.show.status().live.state).toBe('error'), { timeout: 60_000 });
    expect(runtime.show.isOnAir).toBe(true);
    expect((await view()).services.voice.state).toBe('running');
    // ⑥ 下播收尾：场次结束、语音独占进程退出；失败采集的终态按原操作呈现
    const off = await postJson('/offair', {});
    expect(off.ok).toBe(true);
    expect(runtime.show.isOnAir).toBe(false);
    const finalView = await view();
    expect(finalView.services.voice.state).toBe('stopped');
    expect(['stopped', 'unknown']).toContain(finalView.services.collector.state);
  }, 240_000);
});
