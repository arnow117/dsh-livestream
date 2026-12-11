import React from 'react';
import * as jsx from 'react/jsx-runtime';
import { createRoot } from 'react-dom/client';

let Main: React.ComponentType;
const context = {
  effect(fn: () => unknown) { return fn(); },
  inject(_deps: string[], fn: (ctx: unknown) => void) {
    fn({ remote: { credentials: { describe: async () => ({ ok: true, value: {} }), set: async () => {} } }, effect() {} });
  },
  slots: {
    inject(_name: string, fn: () => void) { fn(); },
    register(spec: { key?: string }, component: React.ComponentType) {
      if (spec.key === 'dsh-livestream') Main = component;
      return () => {};
    },
  },
  // FEAT-023：直播台的开始动作要一个工作区标识才能创建会话（宿主按它核对工作区存在）
  workspaces: { list: { getSnapshot: () => ({ items: [{ workspaceId: 'synthetic-workspace' }] }) } },
  uiWorkspace: { openSession() {} },
  sessions: { create: async () => '', using: async (_a: unknown, _b: unknown, fn: (value: unknown) => unknown) => fn({ ready: Promise.resolve({ session: { rename: async () => {} } }) }) },
  remote: { agentPresets: { select: async () => ({ ok: true }) } },
  layout: { selectPanel() {} },
};
(window as any).__ModuleLoader__ = {
  load({ factory }: { factory: (require: (name: string) => unknown) => { apply: (ctx: unknown) => void } }) {
    const plugin = factory((name) => {
      if (name === 'react') return React;
      if (name === 'react/jsx-runtime') return jsx;
      throw new Error('unexpected client dependency');
    });
    plugin.apply(context);
    createRoot(document.getElementById('root')!).render(React.createElement(Main));
  },
};
