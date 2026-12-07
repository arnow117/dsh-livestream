/** Trusted, loopback-only store access. Model input never chooses the endpoint or token. */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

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

export type StoreBinding = { status: 'bound'; endpointId: string; channel: 'live'; storeId: string; bindingId: string; bindingRevision: number; skillBundleVersion: '1.0.0' };
export function sameStoreBinding(a: StoreBinding, b: BindingResult): boolean {
  return b.status === 'bound' && a.endpointId === b.endpointId && a.channel === b.channel
    && a.storeId === b.storeId && a.bindingId === b.bindingId && a.bindingRevision === b.bindingRevision
    && a.skillBundleVersion === b.skillBundleVersion;
}
export type BindingResult = StoreBinding | { status: 'unbound'; reason: 'no-binding' } | { status: 'unavailable' };
export type StoreConfig = { url: string; token: string; endpointId: string; skillRoot: string };
export type StoreProduct = { productId: string; skuId: string; name: string; aliases: string[]; priceFen: number | null; onSale: boolean; availableQuantity: number | null; publicNote: string | null };
export type StoreCatalog = { catalogRevision: number; items: StoreProduct[] };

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
    return { url: url.origin, token: values[1]!, endpointId: values[2]!, skillRoot: values[3]! };
  } catch { return 'invalid'; }
}

export async function loadStoreSkills(root: string): Promise<ReadonlyArray<{ id: string; version: '1.0.0'; sha256: string; body: string }>> {
  const manifestBytes = await readFile(join(root, 'manifest.json'));
  if (manifestBytes.length > MAX_RESPONSE || hash(manifestBytes) !== MANIFEST_HASH) throw new Error('store skill manifest mismatch');
  const manifest: unknown = JSON.parse(manifestBytes.toString('utf8'));
  if (!record(manifest) || manifest.bundleVersion !== '1.0.0' || !Array.isArray(manifest.skills) || manifest.skills.length !== SKILLS.length) throw new Error('invalid store skill manifest');
  return Promise.all(SKILLS.map(async (expected) => {
    const matches = (manifest.skills as unknown[]).filter((entry) => record(entry) && entry.id === expected.id);
    const item = matches[0];
    if (matches.length !== 1 || !record(item) || item.name !== expected.id || item.version !== '1.0.0' || item.path !== expected.path || item.sha256 !== expected.sha256) throw new Error('invalid store skill declaration');
    const bytes = await readFile(join(root, expected.path));
    if (bytes.length > MAX_RESPONSE || hash(bytes) !== expected.sha256) throw new Error('store skill body mismatch');
    return { id: expected.id, version: '1.0.0' as const, sha256: expected.sha256, body: bytes.toString('utf8') };
  }));
}

export class StoreChannel {
  constructor(private readonly config: StoreConfig | null | 'invalid') {}
  get configured(): boolean { return this.config !== null; }

  private async request(path: string, body?: unknown, maxBytes = MAX_RESPONSE): Promise<unknown> {
    if (!this.config || this.config === 'invalid') throw new Error('store unavailable');
    const response = await fetch(new URL(path, this.config.url), {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(2000),
      headers: { authorization: `Bearer ${this.config.token}`, 'cache-control': 'no-store', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok || !response.body) throw new Error('store unavailable');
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
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  async binding(): Promise<BindingResult> {
    if (!this.config || this.config === 'invalid') return { status: 'unavailable' };
    try {
      const data = await this.request('/v1/channel/binding');
      if (!record(data) || data.channel !== 'live' || data.endpointId !== this.config.endpointId) return { status: 'unavailable' };
      if (data.status === 'unbound' && data.reason === 'no-binding') return { status: 'unbound', reason: 'no-binding' };
      if (data.status !== 'bound' || !nonempty(data.storeId) || !nonempty(data.bindingId) || !Number.isSafeInteger(data.bindingRevision) || (data.bindingRevision as number) < 1 || data.skillBundleVersion !== '1.0.0') return { status: 'unavailable' };
      return { status: 'bound', channel: 'live', endpointId: data.endpointId, storeId: data.storeId, bindingId: data.bindingId, bindingRevision: data.bindingRevision as number, skillBundleVersion: '1.0.0' };
    } catch { return { status: 'unavailable' }; }
  }

  async skills() {
    if (!this.config || this.config === 'invalid') throw new Error('store unavailable');
    return loadStoreSkills(this.config.skillRoot);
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
