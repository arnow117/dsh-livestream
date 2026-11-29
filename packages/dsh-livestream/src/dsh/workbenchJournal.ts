import { randomBytes } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * 工作台原操作记录（FEAT-018）。
 *
 * 记录每次服务启停、订阅与语音任务的原操作身份和归属。写成功后再做副作用；
 * 进程重启后没有可迁移的 ready：当时未落终态的记录保持 unknown，等原操作被核对。
 */

export type WorkbenchOperationKind = 'service-start' | 'service-stop' | 'room-subscribe' | 'voice-job' | 'voice-upload';

export type WorkbenchOperationState = 'running' | 'settled' | 'unknown';

export interface WorkbenchOperationRecord {
  schemaVersion: 1;
  opId: string;
  kind: WorkbenchOperationKind;
  /** 归属的实例（服务实例 id 或采集订阅实例 id） */
  instanceId: string | null;
  /** 关联的原任务 id（语音 job id、房间号） */
  resourceId: string | null;
  state: WorkbenchOperationState;
  startedAt: number;
  settledAt: number | null;
  /** 终态说明（脱敏） */
  detail: string | null;
  /** Optional v1 association for service resource recovery. */
  serviceId?: 'collector' | 'voice';
  installationId?: string;
  startOpId?: string;
}

interface JournalFile {
  schemaVersion: 1;
  records: WorkbenchOperationRecord[];
  sessionCreates?: SessionCreateRecord[];
}

export interface SessionCreateRecord {
  preparationId: string;
  sessionId: string;
  workspaceId: string | null;
  preset: string;
  managed: boolean;
  state: 'running' | 'unknown' | 'settled';
  result: 'created' | 'failed' | null;
}

function assertJsonText(value: unknown, depth = 0): void {
  if (depth > 64) throw new Error('journal nesting too deep');
  if (typeof value === 'string' && /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)) throw new Error('invalid journal text');
  if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) { assertJsonText(key, depth + 1); assertJsonText(entry, depth + 1); }
  }
}

export class WorkbenchJournal {
  private readonly file: string;
  private records: WorkbenchOperationRecord[] = [];
  private corrupt = false;
  private extra: Record<string, unknown> = {};
  private diskBytes: Buffer | null = null;
  private writeGuard: (() => () => void) | null = null;

  constructor(dataDir: string) {
    this.file = join(dataDir, 'workbench-journal.json');
    this.load();
  }

  private load(): void {
    try {
      if (!lstatSync(this.file).isFile()) throw new Error('invalid journal path');
      const bytes = readFileSync(this.file);
      const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as JournalFile;
      assertJsonText(raw);
      if (!raw || raw.schemaVersion !== 1 || !Array.isArray(raw.records)) throw new Error('bad journal');
      if (!raw.records.every((entry) => entry && entry.schemaVersion === 1
        && typeof entry.opId === 'string' && typeof entry.startedAt === 'number'
        && ['service-start', 'service-stop', 'room-subscribe', 'voice-job', 'voice-upload'].includes(entry.kind)
        && ['running', 'settled', 'unknown'].includes(entry.state)
        && (entry.instanceId === null || typeof entry.instanceId === 'string')
        && (entry.resourceId === null || typeof entry.resourceId === 'string')
        && (entry.settledAt === null || typeof entry.settledAt === 'number')
        && (entry.detail === null || typeof entry.detail === 'string')
        && (entry.serviceId === undefined || ['collector', 'voice'].includes(entry.serviceId))
        && (entry.installationId === undefined || /^[a-f0-9]{64}$/.test(entry.installationId))
        && (entry.startOpId === undefined || /^[a-f0-9]{24}$/.test(entry.startOpId))
        && (entry.serviceId === undefined || (['service-start', 'service-stop'].includes(entry.kind) && entry.installationId !== undefined
          && typeof entry.instanceId === 'string' && /^[a-f0-9]{24}$/.test(entry.instanceId)
          && (entry.kind === 'service-start' ? entry.startOpId === undefined : entry.startOpId !== undefined)))
        && (entry.serviceId !== undefined || (entry.installationId === undefined && entry.startOpId === undefined)))) throw new Error('bad journal record');
      const sessions = raw.sessionCreates;
      if (sessions !== undefined && (!Array.isArray(sessions) || !sessions.every((entry) => entry &&
        typeof entry.preparationId === 'string' && typeof entry.sessionId === 'string' &&
        (entry.workspaceId === null || typeof entry.workspaceId === 'string') && typeof entry.preset === 'string' && typeof entry.managed === 'boolean' &&
        ['running', 'unknown', 'settled'].includes(entry.state) && [null, 'created', 'failed'].includes(entry.result)))) throw new Error('bad session journal');
      this.records = raw.records;
      this.extra = { ...raw };
      this.diskBytes = bytes;
    } catch (error) {
      this.records = [];
      this.corrupt = (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
    // 重启后没有可迁移的 ready：当时未落终态的记录保持 unknown，不当成成功。
    for (const entry of this.records) {
      if (entry.state === 'running') entry.state = 'unknown';
    }
  }

  get hasCorruptFile(): boolean { return this.corrupt; }

  /** Installation-backed writers hold the installer lease across disk comparison and commit. */
  setWriteGuard(guard: () => () => void): void { this.writeGuard = guard; }

  list(): WorkbenchOperationRecord[] { return this.records.map((entry) => ({ ...entry })); }

  sessionCreates(): SessionCreateRecord[] {
    return ((this.extra.sessionCreates ?? []) as SessionCreateRecord[]).map((entry) => ({ ...entry }));
  }

  saveSessionCreate(record: SessionCreateRecord): void {
    const previous = this.extra.sessionCreates;
    this.extra.sessionCreates = [record, ...this.sessionCreates().filter((entry) => entry.preparationId !== record.preparationId)];
    try { this.write(this.records); } catch (error) { this.extra.sessionCreates = previous; throw error; }
  }

  /** 记一次原操作；先落盘再让调用方做副作用。 */
  begin(kind: WorkbenchOperationKind, instanceId: string | null, resourceId: string | null,
    binding?: Pick<WorkbenchOperationRecord, 'serviceId' | 'installationId' | 'startOpId'>): WorkbenchOperationRecord {
    if (binding && (!['service-start', 'service-stop'].includes(kind) || !binding.serviceId || !['collector', 'voice'].includes(binding.serviceId)
      || !binding.installationId || !/^[a-f0-9]{64}$/.test(binding.installationId) || !instanceId || !/^[a-f0-9]{24}$/.test(instanceId)
      || (kind === 'service-start' ? binding.startOpId !== undefined : !binding.startOpId || !/^[a-f0-9]{24}$/.test(binding.startOpId)))) throw new Error('原服务操作绑定无效');
    const record: WorkbenchOperationRecord = {
      schemaVersion: 1,
      opId: randomBytes(12).toString('hex'),
      kind,
      instanceId,
      resourceId,
      state: 'running',
      startedAt: Date.now(),
      settledAt: null,
      detail: null,
      ...binding,
    };
    const next = [record, ...this.records];
    this.write(next);
    this.records = next;
    return { ...record };
  }

  /** A service receipt settles only the matching resource records in one commit. */
  settleServiceGroup(startId: string, stopIds: string[], detail: string, at = Date.now()): void {
    const ids = new Set([startId, ...stopIds]);
    if (ids.size !== stopIds.length + 1 || [...ids].some((id) => !this.records.some((entry) => entry.opId === id))) throw new Error('原服务记录不完整');
    const next = this.records.map((entry) => ids.has(entry.opId) && entry.state !== 'settled'
      ? { ...entry, state: 'settled' as const, settledAt: at, detail } : entry);
    this.write(next);
    this.records = next;
  }

  /** 落终态；只有确认到的终态才能解除对应的暂停。 */
  settle(opId: string, detail: string | null, at = Date.now()): void {
    if (!this.records.some((item) => item.opId === opId)) return;
    const next = this.records.map((entry) => entry.opId === opId ? { ...entry, state: 'settled' as const, settledAt: at, detail } : entry);
    this.write(next);
    this.records = next;
  }

  setResourceId(opId: string, resourceId: string): void {
    if (!this.records.some((item) => item.opId === opId)) throw new Error('原操作记录不存在');
    const next = this.records.map((entry) => entry.opId === opId ? { ...entry, resourceId } : entry);
    this.write(next);
    this.records = next;
  }

  /** 结果无法确认：保持未决，等原操作被核对，不清日志、不重试。 */
  markUnknown(opId: string, detail: string | null, at = Date.now()): void {
    if (!this.records.some((item) => item.opId === opId)) return;
    const next = this.records.map((entry) => entry.opId === opId ? { ...entry, state: 'unknown' as const, settledAt: at, detail } : entry);
    this.write(next);
    this.records = next;
  }

  /** 运行中的 service-start 是本宿主持有的生命周期记录；重载后会变为 unknown。 */
  unresolved(): WorkbenchOperationRecord[] {
    return this.records.filter((entry) => entry.state === 'unknown' || (entry.state === 'running' && entry.kind !== 'service-start')).map((entry) => ({ ...entry }));
  }

  private write(records: WorkbenchOperationRecord[]): void {
    if (this.corrupt) throw new Error('工作台操作记录不可读取，保留原文件');
    const release = this.writeGuard?.();
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      let current: Buffer | null = null;
      try {
        if (!lstatSync(this.file).isFile()) throw new Error('invalid journal path');
        current = readFileSync(this.file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if ((this.diskBytes === null) !== (current === null) || (this.diskBytes && current && !this.diskBytes.equals(current))) throw new Error('journal changed externally');
      const payload: JournalFile = { ...this.extra, schemaVersion: 1, records };
      assertJsonText(payload);
      const bytes = Buffer.from(JSON.stringify(payload, null, 2));
      const temporary = `${this.file}.${randomBytes(8).toString('hex')}.tmp`;
      try {
        const fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
        renameSync(temporary, this.file);
        const dir = openSync(dirname(this.file), constants.O_RDONLY | constants.O_NOFOLLOW);
        try { fsyncSync(dir); } finally { closeSync(dir); }
      } finally {
        rmSync(temporary, { force: true });
      }
      this.diskBytes = bytes;
      this.corrupt = false;
    } catch (error) {
      this.corrupt = true;
      throw error;
    } finally {
      release?.();
    }
  }
}
