// Lock files are provisioned by the caller; this module never creates them.
import { DatabaseSync } from 'node:sqlite';
import { lstatSync, realpathSync, statfsSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { CoordinationError } from './coordination-error.mjs';
import { validateLockDeployment } from './deployment-validation.mjs';

export { CoordinationError } from './coordination-error.mjs';

const unavailable = (message) => new CoordinationError('coordination_unavailable', message);
const heldFiles = new Set();
// Fail closed on unrecognised filesystems. Values are statfs magic/type values.
const localTypes = process.platform === 'darwin' ? new Set([26]) : process.platform === 'linux' ? new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994]) : new Set();

function identity(file, expected) {
  if (!path.isAbsolute(file) || path.resolve(file) !== file || realpathSync(file) !== file) throw unavailable('lock path is not canonical');
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || (stat.mode & 0o007n) !== 0n) throw unavailable('unsafe lock file');
  if (!localTypes.has(Number(statfsSync(file).type))) throw unavailable('unsupported or non-local filesystem');
  const actual = { device: String(stat.dev), inode: String(stat.ino) };
  if (expected && (expected.device !== actual.device || expected.inode !== actual.inode)) throw unavailable('lock identity changed');
  return actual;
}

function busy(error) { return error?.code === 'ERR_SQLITE_ERROR' && (error.errcode === 5 || /database is locked/i.test(error.message)); }

export class InstanceCoordinator {
  constructor(settings, { testOnlyAllowUnverified = false, role = 'host', testOnlyValidationWorker = null } = {}) {
    const { processLock, commitLock, expected, businessDbPath } = settings;
    this.locks = new Map();
    this.validateDeployment = testOnlyAllowUnverified === true ? null : () => validateLockDeployment(settings, role);
    this.validationWorker = testOnlyAllowUnverified === true ? testOnlyValidationWorker : new URL('./deployment-validation-worker.mjs', import.meta.url);
    this.validationData = { settings, role };
    try {
      this.validateDeployment?.();
      for (const [name, file] of [['process', processLock], ['commit', commitLock]]) {
        const id = identity(file, expected?.[name]);
        const key = `${id.device}:${id.inode}`;
        if (heldFiles.has(key)) throw unavailable('lock inode already opened in this process');
        if (businessDbPath) {
          const business = lstatSync(businessDbPath, { bigint: true });
          if (key === `${business.dev}:${business.ino}`) throw unavailable('lock overlaps business database');
        }
        heldFiles.add(key);
        const entry = { file, id, key, db: null, held: false, generation: 0 };
        this.locks.set(name, entry);
        entry.db = new DatabaseSync(file);
        entry.db.exec('PRAGMA busy_timeout = 0');
        if (String(entry.db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase() !== 'delete') throw unavailable('lock journal mode must be DELETE');
      }
    } catch (error) {
      this.close();
      throw error instanceof CoordinationError ? error : unavailable('cannot open lock files');
    }
  }
  get identifiers() { return Object.fromEntries([...this.locks].map(([name, entry]) => [name, { ...entry.id }])); }
  tryAcquire(name) {
    return this.#attemptAcquire(name, false);
  }
  #attemptAcquire(name, validated) {
    const entry = this.locks.get(name);
    if (!entry) throw unavailable('lock is unavailable');
    if (entry.held) return false;
    try {
      if (!validated) this.validateDeployment?.();
      identity(entry.file, entry.id);
      entry.db.exec('BEGIN IMMEDIATE');
      entry.held = true;
      entry.generation++;
      return true;
    } catch (error) {
      if (busy(error)) return false;
      throw error instanceof CoordinationError ? error : unavailable('lock acquisition failed');
    }
  }
  async acquire(name, { timeoutMs = 1000, retryMs = 10, onBusy } = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || !Number.isFinite(retryMs) || retryMs <= 0) throw new TypeError('invalid lock timeout');
    const deadline = performance.now() + timeoutMs;
    do {
      if (this.validationWorker) await this.validateAsync(deadline);
      if (this.validationWorker && performance.now() >= deadline) throw unavailable('deployment validation timed out');
      if (this.#attemptAcquire(name, Boolean(this.validationWorker))) return;
      onBusy?.();
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await delay(Math.min(retryMs, remaining));
    } while (performance.now() <= deadline);
    throw new CoordinationError('instance_busy', 'instance lock is busy');
  }
  async validateAsync(deadline) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw unavailable('deployment validation timed out');
    const worker = new Worker(this.validationWorker, { workerData: this.validationData });
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(unavailable('deployment validation timed out')), remaining);
        worker.once('message', (result) => {
          clearTimeout(timer);
          if (result?.ok === true) resolve();
          else reject(unavailable(result?.message || 'deployment validation failed'));
        });
        worker.once('error', (error) => { clearTimeout(timer); reject(unavailable(`deployment validation failed: ${error.message}`)); });
        worker.once('exit', (code) => { if (code !== 0) { clearTimeout(timer); reject(unavailable('deployment validation worker exited')); } });
      });
    } finally {
      // Never wait on a stalled validation worker in the HTTP event loop.
      void worker.terminate();
    }
  }
  release(name) {
    const entry = this.locks.get(name);
    if (!entry?.held) throw unavailable('lock is not held');
    try { entry.db.exec('ROLLBACK'); entry.held = false; }
    catch { throw unavailable('lock release failed'); }
  }
  ownership(name) {
    const entry = this.locks.get(name);
    if (!entry?.held) throw unavailable(`${name} lock is not held`);
    const generation = entry.generation;
    return () => this.locks.get(name) === entry && entry.held && entry.generation === generation;
  }
  async withCommit(fn, options) {
    await this.acquire('commit', options);
    const entry = this.locks.get('commit');
    const generation = entry.generation;
    const owns = () => this.locks.get('commit') === entry && entry.held && entry.generation === generation;
    try { return await fn(owns); } finally { if (owns()) this.release('commit'); }
  }
  close() {
    for (const entry of this.locks.values()) {
      try { if (entry.held) entry.db.exec('ROLLBACK'); } finally {
        try { entry.db?.close(); } finally { heldFiles.delete(entry.key); }
      }
    }
    this.locks.clear();
  }
}

// The host holds the process lock for its entire lifetime and verifies the
// service-reported identities before it can register or consume operations.
export async function openHostCoordinator({ locks, url, token, timeoutMs = 1000, testOnlyAllowUnverified = false }) {
  if (!locks?.expected?.process || !locks?.expected?.commit) throw unavailable('expected lock identities required');
  const endpoint = new URL('/v1/channel/session-control', url);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || typeof token !== 'string' || !token) throw new TypeError('local service and token required');
  const coordinator = new InstanceCoordinator(locks, { testOnlyAllowUnverified });
  try {
    if (!coordinator.tryAcquire('process')) throw new CoordinationError('instance_busy', 'instance host is already running');
    const response = await fetch(endpoint, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { authorization: `Bearer ${token}`, 'cache-control': 'no-store' } });
    const bytes = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 64 * 1024) throw unavailable('control response too large');
      bytes.push(chunk);
    }
    const control = JSON.parse(Buffer.concat(bytes).toString('utf8'));
    if (!response.ok || control.protocolVersion !== 2 || JSON.stringify(control.lockIdentifiers) !== JSON.stringify(coordinator.identifiers)) throw unavailable('service lock identity mismatch');
    return { coordinator, control };
  } catch (error) {
    coordinator.close();
    throw error;
  }
}

// prepare and commit are host-owned durable operation log / final acceptance boundaries.
// commit must synchronously cross the final controlled boundary; no permission escapes.
export async function consumeWithAuthorization({ coordinator, url, token, identity: request, prepare, checkLocal, commit, timeoutMs = 1000 }) {
  if (![request?.operationId, request?.hostRunId, request?.sessionKey, request?.bindingId].every((value) => typeof value === 'string' && value.trim()) || !Number.isInteger(request?.bindingRevision) || !['turn_admission', 'tool_result', 'output_commit'].includes(request?.phase)) throw new TypeError('complete operation identity required');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('invalid operation timeout');
  if (![prepare, checkLocal, commit].every((f) => typeof f === 'function')) throw new TypeError('host boundaries required');
  if (commit.constructor.name === 'AsyncFunction') throw new TypeError('final acceptance must be synchronous');
  const ownsProcess = coordinator.ownership('process');
  await prepare(request);
  if (!ownsProcess()) throw unavailable('process lock was released');
  const endpoint = new URL('/v1/channel/session-use', url);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || typeof token !== 'string' || !token) throw new TypeError('local service and token required');
  return coordinator.withCommit(async (owns) => {
    const deadline = performance.now() + timeoutMs;
    const signal = AbortSignal.timeout(Math.ceil(timeoutMs));
    const response = await fetch(endpoint, {
      method: 'POST', signal, redirect: 'error', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'cache-control': 'no-store' },
      body: JSON.stringify({ ...request, protocolVersion: 2 }),
    });
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > 64 * 1024) throw new CoordinationError('use_denied', 'authorization response is too large');
      chunks.push(chunk);
    }
    let result;
    try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new CoordinationError('use_denied', 'invalid authorization response'); }
    if (!response.ok || signal.aborted || performance.now() >= deadline || !owns() || !ownsProcess() || result.allowed !== true || result.operationId !== request.operationId || result.phase !== request.phase || checkLocal(request) !== true || performance.now() >= deadline || !owns() || !ownsProcess()) throw new CoordinationError('use_denied', 'operation cannot be consumed');
    const accepted = commit(request);
    if (accepted && typeof accepted.then === 'function') throw new TypeError('final acceptance must be synchronous');
    return accepted;
  }, { timeoutMs });
}
