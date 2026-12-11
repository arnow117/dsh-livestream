// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { WorkbenchPanel, type DanmakuSegmentView } from '../src/console/WorkbenchPanel';
import type { WorkbenchView } from '../src/shared/workbench';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const view = (patch: Partial<WorkbenchView> = {}): WorkbenchView => ({
  candidate: { id: 'candidate', version: '1', installedAt: 1 },
  services: {
    collector: { id: 'collector', state: 'stopped', version: null, accepting: false, reason: null, nextStep: null, startedAt: null },
    voice: { id: 'voice', state: 'running', version: 'yovoice 0.3.1', accepting: true, reason: null, nextStep: null, startedAt: 1 },
  },
  assets: [],
  room: { state: 'ready', roomId: '12345678901234567', reason: null, observedAt: null, expiresAt: null },
  voice: { state: 'ready', model: 'voxcpm2-q8', voiceId: 'v', voiceLabel: null, reason: null, observedAt: 1, expiresAt: 2 },
  operations: [],
  startable: true,
  blockers: [],
  voices: [],
  ...patch,
});

const danmaku = (patch: Partial<DanmakuSegmentView> = {}): DanmakuSegmentView => ({
  label: '待抖音开播', detail: null, connected: false, failed: false, connecting: false, ...patch,
});

describe('DEC-006 four-segment self-check bar', () => {
  let element = document.createElement('div');
  let root: Root | null = null;
  const render = async (props: Parameters<typeof WorkbenchPanel>[0]) => {
    if (!root) {
      document.body.append(element);
      root = createRoot(element);
    }
    await act(async () => { root!.render(<WorkbenchPanel {...props} />); });
  };
  const buttons = () => [...element.querySelectorAll('button')].map((item) => item.textContent?.trim());
  const text = () => element.textContent ?? '';

  it('shows the unsaved state and locates the room input', async () => {
    const locateRoom = vi.fn();
    await render({
      view: view({
        room: { state: 'not_ready', roomId: null, reason: null, observedAt: null, expiresAt: null },
        voice: { state: 'not_ready', model: null, voiceId: null, voiceLabel: null, reason: null, observedAt: null, expiresAt: null },
        services: { collector: { id: 'collector', state: 'stopped', version: null, accepting: false, reason: null, nextStep: null, startedAt: null }, voice: { id: 'voice', state: 'stopped', version: null, accepting: false, reason: null, nextStep: null, startedAt: null } },
        startable: false,
      }),
      roomSavedId: '', voiceLabel: '待准备',
      danmaku: danmaku(),
      stage: { onAir: false, preparing: false, startable: false, stageUrl: 'http://127.0.0.1:7391/?token=t' },
      locateRoom, onDanmakuAction: () => {}, onEndShow: () => {}, refresh: async () => {}, disabled: false, onBusyChange: () => {},
    });
    for (const segment of ['房间', '声音', '本地舞台', '弹幕']) expect(element.querySelector(`[aria-label="直播自检状态"]`)!.textContent).toContain(segment);
    expect(text()).toContain('未保存');
    expect(buttons()).toContain('去填写房间号');
    await act(async () => { ([...element.querySelectorAll('button')].find((item) => item.textContent === '去填写房间号') as HTMLButtonElement).click(); });
    expect(locateRoom).toHaveBeenCalledTimes(1);
    expect(text()).toContain('待保存房间');
    expect(text()).toContain('准备声音');
  });

  it('offers room recheck and the official live room once saved, and voice recheck while running', async () => {
    await render({
      view: view(),
      roomSavedId: '12345678901234567', voiceLabel: '已就绪',
      danmaku: danmaku(),
      stage: { onAir: false, preparing: false, startable: true, stageUrl: 'http://127.0.0.1:7391/?token=t' },
      locateRoom: () => {}, onDanmakuAction: () => {}, onEndShow: () => {}, refresh: async () => {}, disabled: false, onBusyChange: () => {},
    });
    expect(text()).toContain('已核对');
    const link = [...element.querySelectorAll('a')].find((item) => item.getAttribute('href') === 'https://live.douyin.com/12345678901234567');
    expect(link?.textContent).toContain('打开抖音直播间');
    expect(buttons()).toContain('重新检查房间');
    expect(buttons()).toContain('重查声音');
    expect(text()).toContain('可开始');
    expect(text()).toContain('开始本地舞台');
    expect(buttons()).toContain('连接弹幕');
    // 主开始操作不重复出现在状态条里
    expect(buttons()).not.toContain('开始本地舞台');
  });

  it('keeps stage actions available while the danmaku segment shows a failure', async () => {
    const onEndShow = vi.fn();
    await render({
      view: view(),
      roomSavedId: '12345678901234567', voiceLabel: '已就绪',
      danmaku: danmaku({ label: '失败', detail: '弹幕连接失败，可重试', failed: true }),
      stage: { onAir: true, preparing: false, startable: true, stageUrl: 'http://127.0.0.1:7391/?token=t' },
      locateRoom: () => {}, onDanmakuAction: () => {}, onEndShow, refresh: async () => {}, disabled: false, onBusyChange: () => {},
    });
    expect(text()).toContain('已开始');
    expect([...element.querySelectorAll('a')].some((item) => item.textContent === '打开舞台')).toBe(true);
    const end = [...element.querySelectorAll('button')].find((item) => item.textContent === '结束');
    expect(end).toBeDefined();
    await act(async () => { end!.click(); });
    expect(onEndShow).toHaveBeenCalledTimes(1);
    expect(text()).toContain('失败');
    expect(buttons()).toContain('重试连接');
    // 弹幕失败不阻塞舞台动作：两个舞台动作都在
    expect(text()).toContain('本地舞台');
  });

  it('shows the connected danmaku with disconnect and the preparing stage state', async () => {
    await render({
      view: view(),
      roomSavedId: '12345678901234567', voiceLabel: '已就绪',
      danmaku: danmaku({ label: '已连接', connected: true }),
      stage: { onAir: true, preparing: false, startable: true, stageUrl: '' },
      locateRoom: () => {}, onDanmakuAction: () => {}, onEndShow: () => {}, refresh: async () => {}, disabled: false, onBusyChange: () => {},
    });
    expect(text()).toContain('已连接');
    expect(buttons()).toContain('断开订阅');
    expect(buttons()).not.toContain('打开舞台'); // 没有 stageUrl 时不出链接
    expect(buttons()).toContain('结束');
  });
});
