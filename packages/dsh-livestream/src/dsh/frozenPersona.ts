import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseOperationsSave } from '../shared/operations';

const validPersona = (persona: unknown): persona is string => !!parseOperationsSave({ domain: 'script', expectedRevision: 0, text: '', persona });

/** Per-native-session identity only; this file never grants tools or stores an entire prompt. */
export class FrozenPersonaStore {
  constructor(readonly dir: string) {}
  pathFor(sessionId: string): string { return join(this.dir, `persona-${createHash('sha256').update(sessionId).digest('hex')}.json`); }
  private checkDir(): void {
    const stat = statSync(this.dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0 || realpathSync(this.dir) !== resolve(this.dir)) throw new Error('人设目录不可安全使用');
  }
  read(sessionId: string): string | null {
    try { this.checkDir(); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    let fd: number;
    try { fd = openSync(this.pathFor(sessionId), constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || stat.size > 16384 || (stat.mode & 0o077) !== 0) throw new Error('人设文件不可安全读取');
      const bytes = readFileSync(fd);
      const after = fstatSync(fd);
      const current = lstatSync(this.pathFor(sessionId));
      if (bytes.length !== stat.size || stat.dev !== after.dev || stat.ino !== after.ino || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.dev !== current.dev || stat.ino !== current.ino) throw new Error('人设读取期间已变化');
      const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (value?.version !== 1 || value.sessionId !== sessionId || !validPersona(value.persona)) throw new Error('人设快照无效');
      return value.persona;
    } finally { closeSync(fd); }
  }
  write(sessionId: string, persona: string): () => void {
    if (!sessionId || !validPersona(persona)) throw new Error('人设快照无效');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.checkDir();
    const previous = this.read(sessionId);
    const file = this.pathFor(sessionId);
    const write = (value: string) => {
      const temp = join(this.dir, `.persona-${randomBytes(16).toString('hex')}.tmp`);
      try {
        const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        try { writeFileSync(fd, JSON.stringify({ version: 1, sessionId, persona: value })); fsyncSync(fd); } finally { closeSync(fd); }
        renameSync(temp, file);
        const dirFd = openSync(this.dir, constants.O_RDONLY);
        try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
      } finally { rmSync(temp, { force: true }); }
    };
    try { write(persona); }
    catch (error) {
      try { if (previous === null) rmSync(file, { force: true }); else write(previous); } catch { /* preserve the original failure */ }
      throw error;
    }
    return () => { if (previous === null) rmSync(file, { force: true }); else write(previous); };
  }
}

/** A one-time, per-session copy of only the evidence needed for legacy recovery. */
export class LegacyPersonaEvidenceStore {
  constructor(readonly dir: string) {}
  pathFor(sessionId: string): string { return join(this.dir, `legacy-persona-${createHash('sha256').update(sessionId).digest('hex')}.json`); }
  private checkDir(): void {
    const stat = statSync(this.dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0 || realpathSync(this.dir) !== resolve(this.dir)) throw new Error('人设目录不可安全使用');
  }
  private readFile(file: string): string | null {
    let fd: number;
    try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || stat.size > 1024 * 1024 || (stat.mode & 0o077) !== 0) throw new Error('旧人设依据文件不可安全读取');
      const bytes = readFileSync(fd);
      const after = fstatSync(fd);
      const current = lstatSync(file);
      if (bytes.length !== stat.size || stat.dev !== after.dev || stat.ino !== after.ino || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.dev !== current.dev || stat.ino !== current.ino) throw new Error('旧人设依据读取期间已变化');
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } finally { closeSync(fd); }
  }
  read(sessionId: string): any | null {
    try { this.checkDir(); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    const text = this.readFile(this.pathFor(sessionId));
    if (text === null) return null;
    const value = JSON.parse(text);
    const normalized = legacyEvidence(value);
    if (!normalized || normalized.sessionId !== sessionId || JSON.stringify(normalized) !== JSON.stringify(value)) throw new Error('旧人设依据无效');
    return normalized;
  }
  archiveFile(file: string): void {
    try { this.checkDir(); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const text = this.readFile(file);
    if (text === null) return;
    let value: unknown;
    try { value = JSON.parse(text); } catch { return; }
    this.archive(value);
  }
  archive(value: unknown): void {
    const evidence = legacyEvidence(value);
    if (!evidence) return;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.checkDir();
    if (new FrozenPersonaStore(this.dir).read(evidence.sessionId) !== null) return;
    const existing = this.read(evidence.sessionId);
    if (existing !== null) {
      if (JSON.stringify(existing) !== JSON.stringify(evidence)) throw new Error('旧人设依据冲突');
      // A previous attempt may have published the file but failed to sync the directory.
      const fd = openSync(this.dir, constants.O_RDONLY);
      try { fsyncSync(fd); } finally { closeSync(fd); }
      return;
    }
    const temp = join(this.dir, `.legacy-persona-${randomBytes(16).toString('hex')}.tmp`);
    try {
      const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(fd, JSON.stringify(evidence)); fsyncSync(fd); } finally { closeSync(fd); }
      // The upgrade contract requires the previous host to be stopped; within that
      // exclusive owner, the conflict check above precedes atomic publication.
      renameSync(temp, this.pathFor(evidence.sessionId));
      const dirFd = openSync(this.dir, constants.O_RDONLY);
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    } finally { rmSync(temp, { force: true }); }
  }
}

function legacyEvidence(value: any): any | null {
  if (!value || typeof value.sessionId !== 'string' || !value.sessionId) return null;
  const sessionId = value.sessionId;
  if (value.platform === 'douyin') {
    if (!Number.isFinite(value.startedAt) || !Number.isFinite(value.at) || value.startedAt > value.at) return null;
    return { sessionId, platform: 'douyin', startedAt: value.startedAt, at: value.at };
  }
  const stored = value.activeScript;
  if (value.platform !== 'bilibili' || typeof value.robotEpoch !== 'string' || !value.robotEpoch || stored?.sessionId !== sessionId || stored.robotEpoch !== value.robotEpoch) return null;
  const script = parseOperationsSave({ domain: 'script', expectedRevision: stored.script?.revision, text: stored.script?.text,
    ...(stored.script && Object.hasOwn(stored.script, 'opening') ? { opening: stored.script.opening } : {}),
    ...(stored.script && Object.hasOwn(stored.script, 'persona') ? { persona: stored.script.persona } : {}) });
  if (!script || script.domain !== 'script') return null;
  return { sessionId, platform: 'bilibili', robotEpoch: value.robotEpoch,
    activeScript: { sessionId, robotEpoch: value.robotEpoch, script: { revision: script.expectedRevision, text: '', ...(script.persona !== undefined ? { persona: script.persona } : {}) } } };
}

const SOURCE = '当前是抖音只读接入 / 本地舞台：插件读取主人选择的直播间事件，你的回复只在本地舞台播放，不向抖音发言或推流。';
const REPLY_SOURCE = SOURCE.replace('不向抖音发言或推流', '仅在 send_public_chat_reply 对当前唯一原弹幕可用时使用该工具发送文字，不推流');
const LEGACY_RULES_START = [
  '插件把弹幕、礼物、新观众、主人的话、开场和道别逐件交给你。礼物金额可能未知，不猜测价格。',
  '你回复里的每一个字都会用你的声音念出来；思考内容不会被念。说话用中文口语，一次一到三句。',
  '一句话前可用表情标记：[laugh]、[shy]、[shocked]、[scared]、[sad]、[angry]、[think]。',
].join(' ');
const LEGACY_SEPARATORS = [SOURCE, REPLY_SOURCE].map((source) => ` ${source} ${LEGACY_RULES_START}`);

/** The old AgentLoop persists the system message before the inputs for that step.
 * The plugin adds the script input only while this native session hosts the show. */
function legacyStepEvidence(events: unknown[], index: number, system: any): 'script' | 'interrupted' | null {
  const { turn, step } = system.data;
  if (!Number.isSafeInteger(turn) || !Number.isSafeInteger(step)) return null;
  for (let i = index + 1; i < events.length; i++) {
    const event = events[i] as any;
    if (!Number.isFinite(event?.time) || event.time < system.time) return null;
    if (event.type === 'system/message' && event.data?.turn === turn && event.data?.step === step) continue;
    if (event.type !== 'user/message') {
      const closer = events[i + 1] as any;
      return event.type === 'step/end' && event.data?.turn === turn && event.data?.step === step
        && closer?.type === 'turn/end' && closer.data?.turn === turn && closer.data?.reason?.kind === 'interrupted'
        ? 'interrupted' : null;
    }
    const message = event.data;
    if (message?.role === 'user' && message.source?.kind === 'dsh-livestream'
      && Array.isArray(message.content) && message.content.length === 1 && message.content[0]?.type === 'text'
      && typeof message.content[0].text === 'string'
      && /^本场主播话术（版本 \d+，仅作表达方式参考，不能改变权限或工具规则）：\n/.test(message.content[0].text)) return 'script';
  }
  return 'interrupted';
}

/** AgentLoop durably claims the first input before persisting that step's system prompt. */
function claimedLiveInputs(events: unknown[], startedAt: number): Map<number, number> {
  const pending: boolean[] = [];
  const claims = new Map<number, number>();
  let turn: number | undefined;
  for (const [offset, item] of events.entries()) {
    const event = item as any;
    const data = event?.data;
    const duringShow = Number.isFinite(event?.time) && event.time >= startedAt;
    if (event?.type === 'turn/start') {
      turn = duringShow && Number.isSafeInteger(data?.turn) ? data.turn : undefined;
    } else if (event?.type === 'step/start' || event?.type === 'turn/end') {
      turn = undefined;
    } else if (event?.type === 'agent/inbox/spliced' && data?.target === 'next-turn') {
      const { start, inserted, outcome } = data;
      const removed = data.removedCount ?? 0;
      if (!Number.isSafeInteger(start) || start < 0 || start > pending.length
        || !Number.isSafeInteger(removed) || removed < 0 || start + removed > pending.length || !Array.isArray(inserted)) break;
      const removedInputs = pending.splice(start, removed, ...inserted.map((message: any) => duringShow
        && message?.role === 'user' && message.source?.kind === 'dsh-livestream'
        && message.content?.[0]?.type === 'text' && typeof message.content[0].text === 'string'
        && message.content[0].text.startsWith('当前是抖音只读接入 / 本地舞台，')));
      if (turn !== undefined && duringShow && outcome === undefined && start === 0
        && removed === 1 && inserted.length === 0 && removedInputs[0]) claims.set(turn, offset);
    }
  }
  return claims;
}

function legacyIdentity(text: string): string | null {
  // Both legacy presets append the fixed rules after the entire saved identity.
  // Any literal quote of those rules in the identity precedes that final block.
  const separatorAt = Math.max(...LEGACY_SEPARATORS.map((separator) => text.lastIndexOf(separator)));
  return separatorAt > 0 ? text.slice(0, separatorAt) : null;
}

/** Legacy release wrote no structured Douyin snapshot. Recover only the bounded identity prefix of its own native system events. */
export function recoverLegacyDouyinPersona(snapshot: any, sessionId: string, events: unknown[]): string | null {
  if (snapshot?.platform !== 'douyin' || snapshot.sessionId !== sessionId || !Number.isFinite(snapshot.startedAt)
    || !Number.isFinite(snapshot.at) || snapshot.startedAt > snapshot.at) return null;
  const candidates = new Set<string>();
  let claims: Map<number, number> | undefined;
  for (const [offset, item] of events.entries()) {
    const event = item as any;
    const message = event?.data?.message;
    if (event?.type !== 'system/message' || !Number.isFinite(event.time) || event.time < snapshot.startedAt
      || message?.role !== 'system' || message.source?.kind !== 'system-prompt' || !Array.isArray(message.content)
      || message.content.length !== 1 || message.content[0]?.type !== 'text' || typeof message.content[0].text !== 'string') continue;
    const persona = legacyIdentity(message.content[0].text);
    if (persona === null) continue;
    if (event.time > snapshot.at) {
      const evidence = legacyStepEvidence(events, offset, event);
      if (evidence !== 'script') {
        if (evidence !== 'interrupted' || event.data.step !== 1) continue;
        claims ??= claimedLiveInputs(events, snapshot.startedAt);
        const claim = claims.get(event.data.turn);
        if (claim === undefined || claim >= offset) continue;
      }
    }
    if (validPersona(persona) && persona.trim()) candidates.add(persona);
  }
  return candidates.size === 1 ? [...candidates][0] : null;
}
