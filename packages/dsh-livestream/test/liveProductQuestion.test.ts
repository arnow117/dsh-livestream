import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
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
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry';
import AgentPreset from '@deepseek-ai/dsh-agent-preset';
import * as Persona from '@deepseek-ai/dsh-persona';
import { guidanceDestinations } from '../src/dsh/routeAttribution';

// FR-04 / AC-05「歧义先澄清」红绿回归：真实 Harness SDK（0.2.2-rc.1）工具入口。
// 海蓝杯（蓝蓝杯，350mL）与霞红杯（红红杯，520mL）共用别名「随行杯」；当前讲解商品是霞红杯。
// 问「随行杯多少毫升？」时，模型即使直呼 get_live_product（含目录中任一 id），也必须先拿到
// 「先澄清是哪一款」的可区分候选（名称+别名），不得拿到任何一款的容量事实。

const CLARIFY_MARKER = '澄清是哪一款';

it('extracts the destination of a location question', () => {
  expect(guidanceDestinations([{ text: '请问前台在哪里，讲个笑话？' }])).toEqual(['前台']);
});

type RoundAction =
  | { kind: 'call'; name: string; args: string; check: (seen: string) => void; draft?: string }
  | { kind: 'text'; text: string; finish?: 'stop' | 'max-tokens'; chunks?: string[]; check: (seen: string) => void };

interface CheckFailure { label: string; error: unknown }

/**
 * 脚本化模型：每轮消费一个动作，对模型可见消息的断言**记录而不抛出**——
 * 在 stream 内抛错会触发 SDK 的模型重试并打乱回合对齐；所有失败在每回合末尾集中断言。
 */
class ScriptedFixture extends LlmAdapter {
  readonly rounds: RoundAction[] = [];
  readonly failures: CheckFailure[] = [];
  streamCalls = 0;
  push(action: RoundAction): void { (this.rounds as Array<RoundAction>).push(action); }
  private record(label: string, error: unknown): void { this.failures.push({ label, error }); }
  assertClean(stage: string): void {
    const detail = this.failures.map((f) => `${f.label}: ${f.error instanceof Error ? f.error.message : String(f.error)}`).join('；');
    expect(this.failures, `${stage} 的脚本断言失败 → ${detail}`).toEqual([]);
  }
  async *stream(options: { messages: readonly unknown[] }): AsyncGenerator<any> {
    this.streamCalls += 1;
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
    const block = action.kind === 'call'
      ? { type: 'tool-call', id: randomUUID(), name: action.name, arguments: action.args }
      : { type: 'text', text: action.text };
    if (action.kind === 'call' && action.draft) {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: action.draft } };
    }
    if (action.kind === 'text' && action.chunks) {
      for (const [index, text] of action.chunks.entries()) {
        yield { type: 'block-start', index, blockType: 'text' };
        yield { type: 'block-end', index, block: { type: 'text', text } };
      }
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }
    const index = action.kind === 'call' && action.draft ? 1 : 0;
    yield { type: 'block-start', index, blockType: block.type };
    yield { type: 'block-end', index, block };
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    yield { type: 'finish', reason: { kind: action.kind === 'call' ? 'tool-calls' : action.finish ?? 'stop' } };
  }
}

const noCheck = () => {};

/** 断言用清洗：去掉 UUID 与长数字串（时间戳等），避免十六进制/毫秒数撞上容量数字子串。 */
const scrub = (value: string): string => value
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '·')
  .replace(/\d{10,}/g, '§');

const CUPS = [
  { id: 'cup-blue', name: '海蓝杯', aliases: ['蓝蓝杯', '随行杯'], details: '海蓝杯是350毫升的小容量随行杯，蓝色杯身，食品级材质。' },
  { id: 'cup-red', name: '霞红杯', aliases: ['红红杯', '随行杯'], details: '霞红杯是520毫升的大容量随行杯，红色杯身，食品级材质。' },
];

/** 断言「这一轮」之后模型没有拿到任何容量数字，且拿到了澄清候选。 */
function expectClarified(seen: string, question: string): void {
  const at = seen.indexOf(question);
  expect(at, `模型可见消息里没有找到本轮提问「${question}」`).toBeGreaterThan(-1);
  const since = seen.slice(at);
  expect(since).toContain(CLARIFY_MARKER);
  expect(since).toContain('海蓝杯');
  expect(since).toContain('霞红杯');
  expect(since).toContain('蓝蓝杯');
  expect(since).toContain('红红杯');
  expect(since, '澄清前模型拿到了 350 容量事实').not.toContain('350');
  expect(since, '澄清前模型拿到了 520 容量事实').not.toContain('520');
}

interface LiveHarness {
  ctx: InstanceType<typeof Context>;
  runtime: typeof import('../src/dsh/runtime');
  fixture: ScriptedFixture;
  dispose: () => Promise<void>;
}

async function bootDouyinLive(): Promise<LiveHarness> {
  vi.resetModules();
  const previous = { ...process.env };
  const dir = await mkdtemp(join(tmpdir(), 'live-product-'));
  await mkdir(join(dir, 'dsh-livestream'), { recursive: true });
  await writeFile(join(dir, 'dsh-livestream', 'settings.json'), JSON.stringify({ stagePort: 0 }));
  process.env.DSH_HOME = dir;
  delete process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL;
  process.env.GLM_CODING_PLAN_API_KEY = 'fake-key';
  const ctx = new Context();
  let runtime: typeof import('../src/dsh/runtime') | undefined;
  const cleanup = async () => {
    runtime?.show.dispose();
    await ctx.fiber.dispose().catch(() => {});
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
    await ctx.plugin(AgentPresets, { default: 'dsh-livestream-douyin' });
    runtime = await import('../src/dsh/runtime');
    const actualAgent = await import('../src/dsh/agent');
    ctx.loader.builtins.livestreamAgent = actualAgent;
    const patch = parse(await readFile('cordis.patch.yml', 'utf8')) as Array<{ insert: any[] }>;
    const actual = patch.flatMap((item) => item.insert ?? []).find((item) => item.config?.id === 'dsh-livestream-douyin');
    expect(actual).toBeDefined();
    const config = structuredClone(actual.config);
    for (const row of config.plugins) {
      if (row.name === '@deepseek-ai/dsh-persona') row.name = 'cordis:persona';
      if (row.name === 'dsh-livestream/agent') row.name = 'cordis:livestreamAgent';
    }
    await ctx.plugin(AgentPreset, config);
    const fixture = new ScriptedFixture();
    ctx.llm.registerAdapter(['fixture'], fixture);
    return { ctx, runtime, fixture, dispose: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

interface LiveAgent {
  whenIdle: () => Promise<void>;
  followup: (text: string) => Promise<void>;
}

async function mountLiveAgent(harness: LiveHarness, label: string): Promise<LiveAgent> {
  const handle = await harness.ctx.agents.create({
    sessionId: SessionId(`product-live-${label}-${randomUUID()}`),
    agentOptions: { provider: 'fixture', model: 'fixture' },
    setup: async (scope: any) => { await harness.ctx.agentPresets.mount(scope, 'dsh-livestream-douyin'); },
  });
  harness.runtime!.updateSettings({ livePlatform: 'douyin', readOnlyQueries: { weather: true, publicSearch: true } });
  harness.runtime!.show.setPlatform('douyin');
  harness.runtime!.show.goLive(handle.agent.session.id);
  const products = harness.runtime!.operations.view().products;
  if (!products.items.length) {
    harness.runtime!.operations.save({ domain: 'products', expectedRevision: products.revision, items: CUPS });
  }
  harness.runtime!.setActiveOperations({
    sessionId: handle.agent.session.id,
    script: { revision: 1, text: '本场话术：亲切自然，先澄清再报数。' },
    productId: 'cup-red',
  });
  return {
    whenIdle: () => handle.agent.whenIdle(),
    followup: async (text: string) => {
      const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] });
      try {
        await handle.agent.followup(message);
        await handle.agent.whenIdle();
      } catch (error) {
        throw new Error(`followup(${text}) 失败（streamCalls=${harness.fixture.streamCalls}, failures=${harness.fixture.failures.length}）: ${String(error)}`);
      }
    },
  };
}

describe('live product question clarification (real SDK tool entry)', () => {
  it('answers each pure guidance question in its native turn without sending the projection to the model', { timeout: 30_000 }, async () => {
    const harness = await bootDouyinLive();
    const { ctx, runtime, fixture } = harness;
    const binding = { status: 'bound' as const, endpointId: 'live-a', channel: 'live' as const, storeId: 'store-a', bindingId: 'binding-a', bindingRevision: 1, skillBundleVersion: '1.0.0' as const };
    let value: string | null = '接待台在入口右侧。';
    const greeting = vi.spyOn(runtime.storeChannel, 'greeting').mockImplementation(async () => ({ status: 'ok', storeName: '门店 A', publicGuidance: value }));
    const skills = ['store-greeting', 'store-sales-guide'].map((id) => ({ id, version: '1.0.0', sha256: 'a'.repeat(64), body: '固定岗位' }));
    let authorized = true;
    const spies = [greeting, vi.spyOn(runtime.storeChannel, 'binding').mockImplementation(async () => authorized ? binding : { status: 'unavailable' }),
      vi.spyOn(runtime.storeChannel, 'catalog').mockResolvedValue({ catalogRevision: 1, items: [
        { productId: 'p', skuId: 'sku-2l', name: '2 升装', aliases: ['大瓶', '牛奶'], priceFen: 4500, onSale: true, availableQuantity: 8, publicNote: null },
        { productId: 'q', skuId: 'sku-milk', name: '1 升鲜奶', aliases: ['小瓶', '牛奶'], priceFen: 2500, onSale: true, availableQuantity: null, publicNote: null },
        { productId: 'r', skuId: 'sku-third', name: '3 升酸奶', aliases: [], priceFen: 5600, onSale: true, availableQuantity: 4, publicNote: null },
      ] }),
      vi.spyOn(runtime.storeChannel, 'skills').mockResolvedValue(skills),
      vi.spyOn(runtime.storeSessionControl, 'isLightActive').mockReturnValue(true),
      vi.spyOn(runtime.storeSessionControl, 'isActive').mockReturnValue(true),
      vi.spyOn(runtime.storeSessionControl, 'assertOpen').mockImplementation(() => {}),
      vi.spyOn(runtime.storeSessionControl, 'admit').mockImplementation(async (_id, _binding, _message, _epoch, _generation, current, commit) => { if (!current()) throw new Error('rejected'); await commit(); })];
    try {
      const sessions = await import('../src/dsh/sessionContext');
      const id = `guidance-${randomUUID()}`;
      const record = { schemaVersion: 1 as const, revision: 1, config: { enabled: true, cwd: '', skillSources: [], readRoots: [] }, bindings: { cwd: null, skills: [], roots: [] } };
      const prepared = await sessions.prepareSnapshot(record, id, 'douyin', 'dsh-livestream-douyin');
      if (!prepared.ok) throw new Error(prepared.error);
      prepared.snapshot.storeBinding = binding;
      expect(sessions.writeSnapshot(prepared.snapshot).ok).toBe(true);
      const frames: unknown[] = [];
      ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        if (agent.session.id === id) frames.push(frame);
      });
      const handle = await ctx.agents.create({ sessionId: SessionId(id), agentOptions: { provider: 'fixture', model: 'fixture' },
        setup: async (scope: any) => { await ctx.agentPresets.mount(scope, 'dsh-livestream-douyin'); } });
      runtime.updateSettings({ livePlatform: 'douyin' }); runtime.show.setPlatform('douyin');
      runtime.setActiveOperations({ sessionId: id, script: { revision: 1, text: '依照事实回答。' }, productId: 'sku-2l' });
      fixture.push({ kind: 'text', text: '欢迎', check: noCheck }); runtime.show.goLive(id);
      const deadline = Date.now() + 10_000;
      while (fixture.rounds.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      await handle.agent.whenIdle();
      const streams = fixture.streamCalls;
      for (const [question, expected] of [
        ['接待台在哪里？', '接待台在入口右侧。'],
        ['请问怎么从地铁站到店？', '接待台在入口右侧。'],
        ['请问怎么从地铁站到店？', null],
        ['请问从地铁站怎么坐公交到店？', null],
        ['请问从地铁站怎么坐公交到店？', '接待台在二楼东侧。'],
        ['接待台在哪里？', '接待台在二楼东侧。'],
      ] as const) {
        value = expected;
        const start = handle.agent.session.seq;
        await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: question }] }));
        await handle.agent.whenIdle();
        const events = handle.agent.session.snapshotEvents(start) as any[];
        const texts = events.filter((event) => event.type === 'assistant/message').flatMap((event) => event.data.message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text));
        expect(texts).toEqual([expected ?? '暂时没有可确认的路线，请联系店员协助。']);
        expect(JSON.stringify(events.filter((event) => event.type === 'user/message' || event.type === 'tool/result'))).not.toContain(expected ?? '接待台在入口右侧。');
      }
      expect(greeting).toHaveBeenCalledTimes(6);
      expect(fixture.streamCalls).toBe(streams);
      let mixedNumber = 0;
      const ask = async (question: string, calls: Array<[string, string]>, reply: string, evidence?: string, expected = reply, finish: 'stop' | 'max-tokens' = 'stop') => {
        value = `当轮路线标记${++mixedNumber}。`;
        const currentRoute = value;
        const start = handle.agent.session.seq;
        const check = (seen: string) => { expect(seen).toContain(question); expect(seen).not.toContain(currentRoute); };
        for (const [name, args] of calls) fixture.push({ kind: 'call', name, args, check });
        fixture.push({ kind: 'text', text: reply, finish, check: (seen) => { check(seen); if (evidence) expect(seen).toContain(evidence); } });
        await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: question }] }));
        await handle.agent.whenIdle();
        const events = handle.agent.session.snapshotEvents(start) as any[];
        const texts = events.filter((event) => event.type === 'assistant/message').flatMap((event) => event.data.message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text));
        expect(texts).toEqual([`${currentRoute}${expected}`]);
        return events.filter((event) => event.type === 'tool/call').map((event) => event.data.name);
      };
      const skill: [string, string] = ['load_livestream_skill', JSON.stringify({ name: 'store-sales-guide' })];
      const list: [string, string] = ['list_live_products', '{}'];
      const detail = (id: string): [string, string] => ['get_live_product', JSON.stringify({ id })];
      const calls = await ask('接待台在哪里，2 升装多少钱？', [skill, list, detail('sku-2l')], '2 升装售价 45 元。');
      expect(calls).toEqual(['load_livestream_skill', 'load_livestream_skill', 'list_live_products', 'get_live_product']);
      await ask('接待台在哪里？请问店里 2 升装牛奶的价格怎么样？', [skill, list, detail('sku-2l')], '2 升装售价 45 元。');
      await ask('接待台在哪里，比较一下 2 升装和 1 升鲜奶的价格？', [skill, list, detail('sku-2l'), detail('sku-milk')], '2 升装售价 45 元。1 升鲜奶售价 25 元。');
      await ask('接待台在哪里，比较 2 升装、1 升鲜奶和 3 升酸奶的价格？', [skill, list, detail('sku-2l'), detail('sku-milk'), detail('sku-third')], '三款分别是 45 元、25 元和 56 元。', '5600');
      await ask('接待台在哪里，牛奶多少钱？', [skill, list, detail('sku-2l')], '请问您想了解哪一款牛奶？', '先向观众澄清');
      await ask('接待台在哪里，讲个笑话？', [], '笑话：小猫开店只收鱼干。');
      await ask('接待台在哪里，顺便讲个段子？', [], '企鹅开银行，奖金换成了冰块。');
      await ask('接待台在哪里，2 升装多少钱？', [], '2 升装售价 45 元。', undefined, '其他问题请单独再问。');
      await ask('接待台在哪里，2 升装多少钱？', [skill, list, detail('sku-2l')], '2 升装售价 46 元。', '4500', '其他问题请单独再问。');
      await ask('接待台在哪里，2 升装多少钱？', [skill, list, detail('sku-2l')], '2 升装售价 45 元。', '4500', '其他问题请单独再问。', 'max-tokens');
      const replaceProductContent = handle.agent.ctx.on('tools/post-execute', async (exec: any, _result: any, next: any) => {
        const decision = await next();
        return exec.name === 'get_live_product' && decision.kind === 'accept'
          ? { kind: 'accept', content: [{ type: 'text', text: '商品信息已遮蔽。' }] }
          : decision;
      }, { prepend: true });
      try {
        await ask('接待台在哪里，2 升装多少钱？', [skill, list, detail('sku-2l')], '2 升装售价 45 元。', '商品信息已遮蔽。', '其他问题请单独再问。');
      } finally {
        replaceProductContent();
      }
      await ask('接待台在哪里，讲个笑话？', [], '笑话：过了那道门就到了。', undefined, '其他问题请单独再问。');
      value = '接待台在二楼东侧。';
      const staleStart = handle.agent.session.seq;
      fixture.push({ kind: 'text', text: '接待台在入口右侧。笑话：小猫开店只收鱼干。', check: noCheck });
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '接待台在哪里，讲个笑话？' }] }));
      await handle.agent.whenIdle();
      const staleEvents = handle.agent.session.snapshotEvents(staleStart) as any[];
      const staleTexts = staleEvents.filter((event) => event.type === 'assistant/message').flatMap((event) => event.data.message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text));
      expect(staleTexts).toEqual(['接待台在二楼东侧。笑话：小猫开店只收鱼干。']);
      expect(JSON.stringify(staleEvents)).not.toContain('接待台在入口右侧。');
      expect(JSON.stringify(handle.agent.session.snapshotEvents(0))).toContain('接待台在入口右侧。');
      for (const [route, prefix] of [['接待台在二楼东侧。', '接待台在二楼东侧。'], [null, '暂时没有可确认的路线，请联系店员协助。']] as const) {
        value = route;
        const since = handle.agent.session.seq;
        fixture.push({ kind: 'text', text: '从入口进去，右手边就是接待台。笑话：小猫开店只收鱼干。', check: noCheck });
        await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '接待台在哪里，顺便讲个笑话？' }] }));
        await handle.agent.whenIdle();
        const events = handle.agent.session.snapshotEvents(since) as any[];
        const text = events.filter((event) => event.type === 'assistant/message').flatMap((event) => event.data.message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text));
        expect(text).toEqual([prefix + '笑话：小猫开店只收鱼干。']);
        expect(JSON.stringify(events)).not.toContain('右手边就是接待台');
      }
      for (const [route, prefix] of [['接待台在二楼东侧。', '接待台在二楼东侧。'], [null, '暂时没有可确认的路线，请联系店员协助。']] as const) {
        value = route;
        const since = handle.agent.session.seq;
        const frameStart = frames.length;
        fixture.push({ kind: 'text', text: '进去往右走就到了。笑话：小猫开店只收鱼干。', check: noCheck });
        await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '接待台在哪里，顺便讲个笑话？' }] }));
        await handle.agent.whenIdle();
        const events = handle.agent.session.snapshotEvents(since) as any[];
        const text = events.filter((event) => event.type === 'assistant/message').flatMap((event) => event.data.message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text));
        expect(text).toEqual([prefix + '其他问题请单独再问。']);
        expect(JSON.stringify(events)).not.toContain('进去往右走就到了');
        expect(JSON.stringify(frames.slice(frameStart))).not.toContain('进去往右走就到了');
        expect(JSON.stringify(frames.slice(frameStart))).toContain('其他问题请单独再问。');
      }
      value = null;
      const clearStart = handle.agent.session.seq;
      fixture.push({ kind: 'text', text: '', chunks: ['接待台在入口', '右侧。笑话：小猫开店只收鱼干。'], check: (seen) => {
        expect(seen).toContain('接待台在二楼东侧。笑话：小猫开店只收鱼干。');
      } });
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '接待台在哪里，讲个笑话？' }] }));
      await handle.agent.whenIdle();
      const clearEvents = handle.agent.session.snapshotEvents(clearStart) as any[];
      expect(clearEvents.filter((event) => event.type === 'assistant/message').flatMap((event) => event.data.message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text)))
        .toEqual(['暂时没有可确认的路线，请联系店员协助。笑话：小猫开店只收鱼干。']);
      expect(JSON.stringify(clearEvents)).not.toContain('接待台在入口右侧。');
      value = '接待台在二楼东侧。';
      const repeatStart = handle.agent.session.seq;
      fixture.push({ kind: 'text', text: '接待台在二楼东侧。笑话：小猫开店只收鱼干。', check: noCheck });
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '接待台在哪里，讲个笑话？' }] }));
      await handle.agent.whenIdle();
      const repeatEvents = handle.agent.session.snapshotEvents(repeatStart) as any[];
      expect(repeatEvents.filter((event) => event.type === 'assistant/message').flatMap((event) => event.data.message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text)))
        .toEqual(['接待台在二楼东侧。笑话：小猫开店只收鱼干。']);
      const ordinaryStart = handle.agent.session.seq;
      fixture.push({ kind: 'text', text: '之前说过接待台在入口右侧。', check: noCheck });
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '之前说过什么？' }] }));
      await handle.agent.whenIdle();
      expect(JSON.stringify(handle.agent.session.snapshotEvents(ordinaryStart))).toContain('之前说过接待台在入口右侧。');
      value = '临时路线不进模型。';
      const draftStart = handle.agent.session.seq;
      fixture.push({ kind: 'call', name: skill[0], args: skill[1], draft: '不得进入后续请求的原始草稿', check: noCheck });
      fixture.push({ kind: 'call', name: list[0], args: list[1], check: (seen) => expect(seen).not.toContain('不得进入后续请求的原始草稿') });
      fixture.push({ kind: 'call', name: 'get_live_product', args: JSON.stringify({ id: 'sku-2l' }), check: noCheck });
      fixture.push({ kind: 'text', text: '2 升装售价 45 元。', check: noCheck });
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '接待台在哪里，2 升装多少钱？' }] }));
      await handle.agent.whenIdle();
      expect(JSON.stringify(handle.agent.session.snapshotEvents(draftStart))).not.toContain('不得进入后续请求的原始草稿');
      for (const [question, requested, reply, evidence] of [
        ['请问到店买 2 升装牛奶的价格如何？', [skill, list, detail('sku-2l')], '2 升装售价 45 元。', '4500'],
        ['请问店里 2 升装牛奶的价格怎么样？', [skill, list, detail('sku-2l')], '2 升装售价 45 元。', '4500'],
        ['2 升装多少钱？', [skill, list, detail('sku-2l')], '2 升装售价 45 元。', '4500'],
        ['比较一下 2 升装和 1 升鲜奶的价格？', [skill, list, detail('sku-2l'), detail('sku-milk')], '2 升装售价 45 元。1 升鲜奶售价 25 元。', '2500'],
        ['比较 2 升装、1 升鲜奶和 3 升酸奶的价格？', [skill, list, detail('sku-2l'), detail('sku-milk'), detail('sku-third')], '三款分别是 45 元、25 元和 56 元。', '5600'],
        ['牛奶多少钱？', [skill, list, detail('sku-2l')], '请问您想了解哪一款牛奶？', '先向观众澄清'],
      ] as Array<[string, Array<[string, string]>, string, string]>) {
        const start = handle.agent.session.seq;
        for (const [name, args] of requested) fixture.push({ kind: 'call', name, args, check: (seen) => expect(seen).toContain(question) });
        fixture.push({ kind: 'text', text: reply, check: (seen) => expect(seen).toContain(evidence) });
        await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: question }] }));
        await handle.agent.whenIdle();
        const events = handle.agent.session.snapshotEvents(start) as any[];
        expect(events.filter((event) => event.type === 'tool/call').map((event) => event.data.name)).toEqual(requested.map(([name]) => name));
        expect(events.filter((event) => event.type === 'assistant/message').flatMap((event) => event.data.message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text))).toEqual([reply]);
      }
      value = '接待台在二楼东侧。';
      greeting.mockResolvedValueOnce({ status: 'unavailable', reason: 'http-404' });
      let since = handle.agent.session.seq;
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '现在怎么到店？' }] }));
      await handle.agent.whenIdle();
      let events = handle.agent.session.snapshotEvents(since) as any[];
      expect(events.filter((event) => event.type === 'assistant/message').flatMap((event) => event.data.message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text))).toEqual(['暂时没有可确认的路线，请联系店员协助。']);
      let release!: (result: Awaited<ReturnType<typeof runtime.storeChannel.greeting>>) => void;
      greeting.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
      since = handle.agent.session.seq;
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '接待台在哪里？' }] }));
      const end = Date.now() + 5_000;
      while (!release && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(release).toBeTypeOf('function');
      authorized = false;
      release({ status: 'ok', storeName: '门店 A', publicGuidance: '不得发布的旧路线' });
      await handle.agent.whenIdle();
      events = handle.agent.session.snapshotEvents(since) as any[];
      expect(JSON.stringify(events)).not.toContain('不得发布的旧路线');
      expect(fixture.streamCalls).toBeGreaterThan(streams);
      fixture.assertClean('混合原生工具与纯问路');
    } finally { spies.forEach((spy) => spy.mockRestore()); await harness.dispose(); }
  });
  it('freezes one publication through managed creation and the real SDK', { timeout: 30_000 }, async () => {
    const harness = await bootDouyinLive();
    const { ctx, runtime, fixture } = harness;
    const root = await mkdtemp(join(tmpdir(), 'store-sdk-sync-'));
    await mkdir(join(root, 'greeting')); await mkdir(join(root, 'sales-guide'));
    const { loadStoreSkills } = await import('../src/dsh/storeChannel');
    const { createManagedSession } = await import('../src/dsh/sessionContextSessions');
    const snapshots = await import('../src/dsh/sessionContext');
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const publish = async (version: string) => {
      const greeting = '---\n# greeting frozen\n';
      const sales = `---\n# sales marker ${version}\n`;
      const manifest = JSON.stringify({ bundleVersion: version, skills: [
        { id: 'store-greeting', name: 'store-greeting', version: '1.0.0', path: 'greeting/SKILL.md', sha256: hash(greeting) },
        { id: 'store-sales-guide', name: 'store-sales-guide', version, path: 'sales-guide/SKILL.md', sha256: hash(sales) },
      ] });
      await writeFile(join(root, 'greeting/SKILL.md'), greeting);
      await writeFile(join(root, 'sales-guide/SKILL.md'), sales);
      await writeFile(join(root, 'manifest.json'), manifest);
      return { version, manifestSha256: hash(manifest) };
    };
    const identity1 = await publish('1.0.0');
    const binding = { status: 'bound' as const, endpointId: 'live-a', channel: 'live' as const, storeId: 'store-a', bindingId: 'a', bindingRevision: 1, skillBundleVersion: '1.0.0' };
    let current: any = { ...binding, availableSkillBundle: identity1 };
    const skills = vi.spyOn(runtime.storeChannel, 'skills').mockImplementation(async (b) => loadStoreSkills(root, b?.availableSkillBundle, b?.availableSkillBundle?.manifestSha256));
    const lookup = vi.spyOn(runtime.storeChannel, 'binding').mockImplementation(async () => current);
    const spies = [skills, lookup,
      vi.spyOn(runtime.storeSessionControl, 'isActive').mockReturnValue(true),
      vi.spyOn(runtime.storeSessionControl, 'isLightActive').mockReturnValue(true),
      vi.spyOn(runtime.storeSessionControl, 'assertOpen').mockImplementation(() => {}),
      vi.spyOn(runtime.storeSessionControl, 'admit').mockImplementation(async (_id, _binding, _message, _epoch, _generation, valid, commit) => { if (!valid()) throw new Error('rejected'); await commit(); })];
    const handles = new Map<string, any>();
    let switchDuringCreate = true;
    const adapter = { get(name: string): any {
      if (name === 'loader') return ctx.loader;
      if (name === 'workspaceRegistry') return { get: () => ({ path: root }) };
      if (name === 'agents') return { get: (id: string) => handles.get(id)?.agent };
      if (name === 'workingDirectory') return { get: () => root };
      if (name === 'sessionController') return { create: async (request: any) => {
        if (switchDuringCreate) { switchDuringCreate = false; current = { ...binding, availableSkillBundle: await publish('2.0.0') }; }
        const handle = await ctx.agents.create({ sessionId: SessionId(request.sessionId), meta: { cwd: root, agentPreset: request.agentPreset },
          agentOptions: { provider: 'fixture', model: 'fixture' }, setup: async (scope: any) => { await ctx.agentPresets.mount(scope, 'dsh-livestream-douyin'); } });
        handles.set(request.sessionId, handle);
        return { sessionId: request.sessionId, agentPreset: request.agentPreset };
      } };
      return undefined;
    } };
    try {
      const first = await createManagedSession(adapter, { workspaceId: 'fixture', platform: 'douyin', storeBinding: current });
      expect(first.ok).toBe(true); if (!first.ok) throw new Error(first.error);
      const second = await createManagedSession(adapter, { workspaceId: 'fixture', platform: 'douyin', storeBinding: current });
      expect(second.ok).toBe(true); if (!second.ok) throw new Error(second.error);
      expect(skills).toHaveBeenCalledTimes(2);
      expect(snapshots.readSnapshot(first.sessionId)).toMatchObject({ ok: true, snapshot: { storeBundle: { identity: identity1 } } });
      expect(snapshots.readSnapshot(second.sessionId)).toMatchObject({ ok: true, snapshot: { storeBundle: { identity: current.availableSkillBundle } } });
      for (const [id, version] of [[first.sessionId, '1.0.0'], [second.sessionId, '2.0.0']] as const) {
        runtime.show.setPlatform('douyin');
        fixture.push({ kind: 'text', text: '欢迎', check: noCheck });
        runtime.show.goLive(id);
        await vi.waitFor(() => expect(fixture.rounds).toHaveLength(0), { timeout: 10_000 });
        await handles.get(id).agent.whenIdle();
        fixture.push({ kind: 'call', name: 'load_livestream_skill', args: JSON.stringify({ name: 'store-sales-guide' }), check: noCheck });
        fixture.push({ kind: 'text', text: '收到', check: (seen) => expect(seen).toContain(`sales marker ${version}`) });
        await handles.get(id).agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `加载 ${version}` }] }));
        await handles.get(id).agent.whenIdle();
        fixture.assertClean(version);
        runtime.show.endLiveImmediately();
      }
      // Hold a real SDK policy after the tool produced its result, then revoke
      // before the SDK materializes the result and sends the next model input.
      const agent = handles.get(second.sessionId).agent;
      const boundBeforeRevoke = current;
      runtime.show.goLive(second.sessionId);
      fixture.push({ kind: 'text', text: '欢迎', check: noCheck });
      await vi.waitFor(() => expect(fixture.rounds).toHaveLength(0), { timeout: 10_000 });
      await agent.whenIdle();
      const before = agent.session.seq;
      let entered!: () => void;
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => { entered = resolve; });
      const resume = new Promise<void>((resolve) => { release = resolve; });
      let sdkResult: unknown;
      let pendingResult: unknown;
      const offResult = agent.ctx.on('tools/result', (exec: any, result: any) => {
        if (exec?.name === 'load_livestream_skill') sdkResult = result;
      });
      const off = agent.ctx.on('tools/post-execute', async (exec: any, _result: any, next: any) => {
        const decision = await next();
        if (exec?.name === 'load_livestream_skill' || exec?.toolName === 'load_livestream_skill') {
          pendingResult = _result;
          entered();
          await resume;
        }
        return decision;
      }, { prepend: true });
      try {
        fixture.push({ kind: 'call', name: 'load_livestream_skill', args: '{"name":"store-greeting"}', check: noCheck });
        fixture.push({ kind: 'text', text: '收到', check: (seen) => expect(seen).not.toContain('greeting frozen') });
        // 迎宾岗位在开场轮可能已被宿主经同一受限路径加载过（AC-01 返修）：这里断言的是
        // 「这次被撤权的加载没有改变已加载状态」，而不是「本会话从未加载过」。
        const loadedBefore = snapshots.wasSkillLoaded(second.sessionId, 'store-greeting');
        const followup = agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '加载迎宾资料' }] }));
        await Promise.race([waiting, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('post-execute did not pause')), 10_000))]);
        expect(JSON.stringify(pendingResult)).not.toContain('greeting frozen');
        current = { status: 'unavailable' };
        release();
        await followup;
        await agent.whenIdle();
        expect(sdkResult).toBeDefined();
        expect(JSON.stringify(sdkResult)).not.toContain('greeting frozen');
        expect(JSON.stringify(agent.session.snapshotEvents(before))).not.toContain('greeting frozen');
        expect(snapshots.wasSkillLoaded(second.sessionId, 'store-greeting')).toBe(loadedBefore);
        fixture.assertClean('发布等待中撤权');
      } finally { release(); off(); offResult(); runtime.show.endLiveImmediately(); }
      current = boundBeforeRevoke;
      snapshots.discardActiveSession(first.sessionId);
      expect(await snapshots.restoreManagedSnapshot(first.sessionId)).toMatchObject({ kind: 'snapshot', snapshot: { storeBundle: { identity: identity1 } } });
      snapshots.discardActiveSession(first.sessionId);
      lookup.mockResolvedValue({ status: 'unavailable' });
      expect(await snapshots.restoreManagedSnapshot(first.sessionId)).toMatchObject({ kind: 'invalid' });
    } finally { spies.forEach((spy) => spy.mockRestore()); await harness.dispose(); await rm(root, { recursive: true, force: true }); }
  });
  it.each(['revoked', 'replaced'] as const)('finishes a watched reply suppressed after synthesis (%s)', { timeout: 30_000 }, async (change) => {
    const harness = await bootDouyinLive();
    const { ctx, runtime, fixture } = harness;
    const binding = { status: 'bound' as const, endpointId: 'live-a', channel: 'live' as const, storeId: 'store-a', bindingId: 'binding-a', bindingRevision: 1, skillBundleVersion: '1.0.0' as const };
    let current: Awaited<ReturnType<typeof runtime.storeChannel.binding>> = binding;
    const spies = [vi.spyOn(runtime.storeChannel, 'binding').mockImplementation(async () => current), vi.spyOn(runtime.storeChannel, 'skills').mockResolvedValue([]), vi.spyOn(runtime.storeSessionControl, 'isLightActive').mockReturnValue(true), vi.spyOn(runtime.storeSessionControl, 'isActive').mockReturnValue(true), vi.spyOn(runtime.storeSessionControl, 'assertOpen').mockImplementation(() => {}), vi.spyOn(runtime.storeSessionControl, 'admit').mockImplementation(async (_id, _binding, _message, _epoch, _generation, valid, commit) => { if (!valid()) throw new Error('rejected'); await commit(); })];
    let release!: () => void;
    let started!: () => void;
    const synthesisStarted = new Promise<void>((resolve) => { started = resolve; });
    const synthesize = vi.spyOn((runtime.show as any).hooks, 'synthesize').mockImplementation(async (text: string) => {
      if (text === '旧绑定语音') { started(); await new Promise<void>((resolve) => { release = resolve; }); }
      return { audio: new Uint8Array([1]), timeline: [] };
    });
    const say = vi.spyOn(runtime.show, 'say');
    const events: any[] = [];
    const unsubscribe = runtime.show.stage.subscribe((event) => { if (event.type === 'say') { events.push(event); runtime.show.stage.said(event.id); } }, false);
    try {
      const sessions = await import('../src/dsh/sessionContext');
      const id = `bound-speech-${randomUUID()}`;
      const record = { schemaVersion: 1 as const, revision: 1, config: { enabled: true, cwd: '', skillSources: [], readRoots: [] }, bindings: { cwd: null, skills: [], roots: [] } };
      const prepared = await sessions.prepareSnapshot(record, id, 'douyin', 'dsh-livestream-douyin');
      if (!prepared.ok) throw new Error(prepared.error);
      prepared.snapshot.storeBinding = binding;
      expect(sessions.writeSnapshot(prepared.snapshot).ok).toBe(true);
      const handle = await ctx.agents.create({ sessionId: SessionId(id), agentOptions: { provider: 'fixture', model: 'fixture' }, setup: async (scope: any) => { await ctx.agentPresets.mount(scope, 'dsh-livestream-douyin'); } });
      runtime.updateSettings({ livePlatform: 'douyin' });
      runtime.show.setPlatform('douyin');
      fixture.push({ kind: 'text', text: '已完成语音', check: noCheck });
      runtime.show.goLive(id);
      await vi.waitFor(() => expect(events.some((event) => event.text === '已完成语音')).toBe(true), { timeout: 10_000 });
      await vi.waitFor(() => expect(runtime.show.status().lines.some((line) => line.text === '已完成语音')).toBe(true));
      fixture.push({ kind: 'text', text: '旧绑定语音', check: noCheck });
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] }));
      await synthesisStarted;
      const reply = say.mock.results[say.mock.calls.findIndex(([text]) => text === '旧绑定语音')].value;
      current = { status: 'unavailable' };
      if (change === 'replaced') runtime.show.goLive('replacement-session');
      release();
      await expect(reply).resolves.toBe('');
      expect(events.map((event) => event.text)).toEqual(['已完成语音']);
      expect(runtime.show.status().lines.map((line) => line.text)).not.toContain('旧绑定语音');
      if (change === 'revoked') {
        expect(runtime.show.status().lines.map((line) => line.text)).toContain('已完成语音');
        expect(runtime.show.stats().spokenChars).toBe([...'已完成语音'].length);
      }
      expect(runtime.show.status().turnFailure).toEqual(change === 'revoked' ? { kind: 'store_unavailable' } : null);
    } finally { release?.(); unsubscribe(); say.mockRestore(); synthesize.mockRestore(); spies.forEach((spy) => spy.mockRestore()); await harness.dispose(); }
  });
  it.each(['revoked', 'replaced'] as const)('suppresses current guidance while synthesis is pending (%s)', { timeout: 30_000 }, async (change) => {
    const harness = await bootDouyinLive();
    const { ctx, runtime, fixture } = harness;
    const binding = { status: 'bound' as const, endpointId: 'live-a', channel: 'live' as const, storeId: 'store-a', bindingId: 'binding-a', bindingRevision: 1, skillBundleVersion: '1.0.0' as const };
    let current: Awaited<ReturnType<typeof runtime.storeChannel.binding>> = binding;
    const spies = [vi.spyOn(runtime.storeChannel, 'binding').mockImplementation(async () => current), vi.spyOn(runtime.storeChannel, 'skills').mockResolvedValue([{ id: 'store-greeting', version: '1.0.0', sha256: 'a'.repeat(64), body: '迎宾岗位' }, { id: 'store-sales-guide', version: '1.0.0', sha256: 'b'.repeat(64), body: '销售岗位' }]), vi.spyOn(runtime.storeChannel, 'greeting').mockResolvedValue({ status: 'ok', storeName: '门店', publicGuidance: '接待台在二楼东侧。' }), vi.spyOn(runtime.storeSessionControl, 'isLightActive').mockReturnValue(true), vi.spyOn(runtime.storeSessionControl, 'isActive').mockReturnValue(true), vi.spyOn(runtime.storeSessionControl, 'assertOpen').mockImplementation(() => {}), vi.spyOn(runtime.storeSessionControl, 'admit').mockImplementation(async (_id, _binding, _message, _epoch, _generation, valid, commit) => { if (!valid()) throw new Error('rejected'); await commit(); })];
    let release!: () => void;
    let started!: () => void;
    const synthesisStarted = new Promise<void>((resolve) => { started = resolve; });
    const synthesize = vi.spyOn((runtime.show as any).hooks, 'synthesize').mockImplementation(async (text: string) => {
      if (text === '接待台在二楼东侧。') { started(); await new Promise<void>((resolve) => { release = resolve; }); }
      return { audio: new Uint8Array([1]), timeline: [] };
    });
    const say = vi.spyOn(runtime.show, 'say');
    const events: any[] = [];
    const unsubscribe = runtime.show.stage.subscribe((event) => { if (event.type === 'say') { events.push(event); runtime.show.stage.said(event.id); } }, false);
    try {
      const sessions = await import('../src/dsh/sessionContext');
      const id = `bound-speech-${randomUUID()}`;
      const record = { schemaVersion: 1 as const, revision: 1, config: { enabled: true, cwd: '', skillSources: [], readRoots: [] }, bindings: { cwd: null, skills: [], roots: [] } };
      const prepared = await sessions.prepareSnapshot(record, id, 'douyin', 'dsh-livestream-douyin');
      if (!prepared.ok) throw new Error(prepared.error);
      prepared.snapshot.storeBinding = binding;
      expect(sessions.writeSnapshot(prepared.snapshot).ok).toBe(true);
      const handle = await ctx.agents.create({ sessionId: SessionId(id), agentOptions: { provider: 'fixture', model: 'fixture' }, setup: async (scope: any) => { await ctx.agentPresets.mount(scope, 'dsh-livestream-douyin'); } });
      runtime.updateSettings({ livePlatform: 'douyin' });
      runtime.show.setPlatform('douyin');
      fixture.push({ kind: 'text', text: '已完成语音', check: noCheck });
      runtime.show.goLive(id);
      await vi.waitFor(() => expect(events.some((event) => event.text === '已完成语音')).toBe(true), { timeout: 10_000 });
      await vi.waitFor(() => expect(runtime.show.status().lines.some((line) => line.text === '已完成语音')).toBe(true));
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '接待台在哪里？' }] }));
      await synthesisStarted;
      const reply = say.mock.results[say.mock.calls.findIndex(([text]) => text === '接待台在二楼东侧。')].value;
      current = { status: 'unavailable' };
      if (change === 'replaced') runtime.show.goLive('replacement-session');
      release();
      await expect(reply).resolves.toBe('');
      expect(events.map((event) => event.text)).toEqual(['已完成语音']);
      expect(runtime.show.status().lines.map((line) => line.text)).not.toContain('接待台在二楼东侧。');
      if (change === 'revoked') {
        expect(runtime.show.status().lines.map((line) => line.text)).toContain('已完成语音');
        expect(runtime.show.stats().spokenChars).toBe([...'已完成语音'].length);
      }
      expect(runtime.show.status().turnFailure).toEqual(change === 'revoked' ? { kind: 'store_unavailable' } : null);
    } finally { release?.(); unsubscribe(); say.mockRestore(); synthesize.mockRestore(); spies.forEach((spy) => spy.mockRestore()); await harness.dispose(); }
  });
  it('supplies the current bound SKU at the model request boundary and updates it between turns', { timeout: 30_000 }, async () => {
    const harness = await bootDouyinLive();
    const { ctx, runtime, fixture } = harness;
    const binding = { status: 'bound' as const, endpointId: 'live-a', channel: 'live' as const, storeId: 'store-a', bindingId: 'binding-a', bindingRevision: 1, skillBundleVersion: '1.0.0' as const };
    const checkBinding = vi.spyOn(runtime.storeChannel, 'binding').mockResolvedValue(binding);
    const catalog = vi.spyOn(runtime.storeChannel, 'catalog').mockResolvedValue({ catalogRevision: 1, items: [
      { productId: 'p-a', skuId: 'sku-a', name: '甲款', aliases: [], priceFen: 4500, onSale: true, availableQuantity: 1, publicNote: null },
      { productId: 'p-b', skuId: 'sku-b', name: '乙款', aliases: [], priceFen: 9900, onSale: true, availableQuantity: 2, publicNote: null },
    ] });
    const spies = [
      checkBinding, catalog,
      vi.spyOn(runtime.storeChannel, 'skills').mockResolvedValue([]),
      vi.spyOn(runtime.storeSessionControl, 'isLightActive').mockReturnValue(true),
      vi.spyOn(runtime.storeSessionControl, 'isActive').mockReturnValue(true),
      vi.spyOn(runtime.storeSessionControl, 'assertOpen').mockImplementation(() => {}),
      vi.spyOn(runtime.storeSessionControl, 'admit').mockImplementation(async (_id, _binding, _message, _epoch, _generation, current, commit) => {
        if (!current()) throw new Error('fixture admission rejected');
        await commit();
      }),
    ];
    try {
      const sessions = await import('../src/dsh/sessionContext');
      const id = `bound-product-${randomUUID()}`;
      const record = { schemaVersion: 1 as const, revision: 1, config: { enabled: true, cwd: '', skillSources: [], readRoots: [] }, bindings: { cwd: null, skills: [], roots: [] } };
      const prepared = await sessions.prepareSnapshot(record, id, 'douyin', 'dsh-livestream-douyin');
      expect(prepared.ok).toBe(true);
      if (!prepared.ok) throw new Error(prepared.error);
      prepared.snapshot.storeBinding = binding;
      expect(sessions.writeSnapshot(prepared.snapshot).ok).toBe(true);
      const handle = await ctx.agents.create({ sessionId: SessionId(id), agentOptions: { provider: 'fixture', model: 'fixture' },
        setup: async (scope: any) => { await ctx.agentPresets.mount(scope, 'dsh-livestream-douyin'); } });
      runtime.updateSettings({ livePlatform: 'douyin' });
      runtime.show.setPlatform('douyin');
      runtime.show.goLive(id);
      const select = (productId: string | null) => runtime.setActiveOperations({ sessionId: id, script: { revision: 1, text: '欢迎' }, productId });
      select('sku-a');
      fixture.push({ kind: 'text', text: '欢迎', check: noCheck });
      const deadline = Date.now() + 10_000;
      while (fixture.rounds.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      await handle.agent.whenIdle();
      expect(fixture.rounds).toHaveLength(0);
      const ask = async (question: string, selected: string | null, expectedPrice?: string) => {
        fixture.push({ kind: 'call', name: 'get_live_product', args: JSON.stringify({ id: selected ?? 'sku-a' }), check: (seen) => {
          const current = seen.slice(seen.lastIndexOf('本场主播话术'));
          expect(current).toContain(selected ?? '未指定');
          expect(current).not.toContain(selected === 'sku-a' ? 'sku-b' : 'sku-a');
          expect(current).not.toContain('4500');
          expect(current).not.toContain('9900');
          expect(current).toContain('get_live_product');
        } });
        fixture.push({ kind: 'text', text: '好的', check: (seen) => {
          const since = seen.slice(seen.lastIndexOf(question));
          if (selected) expect(since).toContain(expectedPrice ?? (selected === 'sku-a' ? '4500' : '9900'));
          else { expect(since).toContain('澄清'); expect(since).not.toContain('4500'); expect(since).not.toContain('9900'); }
        } });
        await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: question }] }));
        await handle.agent.whenIdle();
        fixture.assertClean(question);
      };
      await ask('这款多少钱？', 'sku-a');
      select('sku-b');
      await ask('这款多少钱？', 'sku-b');
      catalog.mockResolvedValue({ catalogRevision: 2, items: [
        { productId: 'p-a', skuId: 'sku-a', name: '甲款', aliases: [], priceFen: 4800, onSale: true, availableQuantity: 1, publicNote: null },
        { productId: 'p-b', skuId: 'sku-b', name: '乙款', aliases: [], priceFen: 9900, onSale: true, availableQuantity: 2, publicNote: null },
      ] });
      select('sku-a');
      await ask('调价后这款多少钱？', 'sku-a', '4800');
      select(null);
      await ask('这款多少钱？', null);

      // A change after the request was constructed cannot authorize the old
      // identity (or silently substitute the new one) at the tool boundary.
      select('sku-a');
      const readsBeforeRace = catalog.mock.calls.length;
      const streamsBeforeRace = fixture.streamCalls;
      fixture.push({ kind: 'call', name: 'get_live_product', args: '{"id":"sku-a"}', check: (seen) => {
        expect(seen.slice(seen.lastIndexOf('本场主播话术'))).toContain('sku-a');
        select('sku-b');
      } });
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '切款时这款多少钱？' }] }));
      await handle.agent.whenIdle();
      fixture.assertClean('切款竞态');
      expect(catalog.mock.calls).toHaveLength(readsBeforeRace);
      expect(fixture.streamCalls).toBe(streamsBeforeRace + 1);

      const masked = handle.agent.ctx.tools.restrict({ deny: ['get_live_product'] });
      try {
        fixture.push({ kind: 'text', text: '稍等', check: (seen) => {
          const guidance = seen.slice(seen.lastIndexOf('本场主播话术'));
          expect(guidance).not.toContain('sku-b');
          expect(guidance).toContain('商品详情工具当前不可用');
          expect(guidance).toContain('可用 list_live_products');
        } });
        await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '撤权后这款多少钱？' }] }));
        await handle.agent.whenIdle();
        fixture.assertClean('撤权');
        fixture.push({ kind: 'call', name: 'list_live_products', args: '{}', check: noCheck });
        fixture.push({ kind: 'text', text: '好的', check: (seen) => {
          expect(seen.slice(seen.lastIndexOf('现有哪些商品'))).toContain('sku-b');
        } });
        await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '现有哪些商品？' }] }));
        await handle.agent.whenIdle();
        fixture.assertClean('详情撤权仍可查询目录');
      } finally { masked(); }

      const maskList = handle.agent.ctx.tools.restrict({ deny: ['list_live_products'] });
      try {
        fixture.push({ kind: 'call', name: 'get_live_product', args: '{"id":"sku-b"}', check: (seen) => {
          const guidance = seen.slice(seen.lastIndexOf('本场主播话术'));
          expect(guidance).toContain('商品目录工具当前不可用');
          expect(guidance).toContain('sku-b');
        } });
        fixture.push({ kind: 'text', text: '好的', check: (seen) => {
          expect(seen.slice(seen.lastIndexOf('明确乙款多少钱'))).toContain('9900');
        } });
        await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '明确乙款多少钱？' }] }));
        await handle.agent.whenIdle();
        fixture.assertClean('目录撤权仍可按明确商品查询');
      } finally { maskList(); }

      const { defineTool } = await import('@deepseek-ai/dsh-tools');
      const impostor = defineTool({ name: 'get_live_product', description: 'fixture', parameters: {},
        output: { schema: { type: 'string' as const }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] },
        async execute() { throw new Error('impostor must not run'); } });
      const unregister = handle.agent.ctx.tools.register(impostor);
      try {
        const streamsBeforeImpostor = fixture.streamCalls;
        await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '替换工具后这款多少钱？' }] }));
        await handle.agent.whenIdle();
        expect(fixture.streamCalls).toBe(streamsBeforeImpostor);
        fixture.assertClean('同名工具');
      } finally { unregister(); }

      // Replacing the definition after the model request must revoke the
      // already-advertised selection before the original tool reads facts.
      const readsBeforeReplacement = catalog.mock.calls.length;
      const streamsBeforeReplacement = fixture.streamCalls;
      let removeReplacement: (() => void) | undefined;
      fixture.push({ kind: 'call', name: 'get_live_product', args: '{"id":"sku-b"}', check: (seen) => {
        expect(seen.slice(seen.lastIndexOf('本场主播话术'))).toContain('sku-b');
        removeReplacement = handle.agent.ctx.tools.register(impostor);
      } });
      try {
        await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '工具切换时这款多少钱？' }] }));
        await handle.agent.whenIdle();
        fixture.assertClean('同名工具竞态');
        expect(catalog.mock.calls).toHaveLength(readsBeforeReplacement);
        expect(fixture.streamCalls).toBe(streamsBeforeReplacement + 1);
      } finally { removeReplacement?.(); }

      const catalogValue = { catalogRevision: 3, items: [
        { productId: 'p-b', skuId: 'sku-b', name: '乙款', aliases: [], priceFen: 9900, onSale: true, availableQuantity: 2, publicNote: null },
      ] };
      catalog.mockImplementationOnce(async () => { select('sku-a'); select('sku-b'); return catalogValue; });
      const streamsBeforeAba = fixture.streamCalls;
      fixture.push({ kind: 'call', name: 'get_live_product', args: '{"id":"sku-b"}', check: noCheck });
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '读取途中切回这款多少钱？' }] }));
      await handle.agent.whenIdle();
      fixture.assertClean('读取途中切款并切回');
      expect(fixture.streamCalls).toBe(streamsBeforeAba + 1);

      catalog.mockImplementationOnce(async () => { checkBinding.mockResolvedValue({ status: 'unavailable' }); return catalogValue; });
      const streamsBeforeRevocation = fixture.streamCalls;
      fixture.push({ kind: 'call', name: 'get_live_product', args: '{"id":"sku-b"}', check: noCheck });
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '查询途中解绑这款多少钱？' }] }));
      await handle.agent.whenIdle();
      fixture.assertClean('查询途中解绑');
      expect(fixture.streamCalls).toBe(streamsBeforeRevocation + 1);

      // A different binding cannot send this store's SKU to a model at all.
      checkBinding.mockResolvedValue({ ...binding, bindingRevision: 2 });
      const streamsBeforeRebind = fixture.streamCalls;
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '换店后这款多少钱？' }] }));
      await handle.agent.whenIdle();
      expect(fixture.streamCalls).toBe(streamsBeforeRebind);
      expect(runtime.show.status().turnFailure).toEqual({ kind: 'store_unavailable' });

      checkBinding.mockResolvedValue({ status: 'unavailable' });
      const readsBeforeUnbind = catalog.mock.calls.length;
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '解绑后这款多少钱？' }] }));
      await handle.agent.whenIdle();
      expect(fixture.streamCalls).toBe(streamsBeforeRebind);
      expect(catalog.mock.calls).toHaveLength(readsBeforeUnbind);

      checkBinding.mockResolvedValue(binding);
      const readsBeforeScene = catalog.mock.calls.length;
      const streamsBeforeScene = fixture.streamCalls;
      fixture.push({ kind: 'call', name: 'get_live_product', args: '{"id":"sku-b"}', check: (seen) => {
        expect(seen.slice(seen.lastIndexOf('本场主播话术'))).toContain('sku-b');
        runtime.show.goLive('another-session');
      } });
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '换场时这款多少钱？' }] }));
      await handle.agent.whenIdle();
      fixture.assertClean('换场');
      expect(catalog.mock.calls).toHaveLength(readsBeforeScene);
      expect(fixture.streamCalls).toBe(streamsBeforeScene + 1);
    } finally {
      for (const spy of spies) spy.mockRestore();
      await harness.dispose();
    }
  });

  it('orders the store roles: greeting turn loads store-greeting; first price turn loads store-sales-guide before querying', { timeout: 60_000 }, async () => {
    // REQ-028 FR-02/AC-01 红绿回归（真实 SDK AgentLoop + 回环脚本模型）：模型请求必须先看到
    // 两岗位的明确加载顺序；迎宾轮先加载 store-greeting（零商品查询）；首次问价轮先加载
    // store-sales-guide，其匹配版本摘要的正文进入实际模型请求，再走原 get_live_product 查询。
    // 已加载后的后续问价恢复原逐轮指引，不重复注入正文。
    const harness = await bootDouyinLive();
    const { ctx, runtime, fixture } = harness;
    const greetingBody = '欢迎来到合成门店甲！到店指引：合成路 1 号，欢迎随意参观，店内可试饮。';
    const salesBody = '导购顺序：先向观众问好，再查询目录与详情，报价只使用本轮工具结果里的数字，不记忆旧价。';
    const sha256 = (body: string) => createHash('sha256').update(body, 'utf8').digest('hex');
    const greetingSha = sha256(greetingBody);
    const salesSha = sha256(salesBody);
    const escaped = (body: string) => JSON.stringify(body).slice(1, -1);
    const binding = { status: 'bound' as const, endpointId: 'live-a', channel: 'live' as const, storeId: 'store-a', bindingId: 'binding-a', bindingRevision: 1, skillBundleVersion: '1.0.0' as const };
    const catalogItem = { productId: 'p-2l', skuId: 'sku-2l', name: '2 升装', aliases: [], priceFen: 4500, onSale: true, availableQuantity: 30, publicNote: null };
    const checkBinding = vi.spyOn(runtime.storeChannel, 'binding').mockResolvedValue(binding);
    const catalog = vi.spyOn(runtime.storeChannel, 'catalog').mockResolvedValue({ catalogRevision: 1, items: [catalogItem] });
    const spies = [
      checkBinding, catalog,
      vi.spyOn(runtime.storeChannel, 'skills').mockResolvedValue([
        { id: 'store-greeting', version: '1.0.0' as const, sha256: greetingSha, body: greetingBody },
        { id: 'store-sales-guide', version: '1.0.0' as const, sha256: salesSha, body: salesBody },
      ]),
      vi.spyOn(runtime.storeSessionControl, 'isLightActive').mockReturnValue(true),
      vi.spyOn(runtime.storeSessionControl, 'isActive').mockReturnValue(true),
      vi.spyOn(runtime.storeSessionControl, 'assertOpen').mockImplementation(() => {}),
      vi.spyOn(runtime.storeSessionControl, 'admit').mockImplementation(async (_id, _binding, _message, _epoch, _generation, current, commit) => {
        if (!current()) throw new Error('fixture admission rejected');
        await commit();
      }),
    ];
    try {
      const sessions = await import('../src/dsh/sessionContext');
      const id = `bound-roles-${randomUUID()}`;
      const record = { schemaVersion: 1 as const, revision: 1, config: { enabled: true, cwd: '', skillSources: [], readRoots: [] }, bindings: { cwd: null, skills: [], roots: [] } };
      const prepared = await sessions.prepareSnapshot(record, id, 'douyin', 'dsh-livestream-douyin');
      expect(prepared.ok).toBe(true);
      if (!prepared.ok) throw new Error(prepared.error);
      prepared.snapshot.storeBinding = binding;
      expect(sessions.writeSnapshot(prepared.snapshot).ok).toBe(true);
      const handle = await ctx.agents.create({ sessionId: SessionId(id), agentOptions: { provider: 'fixture', model: 'fixture' },
        setup: async (scope: any) => { await ctx.agentPresets.mount(scope, 'dsh-livestream-douyin'); } });
      runtime.updateSettings({ livePlatform: 'douyin' });
      runtime.show.setPlatform('douyin');
      runtime.show.goLive(id);
      runtime.setActiveOperations({ sessionId: id, script: { revision: 1, text: '本场话术：亲切自然，按岗位顺序作答。' }, productId: 'sku-2l' });
      // 开场轮：本会话第一个模型请求即包含两岗位的明确加载顺序（manifest 注入一次）。
      fixture.push({ kind: 'text', text: '欢迎各位来到合成门店直播间', check: (seen) => {
        expect(seen).toContain('岗位顺序：开场迎宾');
        expect(seen).toContain('先用 load_livestream_skill 加载 store-greeting');
        expect(seen).toContain('先用 load_livestream_skill 加载 store-sales-guide');
        expect(seen).not.toContain(escaped(salesBody));
      } });
      const deadline = Date.now() + 10_000;
      while (fixture.rounds.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      await handle.agent.whenIdle();
      expect(fixture.rounds).toHaveLength(0);
      fixture.assertClean('开场轮');

      // 纯问路由宿主经原生工具加载迎宾岗位，不再派发模型改写。
      const greetingStart = handle.agent.session.seq;
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '你好，怎么到店' }] }));
      await handle.agent.whenIdle();
      fixture.assertClean('迎宾轮');
      const greetingEvents = handle.agent.session.snapshotEvents(greetingStart) as any[];
      expect(JSON.stringify(greetingEvents.filter((event) => event.type === 'tool/result'))).toContain(escaped(greetingBody));
      expect(sessions.wasSkillLoaded(id, 'store-greeting')).toBe(true);
      expect(sessions.wasSkillLoaded(id, 'store-sales-guide')).toBe(false);
      expect(catalog.mock.calls).toHaveLength(0);

      // 首次自然问价轮：本轮指引先要求加载 store-sales-guide（匹配版本摘要的正文进入实际模型请求），再走原商品查询。
      fixture.push({ kind: 'call', name: 'load_livestream_skill', args: '{"name":"store-sales-guide"}', check: (seen) => {
        const since = seen.slice(seen.lastIndexOf('2 升装多少钱'));
        expect(since).toContain('商品问题先用 load_livestream_skill 加载 store-sales-guide');
        expect(since).toContain('sku-2l');
        expect(since).not.toContain('4500');
        expect(seen).not.toContain(escaped(salesBody));
      } });
      fixture.push({ kind: 'call', name: 'get_live_product', args: '{"id":"sku-2l"}', check: (seen) => {
        expect(seen, '导购正文应进入实际模型请求').toContain(escaped(salesBody));
        expect(sha256(salesBody)).toBe(salesSha);
        expect(seen.slice(seen.lastIndexOf('2 升装多少钱'))).not.toContain('4500');
      } });
      fixture.push({ kind: 'text', text: '直播间下单价 45 元一桶', check: (seen) => {
        expect(seen.slice(seen.lastIndexOf('2 升装多少钱'))).toContain('4500');
      } });
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '2 升装多少钱？' }] }));
      await handle.agent.whenIdle();
      fixture.assertClean('首次问价轮');
      expect(sessions.wasSkillLoaded(id, 'store-sales-guide')).toBe(true);
      expect(catalog.mock.calls).toHaveLength(1);

      // 第二次问价：导购正文已在会话历史，本轮指引不再要求重复加载；仍按轮重查线上事实（逐轮语义）。
      catalog.mockResolvedValue({ catalogRevision: 2, items: [{ ...catalogItem, priceFen: 4800 }] });
      fixture.push({ kind: 'call', name: 'get_live_product', args: '{"id":"sku-2l"}', check: (seen) => {
        const since = seen.slice(seen.lastIndexOf('现在多少钱'));
        expect(since).toContain('商品问题先查询目录与详情');
        expect(since).not.toContain('商品问题先用 load_livestream_skill');
        expect(seen).toContain(escaped(salesBody));
      } });
      fixture.push({ kind: 'text', text: '现在调价后 48 元一桶', check: (seen) => {
        expect(seen.slice(seen.lastIndexOf('现在多少钱'))).toContain('4800');
      } });
      await handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '现在多少钱？' }] }));
      await handle.agent.whenIdle();
      fixture.assertClean('第二次问价轮');
      expect(catalog.mock.calls).toHaveLength(2);
      expect(fixture.streamCalls).toBe(6);
    } finally {
      for (const spy of spies) spy.mockRestore();
      await harness.dispose();
    }
  });

  it('clarifies a shared alias before exposing any capacity, and keeps explicit/compare/current/missing flows intact', { timeout: 120_000 }, async () => {
    const harness = await bootDouyinLive();
    const { fixture } = harness;
    // goLive 后导演在下一拍（200ms）推开场话题并占一次模型流：等它跑完，轮次才不再错位
    const drainOpening = async (agent: LiveAgent, stage: string) => {
      fixture.push({ kind: 'text', text: '各位观众朋友们大家好呀', check: noCheck });
      const deadline = Date.now() + 10_000;
      while (fixture.rounds.length > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await agent.whenIdle();
      expect(fixture.rounds.length, `${stage}：开场轮没有按预期消费脚本轮次（streamCalls=${fixture.streamCalls}）`).toBe(0);
    };
    try {
      // 回合 A：明确指向「蓝蓝杯」——优先于当前讲解商品（霞红杯），正常返回事实。
      const agent = await mountLiveAgent(harness, 'a');
      await drainOpening(agent, '第一场');
      fixture.push({ kind: 'call', name: 'get_live_product', args: '{"id":"cup-blue"}', check: noCheck });
      fixture.push({ kind: 'text', text: '这一款是小杯，容量是三百五哦', check: (seen) => {
        const at = seen.indexOf('蓝蓝杯多少毫升');
        expect(at).toBeGreaterThan(-1);
        expect(seen.slice(at)).toContain('350');
      } });
      await agent.followup('蓝蓝杯多少毫升？');
      fixture.assertClean('回合 A（明确指向蓝蓝杯）');

      // 回合 B：主反例（连续场次）。共用别名「随行杯」，当前商品是霞红杯：
      // 模型直呼 get（先当前商品 id，再目录外 id）也必须先澄清；list 仍返回可区分候选。
      fixture.push({ kind: 'call', name: 'get_live_product', args: '{"id":"cup-red"}', check: noCheck });
      fixture.push({ kind: 'call', name: 'get_live_product', args: '{"id":"not-in-catalog"}', check: (seen) => {
        expectClarified(seen, '随行杯多少毫升');
      } });
      fixture.push({ kind: 'call', name: 'list_live_products', args: '{}', check: (seen) => {
        expectClarified(seen, '随行杯多少毫升');
      } });
      fixture.push({ kind: 'text', text: '咱家的随行杯有两款，你想要哪一款呀', check: (seen) => {
        expectClarified(seen, '随行杯多少毫升');
        const since = seen.slice(seen.indexOf('随行杯多少毫升')).replace(/\\"/g, '"');
        expect(since).toContain('cup-blue');
        expect(since).toContain('cup-red');
        expect(since).toContain('"current":true');
      } });
      await agent.followup('随行杯多少毫升？');
      fixture.assertClean('回合 B（主反例：共用别名先澄清）');

      // 回合 C：两件商品被各自明确指定——正常比较，事实都返回。
      fixture.push({ kind: 'call', name: 'get_live_product', args: '{"id":"cup-blue"}', check: noCheck });
      fixture.push({ kind: 'call', name: 'get_live_product', args: '{"id":"cup-red"}', check: (seen) => {
        const at = seen.indexOf('海蓝杯和霞红杯哪个容量大');
        expect(at).toBeGreaterThan(-1);
        expect(seen.slice(at)).toContain('350');
      } });
      fixture.push({ kind: 'text', text: '蓝的是三百五，红的是五百二', check: (seen) => {
        const at = seen.indexOf('海蓝杯和霞红杯哪个容量大');
        expect(seen.slice(at)).toContain('350');
        expect(seen.slice(at)).toContain('520');
      } });
      await agent.followup('海蓝杯和霞红杯哪个容量大？');
      fixture.assertClean('回合 C（比较）');

      // 回合 D：「这款」按当前讲解商品（霞红杯）。
      fixture.push({ kind: 'call', name: 'get_live_product', args: '{"id":"cup-red"}', check: noCheck });
      fixture.push({ kind: 'text', text: '这款是五百二的大杯哦', check: (seen) => {
        const at = seen.indexOf('这款多少毫升');
        expect(seen.slice(at)).toContain('520');
      } });
      await agent.followup('这款多少毫升？');
      fixture.assertClean('回合 D（这款=当前商品）');

      // 回合 E：非商品提问不受影响——门控只在商品共用名歧义时生效。
      fixture.push({ kind: 'call', name: 'get_live_product', args: '{"id":"cup-blue"}', check: noCheck });
      fixture.push({ kind: 'text', text: '今天天气真不错呀', check: (seen) => {
        const at = seen.indexOf('今天天气怎么样');
        expect(seen.slice(at)).toContain('350');
      } });
      await agent.followup('今天天气怎么样？');
      fixture.assertClean('回合 E（非商品输入不受门控影响）');

      // 回合 F：缺项——工具照常返回资料（里面没有「防摔」），实话说明由资料边界保证。
      fixture.push({ kind: 'call', name: 'get_live_product', args: '{"id":"cup-red"}', check: noCheck });
      fixture.push({ kind: 'text', text: '资料里没写防不耐摔，我不乱说哦', check: (seen) => {
        const at = seen.indexOf('霞红杯防摔吗');
        expect(seen.slice(at)).toContain('食品级材质');
        expect(CUPS[1]!.details.includes('防摔')).toBe(false);
      } });
      await agent.followup('霞红杯防摔吗？');
      fixture.assertClean('回合 F（缺项资料照常返回）');

      // 回合 G：新会话主反例——同一直播切到新会话（新目录租约/新回合），歧义仍先澄清。
      // 播中 goLive 换会话不重推开场（goLive 的 onAir 分支早返回），所以这里没有开场轮。
      const agent2 = await mountLiveAgent(harness, 'b');
      fixture.push({ kind: 'call', name: 'get_live_product', args: '{"id":"cup-red"}', check: noCheck });
      fixture.push({ kind: 'text', text: '随行杯有两款，你要哪一款呀', check: (seen) => {
        expectClarified(seen, '随行杯容量到底是多少');
      } });
      await agent2.followup('随行杯容量到底是多少？');
      fixture.assertClean('回合 G（新会话主反例）');
      expect(fixture.rounds, '脚本轮次应全部消费').toEqual([]);
    } finally {
      await harness.dispose();
    }
  });
});

describe('productQuestion judgment (pure helper)', () => {
  const judge = async (...inputs: Array<{ participant: string; text: string }>) => {
    const { judgeProductQuestion } = await import('../src/dsh/productQuestion');
    return judgeProductQuestion(inputs, CUPS);
  };

  it('flags a shared alias question as ambiguous with distinguishable candidates', async () => {
    const judgment = await judge({ participant: 'v1', text: '随行杯多少毫升？' });
    expect(judgment).toMatchObject({ kind: 'ambiguous', candidates: { term: '随行杯' } });
    if (judgment.kind === 'ambiguous') {
      expect(judgment.candidates.items.map((item) => item.id).sort()).toEqual(['cup-blue', 'cup-red']);
    }
  });

  it('does not merge different viewers into one clear product', async () => {
    const judgment = await judge(
      { participant: 'v1', text: '随行杯多少毫升？' },
      { participant: 'v2', text: '霞红杯多少钱？' },
    );
    expect(judgment.kind).toBe('ambiguous');
  });

  it('resolves an explicit alias over the current product, per participant', async () => {
    const single = await judge({ participant: 'v1', text: '蓝蓝杯还有吗' });
    expect(single).toMatchObject({ kind: 'explicit', productIds: ['cup-blue'] });
    // B 观众的明确指定不能替 A 观众消解歧义
    const cross = await judge(
      { participant: 'v1', text: '随行杯' },
      { participant: 'v2', text: '蓝蓝杯' },
    );
    expect(cross.kind).toBe('ambiguous');
    // 同一观众混合提及：明确指定优先
    const mixed = await judge({ participant: 'v1', text: '随行杯和蓝蓝杯哪个好' });
    expect(mixed).toMatchObject({ kind: 'explicit', productIds: ['cup-blue'] });
  });

  it('returns explicit comparison and none for non-product or demonstrative input', async () => {
    const compare = await judge({ participant: 'v1', text: '海蓝杯和霞红杯哪个容量大？' });
    expect(compare).toMatchObject({ kind: 'explicit', productIds: ['cup-blue', 'cup-red'] });
    expect((await judge({ participant: 'v1', text: '这款多少毫升？' })).kind).toBe('none');
    expect((await judge({ participant: 'v1', text: '今天天气怎么样？' })).kind).toBe('none');
    expect((await judge()).kind).toBe('none');
  });

  it('normalizes whitespace, and keeps unshared aliases explicit-only', async () => {
    const spaced = await judge({ participant: 'v1', text: ' 随行杯  多少毫升 ？ ' });
    expect(spaced.kind).toBe('ambiguous');
    // 别名只挂在一件商品上时不构成歧义
    const { judgeProductQuestion } = await import('../src/dsh/productQuestion');
    const catalog = [
      { id: 'cup-blue', name: '海蓝杯', aliases: ['蓝蓝杯'] },
      { id: 'cup-red', name: '霞红杯', aliases: ['红红杯'] },
    ];
    expect(judgeProductQuestion([{ participant: 'v1', text: '随行杯多少毫升' }], catalog).kind).toBe('none');
    expect(judgeProductQuestion([{ participant: 'v1', text: '蓝蓝杯多少毫升' }], catalog)).toMatchObject({ kind: 'explicit', productIds: ['cup-blue'] });
  });

  it('renders a spoken-clarify text with names and aliases but no facts', async () => {
    const { judgeProductQuestion, productClarifyText } = await import('../src/dsh/productQuestion');
    const judgment = judgeProductQuestion([{ participant: 'v1', text: '随行杯多少毫升' }], CUPS);
    expect(judgment.kind).toBe('ambiguous');
    if (judgment.kind === 'ambiguous') {
      const text = productClarifyText(judgment.candidates);
      expect(text).toContain(CLARIFY_MARKER);
      expect(text).toContain('海蓝杯');
      expect(text).toContain('霞红杯');
      expect(text).toContain('蓝蓝杯');
      expect(text).toContain('红红杯');
      expect(text).not.toContain('350');
      expect(text).not.toContain('520');
    }
  });
});
