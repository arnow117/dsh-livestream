/**
 * 舞台设计的宿主存储（REQ-023 / FEAT-020）：数据根在插件 dataDir 下的
 * stage-design-v1.json 和私有资产目录 stage-design-assets/。
 *
 * 安全模式照 OperationsStore：校验目录与常规文件、拒绝符号链接、进程内单写者 +
 * 独占锁文件，获取锁后重读版本。新资产先验证再持久写到舞台枚举不到的私有目录，
 * 最后同目录临时清单 rename 提交；提交前失败清理本次新文件，旧快照与资产仍可读。
 * 提交后在同锁下清理无引用旧文件；损坏或未知版本保留文件、拒绝写入。
 */

import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, fstatSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  ASSET_SLOTS, assetLimitOf, defaultStageDesign, isVideoType, parseStageDesignForm, parseStageDesignSnapshot,
  type AssetType, type StageDesignForm, type StageDesignSnapshot,
} from '../shared/stageDesign';

/** 损坏或无法确认独占：保留文件，拒绝写入并提示（舞台继续按默认/上次快照显示） */
export class StageDesignUnavailable extends Error { }

/** 版本冲突：其他窗口已保存更新 */
export class StageDesignConflict extends Error { constructor() { super('舞台设计已被修改，请刷新后重试'); } }

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** 素材文件的签名与封装复核：只认真实字节，不认扩展名或声明的 MIME。
 * 截断的签名头（如 20 字节 EBML 头）必须拒绝：视频至少要有可解析的容器结构。 */
export function detectAssetType(bytes: Uint8Array): AssetType | null {
  const ascii = (from: number, text: string): boolean => text.split('').every((c, i) => bytes[from + i] === c.charCodeAt(0));
  if (bytes.length >= 33 && ascii(0, '\x89PNG\r\n\x1a\n') && ascii(12, 'IHDR')) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && (ascii(0, 'GIF87a') || ascii(0, 'GIF89a'))) return 'image/gif';
  // WebP：RIFF 头 + WEBP + 首个 chunk id（VP8 / VP8L / VP8X）
  if (bytes.length >= 16 && ascii(0, 'RIFF') && ascii(8, 'WEBP')
    && (ascii(12, 'VP8 ') || ascii(12, 'VP8L') || ascii(12, 'VP8X'))) return 'image/webp';
  if (isWebmContainer(bytes)) return 'video/webm';
  if (isMp4Container(bytes)) return 'video/mp4';
  return null;
}

/** WebM/Matroska（EBML）：解析 EBML 头里的 DocType，且要求随后存在 Segment 元素开头。
 * 只扫描开头 4 KiB，足够容纳 EBML 头与 Segment 元素 id。 */
function isWebmContainer(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) return false;
  let at = 4;
  const readVint = (): number | null => {
    if (at >= bytes.length) return null;
    const first = bytes[at];
    let length = 1;
    let mask = 0x80;
    if (first === 0) return null;
    while (length <= 8 && !(first & mask)) { mask >>= 1; length += 1; }
    if (length > 8 || at + length > bytes.length) return null;
    let value = first & (mask - 1);
    for (let i = 1; i < length; i++) value = value * 256 + bytes[at + i];
    at += length;
    return value;
  };
  const headerSize = readVint();
  if (headerSize === null || headerSize <= 0 || at + headerSize > bytes.length || headerSize > 512) return false;
  const headerEnd = at + headerSize;
  let docType: string | null = null;
  while (at < headerEnd) {
    const idStart = at;
    const idVint = readVint();
    if (idVint === null) return false;
    const sizeVint = readVint();
    if (sizeVint === null) return false;
    void idVint;
    const id = bytes[idStart] === 0x42 && bytes[idStart + 1] === 0x82 ? 'docType' : `id-${idStart}`;
    if (id === 'docType') {
      const end = Math.min(at + sizeVint, bytes.length);
      docType = Array.from(bytes.subarray(at, end)).map((b) => String.fromCharCode(b)).join('');
    }
    at += sizeVint;
  }
  at = headerEnd;
  // DocType 必须是 webm/matroska；随后 4 KiB 内要出现 Segment 元素（0x18538067）
  if (docType !== 'webm' && docType !== 'matroska') return false;
  const scanEnd = Math.min(bytes.length, headerEnd + 4096);
  for (let i = headerEnd; i + 4 <= scanEnd; i++) {
    if (bytes[i] === 0x18 && bytes[i + 1] === 0x53 && bytes[i + 2] === 0x80 && bytes[i + 3] === 0x67) return true;
  }
  return false;
}

/** MP4：ftyp 在首位且可解析，随后顶层要出现 moov 或 mdat box。只走前 16 个顶层 box 头。 */
function isMp4Container(bytes: Uint8Array): boolean {
  if (bytes.length < 16 || !asciiOf(bytes, 4, 'ftyp')) return false;
  const ftypSize = (bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3];
  if (ftypSize < 16 || ftypSize > bytes.length) return false;
  let at = ftypSize;
  let boxes = 0;
  let hasPayload = false;
  while (at + 8 <= bytes.length && boxes < 16) {
    const size = (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (size === 0) { hasPayload ||= type === 'moov' || type === 'mdat'; break; }
    if (size < 8) return false;
    if (type === 'moov' || type === 'mdat') hasPayload = true;
    at += size;
    boxes += 1;
    if (hasPayload) return true;
  }
  return hasPayload;
}

function asciiOf(bytes: Uint8Array, from: number, text: string): boolean {
  return text.split('').every((c, i) => bytes[from + i] === c.charCodeAt(0));
}

// ── 有界 multipart 解析（owner 保存请求）────────────────

export type StageDesignUploadError = 'bad-content-type' | 'bad-multipart' | 'bad-metadata';

export interface StageDesignUpload {
  /** design 部件里的表单 JSON（尚未过 parseStageDesignSave） */
  form: unknown;
  /** 文件部件：表单字段名 → 字节 */
  files: Map<string, Uint8Array>;
}

const MAX_PARTS = 8;
const METADATA_LIMIT = 32 * 1024;

/**
 * 解析 multipart/form-data：design JSON 部件 + 各槽替换文件部件。
 * 请求体大小由路由先按 ASSET_LIMITS.requestBytes 拒绝；这里只保证结构可读。
 */
export function parseStageDesignUpload(contentType: string | null, body: Uint8Array): StageDesignUpload | StageDesignUploadError {
  const match = /multipart\/form-data\s*;.*boundary="?([^";]+)"?/i.exec(contentType ?? '');
  if (!match) return 'bad-content-type';
  const buffer = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const opening = Buffer.from(`--${match[1]}`);
  const delimiter = Buffer.from(`\r\n--${match[1]}`);
  if (!buffer.subarray(0, opening.length).equals(opening)) return 'bad-multipart';
  const files = new Map<string, Uint8Array>();
  let form: unknown = undefined;
  let parts = 0;
  let pos = opening.length;
  for (;;) {
    if (buffer[pos] === 0x2d && buffer[pos + 1] === 0x2d) break; // 结束线 `--`
    if (!(buffer[pos] === 0x0d && buffer[pos + 1] === 0x0a)) return 'bad-multipart';
    const start = pos + 2;
    const next = buffer.indexOf(delimiter, start);
    if (next < 0) return 'bad-multipart';
    parts += 1;
    if (parts > MAX_PARTS) return 'bad-multipart';
    const section = buffer.subarray(start, next);
    pos = next + delimiter.length;
    const divider = section.indexOf('\r\n\r\n');
    if (divider < 0) return 'bad-multipart';
    const headers = section.subarray(0, divider).toString('utf8').split('\r\n');
    const disposition = headers.find((h) => /^content-disposition\s*:/i.test(h)) ?? '';
    const name = /name="([^"]*)"/.exec(disposition)?.[1] ?? '';
    const isFile = /filename="/.test(disposition);
    const content = section.subarray(divider + 4);
    if (!name) return 'bad-multipart';
    if (name === 'design') {
      // design 部件就是表单 JSON；浏览器 FormData 会带 filename，这里不区分
      if (form !== undefined) return 'bad-multipart';
      if (content.byteLength > METADATA_LIMIT) return 'bad-metadata';
      try { form = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content)); } catch { return 'bad-metadata'; }
      continue;
    }
    if (!isFile || !content.byteLength) return 'bad-multipart';
    if (files.has(name)) return 'bad-multipart';
    files.set(name, new Uint8Array(content));
  }
  if (form === undefined) return 'bad-multipart';
  return { form, files };
}

// ── 存取 ─────────────────────────────────────────────

interface StoredRaw {
  snapshot: StageDesignSnapshot;
  /** 快照读不出来时的原因（保留文件，按默认设计显示，拒绝写入） */
  failure: string | null;
}

function defaultRaw(): StoredRaw {
  return { snapshot: defaultStageDesign(), failure: null };
}

export class StageDesignStore {
  private readonly file: string;
  private readonly lock: string;
  private readonly assetsDir: string;
  private current: StoredRaw;

  constructor(private readonly dir: string) {
    this.file = join(dir, 'stage-design-v1.json');
    this.lock = join(dir, '.stage-design-v1.lock');
    this.assetsDir = join(dir, 'stage-design-assets');
    this.current = this.load();
    // 启动收拢残留：必须在锁内以重新读取的有效清单为依据——
    // 构造时读到的清单可能已过期（另一实例在此期间提交了新版本），
    // 按过期清单清理会删掉已提交素材；锁内重读同时把内存快照对齐到已提交版本。
    if (!this.current.failure && this.acquireLock()) {
      try {
        const committed = this.readCommitted();
        this.current = { snapshot: committed, failure: null };
        this.sweepUnreferenced(committed);
      } finally { this.releaseLock(); }
    }
  }

  /** 当前生效快照（损坏时按默认设计继续显示） */
  view(): StageDesignSnapshot {
    return this.current.snapshot;
  }

  /** 非空时拒绝保存（路由用它返回 503 提示） */
  failure(): string | null {
    return this.current.failure;
  }

  /**
   * 舞台素材读取：ID 必须是当前提交清单里引用的资产，文件必须是私有目录里的常规文件。
   * 未知 ID、已撤下的素材、清单损坏时都返回 null（路由拒绝读取）。
   */
  assetFile(id: string): { file: string; type: AssetType } | null {
    if (this.current.failure || !/^[\da-f]{32}$/.test(id)) return null;
    const ref = ASSET_SLOTS.map((slot) => this.current.snapshot.assets[slot]).find((asset) => asset?.id === id);
    if (!ref) return null;
    const file = join(this.assetsDir, id);
    try {
      const stat = statSync(file);
      if (!stat.isFile()) return null;
    } catch {
      return null;
    }
    return { file, type: ref.type };
  }

  private assertDirectory(): void {
    const directory = statSync(this.dir);
    if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o022) !== 0
      || realpathSync(this.dir) !== resolve(this.dir)) throw new Error('舞台设计目录不可安全使用');
  }

  private load(): StoredRaw {
    const fallback = defaultRaw();
    try {
      this.assertDirectory();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
      return { snapshot: fallback.snapshot, failure: '舞台设计目录不可安全使用' };
    }
    let fd: number;
    try { fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
      return { snapshot: fallback.snapshot, failure: '舞台设计文件不可访问' };
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || stat.size > 1024 * 1024 || (stat.mode & 0o077) !== 0) {
        return { snapshot: fallback.snapshot, failure: '舞台设计文件不可安全读取' };
      }
      const bytes = readFileSync(fd);
      const after = fstatSync(fd);
      if (bytes.length !== stat.size || stat.dev !== after.dev || stat.ino !== after.ino || stat.size !== after.size) {
        return { snapshot: fallback.snapshot, failure: '舞台设计读取期间已变化' };
      }
      let parsed: unknown;
      try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch {
        return { snapshot: fallback.snapshot, failure: '舞台设计文件已损坏，已按默认设计显示；原文件保留' };
      }
      const snapshot = parseStageDesignSnapshot(parsed);
      if (!snapshot) return { snapshot: fallback.snapshot, failure: '舞台设计版本不受支持，已按默认设计显示；原文件保留' };
      return { snapshot, failure: null };
    } finally { closeSync(fd); }
  }

  private readCommitted(): StageDesignSnapshot {
    const fresh = this.load();
    if (fresh.failure) throw new StageDesignUnavailable(fresh.failure);
    return fresh.snapshot;
  }

  private acquireLock(): boolean {
    let fd: number;
    try {
      this.assertDirectory();
      fd = openSync(this.lock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    } catch {
      return false;
    }
    closeSync(fd);
    return true;
  }

  private releaseLock(): void {
    rmSync(this.lock, { force: true });
  }

  /** 删除清单里没有引用的资产文件（只认服务端生成的文件名） */
  private sweepUnreferenced(snapshot: StageDesignSnapshot): void {
    if (!existsSync(this.assetsDir)) return;
    const referenced = new Set(ASSET_SLOTS.map((slot) => snapshot.assets[slot]?.id).filter((id): id is string => !!id));
    for (const entry of readdirSync(this.assetsDir)) {
      if (!/^[\da-f]{32}$/.test(entry) || referenced.has(entry)) continue;
      rmSync(join(this.assetsDir, entry), { force: true });
    }
  }

  /**
   * 一次保存：验证 → 写新资产 → 提交清单 → 清理。任何一步失败都不动已发布的快照。
   * files 是本轮请求带来的替换文件（字段名 → 字节，类型按签名头判定）。
   */
  save(save: StageDesignForm & { expectedRevision: number }, files: Map<string, Uint8Array>): StageDesignSnapshot {
    if (this.current.failure) throw new StageDesignUnavailable(this.current.failure);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.assertDirectory();
    if (!this.acquireLock()) throw new StageDesignUnavailable('舞台设计正被其他保存占用，请稍后重试');
    const written: string[] = [];
    const temporary = join(this.dir, `.stage-design-${randomBytes(16).toString('hex')}.tmp`);
    let committed = false;
    try {
      const current = this.readCommitted();
      if (current.revision !== save.expectedRevision) throw new StageDesignConflict();
      if (current.revision >= Number.MAX_SAFE_INTEGER) throw new Error('版本号已耗尽');
      const nextAssets = { ...current.assets };
      for (const slot of ASSET_SLOTS) {
        const intent = save.slots[slot];
        if (intent === 'keep') continue;
        if (intent === 'clear') { nextAssets[slot] = null; continue; }
        const bytes = files.get(intent.name);
        if (!bytes?.byteLength) throw new Error(`槽位 ${slot} 的素材文件缺失或为空`);
        const type = detectAssetType(bytes);
        if (!type) throw new Error(`槽位 ${slot} 的素材不是受支持的图片或视频格式`);
        if ((slot === 'background' || slot === 'waitingCover') && isVideoType(type)) throw new Error(`槽位 ${slot} 只接受图片素材`);
        if (bytes.byteLength > assetLimitOf(type)) throw new Error(`槽位 ${slot} 的素材超过大小上限`);
        mkdirSync(this.assetsDir, { recursive: true, mode: 0o700 });
        const id = randomBytes(16).toString('hex');
        const target = join(this.assetsDir, id);
        const fd = openSync(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
        written.push(id);
        nextAssets[slot] = { id, type };
      }
      const next: StageDesignSnapshot = {
        version: 1, revision: current.revision + 1,
        look: save.look, brand: { ...save.brand }, assets: nextAssets,
        layout: structuredClone(save.layout),
      };
      const manifestFd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(manifestFd, JSON.stringify(next, null, 2)); fsyncSync(manifestFd); } finally { closeSync(manifestFd); }
      // 提交点 = 清单 rename。此后任何失败都不回滚、不清理本轮已提交素材：
      // rename 后磁盘清单已是 v2，失败清理 v2 素材会让新旧版本都读不到（EIO 注入曾暴露此问题）。
      renameSync(temporary, this.file);
      committed = true;
      try {
        const dirFd = openSync(this.dir, constants.O_RDONLY);
        try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
      } catch { /* 目录 fsync 失败不回滚已提交的 v2；持久性由 rename 语义与下次 fsync 保证 */ }
      // 读回校验；读回失败（如瞬时 EIO）时以刚写入且已校验的 next 为运行时快照，磁盘清单仍是 v2
      let snapshot: StageDesignSnapshot;
      try {
        snapshot = this.readCommitted();
      } catch {
        snapshot = next;
      }
      this.current = { snapshot, failure: null };
      try { this.sweepUnreferenced(snapshot); } catch { /* 收拢失败留给下次启动收拢 */ }
      return snapshot;
    } finally {
      // 提交点之前失败：清掉本轮新写的资产（它们不在任何已发布清单里）和临时清单
      if (!committed) for (const id of written) rmSync(join(this.assetsDir, id), { force: true });
      rmSync(temporary, { force: true });
      this.releaseLock();
    }
  }
}

/** 供路由把 design 部件的 JSON 变成已验证的保存输入 */
export function parseStageDesignSave(value: unknown): (StageDesignForm & { expectedRevision: number }) | null {
  if (!isRecord(value) || !Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 0) return null;
  const { expectedRevision, ...rest } = value;
  const form = parseStageDesignForm(rest);
  return form ? { ...form, expectedRevision: Number(expectedRevision) } : null;
}
