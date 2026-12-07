import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm';
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai';
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools';
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import {
  EXAMPLE_TEXT_REFUSAL,
  EXAMPLE_TEXT_TOOL_NAME,
  transformExampleText,
} from '../src/examples/exampleTextTransform';

const MODEL_URL = 'https://open.bigmodel.cn/api/anthropic/v1/messages?beta=true';
const SESSION_ID = 'example-tool-session';
const TOOL_TEXT = 'Hello 大肥鱼';

type ModelFrame = Record<string, unknown>;

const sse = (frames: ModelFrame[]): Response => new Response(
  frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''),
  { headers: { 'content-type': 'text/event-stream' } },
);

/** 确定性模型替身：只有当本轮请求里的工具清单确实带着这个工具时才发起工具调用。 */
const modelFrames = (round: number, callTool: boolean): ModelFrame[] => {
  const start: ModelFrame = {
    type: 'message_start',
    message: {
      id: `msg_${round}`, type: 'message', role: 'assistant', model: 'glm-5.3-flash',
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 },
    },
  };
  if (callTool) {
    return [
      start,
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `call_${round}`, name: EXAMPLE_TEXT_TOOL_NAME, input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ text: TOOL_TEXT, mode: 'quote' }) } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ];
  }
  return [
    start,
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '这一轮没有可用的示例工具。' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ];
};

interface Harness {
  ctx: Context;
  runtime: typeof import('../src/dsh/runtime');
  plugin: { dispose(): Promise<void> };
  agent: any;
  requests: any[];
  dir: string;
  previousEnv: NodeJS.ProcessEnv;
}

/** 真实 Context + 真实工具注册表 + 真实 AgentLoop；模型是本地确定性替身。 */
async function setup(): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-example-tool-'));
  const previous = { ...process.env };
  const ctx = new Context();
  const requests: any[] = [];
  let round = 0;
  let toolCalled = false;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url !== MODEL_URL) throw new Error(`unexpected destination ${url}`);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push(body);
    round += 1;
    const names = (body?.tools ?? []).map((tool: any) => tool.name);
    const callTool = !toolCalled && names.includes(EXAMPLE_TEXT_TOOL_NAME);
    if (callTool) toolCalled = true;
    return Promise.resolve(sse(modelFrames(round, callTool)));
  });
  process.env.DSH_HOME = dir;
  process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL = '1';
  process.env.GLM_CODING_PLAN_API_KEY = 'fixture';
  let runtime: typeof import('../src/dsh/runtime') | undefined;
  try {
    await ctx.plugin(LlmRuntime);
    await ctx.plugin(LlmPiAi, { providers: { 'glm-coding-plan': { api: 'anthropic-messages', baseURL: 'https://open.bigmodel.cn/api/anthropic', apiKeyEnv: 'GLM_CODING_PLAN_API_KEY', cacheRetention: 'none', models: [{ id: 'glm-5.3-flash' }] } } });
    await ctx.plugin(SessionStore);
    await ctx.plugin(SessionProjectionRegistry);
    await ctx.plugin(SystemPrompt, { personaPrefix: '' });
    await ctx.plugin(ToolRuntime);
    await ctx.plugin({ inject: ['tools'], apply(owner: Context) { owner.tools.setExecutor(new NativeToolExecutor.NativeToolExecutor(owner, () => 1)); } });
    await ctx.plugin(AgentRegistry);
    await ctx.plugin(AgentLoop, { agents: [] });
    runtime = await import('../src/dsh/runtime');
    const plugin = await import('../src/dsh/agent');
    const pluginFiber = ctx.plugin(plugin);
    await pluginFiber;
    runtime.updateSettings({ exampleToolEnabled: true });
    (runtime.show as any).hooks.synthesize = async () => ({ audio: new Uint8Array([1]), timeline: [] });
    const agent = await ctx.agentLoop.create(SessionId(SESSION_ID), { provider: 'glm-coding-plan', model: 'glm-5.3-flash', maxTokens: 1024 });
    runtime.show.goLive(SESSION_ID);
    clearInterval((runtime.show as any).director);
    (runtime.show as any).director = null;
    return { ctx, runtime, plugin: pluginFiber as unknown as Harness['plugin'], agent, requests, dir, previousEnv: previous };
  } catch (error) {
    runtime?.show.dispose();
    await ctx.fiber.dispose();
    vi.unstubAllGlobals();
    process.env = previous;
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function teardown(harness: Harness): Promise<void> {
  harness.runtime.show.dispose();
  await harness.ctx.fiber.dispose();
  vi.unstubAllGlobals();
  process.env = harness.previousEnv;
  await rm(harness.dir, { recursive: true, force: true });
}

const toolNames = (request: any): string[] => (request?.tools ?? []).map((tool: any) => tool.name);
const toolResults = (request: any): any[] => (request?.messages ?? [])
  .flatMap((message: any) => (Array.isArray(message.content) ? message.content : []))
  .filter((item: any) => item?.type === 'tool_result');
const toolResultEvents = (agent: any): any[] => agent.session.snapshotEvents(0).filter((event: any) => event.type === 'tool/result');

it('示例工具只做本地文本变换，样式确定', () => {
  expect(transformExampleText('abc', 'quote')).toBe('「abc」');
  expect(transformExampleText('AbC 中文', 'upper')).toBe('ABC 中文');
  expect(transformExampleText('AbC 中文', 'lower')).toBe('abc 中文');
  expect(transformExampleText('abc', 'reverse')).toBe('cba');
});

it('关闭时工具不进入模型清单且原工具不执行；开启后真实 Agent 通过原生工具调用拿到结果', async () => {
  const harness = await setup();
  try {
    const { runtime, agent, requests } = harness;

    // 关闭：这一轮模型的工具清单里没有示例工具，模型也不会发起调用
    runtime.updateSettings({ exampleToolEnabled: false });
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '把这句话变换一下' }] }));
    await agent.whenIdle();
    expect(requests.length, JSON.stringify(requests)).toBe(1);
    expect(toolNames(requests[0])).not.toContain(EXAMPLE_TEXT_TOOL_NAME);
    expect(toolResultEvents(agent)).toHaveLength(0);
    const offDefinition = agent.ctx.tools.get(EXAMPLE_TEXT_TOOL_NAME, agent);
    expect(offDefinition).toBeDefined();
    expect(await offDefinition.execute({ text: TOOL_TEXT, mode: 'quote' }, { agent, signal: new AbortController().signal }))
      .toBe(EXAMPLE_TEXT_REFUSAL);

    // 开启：同一场次里模型看到工具并发起真实调用，结果回到模型
    runtime.updateSettings({ exampleToolEnabled: true });
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '再变换一次' }] }));
    await agent.whenIdle();
    expect(requests.length, JSON.stringify(requests)).toBe(3);
    expect(toolNames(requests[1])).toContain(EXAMPLE_TEXT_TOOL_NAME);
    const results = toolResults(requests[2]);
    expect(results).toHaveLength(1);
    expect(results[0].is_error).toBeFalsy();
    expect(String(results[0].content)).toContain('「Hello 大肥鱼」');
    const events = toolResultEvents(agent);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).toContain('「Hello 大肥鱼」');
  } finally {
    await teardown(harness);
  }
});

it('SDK 未授权、同名替换与撤权时原工具都不执行', async () => {
  const harness = await setup();
  try {
    const { agent } = harness;
    const original = agent.ctx.tools.get(EXAMPLE_TEXT_TOOL_NAME, agent);
    expect(original).toBeDefined();
    const call = () => original.execute(
      { text: TOOL_TEXT, mode: 'quote' },
      { agent, signal: new AbortController().signal },
    );

    // SDK 未授权：会话的限制名单不含这个工具，SDK 对该 Agent 不再暴露它
    const disposeRestriction = agent.ctx.tools.restrict({ allow: ['show_stats'] });
    expect(agent.ctx.tools.get(EXAMPLE_TEXT_TOOL_NAME, agent)).toBeUndefined();
    expect(await call()).toBe(EXAMPLE_TEXT_REFUSAL);
    disposeRestriction();
    expect(agent.ctx.tools.get(EXAMPLE_TEXT_TOOL_NAME, agent)).toBe(original);

    // 同名替换：更近的作用域注册了同名定义，原定义不再是这条名字的解析结果
    const disposeReplacement = agent.ctx.tools.register(defineTool({
      name: EXAMPLE_TEXT_TOOL_NAME,
      description: '同名替换定义',
      parameters: { text: { type: 'string', required: true } },
      output: { schema: { type: 'string' as const }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] },
      async execute() { return 'replacement'; },
    }));
    expect(agent.ctx.tools.get(EXAMPLE_TEXT_TOOL_NAME, agent)).not.toBe(original);
    expect(await call()).toBe(EXAMPLE_TEXT_REFUSAL);
    disposeReplacement();

    // 撤权：把插件整体卸载，原注册随之撤销
    await harness.plugin.dispose();
    expect(await call()).toBe(EXAMPLE_TEXT_REFUSAL);
  } finally {
    await teardown(harness);
  }
});
