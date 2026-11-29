import { createServer } from 'node:net';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { OwnedServiceProcess, type ServiceReceiptBinding } from './workbenchServiceProcess';
import type { WorkbenchJournal } from './workbenchJournal';
import type { WorkbenchAssetView, WorkbenchServiceId, WorkbenchServiceView } from '../shared/workbench';

/**
 * 工作台的两项独占服务（FEAT-018）：抖音采集器与本地语音。
 *
 * 两者都由本机安装件里的固定版本提供，由这里按进程组拥有：启动、停止、版本与
 * 可用性都以实测的进程身份和协议结果为准，不按进程名或端口猜测归属。
 */

/** 安装件写在本机的运行清单。相对路径都相对 root。 */
export interface WorkbenchInstallManifest {
  schemaVersion: 1;
  candidateId: string;
  candidateVersion: string;
  installedAt: string;
  root: string;
  contract: string;
  collector: { entry: string; dataDir: string; version: string };
  voice: { cli: string; dataDir: string; version: string };
  browser: { executable: string; version: string };
  media: { ffmpeg: string; ffprobe: string };
}

const INSTALL_MANIFEST = 'workbench.json';
const START_TIMEOUT_MS = 45_000;
const PROBE_TIMEOUT_MS = 5_000;

const json = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

export type InstallManifestResult =
  | { state: 'installed'; manifest: WorkbenchInstallManifest }
  | { state: 'legacy' | 'invalid' };

/** An installed path with a missing or invalid manifest must not enter legacy mode. */
export function readInstallManifest(packageDir: string): InstallManifestResult {
  const packageParent = dirname(resolve(packageDir));
  const installedPath = basename(resolve(packageDir)) === 'plugin' && (
    basename(packageParent) === 'workbench' || basename(packageParent) === 'current'
    || basename(dirname(packageParent)) === 'versions'
  );
  for (const dir of [packageDir, dirname(packageDir)]) {
    const file = join(dir, INSTALL_MANIFEST);
    try {
      if (!lstatSync(file).isFile()) return { state: 'invalid' };
      const parsed = json(JSON.parse(readFileSync(file, 'utf8')));
      if (!parsed || parsed.schemaVersion !== 1) return { state: 'invalid' };
      const manifest = parsed as unknown as WorkbenchInstallManifest;
      const strings = [manifest.root, manifest.candidateId, manifest.candidateVersion, manifest.installedAt,
        manifest.contract, manifest.collector?.entry, manifest.collector?.dataDir, manifest.collector?.version,
        manifest.voice?.cli, manifest.voice?.dataDir, manifest.voice?.version,
        manifest.browser?.executable, manifest.browser?.version, manifest.media?.ffmpeg, manifest.media?.ffprobe];
      if (strings.some((value) => typeof value !== 'string' || !value) || !isAbsolute(manifest.root)) return { state: 'invalid' };
      return { state: 'installed', manifest };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { state: 'invalid' };
    }
  }
  return { state: installedPath ? 'invalid' : 'legacy' };
}

/** 相对路径按 root 解析；绝对路径原样使用（系统 ffmpeg 等）。 */
export function resolveInstallPath(root: string, value: string): string {
  return isAbsolute(value) ? value : resolve(root, value);
}

/** 分配一个当前空闲的本机回环端口。 */
export function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.on('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => {
        if (port > 0) resolvePort(port);
        else rejectPort(new Error('无法分配本机端口'));
      });
    });
  });
}

async function probeJson(url: string, headers: Record<string, string> = {}, timeoutMs = PROBE_TIMEOUT_MS): Promise<unknown | null> {
  try {
    const response = await fetch(url, { redirect: 'error', headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/** Read-only listener proof. A response on the selected port alone is not ownership. */
export async function ownedListener(processHandle: OwnedServiceProcess, port: number): Promise<boolean> {
  const pid = processHandle.livePid;
  if (process.platform !== 'darwin' || pid === null || !Number.isInteger(port) || port < 1 || port > 65535) return false;
  const output = await new Promise<string | null>((resolve) => {
    execFile('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'], { timeout: 2_000, maxBuffer: 64 * 1024 }, (error, stdout) => {
      resolve(error ? null : stdout);
    });
  });
  if (output === null || processHandle.livePid !== pid) return false;
  const pids = output.split('\n').filter((line) => line.startsWith('p'));
  return pids.length === 1 && pids[0] === `p${pid}`;
}

export interface WorkbenchServiceOptions {
  manifest: WorkbenchInstallManifest;
  journal: WorkbenchJournal;
  log?: (level: 'info' | 'warn', message: string) => void;
  installation?: { packageDir: string; home: string };
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** The installer locks this same inode. It must never be unlinked on release. */
class InstallationLease {
  private fd: number | null = null;
  private readonly packageRoot: string | null;
  private readonly runtimeHash: string | null;
  private readonly entryHash: string | null;
  constructor(private readonly home: string, packageDir: string, private readonly manifest: WorkbenchInstallManifest) {
    try {
      this.packageRoot = realpathSync(packageDir);
      const runtime = readFileSync(join(dirname(this.packageRoot), INSTALL_MANIFEST));
      if (JSON.stringify(JSON.parse(runtime.toString('utf8'))) !== JSON.stringify(manifest)) throw new Error();
      this.runtimeHash = sha256(runtime);
      this.entryHash = sha256(readFileSync(join(this.packageRoot, 'lib', 'index.js')));
    } catch { this.packageRoot = null; this.runtimeHash = null; this.entryHash = null; }
  }
  get descriptor(): number | undefined { return this.fd ?? undefined; }
  acquire(): void {
    if (this.fd !== null) { this.verifyHeld(); return; }
    let fd: number | null = null;
    try {
      const home = realpathSync(this.home);
      if (basename(home) !== '.dsh' || process.platform !== 'darwin') throw new Error();
      const lockDir = join(home, 'workbench-locks');
      mkdirSync(lockDir, { recursive: true, mode: 0o700 });
      const lockDirInfo = lstatSync(lockDir);
      if (!lockDirInfo.isDirectory() || realpathSync(lockDir) !== lockDir || lockDirInfo.uid !== process.getuid?.() || (lockDirInfo.mode & 0o022)) throw new Error();
      const lockPath = join(lockDir, 'installation.lock');
      fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      const opened = fstatSync(fd);
      const named = lstatSync(lockPath);
      const exact = fstatSync(fd, { bigint: true });
      const exactNamed = lstatSync(lockPath, { bigint: true });
      if (!opened.isFile() || !named.isFile() || opened.nlink !== 1 || opened.uid !== process.getuid?.() || (opened.mode & 0o077) || exact.dev !== exactNamed.dev || exact.ino !== exactNamed.ino) throw new Error();
      const lock = spawnSync('/usr/bin/lockf', ['-st', '0', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
      if (lock.status === 75) throw new Error('busy');
      if (lock.status !== 0) throw new Error();
      const lockedName = lstatSync(lockPath, { bigint: true });
      if (lockedName.dev !== exact.dev || lockedName.ino !== exact.ino || opened.nlink !== 1) throw new Error();
      this.verify(home);
      this.fd = fd;
      fd = null;
    } catch (error) {
      if (fd !== null) closeSync(fd);
      throw new Error(error instanceof Error && error.message === 'busy'
        ? '安装或其他工作台正在使用该安装，请稍后重试'
        : '安装版本已变更或无法验证，请重新加载工作台并核对安装');
    }
  }
  private verifyHeld(): void {
    if (this.fd === null) throw new Error('没有安装锁');
    const home = realpathSync(this.home);
    const lockPath = join(home, 'workbench-locks', 'installation.lock');
    const opened = fstatSync(this.fd);
    const named = lstatSync(lockPath);
    const exact = fstatSync(this.fd, { bigint: true });
    const exactNamed = lstatSync(lockPath, { bigint: true });
    if (!opened.isFile() || !named.isFile() || opened.nlink !== 1 || opened.uid !== process.getuid?.() || (opened.mode & 0o077) || exact.dev !== exactNamed.dev || exact.ino !== exactNamed.ino) throw new Error('安装锁身份已变化');
    this.verify(home);
  }
  /** A synchronous journal commit may borrow the service lease, but releases only its own acquisition. */
  guardWrite(): () => void {
    const borrowed = this.fd !== null;
    this.acquire();
    return () => { if (!borrowed) this.release(); };
  }
  receiptBinding(serviceId: WorkbenchServiceId, startOpId: string, instanceId: string): ServiceReceiptBinding {
    this.verifyHeld();
    const installationId = basename(this.manifest.root);
    if (!/^[a-f0-9]{64}$/.test(installationId) || this.fd === null) throw new Error('安装身份无法绑定原操作');
    const home = realpathSync(this.home);
    const directory = join(home, 'workbench-receipts');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const info = lstatSync(directory);
    if (!info.isDirectory() || realpathSync(directory) !== directory || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new Error('原服务回执目录归属不可验证');
    const lock = fstatSync(this.fd, { bigint: true });
    return { directory, lockPath: join(home, 'workbench-locks', 'installation.lock'), installationId, serviceId, startOpId, instanceId, lockDev: lock.dev.toString(), lockIno: lock.ino.toString() };
  }
  private verify(home: string): void {
    const base = join(dirname(home), 'workbench');
    const root = this.manifest.root;
    if (!this.packageRoot || !this.runtimeHash || !this.entryHash || realpathSync(base) !== base ||
        realpathSync(root) !== root || this.packageRoot !== join(root, 'plugin') ||
        realpathSync(this.packageRoot) !== this.packageRoot ||
        !lstatSync(join(root, INSTALL_MANIFEST)).isFile() ||
        sha256(readFileSync(join(root, INSTALL_MANIFEST))) !== this.runtimeHash ||
        sha256(readFileSync(join(this.packageRoot, 'lib', 'index.js'))) !== this.entryHash) throw new Error();
    const current = join(base, 'current');
    let target: string | null = null;
    try { target = readlinkSync(current); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (root === base) {
      if (target !== null && target !== '.') throw new Error();
      const seal = join(base, '.legacy-publication.json');
      if (existsSync(seal)) {
        const hashes = JSON.parse(readFileSync(seal, 'utf8')) as Record<string, string>;
        if (hashes['workbench.json'] !== this.runtimeHash ||
            hashes['plugin/lib/index.js'] !== sha256(readFileSync(join(this.packageRoot, 'lib', 'index.js')))) throw new Error();
      }
    } else {
      const identity = basename(root);
      if (!/^[a-f0-9]{64}$/.test(identity) || root !== join(base, 'versions', identity) || target !== `versions/${identity}`) throw new Error();
      const marker = JSON.parse(readFileSync(join(root, '.publication-ready.json'), 'utf8')) as Record<string, string>;
      const contents = readFileSync(join(root, '.contents-manifest.json'));
      const files = (JSON.parse(contents.toString('utf8')) as { files: Record<string, string> }).files;
      if (marker.identity !== identity || sha256(contents) !== identity || marker.runtimeSha256 !== this.runtimeHash ||
          files['plugin/lib/index.js'] !== this.entryHash) throw new Error();
      for (const [name, hash] of Object.entries(files)) {
        if (!name.startsWith('plugin/')) continue;
        const file = resolve(root, name);
        if (!file.startsWith(`${this.packageRoot}/`) || realpathSync(file) !== file ||
            !lstatSync(file).isFile() || sha256(readFileSync(file)) !== hash) throw new Error();
      }
    }
    const pkg = JSON.parse(readFileSync(join(this.packageRoot, 'package.json'), 'utf8')) as { name?: string; version?: string };
    if (pkg.name !== 'dsh-livestream' || pkg.version !== this.manifest.candidateVersion) throw new Error();
  }
  release(): void { if (this.fd !== null) { closeSync(this.fd); this.fd = null; } }
}

interface ServiceSlot {
  id: WorkbenchServiceId;
  process: OwnedServiceProcess;
  endpoint: string | null;
  version: string | null;
  reason: string | null;
  accepting: boolean;
  startedAt: number | null;
  state: WorkbenchServiceView['state'];
  startRecordId: string | null;
  stopRecordId: string | null;
  stopPromise: Promise<void> | null;
}

export class WorkbenchServices {
  private readonly manifest: WorkbenchInstallManifest;
  private readonly journal: WorkbenchJournal;
  private readonly log: (level: 'info' | 'warn', message: string) => void;
  private readonly collector: ServiceSlot;
  private readonly voice: ServiceSlot;
  /** 本次独占语音实例的随机令牌，仅保留在宿主内存。 */
  private voiceToken = '';
  private lifecycleRevision = 0;
  private readonly lease: InstallationLease | null;
  private startsInFlight = 0;
  private stopsInFlight = 0;
  private reconciliation: Promise<void> | null = null;
  /** 在途启动的合流点：后来的 start 等它结束，再按需补缺的那项。 */
  private startPromise: Promise<void> | null = null;

  constructor(options: WorkbenchServiceOptions) {
    this.manifest = options.manifest;
    this.journal = options.journal;
    this.log = options.log ?? (() => {});
    this.lease = options.installation ? new InstallationLease(options.installation.home, options.installation.packageDir, this.manifest) : null;
    if (this.lease) this.journal.setWriteGuard(() => this.lease!.guardWrite());
    this.collector = this.slot('collector');
    this.voice = this.slot('voice');
  }

  private slot(id: WorkbenchServiceId): ServiceSlot {
    return { id, process: new OwnedServiceProcess(), endpoint: null, version: null, reason: null, accepting: false, startedAt: null, state: 'stopped', startRecordId: null, stopRecordId: null, stopPromise: null };
  }

  get collectorEndpoint(): string | null { return this.collector.endpoint; }
  get voiceEndpoint(): string | null { return this.voice.endpoint; }
  get collectorInstanceId(): string { return this.collector.process.instanceId; }
  get voiceInstanceId(): string { return this.voice.process.instanceId; }

  /** 工作台自己启动的语音实例：地址与令牌（令牌只在宿主内部使用）。 */
  voiceService(): { url: string; token: string } | null {
    if (!this.voice.endpoint) return null;
    return { url: this.voice.endpoint, token: this.voiceToken };
  }

  /** 安装件里固定的组件版本（随包绑定，不是运行期猜测）。 */
  get declaredVersions(): { collector: string; voice: string; browser: string } {
    return {
      collector: this.manifest.collector.version,
      voice: this.manifest.voice.version,
      browser: this.manifest.browser.version,
    };
  }

  /** 采集器要用的浏览器可执行文件；缺件时为 null。 */
  browserExecutable(): string | null {
    const path = resolveInstallPath(this.manifest.root, this.manifest.browser.executable);
    return existsSync(path) ? path : null;
  }

  /** 语音模型文件；缺件时为 null。 */
  voiceModelPath(): string | null {
    const path = join(resolveInstallPath(this.manifest.root, this.manifest.voice.dataDir), 'models', 'voxcpm2-q8_0.gguf');
    return existsSync(path) ? path : null;
  }

  /** 缺件与修复入口：安装器已备齐时全部 ready。 */
  assets(): WorkbenchAssetView[] {
    const browser = this.browserExecutable();
    const model = this.voiceModelPath();
    const browserVersion = browser ? this.manifest.browser.version : null;
    const modelVersion = model ? 'voxcpm2-q8' : null;
    return [
      {
        id: 'browser',
        state: browser ? 'ready' : 'missing',
        version: browserVersion,
        reason: browser ? null : '安装件里没有浏览器可执行文件',
        nextStep: browser ? null : '重新运行安装件补齐浏览器',
      },
      {
        id: 'voice-model',
        state: model ? 'ready' : 'missing',
        version: modelVersion,
        reason: model ? null : '安装件里没有 q8 模型',
        nextStep: model ? null : '重新运行安装件补齐 q8 模型',
      },
    ];
  }

  view(id: WorkbenchServiceId): WorkbenchServiceView {
    const slot = id === 'collector' ? this.collector : this.voice;
    return {
      id,
      state: slot.state,
      version: slot.version,
      accepting: slot.accepting,
      reason: slot.reason,
      nextStep: slot.reason ? (slot.state === 'unknown' ? '核对原操作后再继续' : '在直播台重新启动服务，或查看缺项') : null,
      startedAt: slot.startedAt,
    };
  }

  /**
   * 启动服务。FEAT-018 T004：可只启动其中一项（only），语音与采集分步准备；
   * 不带 only 时启动两项。并发的启动会合流到同一次在途启动，不会重复派生。
   * 已运行的那项保持不动，只补缺的那项。
   */
  async start(only?: WorkbenchServiceId): Promise<void> {
    if (this.startPromise) { await this.startPromise; return; }
    if (this.stopsInFlight) throw new Error('服务正在收尾');
    this.lease?.acquire();
    this.startsInFlight++;
    const run = (async () => {
      try {
        const revision = this.lifecycleRevision;
        if (this.lease) await this.reconcileReceipts();
        if (revision !== this.lifecycleRevision) return;
        if (only !== 'voice') await this.startCollector();
        if (revision !== this.lifecycleRevision) return;
        if (only !== 'collector') await this.startVoice();
      } finally { this.startsInFlight--; this.releaseIfFinished(); }
    })();
    this.startPromise = run.finally(() => { this.startPromise = null; });
    await this.startPromise;
  }

  private async reconcileReceipts(): Promise<void> {
    if (this.reconciliation) return this.reconciliation;
    const running = this.reconcileReceiptGroups();
    this.reconciliation = running;
    try { await running; } finally { if (this.reconciliation === running) this.reconciliation = null; }
  }

  private async reconcileReceiptGroups(): Promise<void> {
    if (!this.lease) return;
    const records = this.journal.list();
    if (new Set(records.map((entry) => entry.opId)).size !== records.length) throw new Error('原操作身份重复');
    for (const start of records) {
      if (start.kind !== 'service-start' || !start.serviceId || !start.installationId || !start.instanceId) continue;
      const binding = this.lease.receiptBinding(start.serviceId, start.opId, start.instanceId);
      if (binding.installationId !== start.installationId) continue;
      const file = join(binding.directory, `${start.opId}.json`);
      let fd: number;
      try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      try {
        const opened = fstatSync(fd);
        const named = lstatSync(file);
        const exact = fstatSync(fd, { bigint: true });
        const exactNamed = lstatSync(file, { bigint: true });
        if (!opened.isFile() || !named.isFile() || opened.nlink !== 1 || opened.uid !== process.getuid?.() || (opened.mode & 0o077) || opened.size > 4096 || exact.dev !== exactNamed.dev || exact.ino !== exactNamed.ino) throw new Error('原服务回执身份不可验证');
        const receiptBytes = readFileSync(fd);
        const value = JSON.parse(receiptBytes.toString('utf8')) as Record<string, unknown>;
        const expected = { schemaVersion: 1, ...binding };
        if (Object.keys(value).length !== Object.keys(expected).length || Object.entries(expected).some(([key, entry]) => value[key] !== entry)) throw new Error('原服务回执绑定不匹配');
        const slot = start.serviceId === 'collector' ? this.collector : this.voice;
        if ((slot.state === 'unknown' || slot.state === 'stopping') && slot.startRecordId === start.opId && slot.process.instanceId === start.instanceId) {
          await slot.process.retireProvedLauncher();
          const current = fstatSync(fd, { bigint: true });
          const currentName = lstatSync(file, { bigint: true });
          const again = Buffer.alloc(receiptBytes.length);
          const length = readSync(fd, again, 0, again.length, 0);
          if (current.dev !== exact.dev || current.ino !== exact.ino || currentName.dev !== exact.dev || currentName.ino !== exact.ino
            || current.uid !== exact.uid || current.mode !== exact.mode || current.nlink !== 1n || current.size !== exact.size
            || length !== receiptBytes.length || !again.equals(receiptBytes)) throw new Error('原服务回执身份已变化');
        }
        // A previous rename may have succeeded even when directory sync failed.
        const dir = openSync(binding.directory, constants.O_RDONLY | constants.O_NOFOLLOW);
        try { fsyncSync(dir); } finally { closeSync(dir); }
        const stops = records.filter((entry) => entry.kind === 'service-stop' && entry.startOpId === start.opId);
        if (stops.some((entry) => entry.serviceId !== start.serviceId || entry.installationId !== start.installationId || entry.instanceId !== start.instanceId)) throw new Error('原停止记录绑定不匹配');
        this.journal.settleServiceGroup(start.opId, stops.map((entry) => entry.opId), '原服务及所属资源已确认退出');
        if (slot.state === 'unknown' && slot.startRecordId === start.opId && slot.process.instanceId === start.instanceId) {
          slot.process = new OwnedServiceProcess();
          slot.startRecordId = null; slot.stopRecordId = null; slot.state = 'stopped'; slot.reason = null;
        }
        unlinkSync(file);
        const after = openSync(binding.directory, constants.O_RDONLY | constants.O_NOFOLLOW);
        try { fsyncSync(after); } finally { closeSync(after); }
      } finally { closeSync(fd); }
    }
  }

  async stop(): Promise<void> {
    this.lifecycleRevision++;
    this.stopsInFlight++;
    try {
      if (this.reconciliation) await this.reconciliation;
      await this.stopService('voice');
      await this.stopService('collector');
    } finally { this.stopsInFlight--; this.releaseIfFinished(); }
  }

  private releaseIfFinished(): void {
    if (this.startsInFlight || this.stopsInFlight) return;
    if ([this.collector, this.voice].every((slot) => !slot.startRecordId && !slot.stopRecordId &&
      (slot.state === 'stopped' || slot.state === 'failed'))) this.lease?.release();
  }

  private async startCollector(): Promise<void> {
    const slot = this.collector;
    if (slot.state === 'running' || slot.state === 'starting') return;
    if (slot.state === 'stopping') throw new Error('服务正在收尾');
    if (slot.state === 'unknown' || this.journal.hasCorruptFile || this.journal.unresolved().length) throw new Error('存在未确认的原操作，不能启动服务');
    const browser = this.browserExecutable();
    if (!browser || !browser.includes('.app/')) {
      slot.state = 'failed';
      slot.reason = '缺少浏览器可执行文件';
      slot.accepting = false;
      return;
    }
    const entry = resolveInstallPath(this.manifest.root, this.manifest.collector.entry);
    if (!existsSync(entry)) {
      slot.state = 'failed';
      slot.reason = '安装件里没有采集器可执行文件';
      slot.accepting = false;
      return;
    }
    const dataDir = resolveInstallPath(this.manifest.root, this.manifest.collector.dataDir);
    slot.state = 'starting';
    slot.reason = null;
    let port: number;
    try { port = await allocateLoopbackPort(); }
    catch (error) { if (slot.state === 'starting') slot.state = 'failed'; throw error; }
    if (slot.state !== 'starting') return;
    const endpoint = `http://127.0.0.1:${port}`;
    const instanceId = randomBytes(12).toString('hex');
    let record: ReturnType<WorkbenchJournal['begin']>;
    const installationId = this.lease ? basename(this.manifest.root) : undefined;
    try { record = this.journal.begin('service-start', instanceId, endpoint, installationId ? { serviceId: slot.id, installationId } : undefined); }
    catch (error) { slot.state = 'failed'; throw error; }
    slot.startRecordId = record.opId;
    if (!slot.process.start({
      instanceId,
      leaseFd: this.lease?.descriptor,
      receipt: this.lease?.receiptBinding(slot.id, record.opId, instanceId),
      observedRoots: [browser.substring(0, browser.indexOf('.app/') + 4)],
      listenerPort: port,
      command: process.execPath,
      args: [entry],
      cwd: dataDir,
      env: {
        DYHUB_HOST: '127.0.0.1',
        DYHUB_PORT: String(port),
        DYHUB_COLLECTOR: 'browser',
        DYHUB_CHROME: browser,
        DYHUB_COOKIE: '',
      },
      onExit: (exit) => {
        if (slot.state !== 'stopping') {
          slot.state = 'unknown';
          try { this.journal.markUnknown(record.opId, '服务所有权或退出终态未确认'); } catch { /* journal remains protected */ }
        }
        slot.accepting = false;
        slot.endpoint = null;
        slot.reason = `采集器已退出（code ${exit.code ?? 'null'}）`;
      },
    })) {
      slot.state = 'unknown';
      slot.reason = '启动器未能建立所有权';
      this.journal.markUnknown(record.opId, slot.reason);
      return;
    }
    const ready = await this.waitFor(async () => {
      const response = await probeJson(`${endpoint}/api/stats`);
      return response && await ownedListener(slot.process, port) ? response : null;
    }, START_TIMEOUT_MS, () => slot.state !== 'starting');
    if (slot.state !== 'starting' || slot.process.instanceId !== instanceId) return;
    if (!ready) {
      slot.state = 'failed';
      slot.reason = '采集器没有在本机端口上就绪';
      slot.accepting = false;
      this.journal.markUnknown(record.opId, slot.reason);
      return;
    }
    slot.endpoint = endpoint;
    slot.state = 'running';
    slot.version = this.manifest.collector.version;
    slot.accepting = true;
    slot.reason = null;
    slot.startedAt = Date.now();
    // Keep the ownership record open until this generation is proved stopped.
  }

  private async startVoice(): Promise<void> {
    const slot = this.voice;
    if (slot.state === 'running' || slot.state === 'starting') return;
    if (slot.state === 'stopping') throw new Error('服务正在收尾');
    if (slot.state === 'unknown' || this.journal.hasCorruptFile || this.journal.unresolved().length) throw new Error('存在未确认的原操作，不能启动服务');
    const cli = resolveInstallPath(this.manifest.root, this.manifest.voice.cli);
    if (!existsSync(cli)) {
      slot.state = 'failed';
      slot.reason = '安装件里没有语音可执行文件';
      slot.accepting = false;
      return;
    }
    const dataDir = resolveInstallPath(this.manifest.root, this.manifest.voice.dataDir);
    slot.state = 'starting';
    slot.reason = null;
    let port: number;
    try { port = await allocateLoopbackPort(); }
    catch (error) { if (slot.state === 'starting') slot.state = 'failed'; throw error; }
    if (slot.state !== 'starting') return;
    const endpoint = `http://127.0.0.1:${port}`;
    const instanceId = randomBytes(12).toString('hex');
    let record: ReturnType<WorkbenchJournal['begin']>;
    const installationId = this.lease ? basename(this.manifest.root) : undefined;
    try { record = this.journal.begin('service-start', instanceId, endpoint, installationId ? { serviceId: slot.id, installationId } : undefined); }
    catch (error) { slot.state = 'failed'; throw error; }
    slot.startRecordId = record.opId;
    // 每个独占实例使用新的令牌，不借用现装服务的凭据。
    this.voiceToken = randomBytes(32).toString('hex');
    if (!slot.process.start({
      instanceId,
      leaseFd: this.lease?.descriptor,
      receipt: this.lease?.receiptBinding(slot.id, record.opId, instanceId),
      observedRoots: [dataDir],
      listenerPort: port,
      command: cli,
      args: ['serve', '--listen', `127.0.0.1:${port}`, '--data-dir', dataDir, '--generation-timeout', '3m'],
      cwd: dirname(cli),
      env: {
        YOVOICE_API_TOKEN: this.voiceToken,
      },
      onExit: (exit) => {
        if (slot.state !== 'stopping') {
          slot.state = 'unknown';
          try { this.journal.markUnknown(record.opId, '服务所有权或退出终态未确认'); } catch { /* journal remains protected */ }
        }
        slot.accepting = false;
        slot.endpoint = null;
        slot.reason = `语音服务已退出（code ${exit.code ?? 'null'}）`;
      },
    })) {
      slot.state = 'unknown';
      slot.reason = '启动器未能建立所有权';
      this.journal.markUnknown(record.opId, slot.reason);
      return;
    }
    // 语音服务的接口要令牌：没有令牌一律 401，不能当成"没起来"。
    const auth = { Authorization: `Bearer ${this.voiceToken}` };
    const status = await this.waitFor(async () => {
      const body = json(await probeJson(`${endpoint}/v1/status`, auth));
      return body && body.ready === true && await ownedListener(slot.process, port) ? body : null;
    }, START_TIMEOUT_MS, () => slot.state !== 'starting');
    if (slot.state !== 'starting' || slot.process.instanceId !== instanceId) return;
    if (!status) {
      slot.state = 'failed';
      slot.reason = '语音服务没有在本机端口上就绪';
      slot.accepting = false;
      this.journal.markUnknown(record.opId, slot.reason);
      return;
    }
    slot.endpoint = endpoint;
    slot.state = 'running';
    const runtime = typeof status.runtimeVersion === 'string' ? status.runtimeVersion : null;
    const engine = typeof status.engineVersion === 'string' ? status.engineVersion : null;
    slot.version = runtime && engine ? `yovoice ${runtime} / audio.cpp ${engine}` : runtime;
    slot.accepting = true;
    slot.reason = null;
    slot.startedAt = Date.now();
    // Keep the ownership record open until this generation is proved stopped.
  }

  private stopService(id: WorkbenchServiceId): Promise<void> {
    const slot = id === 'collector' ? this.collector : this.voice;
    if (slot.stopPromise) return slot.stopPromise;
    if (slot.state === 'stopped') return Promise.resolve();
    if (slot.state === 'starting' && !slot.startRecordId) {
      slot.state = 'stopped';
      slot.reason = null;
      slot.accepting = false;
      return Promise.resolve();
    }
    if (!slot.startRecordId && this.lease) {
      slot.state = 'stopped'; slot.reason = null; slot.accepting = false;
      return Promise.resolve();
    }
    const recordId = slot.stopRecordId ?? this.journal.begin('service-stop', slot.process.instanceId, slot.endpoint,
      this.lease && slot.startRecordId ? { serviceId: slot.id, installationId: basename(this.manifest.root), startOpId: slot.startRecordId } : undefined).opId;
    slot.stopRecordId = recordId;
    slot.state = 'stopping';
    const stopping = (async () => {
      const exit = await slot.process.stop();
      slot.endpoint = null;
      slot.accepting = false;
      slot.startedAt = null;
      if (exit) {
        try {
          if (this.lease) {
            await this.reconcileReceipts();
            if (this.journal.list().some((entry) => (entry.opId === slot.startRecordId || entry.opId === recordId) && entry.state !== 'settled')) throw new Error('原服务回执未结算');
          } else {
            if (slot.startRecordId) this.journal.settle(slot.startRecordId, '本代服务资源已退出');
            this.journal.settle(recordId, '独占服务及已观察资源已退出');
          }
        } catch (error) {
          slot.state = 'unknown';
          slot.reason = '服务终态未能写入原操作记录';
          throw error;
        }
        slot.startRecordId = null;
        slot.stopRecordId = null;
        slot.state = 'stopped';
        slot.reason = null;
      } else {
        slot.state = 'unknown';
        slot.reason = '未能确认独占服务及其资源退出';
        this.journal.markUnknown(recordId, slot.reason);
      }
    })();
    slot.stopPromise = stopping.finally(() => { slot.stopPromise = null; });
    return slot.stopPromise;
  }

  /** 有界等待：只轮询自己启动的那个端口，不去接管别的端口。 */
  private async waitFor<T>(probe: () => Promise<T | null>, timeoutMs: number, cancelled: () => boolean): Promise<T | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !cancelled()) {
      const result = await probe();
      if (cancelled()) return null;
      if (result) return result;
      await new Promise((r) => setTimeout(r, 250));
    }
    return null;
  }
}
