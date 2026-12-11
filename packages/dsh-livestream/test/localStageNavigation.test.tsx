// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { LocalStagePanel } from '../src/console/LocalStagePanel';
import type { LocalStageController } from '../src/console/LocalStageWindow';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('未连接时提供到唯一舞台入口的键盘焦点跳转', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const scroll = vi.fn();
  const controller = { state: { bindingId: '', ready: false, trial: { state: 'idle' }, pending: null }, stateError: '' } as LocalStageController;
  await act(async () => root.render(<><button id="local-stage-entry">打开舞台</button><LocalStagePanel controller={controller} onAir={false} stageAvailable /></>));
  const entry = container.querySelector<HTMLButtonElement>('#local-stage-entry')!;
  entry.scrollIntoView = scroll;
  const jump = [...container.querySelectorAll('button')].find((button) => button.textContent === '前往打开舞台')!;
  await act(async () => jump.click());
  expect(scroll).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(entry);
  expect(container.textContent).not.toContain('先点上方预览旁');
  await act(async () => root.unmount());
  container.remove();
});

it('首次读取失败时显示错误，并在状态恢复后显示操作入口', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const controller = { state: null, stateError: '网络中断' } as LocalStageController;
  await act(async () => root.render(<LocalStagePanel controller={controller} onAir={false} stageAvailable />));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('网络中断');
  const recovered = { ...controller, stateError: '', state: { bindingId: '', ready: false, trial: { state: 'idle' }, pending: null } } as LocalStageController;
  await act(async () => root.render(<LocalStagePanel controller={recovered} onAir={false} stageAvailable />));
  expect(container.textContent).toContain('前往打开舞台');
  expect(container.textContent).not.toContain('网络中断');
  await act(async () => root.unmount());
  container.remove();
});
