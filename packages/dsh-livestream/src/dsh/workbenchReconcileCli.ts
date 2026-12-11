import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import { decodeWorkbenchJournal } from './workbenchJournal';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const fail = (message: string): never => { throw new Error(message); };
function json(bytes: Buffer): any {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const value = JSON.parse(text);
  if (parseDocument(text, { uniqueKeys: true, strict: true }).errors.length) fail('JSON duplicate keys or invalid structure');
  return value;
}
type Snapshot = { path: string; bytes: Buffer; dev: bigint; ino: bigint; mode: bigint; uid: bigint };
function readStable(path: string, privateFile = false, max = 32 * 1024 * 1024): Snapshot {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const a = fstatSync(fd, { bigint: true }); const n = lstatSync(path, { bigint: true });
    if (!a.isFile() || !n.isFile() || a.nlink !== 1n || a.dev !== n.dev || a.ino !== n.ino || a.size > BigInt(max)
      || (privateFile && (a.uid !== BigInt(process.getuid!()) || (a.mode & 0o077n) !== 0n))) fail('file identity or permissions unverifiable');
    const bytes = readFileSync(fd); const b = fstatSync(fd, { bigint: true }); const c = lstatSync(path, { bigint: true });
    if (a.dev !== b.dev || a.ino !== b.ino || a.size !== b.size || a.mtimeNs !== b.mtimeNs || a.ctimeNs !== b.ctimeNs
      || a.dev !== c.dev || a.ino !== c.ino || a.mode !== c.mode || a.uid !== c.uid || a.nlink !== c.nlink || BigInt(bytes.length) !== a.size) fail('file changed during read');
    return { path, bytes, dev: a.dev, ino: a.ino, mode: a.mode, uid: a.uid };
  } finally { closeSync(fd); }
}
function command(file: string, args: string[]): string {
  const r = spawnSync(file, args, { encoding: 'utf8', timeout: 3000, maxBuffer: 1024 * 1024 });
  if (r.status !== 0 || r.error || r.stderr.trim()) fail('system sampling unavailable');
  return r.stdout.trim();
}
function sample(id: string) {
  if (process.platform !== 'darwin') fail('system sampling requires Darwin');
  const uuid = command('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']);
  const boot = command('/usr/sbin/sysctl', ['-n', 'kern.boottime']).match(/^\{ sec = (\d+), usec = (\d+) \}(?: .*)?$/);
  const machine = command('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']).match(/"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]{36})"/);
  if (!/^[0-9A-Fa-f]{8}-(?:[0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}$/.test(uuid) || !boot || !machine) fail('system sampling invalid');
  const sec = Number(boot![1]); const usec = Number(boot![2]);
  if (!Number.isSafeInteger(sec) || sec <= 0 || !Number.isInteger(usec) || usec < 0 || usec >= 1_000_000) fail('boot time invalid');
  return { bootSessionUuid: uuid.toUpperCase(), bootTime: { sec, usec }, machineInstallationDigest: hash(`workbench-reconcile-v1\0${id}\0${machine![1].toUpperCase()}`) };
}
function check(rootArg: string, opId: string) {
  if (!isAbsolute(rootArg) || !/^[a-f0-9]{24}$/.test(opId)) fail('expected absolute harness root and 24 lowercase hex op-id');
  const root = realpathSync(rootArg);
  if (root !== rootArg || realpathSync(join(root, '.dsh')) !== join(root, '.dsh') || realpathSync(join(root, 'workbench')) !== join(root, 'workbench')) fail('harness path not canonical');
  const base = join(root, 'workbench'); const current = join(base, 'current'); const target = readlinkSync(current);
  if (!/^versions\/[a-f0-9]{64}$/.test(target)) fail('current installation invalid');
  const id = target.slice(9); const install = join(base, target);
  if (realpathSync(install) !== install) fail('installation path not canonical');
  const snapshots: Snapshot[] = [];
  const read = (path: string, priv = false, max?: number) => { const s = readStable(path, priv, max); snapshots.push(s); return s; };
  const mf = read(join(install, 'workbench.json')); const manifest = json(mf.bytes);
  const marker = json(read(join(install, '.publication-ready.json')).bytes); const cf = read(join(install, '.contents-manifest.json')); const contents = json(cf.bytes);
  if (marker.identity !== id || hash(cf.bytes) !== id || marker.runtimeSha256 !== hash(mf.bytes) || manifest.schemaVersion !== 1 || manifest.root !== install
    || typeof manifest.candidateVersion !== 'string' || typeof manifest.voice?.cli !== 'string' || typeof manifest.voice?.dataDir !== 'string'
    || !isAbsolute(manifest.voice.dataDir) || !contents.files || typeof contents.files !== 'object' || Array.isArray(contents.files)) fail('installation manifest unverifiable');
  const plugin = join(install, 'plugin');
  if (realpathSync(plugin) !== plugin) fail('plugin path not canonical');
  for (const [name, expected] of Object.entries(contents.files)) {
    if (!name.startsWith('plugin/')) continue;
    const path = resolve(install, name);
    if (!path.startsWith(`${plugin}/`) || realpathSync(path) !== path || typeof expected !== 'string' || hash(read(path).bytes) !== expected) fail('plugin contents unverifiable');
  }
  const pkg = json(read(join(plugin, 'package.json')).bytes);
  if (pkg.name !== 'dsh-livestream' || pkg.version !== manifest.candidateVersion || !contents.files['plugin/lib/index.js']) fail('plugin identity invalid');
  const dataRoot = realpathSync(manifest.voice.dataDir);
  if (dataRoot !== manifest.voice.dataDir) fail('voice data root not canonical');
  const lockDir = join(root, '.dsh', 'workbench-locks');
  const journalDir = join(root, '.dsh', 'dsh-livestream');
  for (const dir of [lockDir, journalDir]) if (realpathSync(dir) !== dir || !lstatSync(dir).isDirectory()) fail('data directory identity unverifiable');
  const lockPath = join(lockDir, 'installation.lock'); const lock = read(lockPath, true, 4096);
  const journal = read(join(root, '.dsh', 'dsh-livestream', 'workbench-journal.json'), true);
  json(journal.bytes); const records = decodeWorkbenchJournal(journal.bytes).records;
  if (new Set(records.map(r => r.opId)).size !== records.length) fail('duplicate operation id');
  const start = records.find(r => r.opId === opId);
  if (!start) throw new Error('original voice operation not found');
  if (start.kind !== 'service-start' || start.serviceId !== 'voice' || start.installationId !== id || !start.instanceId
    || !Number.isSafeInteger(start.startedAt) || start.startedAt <= 0 || !start.resourceId || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(start.resourceId)
    || Number(start.resourceId.split(':').pop()) > 65535) fail('original voice operation unverifiable');
  const stops = records.filter(r => r.kind === 'service-stop' && r.startOpId === opId);
  if (stops.some(r => !/^[a-f0-9]{24}$/.test(r.opId) || r.serviceId !== 'voice' || r.installationId !== id || r.instanceId !== start.instanceId || !Number.isSafeInteger(r.startedAt)
    || r.startedAt <= 0 || (r.resourceId !== null && r.resourceId !== start.resourceId))) fail('stop group mismatch');
  const group = [start, ...stops].map(r => ({ opId: r.opId, kind: r.kind, instanceId: r.instanceId, installationId: r.installationId,
    serviceId: r.serviceId, resourceId: r.resourceId, startedAt: r.startedAt, startOpId: r.startOpId ?? null }));
  const receiptPath = join(root, '.dsh', 'workbench-receipts', `${opId}.json`); let receipt: 'missing' | 'matched' = 'missing';
  try {
    const receiptDir = join(root, '.dsh', 'workbench-receipts');
    if (realpathSync(receiptDir) !== receiptDir || !lstatSync(receiptDir).isDirectory()) fail('receipt directory unverifiable');
    const value = json(read(receiptPath, true, 4096).bytes);
    const expected = { schemaVersion: 1, directory: join(root, '.dsh', 'workbench-receipts'), lockPath, installationId: id, serviceId: 'voice', startOpId: opId, instanceId: start.instanceId, lockDev: lock.dev.toString(), lockIno: lock.ino.toString() };
    if (Object.keys(value).length !== Object.keys(expected).length || Object.entries(expected).some(([k, v]) => value[k] !== v)) fail('receipt binding mismatch');
    receipt = 'matched';
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  const observedAt = new Date().toISOString(); const system = sample(id);
  for (const old of snapshots) {
    const fresh = readStable(old.path);
    if (fresh.dev !== old.dev || fresh.ino !== old.ino || fresh.uid !== old.uid || fresh.mode !== old.mode || !fresh.bytes.equals(old.bytes)) fail('input changed during sampling');
  }
  if (readlinkSync(current) !== target || realpathSync(install) !== install || realpathSync(dataRoot) !== dataRoot
    || realpathSync(lockDir) !== lockDir || realpathSync(journalDir) !== journalDir) fail('installation changed during sampling');
  if (receipt === 'missing') { try { lstatSync(receiptPath); fail('receipt appeared during sampling'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; } }
  if (JSON.stringify(system) !== JSON.stringify(sample(id))) fail('boot or machine identity changed during sampling');
  return { schemaVersion: 1, status: 'observed', observedAt, harnessRoot: root, installationRoot: install, installationId: id, voiceDataRoot: dataRoot,
    operation: { ...group[0], diskState: start.state, stops: stops.map(r => ({ opId: r.opId, diskState: r.state, startedAt: r.startedAt })) },
    groupDigest: hash(JSON.stringify(group)), journalSha256: hash(journal.bytes), installationLock: { dev: lock.dev.toString(), ino: lock.ino.toString() }, system, receipt,
    limitations: ['v1 receipt does not prove all voice resources exited', 'current sampling alone does not prove reboot or exclusive writer silence'],
    refusalReasons: ['trusted pre-reboot maintenance record and managed offline verification required'] };
}
try {
  const args = process.argv.slice(2);
  if (args.length !== 5 || !['check', 'apply'].includes(args[0]) || args[1] !== '--harness-root' || args[3] !== '--op-id') fail('usage: check|apply --harness-root <absolute-path> --op-id <24-lowercase-hex>');
  if (args[0] === 'apply') fail('apply unavailable: no authenticated maintenance record and managed writer-exclusion adapter configured');
  process.stdout.write(`${JSON.stringify(check(args[2], args[4]), null, 2)}\n`);
} catch (e) {
  process.stdout.write(`${JSON.stringify({ schemaVersion: 1, status: 'unverifiable', reason: e instanceof Error ? e.message : 'unknown error' })}\n`);
  process.exitCode = 1;
}
