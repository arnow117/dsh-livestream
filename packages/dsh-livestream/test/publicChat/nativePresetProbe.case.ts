import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import Loader from '@deepseek-ai/cordis-plugin-loader';
import Group from '@deepseek-ai/cordis-plugin-group';
import { parse } from 'yaml';
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai';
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
import { createPublicChatReplyTool } from '../../src/publicChat/agentReplyTool';
import { PublicChatAgentTurns } from '../../src/publicChat/agentTurns';
import { PublicChatSendController } from '../../src/publicChat/controller';
import { registerSourceEventMetadata } from '../../src/publicChat/eventRef';
import { FrozenPublicChatOperationJournal } from '../../src/publicChat/frozenJournal';
import { makeFrozenTestGateway } from './frozenTestGateway';
import { makeTempDir, TEST_ACCOUNT_RECORD_ID, TEST_BUILD_DIGEST, TEST_INSTANCE_ID, TEST_LIVE_EPOCH, TEST_PRINCIPAL_UID, TEST_ROOM_ID, waitFor } from './test-helpers';

class RecordingAdapter extends LlmAdapter {
  readonly requests: any[] = [];
  async *stream(options: any): AsyncGenerator<any> {
    this.requests.push(options);
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '已收到' } };
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

describe('actual preset prompt scope', () => {
  it('keeps the original persona and authorized reply scope for a bound store', async () => {
    vi.resetModules();
    const home = process.env.DSH_HOME;
    const presetFile = process.env.DSH_PUBLIC_CHAT_PRESET_FILE;
    const presetId = process.env.DSH_PUBLIC_CHAT_PRESET_ID ?? 'dsh-livestream-douyin';
    if (!home || !presetFile) throw new Error('isolated fixture inputs required');
    const dataDir = join(home, 'dsh-livestream');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ stagePort: 0, stageToken: 'fixture-stage-token',
      livePlatform: 'douyin', douyinRoomId: '101' }), { mode: 0o600 });
    process.env.PUBLIC_CHAT_FIXTURE_MODEL_KEY = 'fixture';
    const ctx = new Context();
    let runtime: typeof import('../../src/dsh/runtime') | undefined;
    let handle: any;
    let senderDirectory: ReturnType<typeof makeTempDir> | undefined;
    const spies: Array<{ mockRestore(): void }> = [];
    try {
      await ctx.plugin(Loader);
      ctx.loader.builtins.group = Group;
      ctx.loader.builtins.persona = Persona;
      await ctx.plugin(LlmRuntime);
      await ctx.plugin(LlmPiAi, { providers: { fixture: { api: 'anthropic-messages', baseURL: 'http://127.0.0.1:1',
        apiKeyEnv: 'PUBLIC_CHAT_FIXTURE_MODEL_KEY', cacheRetention: 'none', models: [{ id: 'model' }] } } });
      const adapter = new RecordingAdapter();
      ctx.llm.registerAdapter(['recording'], adapter);
      await ctx.plugin(SessionStore);
      await ctx.plugin(SessionProjectionRegistry);
      await ctx.plugin(SystemPrompt, { personaPrefix: '' });
      await ctx.plugin(ToolRuntime);
      await ctx.plugin({ inject: ['tools'], apply(owner: Context) { owner.tools.setExecutor(new NativeToolExecutor.NativeToolExecutor(owner, () => 1)); } });
      await ctx.plugin(AgentRegistry);
      await ctx.plugin(AgentLoop, { agents: [] });
      await ctx.plugin(AgentPresets, { default: presetId });
      runtime = await import('../../src/dsh/runtime');
      const binding = { status: 'bound' as const, endpointId: 'live-a', channel: 'live' as const,
        storeId: 'store-a', bindingId: 'binding-a', bindingRevision: 1, skillBundleVersion: '1.0.0' as const };
      spies.push(vi.spyOn(runtime.storeChannel, 'skills').mockResolvedValue([]));
      const bindingCheck = vi.spyOn(runtime.storeChannel, 'binding').mockResolvedValue(binding);
      spies.push(bindingCheck);
      spies.push(vi.spyOn(runtime.storeSessionControl, 'isLightActive').mockReturnValue(true));
      spies.push(vi.spyOn(runtime.storeSessionControl, 'isActive').mockReturnValue(true));
      spies.push(vi.spyOn(runtime.storeSessionControl, 'assertOpen').mockImplementation(() => {}));
      spies.push(vi.spyOn(runtime.storeSessionControl, 'admit').mockImplementation(async (_id, _binding, _message, _epoch, _generation, current, commit) => {
        if (!current()) throw new Error('fixture admission rejected');
        await commit();
      }));
      const plugin = await import('../../src/dsh/agent');
      ctx.loader.builtins.livestreamAgent = plugin;
      const patch = parse(readFileSync(presetFile, 'utf8')) as Array<{ insert?: any[] }>;
      const definition = patch.flatMap((item) => item.insert ?? []).find((item) => item.config?.id === presetId);
      if (!definition) throw new Error('preset missing');
      const config = structuredClone(definition.config);
      for (const row of config.plugins) {
        if (row.name === '@deepseek-ai/dsh-persona') row.name = 'cordis:persona';
        if (row.name === 'dsh-livestream/agent') row.name = 'cordis:livestreamAgent';
      }
      await ctx.plugin(AgentPreset, config);
      const session = await import('../../src/dsh/sessionContext');
      const record = { schemaVersion: 1, revision: 1, config: { enabled: false, cwd: '', skillSources: [], readRoots: [] },
        bindings: { cwd: null, skills: [], roots: [] } };
      const prepared = await session.prepareSnapshot(record, 'public-chat-preset-probe', 'douyin', presetId);
      if (prepared.ok) prepared.snapshot.storeBinding = binding;
      if (!prepared.ok || !session.writeSnapshot(prepared.snapshot).ok) throw new Error('fixture snapshot failed');
      handle = await ctx.agents.create({ sessionId: SessionId('public-chat-preset-probe'),
        agentOptions: { provider: 'recording', model: 'model', maxTokens: 256 },
        setup: async (scope: any) => { await ctx.agentPresets.mount(scope, presetId); } });
      const agent = handle.agent;
      const original = await ctx.systemPrompt.assemble(assembleContextFor(agent));
      const section = original.sections.find((entry: { name: string }) => entry.name === 'deployment:persona-prefix');
      expect(section?.text).toContain('当前会话没有活动直播或平台接入');
      expect(section?.text).not.toContain('B 站直播间当主播');
      expect(section?.text).not.toContain('插件读取主人选择的直播间事件');
      expect(section?.text).not.toContain('仅在 send_public_chat_reply');
      if (!section) throw new Error('preset persona section unavailable');
      const signal = new AbortController();
      const sentinel = {};
      (runtime.show as any).director = sentinel;
      try {
        runtime.show.goLive('public-chat-preset-probe');
      } finally {
        (runtime.show as any).director = null;
      }
      runtime.publicChatBridge.replyAvailable = (candidate, currentSignal) => candidate === agent && !currentSignal.aborted;
      const inspect = async () => {
        const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'model' }, signal: signal.signal });
        try {
          return { tools: ctx.tools.schemas(agent, set).map((item: { name: string }) => item.name),
            persona: (await ctx.systemPrompt.assemble(assembleContextFor(agent, signal.signal))).sections[0].text };
        } finally { set.dispose(); }
      };
      expect((await inspect()).tools.sort()).toEqual(['get_live_product', 'list_live_products', 'load_livestream_skill', 'send_public_chat_reply']);
      const overridden = await ctx.systemPrompt.assemble(assembleContextFor(agent, signal.signal));
      expect(overridden.sections[0].text).toContain('仅在 send_public_chat_reply 对当前唯一原弹幕可用时');
      expect(overridden.sections[0].text).not.toContain('不向抖音发言或推流');
      const lift = agent.ctx.tools.restrict({ deny: ['send_public_chat_reply'] });
      try {
        const denied = await inspect();
        expect(denied.tools).not.toContain('send_public_chat_reply');
        expect(denied.persona).not.toContain('仅在 send_public_chat_reply');
      } finally { lift(); }
      const allowed = await inspect();
      expect(allowed.tools).toContain('send_public_chat_reply');
      expect(allowed.persona).toContain('仅在 send_public_chat_reply');
      const followup = async (text: string) => {
        await agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }));
        await agent.whenIdle();
      };
      await followup('可信工具模型请求');
      expect(adapter.requests).toHaveLength(1);
      expect(adapter.requests[0].tools.map((tool: any) => tool.name).sort()).toEqual(['get_live_product', 'list_live_products', 'load_livestream_skill', 'send_public_chat_reply']);
      const dir = senderDirectory = makeTempDir('native-preset-sender');
      const gateway = makeFrozenTestGateway(Date.now() - 1000);
      const controller = new PublicChatSendController({
        deployment: { expectedPrincipalUid: TEST_PRINCIPAL_UID, roomId: TEST_ROOM_ID, accountRecordId: TEST_ACCOUNT_RECORD_ID, buildDigest: TEST_BUILD_DIGEST, instanceId: TEST_INSTANCE_ID },
        gateway: gateway.gateway, journal: new FrozenPublicChatOperationJournal(dir.directory),
        bounds: { queueLimit: 10, queueWaitMs: 5000, dispatchIntervalMs: 5, httpTimeoutMs: 1000 },
      });
      controller.advanceInputConnection();
      controller.setLiveEpoch(TEST_LIVE_EPOCH, Date.now() - 1000);
      expect((await controller.refreshQualification()).ok).toBe(true);
      controller.setCurrentSourceConnectionToken('token-current');
      const sourceEvent = {};
      registerSourceEventMetadata(sourceEvent, { rawId: 'raw-1', rawType: 'chat', rawFrameTsUntrusted: null, receivedAt: Date.now(), sourceConnectionToken: 'token-current', roomId: TEST_ROOM_ID, liveEpoch: TEST_LIVE_EPOCH });
      const turns = new PublicChatAgentTurns();
      let referenceValid = true;
      let currentEvent: object = sourceEvent;
      const beginTurn = (id: string, callerSignal = signal.signal) => {
        expect(turns.remember(id, agent, { sourceEvent: currentEvent, rawId: 'raw-1', rawType: 'chat',
          inputConnectionGeneration: 1, valid: () => referenceValid })).toBe(true);
        expect(turns.begin(agent, id, 'public-chat-preset-probe', callerSignal, [{ id }], () => true)).not.toBeNull();
      };
      const reply = createPublicChatReplyTool({ controller, liveEpoch: () => TEST_LIVE_EPOCH, sourceConnectionToken: () => 'token-current',
        getTurnContext: () => turns.find(agent, signal.signal) });
      runtime.publicChatBridge.replyAvailable = (candidate, currentSignal) => !!turns.find(candidate, currentSignal);
      let bridgeCalls = 0;
      runtime.publicChatBridge.sendReply = async (candidate, currentSignal, text) => {
        bridgeCalls++;
        const lease = turns.find(candidate, currentSignal);
        return lease && turns.claim(lease) ? reply.execute({ text }) : { status: 'rejected', reason: 'turn-unavailable' };
      };
      const actualTool = ctx.tools.get('send_public_chat_reply', agent);
      expect(actualTool).toBeDefined();
      beginTurn('no-authorization');
      expect(await actualTool.execute({ text: '不应发送' }, { agent, signal: signal.signal })).toContain('rejected');
      expect(gateway.calls.sends).toHaveLength(0);
      expect((await controller.authorize()).ok).toBe(true);
      currentEvent = {};
      beginTurn('synthetic');
      expect(await actualTool.execute({ text: '不应发送' }, { agent, signal: signal.signal })).toContain('unavailable:no-metadata');
      expect(gateway.calls.sends).toHaveLength(0);
      currentEvent = sourceEvent;

      beginTurn('replacement');
      expect(runtime.publicChatBridge.replyAvailable(agent, signal.signal)).toBe(true);
      const beforeReplacement = bridgeCalls;
      let replacementCalls = 0;
      const replacement = { ...actualTool, execute: async () => { replacementCalls++; return 'replacement'; } };
      const unshadow = agent.ctx.tools.register(replacement);
      try {
        await followup('替换工具不得进入模型请求');
        expect(adapter.requests).toHaveLength(1);
        expect(await actualTool.execute({ text: '不应发送' }, { agent, signal: signal.signal })).toContain('不能发送');
        expect(bridgeCalls).toBe(beforeReplacement);
        const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'model' }, signal: signal.signal });
        try {
          await ctx.tools.execute({ agent, signal: signal.signal, toolSet: set, calls: [
            { type: 'tool-call', id: 'replacement-call' as any, name: 'send_public_chat_reply', arguments: '{"text":"不应发送"}' },
          ] });
          expect(replacementCalls).toBe(0);
        } finally { set.dispose(); }
      } finally { unshadow(); }

      // Re-registering the very same object in the agent layer must not turn
      // an inherited deny into an own-scope exemption.
      const denyReply = agent.ctx.tools.restrict({ deny: ['send_public_chat_reply'] });
      const moved = agent.ctx.tools.register(actualTool);
      try {
        await followup('同对象跨层不得进入模型请求');
        expect(adapter.requests).toHaveLength(1);
        const movedSet = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'model' }, signal: signal.signal });
        try {
          await ctx.tools.execute({ agent, signal: signal.signal, toolSet: movedSet, calls: [
            { type: 'tool-call', id: 'moved-call' as any, name: 'send_public_chat_reply', arguments: '{"text":"不应发送"}' },
          ] });
          expect(bridgeCalls).toBe(beforeReplacement);
        } finally { movedSet.dispose(); }
      } finally { moved(); denyReply(); }

      const noSet = await ctx.tools.execute({ agent, signal: signal.signal, calls: [
        { type: 'tool-call', id: 'no-set' as any, name: 'load_livestream_skill', arguments: '{"name":"store-greeting"}' },
      ] });
      expect(JSON.stringify(noSet)).toContain('店铺工具身份不可用');

      // Pause before guards, then shadow the admitted registration while the
      // native executor is waiting. Neither definition may be dispatched.
      beginTurn('waiting-registration');
      const waitingSet = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'model' }, signal: signal.signal });
      let resume!: () => void;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => { entered = resolve; });
      const pause = agent.ctx.on('tools/pre-execute', async (_exec: any, next: () => Promise<any>) => {
        entered();
        await new Promise<void>((resolve) => { resume = resolve; });
        return next();
      });
      const beforeWait = bridgeCalls;
      const pendingExecution = ctx.tools.execute({ agent, signal: signal.signal, toolSet: waitingSet, calls: [
        { type: 'tool-call', id: 'waiting-call' as any, name: 'send_public_chat_reply', arguments: '{"text":"不应发送"}' },
      ] });
      await started;
      const removeWaitingShadow = agent.ctx.tools.register(replacement);
      resume();
      try {
        await pendingExecution;
        expect(replacementCalls).toBe(0);
        expect(bridgeCalls).toBe(beforeWait);
      } finally { removeWaitingShadow(); pause(); waitingSet.dispose(); }

      beginTurn('waiting-dispatch');
      const dispatchSet = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'model' }, signal: signal.signal });
      let resumeDispatch!: () => void;
      let dispatchEntered!: () => void;
      const dispatchStarted = new Promise<void>((resolve) => { dispatchEntered = resolve; });
      const pauseDispatch = agent.ctx.on('tools/execute', async (_exec: any, next: () => Promise<any>) => {
        dispatchEntered();
        await new Promise<void>((resolve) => { resumeDispatch = resolve; });
        return next();
      });
      const pendingDispatch = ctx.tools.execute({ agent, signal: signal.signal, toolSet: dispatchSet, calls: [
        { type: 'tool-call', id: 'dispatch-call' as any, name: 'send_public_chat_reply', arguments: '{"text":"不应发送"}' },
      ] });
      await dispatchStarted;
      const removeDispatchShadow = agent.ctx.tools.register(replacement);
      resumeDispatch();
      try {
        await pendingDispatch;
        expect(replacementCalls).toBe(0);
        expect(bridgeCalls).toBe(beforeWait);
      } finally { removeDispatchShadow(); pauseDispatch(); dispatchSet.dispose(); }

      for (const invalidation of ['binding', 'turn', 'abort', 'show', 'replacement-show'] as const) {
        const waitingSignal = new AbortController();
        beginTurn(`waiting-${invalidation}`, waitingSignal.signal);
        let release!: (value: typeof binding) => void;
        let entered!: () => void;
        const started = new Promise<void>((resolve) => { entered = resolve; });
        bindingCheck.mockImplementationOnce(() => { entered(); return new Promise((resolve) => { release = resolve; }); });
        const before = bridgeCalls;
        const pending = actualTool.execute({ text: '不应发送' }, { agent, signal: waitingSignal.signal });
        await started;
        if (invalidation === 'turn') turns.invalidate();
        if (invalidation === 'abort') waitingSignal.abort();
        if (invalidation === 'show' || invalidation === 'replacement-show') runtime.show.endLiveImmediately();
        if (invalidation === 'replacement-show') runtime.show.goLive('public-chat-preset-probe');
        release(invalidation === 'binding' ? { ...binding, bindingRevision: 2 } : binding);
        expect(await pending).toContain('不能发送');
        expect(bridgeCalls).toBe(before);
        expect(gateway.calls.sends).toHaveLength(0);
        if (invalidation === 'show') runtime.show.goLive('public-chat-preset-probe');
      }
      beginTurn('authorized');
      expect(await actualTool.execute({ text: '受控回复' }, { agent, signal: signal.signal })).toContain('submitted');
      await waitFor(() => gateway.calls.sends.length === 1);
      expect(gateway.calls.sends).toHaveLength(1);
      runtime.publicChatBridge.replyAvailable = () => false;
      const restored = await ctx.systemPrompt.assemble(assembleContextFor(agent, signal.signal));
      expect(restored.sections[0].text).toContain('不向抖音发言或推流');
      expect(restored.sections[0].text).not.toContain('仅在 send_public_chat_reply');
      runtime.show.endLiveImmediately();
      runtime.show.goLive('public-chat-preset-probe', undefined, undefined, { rehearsal: true });
      runtime.publicChatBridge.replyAvailable = () => true;
      const rehearsal = await inspect();
      expect(rehearsal.tools).not.toContain('send_public_chat_reply');
      expect(rehearsal.persona).toContain('不向任何平台发言');
      expect(await actualTool.execute({ text: '不应发送' }, { agent, signal: signal.signal })).toContain('不能发送');
      expect(gateway.calls.sends).toHaveLength(1);
    } finally {
      senderDirectory?.cleanup();
      if (runtime) { runtime.publicChatBridge.replyAvailable = null; runtime.publicChatBridge.sendReply = null; }
      if (handle) await handle.dispose();
      for (const spy of spies) spy.mockRestore();
      runtime?.show.dispose();
      await ctx.fiber.dispose();
      delete process.env.PUBLIC_CHAT_FIXTURE_MODEL_KEY;
    }
  }, 15000);
});

describe('unbound preset prompt scope', () => {
  it('keeps the original persona outside an eligible managed turn and narrows it only for the verified scope', async () => {
    vi.resetModules();
    const home = process.env.DSH_HOME;
    const presetFile = process.env.DSH_PUBLIC_CHAT_PRESET_FILE;
    const presetId = process.env.DSH_PUBLIC_CHAT_PRESET_ID ?? 'dsh-livestream-douyin';
    if (!home || !presetFile) throw new Error('isolated fixture inputs required');
    const dataDir = join(home, 'dsh-livestream');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ stagePort: 0, stageToken: 'fixture-stage-token',
      livePlatform: 'douyin', douyinRoomId: '101' }), { mode: 0o600 });
    process.env.PUBLIC_CHAT_FIXTURE_MODEL_KEY = 'fixture';
    const ctx = new Context();
    let runtime: typeof import('../../src/dsh/runtime') | undefined;
    let handle: any;
    let senderDirectory: ReturnType<typeof makeTempDir> | undefined;
    try {
      await ctx.plugin(Loader);
      ctx.loader.builtins.group = Group;
      ctx.loader.builtins.persona = Persona;
      await ctx.plugin(LlmRuntime);
      await ctx.plugin(LlmPiAi, { providers: { fixture: { api: 'anthropic-messages', baseURL: 'http://127.0.0.1:1',
        apiKeyEnv: 'PUBLIC_CHAT_FIXTURE_MODEL_KEY', cacheRetention: 'none', models: [{ id: 'model' }] } } });
      await ctx.plugin(SessionStore);
      await ctx.plugin(SessionProjectionRegistry);
      await ctx.plugin(SystemPrompt, { personaPrefix: '' });
      await ctx.plugin(ToolRuntime);
      await ctx.plugin({ inject: ['tools'], apply(owner: Context) { owner.tools.setExecutor(new NativeToolExecutor.NativeToolExecutor(owner, () => 1)); } });
      await ctx.plugin(AgentRegistry);
      await ctx.plugin(AgentLoop, { agents: [] });
      await ctx.plugin(AgentPresets, { default: presetId });
      runtime = await import('../../src/dsh/runtime');
      const plugin = await import('../../src/dsh/agent');
      ctx.loader.builtins.livestreamAgent = plugin;
      const patch = parse(readFileSync(presetFile, 'utf8')) as Array<{ insert?: any[] }>;
      const definition = patch.flatMap((item) => item.insert ?? []).find((item) => item.config?.id === presetId);
      if (!definition) throw new Error('preset missing');
      const config = structuredClone(definition.config);
      for (const row of config.plugins) {
        if (row.name === '@deepseek-ai/dsh-persona') row.name = 'cordis:persona';
        if (row.name === 'dsh-livestream/agent') row.name = 'cordis:livestreamAgent';
      }
      await ctx.plugin(AgentPreset, config);
      const session = await import('../../src/dsh/sessionContext');
      const record = { schemaVersion: 1, revision: 1, config: { enabled: false, cwd: '', skillSources: [], readRoots: [] },
        bindings: { cwd: null, skills: [], roots: [] } };
      const prepared = await session.prepareSnapshot(record, 'public-chat-preset-probe', 'douyin', presetId);
      if (!prepared.ok || !session.writeSnapshot(prepared.snapshot).ok) throw new Error('fixture snapshot failed');
      handle = await ctx.agents.create({ sessionId: SessionId('public-chat-preset-probe'),
        agentOptions: { provider: 'fixture', model: 'model', maxTokens: 256 },
        setup: async (scope: any) => { await ctx.agentPresets.mount(scope, presetId); } });
      const agent = handle.agent;
      const original = await ctx.systemPrompt.assemble(assembleContextFor(agent));
      const section = original.sections.find((entry: { name: string }) => entry.name === 'deployment:persona-prefix');
      expect(section?.text).toContain('当前会话没有活动直播或平台接入');
      expect(section?.text).not.toContain('B 站直播间当主播');
      expect(section?.text).not.toContain('插件读取主人选择的直播间事件');
      expect(section?.text).not.toContain('仅在 send_public_chat_reply');
      if (!section) throw new Error('preset persona section unavailable');
      const signal = new AbortController();
      const sentinel = {};
      (runtime.show as any).director = sentinel;
      try {
        runtime.show.goLive('public-chat-preset-probe');
      } finally {
        (runtime.show as any).director = null;
      }
      runtime.publicChatBridge.replyAvailable = (candidate, currentSignal) => candidate === agent && !currentSignal.aborted;
      const overridden = await ctx.systemPrompt.assemble(assembleContextFor(agent, signal.signal));
      expect(overridden.sections[0].text).toContain('仅在 send_public_chat_reply 对当前唯一原弹幕可用时');
      expect(overridden.sections[0].text).not.toContain('不向抖音发言或推流');
      const inspect = async () => {
        const set = await ctx.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'model' }, signal: signal.signal });
        try {
          return { tools: ctx.tools.schemas(agent, set).map((item: { name: string }) => item.name),
            persona: (await ctx.systemPrompt.assemble(assembleContextFor(agent, signal.signal))).sections[0].text };
        } finally { set.dispose(); }
      };
      expect((await inspect()).tools).toContain('send_public_chat_reply');
      const lift = agent.ctx.tools.restrict({ deny: ['send_public_chat_reply'] });
      try {
        const denied = await inspect();
        expect(denied.tools).not.toContain('send_public_chat_reply');
        expect(denied.persona).not.toContain('仅在 send_public_chat_reply');
      } finally { lift(); }
      const allowed = await inspect();
      expect(allowed.tools).toContain('send_public_chat_reply');
      expect(allowed.persona).toContain('仅在 send_public_chat_reply');
      const dir = senderDirectory = makeTempDir('native-preset-sender');
      const gateway = makeFrozenTestGateway(Date.now() - 1000);
      const controller = new PublicChatSendController({
        deployment: { expectedPrincipalUid: TEST_PRINCIPAL_UID, roomId: TEST_ROOM_ID, accountRecordId: TEST_ACCOUNT_RECORD_ID, buildDigest: TEST_BUILD_DIGEST, instanceId: TEST_INSTANCE_ID },
        gateway: gateway.gateway, journal: new FrozenPublicChatOperationJournal(dir.directory),
        bounds: { queueLimit: 10, queueWaitMs: 5000, dispatchIntervalMs: 5, httpTimeoutMs: 1000 },
      });
      controller.advanceInputConnection();
      controller.setLiveEpoch(TEST_LIVE_EPOCH, Date.now() - 1000);
      expect((await controller.refreshQualification()).ok).toBe(true);
      expect((await controller.authorize()).ok).toBe(true);
      controller.setCurrentSourceConnectionToken('token-current');
      const sourceEvent = {};
      registerSourceEventMetadata(sourceEvent, { rawId: 'raw-1', rawType: 'chat', rawFrameTsUntrusted: null, receivedAt: Date.now(), sourceConnectionToken: 'token-current', roomId: TEST_ROOM_ID, liveEpoch: TEST_LIVE_EPOCH });
      const reply = createPublicChatReplyTool({ controller, liveEpoch: () => TEST_LIVE_EPOCH, sourceConnectionToken: () => 'token-current',
        getTurnContext: () => ({ sessionId: 'public-chat-preset-probe', turnId: 'turn-1', sourceEvent, rawId: 'raw-1', rawType: 'chat', inputConnectionGeneration: 1 }) });
      runtime.publicChatBridge.sendReply = async (_agent, _signal, text) => reply.execute({ text });
      const actualTool = ctx.tools.get('send_public_chat_reply', agent);
      expect(actualTool).toBeDefined();
      expect(await actualTool.execute({ text: '受控回复' }, { agent, signal: signal.signal })).toContain('submitted');
      await waitFor(() => gateway.calls.sends.length === 1);
      expect(gateway.calls.sends).toHaveLength(1);
      runtime.publicChatBridge.replyAvailable = () => false;
      const restored = await ctx.systemPrompt.assemble(assembleContextFor(agent, signal.signal));
      expect(restored.sections[0].text).toContain('不向抖音发言或推流');
      expect(restored.sections[0].text).not.toContain('仅在 send_public_chat_reply');
      runtime.show.endLiveImmediately();
      runtime.show.goLive('public-chat-preset-probe', undefined, undefined, { rehearsal: true });
      runtime.publicChatBridge.replyAvailable = () => true;
      const rehearsal = await inspect();
      expect(rehearsal.tools).not.toContain('send_public_chat_reply');
      expect(rehearsal.persona).toContain('不向任何平台发言');
      expect(await actualTool.execute({ text: '不应发送' }, { agent, signal: signal.signal })).toContain('不能发送');
      expect(gateway.calls.sends).toHaveLength(1);
    } finally {
      senderDirectory?.cleanup();
      if (runtime) { runtime.publicChatBridge.replyAvailable = null; runtime.publicChatBridge.sendReply = null; }
      if (handle) await handle.dispose();
      runtime?.show.dispose();
      await ctx.fiber.dispose();
      delete process.env.PUBLIC_CHAT_FIXTURE_MODEL_KEY;
    }
  }, 15000);
});
