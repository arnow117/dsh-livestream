const { build } = require('esbuild');
const fs = require('node:fs');
const assert = require('node:assert/strict');

(async () => {
  const browserExecutable=process.env.DSH_KEYBOARD_BROWSER;
  const playwrightModule=process.env.DSH_PLAYWRIGHT_FIXTURE_MODULE;
  const output=process.env.DSH_KEYBOARD_BUNDLE;
  if (!browserExecutable || !playwrightModule || !output) throw new Error('keyboard fixture paths missing');
  await build({entryPoints:['test/publicChat/singleTrialKeyboard.fixture.tsx'],bundle:true,platform:'browser',
    format:'iife',outfile:output,logLevel:'silent'});
  const { chromium }=require(playwrightModule);
  const browser=await chromium.launch({headless:true,executablePath:browserExecutable,
    args:['--no-sandbox','--disable-background-networking','--no-proxy-server']});
  let blocked=0;
  try {
    const context=await browser.newContext({viewport:{width:375,height:800}});
    await context.route('**/*',(route) => { blocked++; return route.abort(); });
    const page=await context.newPage();
    await page.setContent('<!doctype html><html><body><div id="root"></div></body></html>');
    await page.addScriptTag({content:fs.readFileSync(output,'utf8')});
    const trial=page.getByRole('button',{name:'单条试用（本次至多提交1条）'});
    await trial.waitFor();
    assert.equal(await trial.isDisabled(),true);
    await page.evaluate(() => { window.singleFixture.state.singleTrial.captureId='b'.repeat(32); });
    await page.waitForFunction(() => !Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent.trim()==='单条试用（本次至多提交1条）').disabled);
    async function tabTo(label) {
      for (let i=0;i<40;i++) {
        await page.keyboard.press('Tab');
        const focused=await page.evaluate(() => document.activeElement?.textContent?.trim());
        if (focused===label) return;
      }
      throw new Error('keyboard target not reachable: '+label);
    }
    await tabTo('单条试用（本次至多提交1条）');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.singleFixture.calls.some((call) => call.action==='authorize-single'));
    const request=await page.evaluate(() => window.singleFixture.calls[0]);
    assert.deepEqual(request,{action:'authorize-single',operationId:'b'.repeat(32)});
    assert.equal(await trial.isDisabled(),true);
    await tabTo('撤权');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.singleFixture.calls.some((call) => call.action==='revoke'));
    const calls=await page.evaluate(() => window.singleFixture.calls);
    assert.deepEqual(calls.map((call) => call.action),['authorize-single','revoke']);
    await page.evaluate(() => window.singleFixture.finish());
    assert.equal(blocked,0);
    await context.close();
    console.log('keyboard fixture passed: tab, enter, pending cancellation; intercepted network='+blocked);
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode=1; });
