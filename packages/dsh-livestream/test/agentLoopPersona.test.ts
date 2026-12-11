import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile, mkdir, readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { Context } from '@deepseek-ai/cordis';
import Loader from '@deepseek-ai/cordis-plugin-loader';
import Group from '@deepseek-ai/cordis-plugin-group';
import LlmRuntime from '@deepseek-ai/dsh-llm';
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai';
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
import { DEFAULT_LIVE_PERSONA } from '../src/shared/operations';

/**
 * FEAT-019 验收补差（AC-02）：原生 Harness AgentLoop 实际进入 adapter 的旅程。
 *
 * 既有 queryPreset.test.ts 覆盖 preset 装配层（systemPrompt.assemble）；这里补的是
 * 下一层：真实 AgentLoop 驱动一个回合，经真实 dsh-llm / dsh-llm-pi-ai adapter 发出
 * SDK 请求，由本地回环 anthropic-messages 替身记录「实际系统提示 + 实际工具数组」。
 * 通过实际注册的 operations、onair 和 workbench 路由保存人设、开场及收尾。
 * 两路主直播预设（dsh-livestream×bilibili、dsh-livestream-douyin×douyin）各跑一条：
 * 默认场 → 保存 A 后新场用 A → 播中保存 B 仍 A → 下一场用 B；逐请求核对平台规则、
 * 工具权限一致与人设默认身份退出。模型与声音都是本地替身/本机语音，不虚构外部模型。
 */

interface RecordedRequest {
  system: string;
  tools: string[];
  /** 请求消息原文（JSON）：标记匹配与证据都用它，不假设 adapter 的分块形状 */
  messagesJson: string;
  at: number;
}

const sse = (frames: Array<Record<string, unknown>>) => frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');

describe('native AgentLoop reaches the adapter with the frozen persona (FEAT-019 AC-02)', () => {
  it.each([
    { preset: 'dsh-livestream', platform: 'bilibili', platformMarker: '你正在 B 站直播间当主播', accountTools: ['view_profile', 'send_dm'], defaultPersona: DEFAULT_LIVE_PERSONA },
    { preset: 'dsh-livestream-douyin', platform: 'douyin', platformMarker: '当前是抖音只读接入 / 本地舞台', accountTools: [], defaultPersona: '你是大肥鱼：DeepSeek 的鲸鱼娘形象，一个住在电脑里的 AI；主人是你的搭档。' },
  ] as const)('records actual SDK requests across A/B shows in $preset', async ({ preset, platform, platformMarker, accountTools, defaultPersona }) => {
    vi.resetModules();
    const previous = { ...process.env };
    // 物理临时目录：macOS 的 /var→/private/var 符号链接会触发运营资料目录的 realpath 守卫
    const dir = await mkdtemp(join(realpathSync(tmpdir()), 'dsh-loop-persona-'));
    const requests: RecordedRequest[] = [];
    const model: Server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
        const system = typeof body.system === 'string'
          ? body.system
          : Array.isArray(body.system) ? body.system.map((block: { text?: unknown }) => (block && typeof block.text === 'string' ? block.text : '')).join('\n') : '';
        requests.push({
          system,
          tools: Array.isArray(body.tools) ? body.tools.map((tool: { name?: unknown }) => String(tool.name)) : [],
          messagesJson: JSON.stringify(body.messages ?? []),
          at: Date.now(),
        });
        res.end(sse([
          { type: 'message_start', message: { id: 'msg_loop_fixture', type: 'message', role: 'assistant', model: 'loop-fixture', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好的，收到。' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } },
          { type: 'message_stop' },
        ]));
      });
    });
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
    const address = model.address();
    if (!address || typeof address === 'string') throw new Error('loopback model unavailable');
    process.env.DSH_HOME = dir;
    process.env.DSH_LIVESTREAM_PACKAGE_DIR = dir;
    process.env.GLM_CODING_PLAN_API_KEY = 'fake-key';
    process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL = '0';
    // 本机语音后端：回合回复走本地合成，不接外部服务
    process.env.DSH_LIVESTREAM_TTS_BACKEND = 'macos';
    // 回环替身 provider 的凭据环境变量（与 start.mjs 的 fixture 同款做法）
    process.env.DSH_LOOP_PERSONA_MODEL_KEY = 'synthetic';
    const ctx: any = new Context();
    let runtime: typeof import('../src/dsh/runtime') | undefined;
    try {
      await ctx.plugin(Loader);
      ctx.loader.builtins.group = Group;
      ctx.loader.builtins.persona = Persona;
      await ctx.plugin(LlmRuntime);
      await ctx.plugin(LlmPiAi, { providers: { fixture: { api: 'anthropic-messages', baseURL: `http://127.0.0.1:${address.port}`, apiKeyEnv: 'DSH_LOOP_PERSONA_MODEL_KEY', cacheRetention: 'none', models: [{ id: 'model' }] } } });
      await ctx.plugin(SessionStore);
      await ctx.plugin(SessionProjectionRegistry);
      await ctx.plugin(SystemPrompt, { personaPrefix: '' });
      await ctx.plugin(ToolRuntime);
      await ctx.plugin(NativeToolExecutor);
      await ctx.plugin(AgentRegistry);
      await ctx.plugin(AgentLoop, { agents: [] });
      await ctx.plugin(AgentPresets, { default: preset });
      runtime = await import('../src/dsh/runtime');
      const actualAgent = await import('../src/dsh/agent');
      ctx.loader.builtins.livestreamAgent = actualAgent;
      const patch = parse(await readFile('cordis.patch.yml', 'utf8')) as Array<{ insert: any[] }>;
      const actual = patch.flatMap((item) => item.insert ?? []).find((item) => item.config?.id === preset);
      expect(actual).toBeDefined();
      const config = structuredClone(actual.config);
      for (const row of config.plugins) {
        if (row.name === '@deepseek-ai/dsh-persona') row.name = 'cordis:persona';
        if (row.name === 'dsh-livestream/agent') row.name = 'cordis:livestreamAgent';
      }
      await ctx.plugin(AgentPreset, config);
      // AgentSetup 的返回值会被当作 commit 调用；预设挂载不返回任何东西
      const mount = async (scope: any) => { await ctx.agentPresets.mount(scope, preset); };
      runtime.updateSettings({ livePlatform: platform });
      runtime.show.setPlatform(platform);

      const routes = new Map<string, (request: Request) => Promise<Response> | Response>();
      const host = await import('../src/dsh/index');
      host.apply({
        effect(effect: () => unknown, label?: string) {
          if (label === 'operations' || label === 'onair' || label === 'workbench') effect();
        },
        get: (name: string) => name === 'agents' ? ctx.agents : undefined,
        provide() {},
        connection: { fetch: { register(route: { path: string; fetch: (request: Request) => Promise<Response> | Response }) {
          routes.set(route.path, route.fetch);
          return () => {};
        } } },
      });
      const post = async (path: string, body: object) => {
        const route = routes.get(`/api/dsh-livestream/${path}`);
        if (!route) throw new Error(`missing fixture route ${path}`);
        const response = await route(new Request(`http://127.0.0.1/api/dsh-livestream/${path}`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        }));
        const result = await response.json();
        expect(response.status, `${path}: ${JSON.stringify(result)}`).toBe(200);
        return result;
      };

      // registry 入口建会话（factory 由 AgentLoop 提供并接 setup）：真回环驱动 + 预设挂载
      const createShowAgent = async (id: string) => {
        const handle = await ctx.agents.create({
          sessionId: SessionId(id),
          agentOptions: { provider: 'fixture', model: 'model' },
          setup: mount,
        });
        return handle.agent;
      };
      const startShow = async (sessionId: string) => {
        const { show } = await post('onair', { sessionId, intent: 'platform' });
        expect(show).toMatchObject({ onAir: true, brainSession: sessionId });
      };
      const endShow = async () => {
        const result = await post('workbench', { action: 'stop-show' });
        expect(result).toMatchObject({ servicesStopped: true, operations: [] });
        expect(runtime!.show.isOnAir).toBe(false);
      };
      const turn = async (agent: any, marker: string) => {
        const sent = await runtime.hooks.push(agent.session.id, marker);
        expect(sent, `push ${marker}`).toBe(true);
        // 轮询替身：等到带有本标记的请求真正到达 adapter（确定性等待，非固定延时）
        for (let i = 0; i < 200; i++) {
          if (requests.some((request) => request.messagesJson.includes(marker))) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error(`adapter request for ${marker} never arrived; requests=${JSON.stringify(requests.map((request) => request.messagesJson.slice(0, 60)))}`);
      };
      const requestFor = (marker: string): RecordedRequest => {
        const match = requests.filter((request) => request.messagesJson.includes(marker)).at(-1);
        expect(match, `recorded request ${marker}`).toBeTruthy();
        return match!;
      };

      // 场次一：未保存人设 → 实际请求展开默认鲸鱼娘身份
      const first = await createShowAgent('loop-default');
      await startShow(first.session.id);
      await turn(first, '巡查一：默认场');
      const baseline = requestFor('巡查一：默认场');
      expect(baseline.system).toContain(defaultPersona);
      expect(baseline.system).toContain(platformMarker);
      expect(baseline.system).not.toContain('{{');
      const baselineTools = baseline.tools;

      // 保存 A，结束后开 A 场：实际请求用 A 人设，默认身份退出，平台规则仍在
      await post('operations', { domain: 'script', expectedRevision: 0, text: 'A 场话术', opening: '', persona: `A场人设（${preset}）：环带轨道站的火星猫娘` });
      await endShow();
      const second = await createShowAgent('loop-show-a');
      await startShow(second.session.id);
      await turn(second, '巡查二：A 场');
      const withA = requestFor('巡查二：A 场');
      expect(withA.system).toContain(`A场人设（${preset}）：环带轨道站的火星猫娘`);
      expect(withA.system).not.toContain(defaultPersona);
      expect(withA.system).toContain(platformMarker);
      expect(withA.system).not.toContain('{{');
      expect(withA.tools).toEqual(baselineTools);

      // 播中保存 B：本场后续请求仍用 A（快照冻结）
      await post('operations', { domain: 'script', expectedRevision: 1, text: 'B 场话术', opening: '', persona: `B场人设（${preset}）：深海鱼妖` });
      await turn(second, '巡查三：播中保存 B 后');
      const stillA = requestFor('巡查三：播中保存 B 后');
      expect(stillA.system).toContain(`A场人设（${preset}）：环带轨道站的火星猫娘`);
      expect(stillA.system).not.toContain(`B场人设（${preset}）`);
      expect(stillA.tools).toEqual(baselineTools);

      // 结束后开 B 场：实际请求用 B 人设；用户人设里的 {{…}} 原样保留、不二次展开
      await endShow();
      const third = await createShowAgent('loop-show-b');
      await startShow(third.session.id);
      await turn(third, '巡查四：B 场');
      const withB = requestFor('巡查四：B 场');
      expect(withB.system).toContain(`B场人设（${preset}）`);
      expect(withB.system).not.toContain(`A场人设（${preset}）`);
      expect(withB.tools).toEqual(baselineTools);

      // 平台权限逐次核对：B 站场带账号工具，抖音只读场不带；两路都只有本场授权集合
      for (const request of [baseline, withA, stillA, withB]) {
        for (const name of accountTools) expect(request.tools, `${preset} ${name}`).toContain(name);
        expect(request.tools).toContain('show_stats');
        if (platform === 'douyin') for (const name of ['send_dm', 'view_profile', 'like', 'game_side']) expect(request.tools).not.toContain(name);
      }
      expect(baseline.system).not.toContain(`A场人设`);

      // 证据：所用预设与实际到达 adapter 的模型请求（无凭据，产品文本）
      const evidenceDir = process.env.DSH_LOOP_PERSONA_EVIDENCE;
      if (evidenceDir) {
        await mkdir(evidenceDir, { recursive: true });
        await writeFile(join(evidenceDir, `agentloop-requests-${preset}.json`), JSON.stringify({
          preset, platform, model: 'loop-fixture (local deterministic stand-in)', voice: 'macOS 本机语音（macos backend）',
          routes: ['POST operations', 'POST onair', 'POST workbench stop-show'],
          defaultPersona,
          requests: [baseline, withA, stillA, withB].map((request) => ({
            messagesJson: request.messagesJson, system: request.system, tools: request.tools, at: request.at,
          })),
        }, null, 2));
      }
      await endShow();
    } finally {
      try { runtime?.show?.dispose?.(); } catch { /* already disposed */ }
      await ctx.fiber.dispose();
      process.env = previous;
      model.closeAllConnections();
      await new Promise<void>((resolve) => model.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  }, 180000);
});
