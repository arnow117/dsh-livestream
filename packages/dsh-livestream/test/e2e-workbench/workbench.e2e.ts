import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

let blocked: string[] = [];
test.beforeEach(async ({ app, browser }) => {
  blocked = [];
  const state = await (await fetch(`${app.baseUrl}/api/dsh-livestream/state`)).json();
  const allowed = new Set([app.baseUrl, new URL(state.stageUrl).origin]);
  for (const origin of allowed) {
    const url = new URL(origin);
    if (url.hostname !== '127.0.0.1' || !url.port || [3080, 3081, 7390, 8757].includes(Number(url.port))) throw new Error('invalid fixture origin');
  }
  await browser.route(/^https?:/i, async (route) => {
    const url = new URL(route.request.url);
    if (allowed.has(url.origin)) await route.fallback();
    else { blocked.push(url.origin); await route.abort(); }
  });
});
test.afterEach(() => { expect(blocked).toEqual([]); });

test('prepares voice without the collector, stops and starts another generation', async ({ app, screen, browser }) => {
  await app.open('/');
  await expect(screen.getByRole('heading', '直播台准备')).toBeVisible();
  // DEC-006：桌面横排四段，窄屏折行且段落留在容器内。
  for (const segment of ['房间', '声音', '本地舞台', '弹幕']) await expect(screen.getByText(segment, { exact: true })).toBeVisible();
  const layout = await browser.evaluate(() => {
    const bar = document.querySelector('.dl-checkline')!.getBoundingClientRect();
    const segs = [...document.querySelectorAll('.dl-checkline > .dl-seg')];
    const segments = segs.map((segment) => segment.getBoundingClientRect());
    // 「待准备」在声音段和本地舞台段各出现一次，限定到声音段自身的状态文本。
    const voiceStatus = segs.find((segment) => segment.querySelector('.dl-seg-name')?.textContent === '声音')?.querySelector('strong')?.textContent ?? null;
    return {
      narrow: innerWidth <= 480,
      rows: new Set(segments.map((segment) => Math.round(segment.top))).size,
      inBounds: segments.every((segment) => segment.left >= bar.left - 1 && segment.right <= bar.right + 1),
      voiceStatus,
    };
  });
  expect(layout.inBounds).toBe(true);
  expect(layout.rows).toBe(layout.narrow ? 4 : 1);
  expect(layout.voiceStatus).toBe('待准备');
  await expect(screen.getByRole('button', '连接弹幕', { exact: true })).toHaveCount(1);
  await expect(screen.getByRole('button', '开始本地舞台', { exact: true })).toBeEnabled();
  await screen.getByText('安装、资源与原操作详情').tap();
  for (let generation = 0; generation < 2; generation++) {
    // T004：准备声音只启动独占语音服务，不隐式启动采集。
    await screen.getByRole('button', '准备声音').tap();
    await expect(screen.getByText(/语音服务：运行中/)).toBeVisible({ timeout: 60000 });
    await expect(screen.getByText(/采集服务：已停止/)).toBeVisible({ timeout: 60000 });
    // 服务运行中 check-voice 仍在执行；两轮都等宿主侧声音自检就绪且停止按钮恢复可用，再停止。
    await expect.poll(async () => {
      const state = await (await fetch(`${app.baseUrl}/api/dsh-livestream/state`)).json();
      return state.workbench.voice.state;
    }, { timeout: 60000 }).toBe('ready');
    await expect(screen.getByRole('button', '停止服务')).toBeEnabled();
    if (generation === 0) {
      const stop = () => fetch(`${app.baseUrl}/api/dsh-livestream/workbench`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'stop-services' }),
      });
      const results = await Promise.all([stop(), stop()]);
      expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
      await screen.getByRole('button', '检查安装资源').tap();
    } else {
      await screen.getByRole('button', '停止服务').tap();
    }
    await expect(screen.getByText(/语音服务：已停止/)).toBeVisible({ timeout: 30000 });
    await expect(screen.getByText(/采集服务：已停止/)).toBeVisible({ timeout: 30000 });
  }
});

test('private reference preview decodes without publishing to the stage', async ({ app, screen, browser }) => {
  await app.open('/');
  try {
    const before = await (await fetch(`${app.baseUrl}/__test/stage-outputs`)).json();
    // 返修反例主核：语音未准备就先录音。录音是本机动作；上传此刻按原合同禁用，
    // 「启动语音服务」在本页直接恢复，草稿不因切页丢失。等待条件全部真实。
    await screen.getByRole('button', '管理我的音色').tap();
    await browser.evaluate(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        const audio = new AudioContext();
        const tone = audio.createOscillator();
        const destination = audio.createMediaStreamDestination();
        tone.frequency.value = 220;
        tone.connect(destination);
        tone.start();
        const [track] = destination.stream.getAudioTracks();
        const stop = track.stop.bind(track);
        track.stop = () => {
          stop();
          tone.stop();
          void audio.close();
        };
        await audio.resume();
        return destination.stream;
      };
    });
    await expect(screen.getByLabel('录音文件')).toHaveCount(0);
    await screen.getByRole('button', '开始录音').tap();
    await expect(screen.getByText(/正在录音 [2-9] \/ 60 秒/)).toBeVisible();
    await screen.getByRole('button', '结束录音').tap();
    await expect(screen.getByText(/录音已完成.*填写上方的音色名称后即可上传/)).toBeVisible();
    const upload = screen.getByRole('button', '上传录音');
    await expect(upload).toBeDisabled();
    await screen.getByLabel('音色名称').fill('隔离合成音色');
    // 语音服务未运行：上传禁用并给出同页入口；点「启动语音服务」只起专属语音，不连弹幕、不开播。
    await expect(upload).toBeDisabled();
    await expect(screen.getByText('语音服务未运行：点下方「启动语音服务」，完成后可直接上传这份录音。')).toBeVisible();
    await screen.getByRole('button', '启动语音服务').tap();
    // 服务就绪并刷新视图后：同一份录音直接可传，无需重录或离开本页。
    await expect(upload).toBeEnabled({ timeout: 60000 });
    await expect(screen.getByText(/录音已完成/)).toBeVisible();
    await upload.tap();
    await expect(screen.getByRole('status')).toContainText('录音已上传为草稿');
    await screen.getByRole('button', '私有试听').tap();
    await expect.poll(async () => browser.evaluate(() => {
      const audio = document.querySelector('audio');
      return !!audio && audio.readyState >= 2 && Number.isFinite(audio.duration) && audio.duration > 0 && !audio.error;
    }), { timeout: 90000 }).toBe(true);
    expect((await (await fetch(`${app.baseUrl}/__test/stage-outputs`)).json()).count).toBe(before.count);
    await screen.getByRole('button', '直播台', { exact: true }).tap();
    await screen.getByText('安装、资源与原操作详情').tap();
    await screen.getByRole('button', '停止服务').tap();
    await expect(screen.getByText(/采集服务：已停止/)).toBeVisible({ timeout: 30000 });
    await expect(screen.getByText(/语音服务：已停止/)).toBeVisible({ timeout: 30000 });
  } finally {
    const response = await fetch(`${app.baseUrl}/api/dsh-livestream/workbench`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'stop-services' }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect((Object.values(body.workbench.services) as { state: string }[]).map((service) => service.state)).toEqual(['stopped', 'stopped']);
    expect(body.workbench.operations).toEqual([]);
  }
});
