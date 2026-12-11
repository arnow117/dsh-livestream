// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { OperationsConsole } from '../src/console/OperationsConsole';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('hides old store data while refreshing and ignores a late older response', async () => {
  const result = (store: string, price: string) => ({ ok: true, active: null, catalog: { status: 'bound', storeId: store }, operations: { script: { revision: 1, text: '' }, products: { revision: 2, items: [{ id: `sku-${store}`, name: store, aliases: [], details: price, editUrl: `http://127.0.0.1:1234/admin/stores/${store}?productId=p` }] } } });
  let resolveOld!: (value: unknown) => void;
  let resolveNew!: (value: unknown) => void;
  let count = 0;
  vi.stubGlobal('fetch', vi.fn(async () => {
    count++;
    if (count === 1) return { ok: true, json: async () => result('A', '¥45') };
    return new Promise((resolve) => { if (count === 2) resolveOld = resolve; else resolveNew = resolve; });
  }));
  const element = document.createElement('div'); document.body.append(element);
  const root = createRoot(element);
  try {
    await act(async () => { root.render(<OperationsConsole initialTab="products" />); });
    expect(element.textContent).toContain('¥45');
    expect(element.querySelector('a')?.href).toContain('/admin/stores/A?productId=p');
    expect(element.textContent).not.toContain('新增商品');
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(element.textContent).not.toContain('¥45');
    expect(element.querySelector('a')).toBeNull();
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await act(async () => { resolveNew({ ok: true, json: async () => result('B', '¥99.90') }); });
    await act(async () => { resolveOld({ ok: true, json: async () => result('A', '¥45') }); });
    expect(element.textContent).toContain('¥99.90');
    expect(element.textContent).not.toContain('¥45');
    expect(element.querySelector('a')?.href).toContain('/admin/stores/B?productId=p');
  } finally { await act(async () => root.unmount()); element.remove(); vi.unstubAllGlobals(); }
});

it('shows pre-show status and saves a selected current SKU against the catalog version', async () => {
  const result = { ok: true, active: null, catalog: { status: 'bound', storeId: 'A', bindingId: 'binding', bindingRevision: 2 }, plan: { ids: [], currentId: null }, roles: { status: 'available', greetingLoaded: false, salesLoaded: false }, nativeSession: { status: 'none' }, sessionContext: { saved: null }, operations: { script: { revision: 1, text: '' }, products: { revision: 3, items: [{ id: 'sku-a', name: '2升', aliases: [], details: '直播价 ¥45.00', editUrl: null }] } } };
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => ({ ok: true, json: async () => result }));
  vi.stubGlobal('fetch', fetcher);
  const element = document.createElement('div'); document.body.append(element); const root = createRoot(element);
  try {
    await act(async () => { root.render(<OperationsConsole initialTab="products" />); });
    expect(element.textContent).toContain('当前门店：A'); expect(element.textContent).toContain('尚无会话');
    const checkbox = element.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => checkbox.click());
    const select = element.querySelector<HTMLSelectElement>('select')!;
    await act(async () => { select.value = 'sku-a'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    const button = [...element.querySelectorAll('button')].find((item) => item.textContent === '保存本场选品')!;
    await act(async () => button.click());
    const call = fetcher.mock.calls.find((item) => item[1]?.method === 'POST')!;
    expect(JSON.parse(call[1]!.body as string)).toEqual({ domain: 'show-products', ids: ['sku-a'], currentId: 'sku-a', key: 'binding:2', revision: 3 });
  } finally { await act(async () => root.unmount()); element.remove(); vi.unstubAllGlobals(); }
});

it('distinguishes the saved next directory from the verified native directory and skill observations', async () => {
  const result = { ok: true, active: null, catalog: { status: 'bound', storeId: 'A', bindingId: 'b', bindingRevision: 1 }, plan: { ids: [], currentId: null }, roles: { status: 'available', greetingAvailable: true, greetingLoaded: true, salesAvailable: false, salesLoaded: true }, nativeSession: { status: 'verified', cwd: '/actual', sessionId: 's' }, sessionContext: { saved: { revision: 1, config: { enabled: true, cwd: '/next', skillSources: [], readRoots: [] } } }, operations: { script: { revision: 1, text: '' }, products: { revision: 0, items: [] } } };
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => result })));
  const element = document.createElement('div'); document.body.append(element); const root = createRoot(element);
  try {
    await act(async () => { root.render(<OperationsConsole />); });
    expect(element.textContent).toContain('下场工作目录：/next');
    expect(element.textContent).toContain('实际会话目录：/actual');
    expect(element.textContent).toContain('迎宾岗位：已加载');
    expect(element.textContent).toContain('导购岗位：不可用');
  } finally { await act(async () => root.unmount()); element.remove(); vi.unstubAllGlobals(); }
});

it('retains an unsaved show selection when the window is refocused', async () => {
  const result = { ok: true, active: null, catalog: { status: 'bound', storeId: 'A', bindingId: 'b', bindingRevision: 1 }, plan: { ids: [], currentId: null }, operations: { script: { revision: 1, text: '' }, products: { revision: 3, items: [{ id: 'sku-a', name: '商品', aliases: [], details: '', editUrl: null }] } } };
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => result })));
  const element = document.createElement('div'); document.body.append(element); const root = createRoot(element);
  try {
    await act(async () => { root.render(<OperationsConsole initialTab="products" />); });
    await act(async () => element.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(element.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(true);
    expect(element.textContent).toContain('未保存');
  } finally { await act(async () => root.unmount()); element.remove(); vi.unstubAllGlobals(); }
});

it('discards a selection draft explicitly when the store binding changes', async () => {
  let binding = 'a';
  const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, active: null, catalog: { status: 'bound', bindingId: binding, bindingRevision: 1 }, plan: { ids: [], currentId: null }, operations: { script: { revision: 1, text: '' }, products: { revision: 1, items: [{ id: 'sku', name: '商品', aliases: [], details: '' }] } } }) }));
  vi.stubGlobal('fetch', fetcher);
  const element = document.createElement('div'); document.body.append(element); const root = createRoot(element);
  try {
    await act(async () => { root.render(<OperationsConsole initialTab="products" />); });
    await act(async () => element.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    binding = 'b';
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(element.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
    expect(element.textContent).toContain('门店绑定已变化');
  } finally { await act(async () => root.unmount()); element.remove(); vi.unstubAllGlobals(); }
});

it('locks selection while saving and retains it after a failed save', async () => {
  const result = { ok: true, active: null, catalog: { status: 'bound', bindingId: 'b', bindingRevision: 1 }, plan: { ids: [], currentId: null }, operations: { script: { revision: 1, text: '' }, products: { revision: 1, items: [{ id: 'sku', name: '商品', aliases: [], details: '' }] } } };
  let finish!: (value: unknown) => void;
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'POST' ? new Promise((resolve) => { finish = resolve; }) : { ok: true, json: async () => result }));
  const element = document.createElement('div'); document.body.append(element); const root = createRoot(element);
  try {
    await act(async () => { root.render(<OperationsConsole initialTab="products" />); });
    await act(async () => element.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    const button = [...element.querySelectorAll('button')].find((item) => item.textContent === '保存本场选品')!;
    await act(async () => button.click());
    expect(element.textContent).toContain('正在保存');
    expect(element.querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled).toBe(true);
    await act(async () => finish({ ok: false, json: async () => ({ ok: false, error: '门店或商品已变化，请重新读取' }) }));
    expect(element.textContent).toContain('门店或商品已变化');
    expect(element.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(true);
  } finally { await act(async () => root.unmount()); element.remove(); vi.unstubAllGlobals(); }
});
