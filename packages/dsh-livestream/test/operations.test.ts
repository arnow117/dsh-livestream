import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, symlinkSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OperationsConflict, OperationsStore } from '../src/dsh/operations';
import { DEFAULT_LIVE_PERSONA, effectiveLivePersona, parseOperationsSave } from '../src/shared/operations';

const dirs: string[] = [];
function store() { const dir = mkdtempSync(join(tmpdir(), 'dsh-operations-')); dirs.push(dir); return { dir, value: new OperationsStore(dir) }; }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('owner operations data', () => {
  it('persists separate revisions and rejects stale writes without changing content', () => {
    const { dir, value } = store();
    expect(value.save({ domain: 'script', expectedRevision: 0, text: '第一场' }).script.revision).toBe(1);
    expect(value.save({ domain: 'products', expectedRevision: 0, items: [{ id: 'p1', name: '茶', aliases: ['绿茶'], details: '产地：中国' }] }).products.revision).toBe(1);
    const before = readFileSync(join(dir, 'operations-v1.json'));
    expect(() => value.save({ domain: 'script', expectedRevision: 0, text: '旧编辑' })).toThrow(OperationsConflict);
    expect(readFileSync(join(dir, 'operations-v1.json'))).toEqual(before);
    expect(new OperationsStore(dir).view().script.text).toBe('第一场');
  });
  it('rejects unexpected input and keeps corrupt on-disk data intact', () => {
    expect(parseOperationsSave({ domain: 'script', expectedRevision: 0, text: 'x', extra: true })).toBeNull();
    expect(parseOperationsSave({ domain: 'products', expectedRevision: 0, items: [{ id: 'p', name: 'x', aliases: [], details: '', extra: true }] })).toBeNull();
    const { dir, value } = store();
    const file = join(dir, 'operations-v1.json');
    writeFileSync(file, '{broken', { mode: 0o600 });
    expect(() => value.save({ domain: 'script', expectedRevision: 0, text: 'x' })).toThrow();
    expect(readFileSync(file, 'utf8')).toBe('{broken');
  });
  it('preserves unknown stored fields while rejecting a concurrent writer', () => {
    const { dir, value } = store();
    const file = join(dir, 'operations-v1.json');
    writeFileSync(file, JSON.stringify({ version: 1, future: { enabled: true }, script: { revision: 2, text: 'old', extra: 3 }, products: { revision: 1, items: [{ id: 'p', name: '茶', aliases: [], details: '旧', future: 'keep' }] } }), { mode: 0o600 });
    expect(value.view().products.items[0]).toEqual({ id: 'p', name: '茶', aliases: [], details: '旧' });
    value.save({ domain: 'products', expectedRevision: 1, items: [{ id: 'p', name: '茶', aliases: [], details: '新' }] });
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(saved.future).toEqual({ enabled: true });
    expect(saved.script.extra).toBe(3);
    expect(saved.products.items[0].future).toBe('keep');
    writeFileSync(join(dir, '.operations-v1.lock'), '', { mode: 0o600 });
    expect(() => value.save({ domain: 'script', expectedRevision: 2, text: 'must not publish' })).toThrow();
    expect(value.view().script.text).toBe('old');
  });

  it('refuses aliased directories and hard-linked private records', () => {
    const { dir, value } = store();
    value.save({ domain: 'script', expectedRevision: 0, text: 'protected' });
    const alias = join(dir, 'alias');
    symlinkSync(dir, alias);
    expect(() => new OperationsStore(alias).view()).toThrow();
    linkSync(join(dir, 'operations-v1.json'), join(dir, 'other-link'));
    expect(() => value.save({ domain: 'script', expectedRevision: 1, text: 'replacement' })).toThrow();
    expect(JSON.parse(readFileSync(join(dir, 'operations-v1.json'), 'utf8')).script.text).toBe('protected');
  });

});

it('restores the on-air Bilibili script before using the saved changes in a new show', async () => {
  const { dir } = store();
  const data = join(dir, 'dsh-livestream');
  mkdirSync(data);
  writeFileSync(join(data, 'settings.json'), JSON.stringify({ livePlatform: 'bilibili', stagePort: 0, stageToken: 'fixture' }));
  vi.stubEnv('DSH_HOME', dir);
  vi.stubEnv('DSH_LIVESTREAM_LOCAL_REHEARSAL', undefined);
  const network = vi.fn(() => Promise.reject(new Error('unexpected network request')));
  vi.stubGlobal('fetch', network);

  async function attach(resume: boolean) {
    vi.resetModules();
    const runtime = await import('../src/dsh/runtime');
    const host = await import('../src/dsh/index');
    const routes = new Map<string, (request: Request) => Response | Promise<Response>>();
    let cancelResume = () => {};
    const resolveAgent = vi.fn(async () => ({}));
    runtime.markAgentReady();
    host.apply({
      effect(effect: () => unknown, label?: string) {
        if (resume && label === 'dsh-livestream resume') cancelResume = effect() as () => void;
        if (['operations', 'onair', 'offair'].includes(label ?? '')) effect();
      },
      provide() {},
      get: (name: string) => name === 'sessionController' ? { agents: { resolveAgent } } : undefined,
      connection: { fetch: { register(route: { path: string; fetch: (request: Request) => Response | Promise<Response> }) {
        routes.set(route.path, route.fetch);
        return () => {};
      } } },
    });
    return {
      runtime, resolveAgent,
      call(path: string, body?: object) {
        return routes.get(`/api/dsh-livestream/${path}`)!(new Request('http://localhost/', body === undefined ? undefined : {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        }));
      },
      dispose() { cancelResume(); runtime.show.dispose(); },
    };
  }

  let current: Awaited<ReturnType<typeof attach>> | undefined;
  try {
    current = await attach(false);
    expect((await current.call('operations', { domain: 'script', expectedRevision: 0, text: '本场话术', opening: '本场开场', persona: '本场人设' })).status).toBe(200);
    expect((await current.call('onair', { sessionId: 'original-show' })).status).toBe(200);
    expect(current.runtime.frozenPersonas.read('original-show')).toBe('本场人设');
    expect((await current.call('operations', { domain: 'script', expectedRevision: 1, text: '下一场话术', opening: '下一场开场', persona: '下一场人设' })).status).toBe(200);
    current.dispose();

    current = await attach(true);
    await vi.waitFor(() => expect(current!.runtime.show.currentSession).toBe('original-show'));
    expect(current.resolveAgent).toHaveBeenCalledWith('original-show');
    const restored = await (await current.call('operations')).json();
    expect(restored.active).toEqual({ sessionId: 'original-show', script: { revision: 1, text: '本场话术', opening: '本场开场', persona: '本场人设' }, productId: null });
    expect(restored.operations.script).toEqual({ revision: 2, text: '下一场话术', opening: '下一场开场', persona: '下一场人设' });
    expect(statSync(join(data, 'live.json')).mode & 0o777).toBe(0o600);

    expect((await current.call('offair', {})).status).toBe(200);
    current.runtime.show.endLiveImmediately();
    expect((await current.call('onair', { sessionId: 'next-show' })).status).toBe(200);
    const next = await (await current.call('operations')).json();
    expect(next.active?.script).toEqual({ revision: 2, text: '下一场话术', opening: '下一场开场', persona: '下一场人设' });
    expect(current.runtime.frozenPersonas.read('original-show')).toBe('本场人设');
    expect(current.runtime.frozenPersonas.read('next-show')).toBe('下一场人设');
    expect(network).not.toHaveBeenCalled();
  } finally {
    current?.dispose();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it('preserves an optional opening across legacy saves, conflicts, and explicit clearing', () => {
  const { dir, value } = store();
  value.save({ domain: 'script', expectedRevision: 0, text: 'old' });
  expect(value.view().script.opening).toBeUndefined();
  value.save({ domain: 'script', expectedRevision: 1, text: 'new', opening: '【原文】 hello\n世界' });
  expect(new OperationsStore(dir).view().script.opening).toBe('【原文】 hello\n世界');
  expect(() => value.save({ domain: 'script', expectedRevision: 1, text: 'stale', opening: '' })).toThrow(OperationsConflict);
  value.save({ domain: 'script', expectedRevision: 2, text: 'legacy client' });
  expect(value.view().script.opening).toBe('【原文】 hello\n世界');
  value.save({ domain: 'script', expectedRevision: 3, text: 'clear', opening: '' });
  expect(value.view().script.opening).toBe('');
  expect(parseOperationsSave({ domain: 'script', expectedRevision: 4, text: '', opening: 'a'.repeat(201) })).toBeNull();
  expect(JSON.parse(readFileSync(join(dir, 'operations-v1.json'), 'utf8')).version).toBe(1);
});

it('keeps the saved persona on omitted saves, clears back to the default with an empty value, and bounds it at 2000 code units', () => {
  const { dir, value } = store();
  // 旧 v1 记录没有 persona 字段：照常读取，人设为空
  const file = join(dir, 'operations-v1.json');
  writeFileSync(file, JSON.stringify({ version: 1, script: { revision: 1, text: '旧话术' }, products: { revision: 0, items: [] } }), { mode: 0o600 });
  expect(value.view().script).toEqual({ revision: 1, text: '旧话术' });
  value.save({ domain: 'script', expectedRevision: 1, text: '新话术', persona: '自定义人设：火星猫娘' });
  expect(new OperationsStore(dir).view().script.persona).toBe('自定义人设：火星猫娘');
  // 省略 persona（旧客户端保存）保留既有值
  value.save({ domain: 'script', expectedRevision: 2, text: '旧客户端保存' });
  expect(value.view().script.persona).toBe('自定义人设：火星猫娘');
  // 显式清空 → 空串，有效人设回落默认鲸鱼娘
  value.save({ domain: 'script', expectedRevision: 3, text: '清空人设', persona: '' });
  expect(value.view().script.persona).toBe('');
  expect(effectiveLivePersona(value.view().script.persona)).toBe(DEFAULT_LIVE_PERSONA);
  expect(effectiveLivePersona(' \n', '平台预设的原人设')).toBe('平台预设的原人设');
  // 上限 2000 UTF-16 码元；未知字段仍拒绝
  expect(parseOperationsSave({ domain: 'script', expectedRevision: 4, text: 'x', persona: '好'.repeat(2000) })).not.toBeNull();
  expect(parseOperationsSave({ domain: 'script', expectedRevision: 4, text: 'x', persona: '好'.repeat(2001) })).toBeNull();
  expect(parseOperationsSave({ domain: 'script', expectedRevision: 4, text: 'x', persona: 'a', opening: 'b' })).not.toBeNull();
  expect(parseOperationsSave({ domain: 'script', expectedRevision: 4, text: 'x', persona: 'a', extra: 1 })).toBeNull();
  expect(parseOperationsSave({ domain: 'script', expectedRevision: 4, text: 'x', persona: '好\uDC00' })).toBeNull();
});

it('does not consume a legacy Douyin snapshot when Bilibili is selected after restart', async () => {
  const { dir } = store();
  const data = join(dir, 'dsh-livestream');
  mkdirSync(data);
  writeFileSync(join(data, 'settings.json'), JSON.stringify({ livePlatform: 'bilibili', stagePort: 0, stageToken: 'fixture' }));
  const snapshot = { sessionId: 'old-douyin', platform: 'douyin', roomId: null, streamId: null, logFile: '', at: Date.now(), startedAt: Date.now() - 100, broadcasting: false };
  const file = join(data, 'live.json');
  writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
  vi.stubEnv('DSH_HOME', dir);
  vi.stubEnv('DSH_LIVESTREAM_LOCAL_REHEARSAL', undefined);
  vi.resetModules();
  const runtime = await import('../src/dsh/runtime');
  const host = await import('../src/dsh/index');
  let cancel = () => {};
  const resolveAgent = vi.fn();
  try {
    host.apply({
      effect(effect: () => unknown, label?: string) { if (label === 'dsh-livestream resume') cancel = effect() as () => void; },
      provide() {},
      get: () => ({ agents: { resolveAgent } }),
      connection: { fetch: { register: () => () => {} } },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(snapshot);
    expect(runtime.show.isOnAir).toBe(false);
    expect(resolveAgent).not.toHaveBeenCalled();
  } finally {
    cancel();
    runtime.show.dispose();
    vi.unstubAllEnvs();
  }
});

it('archives the old snapshot at host apply before registering any effect, and fails closed on conflicts', async () => {
  const { dir } = store();
  const data = join(dir, 'dsh-livestream');
  mkdirSync(data);
  const source = join(data, 'live.json');
  const snapshot = { platform: 'douyin', sessionId: 'old-apply', startedAt: 10, at: 20 };
  writeFileSync(source, JSON.stringify(snapshot), { mode: 0o600 });
  vi.stubEnv('DSH_HOME', dir);
  try {
    vi.resetModules();
    const runtime = await import('../src/dsh/runtime');
    const host = await import('../src/dsh/index');
    let effects = 0;
    const ctx = { effect() { effects++; }, provide() {}, connection: { fetch: { register() { return () => {}; } } } };
    host.apply(ctx as never);
    expect(effects).toBeGreaterThan(0);
    expect(runtime.legacyPersonaEvidence.read('old-apply')).toEqual(snapshot);
    writeFileSync(source, JSON.stringify({ ...snapshot, at: 21 }));
    effects = 0;
    expect(() => host.apply(ctx as never)).toThrow(/冲突/);
    expect(effects).toBe(0);
    expect(JSON.parse(readFileSync(source, 'utf8')).at).toBe(21);
    runtime.show.dispose();
  } finally { vi.unstubAllEnvs(); }
});
