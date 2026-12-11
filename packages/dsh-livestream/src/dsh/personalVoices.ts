import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { yovoiceClient } from '../body/yovoiceTts';
import { runAudioProcess } from '../body/audioProcess';
import type { WorkbenchJournal } from './workbenchJournal';
import type { WorkbenchVoiceLibraryEntry } from '../shared/workbench';

/**
 * 本人的音色（FEAT-018）：上传、私有试听、命名保存、应用。
 *
 * 录音只落在 owner 自己的私有根；上游参考音色 id 是私有引用，不进浏览器 DTO。
 * 上传、试听、保存、应用是四个分开动作：上传只产生草稿，保存才进正式库。
 */

export interface PersonalVoiceEntry {
  id: string;
  name: string;
  /** 上游参考音色 id（私有引用） */
  referenceId: string;
  durationSec: number | null;
  state: 'draft' | 'saved';
  createdAt: number;
}

interface VoiceFile {
  schemaVersion: 1;
  entries: PersonalVoiceEntry[];
}

const MAX_ENTRIES = 20;
const MIN_DURATION_SEC = 1;
const MAX_DURATION_SEC = 60;

const json = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

function assertJsonText(value: unknown, depth = 0): void {
  if (depth > 64) throw new Error('voice nesting too deep');
  if (typeof value === 'string' && /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)) throw new Error('invalid voice text');
  if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) { assertJsonText(key, depth + 1); assertJsonText(entry, depth + 1); }
  }
}

export class PersonalVoiceLibrary {
  private readonly file: string;
  private entries: PersonalVoiceEntry[] = [];
  private corrupt = false;
  private extra: Record<string, unknown> = {};
  private diskBytes: Buffer | null = null;

  constructor(dataDir: string) {
    this.file = join(dataDir, 'personal-voices.json');
    this.load();
  }

  private load(): void {
    try {
      if (!lstatSync(this.file).isFile()) throw new Error('invalid voice path');
      const bytes = readFileSync(this.file);
      const parsed = json(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
      assertJsonText(parsed);
      if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.entries)) throw new Error('bad');
      if (!parsed.entries.every((entry): entry is PersonalVoiceEntry =>
        entry !== null && typeof entry === 'object'
        && typeof (entry as PersonalVoiceEntry).id === 'string'
        && typeof (entry as PersonalVoiceEntry).name === 'string'
        && typeof (entry as PersonalVoiceEntry).referenceId === 'string'
        && ((entry as PersonalVoiceEntry).durationSec === null || typeof (entry as PersonalVoiceEntry).durationSec === 'number')
        && typeof (entry as PersonalVoiceEntry).createdAt === 'number'
        && ((entry as PersonalVoiceEntry).state === 'draft' || (entry as PersonalVoiceEntry).state === 'saved'))) throw new Error('bad entry');
      this.entries = parsed.entries;
      this.extra = { ...parsed };
      this.diskBytes = bytes;
    } catch (error) {
      this.entries = [];
      this.corrupt = (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }

  get hasCorruptFile(): boolean { return this.corrupt; }

  /** 浏览器看到的列表：只有逻辑 id 和名字。 */
  view(appliedId: string): WorkbenchVoiceLibraryEntry[] {
    return this.entries
      .filter((entry) => entry.state === 'saved')
      .map((entry) => ({
        id: entry.id,
        name: entry.name,
        durationSec: entry.durationSec,
        applied: entry.id === appliedId,
        createdAt: entry.createdAt,
      }));
  }

  /** 草稿也在列表里（用于继续试听/保存），但不进正式库视图。 */
  draft(id: string): PersonalVoiceEntry | null {
    return this.entries.find((entry) => entry.id === id && entry.state === 'draft') ?? null;
  }

  saved(id: string): PersonalVoiceEntry | null {
    return this.entries.find((entry) => entry.id === id && entry.state === 'saved') ?? null;
  }

  find(id: string): PersonalVoiceEntry | null {
    return this.entries.find((entry) => entry.id === id) ?? null;
  }

  /** 已应用音色的上游参考 id；没有或找不到时为 null（回落到声音设计）。 */
  referenceIdFor(appliedId: string): string | null {
    if (!appliedId) return null;
    const entry = this.saved(appliedId);
    return entry ? entry.referenceId : null;
  }

  /** 上传参考录音，得到一个草稿条目。上传失败不留半截条目。 */
  async upload(name: string, audio: Uint8Array, signal: AbortSignal, options: { journal: WorkbenchJournal; instanceId: string; ffprobe: string; isCurrent: () => boolean }): Promise<PersonalVoiceEntry> {
    if (this.corrupt) throw new Error('私有音色库不可读取，保留原文件');
    if (this.entries.length >= MAX_ENTRIES) throw new Error('私有音色已到上限');
    if (!audio.byteLength || audio.byteLength > 20 * 1024 * 1024) throw new Error('录音大小无效');
    const drafts = this.entries.filter((entry) => entry.state === 'draft');
    if (drafts.length >= MAX_ENTRIES) throw new Error('私有草稿已到上限，请先清理');
    const stagingRoot = join(dirname(this.file), 'voice-staging');
    mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(stagingRoot, 'reference-'));
    let duration: number;
    try {
      const input = join(staging, 'input');
      await writeFile(input, audio, { flag: 'wx', mode: 0o600 });
      const output = await runAudioProcess(options.ffprobe, ['-v', 'error', '-show_entries', 'format=format_name,duration', '-of', 'json', input], signal);
      const format = json(json(JSON.parse(output))?.format);
      const formats = typeof format?.format_name === 'string' ? format.format_name.split(',') : [];
      duration = Number(format?.duration);
      if (!formats.some((value) => ['wav', 'mp3', 'flac', 'ogg', 'mov', 'm4a'].includes(value))
        || !Number.isFinite(duration) || duration < MIN_DURATION_SEC || duration > MAX_DURATION_SEC) throw new Error('invalid audio');
    } catch {
      throw new Error('录音格式无效或时长不在 1～60 秒');
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    signal.throwIfAborted();
    if (!options.isCurrent()) throw new Error('语音实例已变化');
    const client = yovoiceClient();
    const record = options.journal.begin('voice-upload', options.instanceId, null);
    try {
      const committed: { entry: PersonalVoiceEntry | null } = { entry: null };
      await client.uploadReferenceVoice(name || '本人音色', audio, signal, (uploaded, activeSignal) => {
        options.journal.setResourceId(record.opId, uploaded.id);
        activeSignal.throwIfAborted();
        if (!options.isCurrent()) throw new Error('语音实例已变化');
        const entry: PersonalVoiceEntry = {
          id: randomBytes(8).toString('hex'),
          name: name.trim() || uploaded.name || '本人音色',
          referenceId: uploaded.id,
          durationSec: duration,
          state: 'draft',
          createdAt: Date.now(),
        };
        const next = [entry, ...this.entries];
        this.write(next);
        options.journal.settle(record.opId, '参考音色已保存为草稿');
        this.entries = next;
        committed.entry = entry;
      });
      if (!committed.entry) throw new Error('参考音色未完成本地提交');
      return { ...committed.entry };
    } catch (error) {
      client.hold();
      try { options.journal.markUnknown(record.opId, '参考音色上传或本地提交未确认'); } catch { /* preserve the prior record */ }
      throw error;
    }
  }

  /** 命名保存：草稿转正，进正式库。 */
  save(id: string, name: string): PersonalVoiceEntry {
    const entry = this.entries.find((item) => item.id === id);
    if (!entry) throw new Error('没有这个音色');
    const trimmed = name.trim();
    if (!trimmed) throw new Error('音色名字无效');
    if ([...trimmed].length > 40) throw new Error('音色名字过长');
    const updated: PersonalVoiceEntry = { ...entry, name: trimmed, state: 'saved' };
    const next = this.entries.map((item) => item.id === id ? updated : item);
    this.write(next);
    this.entries = next;
    return { ...updated };
  }

  remove(id: string): void {
    const next = this.entries.filter((entry) => entry.id !== id);
    this.write(next);
    this.entries = next;
  }

  private write(entries: PersonalVoiceEntry[]): void {
    if (this.corrupt) throw new Error('私有音色库不可读取，保留原文件');
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      let current: Buffer | null = null;
      try {
        if (!lstatSync(this.file).isFile()) throw new Error('invalid voice path');
        current = readFileSync(this.file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if ((this.diskBytes === null) !== (current === null) || (this.diskBytes && current && !this.diskBytes.equals(current))) throw new Error('voice library changed externally');
      const payload: VoiceFile = { ...this.extra, schemaVersion: 1, entries };
      assertJsonText(payload);
      const bytes = Buffer.from(JSON.stringify(payload, null, 2));
      const temporary = `${this.file}.${randomBytes(8).toString('hex')}.tmp`;
      try {
        writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
        renameSync(temporary, this.file);
      } finally {
        rmSync(temporary, { force: true });
      }
      this.diskBytes = bytes;
      this.corrupt = false;
    } catch (error) {
      this.corrupt = true;
      throw error;
    }
  }
}
