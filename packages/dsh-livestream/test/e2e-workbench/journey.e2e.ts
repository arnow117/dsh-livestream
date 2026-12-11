import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

test('synthetic room to native session, real selected voice and stage, then a new generation', async ({ app, browser }) => {
  const root = app.baseUrl;
  const state = await (await fetch(`${root}/api/dsh-livestream/state`)).json();
  const stageUrl = new URL(state.stageUrl);
  const allowed = new Set([root, stageUrl.origin]);
  let external = 0;
  await browser.route(/^https?:/i, async (route) => {
    if (allowed.has(new URL(route.request.url).origin)) await route.fallback();
    else { external++; await route.abort(); }
  });
  const get = async (path: string) => (await fetch(`${root}${path}`)).json();
  const post = async (path: string, data: unknown) => {
    const response = await fetch(`${root}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    const body = await response.json();
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${body.error ?? ''}`);
    return body;
  };
  const workbench = (action: string) => post('/api/dsh-livestream/workbench', { action });
  const evidence = () => get('/__test/evidence');
  const controls = () => get('/api/dsh-livestream/room-control');
  await app.open('/');
  let control = await controls();
  await post('/api/dsh-livestream/settings', { controlRevision: control.roomControl.controlRevision, livePlatform: 'douyin', douyinRoomId: '90071992547409931234', tts: { backend: 'yovoice' } });
  try {
  // T004：语音与采集分步——准备声音只启动语音；采集由「连接弹幕」按需启动。
  await workbench('prepare-voice');
  const wav = await readFile(process.env.DSH_WORKBENCH_SYNTHETIC_WAV!);
  const upload = await fetch(`${root}/api/dsh-livestream/voices/upload?name=synthetic`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: wav });
  expect(upload.status).toBe(200);
  const voice = (await upload.json()).voice.id;
  await post('/api/dsh-livestream/voices/save', { voiceId: voice, name: 'synthetic' });
  await post('/api/dsh-livestream/voices/apply', { voiceId: voice });
  await browser.addInitScript(() => {
    (window as any).__journeyAudio = [];
    (window as any).__journeySubtitle = [];
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args) {
      if (this.src.startsWith('data:audio/mpeg;')) {
        const record = { playing: 0, ended: 0, error: 0, duration: 0 };
        (window as any).__journeyAudio.push(record);
        this.addEventListener('playing', () => { record.playing++; record.duration = this.duration; });
        this.addEventListener('ended', () => { record.ended++; });
        this.addEventListener('error', () => { record.error++; });
      }
      return play.apply(this, args);
    };
    new MutationObserver(() => {
      const text = document.querySelector('.ls-subtitle')?.textContent;
      if (text) (window as any).__journeySubtitle.push(text);
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  const sessions: string[] = [];
  const operations: string[] = [];
  for (let generation = 0; generation < 2; generation++) {
    const ready = await workbench('start-show');
    expect(ready.workbench.room.state).toBe('ready');
    expect(ready.workbench.voice.state).toBe('ready');
    expect(ready.workbench.voice.voiceId).toBe(voice);
    expect(ready.workbench.services.collector.state).toBe('stopped');
    operations.push(ready.operationId);
    const created = await post('/api/dsh-livestream/sessions', { operationId: ready.operationId, workspaceId: 'synthetic-workspace' });
    sessions.push(created.sessionId);
    await post('/api/dsh-livestream/onair', { sessionId: created.sessionId });
    expect((await get('/api/dsh-livestream/state')).workbench.services.collector.state).toBe('stopped');
    expect((await fetch(`${root}/__test/synthetic-bridge`, { method: 'POST' })).status).toBe(200);
    control = await controls();
    await post('/api/dsh-livestream/connect', { controlRevision: control.roomControl.controlRevision });
    await expect.poll(async () => (await evidence()).live.state, { timeout: 15000 }).toBe('connected');
    if (!generation) {
      await app.open(stageUrl.href);
      await browser.evaluate(() => (document.querySelector('.ls-canvas') as HTMLElement)?.click());
      await expect.poll(async () => (await evidence()).watchers, { timeout: 10000 }).toBeGreaterThan(0);
    }
    const priorSubtitles = await browser.evaluate(() => (window as any).__journeySubtitle.length);
    const said = fetch(`${root}/__test/say`, { method: 'POST' });
    await expect.poll(() => browser.evaluate((previous) => (window as any).__journeySubtitle.slice(previous).some((text: string) => text.includes('隔离试播')), priorSubtitles), { timeout: 60000 }).toBe(true);
    expect((await said).status).toBe(200);
    await expect.poll(async () => (await evidence()).audioResults.length, { timeout: 15000 }).toBe(generation + 1);
    expect((await evidence()).audioResults[generation]).toBe('ended');
    await post('/api/dsh-livestream/offair', {});
    const stopped = await get('/api/dsh-livestream/state');
    expect(Object.values(stopped.workbench.services).map((service: any) => service.state)).toEqual(['stopped', 'stopped']);
    expect(stopped.workbench.operations).toEqual([]);
  }
  expect(new Set(sessions).size).toBe(2);
  expect(new Set(operations).size).toBe(2);
  expect((await evidence()).nativeCreates).toHaveLength(2);
  const media = await browser.evaluate(() => (window as any).__journeyAudio);
  expect(media).toHaveLength(2);
  expect(media.every((item: any) => item.playing > 0 && item.ended === 1 && item.error === 0 && item.duration > 0)).toBe(true);
  expect(external).toBe(0);
  await writeFile(join(process.env.DSH_LIVESTREAM_E2E_ROOT!, 'journey-result.json'), JSON.stringify({
    boundary: 'synthetic room bridge and model; actual built Host, AgentLoop, voice service and stage',
    generations: sessions.length, distinctPreparationIds: new Set(operations).size,
    selectedVoiceApplied: true, browserMedia: media, audioResults: (await evidence()).audioResults,
    nativeCreates: (await evidence()).nativeCreates.length, externalRequests: external,
  }, null, 2));
  } finally {
    await post('/api/dsh-livestream/offair', {});
  }
});
