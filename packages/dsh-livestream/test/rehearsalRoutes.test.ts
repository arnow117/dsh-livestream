import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_LIVE_PERSONA } from '../src/shared/operations';
import type { TtsSettings } from '../src/shared/ttsSettings';

const sdkFixtureRoot = process.env.DSH_SDK_FIXTURE_ROOT;

describe.skipIf(!sdkFixtureRoot)('owner rehearsal route', () => {
  let home: string | undefined;
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'dsh-rehearsal-test-'));
    const data = join(home, 'dsh-livestream');
    await mkdir(data, { mode: 0o700 });
    await writeFile(join(data, 'settings.json'), '{"stagePort":0}', { mode: 0o600 });
    vi.stubEnv('DSH_HOME', home);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (home) await rm(home, { recursive: true, force: true });
  });
  it('uses SDK authentication, saved data and current voice without live mutation', async () => {
    const sdkRoot = join(sdkFixtureRoot!, '@deepseek-ai');
    const runtime = await import('../src/dsh/runtime');
    const host = await import('../src/dsh/index');
    const { Context } = await import(`${sdkRoot}/cordis/lib/index.js`);
    const { HostConnectionService } = await import(`${sdkRoot}/dsh-client-connection/lib/index.js`);
    const context = new Context();
    const connection = new HostConnectionService(context, [], { isAuthenticated: (r: any) => r.fixtureOwner === true, authenticateApi: () => undefined });
    const voice = { ...runtime.settings.tts, backend: 'yovoice', yovoiceModel: 'voxcpm2-q8', yovoiceVoice: 'fixture', yovoiceVoiceId: 'applied-fixture' } as TtsSettings;
    Object.assign(runtime.settings, { livePlatform: 'douyin', distillModel: 'fixture-provider/fixture-model', tts: voice });
    runtime.operations.save({ domain: 'script', expectedRevision: 0, text: '请热情介绍' });
    runtime.operations.save({ domain: 'products', expectedRevision: 0, items: [
      { id: 'blue', name: '蓝杯', aliases: ['蓝色杯'], details: '容量 500 毫升' },
      { id: 'red', name: '红杯', aliases: ['红色杯'], details: '秘密资料' },
    ] });
    vi.spyOn(runtime.workbench, 'candidate', 'get').mockReturnValue({ id: 'fixture', version: null, installedAt: null });
    vi.spyOn(runtime.workbench, 'view').mockReturnValue({ services: { voice: { state: 'running' } } } as any);
    Object.defineProperty(runtime.workbench, 'services', { configurable: true, value: { voiceService: () => ({ url: 'fixture', token: 'fixture' }) } });
    let onAir = false;
    vi.spyOn(runtime.show, 'isOnAir', 'get').mockImplementation(() => onAir);
    const mutations = [vi.spyOn(runtime.show, 'goLive'), vi.spyOn(runtime.show, 'inject'), vi.spyOn(runtime.show.stage, 'broadcast')];
    const speech = vi.spyOn(runtime, 'previewSpeech').mockResolvedValue({ audio: new Uint8Array([73, 68, 51]), timeline: [] });
    const calls: any[] = [];
    let failModel = false;
    const llm = { async *stream(input: any) { calls.push(input); yield { type: 'text-delta', text: '蓝杯容量是 500 毫升。' }; if (failModel) yield { type: 'finish', reason: { kind: 'error' } }; } };
    host.apply({
      effect(fn: () => unknown, label?: string) { if (label === 'rehearsal') fn(); },
      get(name: string) { return name === 'llm' ? llm : undefined; }, provide() {}, connection,
    });
    const shared = connection.createSharedFetchHandler('/api');
    const info = { headers: { host: '127.0.0.1:49123' } };
    expect(connection.admit(info)).toEqual({ rejection: 401 });
    const owner = connection.admit({ ...info, fixtureOwner: true }).peer;
    const guest = connection.createPeer({ principal: { kind: 'guest' } });
    const request = (question: string) => new Request('http://127.0.0.1:49123/api/dsh-livestream/rehearsal', { method: 'POST', body: JSON.stringify({ question }) });
    try {
      expect(runtime.show.hub.isConnected).toBe(false);
      expect((await shared.fetch(request('蓝杯容量多少？'), guest)).status).toBe(403);
      expect(calls).toHaveLength(0);
      const result = await shared.fetch(request('蓝色杯容量多少？'), owner);
      expect(result.status).toBe(200);
      expect(result.headers.get('cache-control')).toBe('no-store');
      expect(await result.json()).toEqual({ ok: true, answer: '蓝杯容量是 500 毫升。', audioBase64: 'SUQz' });
      expect(calls[0].provider).toBe('fixture-provider'); expect(calls[0].model).toBe('fixture-model');
      expect(calls[0]).not.toHaveProperty('reasoningEffort');
      const data = JSON.parse(calls[0].messages[0].content[0].text);
      expect(data.script).toBe('请热情介绍'); expect(data.product.details).toBe('容量 500 毫升');
      expect(JSON.stringify(data)).not.toContain('秘密资料');
      // 没保存人设：系统提示用默认鲸鱼娘身份 + 原口播约束
      expect(calls[0].system).toContain(DEFAULT_LIVE_PERSONA);
      expect(calls[0].system).toContain('开播前彩排。');
      expect(speech).toHaveBeenCalledWith('蓝杯容量是 500 毫升。', expect.any(AbortSignal), voice);
      for (const mutation of mutations) expect(mutation).not.toHaveBeenCalled();
      expect(runtime.show.currentSession).toBeNull();
      // 最近保存的人设进入彩排系统提示
      runtime.operations.save({ domain: 'script', expectedRevision: 1, text: '请热情介绍', persona: '彩排人设：火星猫娘' });
      const ambiguous = await shared.fetch(request('杯子怎么样？'), owner);
      expect(ambiguous.status).toBe(200);
      const namesOnly = JSON.parse(calls[1].messages[0].content[0].text);
      expect(namesOnly.product.names).toEqual(['蓝杯', '红杯']);
      expect(JSON.stringify(namesOnly)).not.toContain('容量 500 毫升');
      expect(calls[1].system).toContain('彩排人设：火星猫娘');
      expect(calls[1].system).not.toContain(DEFAULT_LIVE_PERSONA);
      expect(calls[1].system).toContain('开播前彩排。');
      onAir = true;
      expect((await shared.fetch(request('蓝杯？'), owner)).status).toBe(409);
      onAir = false; failModel = true;
      expect((await shared.fetch(request('蓝杯？'), owner)).status).toBe(502);
    } finally {
      await guest.dispose(); await context.fiber.dispose(); runtime.show.dispose(); vi.restoreAllMocks();
    }
  });
});

describe('store-aware sound check', () => {
  it('does not send old product data when the store is bound or unverifiable', async () => {
    const { createRehearsalHandler } = await import('../src/dsh/rehearsal');
    const calls: any[] = [];
    const llm = { async *stream(input: any) { calls.push(input); yield { type: 'text-delta', text: '请到本地舞台提问。' }; } };
    const handler = createRehearsalHandler({
      readInput: async () => ({ question: '旧商品多少钱？' }), available: () => true, onAir: () => false,
      epoch: () => 'epoch', model: () => 'fixture/model',
      operations: () => ({ script: { persona: '', text: '声音检查' }, products: { items: [{ id: 'x', name: '旧商品', aliases: [], details: '私有旧价格 999 元' }] } }) as any,
      legacyProductsAllowed: async () => false,
      tts: () => ({}) as TtsSettings, context: { get: () => llm },
      speech: async () => ({ audio: new Uint8Array([1, 2, 3]) }),
    });
    const result = await handler(new Request('http://127.0.0.1/rehearsal', { method: 'POST' }));
    expect(result.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].system).toContain('声音检查');
    expect(calls[0].system).toContain('本地舞台');
    const modelInput = JSON.stringify(calls[0]);
    expect(modelInput).not.toContain('私有旧价格 999 元');
    expect(JSON.parse(calls[0].messages[0].content[0].text).product).toBeNull();
  });
});
