/** Trusted, loopback-only store access. Model input never chooses the endpoint or token. */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const MAX_RESPONSE = 64 * 1024;
const CATALOG_PAGE_SIZE = 50;
// A page can contain 50 projected rows with multi-byte or JSON-escaped fields.
const MAX_CATALOG_PAGE = 512 * 1024;
const SKILLS = [
  { id: 'store-greeting', path: 'greeting/SKILL.md', sha256: 'ee2692300bdd4694e84687d2528c9a06f02267187b684e99af47a97ff047ca54' },
  { id: 'store-sales-guide', path: 'sales-guide/SKILL.md', sha256: 'dd6a070bf6edf2020cc1cbc317f11c778b19ceb16857ce4961e890dcacc13a2b' },
] as const;
const MANIFEST_HASH = '024a07c87659d6c134290a44c29f379ed7e6361175bdcb58689e90216696f9a4';
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256;

export type StoreBundleIdentity = { version: string; manifestSha256: string };
export type StoreSkill = { id: string; version: string; sha256: string; body: string };
export type StoreBinding = { status: 'bound'; endpointId: string; channel: 'live'; storeId: string; bindingId: string; bindingRevision: number; skillBundleVersion: string; availableSkillBundle?: StoreBundleIdentity };
export const validStoreVersion = (v: unknown): v is string => typeof v === 'string' && v.length <= 32 && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v);
const validHash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
export function sameStoreBinding(a: StoreBinding, b: BindingResult): boolean {
  return !!b && b.status === 'bound' && a.endpointId === b.endpointId && a.channel === b.channel
    && a.storeId === b.storeId && a.bindingId === b.bindingId && a.bindingRevision === b.bindingRevision;
}
export type BindingResult = StoreBinding | { status: 'unbound'; reason: 'no-binding' } | { status: 'unavailable' };
export type StoreConfig = { url: string; token: string; endpointId: string; skillRoot: string; manifestSha256?: string; manifestSha256File?: string };
export type StoreProduct = { productId: string; skuId: string; name: string; aliases: string[]; priceFen: number | null; onSale: boolean; availableQuantity: number | null; publicNote: string | null };
export type StoreCatalog = { catalogRevision: number; items: StoreProduct[] };
export type StoreGreeting = { status: 'ok'; storeName: string; publicGuidance: string | null }
  | { status: 'denied' } | { status: 'unavailable'; reason: string };

class StoreHttpError extends Error {
  constructor(readonly status: number) { super('store unavailable'); }
}
function validText(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
    && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)
    && Buffer.byteLength(value, 'utf8') <= maxBytes;
}

function projectProduct(value: unknown): StoreProduct | null {
  if (!record(value) || !nonempty(value.productId) || !nonempty(value.skuId) || !nonempty(value.name)
    || !Array.isArray(value.aliases) || value.aliases.length > 10 || !value.aliases.every((v) => typeof v === 'string' && v.length <= 32)
    || !(value.priceFen === null || (Number.isSafeInteger(value.priceFen) && (value.priceFen as number) >= 0))
    || typeof value.onSale !== 'boolean'
    || !(value.availableQuantity === null || (Number.isSafeInteger(value.availableQuantity) && (value.availableQuantity as number) >= 0))
    || !(value.publicNote === null || (typeof value.publicNote === 'string' && value.publicNote.length <= 200))) return null;
  return { productId: value.productId, skuId: value.skuId, name: value.name, aliases: value.aliases as string[],
    priceFen: value.priceFen as number | null, onSale: value.onSale, availableQuantity: value.availableQuantity as number | null, publicNote: value.publicNote };
}

/** Incomplete configuration remains configured but unavailable; it never falls back to local catalog. */
export function storeConfigFromEnv(env: NodeJS.ProcessEnv): StoreConfig | null | 'invalid' {
  const values = [env.DSH_STORE_URL, env.DSH_STORE_TOKEN, env.DSH_STORE_ENDPOINT_ID, env.DSH_STORE_SKILL_ROOT];
  if (values.every((v) => !v)) return null;
  if (values.some((v) => !v) || !nonempty(values[2]) || !isAbsolute(values[3]!) || /[\r\n]/.test(values[1]!)) return 'invalid';
  try {
    const url = new URL(values[0]!);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return 'invalid';
    const manifestSha256 = env.DSH_STORE_MANIFEST_SHA256;
    const manifestSha256File = env.DSH_STORE_MANIFEST_SHA256_FILE;
    if ((manifestSha256 !== undefined && !validHash(manifestSha256)) || (manifestSha256File !== undefined && (!isAbsolute(manifestSha256File) || manifestSha256 !== undefined))) return 'invalid';
    return { url: url.origin, token: values[1]!, endpointId: values[2]!, skillRoot: values[3]!, ...(manifestSha256 ? { manifestSha256 } : {}), ...(manifestSha256File ? { manifestSha256File } : {}) };
  } catch { return 'invalid'; }
}

function readBundleFile(root: string, relative: string, limit: number): Buffer {
  if (!isAbsolute(root) || realpathSync(root) !== resolve(root)) throw new Error('invalid store skill directory');
  const directories = [root, ...(dirname(relative) === '.' ? [] : [join(root, dirname(relative))])];
  const parents = directories.map((dir) => { const st = lstatSync(dir); if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('invalid store skill directory'); return st; });
  const file = join(root, relative);
  const original = lstatSync(file);
  if (!original.isFile() || original.isSymbolicLink()) throw new Error('invalid store skill file');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== original.dev || st.ino !== original.ino || st.size > limit) throw new Error('invalid store skill file');
    directories.forEach((dir, i) => { const now = lstatSync(dir); if (!now.isDirectory() || now.dev !== parents[i].dev || now.ino !== parents[i].ino) throw new Error('store skill directory changed'); });
    const bytes = Buffer.alloc(st.size + 1);
    let offset = 0;
    while (offset < bytes.length) { const n = readSync(fd, bytes, offset, bytes.length - offset, null); if (!n) break; offset += n; }
    if (offset !== st.size) throw new Error('store skill file changed');
    return bytes.subarray(0, offset);
  } finally { closeSync(fd); }
}

/** No service response can authorize arbitrary bytes: the operator pins the digest
 * extracted from the verified release artifact; legacy callers retain only V1. */
export async function loadStoreSkills(root: string, identity?: StoreBundleIdentity, trustedDigest?: string): Promise<ReadonlyArray<StoreSkill>> {
  const trusted = trustedDigest ?? (identity?.version === '1.0.0' && identity.manifestSha256 === MANIFEST_HASH ? MANIFEST_HASH : undefined);
  const expectedHash = identity ? trusted : MANIFEST_HASH;
  if (identity && (!validStoreVersion(identity.version) || !validHash(identity.manifestSha256) || !validHash(trusted) || identity.manifestSha256 !== trusted)) throw new Error('store skill manifest mismatch');
  const manifestBytes = readBundleFile(root, 'manifest.json', 16 * 1024);
  if (hash(manifestBytes) !== expectedHash) throw new Error('store skill manifest mismatch');
  const decode = (bytes: Buffer) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const manifest: unknown = JSON.parse(decode(manifestBytes));
  if (!record(manifest) || Object.keys(manifest).sort().join(',') !== 'bundleVersion,skills' || !validStoreVersion(manifest.bundleVersion) || manifest.bundleVersion !== (identity?.version ?? '1.0.0') || !Array.isArray(manifest.skills) || manifest.skills.length !== SKILLS.length) throw new Error('invalid store skill manifest');
  return SKILLS.map((expected) => {
    const matches = (manifest.skills as unknown[]).filter((entry) => record(entry) && entry.id === expected.id);
    const item = matches[0];
    if (matches.length !== 1 || !record(item) || Object.keys(item).sort().join(',') !== 'id,name,path,sha256,version' || item.name !== expected.id || !validStoreVersion(item.version) || item.path !== expected.path || !validHash(item.sha256) || (!identity && (item.version !== '1.0.0' || item.sha256 !== expected.sha256))) throw new Error('invalid store skill declaration');
    const bytes = readBundleFile(root, expected.path, MAX_RESPONSE);
    if (!bytes.length || hash(bytes) !== item.sha256) throw new Error('store skill body mismatch');
    const body = decode(bytes);
    if (!body.startsWith('---')) throw new Error('invalid store skill body');
    return { id: expected.id, version: item.version, sha256: item.sha256, body };
  });
}

export class StoreChannel {
  constructor(private readonly config: StoreConfig | null | 'invalid') {}
  get configured(): boolean { return this.config !== null; }

  private async request(path: string, body?: unknown, maxBytes = MAX_RESPONSE, options?: { signal?: AbortSignal; strictUtf8?: boolean; require200?: boolean }): Promise<unknown> {
    if (!this.config || this.config === 'invalid') throw new Error('store unavailable');
    const response = await fetch(new URL(path, this.config.url), {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: options?.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(2000)]) : AbortSignal.timeout(2000),
      headers: { authorization: `Bearer ${this.config.token}`, 'cache-control': 'no-store', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok || (options?.require200 && response.status !== 200)) {
      await response.body?.cancel().catch(() => {});
      throw new StoreHttpError(response.status);
    }
    if (!response.body) throw new Error('store unavailable');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > maxBytes) throw new Error('store response too large');
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    const bytes = Buffer.concat(chunks);
    return JSON.parse(options?.strictUtf8 ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : bytes.toString('utf8'));
  }

  /** Per-turn public projection; a successful read is not itself authorization to use it. */
  async greeting(binding: StoreBinding, signal?: AbortSignal): Promise<StoreGreeting> {
    if (!this.config || this.config === 'invalid' || binding.endpointId !== this.config.endpointId) return { status: 'unavailable', reason: 'configuration' };
    try {
      const data = await this.request('/v1/channel/live/greeting', {
        bindingId: binding.bindingId, bindingRevision: binding.bindingRevision,
      }, MAX_RESPONSE, { signal, strictUtf8: true, require200: true });
      if (!record(data) || data.status !== 'ok' || data.channel !== binding.channel || data.endpointId !== binding.endpointId
        || data.storeId !== binding.storeId || data.bindingId !== binding.bindingId || data.bindingRevision !== binding.bindingRevision
        || !validText(data.storeName, MAX_RESPONSE)
        || !(data.publicGuidance === null || validText(data.publicGuidance, 4096))) return { status: 'unavailable', reason: 'invalid-response' };
      return { status: 'ok', storeName: data.storeName, publicGuidance: data.publicGuidance };
    } catch (error) {
      if (error instanceof StoreHttpError) {
        if ([401, 403, 409].includes(error.status)) return { status: 'denied' };
        return { status: 'unavailable', reason: `http-${error.status}` };
      }
      const reason = signal?.aborted ? 'cancelled'
        : error instanceof Error && error.name === 'TimeoutError' ? 'timeout'
          : error instanceof SyntaxError || error instanceof TypeError && error.message.includes('encoded data') ? 'invalid-response' : 'request-failed';
      return { status: 'unavailable', reason };
    }
  }

  async binding(): Promise<BindingResult> {
    if (!this.config || this.config === 'invalid') return { status: 'unavailable' };
    try {
      const data = await this.request('/v1/channel/binding');
      if (!record(data) || data.channel !== 'live' || data.endpointId !== this.config.endpointId) return { status: 'unavailable' };
      if (data.status === 'unbound' && data.reason === 'no-binding') return { status: 'unbound', reason: 'no-binding' };
      if (data.status !== 'bound' || !nonempty(data.storeId) || !nonempty(data.bindingId) || !Number.isSafeInteger(data.bindingRevision) || (data.bindingRevision as number) < 1 || !validStoreVersion(data.skillBundleVersion)) return { status: 'unavailable' };
      if ('availableSkillBundle' in data && (!record(data.availableSkillBundle) || !validStoreVersion(data.availableSkillBundle.version) || !validHash(data.availableSkillBundle.manifestSha256))) return { status: 'unavailable' };
      if (!('availableSkillBundle' in data) && data.skillBundleVersion !== '1.0.0') return { status: 'unavailable' };
      const availableSkillBundle = data.availableSkillBundle as StoreBundleIdentity | undefined;
      return { status: 'bound', channel: 'live', endpointId: data.endpointId, storeId: data.storeId, bindingId: data.bindingId, bindingRevision: data.bindingRevision as number, skillBundleVersion: data.skillBundleVersion, ...(availableSkillBundle ? { availableSkillBundle: { version: availableSkillBundle.version, manifestSha256: availableSkillBundle.manifestSha256 } } : {}) };
    } catch { return { status: 'unavailable' }; }
  }

  async skills(binding?: StoreBinding) {
    if (!this.config || this.config === 'invalid') throw new Error('store unavailable');
    const digest = this.config.manifestSha256File
      ? readBundleFile(dirname(this.config.manifestSha256File), basename(this.config.manifestSha256File), 65).toString('ascii').trim()
      : this.config.manifestSha256;
    return loadStoreSkills(this.config.skillRoot, binding?.availableSkillBundle, digest);
  }

  /** Host-only projection. The caller must separately authorize consumption at
   * the v2 tool_result boundary; this read by itself grants no session use. */
  async catalog(binding: StoreBinding): Promise<StoreCatalog | null> {
    if (!this.config || this.config === 'invalid' || binding.endpointId !== this.config.endpointId) return null;
    const items: StoreProduct[] = [];
    const ids = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let revision: number | undefined;
    try {
      do {
        const data = await this.request('/v1/channel/catalog/query', {
          bindingId: binding.bindingId, bindingRevision: binding.bindingRevision,
          query: { type: 'list', pageSize: CATALOG_PAGE_SIZE, ...(cursor ? { cursor } : {}) },
        }, MAX_CATALOG_PAGE);
        if (!record(data) || data.status !== 'ok' || data.channel !== 'live' || data.storeId !== binding.storeId
          || !Number.isSafeInteger(data.catalogRevision) || (data.catalogRevision as number) < 0
          || (revision !== undefined && data.catalogRevision !== revision) || !Array.isArray(data.results) || data.results.length > CATALOG_PAGE_SIZE
          || !(data.nextCursor === null || (typeof data.nextCursor === 'string' && data.nextCursor.length > 0 && data.nextCursor.length <= 2048))) return null;
        revision = data.catalogRevision as number;
        for (const raw of data.results) {
          const item = projectProduct(raw);
          if (!item || ids.has(item.skuId)) return null;
          ids.add(item.skuId);
          items.push(item);
        }
        if (data.nextCursor === null) cursor = undefined;
        else {
          if (data.results.length === 0 || cursors.has(data.nextCursor)) return null;
          cursors.add(data.nextCursor);
          cursor = data.nextCursor;
        }
      } while (cursor);
      return revision === undefined ? null : { catalogRevision: revision, items };
    } catch { return null; }
  }
}
