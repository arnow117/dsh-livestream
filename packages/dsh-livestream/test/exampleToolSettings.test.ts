import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * FEAT-023 AC-12：公开示例工具的开关接在正常设置上——默认关闭、主人通过 owner 路由显式开启、
 * 可读回并落盘；非布尔值一律拒绝且不改动已保存的设置。
 */

describe('example tool setting (FEAT-023 AC-12)', () => {
  let dir: string;
  let routes: Map<string, (request: Request) => Promise<Response> | Response>;
  let runtime: typeof import('../src/dsh/runtime');
  const previous = { ...process.env };

  const post = async (data: unknown): Promise<Response> =>
    routes.get('/api/dsh-livestream/settings')!(new Request('http://localhost/', { method: 'POST', body: JSON.stringify(data) }));

  const savedSettings = (): { exampleToolEnabled?: unknown } =>
    JSON.parse(readFileSync(join(dir, 'dsh-livestream', 'settings.json'), 'utf8')) as { exampleToolEnabled?: unknown };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-example-tool-settings-'));
    await mkdir(join(dir, 'dsh-livestream'), { recursive: true });
    await writeFile(join(dir, 'dsh-livestream', 'settings.json'), JSON.stringify({ stagePort: 0 }));
    process.env.DSH_HOME = dir;
    const host = await import('../src/dsh/index');
    runtime = await import('../src/dsh/runtime');
    routes = new Map();
    host.apply({
      effect(effect: () => unknown, label?: string) {
        if (['state', 'settings'].includes(label ?? '')) effect();
      },
      provide() {},
      plugin: {},
      connection: { admit: () => ({ peer: {} }), fetch: { register(route: { path: string; fetch: (request: Request) => Promise<Response> | Response }) { routes.set(route.path, route.fetch); return () => {}; } } },
    });
  });

  afterAll(async () => {
    runtime.show.dispose();
    process.env = previous;
    await rm(dir, { recursive: true, force: true });
  });

  it('ships the switch default-off and readable back through the owner route', async () => {
    expect(runtime.settings.exampleToolEnabled).toBe(false);
    expect(savedSettings().exampleToolEnabled).toBe(false);
    const state = await (await routes.get('/api/dsh-livestream/state')!(new Request('http://localhost/'))).json();
    expect(state.settings.exampleToolEnabled).toBe(false);
  });

  it('persists an owner-side switch and reads it back', async () => {
    const enabled = await post({ exampleToolEnabled: true });
    expect(enabled.status).toBe(200);
    expect(runtime.settings.exampleToolEnabled).toBe(true);
    expect(savedSettings().exampleToolEnabled).toBe(true);
    const state = await (await routes.get('/api/dsh-livestream/state')!(new Request('http://localhost/'))).json();
    expect(state.settings.exampleToolEnabled).toBe(true);
    const disabled = await post({ exampleToolEnabled: false });
    expect(disabled.status).toBe(200);
    expect(runtime.settings.exampleToolEnabled).toBe(false);
    expect(savedSettings().exampleToolEnabled).toBe(false);
  });

  it('rejects non-boolean values without touching the saved settings', async () => {
    runtime.updateSettings({ exampleToolEnabled: false });
    for (const value of [1, 'yes', null]) {
      const response = await post({ exampleToolEnabled: value });
      expect(response.status).toBe(400);
      expect(runtime.settings.exampleToolEnabled).toBe(false);
    }
    expect(savedSettings().exampleToolEnabled).toBe(false);
  });
});
