import React from 'react';
import { createRoot } from 'react-dom/client';
import { bindConsole, bindCredentials, Console, CONSOLE_CSS } from '../../src/console/console';

// 真实控制台组件；会话创建桥接到 fixture 的正式预设会话（原生 create + 预设挂载）。
const style = document.createElement('style');
style.textContent = CONSOLE_CSS;
document.head.append(style);
bindCredentials({ describe: async () => ({ ok: true, value: {} }), set: async () => {} });
bindConsole({
  workspaces: { list: { getSnapshot: () => ({ items: [{ workspaceId: 'rehearsal' }] }) } },
  uiWorkspace: { openSession() {} },
  sessions: {
    create: async () => {
      const response = await fetch('/__create-session', { method: 'POST' });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
      return body.sessionId as string;
    },
    using: async (_target: unknown, _options: unknown, operation: (reference: { ready: Promise<{ session: { rename?: (title?: string) => Promise<unknown> } }> }) => unknown) =>
      operation({ ready: Promise.resolve({ session: { rename: async () => {} } }) }),
  },
  remote: { agentPresets: { select: async (_session: unknown, preset: string) => {
    await fetch('/__preset', { method: 'POST', body: preset });
    return { ok: true };
  } } },
  layout: { selectPanel() {} },
});
createRoot(document.getElementById('root')!).render(<Console />);
