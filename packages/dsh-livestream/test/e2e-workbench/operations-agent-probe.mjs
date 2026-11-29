import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
const [plugin, modules] = process.argv.slice(2);
if (!plugin || !modules || !process.env.DSH_HOME) throw new Error('task-owned inputs required');
process.env.DSH_LIVESTREAM_PACKAGE_DIR = plugin;
const load = (name) => import(pathToFileURL(join(modules, '@deepseek-ai', name, 'lib/index.js')).href);
const [{ Context }, llm, session, projection, prompt, tools, executor, agents, loop] = await Promise.all(['cordis','dsh-llm','dsh-session','dsh-session-projection','dsh-system-prompt','dsh-tools','dsh-tool-executor-native','dsh-agent','dsh-agent-loop'].map(load));
const source = await readFile(join(plugin, 'lib/index.js'), 'utf8');
const match = [...source.matchAll(/import\s*\{([^}]+)\}\s*from\s*["'](\.\/chunks\/chunk-[^"']+)["']/g)].find(e => /\bworkbench\b/.test(e[1]));
assert.ok(match);
const runtime = await import(pathToFileURL(join(plugin, 'lib', match[2])).href);
let round = 0;
class Fixture extends llm.LlmAdapter {
  async *stream(options) {
    round++;
    const seen = JSON.stringify(options.messages);
    if (round <= 6) { assert.ok(seen.includes('SCRIPT-OLD'), 'actual model must see the frozen script'); assert.ok(!seen.includes('SCRIPT-NEW'), 'saved next script must not enter this show'); }
    else assert.ok(seen.includes('SCRIPT-NEW'), 'next show must see the newly saved script');
    let block;
    if (round === 1 || round === 4) block = { type: 'tool-call', id: randomUUID(), name: 'list_live_products', arguments: '{}' };
    else if (round === 2 || round === 5) {
      if (round === 2) runtime.operations.save({ domain: 'products', expectedRevision: 1, items: [{ id: 'tea', name: '茶', aliases: ['绿茶'], details: 'FACT-NEW' }] });
      block = { type: 'tool-call', id: randomUUID(), name: 'get_live_product', arguments: '{"id":"tea"}' };
    } else {
      if (round === 3) { assert.ok(seen.includes('FACT-OLD'), 'detail must retain first query revision'); assert.ok(!seen.includes('FACT-NEW')); }
      else if (round === 6) assert.ok(seen.includes('FACT-NEW'), 'next turn must see new catalog');
      block = { type: 'text', text: 'fixture answer' };
    }
    yield { type: 'block-start', index: 0, blockType: block.type };
    yield { type: 'block-end', index: 0, block };
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    yield { type: 'finish', reason: { kind: [1, 2, 4, 5].includes(round) ? 'tool-calls' : 'stop' } };
  }
}
const ctx = new Context();
await ctx.plugin(llm.default); ctx.llm.registerAdapter(['fixture'], new Fixture());
await ctx.plugin(session.default); await ctx.plugin(projection.default); await ctx.plugin(prompt.default, { personaPrefix: '' }); await ctx.plugin(tools.default);
await ctx.plugin({ inject: ['tools'], apply(owner) { owner.tools.setExecutor(new executor.NativeToolExecutor(owner, () => 1)); } });
await ctx.plugin(agents.default); await ctx.plugin(loop.default, { agents: [] });
const agentPlugin = await import(pathToFileURL(join(plugin, 'lib/agent.js')).href); await ctx.plugin(agentPlugin);
const host = await import(pathToFileURL(join(plugin, 'lib/index.js')).href);
const routes = new Map();
host.apply({ effect(fn, label) { if (['operations','onair'].includes(label)) return fn(); }, get() {}, provide() {}, connection: { fetch: { register(route) { routes.set(route.path, route.fetch); return () => {}; } } } });
const post = async (path, body) => { const response = await routes.get('/api/dsh-livestream/'+path)(new Request('http://127.0.0.1/', { method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body) })); assert.equal(response.status, 200, await response.clone().text()); return response.json(); };
let handle; let nextHandle;
try {
  await post('operations', { domain: 'script', expectedRevision: 0, text: 'SCRIPT-OLD' });
  await post('operations', { domain: 'products', expectedRevision: 0, items: [{ id: 'tea', name:'茶', aliases:['绿茶'], details:'FACT-OLD' }] });
  handle = await ctx.agents.create({ sessionId: session.SessionId('fixture-'+randomUUID()), agentOptions: { provider:'fixture', model:'model', maxTokens:100 } });
  await post('onair', { sessionId: handle.agent.session.id });
  await post('operations', { domain: 'script', expectedRevision: 1, text: 'SCRIPT-NEW' });
  const message = llm.createUserMessage({ source:{kind:'user'}, content:[{type:'text',text:'绿茶是什么？'}] });
  handle.agent.followup(message); await handle.agent.whenIdle();
  const events = handle.agent.session.snapshotEvents(0);
  assert.equal(round, 3); assert.ok(JSON.stringify(events).includes('FACT-OLD'));
  handle.agent.followup(llm.createUserMessage({ source:{kind:'user'}, content:[{type:'text',text:'再看看绿茶'}] })); await handle.agent.whenIdle();
  assert.equal(round, 6);
  assert.equal(runtime.operations.view().products.items[0].details, 'FACT-NEW');
  nextHandle = await ctx.agents.create({ sessionId: session.SessionId('fixture-'+randomUUID()), agentOptions: { provider:'fixture', model:'model', maxTokens:100 } });
  await post('onair', { sessionId: nextHandle.agent.session.id });
  nextHandle.agent.followup(llm.createUserMessage({ source:{kind:'user'}, content:[{type:'text',text:'新的一场'}] })); await nextHandle.agent.whenIdle();
  assert.equal(round, 7);
  console.log(JSON.stringify({ nativeAgentLoop:true, frozenScript:true, nextShowScript:true, sameTurnRevision:true, actualToolResults:true, nextCatalogRevision:2, externalRequests:0 }));
} finally { await nextHandle?.dispose(); await handle?.dispose(); runtime.show.dispose(); await ctx.fiber.dispose(); }
