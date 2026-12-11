// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { OperationsConsole } from '../src/console/OperationsConsole';
import { DEFAULT_LIVE_PERSONA } from '../src/shared/operations';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('keeps the opening draft on conflict and reload, then saves it with the script', async () => {
  let revision = 1;
  const response = () => ({ ok: true, operations: { script: { revision, text: 'saved script', opening: 'saved opening' }, products: { revision: 0, items: [] } }, active: { sessionId: 's', script: { revision: 0, text: 'active script', opening: 'active opening' }, productId: null } });
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      if (revision === 1) { revision = 2; return { ok: false, json: async () => ({ error: '资料已被修改，请刷新后重试' }) }; }
      return { ok: true, json: async () => response() };
    }
    return { ok: true, json: async () => response() };
  });
  vi.stubGlobal('fetch', fetcher);
  const element = document.createElement('div'); document.body.append(element);
  const root = createRoot(element);
  const button = (name: string) => [...element.querySelectorAll('button')].find((item) => item.textContent === name)!;
  try {
    await act(async () => { root.render(<OperationsConsole />); });
    const input = element.querySelector<HTMLTextAreaElement>('[aria-label="下一场开场白"]')!;
    expect(input.value).toBe('saved opening');
    expect(element.textContent).toContain('active opening');
    // 旧数据没有人设字段：编辑器展示默认鲸鱼娘
    const personaInput = element.querySelector<HTMLTextAreaElement>('[aria-label="下一场基础人设"]')!;
    expect(personaInput.value).toBe('');
    expect(personaInput.placeholder).toBe(DEFAULT_LIVE_PERSONA);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'draft opening');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(personaInput, 'draft persona');
      personaInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { button('保存给下一场').click(); });
    await act(async () => { button('重新读取').click(); });
    expect(input.value).toBe('draft opening');
    expect(personaInput.value).toBe('draft persona');
    expect(element.textContent).toContain('草稿已保留');
    await act(async () => { button('保存给下一场').click(); });
    const posts = fetcher.mock.calls.filter((call) => call[1]?.method === 'POST');
    expect(JSON.parse(posts[1][1]!.body as string)).toEqual({ domain: 'script', expectedRevision: 2, text: 'saved script', opening: 'draft opening', persona: 'draft persona' });
  } finally { await act(async () => root.unmount()); element.remove(); vi.unstubAllGlobals(); }
});

it('shows the saved persona, restores it, and saves an explicit clear as empty', async () => {
  const response = () => ({ ok: true, operations: { script: { revision: 3, text: 'saved script', opening: 'saved opening', persona: '已保存人设' }, products: { revision: 0, items: [] } }, active: { sessionId: 's', script: { revision: 2, text: 'active script', persona: '已保存人设' }, productId: null } });
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => ({ ok: true, json: async () => response() }));
  vi.stubGlobal('fetch', fetcher);
  const element = document.createElement('div'); document.body.append(element);
  const root = createRoot(element);
  const button = (name: string) => [...element.querySelectorAll('button')].find((item) => item.textContent === name)!;
  try {
    await act(async () => { root.render(<OperationsConsole />); });
    const personaInput = element.querySelector<HTMLTextAreaElement>('[aria-label="下一场基础人设"]')!;
    expect(personaInput.value).toBe('已保存人设');
    expect(personaInput.maxLength).toBe(2000);
    // 本场展示开播时冻结的人设；默认人设参考可见
    expect(element.textContent).toContain('人设：已保存人设');
    expect(element.textContent).toContain(DEFAULT_LIVE_PERSONA);
    // 清空后保存：显式清空（下次使用默认人设）
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(personaInput, '');
      personaInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { button('保存给下一场').click(); });
    const posts = fetcher.mock.calls.filter((call) => call[1]?.method === 'POST');
    expect(JSON.parse(posts[0][1]!.body as string)).toEqual({ domain: 'script', expectedRevision: 3, text: 'saved script', opening: 'saved opening', persona: '' });
    // 恢复已保存：人设回到保存值
    await act(async () => { button('恢复已保存').click(); });
    expect(personaInput.value).toBe('已保存人设');
  } finally { await act(async () => root.unmount()); element.remove(); vi.unstubAllGlobals(); }
});
