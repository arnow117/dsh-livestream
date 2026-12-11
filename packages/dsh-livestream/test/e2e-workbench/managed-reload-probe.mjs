// Two independent processes use real AgentLoop and JSONL persistence with a
// synthetic model/controller. The caller supplies only task-owned paths.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [phase, root, plugin, modules] = process.argv.slice(2);
if (!['create', 'resume'].includes(phase) || !root || !plugin || !modules || process.env.DSH_HOME !== join(root, 'home')) throw new Error('task-owned reload inputs required');
const load = (name) => import(pathToFileURL(join(modules, '@deepseek-ai', name, 'lib/index.js')).href);
const [cordis, llm, pi, sessions, projections, prompt, tools, executor, agents, loop, persistence] = await Promise.all([
  'cordis', 'dsh-llm', 'dsh-llm-pi-ai', 'dsh-session', 'dsh-session-projection', 'dsh-system-prompt',
  'dsh-tools', 'dsh-tool-executor-native', 'dsh-agent', 'dsh-agent-loop', 'dsh-session-persistence-jsonl',
].map(load));
process.env.DSH_LIVESTREAM_PACKAGE_DIR = plugin;
process.env.DSH_LIVESTREAM_LOCAL_REHEARSAL = '1';
process.env.DSH_RELOAD_FIXTURE_KEY = 'synthetic';
const work = join(root, 'work');
const skill = join(root, 'fixture-skill.md');
await mkdir(work, { recursive: true, mode: 0o700 });
if (phase === 'create') await writeFile(skill, '---\nname: reload-fixture\ndescription: Synthetic reload fixture\n---\nFrozen reload fixture body.\n');
const ctx = new cordis.Context();
await ctx.plugin(llm.default);
await ctx.plugin(pi, { providers: { fixture: { api: 'anthropic-messages', baseURL: 'http://127.0.0.1:1', apiKeyEnv: 'DSH_RELOAD_FIXTURE_KEY', cacheRetention: 'none', models: [{ id: 'model' }] } } });
await ctx.plugin(sessions.default);
await ctx.plugin(projections.default);
await ctx.plugin(prompt.default, { personaPrefix: '' });
await ctx.plugin(tools.default);
await ctx.plugin({ inject: ['tools'], apply(owner) { owner.tools.setExecutor(new executor.NativeToolExecutor(owner, () => 1)); } });
await ctx.plugin(agents.default);
await ctx.plugin(persistence, { root: join(root, 'session-store'), compression: 'none' });
await ctx.plugin(loop.default, { agents: [] });
const index = await readFile(join(plugin, 'lib/index.js'), 'utf8');
const match = [...index.matchAll(/import\s*\{([^}]+)\}\s*from\s*["'](\.\/chunks\/chunk-[^"']+)["']/g)].find((entry) => /\bworkbench\b/.test(entry[1]));
assert.ok(match);
const runtime = await import(pathToFileURL(join(plugin, 'lib', match[2])).href);
const agentPlugin = await import(pathToFileURL(join(plugin, 'lib/agent.js')).href);
await ctx.plugin(agentPlugin);
const agentsById = new Map();
let active;
try {
  if (phase === 'create') {
    const routes = new Map();
    const host = await import(pathToFileURL(join(plugin, 'lib/index.js')).href);
    host.apply({ effect(fn, label) { if (['state', 'settings', 'sessions', 'dsh-livestream credentials'].includes(label)) return fn(); },
      provide() {}, get(name) {
        if (name === 'loader') return { entries: () => [][Symbol.iterator]() };
        if (name === 'credentials') return { resolve: async () => ({ value: '' }), set: async () => {} };
        if (name === 'agents') return { get: (id) => agentsById.get(id) };
        if (name === 'workingDirectory') return { get: (session) => session?.header?.cwd ?? null };
        if (name === 'sessionController') return { create: async (request) => {
          const native = await ctx.agentLoop.create(sessions.SessionId(request.sessionId), { provider: 'fixture', model: 'model' }, { cwd: request.cwd });
          agentsById.set(request.sessionId, native);
          return { sessionId: request.sessionId, agentPreset: request.agentPreset };
        } };
      }, connection: { fetch: { register(route) { routes.set(route.path, route.fetch); return () => {}; } } } });
    const post = async (path, data) => {
      const response = await routes.get(`/api/dsh-livestream/${path}`)(new Request('http://127.0.0.1/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }));
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify({ path, error: body.error }));
      return body;
    };
    await post('settings', { sessionContext: { expectedRevision: 0, config: { enabled: true, cwd: work, skillSources: [{ path: skill, enabled: true }], readRoots: [] } } });
    const created = await post('sessions', {});
    assert.equal(agentPlugin.verifySessionBinding(created.sessionId).bound, true);
    active = agentsById.get(created.sessionId);
    active.session.append('turn/start', { turn: 1 });
    active.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    await ctx.sessionPersistence.flush();
    await writeFile(join(root, 'session.json'), JSON.stringify({ id: created.sessionId }));
    console.log(JSON.stringify({ phase, bound: true, nativeCreate: true }));
  } else {
    const { id } = JSON.parse(await readFile(join(root, 'session.json'), 'utf8'));
    const handle = await ctx.agents.resume({ resumeSessionId: sessions.SessionId(id), agentOptions: { provider: 'fixture', model: 'model' } });
    active = handle.agent;
    assert.equal(active.session.header.cwd, work);
    assert.equal(agentPlugin.verifySessionBinding(id).bound, true);
    const set = await ctx.tools.resolve({ agent: active, modelSelection: { provider: 'fixture', model: 'model' }, signal: AbortSignal.timeout(10_000) });
    try {
      const names = ctx.tools.schemas(active, set).map((schema) => schema.name);
      const definition = ctx.tools.executable('load_livestream_skill', active, set);
      assert.ok(definition);
      const args = { name: 'reload-fixture' };
      const result = await definition.execute(args, { agent: active, signal: AbortSignal.timeout(10_000) });
      const rendered = definition.output.render(args, result).filter((part) => part.type === 'text').map((part) => part.text).join('\n');
      assert.match(rendered, /Frozen reload fixture body/);
      console.log(JSON.stringify({ phase, bound: true, resumedNativeSession: true, frozenSkillAvailable: true, toolCount: names.length }));
    } finally { set.dispose(); }
  }
} finally {
  runtime.show.dispose();
  await ctx.fiber.dispose();
}
