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
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry';
import AgentPreset from '@deepseek-ai/dsh-agent-preset';
import * as Persona from '@deepseek-ai/dsh-persona';

// FR-04 / AC-05「歧义先澄清」红绿回归：真实 Harness SDK（0.2.2-rc.1）工具入口。
// 反例来自 ../feat019-unified-check-sk0bno7a/metadata/real-stage-product-edges.json：
// 海蓝杯（蓝蓝杯，350mL）与霞红杯（红红杯，520mL）共用别名「随行杯」；当前讲解商品是霞红杯。
// 问「随行杯多少毫升？」时，模型即使直呼 get_live_product（含目录中任一 id），也必须先拿到
// 「先澄清是哪一款」的可区分候选（名称+别名），不得拿到任何一款的容量事实。

const CLARIFY_MARKER = '澄清是哪一款';

type RoundAction =
  | { kind: 'call'; name: string; args: string; check: (seen: string) => void }
  | { kind: 'text'; text: string; check: (seen: string) => void };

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
    yield { type: 'block-start', index: 0, blockType: block.type };
    yield { type: 'block-end', index: 0, block };
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    yield { type: 'finish', reason: { kind: action.kind === 'call' ? 'tool-calls' : 'stop' } };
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
