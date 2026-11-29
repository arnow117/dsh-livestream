import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
const root=process.env.DSH_PREVIEW_OUTPUT, harness=join(root,'cold-harness');
const dsh=join(harness,'node_modules/@deepseek-ai/dsh/lib/bin.js');
const env={...process.env,HOME:join(root,'install-home'),DSH_HOME:join(harness,'.dsh'),TMPDIR:join(root,'tmp'),HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',ALL_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost'};
const child=spawn(process.execPath,[dsh,'web','--host','127.0.0.1','--port','0','--no-open'],{cwd:harness,env,stdio:['ignore','pipe','pipe']});
let output='',browser;
child.stdout.on('data',data=>{output+=data}); child.stderr.on('data',data=>{output+=data});
try {
 const url=await new Promise((resolve,reject)=>{const timer=setInterval(()=>{const m=output.match(/dsh web:\s*(https?:\/\/[^\s]+\?token=[^\s]+)/); if(m){clearInterval(timer);clearTimeout(timeout);resolve(m[1]);} else if(child.exitCode!==null){clearInterval(timer);clearTimeout(timeout);reject(Error('host exited before ready'));}},100);const timeout=setTimeout(()=>{clearInterval(timer);reject(Error('host startup timed out'));},60000)});
 const origin=new URL(url).origin;
 assert.ok(!['3080','3081','7390','8757'].includes(new URL(url).port));
 browser=await chromium.launch({executablePath:process.env.DSH_TEST_HEADLESS,headless:true,args:['--no-sandbox','--use-mock-keychain']});
 const results=[];
 for (const viewport of [{width:1440,height:900},{width:390,height:844}]) {
  const context=await browser.newContext({viewport});
  const page=await context.newPage();
  await page.goto(url);
  await page.waitForTimeout(1000);
  const state=await page.waitForFunction(async()=>{try{const r=await fetch('/api/dsh-livestream/state'); const j=await r.json(); return r.ok&&j.stageUrl?{stageUrl:j.stageUrl,slots:!!j.stageDesign?.slotDefaults}:false}catch{return false}},null,{timeout:30000});
  const data=await state.jsonValue(); assert.ok(data.slots);
  const origins=new Set([origin,new URL(data.stageUrl).origin]);
  await context.route(/^https?:/i,r=>origins.has(new URL(r.request().url()).origin)?r.continue():r.abort());
  await page.screenshot({path:join(root,`cold-host-initial-${viewport.width}.png`)});
  const intro=page.getByRole('button',{name:'继续',exact:true}); if(await intro.isVisible()) await intro.click();
  const onboarding=page.getByText('开始使用',{exact:true}); if(await onboarding.isVisible()) { const box=await onboarding.boundingBox(); await page.mouse.click(box.x+box.width+286,box.y+box.height/2); }
  await page.screenshot({path:join(root,`cold-host-after-continue-${viewport.width}.png`)});
  const entry=page.getByText('直播',{exact:true}).first(); await entry.waitFor({timeout:20000}); await entry.click({timeout:1000});
  await page.getByRole('button',{name:'运营后台',exact:true}).click();
  await page.getByRole('button',{name:'舞台与互动',exact:true}).click();
  await page.getByRole('heading',{name:'舞台设计'}).waitFor();
  await page.locator('.dl-stage-slot').nth(1).screenshot({path:join(root,`cold-host-${viewport.width}.png`)});
  results.push({viewport,stageView:true,slotCount:await page.locator('.dl-stage-slot').count()});
  await context.close();
 }
 console.log(JSON.stringify({ok:true,host:'actual dsh web',results},null,2));
} finally {
 if(browser) await browser.close();
 if(child.exitCode===null){child.kill('SIGTERM');await Promise.race([once(child,'exit'),new Promise(resolve=>setTimeout(resolve,5000))]); if(child.exitCode===null) {child.kill('SIGKILL');await once(child,'exit');}}
}
