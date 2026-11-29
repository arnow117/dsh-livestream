import { describe, expect, it } from 'vitest';
import { classifyRegistrationQuestion, registrationPolicy, renderRegistrationReply } from '../../src/publicChat/registrationPolicy';
import { controlPayloadHash } from '../../src/publicChat/grantAuthority';
import { validatePublicText } from '../../src/publicChat/textPolicy';

describe('fixed registration policy', () => {
  it.each(['怎么报名？', '我想登记，链接在哪？', '我想报名，怎么填？', '报名入口再发一下'])('recognizes %s', (text) => {
    expect(classifyRegistrationQuestion(text).kind).toBe('request');
  });
  it.each(['不用报名', '我已经登记了', '怎么取消报名？', '你刚说了报名这个词', '帮我查登记好了没有', '今天讲什么？', '链接？', '报名入口',
    '我不想报名，链接在哪？', '他说“怎么报名？”', '怎么报名？ https://example.com', '报名入口 my@example.com'])('does not request for %s', (text) => {
    expect(classifyRegistrationQuestion(text).kind).not.toBe('request');
  });
  it('rejects malformed or oversized input and keeps ordinary URL rejection', () => {
    expect(classifyRegistrationQuestion('\ud800').kind).not.toBe('request');
    expect(classifyRegistrationQuestion('怎么报名？'.repeat(100)).kind).not.toBe('request');
    // 公开构建：固定策略无入口，渲染文本不含链接，也不作为普通文字发送。
    expect(registrationPolicy.shareUrl).toBe('');
    expect(renderRegistrationReply()).toBe(`报名/登记请自愿填写：${registrationPolicy.shareUrl}`);
    expect(renderRegistrationReply()).not.toMatch(/https?:\/\//i);
    expect(controlPayloadHash(registrationPolicy)).toBe('d6cff8937a98d976ac752feebb545f41e15784ed6c8f8f8dd03aad354a57c18d');
    expect(validatePublicText(`${renderRegistrationReply()}https://example.com/reg`).ok).toBe(false);
  });
});

describe('registration settings', () => {
  it('defaults old settings to disabled and accepts only the exact public link', async () => {
    const { applySettingsPatch, parsePublicChatSettings, serializePublicChatSettings } = await import('../../src/publicChat/settings');
    const current = parsePublicChatSettings({ enabled: true });
    expect(current.registration).toEqual({ enabled: false, shareUrl: '' });
    const saved = applySettingsPatch(current, { registration: { enabled: true, shareUrl: registrationPolicy.shareUrl } });
    expect(saved.ok).toBe(true);
    if (saved.ok) expect(parsePublicChatSettings(serializePublicChatSettings(saved.next)).registration).toEqual({ enabled: true, shareUrl: registrationPolicy.shareUrl });
    for (const registration of [{ shareUrl: registrationPolicy.shareUrl + '?x=1' }, { shareUrl: 'https://example.com' },
      { enabled: true, arbitrary: 'value' }, { enabled: null }]) {
      expect(applySettingsPatch(current, { registration }).ok).toBe(false);
    }
  });
  it('keeps the public default unconfigurable: an empty entry never counts as configured', async () => {
    const { applySettingsPatch, isRegistrationConfigured, parsePublicChatSettings } = await import('../../src/publicChat/settings');
    const current = parsePublicChatSettings({ enabled: true });
    expect(isRegistrationConfigured(current.registration)).toBe(false);
    const saved = applySettingsPatch(current, { registration: { enabled: true, shareUrl: registrationPolicy.shareUrl } });
    expect(saved.ok).toBe(true);
    if (saved.ok) expect(isRegistrationConfigured(saved.next.registration)).toBe(false);
  });
});
