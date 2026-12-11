import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire(process.env.DSH_SCOPE_SDK_ROOT + '/package.json');
const sdk = async name => import(pathToFileURL(require.resolve(name)).href);
const { Context } = await sdk('@deepseek-ai/cordis');
const { default: Llm, LlmAdapter, createUserMessage } = await sdk('@deepseek-ai/dsh-llm');
const { default: Sessions, SessionId } = await sdk('@deepseek-ai/dsh-session');
const { default: Projections } = await sdk('@deepseek-ai/dsh-session-projection');
const { default: Prompt } = await sdk('@deepseek-ai/dsh-system-prompt');
const { default: Tools } = await sdk('@deepseek-ai/dsh-tools');
const Executor = await sdk('@deepseek-ai/dsh-tool-executor-native');
const { default: Agents } = await sdk('@deepseek-ai/dsh-agent');
const { default: Loop } = await sdk('@deepseek-ai/dsh-agent-loop');
const { default: Fs } = await sdk('@deepseek-ai/dsh-fs-local');
const { default: Cwd } = await sdk('@deepseek-ai/dsh-working-directory');
const { default: Skills } = await sdk('@deepseek-ai/dsh-skill');
const FilesystemSkills = await sdk('@deepseek-ai/dsh-skill-filesystem');
const ToolSkill = await sdk('@deepseek-ai/dsh-tool-skill');
const ToolFs = await sdk('@deepseek-ai/dsh-tool-fs');
const Instructions = await sdk('@deepseek-ai/dsh-agent-instructions');
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const root = process.env.DSH_SCOPE_TEST_ROOT;
if (!root || !process.env.DSH_SCOPE_BUILD || !process.env.DSH_SCOPE_SDK_ROOT) throw new Error('isolated scope fixture inputs required');
process.env.DSH_HOME = join(root, 'home');
await mkdir(join(process.env.DSH_HOME, 'dsh-livestream'), { recursive: true });
await writeFile(join(process.env.DSH_HOME, 'dsh-livestream/settings.json'), JSON.stringify({stagePort: 0}));
const { installStoreSessionContextFilter } = await import(pathToFileURL(join(process.env.DSH_SCOPE_BUILD, 'agent.js')).href);
await mkdir(join(root,'.agents/skills/foreign'), {recursive:true});
await writeFile(join(root,'AGENTS.md'), 'GLOBAL_INSTRUCTION_SENTINEL\n');
await writeFile(join(root,'.agents/skills/foreign/SKILL.md'), '---\nname: foreign\ndescription: Foreign global skill\n---\nGLOBAL_SKILL_BODY_SENTINEL\n');
const ctx=new Context();
try {
  await ctx.plugin(Llm); await ctx.plugin(Sessions); await ctx.plugin(Projections); await ctx.plugin(Prompt,{personaPrefix:''}); await ctx.plugin(Tools); await ctx.plugin(Executor); await ctx.plugin(Agents); await ctx.plugin(Loop,{agents:[]}); await ctx.plugin(Fs,{cwd:root}); await ctx.plugin(Cwd,{defaultDirectory:root}); await ctx.plugin(Skills); await ctx.plugin(ToolFs,{}); await ctx.plugin(FilesystemSkills,{watch:false,includeDefaultRoots:true}); await ctx.plugin(ToolSkill,{}); await ctx.plugin(Instructions,{maxBytes:4096});
  const requests=[]; class CaptureAdapter extends LlmAdapter { async *stream(options) { requests.push({sessionId:options.sessionId, text:JSON.stringify(options.messages), names:(options.tools??[]).map(t=>t.name)}); yield {type:'text-delta',index:0,text:'fixture reply'}; yield {type:'finish',reason:{kind:'stop'}}; } } ctx.llm.registerAdapter(['fixture'],new CaptureAdapter());
  const normal2=await ctx.agents.create({sessionId:SessionId('normal-probe-2'),agentOptions:{provider:'fixture',model:'fixture'},cwd:root});
  const normal=await ctx.agents.create({sessionId:SessionId('normal-probe'),agentOptions:{provider:'fixture',model:'fixture'},cwd:root});
  const managed=await ctx.agents.create({sessionId:SessionId('managed-probe'),agentOptions:{provider:'fixture',model:'fixture'},cwd:root});
  managed.agent.ctx.tools.restrict({allow:[]});
  assert.throws(() => installStoreSessionContextFilter(managed.agent, 'wrong-session'));
  const offFilter = installStoreSessionContextFilter(managed.agent, managed.agent.session.id);
  async function inspect(agent) {
    const signal=new AbortController().signal;
    const set=await ctx.tools.resolve({agent,modelSelection:{provider:'fixture',model:'fixture'},signal});
    const names=ctx.tools.definitions(agent,set).map(t=>t.name).sort(); set.dispose();
    const message={id:'user-message',role:'user',source:{kind:'user'},content:[{type:'text',text:'/foreign'}]};
    const decision=await agent.dispatch.waterfall('agent/pre-step',{messages:[message],turn:1,step:1,signal,modelSelection:{provider:'fixture',model:'fixture'}},async()=>({kind:'enter',messages:[message]}));
    const text=JSON.stringify(decision.messages);
    return {names,instruction:text.includes('GLOBAL_INSTRUCTION_SENTINEL'),skillBody:text.includes('GLOBAL_SKILL_BODY_SENTINEL'),sources:decision.messages.map(m=>m.source?.kind)};
  }
  const normalResult=await inspect(normal.agent); const managedResult=await inspect(managed.agent);
  assert(normalResult.names.includes('read')); assert(!managedResult.names.includes('read')); assert(normalResult.names.includes('skill')); assert(!managedResult.names.includes('skill'));
  console.log(JSON.stringify({normal:normalResult,managed:managedResult,scope:'real DSH SDK global instruction/filesystem skill listeners; agent.ctx.tools.restrict allow empty; scoped pre-step post-filter; no model transport'}));
  for (const handle of [normal,normal2,managed]) { handle.agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'/foreign'}]})); await handle.agent.whenIdle(); }
  assert.equal(requests.length,3);
  const evidence=requests.map(r=>({sessionId:r.sessionId,names:r.names,instruction:r.text.includes('GLOBAL_INSTRUCTION_SENTINEL'),skillBody:r.text.includes('GLOBAL_SKILL_BODY_SENTINEL')}));
  for (const item of evidence) {
    if (item.sessionId === managed.agent.session.id) { assert.equal(item.instruction, false); assert.equal(item.skillBody, false); assert(!item.names.includes('read')); assert(!item.names.includes('skill')); }
    else { assert.equal(item.instruction, true); assert.equal(item.skillBody, true); assert(item.names.includes('read')); assert(item.names.includes('skill')); }
  }
  console.log(JSON.stringify({probe:'built production filter, actual native loop and fixture adapter',requests:evidence}));
  offFilter();
  await normal.dispose(); await normal2.dispose(); await managed.dispose();
} finally { await ctx.fiber.dispose(); }
