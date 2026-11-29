import { spawn, fork, execFile, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdtempSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type OwnedProcessState = 'starting' | 'running' | 'stopping' | 'exited' | 'failed' | 'unknown';
export interface OwnedProcessExit { code: number | null; signal: NodeJS.Signals | null; at: number }
export interface OwnedProcessOptions {
  command: string; args: string[]; cwd: string; env: Record<string, string>;
  instanceId?: string; termGraceMs?: number;
  /** Inherited by the supervisor only; never sent to the service or over IPC. */
  leaseFd?: number;
  /** Only fixed installation roots are supplied by the host, never client input. */
  observedRoots?: string[]; listenerPort?: number;
  receipt?: ServiceReceiptBinding;
  onLog?: (chunk: string) => void; onExit?: (exit: OwnedProcessExit) => void;
}
export interface ServiceReceiptBinding {
  directory: string; lockPath: string; installationId: string;
  serviceId: 'collector' | 'voice'; startOpId: string; instanceId: string;
  lockDev: string; lockIno: string;
}
type Config = Omit<OwnedProcessOptions, 'onLog' | 'onExit' | 'leaseFd'>;
type Message = { type: string; pid?: number; exit?: OwnedProcessExit; text?: string; config?: Config; graceMs?: number };

/** Host holds only the launcher IPC; the launcher holds the real service handle. */
export class OwnedServiceProcess {
  private launcher: ChildProcess | null = null;
  private pendingLauncher: ChildProcess | null = null;
  private pid: number | null = null;
  private current: OwnedProcessState = 'exited';
  private lastExit: OwnedProcessExit | null = null;
  private startToken = '';
  private stopPromise: Promise<OwnedProcessExit | null> | null = null;
  private finishStop: ((value: OwnedProcessExit | null) => void) | null = null;
  constructor(private readonly launcherEntry?: string) {}
  get state(): OwnedProcessState { return this.current; }
  get exit(): OwnedProcessExit | null { return this.lastExit; }
  get livePid(): number | null { return this.current === 'starting' || this.current === 'running' ? this.pid : null; }
  get instanceId(): string { return this.startToken; }
  start(options: OwnedProcessOptions): boolean {
    if (this.launcher || this.stopPromise || this.current === 'unknown') return false;
    this.startToken = options.instanceId ?? randomBytes(16).toString('hex');
    this.lastExit = null; this.pid = null; this.current = 'starting';
    const { onLog, onExit, leaseFd, ...config } = options;
    const entry = this.launcherEntry ?? fileURLToPath(new URL('../workbench-launcher.js', import.meta.url));
    let launcher: ChildProcess;
    try {
      launcher = fork(entry, ['--workbench-launcher'], { execPath: process.execPath, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc', leaseFd ?? 'ignore'] });
    } catch {
      this.current = 'unknown';
      return false;
    }
    this.launcher = launcher;
    launcher.on('message', (raw: Message) => {
      if (this.launcher !== launcher || !raw || typeof raw !== 'object') return;
      if (raw.type === 'started' && typeof raw.pid === 'number') { this.pid = raw.pid; if (this.current === 'starting') this.current = 'running'; }
      if (raw.type === 'log' && typeof raw.text === 'string') onLog?.(raw.text);
      if (raw.type === 'exit' && raw.exit) { this.lastExit = raw.exit; this.pid = null; if (this.current !== 'stopping') this.current = 'unknown'; onExit?.(raw.exit); }
      if (raw.type === 'stopped') {
        const result = raw.exit ?? null;
        this.current = result ? 'exited' : 'unknown';
        this.pid = null; this.launcher = null;
        this.pendingLauncher = launcher;
        this.finishStop?.(result); this.finishStop = null;
        launcher.disconnect();
      }
    });
    const failed = () => {
      if (this.launcher !== launcher) return;
      if (launcher.exitCode === null && launcher.signalCode === null) this.pendingLauncher = launcher;
      this.launcher = null; this.pid = null; this.current = 'unknown';
      if (!this.lastExit) {
        this.lastExit = { code: null, signal: null, at: Date.now() };
        onExit?.(this.lastExit);
      }
      this.finishStop?.(null); this.finishStop = null;
    };
    launcher.once('error', failed); launcher.once('exit', failed);
    launcher.once('exit', () => { if (this.pendingLauncher === launcher) this.pendingLauncher = null; });
    launcher.send({ type: 'start', config: { ...config, instanceId: this.startToken } }, (err) => { if (err) failed(); });
    return true;
  }
  /** A durable receipt proves the service resources; join the original launcher as well. */
  async retireProvedLauncher(): Promise<void> {
    const launcher = this.launcher ?? this.pendingLauncher;
    if (!launcher) return;
    if (launcher.exitCode !== null || launcher.signalCode !== null) { this.pendingLauncher = null; return; }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error('原启动器退出未确认')); }, 10_000);
      const cleanup = () => { clearTimeout(timer); launcher.off('exit', onExit); launcher.off('error', onError); };
      const onExit = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error('原启动器退出未确认')); };
      launcher.once('exit', onExit);
      launcher.once('error', onError);
      try { if (launcher.connected) launcher.disconnect(); }
      catch { cleanup(); reject(new Error('原启动器退出未确认')); return; }
      if (launcher.exitCode !== null || launcher.signalCode !== null) onExit();
    });
    if (this.launcher === launcher) this.launcher = null;
    if (this.pendingLauncher === launcher) this.pendingLauncher = null;
  }
  stop(graceMs = 5_000): Promise<OwnedProcessExit | null> {
    if (this.stopPromise) return this.stopPromise;
    if (!this.launcher) return Promise.resolve(this.current === 'exited' ? this.lastExit : null);
    this.current = 'stopping';
    const launcher = this.launcher;
    this.stopPromise = new Promise<OwnedProcessExit | null>((resolve) => {
      let timer: NodeJS.Timeout;
      this.finishStop = (result) => { clearTimeout(timer); resolve(result); };
      timer = setTimeout(() => { this.current = 'unknown'; this.finishStop = null; resolve(null); }, Math.max(0, graceMs) + 15_000);
      launcher.send({ type: 'stop', graceMs }, (err) => { if (err) { this.current = 'unknown'; this.finishStop?.(null); this.finishStop = null; } });
    }).finally(() => { this.stopPromise = null; });
    return this.stopPromise;
  }
}

type ProbeResult = { code: number; output: string; stderr: string } | null;
type Probe = (file: string, args: string[]) => Promise<ProbeResult>;
function run(file: string, args: string[]): Promise<ProbeResult> {
  return new Promise((resolve) => execFile(file, args, { timeout: 2_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
    if (error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code !== 'number') return resolve(null);
    resolve({ code: error ? Number((error as unknown as { code: number }).code) : 0, output: stdout, stderr });
  }));
}
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Counts scoped members only after filtering fixed executable roots. Never emits environment. */
export async function scopedMembers(roots: string[], scope: string, probe: Probe = run, processGroup?: number): Promise<number | null> {
  if (process.platform !== 'darwin' || roots.length === 0 || roots.some((root) => !root.startsWith('/') || root === '/')) return null;
  const list = await probe('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,lstart=,comm=']);
  if (!list || list.code !== 0 || list.stderr.trim()) return null;
  let count = 0;
  for (const line of list.output.split('\n')) {
    if (!line.trim()) continue;
    const match = line.match(/^\s*(\d+)\s+\d+\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.+)$/);
    if (!match) return null;
    const inGroup = processGroup !== undefined && Number(match[2]) === processGroup;
    if (!inGroup && !roots.some((root) => match[4] === root || match[4].startsWith(`${root}/`))) continue;
    const pid = Number(match[1]);
    const detail = await probe('/bin/ps', ['-Eww', '-p', String(pid), '-o', 'pgid=,lstart=,command=']);
    // A member disappearing between the two snapshots may have spawned a
    // replacement. Treat the whole scan as inconclusive and scan again.
    if (!detail || detail.code !== 0 || detail.stderr.trim()) return null;
    const fields = detail.output.split(/\s+/);
    const identity = detail.output.trim().split(/\s+/);
    const start = identity.slice(1, 6).join(' ');
    if (Number(identity[0]) !== Number(match[2]) || start !== match[3].trim().split(/\s+/).join(' ')) return null;
    if (!fields.some((field) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(field))) return null;
    if (inGroup || fields.includes(`DSH_WORKBENCH_SCOPE=${scope}`)) {
      // ps exposes start time only to a second. A very recent PID could have
      // been recycled within that same second; defer until it is distinguishable.
      const startedAt = Date.parse(start);
      if (!Number.isFinite(startedAt) || Date.now() - startedAt < 2_000) return null;
      count++;
    }
  }
  return count;
}
export async function listenerGone(port: number | undefined, probe: Probe = run): Promise<boolean> {
  if (!port) return true;
  const result = await probe('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp']);
  return !!result && result.code === 1 && !result.output.trim() && !result.stderr.trim();
}

function publishReceipt(binding: ServiceReceiptBinding): void {
  if (!/^[a-f0-9]{64}$/.test(binding.installationId) || !/^[a-f0-9]{24}$/.test(binding.startOpId)
    || !/^[a-f0-9]{24}$/.test(binding.instanceId) || !['collector', 'voice'].includes(binding.serviceId)) throw new Error('invalid receipt binding');
  const dir = lstatSync(binding.directory);
  const lock = fstatSync(4);
  const namedLock = lstatSync(binding.lockPath);
  const exactLock = fstatSync(4, { bigint: true });
  const exactNamed = lstatSync(binding.lockPath, { bigint: true });
  if (!dir.isDirectory() || realpathSync(binding.directory) !== binding.directory || dir.uid !== process.getuid?.() || (dir.mode & 0o077)
    || !lock.isFile() || lock.nlink !== 1 || lock.uid !== process.getuid?.() || (lock.mode & 0o077)
    || exactLock.dev.toString() !== binding.lockDev || exactLock.ino.toString() !== binding.lockIno
    || exactLock.dev !== exactNamed.dev || exactLock.ino !== exactNamed.ino || !namedLock.isFile()) throw new Error('receipt ownership unavailable');
  const target = join(binding.directory, `${binding.startOpId}.json`);
  const temporary = join(binding.directory, `.${binding.startOpId}.${randomBytes(8).toString('hex')}.tmp`);
  try {
    const file = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeFileSync(file, JSON.stringify({ schemaVersion: 1, ...binding }));
      fsyncSync(file);
    } finally { closeSync(file); }
    try { lstatSync(target); throw new Error('receipt already exists'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    renameSync(temporary, target);
    const directory = openSync(binding.directory, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { fsyncSync(directory); } finally { closeSync(directory); }
  } finally { rmSync(temporary, { force: true }); }
}

/** Separate entry: parent IPC disconnect and stop share the same bounded cleanup. */
function launch(): void {
  let child: ChildProcess | null = null;
  let exit: OwnedProcessExit | null = null;
  let config: Config | null = null;
  let scope = '';
  let temporary = '';
  let stopping: Promise<OwnedProcessExit | null> | null = null;
  let ownershipLost = false;
  let proveStart: Promise<boolean> = Promise.resolve(false);
  let finishProof: (verified: boolean) => void = () => {};
  const send = (message: Message) => { if (process.connected) process.send?.(message, undefined, undefined, () => {}); };
  const stop = (graceMs: number) => {
    if (stopping) return stopping;
    stopping = (async () => {
      if (!child || !config || !scope) return null;
      const owned = child;
      const proved = await proveStart;
      if (!exit && owned.exitCode === null && owned.signalCode === null) owned.kill('SIGTERM');
      const deadline = Date.now() + Math.max(0, graceMs);
      while (!exit && Date.now() < deadline) await delay(25);
      if (!exit && owned.exitCode === null && owned.signalCode === null) owned.kill('SIGKILL');
      const killDeadline = Date.now() + 2_000;
      while (!exit && Date.now() < killDeadline) await delay(25);
      const end = Date.now() + 3_000;
      let cleanScans = 0;
      do {
        const members = await scopedMembers(config.observedRoots ?? [], scope, run, owned.pid);
        if (proved && !ownershipLost && exit && members === 0 && await listenerGone(config.listenerPort)) cleanScans++;
        else cleanScans = 0;
        if (cleanScans >= 2) {
          rmSync(temporary, { recursive: true, force: true });
          if (config.receipt) {
            try {
              if (config.receipt.instanceId !== config.instanceId) throw new Error('receipt instance mismatch');
              publishReceipt(config.receipt);
            } catch { return null; }
          }
          return exit;
        }
        await delay(100);
      } while (Date.now() < end);
      return null;
    })();
    return stopping;
  };
  process.on('message', (message: Message) => {
    if (message?.type === 'start' && !child && message.config) {
      config = message.config; scope = randomBytes(24).toString('hex');
      // Chromium's socket path is length-limited on macOS. This directory is
      // unique to this launcher and is removed only after resource proof.
      temporary = mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'dwb-'));
      proveStart = new Promise<boolean>((resolve) => { finishProof = resolve; });
      child = spawn(config.command, config.args, { cwd: config.cwd, env: { ...process.env, ...config.env, DSH_WORKBENCH_SCOPE: scope, TMPDIR: temporary, MAC_CHROMIUM_TMPDIR: temporary, BREAKPAD_DUMP_LOCATION: temporary }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      const current = child;
      current.once('spawn', () => {
        void (async () => {
          const pid = current.pid;
          const proof = pid ? await run('/bin/ps', ['-p', String(pid), '-o', 'pid=,pgid=']) : null;
          const match = proof?.code === 0 ? proof.output.trim().match(/^(\d+)\s+(\d+)$/) : null;
          if (!pid || !match || Number(match[1]) !== pid || Number(match[2]) !== pid
            || current.exitCode !== null || current.signalCode !== null || exit) {
            ownershipLost = true;
            if (!exit && current.exitCode === null && current.signalCode === null) current.kill('SIGTERM');
            finishProof(false);
            return;
          }
          finishProof(true);
          send({ type: 'started', pid });
        })();
      });
      current.stdout?.on('data', (data: Buffer) => send({ type: 'log', text: data.toString() }));
      current.stderr?.on('data', (data: Buffer) => send({ type: 'log', text: data.toString() }));
      current.once('error', () => { finishProof(false); ownershipLost = true; exit = { code: null, signal: null, at: Date.now() }; send({ type: 'exit', exit }); });
      current.once('exit', (code, signal) => { if (!stopping) ownershipLost = true; exit = { code, signal, at: Date.now() }; send({ type: 'exit', exit }); });
    } else if (message?.type === 'stop') {
      void stop(message.graceMs ?? 5_000).then((result) => { send({ type: 'stopped', exit: result ?? undefined }); if (!process.connected) process.exit(0); });
    }
  });
  process.once('disconnect', () => { void stop(5_000).then(() => process.exit(0)); });
}
if (process.argv[2] === '--workbench-launcher' && process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) launch();
