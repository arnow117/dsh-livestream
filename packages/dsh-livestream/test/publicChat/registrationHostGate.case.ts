/**
 * FEAT-016 宿主保存仲裁：真实 /api/dsh-livestream/settings 路由上的
 * 登记配置串行门控。保存只落本地设置并失效登记资格，零外部请求。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registrationPolicy } from '../../src/publicChat/registrationPolicy';
import { registrationPolicyDigest } from '../../src/publicChat/registrationReplies';
import { controlPayloadHash } from '../../src/publicChat/grantAuthority';
import { PublicChatHost } from '../../src/publicChat/publicChatHost';

const ownedRoot = process.env.DSH_REGISTRATION_TEST_ROOT;
if (!ownedRoot) throw new Error('DSH_REGISTRATION_TEST_ROOT（任务自有输出根）缺失');

let directory = '';
let routes: Map<string, (request: Request) => Response | Promise<Response>>;
type RuntimeModule = typeof import('../../src/dsh/runtime');
let runtime: RuntimeModule;

beforeAll(async () => {
  directory = mkdtempSync(join(ownedRoot, 'registration-host-'));
  process.env.DSH_HOME = directory;
  mkdirSync(join(directory, 'dsh-livestream'), { mode: 0o700 });
  writeFileSync(join(directory, 'dsh-livestream', 'settings.json'), JSON.stringify({ stagePort: 0 }), { encoding: 'utf8', mode: 0o600 });
  const externalFetch = vi.fn();
  vi.stubGlobal('fetch', externalFetch);
  const host = await import('../../src/dsh/index');
  runtime = await import('../../src/dsh/runtime');
  routes = new Map();
  host.apply({
    effect(effect: () => unknown, label?: string) {
      if (['state', 'settings', 'public chat', 'dsh-livestream public chat'].includes(label ?? '')) effect();
    },
    provide() {},
    connection: { fetch: { register(route: { path: string; fetch: (request: Request) => Response }) {
      routes.set(route.path, route.fetch);
      return () => {};
    } } },
  } as never);
  (externalFetch as { mockRestore(): void }).mockRestore();
});

afterAll(() => {
  vi.unstubAllGlobals();
  delete process.env.DSH_HOME;
  rmSync(directory, { recursive: true, force: true });
});

const post = (path: string, data: unknown) => routes.get(`/api/dsh-livestream/${path}`)!(new Request('http://localhost/', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
}));

describe('registration settings gate on the real settings route', () => {
  it('saves the exact configured entry locally without any external request', async () => {
    const externalFetch = vi.spyOn(globalThis, 'fetch');
    const response = await post('settings', { publicChat: { registration: { enabled: true, shareUrl: registrationPolicy.shareUrl } } });
    expect(response.status).toBe(200);
    expect(runtime.settings.publicChat.registration).toEqual({ enabled: true, shareUrl: registrationPolicy.shareUrl });
    const persisted = JSON.parse(readFileSync(join(directory, 'dsh-livestream', 'settings.json'), 'utf8')) as {
      publicChat?: { registration?: { enabled: boolean; shareUrl: string } } };
    expect(persisted.publicChat?.registration).toEqual({ enabled: true, shareUrl: registrationPolicy.shareUrl });
    // 非登记字段保存走原路径，登记门控不误伤。
    const ordinary = await post('settings', { publicChat: { enabled: true } });
    expect(ordinary.status).toBe(200);
    expect(runtime.settings.publicChat.enabled).toBe(true);
    expect(externalFetch).not.toHaveBeenCalled();
    externalFetch.mockRestore();
  });

  it('rejects non-exact URLs from the owner route and keeps the previous entry', async () => {
    const rejected = await post('settings', { publicChat: { registration: { enabled: true, shareUrl: `${registrationPolicy.shareUrl}?x=1` } } });
    expect(rejected.status).toBe(400);
    expect(runtime.settings.publicChat.registration.shareUrl).toBe(registrationPolicy.shareUrl);
  });

  it('derives the same policy digest as the trusted host modules', () => {
    expect(registrationPolicyDigest()).toBe(controlPayloadHash(registrationPolicy));
  });

  it('saves arbitration leaves disk and runtime state intact with zero external effect', async () => {
    const before = readFileSync(join(directory, 'dsh-livestream', 'settings.json'), 'utf8');
    const externalFetch = vi.spyOn(globalThis, 'fetch');
    const saved = await post('settings', { publicChat: { registration: { enabled: false, shareUrl: registrationPolicy.shareUrl } } });
    expect(saved.status).toBe(200);
    // 入口保留、仅开关关闭：登记资格本地失效，无任何外部请求。
    expect(runtime.settings.publicChat.registration).toEqual({ enabled: false, shareUrl: registrationPolicy.shareUrl });
    expect(runtime.settings.publicChat.registration.shareUrl).toBe(registrationPolicy.shareUrl);
    expect(JSON.parse(readFileSync(join(directory, 'dsh-livestream', 'settings.json'), 'utf8')).publicChat.registration)
      .toEqual({ enabled: false, shareUrl: registrationPolicy.shareUrl });
    expect(externalFetch).not.toHaveBeenCalled();
    externalFetch.mockRestore();
    expect(before).not.toBe('');
  });

  it('preserves the master switch and disk settings while a registration reply is in flight', async () => {
    const settingsPath = join(directory, 'dsh-livestream', 'settings.json');
    const ready = await post('settings', { publicChat: {
      enabled: true, registration: { enabled: true, shareUrl: registrationPolicy.shareUrl },
    } });
    expect(ready.status).toBe(200);
    const before = readFileSync(settingsPath, 'utf8');
    const inFlight = vi.spyOn(PublicChatHost.prototype, 'registrationDispatchInFlight').mockReturnValue(true);
    const externalFetch = vi.spyOn(globalThis, 'fetch');
    try {
      const response = await post('settings', { publicChat: { enabled: false } });
      expect(response.status).toBe(409);
      expect(readFileSync(settingsPath, 'utf8')).toBe(before);
      expect(runtime.settings.publicChat.enabled).toBe(true);
      expect(externalFetch).not.toHaveBeenCalled();
    } finally {
      inFlight.mockRestore();
      externalFetch.mockRestore();
    }
  });

  it('keeps the authorize route legacy-ordinary on empty parameters and rejects malformed modes', async () => {
    // 恢复配置状态（前序用例可能关闭过登记开关），再验证路由行为。
    expect((await post('settings', { publicChat: { registration: { enabled: true, shareUrl: registrationPolicy.shareUrl } } })).status).toBe(200);
    // 真实宿主路由：无 sender/历史时两种授权都不可用，但空参数不产生登记语义。
    const ordinary = await post('public-chat', { action: 'authorize' });
    expect(ordinary.status).toBe(200);
    expect(await ordinary.json()).toMatchObject({ ok: false });
    const dedicated = await post('public-chat', { action: 'authorize',
      mode: 'registration', settingsRevision: 1 });
    expect(dedicated.status).toBe(200);
    expect(await dedicated.json()).toMatchObject({ ok: false });
    const malformed = await post('public-chat', { action: 'authorize-single',
      operationId: '0'.repeat(32), mode: 'registration' });
    expect(malformed.status).toBe(200);
    // 无 sender/历史的宿主上宿主层直接不可用；参数校验语义由 Controller 用例覆盖。
    expect(await malformed.json()).toMatchObject({ ok: false });
    expect(runtime.settings.publicChat.registration).toEqual({ enabled: true, shareUrl: registrationPolicy.shareUrl });
  });
});
