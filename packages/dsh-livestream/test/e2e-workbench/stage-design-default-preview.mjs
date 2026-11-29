import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
const origin = process.env.DSH_DRAG_ORIGIN;
const output = process.env.DSH_PREVIEW_OUTPUT;
if (!origin || !output || !process.env.DSH_TEST_HEADLESS) throw new Error('isolated fixture, output and browser required');
/** 真实 1×1 PNG 按任务输出目录现写，不依赖固定外部素材（两个槽各存一份，服务端 id 不同） */
const pngA = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
writeFileSync(resolve(output, 'idle-slot.png'), pngA);
const browser = await chromium.launch({ executablePath: process.env.DSH_TEST_HEADLESS, headless: true, args: ['--no-sandbox', '--use-mock-keychain'] });
const results = [];
try {
  for (const viewport of [{width:1440,height:900},{width:390,height:844}]) {
    const context = await browser.newContext({ viewport });
    const initial = await (await context.request.get(`${origin}/api/dsh-livestream/state`)).json();
    const origins = new Set([origin, new URL(initial.stageUrl).origin]);
    await context.route(/^https?:/i, route => origins.has(new URL(route.request().url()).origin) ? route.continue() : route.abort());
    const page = await context.newPage();
    await page.goto(origin);
    await page.getByRole('button',{name:'运营后台',exact:true}).click();
    await page.getByRole('button',{name:'舞台与互动',exact:true}).click();
    await page.getByRole('button',{name:'套用默认',exact:true}).click();
    await page.getByRole('button',{name:'保存舞台设计',exact:true}).click();
    await page.getByText('已保存',{exact:true}).waitFor();
    const slots = page.locator('.dl-stage-slot');
    assert.equal(await slots.count(),4);
    assert.equal(await page.locator('.dl-stage-design input[type=number]').count(),0);
    const bg = page.frameLocator('iframe[title="默认背景预览（静音）"]');
    await bg.locator('.ls-backdrop').waitFor({state:'visible'});
    const image = slots.nth(1).locator('img');
    await image.waitFor({state:'visible'});
    assert.ok(await image.evaluate(el=>el.complete && el.naturalWidth>0));
    for (const index of [2,3]) {
      const video = slots.nth(index).locator('video');
      await video.waitFor({state:'visible'});
      await video.evaluate(el=>new Promise((resolve,reject)=>{if(el.readyState>=2) return resolve(); el.addEventListener('loadeddata',resolve,{once:true}); el.addEventListener('error',reject,{once:true}); setTimeout(()=>reject(Error('media timeout')),10000)}));
      await video.evaluate(async el=>{ await el.play(); });
      assert.ok(await video.evaluate(el=>el.muted && el.videoWidth>0 && !el.paused));
    }
    for (let i = 0; i < 4; i++) await slots.nth(i).screenshot({path:resolve(output,`pack-${viewport.width}-${i}.png`)});
    await page.getByLabel('替换待机素材').setInputFiles(resolve(output,'idle-slot.png'));
    await slots.nth(2).getByText(/将替换为/).waitFor();
    assert.ok(await slots.nth(2).getByText('恢复默认后',{exact:true}).isVisible());
    assert.ok(await slots.nth(3).getByText('当前效果 · 跟随待机素材',{exact:true}).isVisible());
    await page.getByRole('button',{name:'保存舞台设计',exact:true}).click();
    await page.getByText('已保存',{exact:true}).waitFor();
    await page.reload();
    await page.getByRole('button',{name:'运营后台',exact:true}).click();
    await page.getByRole('button',{name:'舞台与互动',exact:true}).click();
    await slots.nth(2).getByText(/已自定义/).waitFor();
    const saved = slots.nth(2).locator('img');
    await saved.waitFor({state:'visible'});
    assert.ok(await saved.evaluate(el=>el.complete && el.naturalWidth>0));
    await slots.nth(2).getByRole('button',{name:'恢复默认'}).click();
    await slots.nth(2).getByText('将恢复默认',{exact:true}).waitFor();
    assert.equal(await slots.nth(2).locator('video').count(),1);
    await page.getByRole('radio',{name:'简洁（无角色素材）'}).check();
    assert.equal(await slots.nth(2).locator('.dl-slot-plain').count(),1);
    await page.locator('fieldset').filter({has: page.locator('.dl-stage-slot')}).screenshot({path:resolve(output,`plain-${viewport.width}.png`)});
    await page.getByRole('radio',{name:'角色包',exact:true}).check();
    await page.route('**/characters/**', route => route.request().url().includes('waiting.jpg') ? route.abort() : route.continue());
    await page.getByRole('radio',{name:'简洁（无角色素材）'}).check();
    await page.getByRole('radio',{name:'角色包',exact:true}).check();
    await slots.nth(1).getByText('素材加载失败，舞台会回退默认效果').waitFor();

    // ── 待机和说话均自定义：说话槽的「恢复默认后」参考预览必须显示清除后仍会显示的自定义待机素材 ──
    await page.getByRole('radio',{name:'角色包',exact:true}).check();
    await page.getByLabel('替换待机素材').setInputFiles(resolve(output,'idle-slot.png'));
    await page.getByLabel('替换说话素材').setInputFiles(resolve(output,'idle-slot.png'));
    await page.getByRole('button',{name:'保存舞台设计',exact:true}).click();
    await page.getByText('已保存',{exact:true}).waitFor();
    await page.reload();
    await page.getByRole('button',{name:'运营后台',exact:true}).click();
    await page.getByRole('button',{name:'舞台与互动',exact:true}).click();
    await slots.nth(2).getByText(/已自定义/).waitFor();
    const idleSrc = await slots.nth(2).locator('img').first().getAttribute('src');
    const speakingSrc = await slots.nth(3).locator('img').first().getAttribute('src');
    assert.ok(/stage-design-assets\/[0-9a-f]{32}/.test(idleSrc), 'idle slot shows saved asset');
    assert.ok(/stage-design-assets\/[0-9a-f]{32}/.test(speakingSrc), 'speaking slot shows saved asset');
    assert.notEqual(idleSrc, speakingSrc, 'idle and speaking hold different assets');
    // 未改动草稿（说话槽 keep）时：恢复默认后参考预览显示的是自定义待机素材，不是角色包默认
    const afterId = await slots.nth(3).locator('.dl-slot-previews > div').nth(1).locator('img').getAttribute('src');
    assert.equal(afterId, idleSrc, 'speaking reference preview must show the custom idle that remains after clearing');
    assert.ok(await slots.nth(3).getByText('恢复默认后（说话槽继续跟随待机素材）',{exact:true}).isVisible());
    // 点「恢复默认」清空说话槽后：当前效果跟随待机素材，参考预览仍是同一份自定义待机
    await slots.nth(3).getByRole('button',{name:'恢复默认'}).click();
    await slots.nth(3).getByText('将恢复默认',{exact:true}).waitFor();
    assert.ok(await slots.nth(3).getByText('当前效果 · 跟随待机素材',{exact:true}).isVisible());
    const followSrc = await slots.nth(3).locator('.dl-slot-previews > div').first().locator('img').getAttribute('src');
    assert.equal(followSrc, idleSrc, 'cleared speaking slot follows custom idle on stage');
    const afterFollowSrc = await slots.nth(3).locator('.dl-slot-previews > div').nth(1).locator('img').getAttribute('src');
    assert.equal(afterFollowSrc, idleSrc, 'reference preview still shows custom idle after clearing only speaking');
    assert.ok(await slots.nth(3).getByText('恢复默认后（说话槽继续跟随待机素材）',{exact:true}).isVisible());
    // ── 清空说话槽 → 保存 → 刷新 → 独立舞台真实发言：发言中显示同一份自定义待机素材 ──
    await page.getByRole('button',{name:'保存舞台设计',exact:true}).click();
    await page.getByText('已保存',{exact:true}).waitFor();
    const savedState = await (await context.request.get(`${origin}/api/dsh-livestream/state`)).json();
    assert.ok(savedState.stageDesign.design.assets.idle && !savedState.stageDesign.design.assets.speaking, 'cleared speaking persisted');
    await page.reload();
    await page.getByRole('button',{name:'运营后台',exact:true}).click();
    await page.getByRole('button',{name:'舞台与互动',exact:true}).click();
    await slots.nth(2).getByText(/已自定义/).waitFor();
    const idleAfter = await slots.nth(2).locator('img').first().getAttribute('src');
    assert.equal(new URL(idleAfter, origin).pathname, new URL(idleSrc, origin).pathname, 'idle asset unchanged after clearing speaking');
    const program = await context.newPage();
    await program.goto(savedState.stageUrl + '&scene=live');
    const programImage = program.locator('.ls-slot-character img.ls-design-media, .ls-slot-character video.ls-design-media').first();
    await programImage.waitFor({state:'visible'});
    assert.equal(new URL(await programImage.getAttribute('src'), savedState.stageUrl).pathname, new URL(idleAfter, origin).pathname, 'program idle follows saved idle asset');
    await context.request.post(`${origin}/__test/say-direct`);
    await program.locator('.ls-character-design.ls-speaking').waitFor({state:'visible'});
    const speakingProgramSrc = await programImage.getAttribute('src');
    assert.equal(new URL(speakingProgramSrc, savedState.stageUrl).pathname, new URL(idleAfter, origin).pathname, 'program while speaking follows saved idle asset');
    await program.close();
    results.push({viewport,defaultCover:true,mutedVideos:true,defaultBackground:true,customSavedReload:true,reset:true,plain:true,missingResourceFeedback:true,noNumberInputs:true,dualCustomSpeakingReference:true});
    await context.close();
  }
  console.log(JSON.stringify({ok:true,results},null,2));
} finally { await browser.close(); }
