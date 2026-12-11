import { randomBytes } from 'node:crypto';
import { closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, fstatSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseOperationsSave, type OperationsSave, type OperationsView } from '../shared/operations';

const empty = (): OperationsView => ({ script: { revision: 0, text: '' }, products: { revision: 0, items: [] } });
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** A private file, independent of legacy settings. Invalid data is never replaced. */
export class OperationsStore {
  private readonly file: string;
  private readonly lock: string;
  constructor(private readonly dir: string) {
    this.file = join(dir, 'operations-v1.json');
    this.lock = join(dir, '.operations-v1.lock');
  }
  private assertDirectory(): void {
    const directory = statSync(this.dir);
    if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o022) !== 0
      || realpathSync(this.dir) !== resolve(this.dir)) throw new Error('运营资料目录不可安全使用');
  }
  private read(): { raw: Record<string, unknown>; view: OperationsView } {
    try { this.assertDirectory(); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { raw: {}, view: empty() };
      throw error;
    }
    let fd: number;
    try { fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { raw: {}, view: empty() };
      throw error;
    }
    let raw: unknown;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || stat.size > 1024 * 1024 || (stat.mode & 0o077) !== 0) throw new Error('运营资料文件不可安全读取');
      const bytes = readFileSync(fd);
      const after = fstatSync(fd);
      const current = lstatSync(this.file);
      if (bytes.length !== stat.size || stat.dev !== after.dev || stat.ino !== after.ino || stat.size !== after.size
        || stat.mtimeMs !== after.mtimeMs || stat.dev !== current.dev || stat.ino !== current.ino) throw new Error('运营资料读取期间已变化');
      raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } finally { closeSync(fd); }
    if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.script) || !isRecord(raw.products)) throw new Error('运营资料格式不兼容，已保留原文件');
    const script = parseOperationsSave({ domain: 'script', expectedRevision: raw.script.revision, text: raw.script.text, ...(Object.hasOwn(raw.script, 'opening') ? { opening: raw.script.opening } : {}), ...(Object.hasOwn(raw.script, 'persona') ? { persona: raw.script.persona } : {}) });
    const items = Array.isArray(raw.products.items) ? raw.products.items.map((item: unknown) => isRecord(item)
      ? { id: item.id, name: item.name, aliases: item.aliases, details: item.details } : item) : raw.products.items;
    const products = parseOperationsSave({ domain: 'products', expectedRevision: raw.products.revision, items });
    if (!script || script.domain !== 'script' || !products || products.domain !== 'products') throw new Error('运营资料无效，已保留原文件');
    return { raw, view: { script: { revision: script.expectedRevision, text: script.text, ...(script.opening !== undefined ? { opening: script.opening } : {}), ...(script.persona !== undefined ? { persona: script.persona } : {}) }, products: { revision: products.expectedRevision, items: products.items } } };
  }
  view(): OperationsView { return this.read().view; }
  save(input: OperationsSave): OperationsView {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.assertDirectory();
    const lockFd = openSync(this.lock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    const temp = join(this.dir, `.operations-${randomBytes(16).toString('hex')}.tmp`);
    try {
      const { raw, view } = this.read();
      if (view[input.domain].revision !== input.expectedRevision) throw new OperationsConflict();
      if (input.expectedRevision >= Number.MAX_SAFE_INTEGER) throw new Error('版本号已耗尽');
      const oldItems = isRecord(raw.products) && Array.isArray(raw.products.items) ? raw.products.items : [];
      const next = input.domain === 'script'
        ? { ...raw, version: 1, script: { ...(isRecord(raw.script) ? raw.script : {}), revision: input.expectedRevision + 1, text: input.text, ...(input.opening !== undefined ? { opening: input.opening } : {}), ...(input.persona !== undefined ? { persona: input.persona } : {}) }, products: raw.products ?? view.products }
        : { ...raw, version: 1, script: raw.script ?? view.script, products: { ...(isRecord(raw.products) ? raw.products : {}), revision: input.expectedRevision + 1, items: input.items.map((item) => ({ ...oldItems.find((old: unknown) => isRecord(old) && old.id === item.id), ...item })) } };
      const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(fd, JSON.stringify(next, null, 2)); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temp, this.file);
      const dirFd = openSync(this.dir, constants.O_RDONLY);
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
      return this.read().view;
    } finally {
      rmSync(temp, { force: true });
      closeSync(lockFd);
      rmSync(this.lock, { force: true });
    }
  }
}
export class OperationsConflict extends Error { constructor() { super('资料已被修改，请刷新后重试'); } }
