/**
 * FEAT-016 owner 可见设置流 + 报名链接独立开关：登记区默认关闭、单一开关
 * 打开即自动采用唯一固定问卷链接（复用既有政策与发送限制）、关闭保留原入口
 * 数据、保存零外部请求。owner 身份拒绝与真实 SDK 边界沿既有 httpSessionOwnerSdk
 * 语义不变（未改动其校验路径），此处只验证登记设置面。
 */
// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublicChatSettingsPanel, type PublicChatView } from '../../src/publicChat/PublicChatSettingsPanel';
import { applySettingsPatch, DEFAULT_PUBLIC_CHAT_SETTINGS, parsePublicChatSettings,
  serializePublicChatSettings, isRegistrationConfigured, type PublicChatSettings } from '../../src/publicChat/settings';
import { registrationPolicy, renderRegistrationReply } from '../../src/publicChat/registrationPolicy';

// A synthetic policy exercises the configured UI without putting a real URL in
// the public package. Other tests verify the shipped empty policy separately.
vi.mock('../../src/publicChat/httpHelper/registration_policy.json', async () => ({
  default: (await import('./fixtures/registration-policy.json')).default,
}));

const baseView: PublicChatView = {
  available: false, starting: false, hold: false, grant: null, identity: null,
  messages: [], controls: [],
  registration: { dispatching: false, cooldownRemainingMs: 0, last: null, counts: { attempts: 0, succeeded: 0, unknown: 0 } },
};

let host: HTMLElement | null = null;
let root: Root | null = null;

async function renderPanel(saved: PublicChatSettings, onSave: (settings: PublicChatSettings) => Promise<void>): Promise<void> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const view = { ...baseView };
  let current = saved;
  const draw = () => {
    root!.render(<PublicChatSettingsPanel saved={current} targetKey="test-target"
      onSave={async (value) => { await onSave(value); current = value; draw(); }}
      onView={async () => view} onAction={async () => ({})} />);
  };
  // 保存成功后回传新的已保存设置并重渲染，与 console.tsx 的 setHost 行为一致。
  await act(async () => { draw(); });
}

function text(): string {
  return host?.textContent ?? '';
}

async function clickButton(label: string): Promise<void> {
  const button = [...(host?.querySelectorAll('button') ?? [])].find((item) => item.textContent?.includes(label));
  expect(button, `button ${label} unavailable`).toBeTruthy();
  await act(async () => { Simulate.click(button as unknown as Element); });
  await Promise.resolve();
}

function registrationToggle(): HTMLInputElement {
  const toggle = [...(host?.querySelectorAll('input[type="checkbox"]') ?? [])].map((item) => item as HTMLInputElement)
    .find((item) => item.nextSibling?.textContent?.includes('报名问询') || item.parentElement?.textContent?.includes('报名问询'));
  expect(toggle, 'registration toggle unavailable').toBeTruthy();
  return toggle!;
}

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  host?.remove();
  host = null;
});

describe('registration settings in the original public chat drawer', () => {
  it('shows the registration section default-off with the fixed reply text', async () => {
    await renderPanel(parsePublicChatSettings({}), async () => {});
    expect(text()).toContain('报名链接回复（独立开关，默认关闭）');
    expect(text()).toContain(renderRegistrationReply());
    const toggle = registrationToggle();
    expect(toggle.checked).toBe(false);
    // 独立开关：不再要求先配置入口，勾选即可（保存才生效）。
    expect(toggle.disabled).toBe(false);
    expect(text()).toContain('未配置或已关闭');
  });

  it('turning the switch on auto-uses the fixed URL and saves without external calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const saves: Array<PublicChatSettings> = [];
    await renderPanel(parsePublicChatSettings({ enabled: true }), async (value) => { saves.push(value); });
    const toggle = registrationToggle();
    expect(toggle.disabled).toBe(false);
    expect(isRegistrationConfigured({ enabled: true, shareUrl: registrationPolicy.shareUrl })).toBe(true);
    // 打开：自动补齐唯一固定入口，一次保存即完成配置。
    await act(async () => { toggle.click(); });
    expect(registrationToggle().checked).toBe(true);
    expect(text()).toContain('已配置，等待核查、授权与真实问询');
    await clickButton('保存公屏设置');
    expect(saves.length).toBe(1);
    expect(saves[0].registration).toEqual({ enabled: true, shareUrl: registrationPolicy.shareUrl });
    expect(fetchSpy).not.toHaveBeenCalled();
    // 关闭：开关停用但保留原入口数据；重新打开无需再配置。
    await act(async () => { registrationToggle().click(); });
    expect(registrationToggle().checked).toBe(false);
    expect(text()).toContain('未配置或已关闭');
    await clickButton('保存公屏设置');
    expect(saves.length).toBe(2);
    expect(saves[1].registration).toEqual({ enabled: false, shareUrl: registrationPolicy.shareUrl });
    await act(async () => { registrationToggle().click(); });
    expect(registrationToggle().checked).toBe(true);
    await clickButton('保存公屏设置');
    expect(saves.length).toBe(3);
    expect(saves[2].registration).toEqual({ enabled: true, shareUrl: registrationPolicy.shareUrl });
    fetchSpy.mockRestore();
  });

  it('repairs a legacy enabled-but-unconfigured entry with one switch and no external calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const saves: Array<PublicChatSettings> = [];
    // 旧数据兼容：enabled 已开但入口为空，开关显示未配置，一次打开即修复。
    await renderPanel(parsePublicChatSettings({ registration: { enabled: true, shareUrl: '' } }), async (value) => { saves.push(value); });
    const toggle = registrationToggle();
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(false);
    await act(async () => { toggle.click(); });
    await clickButton('保存公屏设置');
    expect(saves.length).toBe(1);
    expect(saves[0].registration).toEqual({ enabled: true, shareUrl: registrationPolicy.shareUrl });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('round-trips the registration settings through strict patch and serialization', () => {
    const enabled = applySettingsPatch(DEFAULT_PUBLIC_CHAT_SETTINGS, { registration: { enabled: true, shareUrl: registrationPolicy.shareUrl } });
    expect(enabled.ok).toBe(true);
    if (enabled.ok) {
      const serialized = serializePublicChatSettings(enabled.next);
      expect(parsePublicChatSettings(serialized).registration).toEqual({ enabled: true, shareUrl: registrationPolicy.shareUrl });
    }
    for (const patch of [{ registration: { enabled: true, shareUrl: registrationPolicy.shareUrl, extra: 1 } },
      { registration: { enabled: true, shareUrl: `${registrationPolicy.shareUrl}/records` } },
      { registration: null }]) {
      expect(applySettingsPatch(DEFAULT_PUBLIC_CHAT_SETTINGS, patch).ok).toBe(false);
    }
    // 旧宿主设置缺 registration 字段时保持默认关闭。
    expect(parsePublicChatSettings({ enabled: true, reply: false }).registration).toEqual({ enabled: false, shareUrl: '' });
  });
});
