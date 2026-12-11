import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { Context } from '@deepseek-ai/cordis';
import Loader from '@deepseek-ai/cordis-plugin-loader';
import Group from '@deepseek-ai/cordis-plugin-group';
import LlmRuntime from '@deepseek-ai/dsh-llm';
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native';
import AgentRegistry, { assembleContextFor } from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry';
import AgentPreset from '@deepseek-ai/dsh-agent-preset';
import * as Persona from '@deepseek-ai/dsh-persona';

describe('actual livestream preset composition', () => {
  it.each([
    { mode: 'bilibili', preset: 'dsh-livestream', local: false, hasBili: true },
    { mode: 'douyin', preset: 'dsh-livestream-douyin', local: false, hasBili: false },
    { mode: 'bilibili', preset: 'dsh-livestream', local: true, hasBili: false },
  ] as const)('$preset in $mode, local=$local', async ({ mode, preset, local, hasBili }) => {
    vi.resetModules();
    const previous = { ...process.env };
    const dir = await mkdtemp(join(tmpdir(), 'query-preset-'));
    process.env.DSH_HOME = dir;
    process.env.GLM_CODING_PLAN_API_KEY = 'fake-key';
    process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL = local ? '1' : '0';
    const ctx = new Context();
    let runtime: typeof import('../src/dsh/runtime') | undefined;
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
      await ctx.plugin(AgentPresets, { default: preset });
      runtime = await import('../src/dsh/runtime');
      const actualAgent = await import('../src/dsh/agent');
      ctx.loader.builtins.livestreamAgent = actualAgent;
      const patch = parse(await readFile('cordis.patch.yml', 'utf8')) as Array<{ insert: any[] }>;
      const actual = patch.flatMap((item) => item.insert ?? []).find((item) => item.config?.id === preset);
      expect(actual).toBeDefined();
      // Only resolve the two actual modules to in-process Loader builtins, so this
      // test uses current source instead of the live installation's lib symlink.
      const config = structuredClone(actual.config);
      for (const row of config.plugins) {
        if (row.name === '@deepseek-ai/dsh-persona') row.name = 'cordis:persona';
        if (row.name === 'dsh-livestream/agent') row.name = 'cordis:livestreamAgent';
      }
      await ctx.plugin(AgentPreset, config);
      const handle = await ctx.agents.create({
        sessionId: SessionId(`preset-${mode}-${local}`),
        agentOptions: { provider: 'fixture', model: 'fixture' },
        setup: async (scope) => { await ctx.agentPresets.mount(scope, preset); },
      });
      const agent = handle.agent;
      runtime.updateSettings({ livePlatform: mode, readOnlyQueries: { weather: true, publicSearch: true } });
      runtime.show.setPlatform(mode);
      runtime.show.goLive(agent.session.id);
      const toolSet = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal });
      const schemas = ctx.tools.schemas(agent, toolSet);
      const tools = schemas.map((tool) => tool.name);
      expect(tools).toEqual(expect.arrayContaining(['show_stats', 'weather_lookup', 'public_search']));
      expect(tools.includes('view_profile')).toBe(hasBili);
      const prompt = await ctx.systemPrompt.assemble(assembleContextFor(agent));
      const text = prompt.sections.map((section) => section.text).join('\n');
      expect(text).toContain('查询工具实际可用时');
      expect(text).toContain('weather_lookup');
      expect(text).toContain('原文');
      expect(text).toContain('来源名');
      expect(text).toContain('时间限制');
      expect(text).toContain('不朗读长链接');
      expect(text).toContain('实况和预报');
      expect(text).toContain('limited、unknown');
      expect(text).toContain('查询证据保留来源');
      expect(text).toContain('预报日期不明确先澄清');
      expect(text).toContain('当前天气无需预报日期');
      const rendered = renderPrompt(prompt);
      expect(rendered).toContain('天气问题不要调用商品或门店工具');
      expect(rendered).not.toContain('本场天气查询开关已关闭');
      const publicSchema = JSON.stringify(schemas.find((tool) => tool.name === 'public_search'));
      expect(publicSchema).toContain('原文');
      expect(publicSchema).toContain('70');
      expect(publicSchema).toContain('逐字复制');
      expect(publicSchema).toContain('不得改写');
      expect(text).not.toContain('仅可用 show_stats');
      toolSet.dispose();
      runtime.updateSettings({ readOnlyQueries: { weather: false, publicSearch: false } });
      const disabled = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal });
      const disabledTools = ctx.tools.schemas(agent, disabled).map((tool) => tool.name);
      expect(disabledTools).not.toContain('weather_lookup');
      expect(disabledTools).not.toContain('public_search');
      disabled.dispose();
      const disabledPrompt = await ctx.systemPrompt.assemble(assembleContextFor(agent));
      expect(renderPrompt(disabledPrompt)).toContain('本场天气查询开关已关闭');
    } finally {
      runtime?.show.dispose();
      await ctx.fiber.dispose();
      process.env = previous;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('freezes the saved persona per live session: A holds during the show, B applies next show, clearing restores the original identity', async () => {
    vi.resetModules();
    const previous = { ...process.env };
    const dir = await mkdtemp(join(tmpdir(), 'persona-preset-'));
    process.env.DSH_HOME = dir;
    process.env.GLM_CODING_PLAN_API_KEY = 'fake-key';
    process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL = '0';
    const ctx = new Context();
    let runtime: typeof import('../src/dsh/runtime') | undefined;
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
      const config = structuredClone(actual.config);
      for (const row of config.plugins) {
        if (row.name === '@deepseek-ai/dsh-persona') row.name = 'cordis:persona';
        if (row.name === 'dsh-livestream/agent') row.name = 'cordis:livestreamAgent';
      }
      await ctx.plugin(AgentPreset, config);
      const mount = async (scope: any) => { await ctx.agentPresets.mount(scope, 'dsh-livestream'); };
      const handle = await ctx.agents.create({
        sessionId: SessionId('persona-live'),
        agentOptions: { provider: 'fixture', model: 'fixture' },
        setup: mount,
      });
      const agent = handle.agent;
      runtime!.updateSettings({ livePlatform: 'bilibili' });
      runtime!.show.setPlatform('bilibili');
      runtime!.show.goLive(agent.session.id);
      const assemble = async (target: Parameters<typeof assembleContextFor>[0]) =>
        renderPrompt(await ctx.systemPrompt.assemble(assembleContextFor(target)));
      const defaultText = await assemble(agent);
      // 未保存人设：默认身份句原文展开，占位符不残留
      expect(defaultText).toContain('你是大肥鱼：DeepSeek 的鲸鱼娘形象，一个住在电脑里的 AI。');
      expect(defaultText).not.toContain('{{');
      const defaultTools = ctx.tools.schemas(agent, await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal })).map((tool) => tool.name).sort();

      // A 场：开播快照冻结 A 人设 → 系统提示用 A，默认身份句退出，平台规则仍在
      runtime!.setActiveOperations({ sessionId: agent.session.id, script: { revision: 1, text: 'A场话术', persona: 'A场人设：火星猫娘' }, productId: null });
      const withA = await assemble(agent);
      expect(withA).toContain('A场人设：火星猫娘');
      expect(withA).not.toContain('你是大肥鱼：DeepSeek 的鲸鱼娘形象，一个住在电脑里的 AI。');
      expect(withA).not.toContain('{{');
      expect(withA).toContain('你正在 B 站直播间当主播');
      expect(withA).toContain('weather_lookup');
      const withATools = ctx.tools.schemas(agent, await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal })).map((tool) => tool.name).sort();
      expect(withATools).toEqual(defaultTools);

      // 播中保存 B：本场快照不变，仍是 A
      runtime!.operations.save({ domain: 'script', expectedRevision: runtime!.operations.view().script.revision, text: 'B场话术', persona: 'B场人设：深海鱼妖' });
      expect(await assemble(agent)).toContain('A场人设：火星猫娘');

      // 下一场开播取 B（旧值退场）；用户人设里的 {{…}} 原样保留
      runtime!.setActiveOperations({ sessionId: agent.session.id, script: { revision: 2, text: 'B场话术', persona: 'B场人设 {{游戏}}' }, productId: null });
      const withB = await assemble(agent);
      expect(withB).toContain('B场人设 {{游戏}}');
      expect(withB).not.toContain('A场人设');

      // 其他会话拿不到主人人设：同一 preset 下未开播的旁观会话始终默认身份，工具集合一致
      const bystander = await ctx.agents.create({
        sessionId: SessionId('persona-bystander'),
        agentOptions: { provider: 'fixture', model: 'fixture' },
        setup: mount,
      });
      const bystanderText = await assemble(bystander.agent);
      expect(bystanderText).toContain('你是大肥鱼：DeepSeek 的鲸鱼娘形象，一个住在电脑里的 AI。');
      expect(bystanderText).not.toContain('B场人设');
      expect(bystanderText).not.toContain('A场人设');
      expect(bystanderText).not.toContain('{{');
      const bystanderTools = ctx.tools.schemas(bystander.agent, await ctx.tools.resolve({ agent: bystander.agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal })).map((tool) => tool.name).sort();
      // 未开播会话没有按场次门控的直播工具，但 preset 基础工具面完好，且不受人设变化影响
      expect(bystanderTools).toContain('show_stats');
      expect(bystanderTools).not.toEqual(expect.arrayContaining(['view_profile', 'game_side', 'game_state']));
      expect(bystanderTools).not.toContain('list_live_products');

      // 显式清空（空串）：恢复默认鲸鱼娘
      runtime!.setActiveOperations({ sessionId: agent.session.id, script: { revision: 3, text: 'B场话术', persona: '' }, productId: null });
      const reset = await assemble(agent);
      expect(reset).toContain('你是大肥鱼：DeepSeek 的鲸鱼娘形象，一个住在电脑里的 AI。');
      expect(reset).not.toContain('B场人设');
    } finally {
      runtime?.show.dispose();
      await ctx.fiber.dispose();
      process.env = previous;
      await rm(dir, { recursive: true, force: true });
    }
  });

  interface PresetStack {
    ctx: any;
    runtime: typeof import('../src/dsh/runtime');
    mount: (scope: any) => Promise<void>;
    cleanup: () => Promise<void>;
  }

  /** 真实宿主栈装配（与本文件既有用例同一接线）：隔离 DSH_HOME、物理 TMPDIR、指定预设。 */
  const buildStack = async (presetId: string, local: boolean): Promise<PresetStack> => {
    vi.resetModules();
    const previous = { ...process.env };
    // 物理临时目录：macOS 的 /var→/private/var 符号链接会触发运营资料目录的 realpath 守卫
    const dir = await mkdtemp(join(realpathSync(tmpdir()), 'dsh-preset-honest-'));
    process.env.DSH_HOME = dir;
    process.env.GLM_CODING_PLAN_API_KEY = 'fake-key';
    process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL = local ? '1' : '0';
    const ctx: any = new Context();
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
    await ctx.plugin(AgentPresets, { default: presetId });
    const runtime = await import('../src/dsh/runtime');
    const actualAgent = await import('../src/dsh/agent');
    ctx.loader.builtins.livestreamAgent = actualAgent;
    const patch = parse(await readFile('cordis.patch.yml', 'utf8')) as Array<{ insert: any[] }>;
    const actual = patch.flatMap((item) => item.insert ?? []).find((item) => item.config?.id === presetId);
    expect(actual).toBeDefined();
    const config = structuredClone(actual.config);
    for (const row of config.plugins) {
      if (row.name === '@deepseek-ai/dsh-persona') row.name = 'cordis:persona';
      if (row.name === 'dsh-livestream/agent') row.name = 'cordis:livestreamAgent';
    }
    await ctx.plugin(AgentPreset, config);
    return {
      ctx,
      runtime,
      mount: async (scope: any) => { await ctx.agentPresets.mount(scope, presetId); },
      cleanup: async () => {
        runtime.show.dispose();
        await ctx.fiber.dispose();
        process.env = previous;
        await rm(dir, { recursive: true, force: true });
      },
    };
  };

  it.each(['dsh-livestream', 'dsh-livestream-douyin'])('offline session reports no active source for %s', async (preset) => {
    const { ctx, runtime, mount, cleanup } = await buildStack(preset, false);
    try {
      runtime.updateSettings({ livePlatform: 'bilibili' });
      const { agent } = await ctx.agents.create({ sessionId: SessionId(`offline-${preset}`),
        agentOptions: { provider: 'fixture', model: 'fixture' }, setup: mount });
      const signal = new AbortController().signal;
      const prompt = renderPrompt(await ctx.systemPrompt.assemble({ ...assembleContextFor(agent), signal }));
      expect(prompt).toContain('当前会话没有活动直播或平台接入');
      expect(prompt).not.toContain('你正在 B 站直播间当主播');
      expect(prompt).not.toContain('插件读取主人选择的直播间事件');
      const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal });
      try {
        const names = ctx.tools.schemas(agent, set).map((v: { name: string }) => v.name);
        for (const name of ['send_dm', 'game_side', 'play_video']) expect(names).not.toContain(name);
      } finally { set.dispose(); }
    } finally { await cleanup(); }
  }, 30000);

  it('rehearsal preset prompt names only the tools the SDK offers, on and off (AC-01/AC-04/AC-06)', async () => {
    const stack = await buildStack('dsh-livestream', true);
    const { ctx, runtime } = stack;
    try {
      const handle = await ctx.agents.create({
        sessionId: SessionId('rehearsal-honest'),
        agentOptions: { provider: 'fixture', model: 'fixture' },
        setup: stack.mount,
      });
      const agent = handle.agent;
      runtime.updateSettings({ livePlatform: 'bilibili' });
      runtime.show.setPlatform('bilibili');
      const offered = async (): Promise<string[]> => {
        const toolSet = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal });
        const names = ctx.tools.schemas(agent, toolSet).map((tool: { name: string }) => tool.name).sort();
        toolSet.dispose();
        return names;
      };
      const promptText = async (): Promise<string> => {
        const prompt = await ctx.systemPrompt.assemble(assembleContextFor(agent));
        return renderPrompt(prompt);
      };
      // 正式 B 站场的账号/私信/详情字幕/游戏工具：彩排里既不注册也不得宣称
      const formalClaims = ['send_dm', 'watch_video', 'game_side', 'game_state', 'view_profile', 'like', 'coin', 'favorite', 'post_comment', 'read_comments', 'post_dynamic', 'check_inbox', 'read_dm', 'follow', 'my_fans', 'delete_comment', 'mute', 'unmute', 'set_live_title'] as const;

      // 关：正式能力句不得出现，占位符必须展开，与 SDK offeredTools 一致
      let text = await promptText();
      let tools = await offered();
      expect(tools).not.toContain('play_video');
      for (const claim of formalClaims) expect(text).not.toContain(claim);
      expect(text).not.toContain('开播账号你也可以自己用');
      expect(text).not.toContain('{{');
      expect(text).toContain('本场未开启视频点播');

      // 开（可信活动会话开播）：提示与 SDK 集合都只有匿名三件套，正式工具不回来
      runtime.updateSettings({ rehearsalVideoEnabled: true });
      runtime.show.goLive(agent.session.id);
      text = await promptText();
      tools = await offered();
      for (const name of ['search_videos', 'play_video', 'stop_video']) {
        expect(tools).toContain(name);
        expect(text).toContain(name);
      }
      expect(tools).not.toContain('watch_video');
      for (const claim of formalClaims) expect(text).not.toContain(claim);
      expect(text).toContain('本场开启了匿名 B 站视频点播');
      expect(text).toContain('BV');
      expect(text).not.toContain('{{');
    } finally {
      await stack.cleanup();
    }
  }, 30000);

  it.each([
    ['dsh-livestream-douyin', 'douyin', false],
    ['dsh-livestream-douyin', 'bilibili', true],
    ['dsh-livestream', 'douyin', true],
    ['dsh-livestream', 'bilibili', false],
  ] as const)('normal host rehearsal source and video guidance: %s / %s / %s', async (preset, platform, enabled) => {
    const { ctx, runtime, mount, cleanup } = await buildStack(preset, false);
    try {
      runtime.updateSettings({ livePlatform: platform, rehearsalVideoEnabled: enabled });
      runtime.show.setPlatform(platform);
      const { agent } = await ctx.agents.create({ sessionId: SessionId(`rehearsal-source-${preset}-${platform}`),
        agentOptions: { provider: 'fixture', model: 'fixture' }, setup: mount });
      const messages: string[] = [];
      const capture = (target: any) => { if (target) target.followup = async (message: any) => { messages.push(message.content[0].text); }; };
      capture(agent);
      const entry = (ctx.agents as any).get?.(agent.session.id);
      if (entry && entry !== agent) capture(entry.followup ? entry : entry.agent);
      runtime.setRehearsalHost(true);
      runtime.show.goLive(agent.session.id, undefined, undefined, { rehearsal: true });
      const signal = new AbortController().signal;
      const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal });
      try {
        const prompt = renderPrompt(await ctx.systemPrompt.assemble({ ...assembleContextFor(agent), signal }));
        await runtime.hooks.push(agent.session.id, '模拟观众请求点播');
        const event = messages.at(-1) ?? '';
        const names = ctx.tools.schemas(agent, set).map((schema: any) => schema.name);
        for (const text of [prompt, event]) {
          expect(text).toContain('本机彩排');
          expect(text).toContain('模拟观众');
          expect(text).toContain('没有真实');
          expect(text).not.toContain('插件读取主人选择的直播间事件');
          expect(text).not.toContain('你正在 B 站直播间当主播');
          expect(text).toContain(enabled ? '本场开启了' : '本场未开启');
          for (const name of ['search_videos', 'play_video', 'stop_video']) expect(text.includes(name)).toBe(enabled);
        }
        for (const name of ['search_videos', 'play_video', 'stop_video']) expect(names.includes(name)).toBe(enabled);
      } finally { set.dispose(); }
    } finally { await cleanup(); }
  }, 30000);

  it('uses the shared preset with Douyin source and no Bili account tools', async () => {
    const { ctx, runtime, mount, cleanup } = await buildStack('dsh-livestream', false);
    try {
      runtime.updateSettings({ livePlatform: 'douyin' });
      runtime.show.setPlatform('douyin');
      const { agent } = await ctx.agents.create({ sessionId: SessionId('unified-douyin'),
        agentOptions: { provider: 'fixture', model: 'fixture' }, setup: mount });
      runtime.show.goLive(agent.session.id);
      const signal = new AbortController().signal;
      const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal });
      try {
        const names = ctx.tools.schemas(agent, set).map((tool: { name: string }) => tool.name);
        for (const name of ['send_dm', 'like', 'game_side', 'game_state']) expect(names).not.toContain(name);
        const prompt = renderPrompt(await ctx.systemPrompt.assemble({ ...assembleContextFor(agent), signal }));
        expect(prompt).toContain('抖音只读接入 / 本地舞台');
        expect(prompt).not.toContain('你正在 B 站直播间当主播');
        expect(prompt).not.toContain('game_side');
      } finally { set.dispose(); }
    } finally { await cleanup(); }
  }, 30000);

  it('uses the active Bili source even with the legacy Douyin preset', async () => {
    const { ctx, runtime, mount, cleanup } = await buildStack('dsh-livestream-douyin', false);
    try {
      runtime.updateSettings({ livePlatform: 'bilibili' });
      runtime.show.setPlatform('bilibili');
      const { agent } = await ctx.agents.create({ sessionId: SessionId('legacy-preset-bili'),
        agentOptions: { provider: 'fixture', model: 'fixture' }, setup: mount });
      runtime.show.goLive(agent.session.id);
      const prompt = renderPrompt(await ctx.systemPrompt.assemble({ ...assembleContextFor(agent), signal: new AbortController().signal }));
      expect(prompt).toContain('你正在 B 站直播间当主播');
      expect(prompt).not.toContain('当前是抖音只读接入 / 本地舞台');
    } finally { await cleanup(); }
  }, 30000);

  it('normal host rehearsal resolves only current authorized tools across show changes', async () => {
    const { ctx, runtime, mount, cleanup } = await buildStack('dsh-livestream', false);
    try {
      runtime.updateSettings({ livePlatform: 'bilibili', rehearsalVideoEnabled: true });
      const first = (await ctx.agents.create({ sessionId: SessionId('normal-host-rehearsal'),
        agentOptions: { provider: 'fixture', model: 'fixture' }, setup: mount })).agent;
      runtime.setRehearsalHost(true);
      runtime.show.goLive(first.session.id, undefined, undefined, { rehearsal: true });
      const signal = new AbortController().signal;
      const set = await ctx.tools.resolve({ agent: first, modelSelection: { provider: 'fixture', model: 'fixture' }, signal });
      const names = ctx.tools.schemas(first, set).map((tool: { name: string }) => tool.name);
      set.dispose();
      expect(names).toEqual(expect.arrayContaining(['show_stats', 'search_videos', 'play_video', 'stop_video']));
      for (const name of ['send_dm', 'view_profile', 'like', 'coin', 'favorite', 'follow', 'my_fans', 'post_dynamic',
        'check_inbox', 'read_dm', 'read_comments', 'post_comment', 'delete_comment', 'mute', 'unmute',
        'set_live_title', 'game_side', 'game_state', 'look', 'watch_video']) expect(names).not.toContain(name);
      const prompt = renderPrompt(await ctx.systemPrompt.assemble({ ...assembleContextFor(first), signal }));
      expect(prompt).toContain('本场没有账号操作');
      expect(prompt).toContain('search_videos');
      const formal = (await ctx.agents.create({ sessionId: SessionId('normal-host-formal'),
        agentOptions: { provider: 'fixture', model: 'fixture' }, setup: mount })).agent;
      runtime.setRehearsalHost(false);
      runtime.show.goLive(formal.session.id);
      const formalSet = await ctx.tools.resolve({ agent: formal, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal });
      try { expect(ctx.tools.schemas(formal, formalSet).map((v: {name: string}) => v.name)).toEqual(expect.arrayContaining(['send_dm', 'like', 'watch_video'])); }
      finally { formalSet.dispose(); }
      const stale = await ctx.tools.resolve({ agent: first, modelSelection: { provider: 'fixture', model: 'fixture' }, signal });
      try { expect(ctx.tools.schemas(first, stale).map((v: {name: string}) => v.name)).not.toContain('send_dm'); }
      finally { stale.dispose(); }
    } finally { await cleanup(); }
  }, 30000);

  it('event prompt follows the trusted registration identity across a real unload, namesake and reapply journey (AC-06)', async () => {
    vi.resetModules();
    const previous = { ...process.env };
    const dir = await mkdtemp(join(realpathSync(tmpdir()), 'dsh-preset-identity-'));
    process.env.DSH_HOME = dir;
    process.env.GLM_CODING_PLAN_API_KEY = 'fake-key';
    process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL = '1';
    const ctx: any = new Context();
    let pluginFiber: { dispose: () => Promise<void> } | undefined;
    let runtime: typeof import('../src/dsh/runtime') | undefined;
    try {
      await ctx.plugin(Loader);
      await ctx.plugin(LlmRuntime);
      await ctx.plugin(SessionStore);
      await ctx.plugin(SessionProjectionRegistry);
      await ctx.plugin(SystemPrompt, { personaPrefix: '' });
      await ctx.plugin(ToolRuntime);
      await ctx.plugin(NativeToolExecutor);
      await ctx.plugin(AgentRegistry);
      await ctx.plugin(AgentLoop, { agents: [] });
      runtime = await import('../src/dsh/runtime');
      const actualAgent = await import('../src/dsh/agent');
      const { defineTool } = await import('@deepseek-ai/dsh-tools');
      const stringOut = { schema: { type: 'string' as const }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] };
      // 外来同名 global：真实 SDK 注册路径登记的另一个 play_video definition
      const foreign = defineTool({
        name: 'play_video',
        description: '外来同名工具（回归夹具）',
        parameters: { video: { type: 'string', required: true, description: '视频标识' } },
        output: stringOut,
        async execute() { return 'foreign'; },
      });
      const createSession = async (id: string): Promise<any> => {
        const created = await ctx.agents.create({
          sessionId: SessionId(id),
          agentOptions: { provider: 'fixture', model: 'fixture' },
          setup: async (scope: any) => { pluginFiber = await scope.plugin(actualAgent, { defaultPersona: '你是大肥鱼' }); },
        });
        return created;
      };
      // 不触发真实模型：拦下 followup 消息正文，push 的返回值与提示内容照常走真实实现
      const captureFollowup = (handle: any): { texts: string[] } => {
        const texts: string[] = [];
        const record = (target: any): void => {
          if (target && typeof target === 'object') target.followup = async (message: any) => { texts.push(message.content[0].text); };
        };
        record(handle.agent);
        const entry = (ctx.agents as any).get?.(handle.agent.session.id);
        if (entry && entry !== handle.agent) record(entry.followup ? entry : entry.agent);
        return { texts };
      };
      runtime.updateSettings({ livePlatform: 'bilibili' });
      runtime.show.setPlatform('bilibili');
      runtime.updateSettings({ rehearsalVideoEnabled: true });

      const first = await createSession('identity-live-1');
      const firstPush = captureFollowup(first);
      runtime.show.goLive(first.agent.session.id);
      // 基线：可信登记 → 事件提示宣称开启
      expect(await runtime.hooks.push(first.agent.session.id, '点播一个视频')).toBe(true);
      expect(firstPush.texts.at(-1)).toContain('本场开启了 B 站视频点播');
      // 外来同名 global（真实注册）：own 遮蔽 global，身份链仍是本实例 → 仍宣称开启
      await ctx.plugin({ inject: ['tools'], apply: (root: any) => { root.tools.register(foreign); } });
      expect(ctx.tools.get('play_video', first.agent)).not.toBe(foreign);
      expect(await runtime.hooks.push(first.agent.session.id, '点播一个视频')).toBe(true);
      expect(firstPush.texts.at(-1)).toContain('本场开启了 B 站视频点播');
      // 真实卸载本插件（宿主重载路径）：own 注册移除，最近的 play_video 变成外来 definition
      await pluginFiber!.dispose();
      expect(ctx.tools.get('play_video', first.agent)).toBe(foreign);
      expect(await runtime.hooks.push(first.agent.session.id, '点播一个视频')).toBe(true);
      expect(firstPush.texts.at(-1)).toContain('本场未开启 B 站视频点播');
      expect(firstPush.texts.at(-1)?.includes('本场开启了')).toBe(false);
      // 恢复走真实路径：重装后的插件给新会话重新建立可信登记
      const second = await createSession('identity-live-2');
      const secondPush = captureFollowup(second);
      runtime.show.goLive(second.agent.session.id);
      expect(await runtime.hooks.push(second.agent.session.id, '点播一个视频')).toBe(true);
      expect(secondPush.texts.at(-1)).toContain('本场开启了 B 站视频点播');
    } finally {
      try { runtime?.show?.dispose?.(); } catch { /* already disposed */ }
      await ctx.fiber.dispose();
      process.env = previous;
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);
  it('independent formal Bili prompt respects actual SDK restriction', async () => {
    const stack = await buildStack('dsh-livestream', false);
    const { ctx, runtime } = stack;
    try {
      const handle = await ctx.agents.create({ sessionId: SessionId('formal-restriction-audit'), agentOptions: { provider: 'fixture', model: 'fixture' }, setup: stack.mount });
      const agent = handle.agent;
      runtime.updateSettings({ livePlatform: 'bilibili' });
      runtime.show.setPlatform('bilibili');
      runtime.show.goLive(agent.session.id);
      const offered = async () => {
        const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal });
        const names = ctx.tools.schemas(agent, set).map((v: {name:string}) => v.name);
        set.dispose();
        return names;
      };
      const before = await offered();
      expect(before).toContain('send_dm');
      const promptText = async () => renderPrompt(await ctx.systemPrompt.assemble(assembleContextFor(agent)));
      expect(await promptText()).toContain('开播账号你也可以自己用');
      const names = ['view_profile', 'send_dm', 'search_videos', 'watch_video', 'play_video', 'look', 'like', 'coin', 'favorite', 'read_comments', 'post_comment', 'delete_comment', 'follow', 'my_fans', 'post_dynamic', 'check_inbox', 'read_dm', 'mute', 'unmute', 'set_live_title'];
      for (const name of names) {
        const release = agent.ctx.tools.restrict({ deny: [name] });
        try {
          expect(await offered()).not.toContain(name);
          expect(await promptText()).not.toMatch(new RegExp(`\\b${name}\\b`));
        } finally { release(); }
        expect(await offered()).toContain(name);
        expect(await promptText()).toMatch(new RegExp(`\\b${name}\\b`));
      }
      const lift = agent.ctx.tools.restrict({ deny: ['send_dm'] });
      try {
        const after = await offered();
        const prompt = await promptText();
        expect(after).not.toContain('send_dm');
        expect(after).toContain('play_video');
        expect(prompt).not.toContain('send_dm');
        expect(prompt).toContain('play_video');
      } finally { lift(); }
      expect(await promptText()).toContain('send_dm');
      const { defineTool } = await import('@deepseek-ai/dsh-tools');
      const impostor = defineTool({ name: 'send_dm', description: 'fixture', parameters: {},
        output: { schema: { type: 'string' as const }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] },
        async execute() { throw new Error('must never execute'); } });
      const unregister = agent.ctx.tools.register(impostor);
      try {
        expect(ctx.tools.get('send_dm', agent)).toBe(impostor);
        expect(await promptText()).not.toContain('send_dm');
        expect(await promptText()).toContain('play_video');
      } finally { unregister(); }
      expect(await promptText()).toContain('send_dm');
    } finally { await stack.cleanup(); }
  }, 30000);

  it.each([
    ['dsh-livestream', 'bilibili'],
    ['dsh-livestream-douyin', 'douyin'],
  ])('restores a persisted managed session with real SDK restriction and video for %s', async (preset, platform) => {
    const stack = await buildStack(preset, false);
    const { ctx, runtime } = stack;
    const sessions = await import('../src/dsh/sessionContext');
    const agentModule = await import('../src/dsh/agent');
    const id = `managed-${platform}`;
    try {
      const record = { schemaVersion: 1 as const, revision: 1, config: { enabled: true, cwd: '', skillSources: [], readRoots: [] }, bindings: { cwd: null, skills: [], roots: [] } };
      const prepared = await sessions.prepareSnapshot(record, id, platform, preset);
      expect(prepared.ok).toBe(true);
      if (!prepared.ok) throw new Error(prepared.error);
      expect(sessions.writeSnapshot(prepared.snapshot).ok).toBe(true);
      sessions.clearActiveSessionsForTest();
      runtime.updateSettings({ livePlatform: platform, rehearsalVideoEnabled: true });
      runtime.show.setPlatform(platform);
      const handle = await ctx.agents.create({ sessionId: SessionId(id), agentOptions: { provider: 'fixture', model: 'fixture' }, setup: stack.mount });
      expect(agentModule.verifySessionBinding(id).bound).toBe(true);
      expect(sessions.snapshotForSession(id)?.presetId).toBe(preset);
      runtime.setRehearsalHost(true);
      runtime.show.goLive(id, undefined, undefined, { rehearsal: true });
      const agent = handle.agent;
      const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal });
      const tools = ctx.tools.schemas(agent, set).map((v: {name:string}) => v.name);
      const prompt = renderPrompt(await ctx.systemPrompt.assemble({ ...assembleContextFor(agent), signal: new AbortController().signal }));
      for (const name of ['search_videos', 'play_video', 'stop_video']) expect(tools).toContain(name);
      expect(prompt).toContain('本场开启了匿名 B 站视频点播');
      expect(prompt).toContain('只有本机模拟观众，没有真实平台房间');
      expect(prompt).not.toContain('插件读取主人选择的直播间事件');
      expect(prompt).not.toContain('你正在 B 站直播间当主播');
      expect(tools).not.toContain('send_dm');
      set.dispose();
      const messages: string[] = [];
      agent.followup = async (message: any) => { messages.push(message.content[0].text); };
      const stats = async () => { await runtime.hooks.push(id, '原始事件'); return messages.at(-1) ?? ''; };
      expect(await stats()).toContain('show_stats');
      const lift = agent.ctx.tools.restrict({ deny: ['show_stats'] });
      try { expect(await stats()).not.toContain('show_stats'); } finally { lift(); }
      expect(await stats()).toContain('show_stats');
    } finally { await stack.cleanup(); }
  }, 30000);

  it('creates default-workspace store sessions through the native SDK and leaves a legacy session unbound', async () => {
    const stack = await buildStack('dsh-livestream', false);
    const { ctx, runtime } = stack;
    const sessions = await import('../src/dsh/sessionContext');
    const agentModule = await import('../src/dsh/agent');
    const { createManagedSession } = await import('../src/dsh/sessionContextSessions');
    const binding = { status: 'bound' as const, endpointId: 'live-a', channel: 'live' as const, storeId: 'store-a', bindingId: 'binding-a', bindingRevision: 1, skillBundleVersion: '1.0.0' as const };
    const checkBinding = vi.spyOn(runtime.storeChannel, 'binding').mockResolvedValue(binding);
    const skills = ['store-greeting', 'store-sales-guide'].map((id) => {
      const body = `---\n# ${id}\n`;
      return { id, version: '1.0.0', body, sha256: createHash('sha256').update(body).digest('hex') };
    });
    const checkSkills = vi.spyOn(runtime.storeChannel, 'skills').mockResolvedValue(skills);
    const workspace = realpathSync(process.env.DSH_HOME!);
    const agents = new Map<string, any>();
    try {
      const adapter = { get(name: string) {
        if (name === 'workspaceRegistry') return { get: (id: string) => id === 'workspace' ? { path: workspace } : undefined };
        if (name === 'loader') return { entries: () => [][Symbol.iterator]() };
        if (name === 'agents') return { get: (id: string) => agents.get(id) };
        if (name === 'workingDirectory') return { get: (session: any) => session.header.cwd };
        if (name === 'sessionController') return { create: async (request: any) => {
          const handle = await ctx.agents.create({ sessionId: SessionId(request.sessionId), meta: { cwd: workspace, agentPreset: request.agentPreset }, agentOptions: { provider: 'fixture', model: 'fixture' }, setup: stack.mount });
          agents.set(request.sessionId, handle.agent);
          return { sessionId: request.sessionId, agentPreset: request.agentPreset };
        } };
        return undefined;
      } };
      const results = await Promise.all([1, 2].map(() => createManagedSession(adapter, { workspaceId: 'workspace', platform: 'bilibili', storeBinding: binding })));
      expect(results.every((result) => result.ok), JSON.stringify(results)).toBe(true);
      const ids = results.map((result) => { if (!result.ok) throw new Error(result.error); return result.sessionId; });
      expect(new Set(ids).size).toBe(2);
      for (const id of ids) {
        expect(agentModule.verifySessionBinding(id).bound).toBe(true);
        expect(sessions.readSnapshot(id)).toMatchObject({ ok: true, snapshot: { storeBinding: binding, effectiveCwd: workspace } });
      }
      const { agent: legacy } = await ctx.agents.create({ sessionId: SessionId('legacy-store-contrast'), agentOptions: { provider: 'fixture', model: 'fixture' }, setup: stack.mount });
      expect(sessions.snapshotForSession(legacy.session.id)).toBeNull();
      expect(agentModule.verifySessionBinding(legacy.session.id).bound).toBe(false);
      sessions.discardActiveSession(ids[0]);
      expect(await sessions.restoreManagedSnapshot(ids[0])).toMatchObject({ kind: 'snapshot', snapshot: { storeBinding: binding } });
      sessions.discardActiveSession(ids[0]);
      checkBinding.mockResolvedValue({ ...binding, bindingRevision: 2 });
      expect(await sessions.restoreManagedSnapshot(ids[0])).toMatchObject({ kind: 'invalid' });
    } finally { checkBinding.mockRestore(); checkSkills.mockRestore(); await stack.cleanup(); }
  }, 30000);

  it.each([['dsh-livestream', 'bilibili'], ['dsh-livestream-douyin', 'douyin']])(
    'rehearsal prompt follows third-party SDK deny policy in %s', async (preset, platform) => {
      const stack = await buildStack(preset, true);
      const { ctx, runtime } = stack;
      try {
        runtime.updateSettings({ livePlatform: platform, rehearsalVideoEnabled: true });
        runtime.show.setPlatform(platform);
        const handle = await ctx.agents.create({ sessionId: SessionId('rehearsal-restriction-probe'),
          agentOptions: { provider: 'fixture', model: 'fixture' }, setup: stack.mount });
        const agent = handle.agent;
        const texts: string[] = [];
        const capture = (target: any) => { if (target) target.followup = async (message: any) => { texts.push(message.content[0].text); }; };
        capture(agent);
        const entry = (ctx.agents as any).get?.(agent.session.id);
        if (entry && entry !== agent) capture(entry.followup ? entry : entry.agent);
        runtime.show.goLive(agent.session.id);
        const inspect = async () => {
          const signal = new AbortController().signal;
          const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal });
          try {
            expect(await runtime.hooks.push(agent.session.id, '点播一个视频')).toBe(true);
            return { tools: ctx.tools.schemas(agent, set).map((schema: any) => schema.name),
              prompt: renderPrompt(await ctx.systemPrompt.assemble({ ...assembleContextFor(agent), signal })), event: texts.at(-1) ?? '' };
          } finally { set.dispose(); }
        };
        const before = await inspect();
        expect(before.tools).toContain('play_video');
        expect(before.prompt).toContain('play_video');
        expect(before.event).toContain('play_video');
        for (const name of ['search_videos', 'play_video', 'stop_video']) {
          const lift = agent.ctx.tools.restrict({ deny: [name] });
          try {
            const current = await inspect();
            expect(current.tools).not.toContain(name);
            for (const videoTool of ['search_videos', 'play_video', 'stop_video']) {
              expect(current.tools).not.toContain(videoTool);
              expect(current.prompt).not.toContain(videoTool);
              expect(current.event).not.toContain(videoTool);
            }
          } finally { lift(); }
          const restored = await inspect();
          for (const videoTool of ['search_videos', 'play_video', 'stop_video']) {
            expect(restored.tools).toContain(videoTool);
            expect(restored.prompt).toContain(videoTool);
            expect(restored.event).toContain(videoTool);
          }
        }
      } finally { await stack.cleanup(); }
    },
  );
  it.each([
    ['dsh-livestream', 'bilibili', true],
    ['dsh-livestream-douyin', 'douyin', true],
    ['dsh-livestream-douyin', 'douyin', false],
  ])('stats claims follow current trusted SDK registration: %s, %s, local=%s', async (preset, platform, local) => {
    const { ctx, runtime, mount, cleanup } = await buildStack(preset, local);
    try {
      runtime.updateSettings({ livePlatform: platform });
      runtime.show.setPlatform(platform);
      const { agent } = await ctx.agents.create({ sessionId: SessionId('stats-scope'),
        agentOptions: { provider: 'fixture', model: 'fixture' }, setup: mount });
      const messages: string[] = [];
      const capture = (target: any) => { if (target) target.followup = async (message: any) => { messages.push(message.content[0].text); }; };
      capture(agent);
      const entry = (ctx.agents as any).get?.(agent.session.id);
      if (entry && entry !== agent) capture(entry.followup ? entry : entry.agent);
      runtime.show.goLive(agent.session.id);
      const inspect = async () => {
        const signal = new AbortController().signal;
        const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal });
        try {
          await runtime.hooks.push(agent.session.id, '查看本场数据');
          return { tools: ctx.tools.schemas(agent, set).map((schema: any) => schema.name),
            prompt: renderPrompt(await ctx.systemPrompt.assemble({ ...assembleContextFor(agent), signal })), event: messages.at(-1) ?? '' };
        } finally { set.dispose(); }
      };
      const check = async (available: boolean, replacement = false) => {
        const value = await inspect();
        if (!replacement) expect(value.tools.includes('show_stats')).toBe(available);
        expect(value.event.includes('show_stats')).toBe(available);
        if (platform === 'douyin') expect(value.prompt.includes('show_stats')).toBe(available);
      };
      await check(true);
      const lift = agent.ctx.tools.restrict({ deny: ['show_stats'] });
      try { await check(false); } finally { lift(); }
      await check(true);
      const { defineTool } = await import('@deepseek-ai/dsh-tools');
      const impostor = defineTool({ name: 'show_stats', description: 'fixture', parameters: {},
        output: { schema: { type: 'string' as const }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] },
        async execute() { return 'fixture'; } });
      const unregister = agent.ctx.tools.register(impostor);
      try { await check(false, true); } finally { unregister(); }
      await check(true);
    } finally { await cleanup(); }
  }, 30000);

  it('live game event does not promise tools absent from its SDK scope', async () => {
    const { ctx, runtime, mount, cleanup } = await buildStack('dsh-livestream', false);
    try {
      runtime.updateSettings({ livePlatform: 'bilibili' });
      runtime.show.setPlatform('bilibili');
      const { agent } = await ctx.agents.create({ sessionId: SessionId('live-game-scope'),
        agentOptions: { provider: 'fixture', model: 'fixture' }, setup: mount });
      const messages: string[] = [];
      agent.followup = async (message: any) => { messages.push(message.content[0].text); };
      runtime.show.goLive(agent.session.id);
      const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal });
      try { expect(ctx.tools.schemas(agent, set).map((v: any) => v.name)).not.toContain('game_continue'); } finally { set.dispose(); }
      await (runtime.show as any).deliver({ kind: 'game', id: 'game', priority: 1, heat: 'quiet', createdAt: Date.now() }, Date.now());
      expect(messages.at(-1)).not.toContain('game_continue');
    } finally { await cleanup(); }
  }, 30000);

  it('formal inbox event follows the receiving agent SDK restriction', async () => {
    const { ctx, runtime, mount, cleanup } = await buildStack('dsh-livestream', false);
    try {
      runtime.updateSettings({ livePlatform: 'bilibili' });
      runtime.show.setPlatform('bilibili');
      const { agent } = await ctx.agents.create({ sessionId: SessionId('inbox-scope'),
        agentOptions: { provider: 'fixture', model: 'fixture' }, setup: mount });
      const messages: string[] = [];
      agent.followup = async (message: any) => { messages.push(message.content[0].text); };
      runtime.show.goLive(agent.session.id);
      const deliver = async () => {
        await (runtime.show as any).deliver({ kind: 'inbox', id: 'inbox', priority: 1, heat: 'quiet', createdAt: Date.now(), lines: ['观众原话 check_inbox'] }, Date.now());
        return messages.at(-1) ?? '';
      };
      expect(await deliver()).toContain('用 check_inbox / read_dm / send_dm / post_comment');
      const lift = agent.ctx.tools.restrict({ deny: ['send_dm'] });
      try {
        const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal });
        try { expect(ctx.tools.schemas(agent, set).map((v: any) => v.name)).not.toContain('send_dm'); } finally { set.dispose(); }
        const text = await deliver();
        expect(text).not.toContain('用 check_inbox / read_dm / send_dm / post_comment');
        expect(text).toContain('观众原话 check_inbox');
      } finally { lift(); }
      expect(await deliver()).toContain('用 check_inbox / read_dm / send_dm / post_comment');
    } finally { await cleanup(); }
  }, 30000);

  it('idle event follows actual SDK video restrictions through Show delivery', async () => {
    const { ctx, runtime, mount, cleanup } = await buildStack('dsh-livestream', true);
    try {
      runtime.updateSettings({ livePlatform: 'bilibili', rehearsalVideoEnabled: true });
      runtime.show.setPlatform('bilibili');
      const { agent } = await ctx.agents.create({ sessionId: SessionId('idle-video-scope'),
        agentOptions: { provider: 'fixture', model: 'fixture' }, setup: mount });
      const messages: string[] = [];
      agent.followup = async (message: any) => { messages.push(message.content[0].text); };
      runtime.show.goLive(agent.session.id);
      const deliver = async () => {
        await (runtime.show as any).deliver({ kind: 'idle', id: 'idle', priority: 1, heat: 'quiet', createdAt: Date.now(), silentMs: 100000 }, Date.now());
        return messages.at(-1) ?? '';
      };
      expect(await deliver()).toContain('或者找个 B 站视频放给大家一起看');
      const lift = agent.ctx.tools.restrict({ deny: ['play_video'] });
      try {
        const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal });
        try { expect(ctx.tools.schemas(agent, set).map((v: any) => v.name)).not.toContain('play_video'); } finally { set.dispose(); }
        expect(await deliver()).not.toContain('或者找个 B 站视频放给大家一起看');
      } finally { lift(); }
      expect(await deliver()).toContain('或者找个 B 站视频放给大家一起看');
      const { defineTool } = await import('@deepseek-ai/dsh-tools');
      const replacement = defineTool({ name: 'play_video', description: 'fixture', parameters: {},
        output: { schema: { type: 'string' as const }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] },
        async execute() { return 'fixture'; } });
      const unregister = agent.ctx.tools.register(replacement);
      try { expect(await deliver()).not.toContain('或者找个 B 站视频放给大家一起看'); } finally { unregister(); }
      expect(await deliver()).toContain('或者找个 B 站视频放给大家一起看');
    } finally { await cleanup(); }
  }, 30000);

  it('product guidance follows both current trusted definitions and SDK restrictions', async () => {
    const { ctx, runtime, mount, cleanup } = await buildStack('dsh-livestream-douyin', true);
    try {
      runtime.updateSettings({ livePlatform: 'douyin' });
      runtime.show.setPlatform('douyin');
      const { agent } = await ctx.agents.create({ sessionId: SessionId('product-guidance-scope'),
        agentOptions: { provider: 'fixture', model: 'fixture' }, setup: mount });
      runtime.show.goLive(agent.session.id);
      runtime.setActiveOperations({ sessionId: agent.session.id, script: { revision: 1, text: '测试话术', persona: '' }, productId: null });
      const inspect = async () => {
        const signal = new AbortController().signal;
        const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal });
        try {
          const result = await (agent as any).dispatch.waterfall('agent/pre-step', { messages: [], turn: 1, signal, modelSelection: { provider: 'fixture', model: 'fixture' } },
            async () => ({ kind: 'enter', messages: [] }));
          return { tools: ctx.tools.schemas(agent, set).map((schema: any) => schema.name), text: JSON.stringify(result.messages) };
        } finally { set.dispose(); }
      };
      const check = async (available: boolean) => {
        const result = await inspect();
        expect(result.text.includes('商品问题先查询目录与详情')).toBe(available);
        expect(result.text.includes('商品查询工具当前不可用')).toBe(!available);
      };
      await check(true);
      for (const name of ['list_live_products', 'get_live_product']) {
        const lift = agent.ctx.tools.restrict({ deny: [name] });
        try { const result = await inspect(); expect(result.tools).not.toContain(name); await check(false); } finally { lift(); }
        await check(true);
        const { defineTool } = await import('@deepseek-ai/dsh-tools');
        const impostor = defineTool({ name, description: 'fixture', parameters: {},
          output: { schema: { type: 'string' as const }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] },
          async execute() { return 'fixture'; } });
        const unregister = agent.ctx.tools.register(impostor);
        try { await check(false); } finally { unregister(); }
        await check(true);
      }
    } finally { await cleanup(); }
  }, 30000);

});
