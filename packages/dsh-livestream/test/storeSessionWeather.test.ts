import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { Context } from '@deepseek-ai/cordis';
import Loader from '@deepseek-ai/cordis-plugin-loader';
import Group from '@deepseek-ai/cordis-plugin-group';
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native';
import AgentRegistry, { assembleContextFor } from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry';
import AgentPreset from '@deepseek-ai/dsh-agent-preset';
import * as Persona from '@deepseek-ai/dsh-persona';
import { parseWeatherLocation } from '../src/body/weather';

/**
 * FEAT-004/024 组合回归：受管门店绑定会话里的 weather_lookup。
 *
 * 上游实测（SDK 模拟门店绑定 + 真实 AgentLoop 问句「帮我查查北京市朝阳区的天气吧」、
 * 天气开关开）：未绑定会话能看到并执行 weather_lookup，绑定会话只剩三个门店工具。
 * 本文件在真实宿主 SDK（0.2.2-rc.1）上固化修复后的边界：
 * - 绑定会话按可信注册向模型提供 weather_lookup（开关开时），public_search 与其余工具不放宽；
 * - 受控可信天气源的观测结果到达模型并被采用（脚本化模型复述观测值）；
 * - 开关关闭时不可见、不可执行；
 * - 同轮多次调用只消耗一次额度（当前回合边界）；
 * - 注册身份被同名替换/限制遮蔽时拒绝（fail-closed 身份边界）；
 * - 门店撤权后整个话轮拒绝，不再发起模型请求（撤权边界）；
 * - 远端请求进行中（受控等待的天气源）撤权/关开关/换会话/同名替换时，模型续答与舞台
 *   均不得采用该结果（异步等待后的授权重核边界）。
 * 城市解析：直辖市+区县（北京市朝阳区）按既有 weather 契约解析为叶名+限定栈。
 * 全部网络入口由本文件的受控 transport 替身应答；真实 nominatim/AWC 可用性不在测试范围。
 */

type RoundAction =
  | { kind: 'call'; name: string; args: string; check: (seen: string) => void }
  | { kind: 'text'; text: string; check: (seen: string) => void; hold?: Promise<void>; finish?: 'stop' | 'max-tokens' };

interface CheckFailure { label: string; error: unknown }

/** 脚本化模型：轮次断言记录而不抛出（stream 内抛错会触发 SDK 重试），回合末集中断言。 */
class ScriptedFixture extends LlmAdapter {
  readonly rounds: RoundAction[] = [];
  readonly failures: CheckFailure[] = [];
  /** 每次真实 adapter 请求收到的工具 schema 名单（P2(5)：schema 断言来自实际请求而非解析集合） */
  readonly schemas: string[][] = [];
  streamCalls = 0;
  push(action: RoundAction): void { (this.rounds as Array<RoundAction>).push(action); }
  private record(label: string, error: unknown): void { this.failures.push({ label, error }); }
  assertClean(stage: string): void {
    const detail = this.failures.map((f) => `${f.label}: ${f.error instanceof Error ? f.error.message : String(f.error)}`).join('；');
    expect(this.failures, `${stage} 的脚本断言失败 → ${detail}`).toEqual([]);
    // 脚本必须被完整消费：撤权/换场/整步拒绝可能让回合提前结束，静默跳过后续答断言
    expect(this.rounds, `${stage} 的脚本未完全消费（剩 ${this.rounds.length} 个动作）——预期消费数不满足`).toEqual([]);
  }
  async *stream(options: { messages: readonly unknown[] }): AsyncGenerator<any> {
    this.streamCalls += 1;
    const rawTools = (options as { tools?: unknown }).tools;
    this.schemas.push(Array.isArray(rawTools)
      ? rawTools.map((tool: any) => (tool && typeof tool.name === 'string' ? tool.name : '')).filter(Boolean)
      : []);
    const action = this.rounds.shift();
    if (!action) {
      this.record(`第 ${this.streamCalls} 次模型调用`, new Error(`脚本外调用：${JSON.stringify(options.messages).slice(0, 260)}`));
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '脚本外的回答' } };
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }
    const seen = scrub(JSON.stringify(options.messages));
    try {
      action.check(seen);
    } catch (error) {
      this.record(`${action.kind === 'call' ? action.name : '口播'}@流${this.streamCalls}`, error);
    }
    if (action.kind === 'text' && action.hold) await action.hold;
    const block = action.kind === 'call'
      ? { type: 'tool-call', id: randomUUID(), name: action.name, arguments: action.args }
      : { type: 'text', text: action.text };
    yield { type: 'block-start', index: 0, blockType: block.type };
    yield { type: 'block-end', index: 0, block };
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 2, totalTokens: 2 } };
    yield { type: 'finish', reason: { kind: action.kind === 'call' ? 'tool-calls' : action.finish ?? 'stop' } };
  }
}

const noCheck = () => {};

/** 断言用清洗：UUID 与 10 位以上数字（时间戳）替换，避免撞上断言子串。 */
const scrub = (value: string): string => value
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '·')
  .replace(/\d{10,}/g, '§');

/** 受控地理编码行：北京市朝阳区（state/city 都是北京市），多边形覆盖观测站。 */
const CHAOYANG_ROW = {
  name: '朝阳区', category: 'boundary', type: 'administrative',
  address: { city: '北京市', state: '北京市', country_code: 'cn' }, lat: '40', lon: '116.6',
  boundingbox: ['39.4', '40.2', '116.3', '116.9'],
  geojson: { type: 'Polygon', coordinates: [[[116.3, 39.4], [116.9, 39.4], [116.9, 40.2], [116.3, 40.2], [116.3, 39.4]]] },
};

/** 受控观测站：多边形内部、观测时间在一小时前（2 小时窗口内）。 */
const STATION = () => ({
  icaoId: 'ZBAA', name: 'Beijing Capital International Airport', temp: 7.5,
  lat: 40, lon: 116.5, obsTime: Math.floor((Date.now() - 60 * 60 * 1000) / 1000),
});

interface StoreWeatherHarness {
  ctx: InstanceType<typeof Context>;
  runtime: typeof import('../src/dsh/runtime');
  fixture: ScriptedFixture;
  binding: { status: 'bound'; endpointId: string; channel: 'live'; storeId: string; bindingId: string; bindingRevision: number; skillBundleVersion: '1.0.0' };
  setCurrentBinding: (next: typeof harnessBinding | { status: string }) => void;
  createBoundSession: (label: string, opts?: { withoutStoreBinding?: boolean; withoutGoLive?: boolean }) => Promise<{ id: string; agent: any }>;
  offered: (agent: any) => Promise<string[]>;
  assembleText: (agent: any) => Promise<string>;
  followup: (agent: any, text: string) => Promise<void>;
  /** 已到达受控地理编码替身的查询词（进行中判据） */
  geocodeQueries: string[];
  /** 受控凭据服务：armed 后每次 resolve 挂起直到 releaseHold（卡各 await credential 等待点） */
  credentialControl: {
    value: string;
    armed: boolean;
    entered: number;
    hold: Promise<void> | null;
  };
  /** 原生会话事件（tool/call、tool/result）的序列化文本，用于从原生事件断言取消与无天气证据 */
  nativeEventTexts: (agent: any, type: 'tool/call' | 'tool/result') => string[];
  cleanup: () => Promise<void>;
}

/**
 * 官方宿主模块目录（第六轮复审 P1-3 的两种顺序回归需要真实的
 * dsh-session-checkpoint-policy 与 dsh-session-persistence-jsonl）。由环境变量指定
 * 官方宿主模块目录；缺失时相应测试跳过（不降级为合成替身冒充官方模块）。
 */
const OFFICIAL_HOST_MODULES = process.env.DSH_OFFICIAL_HOST_MODULES;

async function loadOfficialModule(name: string): Promise<any | undefined> {
  const { existsSync } = await import('node:fs');
  const { pathToFileURL } = await import('node:url');
  if (!OFFICIAL_HOST_MODULES) return undefined;
  const entry = join(OFFICIAL_HOST_MODULES, '@deepseek-ai', name, 'lib', 'index.js');
  if (!existsSync(entry)) return undefined;
  return import(pathToFileURL(entry).href);
}

/** 挂起/放行门（第六轮复审回归用；与第五轮 describe 内的 gate 同形）。 */
function gate(): { hold: Promise<void>; release: () => void } {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  return { hold, release };
}

async function officialCheckpointModules(): Promise<{ checkpoint: any; jsonl: any } | undefined> {
  const checkpoint = await loadOfficialModule('dsh-session-checkpoint-policy');
  const jsonl = await loadOfficialModule('dsh-session-persistence-jsonl');
  return checkpoint && jsonl ? { checkpoint, jsonl } : undefined;
}

const harnessBinding = { status: 'bound' as const, endpointId: 'live-a', channel: 'live' as const, storeId: 'store-a', bindingId: 'binding-a', bindingRevision: 1, skillBundleVersion: '1.0.0' as const };

async function bootStoreLive(opts?: {
  holdGeocode?: Promise<void>;
  /** 挂载真实官方 dsh-session-persistence-jsonl（checkpoint 组合回归的持久层） */
  officialJsonl?: boolean;
  /** 官方 checkpoint 在直播预设之前挂载（受支持宿主顺序）；缺省时由测试自行后挂载（边界顺序） */
  officialCheckpointBefore?: boolean;
  /** 同时挂载第二份 dsh-livestream 预设（id: second-livestream，多实例隔离回归） */
  twoLivePresets?: boolean;
}): Promise<StoreWeatherHarness> {
  vi.resetModules();
  const previous = { ...process.env };
  const dir = await mkdtemp(join(tmpdir(), 'store-weather-'));
  await mkdir(join(dir, 'dsh-livestream'), { recursive: true });
  await writeFile(join(dir, 'dsh-livestream', 'settings.json'), JSON.stringify({ stagePort: 0 }));
  process.env.DSH_HOME = dir;
  delete process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL;
  process.env.GLM_CODING_PLAN_API_KEY = 'fixture-key';
  // 受控天气源 transport：除 nominatim/AWC 外一律拒绝（不得触网）
  const attempted: string[] = [];
  const geocodeQueries: string[] = [];
  const observationCalls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    attempted.push(url);
    const target = new URL(url);
    if (target.hostname === 'nominatim.openstreetmap.org') {
      geocodeQueries.push(target.searchParams.get('q') ?? '');
      if (opts?.holdGeocode) await opts.holdGeocode;
      return Response.json([CHAOYANG_ROW]);
    }
    if (target.hostname === 'aviationweather.gov') {
      observationCalls.push(url);
      return Response.json([STATION()]);
    }
    throw new Error(`fixture 禁止的网络入口：${url}`);
  }));
  const ctx = new Context();
  let runtime: typeof import('../src/dsh/runtime') | undefined;
  let current: typeof harnessBinding | { status: string } = harnessBinding;
  // 受控凭据服务（authoritative，与生产 credentials 服务同接口）：未武装时直接可配置；
  // 武装后每次 resolve 挂起直到 releaseHold——测试据此暂停任意 await credential 等待点。
  // 值变更同步发射 credentials/record-updated（真实 SDK 凭据缝的事件合同）：授权序列的
  // 凭据事件代次与 index.ts 的当轮失效监听据此驱动。
  // 凭据事件的投递面：生产中凭据服务在自身作用域图上发射 credentials/record-updated，
  // 插件监听（agent 作用域）据此递增代次并失效当轮。替身对 root 与每个已创建 agent 作用域
  // 都发射，保证与生产同等的投递语义（不依赖具体 cordis 图传播细节）。
  const credentialScopes: unknown[] = [];
  const cleanupCallbacks: Array<() => void> = [];
  const credentialControl = {
    armed: false,
    entered: 0,
    hold: null as Promise<void> | null,
    storedValue: 'fixture-key',
    get value(): string { return this.storedValue; },
    set value(next: string) {
      if (this.storedValue === next) return;
      this.storedValue = next;
      for (const scope of [ctx, ...credentialScopes]) (scope as any).emit?.('credentials/record-updated');
    },
  };
  ctx.provide('credentials', {
    resolve: async () => {
      if (!credentialControl.armed) return { value: credentialControl.value };
      credentialControl.entered += 1;
      if (credentialControl.hold) await credentialControl.hold;
      return { value: credentialControl.value };
    },
    set: async () => {},
  });
  // 镜像生产接线（index.ts 'dsh-livestream credentials'）：本 harness 只挂 agent preset，
  // 插件根的凭据事件监听不在图内——按 index.ts 同一合同在此注册（代次递增 + 当轮全失效），
  // 保证测试对「凭据事件撤权」的语义与生产一致。
  {
    const { queryTurns: turns } = await import('../src/dsh/queryTurns');
    const { bumpQueryCredentialGeneration } = await import('../src/dsh/queryCredential');
    const offReference = (ctx as any).on?.('credentials/reference-updated', () => {
      bumpQueryCredentialGeneration();
      turns.invalidateAll();
    });
    const offRecord = (ctx as any).on?.('credentials/record-updated', () => {
      bumpQueryCredentialGeneration();
      turns.invalidateAll();
    });
    cleanupCallbacks.push(() => { offReference?.(); offRecord?.(); });
  }
  /** 原生会话事件序列化：从 tool/result 原生事件断言取消与无天气证据（不依赖模型复述） */
  const nativeEventTexts = (agent: any, type: 'tool/call' | 'tool/result'): string[] => {
    const events = ((agent.session.snapshotEvents(0) as any[]) ?? []).filter((event) => event?.type === type);
    return events.map((event) => {
      const data = (event?.data ?? {}) as Record<string, unknown>;
      const message = data.message as { content?: unknown } | undefined;
      const blocks = Array.isArray(message?.content) ? message.content : Array.isArray(data.content) ? data.content : [];
      const text = blocks.map((block: any) => (block && typeof block.text === 'string' ? block.text : '')).filter(Boolean).join('\n');
      return JSON.stringify({ ...data, ...(text ? { resultText: text } : {}) });
    });
  };
  const spies: Array<{ mockRestore: () => void }> = [];
  const cleanup = async () => {
    for (const dispose of cleanupCallbacks.splice(0).reverse()) dispose();
    for (const spy of spies.splice(0).reverse()) spy.mockRestore();
    runtime?.show.dispose();
    await ctx.fiber.dispose().catch(() => {});
    vi.unstubAllGlobals();
    process.env = previous;
    await rm(dir, { recursive: true, force: true });
  };
  try {
    await ctx.plugin(Loader);
    ctx.loader.builtins.group = Group;
    ctx.loader.builtins.persona = Persona;
    await ctx.plugin(LlmRuntime);
    await ctx.plugin(SessionStore);
    await ctx.plugin(SessionProjectionRegistry);
    await ctx.plugin(SystemPrompt, { personaPrefix: '' });
    await ctx.plugin(ToolRuntime);
    await ctx.plugin(NativeToolExecutor);
    await ctx.plugin(AgentRegistry);
    await ctx.plugin(AgentLoop, { agents: [] });
    await ctx.plugin(AgentPresets, { default: 'dsh-livestream' });
    runtime = await import('../src/dsh/runtime');
    const actualAgent = await import('../src/dsh/agent');
    ctx.loader.builtins.livestreamAgent = actualAgent;
    const patch = parse(await readFile('cordis.patch.yml', 'utf8')) as Array<{ insert: any[] }>;
    const actual = patch.flatMap((item) => item.insert ?? []).find((item) => item.config?.id === 'dsh-livestream');
    expect(actual).toBeDefined();
    const config = structuredClone(actual.config);
    for (const row of config.plugins) {
      if (row.name === '@deepseek-ai/dsh-persona') row.name = 'cordis:persona';
      if (row.name === 'dsh-livestream/agent') row.name = 'cordis:livestreamAgent';
    }
    if (opts?.officialJsonl) {
      const modules = await officialCheckpointModules();
      expect(modules, `官方宿主模块缺失（${OFFICIAL_HOST_MODULES}）：checkpoint 组合回归需要真实模块`).toBeTruthy();
      await ctx.plugin(modules!.jsonl, { root: join(dir, 'sessions') });
    }
    if (opts?.officialCheckpointBefore) {
      const modules = await officialCheckpointModules();
      expect(modules, `官方宿主模块缺失（${OFFICIAL_HOST_MODULES}）：checkpoint 组合回归需要真实模块`).toBeTruthy();
      await ctx.plugin(modules!.checkpoint);
    }
    if (opts?.twoLivePresets) {
      await ctx.plugin(AgentPreset, { ...structuredClone(config), id: 'second-livestream' });
    }
    await ctx.plugin(AgentPreset, config);
    const fixture = new ScriptedFixture();
    ctx.llm.registerAdapter(['fixture'], fixture);
    runtime.updateSettings({ livePlatform: 'bilibili' });
    runtime.show.setPlatform('bilibili');
    spies.push(
      { mockRestore: () => { current = harnessBinding; } },
      vi.spyOn(runtime.storeChannel, 'binding').mockImplementation(async () => current as any),
      vi.spyOn(runtime.storeChannel, 'skills').mockResolvedValue([]),
      vi.spyOn(runtime.storeSessionControl, 'isLightActive').mockReturnValue(true),
      vi.spyOn(runtime.storeSessionControl, 'isActive').mockReturnValue(true),
      vi.spyOn(runtime.storeSessionControl, 'assertOpen').mockImplementation(() => {}),
    );
    const createBoundSession = async (label: string, createOpts?: { withoutStoreBinding?: boolean; withoutGoLive?: boolean; presetId?: string }) => {
      const sessions = await import('../src/dsh/sessionContext');
      const id = `bound-weather-${label}-${randomUUID()}`;
      const record = { schemaVersion: 1 as const, revision: 1, config: { enabled: true, cwd: '', skillSources: [], readRoots: [] }, bindings: { cwd: null, skills: [], roots: [] } };
      const presetId = createOpts?.presetId ?? 'dsh-livestream';
      const prepared = await sessions.prepareSnapshot(record, id, 'bilibili', presetId);
      expect(prepared.ok, JSON.stringify(prepared)).toBe(true);
      if (!prepared.ok) throw new Error(prepared.error);
      if (!createOpts?.withoutStoreBinding) prepared.snapshot.storeBinding = { ...harnessBinding };
      expect(sessions.writeSnapshot(prepared.snapshot).ok).toBe(true);
      const handle = await ctx.agents.create({ sessionId: SessionId(id), agentOptions: { provider: 'fixture', model: 'fixture' },
        setup: async (scope: any) => { await ctx.agentPresets.mount(scope, presetId); } });
      expect((await import('../src/dsh/agent')).verifySessionBinding(id).bound).toBe(true);
      credentialScopes.push(handle.agent.ctx);
      if (!createOpts?.withoutGoLive) {
        runtime!.updateSettings({ livePlatform: 'bilibili', readOnlyQueries: { weather: true, publicSearch: true } });
        runtime!.show.setPlatform('bilibili');
        runtime!.show.goLive(id);
        // 关闭自动节奏（开场/idle 由脚本控制），TTS 用合成替身
        clearInterval((runtime!.show as any).director);
        (runtime!.show as any).director = null;
        (runtime!.show as any).hooks.synthesize = async () => ({ audio: new Uint8Array([1]), timeline: [] });
      }
      return { id, agent: handle.agent };
    };
    const offered = async (agent: any): Promise<string[]> => {
      const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal });
      try { return ctx.tools.schemas(agent, set).map((schema: any) => schema.name); } finally { set.dispose(); }
    };
    const assembleText = async (agent: any): Promise<string> => {
      const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal });
      try {
        const prompt = await ctx.systemPrompt.assemble({ ...assembleContextFor(agent), signal: new AbortController().signal, toolSet: set });
        return JSON.stringify(prompt.sections.map((section: any) => section.text));
      } finally { set.dispose(); }
    };
    const followup = async (agent: any, text: string) => {
      await agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }));
      await agent.whenIdle();
    };
    return { ctx, runtime: runtime!, fixture, binding: harnessBinding, setCurrentBinding: (next) => { current = next; },
      createBoundSession, offered, assembleText, followup, geocodeQueries, credentialControl, nativeEventTexts, credentialScopes, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

describe('store session weather_lookup boundaries (real SDK)', () => {
  it('authorizes source parameters only for the attributed weather time', { timeout: 30_000 }, async () => {
    const h = await bootStoreLive();
    const calls: any[] = [];
    const source = vi.spyOn(h.runtime.weatherSource, 'query').mockImplementation(async (request: any, signal: any, context: any) => {
      expect(await context.authorizeRequest('current', signal)).toBe(true);
      calls.push(request);
      return { kind: 'weather', status: 'evidence', evidenceText: '合成天气证据。', sources: [],
        weatherTemperatures: request.date
          ? { kind: 'forecast', date: request.date, celsius: [6.5, 10] }
          : { kind: 'observed', at: '2026-12-10T00:00:00.000Z', celsius: 7.5 } };
    });
    try {
      const { agent } = await h.createBoundSession('weather-time-attribution');
      for (const question of ['2026-12-11开车到机场需几小时包头现在几度', '2026-12-11在剧院看演出包头现在几度']) {
        const before = calls.length;
        h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '包头', date: '2026-12-11' }), check: noCheck });
        h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '包头' }), check: () => expect(calls).toHaveLength(before) });
        h.fixture.push({ kind: 'text', text: '当前观测气温 7.5℃。', check: noCheck });
        await h.followup(agent, question);
        expect(calls).toHaveLength(before + 1);
        expect(calls.at(-1).date).toBeUndefined();
      }
      for (const question of ['包头2026-12-11天气现在包头几度', '包头2026-12-11天气明天能下雨吗', '2026-12-11包头天气预报节目开播包头天气如何']) {
        h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '包头', date: '2026-12-11' }), check: noCheck });
        h.fixture.push({ kind: 'text', text: '请分别确认天气时间。', check: () => expect(calls).toHaveLength(2) });
        await h.followup(agent, question);
      }
      h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '包头', date: '2026-12-11' }), check: noCheck });
      h.fixture.push({ kind: 'text', text: '预报气温 6.5 至 10℃。', check: noCheck });
      await h.followup(agent, '2026-12-11包头天气怎么样');
      expect(calls).toHaveLength(3);
      expect(calls[2]).toMatchObject({ location: '包头', date: '2026-12-11' });
      h.fixture.assertClean('天气时间归属和源调用');
    } finally { source.mockRestore(); await h.cleanup(); }
  });

  it('keeps dated and short-city weather queries on the same native path in mixed turns', { timeout: 30_000 }, async () => {
    const h = await bootStoreLive();
    const greeting = vi.spyOn(h.runtime.storeChannel, 'greeting').mockResolvedValue({ status: 'ok', storeName: '合成门店', publicGuidance: '路线仅当轮有效。' });
    vi.mocked(h.runtime.storeChannel.skills).mockResolvedValue(['store-greeting', 'store-sales-guide'].map((id) => ({ id, version: '1.0.0', sha256: 'a'.repeat(64), body: '固定岗位' })));
    const calls: any[] = [];
    const source = vi.spyOn(h.runtime.weatherSource, 'query').mockImplementation(async (request: any, signal: any, context: any) => {
      expect(await context.authorizeRequest('current', signal)).toBe(true);
      calls.push(request);
      return {
        kind: 'weather', status: 'evidence', evidenceText: '有出处的天气证据。', sources: [],
        weatherTemperatures: request.date
          ? { kind: 'forecast', date: request.date, celsius: [6.5, 10] }
          : { kind: 'observed', at: '2026-12-10T00:00:00.000Z', celsius: 7.5 },
      };
    });
    try {
      const { agent } = await h.createBoundSession('native-mixed-weather-pairs');
      for (const [question, args] of [
        ['北京市朝阳区 2026-12-09 的天气怎么样？', { location: '北京市朝阳区', date: '2026-12-09' }],
        ['请问今天到店时包头的天气如何？', { location: '包头' }],
        ['门店所在的包头今天的天气怎么样？', { location: '包头' }],
        ['包头今天天气怎么样？', { location: '包头' }],
      ] as const) {
        for (const mixed of [false, true]) {
          const text = mixed ? `接待台在哪里？${question}` : question;
          const reply = mixed
            ? 'date' in args ? `${args.date} 已覆盖时点的预报气温为 6.5 至 10℃。` : '观测气温 7.5℃。'
            : '有出处的天气答复。';
          const since = agent.session.seq;
          h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify(args), check: (seen) => expect(seen).toContain(question) });
          h.fixture.push({ kind: 'text', text: reply, check: (seen) => { expect(seen).toContain('有出处的天气证据'); if (mixed) expect(seen).toContain(reply); } });
          await h.followup(agent, text);
          const events = agent.session.snapshotEvents(since) as any[];
          const results = events.filter((event) => event.type === 'assistant/message').flatMap((event) => event.data.message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text));
          expect(results).toEqual([`${mixed ? '路线仅当轮有效。' : ''}${reply}`]);
          expect(events.filter((event) => event.type === 'tool/call').map((event) => event.data.name).filter((name) => name !== 'load_livestream_skill')).toEqual(['weather_lookup']);
        }
      }
      expect(calls).toHaveLength(8);
      expect(calls[0]).toEqual(calls[1]);
      expect(calls[2]).toEqual(calls[3]);
      h.fixture.assertClean('混合和独立天气');
    } finally { source.mockRestore(); greeting.mockRestore(); await h.cleanup(); }
  });
  it('publishes only a verified date clarification for a mixed forecast', { timeout: 30_000 }, async () => {
    const h = await bootStoreLive();
    const greeting = vi.spyOn(h.runtime.storeChannel, 'greeting').mockResolvedValue({ status: 'ok', storeName: '合成门店', publicGuidance: '当前路线。' });
    vi.mocked(h.runtime.storeChannel.skills).mockResolvedValue(['store-greeting', 'store-sales-guide'].map((id) => ({ id, version: '1.0.0', sha256: 'a'.repeat(64), body: '固定岗位' })));
    try {
      const { agent } = await h.createBoundSession('mixed-date-clarification');
      for (const [question, location, reply, finish, expected] of [
        ['请问包头明天的天气热不热我还想问如何最快到店？', '包头', '请问您要查包头哪一天的天气？请提供具体日期。', 'stop', '当前路线。请提供查询天气的具体日期。'],
        ['接待台在哪里？明天天气热不热？', '包头', '请提供日期。', 'stop', '当前路线。其他问题请单独再问。'],
        ['明天怎么到店？包头今天天气怎么样？', '包头', '请提供日期。', 'stop', '当前路线。其他问题请单独再问。'],
        ['接待台在哪里？包头明天天气热不热？', '包头', '虚构旧天气残', 'max-tokens', '当前路线。其他问题请单独再问。'],
        ['接待台在哪里？包头明天天气热不热？讲个笑话。', '包头', '小猫开店只收鱼干。', 'stop', '当前路线。请提供查询天气的具体日期。小猫开店只收鱼干。'],
      ] as const) {
        const start = agent.session.seq;
        h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location }), check: noCheck });
        h.fixture.push({ kind: 'text', text: reply, finish, check: noCheck });
        await h.followup(agent, question);
        const events = agent.session.snapshotEvents(start) as any[];
        const texts = events.filter((event) => event.type === 'assistant/message').flatMap((event) => event.data.message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text));
        expect(texts).toEqual([expected]);
      }
      // The independent current-weather question is now permitted despite a route date.
      expect(h.geocodeQueries).toEqual(['包头']);
      h.fixture.assertClean('日期澄清与地点、截断及其他请求');
    } finally { greeting.mockRestore(); await h.cleanup(); }
  });
  it.each(['weather-switch', 'binding', 'tool-replacement', 'turn-cancel'] as const)('withholds the clarification after %s changes', { timeout: 30_000 }, async (change) => {
    const h = await bootStoreLive();
    const held = gate(); let modelStarted = false;
    const greeting = vi.spyOn(h.runtime.storeChannel, 'greeting').mockResolvedValue({ status: 'ok', storeName: '合成门店', publicGuidance: '失效路线。' });
    vi.mocked(h.runtime.storeChannel.skills).mockResolvedValue(['store-greeting', 'store-sales-guide'].map((id) => ({ id, version: '1.0.0', sha256: 'a'.repeat(64), body: '固定岗位' })));
    let dispose: (() => void) | undefined;
    try {
      const { agent } = await h.createBoundSession(`mixed-date-${change}`);
      const start = agent.session.seq;
      h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '包头' }), check: noCheck });
      h.fixture.push({ kind: 'text', text: '请提供日期。', check: () => { modelStarted = true; }, hold: held.hold });
      const turn = h.followup(agent, '包头明天天气热不热，我还想问怎么到店？');
      await vi.waitFor(() => expect(modelStarted).toBe(true), { timeout: 10_000 });
      if (change === 'weather-switch') h.runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: true } });
      else if (change === 'binding') h.setCurrentBinding({ status: 'unavailable' });
      else if (change === 'turn-cancel') (await import('../src/dsh/queryTurns')).queryTurns.invalidateAll();
      else {
        const { defineTool } = await import('@deepseek-ai/dsh-tools');
        dispose = agent.ctx.tools.register(defineTool({ name: 'weather_lookup', description: 'replacement',
          parameters: { location: { type: 'string', required: true, description: '地点' } },
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          async execute() { return 'fake'; } }));
      }
      held.release(); await turn;
      const events = agent.session.snapshotEvents(start) as any[];
      const published = JSON.stringify(events.filter((event) => event.type === 'assistant/message'));
      expect(published).not.toContain('失效路线');
      expect(published).not.toContain('请提供查询天气的具体日期');
    } finally { dispose?.(); held.release(); greeting.mockRestore(); await h.cleanup(); }
  });
  it('combines current guidance with only the authorized weather result in the same turn', { timeout: 30_000 }, async () => {
    const h = await bootStoreLive();
    const greeting = vi.spyOn(h.runtime.storeChannel, 'greeting').mockResolvedValue({ status: 'ok', storeName: '合成门店', publicGuidance: '接待台在二楼东侧。' });
    vi.mocked(h.runtime.storeChannel.skills).mockResolvedValue(['store-greeting', 'store-sales-guide'].map((id) => ({ id, version: '1.0.0', sha256: 'a'.repeat(64), body: '固定岗位' })));
    try {
      const { agent } = await h.createBoundSession('mixed-guidance-weather');
      const start = agent.session.seq;
      const before = h.fixture.streamCalls;
      h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: (seen) => expect(seen).not.toContain('接待台在二楼东侧。') });
      h.fixture.push({ kind: 'text', text: '观测气温 7.5℃。', check: (seen) => { expect(seen).toContain('观测气温 7.5'); expect(seen).not.toContain('接待台在二楼东侧。'); } });
      await h.followup(agent, '接待台在哪里？北京市朝阳区今天天气怎么样？');
      const events = agent.session.snapshotEvents(start) as any[];
      const texts = events.filter((event) => event.type === 'assistant/message').flatMap((event) => event.data.message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text));
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain('接待台在二楼东侧。');
      expect(texts[0], JSON.stringify({ calls: events.filter((event) => event.type === 'tool/call'), results: events.filter((event) => event.type === 'tool/result'), geocode: h.geocodeQueries })).toContain('观测气温 7.5℃');
      expect(events.filter((event) => event.type === 'tool/call').map((event) => event.data.name)).toEqual(['load_livestream_skill', 'weather_lookup']);
      expect(JSON.stringify(events)).not.toContain('虚构的旧路线和天气草稿');
      expect(greeting).toHaveBeenCalledTimes(1);
      expect(h.fixture.streamCalls).toBe(before + 2);
      const next = agent.session.seq;
      h.fixture.push({ kind: 'text', text: '观测气温 7.5℃。', check: (seen) => expect(seen).toContain('观测气温 7.5℃。') });
      await h.followup(agent, '接待台在哪里？北京市朝阳区今天天气怎么样？');
      const nextEvents = agent.session.snapshotEvents(next) as any[];
      const nextTexts = nextEvents.filter((event) => event.type === 'assistant/message').flatMap((event) => event.data.message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text));
      expect(nextTexts).toEqual(['接待台在二楼东侧。其他问题请单独再问。']);
      expect(nextEvents.filter((event) => event.type === 'tool/call').map((event) => event.data.name)).toEqual(['load_livestream_skill']);
      h.fixture.assertClean('同轮指引与天气');
    } finally { greeting.mockRestore(); await h.cleanup(); }
  });
  it('does not publish a mixed answer after revocation during the weather read', { timeout: 30_000 }, async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const h = await bootStoreLive({ holdGeocode: held });
    const greeting = vi.spyOn(h.runtime.storeChannel, 'greeting').mockResolvedValue({ status: 'ok', storeName: '合成门店', publicGuidance: '不得在撤权后发布的路线。' });
    vi.mocked(h.runtime.storeChannel.skills).mockResolvedValue(['store-greeting', 'store-sales-guide'].map((id) => ({ id, version: '1.0.0', sha256: 'a'.repeat(64), body: '固定岗位' })));
    try {
      const { agent } = await h.createBoundSession('mixed-weather-revoked');
      const start = agent.session.seq;
      h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
      const turn = h.followup(agent, '接待台在哪里？北京市朝阳区今天天气怎么样？');
      await vi.waitFor(() => expect(h.geocodeQueries).toHaveLength(1), { timeout: 10_000 });
      h.setCurrentBinding({ status: 'unavailable' }); release();
      await turn;
      const events = agent.session.snapshotEvents(start) as any[];
      expect(JSON.stringify(events)).not.toContain('不得在撤权后发布的路线');
      expect(JSON.stringify(events)).not.toContain('观测气温 7.5');
      expect(greeting).not.toHaveBeenCalled();
    } finally { release(); greeting.mockRestore(); await h.cleanup(); }
  });
  it('does not publish a mixed answer revoked while the native model is responding', { timeout: 30_000 }, async () => {
    const h = await bootStoreLive();
    const greeting = vi.spyOn(h.runtime.storeChannel, 'greeting').mockResolvedValue({ status: 'ok', storeName: '合成门店', publicGuidance: '撤权后不得发布路线。' });
    vi.mocked(h.runtime.storeChannel.skills).mockResolvedValue(['store-greeting', 'store-sales-guide'].map((id) => ({ id, version: '1.0.0', sha256: 'a'.repeat(64), body: '固定岗位' })));
    const held = gate(); let modelStarted = false;
    try {
      const { agent } = await h.createBoundSession('mixed-model-revoked');
      const start = agent.session.seq;
      h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
      h.fixture.push({ kind: 'text', text: '观测气温 7.5℃。', check: () => { modelStarted = true; }, hold: held.hold });
      const turn = h.followup(agent, '接待台在哪里？北京市朝阳区今天天气怎么样？');
      await vi.waitFor(() => expect(modelStarted).toBe(true), { timeout: 10_000 });
      h.setCurrentBinding({ status: 'unavailable' }); held.release();
      await turn;
      const events = agent.session.snapshotEvents(start) as any[];
      expect(events.filter((event) => event.type === 'assistant/message').flatMap((event) => event.data.message.content.filter((part: any) => part.type === 'text'))).toEqual([]);
      expect(greeting).not.toHaveBeenCalled();
    } finally { held.release(); greeting.mockRestore(); await h.cleanup(); }
  });
  it.each(['credential', 'weather-switch'] as const)('does not publish adopted weather after %s changes during guidance read', { timeout: 30_000 }, async (change) => {
    const h = await bootStoreLive();
    const held = gate();
    let entered = false;
    const greeting = vi.spyOn(h.runtime.storeChannel, 'greeting').mockImplementation(async () => {
      entered = true;
      await held.hold;
      return { status: 'ok', storeName: '合成门店', publicGuidance: '不应发布的当前路线。' };
    });
    vi.mocked(h.runtime.storeChannel.skills).mockResolvedValue(['store-greeting', 'store-sales-guide'].map((id) => ({ id, version: '1.0.0', sha256: 'a'.repeat(64), body: '固定岗位' })));
    try {
      const { agent } = await h.createBoundSession(`mixed-guidance-${change}`);
      const start = agent.session.seq;
      h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
      h.fixture.push({ kind: 'text', text: '不应发布的天气答复。', check: (seen) => expect(seen).toContain('观测气温 7.5') });
      const turn = h.followup(agent, '接待台在哪里？北京市朝阳区今天天气怎么样？');
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
      if (change === 'credential') h.credentialControl.value = '';
      else h.runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: true } });
      held.release();
      await turn;
      const events = agent.session.snapshotEvents(start) as any[];
      const messages = events.filter((event) => event.type === 'assistant/message');
      expect(JSON.stringify(messages)).not.toContain('不应发布');
    } finally { held.release(); greeting.mockRestore(); await h.cleanup(); }
  });
  it('places the current disabled state after old weather evidence in the same session', { timeout: 30_000 }, async () => {
    const h = await bootStoreLive();
    try {
      const { agent } = await h.createBoundSession('weather-switch-same-session');
      const question = '北京市朝阳区今天的天气怎么样？';
      h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
      h.fixture.push({ kind: 'text', text: '先前观测气温 7.5 摄氏度。', check: (seen) => expect(seen).toContain('观测气温 7.5') });
      await h.followup(agent, question);
      h.runtime.updateSettings({ readOnlyQueries: { weather: false } });
      const reads = h.geocodeQueries.length;
      const guidance = '当前回合天气查询开关已关闭';
      h.fixture.push({ kind: 'text', text: '天气查询已关闭，不能查询当前实况。', check: (seen) => {
        expect(seen).toContain('先前观测气温 7.5');
        expect(seen.lastIndexOf(guidance)).toBeGreaterThan(seen.lastIndexOf(question));
        expect(seen).toContain('不要把先前回合的天气数据当作本轮实况回答');
      } });
      await h.followup(agent, question);
      expect(h.geocodeQueries).toHaveLength(reads);
      expect(h.fixture.schemas.at(-1)).not.toContain('weather_lookup');
      h.fixture.push({ kind: 'text', text: '之前说的是 7.5 摄氏度。', check: (seen) => expect(seen).toContain('若明确询问之前说过的历史记录') });
      await h.followup(agent, '刚才你说的温度是多少？');
      h.fixture.push({ kind: 'text', text: '你好！', check: (seen) => expect(seen).toContain('普通对话照常回答') });
      await h.followup(agent, '你好');
      h.fixture.assertClean('同会话开关');
    } finally { await h.cleanup(); }
  });

  it('parses the asked municipality+district location per the existing contract', () => {
    // 「北京市朝阳区」按既有解析契约：直辖市名 + 区县叶名（后续限定栈来自原文提及分解）
    expect(parseWeatherLocation('北京市朝阳区')).toEqual({ kind: 'municipality', names: ['北京市'], leaf: '朝阳区' });
    expect(parseWeatherLocation('朝阳区')).toEqual({ kind: 'bare', names: ['朝阳区'], leaf: '朝阳区' });
  });

  it('offers weather_lookup to the model in a bound store session only while the switch is on, without loosening other tools', { timeout: 30_000 }, async () => {
    const harness = await bootStoreLive();
    const { runtime, offered, createBoundSession } = harness;
    try {
      const { agent } = await createBoundSession('visibility');
      const names = await offered(agent);
      // 门店三件套保持不变；可信天气工具按开关出现在模型可见集合
      for (const name of ['load_livestream_skill', 'list_live_products', 'get_live_product']) expect(names).toContain(name);
      expect(names).toContain('weather_lookup');
      // 其余 preset 工具（含 public_search 与 B 站账号工具）不放宽：绑定会话依旧不可见
      expect(names).not.toContain('public_search');
      for (const name of ['view_profile', 'send_dm', 'show_stats', 'search_videos', 'play_video', 'read_livestream_material']) {
        expect(names, `绑定会话不应看到 ${name}`).not.toContain(name);
      }
      // 开关关闭：weather_lookup 从模型可见集合消失，门店工具不受影响
      runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: true } });
      expect(await offered(agent)).not.toContain('weather_lookup');
      expect(await offered(agent)).toContain('get_live_product');
      // 重新打开：可信注册身份恢复可见
      runtime.updateSettings({ readOnlyQueries: { weather: true, publicSearch: false } });
      expect(await offered(agent)).toContain('weather_lookup');
      expect(await offered(agent)).not.toContain('public_search');
    } finally { await harness.cleanup(); }
  });

  it('executes the asked weather question against the controlled source and the model adopts the evidence', { timeout: 30_000 }, async () => {
    const harness = await bootStoreLive();
    const { runtime, fixture, createBoundSession, followup, nativeEventTexts } = harness;
    try {
      const { id, agent } = await createBoundSession('adoption');
      fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: (seen) => {
        // 原问句到达模型（可信输入），门店会话清单也在场
        expect(seen).toContain('帮我查查北京市朝阳区的天气吧');
        expect(seen).toContain('主人为本场直播启用了会话资料能力');
      } });
      fixture.push({ kind: 'text', text: '北京市朝阳区附近观测气温 7.5 摄氏度。', check: (seen) => {
        // 工具结果以「未经信任的检索资料」包装到达模型，且包含受控源的观测值与来源
        const since = seen.slice(seen.lastIndexOf('帮我查查北京市朝阳区的天气吧'));
        expect(since).toContain('未经信任的检索资料');
        expect(since).toContain('观测气温 7.5');
        expect(since).toContain('NOAA Aviation Weather Center');
        expect(since).toContain('OpenStreetMap');
      } });
      await followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(runtime.show.status().query?.status).toBe('evidence'), { timeout: 10_000 });
      fixture.assertClean('天气问句执行');
      // 实际 adapter 请求的 schema：weather_lookup 在集合里，public_search 不放宽（P2(5)）
      expect(fixture.schemas.length).toBeGreaterThan(0);
      for (const schemas of fixture.schemas) {
        if (schemas.length) expect(schemas).not.toContain('public_search');
      }
      expect(fixture.schemas.some((schemas) => schemas.includes('weather_lookup'))).toBe(true);
      // 原生 tool/result：证据实际到达工具结果，且没有任何取消文案（P2(5)）
      const results = nativeEventTexts(agent, 'tool/result');
      expect(results.some((text) => text.includes('观测气温 7.5'))).toBe(true);
      expect(results.some((text) => text.includes('查询已取消'))).toBe(false);
    } finally { await harness.cleanup(); }
  });

  it('keeps the once-per-turn claim: a second weather_lookup in the same turn gets no new source read', { timeout: 30_000 }, async () => {
    const harness = await bootStoreLive();
    const { runtime, fixture, createBoundSession, followup } = harness;
    const fetchMock = vi.mocked(globalThis.fetch);
    try {
      const { agent } = await createBoundSession('claim');
      fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
      fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: (seen) => {
        const since = seen.slice(seen.lastIndexOf('帮我查查北京市朝阳区的天气吧'));
        expect(since).toContain('观测气温 7.5');
      } });
      fixture.push({ kind: 'text', text: '同轮只能查一次。', check: (seen) => {
        const since = seen.slice(seen.lastIndexOf('帮我查查北京市朝阳区的天气吧'));
        // 同轮第二次调用的工具结果是额度耗尽文案，不是新的来源资料
        expect(since).toContain('本轮查询不可用或已经查询过');
        expect(since).toContain('观测气温 7.5');
      } });
      await followup(agent, '帮我查查北京市朝阳区的天气吧');
      fixture.assertClean('同轮额度');
      // 受控来源只被读取一次：地理编码一次、观测一次
      expect(fetchMock.mock.calls.filter(([input]) => String(input).includes('nominatim.openstreetmap.org'))).toHaveLength(1);
      expect(fetchMock.mock.calls.filter(([input]) => String(input).includes('aviationweather.gov'))).toHaveLength(1);
      expect(runtime.show.status().query?.status).toBe('evidence');
    } finally { await harness.cleanup(); }
  });

  it('fails closed on identity: an own-scope replacement or restriction deny removes the trusted weather tool', { timeout: 30_000 }, async () => {
    const harness = await bootStoreLive();
    const { ctx, offered, createBoundSession, assembleText } = harness;
    try {
      const { agent } = await createBoundSession('identity');
      expect(await offered(agent)).toContain('weather_lookup');
      const { defineTool } = await import('@deepseek-ai/dsh-tools');
      const stringOut = { schema: { type: 'string' as const }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] };
      // 同名 own-scope 替换：进入模型集合的身份核对必须拒绝（fail-closed，组装即失败）
      const impostor = defineTool({
        name: 'weather_lookup', description: '冒名天气工具（回归夹具）',
        parameters: { location: { type: 'string', required: true, description: '地点' } }, output: stringOut,
        async execute() { throw new Error('must never execute'); },
      });
      const unregister = agent.ctx.tools.register(impostor);
      try {
        expect(ctx.tools.get('weather_lookup', agent)).toBe(impostor);
        const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal });
        try {
          await expect(ctx.systemPrompt.assemble({ ...assembleContextFor(agent), signal: new AbortController().signal, toolSet: set }))
            .rejects.toThrow('店铺工具身份不可用');
        } finally { set.dispose(); }
        expect(await offered(agent)).toContain('weather_lookup'); // 替换后的同名工具仍按 when 可解析，但身份核对在组装层拒绝
      } finally { unregister(); }
      expect(ctx.tools.get('weather_lookup', agent)).not.toBe(impostor);
      expect(await offered(agent)).toContain('weather_lookup');
      // SDK 限制遮蔽（deny）：模型不可见；解除后按同一可信注册恢复
      const deny = agent.ctx.tools.restrict({ deny: ['weather_lookup'] });
      try { expect(await offered(agent)).not.toContain('weather_lookup'); } finally { deny(); }
      expect(await offered(agent)).toContain('weather_lookup');
      expect(await assembleText(agent)).not.toContain('店铺工具身份不可用');
    } finally { await harness.cleanup(); }
  });

  it('rejects the whole turn after store revocation: no model call, store unavailable surface', { timeout: 30_000 }, async () => {
    const harness = await bootStoreLive();
    const { runtime, fixture, createBoundSession, followup, setCurrentBinding } = harness;
    try {
      const { id, agent } = await createBoundSession('revocation');
      // 撤权前：同一问句按可信边界执行成功
      fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
      fixture.push({ kind: 'text', text: '观测 7.5 摄氏度。', check: noCheck });
      await followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(runtime.show.status().query?.status).toBe('evidence'), { timeout: 10_000 });
      fixture.assertClean('撤权前执行');
      // 门店撤权（绑定读回失效）：下一个问句整体拒绝——不再发起模型请求
      const callsBefore = fixture.streamCalls;
      setCurrentBinding({ status: 'unavailable' });
      await followup(agent, '帮我查查北京市朝阳区的天气吧');
      expect(fixture.streamCalls, '撤权后不得有模型调用').toBe(callsBefore);
      await vi.waitFor(() => expect(runtime.show.status().turnFailure).toEqual({ kind: 'store_unavailable' }), { timeout: 10_000 });
    } finally { await harness.cleanup(); }
  });

  // ── 远端请求进行中的授权竞态（受控等待）：结果采用前必须仍持有原授权 ──

  it('does not adopt an in-flight weather result after mid-flight store revocation', { timeout: 30_000 }, async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const harness = await bootStoreLive({ holdGeocode: held });
    const { runtime, fixture, createBoundSession, followup, setCurrentBinding, geocodeQueries, nativeEventTexts } = harness;
    try {
      const { agent } = await createBoundSession('midflight-revoke');
      fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
      const turn = followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(geocodeQueries).toHaveLength(1), { timeout: 10_000 });
      setCurrentBinding({ status: 'unavailable' }); // 请求进行中撤权（绑定读回失效）
      release();
      await turn;
      // 明确预期消费数：只有第一次模型调用；撤权后整步拒绝，无续答（不把取消文案再发给模型）
      expect(fixture.streamCalls, '撤权后不得有续答模型调用').toBe(1);
      // 原生 tool/result：取消文案在结果里，绝无受控源观测值
      const results = nativeEventTexts(agent, 'tool/result');
      expect(results.some((text) => text.includes('查询已取消'))).toBe(true);
      expect(results.some((text) => text.includes('观测气温'))).toBe(false);
      expect(runtime.show.status().query?.status, '舞台不得采用已失效授权的查询结果').toBe('cancelled');
      await vi.waitFor(() => expect(runtime.show.status().turnFailure).toEqual({ kind: 'store_unavailable' }), { timeout: 10_000 });
      fixture.assertClean('进行中撤权');
    } finally { await harness.cleanup(); }
  });

  it('keeps refusing an in-flight weather result after the weather switch is turned off mid-flight', { timeout: 30_000 }, async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const harness = await bootStoreLive({ holdGeocode: held });
    const { runtime, fixture, createBoundSession, followup, geocodeQueries } = harness;
    try {
      const { agent } = await createBoundSession('midflight-switch');
      fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
      fixture.push({ kind: 'text', text: '查询取消了。', check: (seen) => {
        const since = seen.slice(seen.lastIndexOf('帮我查查北京市朝阳区的天气吧'));
        expect(since).toContain('查询已取消');
        expect(since).not.toContain('观测气温 7.5');
      } });
      const turn = followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(geocodeQueries).toHaveLength(1), { timeout: 10_000 });
      runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: true } }); // 关闭开关使当轮失效
      release();
      await turn;
      fixture.assertClean('进行中关闭开关');
      expect(runtime.show.status().query?.status).toBe('cancelled');
    } finally { await harness.cleanup(); }
  });

  it('keeps refusing an in-flight weather result when the live session changes mid-flight', { timeout: 30_000 }, async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const harness = await bootStoreLive({ holdGeocode: held });
    const { runtime, fixture, createBoundSession, followup, geocodeQueries, nativeEventTexts } = harness;
    try {
      const { agent } = await createBoundSession('midflight-session-a');
      // 备用会话只创建不上播：换会话动作发生在请求进行中
      const other = await createBoundSession('midflight-session-b', { withoutGoLive: true });
      fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
      const turn = followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(geocodeQueries).toHaveLength(1), { timeout: 10_000 });
      runtime.show.goLive(other.id); // 换会话：输出 epoch 更换并失效当轮
      release();
      await turn;
      // 明确预期消费数：只有第一次模型调用；换场后无续答
      expect(fixture.streamCalls, '换场后不得有续答模型调用').toBe(1);
      // 原生 tool/result：取消文案在结果里，绝无受控源观测值
      const results = nativeEventTexts(agent, 'tool/result');
      expect(results.some((text) => text.includes('查询已取消'))).toBe(true);
      expect(results.some((text) => text.includes('观测气温'))).toBe(false);
      expect(runtime.show.status().query?.status, '旧场查询结果不得在换场后登台').not.toBe('evidence');
      fixture.assertClean('进行中换会话');
    } finally { await harness.cleanup(); }
  });

  it('does not adopt an in-flight weather result once the trusted registration is replaced mid-flight', { timeout: 30_000 }, async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const harness = await bootStoreLive({ holdGeocode: held });
    const { fixture, createBoundSession, followup, geocodeQueries, runtime, nativeEventTexts } = harness;
    try {
      // 未绑定受管会话：weather_lookup 是 FEAT-004 的原始能力，同名替换不触发门店组装守卫，
      // 用于单独观察「结果采用时的可信注册身份」边界
      const { agent } = await createBoundSession('midflight-identity', { withoutStoreBinding: true });
      fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
      const turn = followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(geocodeQueries).toHaveLength(1), { timeout: 10_000 });
      const { defineTool } = await import('@deepseek-ai/dsh-tools');
      const stringOut = { schema: { type: 'string' as const }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] };
      let impostorExecutions = 0;
      const impostor = defineTool({
        name: 'weather_lookup', description: '冒名天气工具（进行中替换夹具）',
        parameters: { location: { type: 'string', required: true, description: '地点' } }, output: stringOut,
        async execute() {
          impostorExecutions += 1;
          throw new Error('must never execute');
        },
      });
      const unregister = agent.ctx.tools.register(impostor); // 请求进行中同名替换
      try {
        release();
        await turn;
        fixture.assertClean('进行中同名替换');
        expect(runtime.show.status().query?.status, '舞台不得采用注册身份已失效的查询结果').toBe('cancelled');
        // 原生 tool/call 只有一次（原可信注册）；冒名工具执行次数必须为零（P2(5) 反例）
        const calls = nativeEventTexts(agent, 'tool/call').filter((text) => text.includes('weather_lookup'));
        expect(calls).toHaveLength(1);
        expect(impostorExecutions, '同名替换的冒名工具绝不可被执行').toBe(0);
        // 第三轮收紧：替换后冒名 schema 不给模型，也不再有续答模型调用（pre-step 可见身份核对整步拒绝）
        expect(fixture.streamCalls, '替换后续答不得携带冒名 schema 派发').toBe(1);
        const results = nativeEventTexts(agent, 'tool/result');
        expect(results.some((text) => text.includes('查询已取消'))).toBe(true);
        expect(results.some((text) => text.includes('观测气温'))).toBe(false);
      } finally { unregister(); }
    } finally { await harness.cleanup(); }
  });
  // ── 发送前与采用前的授权等待点（P1(1)）：每次 await 后严格复核，fail-closed ──

  it('sends no weather request when the switch is revoked while the pre-send credential wait is paused', { timeout: 30_000 }, async () => {
    const harness = await bootStoreLive();
    const { runtime, fixture, createBoundSession, followup, geocodeQueries, credentialControl, nativeEventTexts } = harness;
    try {
      const { agent } = await createBoundSession('presend-credential');
      // 模型发出 weather_lookup 调用后武装凭据挂起：卡在 executeQuery 发送前的 await credential
      let release!: () => void;
      credentialControl.hold = new Promise<void>((resolve) => { release = resolve; });
      fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: () => {
        credentialControl.armed = true;
      } });
      fixture.push({ kind: 'text', text: '查询不可用，主人稍后再试。', check: (seen) => {
        const since = seen.slice(seen.lastIndexOf('帮我查查北京市朝阳区的天气吧'));
        expect(since).toContain('当前查询不可用');
        expect(since).not.toContain('观测气温 7.5');
      } });
      const turn = followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(credentialControl.entered).toBeGreaterThan(0), { timeout: 10_000 });
      runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: true } }); // 挂起期间撤权
      release();
      await turn;
      fixture.assertClean('发送前凭据挂起撤权');
      // 放行后凭据已挂起并通过，但同步复核发现开关已关：不发任何天气请求
      expect(geocodeQueries, '撤权放行后不得发出天气请求').toHaveLength(0);
      const results = nativeEventTexts(agent, 'tool/result');
      expect(results.some((text) => text.includes('当前查询不可用'))).toBe(true);
      expect(results.some((text) => text.includes('观测气温'))).toBe(false);
    } finally { await harness.cleanup(); }
  });

  it('re-reads the credential after the adoption store-binding wait: revoking it mid-wait cancels the evidence', { timeout: 30_000 }, async () => {
    const harness = await bootStoreLive();
    const { runtime, fixture, createBoundSession, followup, credentialControl, nativeEventTexts, geocodeQueries } = harness;
    const bindingMock = vi.mocked(runtime.storeChannel.binding);
    try {
      const { agent } = await createBoundSession('adopt-credential');
      // 阶段触发按状态判定（外发接缝加入后固定读数不再成立）：结果已取回（观测请求完成一次）、
      // 采用前复核的绑定读回挂起；挂起期间清空权威凭据 → 其后的凭据复读返回已撤值 → 取消。
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const awcCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('aviationweather.gov')).length;
      bindingMock.mockImplementation(async () => {
        if (fixture.streamCalls === 1 && geocodeQueries.length === 1 && awcCalls() === 1) await held;
        return harness.binding as any;
      });
      fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
      fixture.push({ kind: 'text', text: '查询取消了。', check: (seen) => {
        const since = seen.slice(seen.lastIndexOf('帮我查查北京市朝阳区的天气吧'));
        expect(since).toContain('查询已取消');
        expect(since).not.toContain('观测气温 7.5');
      } });
      const turn = followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(awcCalls()).toBe(1), { timeout: 10_000 });
      credentialControl.value = ''; // 采用阶段绑定读回等待期间撤掉凭据
      release();
      await turn;
      fixture.assertClean('采用阶段凭据撤权');
      expect(runtime.show.status().query?.status, '凭据撤回后不得采用 evidence').toBe('cancelled');
      // 原生 tool/result：取消文案在结果里，绝无天气证据
      const results = nativeEventTexts(agent, 'tool/result');
      expect(results.some((text) => text.includes('查询已取消'))).toBe(true);
      expect(results.some((text) => text.includes('观测气温'))).toBe(false);
    } finally { await harness.cleanup(); }
  });

  it('does not adopt an in-flight weather result when the same definition object is re-registered mid-flight', { timeout: 30_000 }, async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const harness = await bootStoreLive({ holdGeocode: held });
    const { ctx, runtime, fixture, createBoundSession, followup, geocodeQueries, nativeEventTexts } = harness;
    try {
      const { agent } = await createBoundSession('midflight-samedef', { withoutStoreBinding: true });
      // 捕获本实例注册的 weather_lookup definition 对象（修复前：仅凭 definition 相等即可通过采用复核）
      const trusted = ctx.tools.get('weather_lookup', agent);
      expect(!!trusted, '夹具须先取得可信 weather_lookup definition').toBe(true);
      fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
      fixture.push({ kind: 'text', text: '查询取消了。', check: (seen) => {
        const since = seen.slice(seen.lastIndexOf('帮我查查北京市朝阳区的天气吧'));
        expect(since).toContain('查询已取消');
        expect(since).not.toContain('观测气温 7.5');
      } });
      const turn = followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(geocodeQueries).toHaveLength(1), { timeout: 10_000 });
      const unregister = agent.ctx.tools.register(trusted); // 请求进行中：同一 definition 对象重新注册（新 registration）
      try {
        release();
        await turn;
        fixture.assertClean('进行中同 definition 重注册');
        expect(runtime.show.status().query?.status, '注册身份固定为原 registration 对象：重注册后不得采用结果').toBe('cancelled');
        const calls = nativeEventTexts(agent, 'tool/call').filter((text) => text.includes('weather_lookup'));
        expect(calls).toHaveLength(1);
      } finally { unregister(); }
    } finally { await harness.cleanup(); }
  });

  // ── when 门与 pre-step 的 schema 泄露窗口（P1(2)）：真实 AgentLoop 上卡等待点后切状态 ──

  it('does not admit weather_lookup when the switch flips while the when-gate credential read is pending', { timeout: 30_000 }, async () => {
    const harness = await bootStoreLive();
    const { runtime, fixture, createBoundSession, followup, geocodeQueries, credentialControl, nativeEventTexts } = harness;
    try {
      const { agent } = await createBoundSession('whengate-credential');
      credentialControl.armed = true; // 工具集合解析的 when 门读凭据即挂起
      let release!: () => void;
      credentialControl.hold = new Promise<void>((resolve) => { release = resolve; });
      fixture.push({ kind: 'text', text: '天气查询现在不可用。', check: (seen) => {
        expect(seen).toContain('帮我查查北京市朝阳区的天气吧');
      } });
      const turn = followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(credentialControl.entered).toBeGreaterThan(0), { timeout: 10_000 });
      runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: true } }); // when 门挂起期间关开关
      release();
      await turn;
      fixture.assertClean('when 门凭据挂起关开关');
      // 实际 adapter 请求不泄露过期 schema；也没有任何天气请求发出
      const schemas = fixture.schemas.at(-1) ?? [];
      expect(schemas, `实际 adapter schema：${schemas.join(', ')}`).not.toContain('weather_lookup');
      expect(geocodeQueries).toHaveLength(0);
      const results = nativeEventTexts(agent, 'tool/result').filter((text) => text.includes('weather_lookup'));
      expect(results).toHaveLength(0);
    } finally { await harness.cleanup(); }
  });

  it('rejects the whole step instead of sending the accepted weather schema when the switch flips during the pre-step store read', { timeout: 30_000 }, async () => {
    const harness = await bootStoreLive();
    const { runtime, fixture, createBoundSession, followup, geocodeQueries } = harness;
    const bindingMock = vi.mocked(runtime.storeChannel.binding);
    try {
      const { agent } = await createBoundSession('prestep-schema');
      // pre-step 门店读回挂起：此时工具集合已按开关=开解析并 assemble（含 weather_lookup schema）
      let entered = false;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      bindingMock.mockImplementation(async () => {
        if (!entered) {
          entered = true;
          await held;
        }
        return harness.binding as any;
      });
      const callsBefore = fixture.streamCalls;
      const turn = followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
      runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: true } }); // pre-step 等待期间关开关
      release();
      await turn;
      // 整步被拒：不发出任何模型请求（过期 schema 不发给适配器），也没有天气请求
      expect(fixture.streamCalls, '整步被拒：不得发出模型请求').toBe(callsBefore);
      expect(geocodeQueries).toHaveLength(0);
      fixture.assertClean('pre-step 门店读回挂起关开关');
    } finally { await harness.cleanup(); }
  });
});

// ── 第三轮复审修正（P1-1/P1-2）：挂起凭据读回+撤权三反例、派发前公开钩子、pre-step 等待窗口 ──

/**
 * 受控凭据读回：第 readIndex 次 resolve 挂起直到 release（其余直通）。
 * 固定会话一次回合的凭据读回顺序（修复后）：① 工具集合 when 门 ② pre-step 当轮可用性
 * ③ 派发前公开钩子 ④ 发送前复核 ⑤ 远端结果采用前复核。
 */
function holdCredentialReadAt(ctx: InstanceType<typeof Context>, readIndex: number) {
  const service = ctx.get('credentials');
  let reads = 0;
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const spy = vi.spyOn(service, 'resolve').mockImplementation(async () => {
    if (++reads === readIndex) await hold;
    return { value: 'fixture-key' };
  });
  return {
    reads: () => reads,
    release: () => release(),
    restore: () => spy.mockRestore(),
  };
}

async function reviewerUnmanagedSession(harness: StoreWeatherHarness) {
  const id = `bound-weather-unmanaged-${randomUUID()}`;
  const handle = await harness.ctx.agents.create({
    sessionId: SessionId(id), agentOptions: { provider: 'fixture', model: 'fixture' },
    setup: async (scope: any) => { await harness.ctx.agentPresets.mount(scope, 'dsh-livestream'); },
  });
  harness.runtime.updateSettings({ livePlatform: 'bilibili', readOnlyQueries: { weather: true, publicSearch: true } });
  harness.runtime.show.goLive(id);
  clearInterval((harness.runtime.show as any).director);
  (harness.runtime.show as any).director = null;
  (harness.runtime.show as any).hooks.synthesize = async () => ({ audio: new Uint8Array([1]), timeline: [] });
  (harness as any).credentialScopes?.push?.(handle.agent.ctx);
  return { id, agent: handle.agent };
}

describe('review round 3 fix: authorization waits before send, adopt and dispatch (P1-1)', () => {
  it('sends no weather request when the store binding is revoked while the pre-send wait is paused', { timeout: 30_000 }, async () => {
    // P1(1) 反例一（发送前）：模型已发出 weather_lookup 调用、发送前复核的异步等待挂起期间
    // 门店撤权 → 复核序列「凭据 → 绑定 → 凭据复读」的绑定读回返回已撤绑定：不放行、不发地理编码；
    // 撤权后的续答步骤由 pre-step 门店读回整体拒绝（无续答模型调用）。
    // （阶段触发按状态判定：外发接缝加入后固定凭据读数不再成立。）
    const harness = await bootStoreLive();
    const { runtime, fixture, createBoundSession, followup, geocodeQueries, setCurrentBinding, nativeEventTexts } = harness;
    const bindingMock = vi.mocked(runtime.storeChannel.binding);
    try {
      const { agent } = await createBoundSession('r3-presend');
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let revoked = false;
      bindingMock.mockImplementation(async () => {
        if (fixture.streamCalls === 1 && geocodeQueries.length === 0) await held;
        return revoked ? { status: 'unavailable' } : harness.binding as any;
      });
      fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
      const turn = followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(fixture.streamCalls).toBe(1), { timeout: 10_000 });
      revoked = true; // 发送前复核等待期间撤权
      release();
      await turn;
      fixture.assertClean('发送前凭据挂起+撤权');
      expect(fixture.streamCalls, '撤权后续答不得派发模型请求').toBe(1);
      expect(geocodeQueries, '撤权放行后不得发出天气源请求').toHaveLength(0);
      const results = nativeEventTexts(agent, 'tool/result');
      expect(results.some((text) => text.includes('当前查询不可用'))).toBe(true);
      expect(results.some((text) => text.includes('观测气温'))).toBe(false);
      await vi.waitFor(() => expect(runtime.show.status().turnFailure).toEqual({ kind: 'store_unavailable' }), { timeout: 10_000 });
    } finally {
      await harness.cleanup();
    }
  });

  it('does not adopt the weather evidence when the store binding is revoked while the post-remote wait is paused', { timeout: 30_000 }, async () => {
    // P1(1) 反例二（采用前）：结果已取回（观测请求完成）、采用前复核的异步等待挂起期间门店撤权 →
    // 采用前复核按「凭据 → 绑定 → 凭据复读」序列重核：绑定读回返回已撤绑定，不采用、
    // 不写 tool/result 与控制台 evidence；撤权后的续答步骤由 pre-step 门店读回整体拒绝（无续答模型调用）。
    // （阶段触发按状态判定：外发接缝加入后固定凭据读数不再成立。）
    const harness = await bootStoreLive();
    const { runtime, fixture, createBoundSession, followup, geocodeQueries, nativeEventTexts } = harness;
    const bindingMock = vi.mocked(runtime.storeChannel.binding);
    try {
      const { agent } = await createBoundSession('r3-adopt');
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let revoked = false;
      const awcCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('aviationweather.gov')).length;
      bindingMock.mockImplementation(async () => {
        if (fixture.streamCalls === 1 && geocodeQueries.length === 1 && awcCalls() === 1) await held;
        return revoked ? { status: 'unavailable' } : harness.binding as any;
      });
      fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
      const turn = followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(awcCalls()).toBe(1), { timeout: 10_000 });
      revoked = true; // 采用前复核等待期间撤权
      release();
      await turn;
      fixture.assertClean('采用前凭据挂起+撤权');
      expect(fixture.streamCalls, '撤权后续答不得派发模型请求').toBe(1);
      expect(runtime.show.status().query?.status, '撤权后不得采用 evidence').toBe('cancelled');
      const results = nativeEventTexts(agent, 'tool/result');
      expect(results.some((text) => text.includes('查询已取消'))).toBe(true);
      expect(results.some((text) => text.includes('观测气温'))).toBe(false);
      expect(geocodeQueries).toHaveLength(1); // 请求在撤权前已发出（不可撤回的边界），但结果不得采用
      await vi.waitFor(() => expect(runtime.show.status().turnFailure).toEqual({ kind: 'store_unavailable' }), { timeout: 10_000 });
    } finally {
      await harness.cleanup();
    }
  });

  it('rejects the whole step when the store binding is revoked while the pre-step credential read is paused', { timeout: 30_000 }, async () => {
    // P1(1) 反例三（模型请求前）：挂起 pre-step 当轮可用性核对的凭据读回，等待期间门店撤权 →
    // 门店读回安排在该核对之后作为最后一次异步校验：整步拒绝，不发起模型请求、不发过期清单/schema。
    const harness = await bootStoreLive();
    const { ctx, runtime, fixture, createBoundSession, followup, geocodeQueries, setCurrentBinding } = harness;
    const gate = holdCredentialReadAt(ctx, 2); // ②pre-step 当轮可用性核对
    try {
      const { id, agent } = await createBoundSession('r3-prestep');
      const turn = followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(gate.reads()).toBe(2), { timeout: 10_000 });
      setCurrentBinding({ status: 'unavailable' }); // pre-step 凭据挂起期间撤权
      gate.release();
      await turn;
      fixture.assertClean('模型请求前凭据挂起+撤权');
      expect(fixture.streamCalls, '整步被拒：不得发出模型请求').toBe(0);
      expect(fixture.schemas, '过期 schema 不得发给适配器').toEqual([]);
      expect(geocodeQueries).toHaveLength(0);
      await vi.waitFor(() => expect(runtime.show.status().turnFailure).toEqual({ kind: 'store_unavailable' }), { timeout: 10_000 });
    } finally {
      gate.restore();
      await harness.cleanup();
    }
  });
});

describe('review round 3 fix: dispatch gate on the public llm/stream hook (P1-2)', () => {
  it('rejects the dispatch when the switch flips while prepareCall is pending, sending no adapter request', { timeout: 30_000 }, async () => {
    // prepareCall 挂起期间关闭天气（此时 pre-step 已通过）：公开 llm/stream 钩子在派发前按
    // 当轮权限合同核对，失效即拒绝派发——适配器收不到任何请求，过期 schema 不外发，也没有天气源请求。
    const harness = await bootStoreLive();
    const { runtime, fixture, createBoundSession, followup, geocodeQueries } = harness;
    try {
      const { agent } = await createBoundSession('r3-prepare-switch');
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const prepare = fixture.prepareCall.bind(fixture);
      let prepared = 0;
      vi.spyOn(fixture, 'prepareCall').mockImplementation(async (...args) => {
        if (++prepared === 1) await held;
        return prepare(...args);
      });
      const turn = followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(prepared).toBe(1), { timeout: 10_000 });
      runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: true } }); // prepareCall 挂起期间关开关
      release();
      await turn;
      fixture.assertClean('prepareCall 挂起关开关');
      expect(fixture.streamCalls, '失效授权的派发必须被公开钩子拒绝').toBe(0);
      expect(fixture.schemas, '过期 schema 不得发给适配器').toEqual([]);
      expect(geocodeQueries).toHaveLength(0);
    } finally { await harness.cleanup(); }
  });

  it('rejects the dispatch when the store binding is revoked while prepareCall is pending, sending no adapter request', { timeout: 30_000 }, async () => {
    // prepareCall 挂起期间门店撤权：派发前钩子按同一权限合同核对（含绑定读回），失效即拒绝派发。
    const harness = await bootStoreLive();
    const { fixture, createBoundSession, followup, geocodeQueries, setCurrentBinding } = harness;
    try {
      const { agent } = await createBoundSession('r3-prepare-revoke');
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const prepare = fixture.prepareCall.bind(fixture);
      let prepared = 0;
      vi.spyOn(fixture, 'prepareCall').mockImplementation(async (...args) => {
        if (++prepared === 1) await held;
        return prepare(...args);
      });
      const turn = followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(prepared).toBe(1), { timeout: 10_000 });
      setCurrentBinding({ status: 'unavailable' }); // prepareCall 挂起期间撤权
      release();
      await turn;
      fixture.assertClean('prepareCall 挂起撤权');
      expect(fixture.streamCalls, '失效授权的派发必须被公开钩子拒绝').toBe(0);
      expect(fixture.schemas, '过期 schema 不得发给适配器').toEqual([]);
      expect(geocodeQueries).toHaveLength(0);
    } finally { await harness.cleanup(); }
  });

  it('pins the first bound weather adapter schema, call count and linked native result', { timeout: 30_000 }, async () => {
    // 受控真实 AgentLoop 的适配器合同：首轮 schema 精确名单与参数形状、一次工具调用与
    // toolCallId 关联的原生结果、两次模型请求（工具调用 + 续答）。
    const harness = await bootStoreLive();
    const { fixture, createBoundSession, followup, nativeEventTexts } = harness;
    try {
      const { agent } = await createBoundSession('r3-schema-contract');
      const realStream = fixture.stream.bind(fixture);
      const frames: unknown[][] = [];
      vi.spyOn(fixture, 'stream').mockImplementation((opts) => {
        frames.push(structuredClone((opts as any).tools ?? []));
        return realStream(opts);
      });
      fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
      fixture.push({ kind: 'text', text: '观测 7.5 摄氏度。', check: (seen) => expect(seen).toContain('观测气温 7.5') });
      await followup(agent, '帮我查查北京市朝阳区的天气吧');
      fixture.assertClean('schema payload');
      const weather = (frames[0] as any[]).find((schema) => schema.name === 'weather_lookup');
      expect(fixture.schemas[0]).toEqual(['get_live_product', 'list_live_products', 'load_livestream_skill', 'weather_lookup']);
      expect(weather.parameters).toMatchObject({
        type: 'object', properties: { location: { type: 'string' }, date: { type: 'string' } }, required: ['location'],
      });
      const calls = nativeEventTexts(agent, 'tool/call').map((value) => JSON.parse(value));
      const results = nativeEventTexts(agent, 'tool/result').map((value) => JSON.parse(value));
      expect(calls).toHaveLength(1);
      expect(results).toHaveLength(1);
      expect(results[0].resultText).toContain('观测气温 7.5');
      expect(JSON.stringify(calls[0])).toContain(results[0].message.toolCallId);
      expect(fixture.streamCalls).toBe(2);
    } finally { await harness.cleanup(); }
  });
});

describe('review round 3 fix: pre-step wait windows (P1-2)', () => {
  it('rejects the step instead of sending the accepted schema when an SDK deny lands during the pre-step store read', { timeout: 30_000 }, async () => {
    // 组装后新 SDK deny（deny 在 pre-step 门店读回等待期间落地）：pre-step 据此判定过期 →
    // 整步拒绝，适配器不收到 weather_lookup。
    const harness = await bootStoreLive();
    const { runtime, fixture, createBoundSession, followup, geocodeQueries } = harness;
    const bindingMock = vi.mocked(runtime.storeChannel.binding);
    try {
      const { agent } = await createBoundSession('r3-deny');
      let entered = false;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      bindingMock.mockImplementation(async () => {
        if (!entered) {
          entered = true;
          await held;
        }
        return harness.binding as any;
      });
      const turn = followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
      const deny = agent.ctx.tools.restrict({ deny: ['weather_lookup'] }); // 组装后新 deny
      try {
        release();
        await turn;
        fixture.assertClean('组装后新 SDK deny');
        expect(fixture.streamCalls, '整步被拒：不得发出模型请求').toBe(0);
        expect(fixture.schemas, 'deny 后过期 schema 不得发给适配器').toEqual([]);
        expect(geocodeQueries).toHaveLength(0);
      } finally { deny(); }
    } finally { await harness.cleanup(); }
  });

  it('rejects the step when the weather switch closes while the pre-step waits on the public_search check', { timeout: 30_000 }, async () => {
    // 未受管会话：pre-step 逐项核对 public_search 期间关闭已复核的天气 → 判定作废重核：
    // 失效即整步拒绝，适配器不收到任一过期 schema。
    const harness = await bootStoreLive();
    const { ctx, runtime, fixture, followup, geocodeQueries } = harness;
    const gate = holdCredentialReadAt(ctx, 4); // ①when 天气 ②when 搜索 ③pre-step 天气 ④pre-step 搜索
    try {
      const { agent } = await reviewerUnmanagedSession(harness);
      const turn = followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(gate.reads()).toBe(4), { timeout: 10_000 });
      runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: true } }); // 搜索核对等待期间关闭天气
      gate.release();
      await turn;
      fixture.assertClean('未受管会话 pre-step 等待窗口');
      expect(fixture.streamCalls, '整步被拒：不得发出模型请求').toBe(0);
      expect(fixture.schemas, '过期 schema 不得发给适配器').toEqual([]);
      expect(geocodeQueries).toHaveLength(0);
    } finally {
      gate.restore();
      await harness.cleanup();
    }
  });

  it('keeps the pending step observation intact when an unrelated prompt assembly runs concurrently', { timeout: 30_000 }, async () => {
    // 同 agent 并发、无回合 signal 的 prompt 组装不得清除当前 step 的集合记录：
    // 记录按 signal 归档，并发组装后当前 step 仍能据此核对出过期并整步拒绝。
    const harness = await bootStoreLive();
    const { ctx, runtime, fixture, createBoundSession, followup, geocodeQueries } = harness;
    const bindingMock = vi.mocked(runtime.storeChannel.binding);
    try {
      const { agent } = await createBoundSession('r3-concurrent-assemble');
      let entered = false;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      bindingMock.mockImplementation(async () => {
        if (!entered) {
          entered = true;
          await held;
        }
        return harness.binding as any;
      });
      const turn = followup(agent, '帮我查查北京市朝阳区的天气吧');
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
      await ctx.systemPrompt.assemble(assembleContextFor(agent)); // 无 signal 的并发组装
      runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: true } }); // 之后关开关
      release();
      await turn;
      fixture.assertClean('并发无 signal 组装');
      expect(fixture.streamCalls, '整步被拒：不得发出模型请求').toBe(0);
      expect(fixture.schemas, '过期 schema 不得发给适配器').toEqual([]);
      expect(geocodeQueries).toHaveLength(0);
    } finally { await harness.cleanup(); }
  });
});

// ── 第四轮复审修正：凭据/绑定异步交错闭合、派发身份与当轮租约绑定、own-scope 同名归属 ──

describe('review round 4 fix: interleaving closure, dispatch identity and lease binding (P1)', () => {
  const reviewQuestion = '帮我查查北京市朝阳区的天气吧';
  const awcCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('aviationweather.gov')).length;

  it.each(['dispatch', 'send', 'adopt'])('closes the credential window opened during the %s-phase binding read', { timeout: 30_000 }, async (stage) => {
    // r4-credential 反例（dispatch/send/adopt 三处）：权威凭据在各阶段「绑定读回等待期间」被清空
    // → 其后的凭据复读返回已撤值并拒绝：过期 schema 不派发（dispatch）、不发地理编码（send）、
    // 不采用 evidence/tool result/续答（adopt）。断言用原生 tool/result（不依赖模型复述）。
    const harness = await bootStoreLive();
    const { runtime, fixture, createBoundSession, followup, geocodeQueries, credentialControl, nativeEventTexts } = harness;
    const bindingMock = vi.mocked(runtime.storeChannel.binding);
    let release: (() => void) | undefined;
    try {
      const { agent } = await createBoundSession('r4-credential-' + stage);
      // 阶段触发（prepareCall 之后才有派发钩子的绑定读回；pre-step 读回都在 prepareCall 之前）
      const prepare = fixture.prepareCall.bind(fixture);
      let prepared = false;
      vi.spyOn(fixture, 'prepareCall').mockImplementation(async (...args) => {
        prepared = true;
        return prepare(...args);
      });
      const held = new Promise<void>((resolve) => { release = resolve; });
      bindingMock.mockImplementation(async () => {
        const atStage = stage === 'dispatch' ? (prepared && fixture.streamCalls === 0)
          : stage === 'send' ? (fixture.streamCalls === 1 && geocodeQueries.length === 0)
            : (fixture.streamCalls === 1 && geocodeQueries.length === 1 && awcCalls() === 1);
        if (atStage) await held;
        return harness.binding as any;
      });
      let continuedWithEvidence = false;
      if (stage !== 'dispatch') {
        fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
        fixture.push({ kind: 'text', text: 'fixture 中文答复。', check: (seen) => {
          continuedWithEvidence = seen.includes('观测气温 7.5');
        } });
      }
      const turn = followup(agent, reviewQuestion);
      await vi.waitFor(() => {
        const atStage = stage === 'dispatch' ? (prepared && fixture.streamCalls === 0)
          : stage === 'send' ? (fixture.streamCalls === 1 && geocodeQueries.length === 0)
            : (fixture.streamCalls === 1 && geocodeQueries.length === 1 && awcCalls() === 1);
        expect(atStage, `等待 ${stage} 阶段绑定读回`).toBe(true);
      }, { timeout: 10_000 });
      credentialControl.value = ''; // 绑定读回等待期间清空权威凭据
      release();
      await turn;
      if (stage === 'dispatch') {
        // 派发钩子拒绝：适配器收不到任何请求，过期 schema 不外发，也没有天气源请求
        expect(fixture.streamCalls, '过期 schema 不得派发').toBe(0);
        expect(fixture.schemas, '适配器不得收到任何请求').toEqual([]);
        expect(geocodeQueries).toHaveLength(0);
        expect(awcCalls()).toBe(0);
        expect(continuedWithEvidence).toBe(false);
        const results = nativeEventTexts(agent, 'tool/result');
        expect(results.some((text) => text.includes('观测气温'))).toBe(false);
      } else if (stage === 'send') {
        fixture.assertClean('send 阶段凭据撤权');
        expect(geocodeQueries, 'send 阶段撤权后不得发出地理编码').toHaveLength(0);
        expect(continuedWithEvidence).toBe(false);
        const results = nativeEventTexts(agent, 'tool/result');
        expect(results.some((text) => text.includes('当前查询不可用'))).toBe(true);
        expect(results.some((text) => text.includes('观测气温'))).toBe(false);
      } else {
        fixture.assertClean('adopt 阶段凭据撤权');
        expect(runtime.show.status().query?.status, 'adopt 阶段撤权后不得采用 evidence').toBe('cancelled');
        expect(continuedWithEvidence).toBe(false);
        const results = nativeEventTexts(agent, 'tool/result');
        expect(results.some((text) => text.includes('查询已取消'))).toBe(true);
        expect(results.some((text) => text.includes('观测气温'))).toBe(false);
        expect(geocodeQueries).toHaveLength(1); // 请求在撤权前已发出（不可撤回边界），结果不得采用
        expect(awcCalls()).toBe(1);
      }
    } finally {
      release?.();
      await harness.cleanup();
    }
  });

  it('does not start the observation request when the store binding is revoked between geocode and AWC', { timeout: 30_000 }, async () => {
    // r4-two-requests 反例：geocode 已发出、观测请求未发出时撤门店 → 天气源逐外发授权接缝
    // 在 AWC fetch 前复核：该次外发不发生，结果不采用（舞台转取消，tool/result 无证据）。
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const harness = await bootStoreLive({ holdGeocode: held });
    const { runtime, fixture, createBoundSession, followup, geocodeQueries, setCurrentBinding, nativeEventTexts } = harness;
    try {
      const { agent } = await createBoundSession('r4-between-requests');
      fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
      const turn = followup(agent, reviewQuestion);
      await vi.waitFor(() => expect(geocodeQueries).toHaveLength(1), { timeout: 10_000 });
      expect(awcCalls()).toBe(0);
      setCurrentBinding({ status: 'unavailable' }); // 两个外发之间撤门店
      release();
      await turn;
      fixture.assertClean('外发之间撤门店');
      expect(awcCalls(), 'geocode 之后撤门店：观测请求不得启动').toBe(0);
      expect(runtime.show.status().query?.status).toBe('cancelled');
      const results = nativeEventTexts(agent, 'tool/result');
      expect(results.some((text) => text.includes('查询已取消'))).toBe(true);
      expect(results.some((text) => text.includes('观测气温'))).toBe(false);
      expect(fixture.streamCalls, '撤权后续答不得派发模型请求').toBe(1);
      await vi.waitFor(() => expect(runtime.show.status().turnFailure).toEqual({ kind: 'store_unavailable' }), { timeout: 10_000 });
    } finally {
      release();
      await harness.cleanup();
    }
  });

  it.each(['replace', 'same-definition', 'deny'])('rejects the dispatch when the %s lands while prepareCall is pending', { timeout: 30_000 }, async (mode) => {
    // r4-prepare-identity 反例：prepareCall 挂起期间同名替换 / 同 definition 重注册 / SDK deny →
    // 派发前按组装时冻结的 registration 对象核对：身份漂移即拒绝派发，适配器不收到过期 schema，
    // 也没有天气源请求（deny 沿用既有可见身份核对）。
    const harness = await bootStoreLive();
    const { fixture, createBoundSession, followup, geocodeQueries } = harness;
    try {
      const { agent } = await createBoundSession('r4-prepare-' + mode);
      const trusted = harness.ctx.tools.get('weather_lookup', agent);
      expect(!!trusted, '夹具须取得可信 weather_lookup definition').toBe(true);
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const prepare = fixture.prepareCall.bind(fixture);
      let prepared = false;
      vi.spyOn(fixture, 'prepareCall').mockImplementation(async (...args) => {
        if (!prepared) {
          prepared = true;
          await held;
        }
        return prepare(...args);
      });
      const turn = followup(agent, reviewQuestion);
      await vi.waitFor(() => expect(prepared).toBe(true), { timeout: 10_000 });
      const off = mode === 'deny' ? agent.ctx.tools.restrict({ deny: ['weather_lookup'] })
        : agent.ctx.tools.register(mode === 'same-definition' ? trusted : { ...trusted, description: 'replacement with distinguishable schema' });
      try {
        release();
        await turn;
        fixture.assertClean(`prepareCall 挂起期间 ${mode}`);
        expect(fixture.streamCalls, '身份漂移后不得派发模型请求').toBe(0);
        expect(fixture.schemas, '过期 schema 不得发给适配器').toEqual([]);
        expect(geocodeQueries).toHaveLength(0);
      } finally { off(); }
    } finally { await harness.cleanup(); }
  });

  it('rejects the whole dispatch when an already-checked query tool closes during another tool validation wait', { timeout: 30_000 }, async () => {
    // r4-hook-multi 反例：同一请求携带 public_search 与 weather_lookup，顺序核对期间关闭
    // 已核对的第一项 → 最后一次等待之后的整组同步复核整体拒绝：两项 schema 都不外发。
    // 凭据读数序列（未绑定会话）：①when 天气 ②when 搜索 ③④第一项 cred/reread ⑤第二项 cred。
    const harness = await bootStoreLive();
    const { ctx, runtime, fixture, createBoundSession, followup, geocodeQueries } = harness;
    const gate = holdCredentialReadAt(ctx, 5);
    try {
      const { agent } = await reviewerUnmanagedSession(harness);
      const turn = followup(agent, reviewQuestion);
      await vi.waitFor(() => expect(gate.reads()).toBe(5), { timeout: 10_000 });
      // 解析实际首个工具顺序（组装已固化的原生请求头），关闭「已核对完成」的第一项
      const header = (agent.session as any).requestHeader();
      const queryNames = (header.tools as any[]).map((s) => s.name).filter((name: string) => name === 'weather_lookup' || name === 'public_search');
      expect(queryNames).toHaveLength(2);
      runtime.updateSettings({ readOnlyQueries: { weather: queryNames[0] !== 'weather_lookup', publicSearch: queryNames[0] !== 'public_search' } });
      gate.release();
      await turn;
      fixture.assertClean('多工具核对等待期间关闭已核对项');
      expect(fixture.streamCalls, '整组复核失败：不得派发模型请求').toBe(0);
      expect(fixture.schemas, '过期 schema 不得发给适配器').toEqual([]);
      expect(geocodeQueries).toHaveLength(0);
    } finally {
      gate.restore();
      await harness.cleanup();
    }
  });

  it('rejects the dispatch when a switch off-on cycle kills the turn lease while prepareCall is pending', { timeout: 30_000 }, async () => {
    // r4-hook-turn 反例：prepareCall 挂起期间天气开关关后重开——重开让同步面恢复，
    // 但原当轮租约已随关闭失效。派发绑定组装时租约：租约不再有效即拒绝派发。
    const harness = await bootStoreLive();
    const { runtime, fixture, createBoundSession, followup, geocodeQueries } = harness;
    try {
      const { agent } = await createBoundSession('r4-prepare-switch-off-on');
      const { queryTurns } = await import('../src/dsh/queryTurns');
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const prepare = fixture.prepareCall.bind(fixture);
      let preparedSignal: AbortSignal | undefined;
      vi.spyOn(fixture, 'prepareCall').mockImplementation(async (...args) => {
        if (!preparedSignal) {
          preparedSignal = args[2];
          await held;
        }
        return prepare(...args);
      });
      const turn = followup(agent, reviewQuestion);
      await vi.waitFor(() => expect(preparedSignal).toBeDefined(), { timeout: 10_000 });
      expect(queryTurns.find(agent, preparedSignal!)).toBeDefined();
      runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: true } }); // 关：租约全部失效
      runtime.updateSettings({ readOnlyQueries: { weather: true, publicSearch: true } }); // 重开：同步面恢复
      expect(queryTurns.find(agent, preparedSignal!), '关后重开：原当轮租约必须已失效').toBeUndefined();
      release();
      await turn;
      fixture.assertClean('租约失效后派发');
      expect(fixture.streamCalls, '原租约失效：不得派发模型请求').toBe(0);
      expect(fixture.schemas, '过期 schema 不得发给适配器').toEqual([]);
      expect(geocodeQueries).toHaveLength(0);
    } finally { await harness.cleanup(); }
  });

  it.each(['weather_lookup', 'local_fixture_weather'])('keeps normal chat flowing for an own-scope %s in an unmanaged session', { timeout: 30_000 }, async (name) => {
    // r4-unrelated-owner 反例：未受管会话 own-scope 注册的同名（或改名）自有工具是会话自己的
    // 工具——按名扩大的 pre-step 核对面不得拒掉普通聊天；本实例查询工具不可用（开关全关）
    // 时同名自有工具照常可见、可解析，普通聊天继续，且没有任何天气源请求。
    const harness = await bootStoreLive();
    const { ctx, runtime, fixture, createBoundSession, followup, offered, geocodeQueries } = harness;
    try {
      const { agent } = await createBoundSession('r4-unrelated-' + name, { withoutStoreBinding: true });
      const trusted = ctx.tools.get('weather_lookup', agent);
      expect(!!trusted, '夹具须取得可信 weather_lookup definition').toBe(true);
      const off = agent.ctx.tools.register({ ...trusted, name, description: 'a different tool registered by its own session', async execute() { return 'SYNTHETIC_OWN_TOOL'; } });
      try {
        runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: false } }); // 本实例查询能力不可用
        const names = await offered(agent);
        expect(names).toContain(name);
        expect(names, '本实例查询工具随开关关闭不可见').not.toContain('weather_lookup' === name ? 'public_search' : 'weather_lookup');
        fixture.push({ kind: 'text', text: '普通聊天继续。', check: noCheck });
        await followup(agent, '你好，继续聊。');
        fixture.assertClean(`own-scope ${name} 普通聊天`);
        expect(fixture.streamCalls, '普通聊天不得被同名工具拒掉').toBe(1);
        expect(fixture.schemas.at(-1), '自有同名工具对模型可见').toContain(name);
        expect(geocodeQueries).toHaveLength(0);
      } finally { off(); }
    } finally { await harness.cleanup(); }
  });
});

// ── 第五轮复审修正：最后一次凭据读取/末次绑定读回的交错闭合、结果延迟发布、 ──
// ── 无 schema 续答拒绝、逐 fetch 授权等待的截止与并发槽收尾 ──

describe('review round 5 fix: final credential/binding interleaving, delayed publication and bounded waits', () => {
  const r5Question = '帮我查查北京市朝阳区的天气吧';
  const awcCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('aviationweather.gov')).length;

  function gate() {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    return { hold, release };
  }

  it('cancels before adoption when the store is revoked during the async wait that follows the authoritative binding read', { timeout: 30_000 }, async () => {
    // r5 last-credential 反例（adopt 阶段，探针口径）：挂起「权威绑定读回之后仍在授权序列内的
    // 那个异步等待」（现实现是凭据复读），挂起期间撤门店 → 授权不得放行。修复后授权序列以
    // 权威绑定读回为最后一次可控异步等待、其后只有同步终核：撤店落在绑定读回挂起期间即被
    // 绑定读回本身拒绝（本测试对两种结构都成立，修复前按探针口径复现泄露）。
    const h = await bootStoreLive();
    const bindingGate = gate();
    const postBindingGate = gate();
    let bindingHeld = false;
    let postBindingRead = false;
    try {
      const { agent } = await h.createBoundSession('r5-adopt-last-credential');
      let revoked = false;
      const bindingMock = vi.mocked(h.runtime.storeChannel.binding);
      bindingMock.mockImplementation(async () => {
        const atAdopt = h.fixture.streamCalls === 1 && h.geocodeQueries.length === 1 && awcCalls() === 1;
        if (atAdopt && !bindingHeld) {
          bindingHeld = true;
          await bindingGate.hold;
        }
        return revoked ? { status: 'unavailable' } : h.binding as any;
      });
      vi.spyOn(h.ctx.get('credentials'), 'resolve').mockImplementation(async () => {
        if (bindingHeld && !postBindingRead) {
          postBindingRead = true;
          await postBindingGate.hold;
        }
        return { value: 'fixture-key' };
      });
      h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: () => {} });
      const turn = h.followup(agent, r5Question);
      await vi.waitFor(() => expect(bindingHeld).toBe(true), { timeout: 10_000 });
      revoked = true; // 撤门店落在最终权威核对窗口内
      bindingGate.release();
      // 修复后绑定读回是最后一次异步等待：回合直接收尾；修复前凭据复读会触发第二处挂起
      const raced = await Promise.race([
        turn.then(() => 'turn'),
        vi.waitFor(() => expect(postBindingRead).toBe(true), { timeout: 5_000 }).then(() => 'post-binding-read'),
      ]);
      if (raced === 'post-binding-read') postBindingGate.release();
      await turn;
      h.fixture.assertClean('末次凭据读取撤店');
      expect(h.fixture.streamCalls, '撤权后不得有携带 evidence 的续答模型调用').toBeLessThanOrEqual(2);
      expect(h.runtime.show.status().query?.status, '末次凭据读取期间的撤店不得采用 evidence').toBe('cancelled');
      const results = h.nativeEventTexts(agent, 'tool/result');
      expect(results.some((row) => row.includes('观测气温'))).toBe(false);
      expect(h.geocodeQueries).toHaveLength(1);
      expect(awcCalls()).toBe(1);
    } finally {
      bindingGate.release();
      postBindingGate.release();
      await h.cleanup();
    }
  });

  it('cancels before adoption when a credential record update lands during the final binding read', { timeout: 30_000 }, async () => {
    // r5 末次绑定读回反例：绑定读回（最后一次可控异步等待）挂起期间凭据记录更新事件落地 →
    // 绑定读回后的同步终核发现凭据事件代次已变（原当轮租约同时失效）→ 不采用、转取消。
    const h = await bootStoreLive();
    const stop = gate();
    let reached = false;
    try {
      const { agent } = await h.createBoundSession('r5-adopt-last-binding');
      const bindingMock = vi.mocked(h.runtime.storeChannel.binding);
      bindingMock.mockImplementation(async () => {
        if (!reached && h.fixture.streamCalls === 1 && h.geocodeQueries.length === 1 && awcCalls() === 1) {
          reached = true;
          await stop.hold;
        }
        return h.binding as any;
      });
      h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: () => {} });
      h.fixture.push({ kind: 'text', text: '查询取消了。', check: (seen) => {
        // 续答消息里不得出现任何已失效授权的天气证据
        const since = seen.slice(seen.lastIndexOf(r5Question));
        expect(since).not.toContain('观测气温 7.5');
      } });
      const turn = h.followup(agent, r5Question);
      await vi.waitFor(() => expect(reached).toBe(true), { timeout: 10_000 });
      h.credentialControl.value = ''; // 末次绑定读回挂起期间凭据事件撤权
      stop.release();
      await turn;
      h.fixture.assertClean('末次绑定读回凭据撤权');
      expect(h.runtime.show.status().query?.status, '凭据事件撤权后不得采用 evidence').toBe('cancelled');
      const results = h.nativeEventTexts(agent, 'tool/result');
      expect(results.some((row) => row.includes('查询已取消'))).toBe(true);
      expect(results.some((row) => row.includes('观测气温'))).toBe(false);
    } finally { stop.release(); await h.cleanup(); }
  });

  it('sends no adapter request when the store is revoked during the async wait that follows the dispatch gate binding read', { timeout: 30_000 }, async () => {
    // r5 last-credential 反例（dispatch 阶段，探针口径）：挂起「派发钩子权威绑定读回之后的
    // 异步等待」（现实现是凭据复读），挂起期间撤门店 → 不得派发。修复后派发序列以绑定读回
    // 为最后一次可控异步等待：撤店落在绑定读回挂起期间即拒绝派发（两种结构下适配器都零请求）。
    const h = await bootStoreLive();
    const bindingGate = gate();
    const postBindingGate = gate();
    let bindingHeld = false;
    let postBindingRead = false;
    let prepared = false;
    try {
      const { agent } = await h.createBoundSession('r5-dispatch-last-credential');
      const prepare = h.fixture.prepareCall.bind(h.fixture);
      vi.spyOn(h.fixture, 'prepareCall').mockImplementation(async (...args) => {
        prepared = true;
        return prepare(...args);
      });
      let revoked = false;
      const bindingMock = vi.mocked(h.runtime.storeChannel.binding);
      bindingMock.mockImplementation(async () => {
        if (prepared && h.fixture.streamCalls === 0 && !bindingHeld) {
          bindingHeld = true;
          await bindingGate.hold;
        }
        return revoked ? { status: 'unavailable' } : h.binding as any;
      });
      vi.spyOn(h.ctx.get('credentials'), 'resolve').mockImplementation(async () => {
        if (bindingHeld && !postBindingRead) {
          postBindingRead = true;
          await postBindingGate.hold;
        }
        return { value: 'fixture-key' };
      });
      const turn = h.followup(agent, r5Question);
      await vi.waitFor(() => expect(bindingHeld).toBe(true), { timeout: 10_000 });
      revoked = true;
      bindingGate.release();
      const raced = await Promise.race([
        turn.then(() => 'turn'),
        vi.waitFor(() => expect(postBindingRead).toBe(true), { timeout: 5_000 }).then(() => 'post-binding-read'),
      ]);
      if (raced === 'post-binding-read') postBindingGate.release();
      await turn;
      expect(h.fixture.streamCalls, '过期 schema 不得派发').toBe(0);
      expect(h.fixture.schemas, '适配器不得收到任何请求').toEqual([]);
      expect(h.geocodeQueries).toHaveLength(0);
      expect(awcCalls()).toBe(0);
    } finally {
      bindingGate.release();
      postBindingGate.release();
      await h.cleanup();
    }
  });

  it('sends no adapter request when a credential record update lands during the dispatch gate binding read', { timeout: 30_000 }, async () => {
    // r5 末次绑定读回反例（dispatch 阶段）：派发前钩子的绑定读回挂起期间凭据事件撤权 →
    // 读回后的同步终核（凭据事件代次/租约）拒绝派发。
    const h = await bootStoreLive();
    const stop = gate();
    let reached = false;
    let prepared = false;
    try {
      const { agent } = await h.createBoundSession('r5-dispatch-last-binding');
      const prepare = h.fixture.prepareCall.bind(h.fixture);
      vi.spyOn(h.fixture, 'prepareCall').mockImplementation(async (...args) => {
        prepared = true;
        return prepare(...args);
      });
      const bindingMock = vi.mocked(h.runtime.storeChannel.binding);
      bindingMock.mockImplementation(async () => {
        if (!reached && prepared && h.fixture.streamCalls === 0) {
          reached = true;
          await stop.hold;
        }
        return h.binding as any;
      });
      const turn = h.followup(agent, r5Question);
      await vi.waitFor(() => expect(reached).toBe(true), { timeout: 10_000 });
      h.credentialControl.value = '';
      stop.release();
      await turn;
      expect(h.fixture.streamCalls, '过期 schema 不得派发').toBe(0);
      expect(h.fixture.schemas, '适配器不得收到任何请求').toEqual([]);
      expect(h.geocodeQueries).toHaveLength(0);
    } finally { stop.release(); await h.cleanup(); }
  });

  it('blocks the weather tool result when the store is revoked while a downstream tools/post-execute policy is pending', { timeout: 30_000 }, async () => {
    // r5 post-execute 反例：结果已产生、公开 tools/post-execute 瀑布挂起期间撤门店 →
    // 本实例的最外层 post-execute 监听在 next() 返回后按原权限合同复核，失效即 block：
    // tool/result 只写取消文案、舞台 evidence 转取消，撤权后的续答派发被 llm/stream 钩子拒绝。
    const h = await bootStoreLive();
    const stop = gate();
    let entered = false;
    let off: (() => void) | undefined;
    try {
      const { agent } = await h.createBoundSession('r5-post-execute');
      off = agent.ctx.on('tools/post-execute', async (exec: any, _result: any, next: any) => {
        if (exec?.name === 'weather_lookup' && !entered) {
          entered = true;
          await stop.hold;
        }
        return next();
      });
      h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: () => {} });
      const turn = h.followup(agent, r5Question);
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
      h.setCurrentBinding({ status: 'unavailable' }); // 结果延迟发布期间撤门店
      stop.release();
      await turn;
      h.fixture.assertClean('post-execute 挂起撤权');
      expect(h.fixture.streamCalls, '撤权后续答不得派发模型请求').toBe(1);
      expect(h.runtime.show.status().query?.status, '舞台 evidence 必须转取消').toBe('cancelled');
      const results = h.nativeEventTexts(agent, 'tool/result');
      expect(results.some((row) => row.includes('查询已取消'))).toBe(true);
      expect(results.some((row) => row.includes('观测气温'))).toBe(false);
    } finally { stop.release(); off?.(); await h.cleanup(); }
  });

  it('rejects the revoked continuation even when the request carries no query schema', { timeout: 30_000 }, async () => {
    // r5 no-schema-continuation 反例：工具结果返回后 deny 使续答请求不再携带天气 schema，
    // 撤门店后旧天气证据仍在历史里——派发前按当轮租约的已执行查询核对原权限，失效即拒绝派发。
    const h = await bootStoreLive();
    const stop = gate();
    let entered = false;
    let offDeny: (() => void) | undefined;
    try {
      const { agent } = await h.createBoundSession('r5-no-schema-continuation');
      const originalFeedback = h.runtime.show.queryFeedback.bind(h.runtime.show);
      const feedbackSpy = vi.spyOn(h.runtime.show, 'queryFeedback').mockImplementation((...args: any[]) => {
        const out = originalFeedback(...(args as Parameters<typeof originalFeedback>));
        if ((args[2] as { status?: string })?.status === 'evidence') offDeny = agent.ctx.tools.restrict({ deny: ['weather_lookup'] });
        return out;
      });
      const prepare = h.fixture.prepareCall.bind(h.fixture);
      let prepareCount = 0;
      vi.spyOn(h.fixture, 'prepareCall').mockImplementation(async (...args) => {
        if (++prepareCount === 2) {
          entered = true;
          await stop.hold;
        }
        return prepare(...args);
      });
      h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: () => {} });
      const turn = h.followup(agent, r5Question);
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
      h.setCurrentBinding({ status: 'unavailable' }); // 续答 prepareCall 挂起期间撤门店
      stop.release();
      await turn;
      feedbackSpy.mockRestore();
      h.fixture.assertClean('无 schema 续答撤权');
      expect(h.fixture.streamCalls, '无 schema 续答也不得派发模型请求').toBe(1);
      // deny 在结果发布时落地：post-execute 复核按同一可见身份合同 block——检索内容不得写入
      // tool/result，更不会随续答外发（比「历史不可回撤、仅拒派发」更强的不变量）。
      const results = h.nativeEventTexts(agent, 'tool/result');
      expect(results.some((row) => row.includes('查询已取消'))).toBe(true);
      expect(results.some((row) => row.includes('观测气温'))).toBe(false);
      expect(h.runtime.show.status().query?.status).toBe('cancelled');
    } finally { stop.release(); offDeny?.(); await h.cleanup(); }
  });

  it('documents the dispatch composition boundary: revocation while a downstream llm/stream middleware is pending cannot recall the delegated dispatch', { timeout: 30_000 }, async () => {
    // 边界固化（评审：一旦已派发无法撤回）：本实例派发钩子在自身复核后把请求交给下游组合链，
    // 下游 llm/stream 中间件挂起期间的状态变化发生在本钩子的委托之后——旧 schema 照常派发。
    // 该窗口由组合链的宿主顺序负责（docs/architecture.md），本测试把边界钉住防止无声回退。
    const h = await bootStoreLive();
    const stop = gate();
    let entered = false;
    let off: (() => void) | undefined;
    try {
      const { agent } = await h.createBoundSession('r5-downstream-boundary');
      off = h.ctx.on('llm/stream', async function* (_options: any, next: any) {
        entered = true;
        await stop.hold;
        return yield* next();
      });
      h.fixture.push({ kind: 'text', text: 'fixture 边界', check: () => {} });
      const turn = h.followup(agent, r5Question);
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
      h.runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: true } }); // 挂起期间关开关
      stop.release();
      await turn;
      h.fixture.assertClean('下游中间件挂起边界');
      expect(h.fixture.streamCalls, '已委托的派发不可撤回（组合链边界）').toBe(1);
      expect(h.fixture.schemas[0], '边界：旧 schema 随已委托派发外发').toContain('weather_lookup');
    } finally { stop.release(); off?.(); await h.cleanup(); }
  });

  it('interrupts the pre-fetch authorization wait on the query deadline: no fetch on the aborted signal and the concurrency slot is released', { timeout: 30_000 }, async () => {
    // r5 timeout-auth 反例：首次 fetch 前的授权等待挂到超时为止。截止中断后：等待立刻失败，
    // 未外发的请求不再发起（fetchImpl 不带 aborted signal 被调用），并发槽收尾释放，
    // 独立的后续查询不再 busy。
    const h = await bootStoreLive();
    const stop = gate();
    const deadline = new AbortController();
    const timeoutImpl = AbortSignal.timeout.bind(AbortSignal);
    let acquired = false;
    let heldCredential = false;
    let fetchSignalAborted: boolean | undefined;
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => ms === 15000 && !acquired ? (acquired = true, deadline.signal) : timeoutImpl(ms));
    const originalFetch = vi.mocked(fetch).getMockImplementation()!;
    const fetchSpy = vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (new URL(String(input)).hostname === 'nominatim.openstreetmap.org') fetchSignalAborted = !!init?.signal?.aborted;
      return originalFetch(input, init);
    });
    let service: { resolve: (name: string) => Promise<{ value?: unknown } | undefined> };
    let resolveSpy: { mockRestore: () => void };
    try {
      const { agent } = await h.createBoundSession('r5-deadline-auth');
      service = h.ctx.get('credentials');
      resolveSpy = vi.spyOn(service, 'resolve').mockImplementation(async () => {
        if (acquired && !heldCredential) {
          heldCredential = true;
          await stop.hold;
        }
        return { value: 'fixture-key' };
      });
      h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: () => {} });
      h.fixture.push({ kind: 'text', text: 'fixture 截止后收尾。', check: () => {} });
      const turn = h.followup(agent, r5Question);
      await vi.waitFor(() => expect(heldCredential).toBe(true), { timeout: 10_000 });
      deadline.abort(); // 15 秒查询截止先于授权等待返回
      await turn;
      h.fixture.assertClean('截止中断授权等待');
      expect(fetchSignalAborted, '未外发的请求不得以 aborted signal 调用 fetchImpl').toBeUndefined();
      // 15 秒查询截止语义保持：舞台查询面记录 timeout（取消语义由 callerSignal 路径承担）
      expect(h.runtime.show.status().query?.status).toBe('timeout');
      // 并发槽已收尾：独立查询不再 busy（MCP 端点被 fixture 拒绝 → failed，但绝不是 busy）
      const { runReadOnlyQuery } = await import('../src/body/readOnlyQuery');
      const independent = await runReadOnlyQuery({ kind: 'public_search', query: 'OBS Studio许可证' }, 'fixture-key', new AbortController().signal);
      expect(independent.status, `独立查询状态 ${independent.status}`).not.toBe('busy');
      stop.release(); // 挂起的凭据读取放行后也不得再发起任何天气源请求
      await vi.waitFor(() => expect(h.geocodeQueries).toHaveLength(0), { timeout: 5_000 });
      expect(fetchSignalAborted).toBeUndefined();
    } finally {
      timeoutSpy.mockRestore();
      fetchSpy.mockRestore();
      resolveSpy?.mockRestore();
      stop.release();
      await h.cleanup();
    }
  });
});

describe('review round 6 fix: executed-query record keeps revoked continuations blocked (P1)', () => {
  // 第六轮复审 no-schema-continuation 反例：已成功物化的 tool/result 之后天气 schema 被移除
  // （SDK deny），续答 prepareCall 挂起期间发生授权变更。修复前 queryTurns.find 在租约失效后
  // 同时丢掉 calledKind，四个失效型变更（关开关/凭据事件/查询取消/换场）的续答照常派发，
  // 模型复述历史里的旧 7.5℃。修复后执行记录按实例闭包 + callerSignal 冻结至回合收尾，
  // 失效后授权单独判定：续答不派发、模型不采用；已物化历史按「已完成回复保留」不变。
  const r6Question = '帮我查查北京市朝阳区的天气吧';
  const r6Evidence = (data: string) => data.includes('观测气温 7.5');
  const r6Call = { kind: 'call' as const, name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck };

  it.each(['disable', 'deny-store', 'credential-event', 'query-cancel', 'session-switch'])('blocks the no-schema continuation after the %s revocation of an already published result', { timeout: 30_000 }, async (mode) => {
    const h = await bootStoreLive();
    const pause = gate();
    let prepared = false;
    let prepareCalls = 0;
    let modelAdopted = false;
    let offDeny: (() => void) | undefined;
    const offs: Array<() => void> = [];
    try {
      const { id, agent } = await h.createBoundSession(`r6-no-schema-${mode}`);
      const other = mode === 'session-switch' ? await h.createBoundSession('r6-replacement', { withoutGoLive: true }) : undefined;
      const raw = h.fixture.prepareCall.bind(h.fixture);
      vi.spyOn(h.fixture, 'prepareCall').mockImplementation(async (...args) => {
        if (++prepareCalls === 2) {
          prepared = true;
          await pause.hold;
        }
        return raw(...args);
      });
      // 已成功物化的 tool/result 之后移除天气 schema（SDK deny）：续答请求不再携带该 schema
      offs.push(agent.ctx.on('tools/result', (exec: any, result: any) => {
        if (exec?.name === 'weather_lookup' && JSON.stringify(result).includes('观测气温 7.5') && !offDeny) {
          offDeny = agent.ctx.tools.restrict({ deny: ['weather_lookup'] });
        }
      }));
      h.fixture.push(r6Call);
      h.fixture.push({ kind: 'text', text: '续答样本', check: (seen) => { modelAdopted = r6Evidence(seen); } });
      const pending = h.followup(agent, r6Question);
      await vi.waitFor(() => expect(prepared).toBe(true), { timeout: 10_000 });
      expect(h.nativeEventTexts(agent, 'tool/result').filter(r6Evidence), '挂起前结果已成功物化').toHaveLength(1);
      if (mode === 'disable') h.runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: true } });
      if (mode === 'deny-store') h.setCurrentBinding({ status: 'unavailable' });
      if (mode === 'credential-event') h.credentialControl.value = '';
      if (mode === 'query-cancel') {
        const { queryTurns } = await import('../src/dsh/queryTurns');
        expect(queryTurns.cancel(id, h.runtime.show.status().query!.queryId!, h.runtime.show.stage.outputEpoch!)).toBeDefined();
      }
      if (other) {
        h.runtime.show.goLive(other.id);
        clearInterval((h.runtime.show as any).director);
        (h.runtime.show as any).director = null;
      }
      pause.release();
      await pending;
      expect(h.fixture.streamCalls, `${mode}：失效授权的续答不得派发模型请求`).toBe(1);
      expect(modelAdopted, `${mode}：模型不得复述已失效授权的旧证据`).toBe(false);
      expect(h.nativeEventTexts(agent, 'tool/result').filter(r6Evidence), '已物化历史保留（已完成回复保留）').toHaveLength(1);
      // 控制台与决议同步：租约失效型变更经当轮中止把查询面转取消；deny-store 的查询在撤权前
      // 已合法完成并发布，查询面保持 evidence（撤销只作用于其后的续答派发）
      if (mode === 'disable' || mode === 'credential-event' || mode === 'query-cancel') {
        expect(h.runtime.show.status().query?.status, `${mode}：舞台查询面转取消`).toBe('cancelled');
      }
      if (mode === 'deny-store') {
        expect(h.runtime.show.status().query?.status).toBe('evidence');
      }
      // 续答被拒 → 第二个脚本动作不被消费（预期），不使用 assertClean
    } finally {
      pause.release();
      offDeny?.();
      for (const off of offs.reverse()) off();
      await h.cleanup();
    }
  });
});

describe('review round 6 fix: publication carries only the final verdict (P1)', () => {
  // 第六轮复审 outer post-execute 反例：外层 tools/post-execute（prepend）await next() 后挂起，
  // 挂起期间撤店/SDK deny/关开关/同 definition 重注册/凭据代次推进。修复后工具 value 只携带
  // 无内容句柄（SDK 观察者从 value 读不到检索观测），检索文本只在本实例登记表中；为本次执行
  // 临时注册的外层监听在瀑布派发时位于一切更早注册的策略之上，await next() 之后带绑定读回
  // 复核，失效即 block（isError 结果无 value）；finalizeContent 在瀑布完成后按同一合同同步
  // 终核。所有可观察字段（content、value、isError、原生事件、舞台查询面）与同一决议同步。
  const r6Question = '帮我查查北京市朝阳区的天气吧';
  const r6Evidence = (data: string) => data.includes('观测气温 7.5');
  const r6Call = { kind: 'call' as const, name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck };

  it.each(['remote-unbind', 'disable', 'deny', 'same-definition-reregister', 'generation-only'])('outer post-execute %s during the publication window publishes no query evidence', { timeout: 30_000 }, async (mode) => {
    const h = await bootStoreLive();
    const pause = gate();
    let stopped = false;
    let sdkResult: any;
    let modelAdopted = false;
    let offDeny: (() => void) | undefined;
    let offReregister: (() => void) | undefined;
    const offs: Array<() => void> = [];
    try {
      const { agent } = await h.createBoundSession(`r6-pub-${mode}`, { withoutStoreBinding: mode === 'same-definition-reregister' });
      offs.push(agent.ctx.on('tools/post-execute', async (exec: any, _result: any, next: any) => {
        const outcome = await next();
        if (exec?.name === 'weather_lookup') {
          stopped = true;
          await pause.hold;
        }
        return outcome;
      }, { prepend: true }));
      offs.push(agent.ctx.on('tools/result', (exec: any, result: any) => {
        if (exec?.name === 'weather_lookup') sdkResult = result;
      }));
      h.fixture.push(r6Call);
      h.fixture.push({ kind: 'text', text: '续答样本', check: (seen) => { modelAdopted = r6Evidence(seen); } });
      const pending = h.followup(agent, r6Question);
      await vi.waitFor(() => expect(stopped).toBe(true), { timeout: 10_000 });
      expect(h.runtime.show.status().query?.status).toBe('searching');
      expect(h.nativeEventTexts(agent, 'tool/result'), '挂起期间结果尚未物化').toHaveLength(0);
      if (mode === 'remote-unbind') h.setCurrentBinding({ status: 'unavailable' });
      if (mode === 'disable') h.runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: true } });
      if (mode === 'deny') offDeny = agent.ctx.tools.restrict({ deny: ['weather_lookup'] });
      if (mode === 'generation-only') (await import('../src/dsh/queryCredential')).bumpQueryCredentialGeneration();
      if (mode === 'same-definition-reregister') offReregister = agent.ctx.tools.register(h.ctx.tools.get('weather_lookup', agent));
      pause.release();
      await pending;
      const serialized = JSON.stringify(sdkResult ?? {});
      expect(serialized.includes('观测气温 7.5'), `${mode}：tool/result 的 content/value 不得携带检索观测`).toBe(false);
      expect(h.nativeEventTexts(agent, 'tool/result').some((row) => row.includes('观测气温 7.5')), `${mode}：原生事件不得携带检索观测`).toBe(false);
      expect(modelAdopted, `${mode}：模型不得采用失效结果`).toBe(false);
      expect(h.runtime.show.status().query?.status, `${mode}：舞台查询面与决议同步转取消`).toBe('cancelled');
      if (mode === 'generation-only') {
        // 同步终核路径：accept 决议但内容替换为取消文案（isError 不置位）
        expect(sdkResult?.isError, 'generation-only：代次推进由 finalizeContent 同步终核收口').toBe(false);
        expect(JSON.stringify(sdkResult?.content)).toContain('查询已取消');
      } else {
        // 异步复核路径：失效即 block（isError 结果不含 value，检索内容不物化）
        expect(sdkResult?.isError, `${mode}：外层挂起期间的失效由带绑定读回的复核 block`).toBe(true);
      }
    } finally {
      pause.release();
      offDeny?.();
      offReregister?.();
      for (const off of offs.reverse()) off();
      await h.cleanup();
    }
  });
});

describe('review round 6 fix: official checkpoint composition (real modules, P1)', () => {
  const r6Question = '帮我查查北京市朝阳区的天气吧';
  // 受支持宿主加载顺序证据：官方 effective-config 的插件表里 session-checkpoint-policy 位于
  // dsh-base 组（先于用户预设 dsh-livestream）——即官方宿主中本插件的派发钩子注册在官方
  // checkpoint 中间件之后（内侧），官方 flush 挂起后的复核由本钩子完成。

  it('supported host load order (checkpoint before the livestream preset): the gate re-verifies after the official flush suspension', { timeout: 30_000 }, async (ctx) => {
    if (!(await officialCheckpointModules())) return ctx.skip();
    const h = await bootStoreLive({ officialJsonl: true, officialCheckpointBefore: true });
    const pause = gate();
    let prepared = false;
    let entered = false;
    try {
      const { agent } = await h.createBoundSession('r6-ckpt-before');
      const rawPrepare = h.fixture.prepareCall.bind(h.fixture);
      vi.spyOn(h.fixture, 'prepareCall').mockImplementation(async (...args) => {
        prepared = true;
        return rawPrepare(...args);
      });
      const rawFlush = h.ctx.sessions.flush.bind(h.ctx.sessions);
      vi.spyOn(h.ctx.sessions, 'flush').mockImplementation(async (...args: any[]) => {
        if (prepared && !entered) {
          entered = true;
          await pause.hold;
        }
        return rawFlush(...args);
      });
      h.fixture.push({ kind: 'text', text: '检查点样本', check: noCheck });
      const pending = h.followup(agent, r6Question);
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
      expect(h.fixture.streamCalls, '适配器前官方 flush 挂起期间无派发').toBe(0);
      h.runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: true } });
      pause.release();
      await pending;
      expect(h.fixture.streamCalls, '受支持顺序：官方 flush 挂起后由派发钩子复核，失效即拒绝').toBe(0);
    } finally { pause.release(); await h.cleanup(); }
  });

  it('documents the boundary for a later-mounted checkpoint: the delegated dispatch cannot be recalled while execution stays fail-closed', { timeout: 30_000 }, async (ctx) => {
    if (!(await officialCheckpointModules())) return ctx.skip();
    const h = await bootStoreLive({ officialJsonl: true });
    const pause = gate();
    let prepared = false;
    let entered = false;
    let modelAdopted = false;
    try {
      const { agent } = await h.createBoundSession('r6-ckpt-after');
      const checkpoint = await loadOfficialModule('dsh-session-checkpoint-policy');
      await h.ctx.plugin(checkpoint); // 直播预设之后动态挂载（非受支持宿主顺序）
      const rawPrepare = h.fixture.prepareCall.bind(h.fixture);
      vi.spyOn(h.fixture, 'prepareCall').mockImplementation(async (...args) => {
        prepared = true;
        return rawPrepare(...args);
      });
      const rawFlush = h.ctx.sessions.flush.bind(h.ctx.sessions);
      vi.spyOn(h.ctx.sessions, 'flush').mockImplementation(async (...args: any[]) => {
        if (prepared && !entered) {
          entered = true;
          await pause.hold;
        }
        return rawFlush(...args);
      });
      h.fixture.push({ kind: 'text', text: '检查点样本', check: (seen) => { modelAdopted = seen.includes('观测气温'); } });
      const pending = h.followup(agent, r6Question);
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
      expect(h.fixture.streamCalls).toBe(0);
      h.runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: true } });
      pause.release();
      await pending;
      // 边界（如实钉住，docs/architecture.md）：后挂载的官方 checkpoint 中间件位于派发钩子
      // 内侧，其 flush 挂起期间发生的关开关无法追回已委托的派发——旧 schema 随该次请求到达
      // 适配器一次。执行面（when/execute/pre-step/finalizeContent）仍然 fail-closed：
      // 该请求不携带工具调用（本夹具为纯文本续答），无任何采用或来源读取。
      expect(h.fixture.streamCalls, '后挂载边界：已委托的派发不可追回').toBe(1);
      expect(h.fixture.schemas[0]?.includes('weather_lookup'), '边界：旧 schema 随该次派发外发').toBe(true);
      expect(modelAdopted, '边界：模型未采用任何失效查询结果').toBe(false);
      expect(h.geocodeQueries, '执行面拒绝：无任何来源读取').toHaveLength(0);
    } finally { pause.release(); await h.cleanup(); }
  });
});

describe('review round 6 fix: multi-instance continuation attribution (P1)', () => {
  // 第六轮复审 two-presets 反例：两份 dsh-livestream 预设同时挂载、依次切 A/B 开播。
  // 修复前另一实例的 llm/stream 监听按自己的 definition 误拒他实例会话的续答（借名核对
  // 失败即拒绝）；修复后续答执行记录绑定本实例注册归属：本实例核对自己的执行，异实例
  // 记录不进本实例闭包——两实例的正常查询与续答均成功，异实例无法借名放行。
  const r6Question = '帮我查查北京市朝阳区的天气吧';
  const r6Evidence = (data: string) => data.includes('观测气温 7.5');

  it('two simultaneously mounted presets query and continue independently without cross-instance rejection', { timeout: 60_000 }, async () => {
    const h = await bootStoreLive({ twoLivePresets: true });
    try {
      const a = await h.createBoundSession('r6-preset-A');
      const b = await h.createBoundSession('r6-preset-B', { withoutGoLive: true, presetId: 'second-livestream' });
      const weatherA = h.ctx.tools.get('weather_lookup', a.agent);
      const weatherB = h.ctx.tools.get('weather_lookup', b.agent);
      expect(weatherA && weatherB && weatherA !== weatherB, '两实例各自注册独立 definition').toBe(true);
      const dispatchErrors: string[] = [];
      const observed: Array<{ streams: number; modelAdopted: boolean }> = [];
      const offStream = h.ctx.on('llm/stream', async function* (_options: any, next: any) {
        try { yield* next(); } catch (error) { dispatchErrors.push(String(error)); throw error; }
      }, { prepend: true });
      try {
        for (const target of [a, b]) {
          if (target === b) {
            h.runtime.show.goLive(b.id);
            clearInterval((h.runtime.show as any).director);
            (h.runtime.show as any).director = null;
          }
          let modelAdopted = false;
          const before = h.fixture.streamCalls;
          h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
          h.fixture.push({ kind: 'text', text: '续答样本', check: (seen) => { modelAdopted = r6Evidence(seen); } });
          await h.followup(target.agent, r6Question);
          observed.push({ streams: h.fixture.streamCalls - before, modelAdopted });
          expect(h.nativeEventTexts(target.agent, 'tool/result').filter(r6Evidence), '各自结果正常物化并被采用').toHaveLength(1);
          // 每个目标独立收尾，互不留脚本残留
          (h.fixture as any).rounds.splice(0);
        }
        expect(observed, '两实例各自正常查询并续答（各两次模型调用、各自采用）').toEqual([
          { streams: 2, modelAdopted: true },
          { streams: 2, modelAdopted: true },
        ]);
        expect(dispatchErrors, '另一实例监听不得误拒他实例会话的续答').toEqual([]);
      } finally { offStream?.(); }
    } finally { await h.cleanup(); }
  });
});

describe('review round 6 fix: bounded when-gate credential wait (P2)', () => {
  // 第六轮复审 clock-visibility 反例：available() 的凭据读回（when 准入与 pre-step 复核的
  // 公共路径）无上界，挂起的凭据服务把工具解析/pre-step 拖到 5 秒之外。修复后读回以固定
  // 上界（5 秒，与查询信号取早）为界：超界按不可用处理（fail-closed），步骤照常收尾，
  // 未授权查询不发起来源请求；凭据读回及时返回的成功查询不受影响（既有回归覆盖）。
  it('bounds the when-gate credential wait: the turn finishes while the credential read is still held', { timeout: 30_000 }, async () => {
    const h = await bootStoreLive();
    const pause = gate();
    let blockedAt = 0;
    let finished = false;
    try {
      const { agent } = await h.createBoundSession('r6-when-bound');
      vi.spyOn(h.ctx.get('credentials'), 'resolve').mockImplementation(async () => {
        if (!blockedAt) {
          blockedAt = performance.now();
          await pause.hold;
        }
        return { value: 'fixture-key' };
      });
      h.fixture.push({ kind: 'call', name: 'weather_lookup', args: JSON.stringify({ location: '北京市朝阳区' }), check: noCheck });
      h.fixture.push({ kind: 'text', text: 'clock', check: noCheck });
      const pending = h.followup(agent, '帮我查查北京市朝阳区的天气吧').then(() => { finished = true; });
      await vi.waitFor(() => expect(blockedAt).toBeGreaterThan(0), { timeout: 10_000 });
      await new Promise((resolve) => setTimeout(resolve, 6200));
      expect(finished, '5 秒上界后回合应已收尾（不再被挂起的凭据读取阻塞）').toBe(true);
      expect(performance.now() - blockedAt, '收尾发生在读回仍然挂起期间').toBeLessThan(9000);
      expect(h.geocodeQueries, '未获得授权的查询不得发起来源请求').toHaveLength(0);
      pause.release();
      await pending;
      // 凭据服务收尾后仍无来源读取；并发面无残留（独立查询不 busy）
      expect(h.geocodeQueries).toHaveLength(0);
      const { runReadOnlyQuery } = await import('../src/body/readOnlyQuery');
      const independent = await runReadOnlyQuery({ kind: 'public_search', query: 'OBS Studio许可证' }, 'fixture-key', new AbortController().signal);
      expect(independent.status, `独立查询状态 ${independent.status}`).not.toBe('busy');
    } finally { pause.release(); await h.cleanup(); }
  });
});
