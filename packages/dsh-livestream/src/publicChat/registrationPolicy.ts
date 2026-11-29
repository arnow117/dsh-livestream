import policy from './httpHelper/registration_policy.json';
import { isWellFormedUnicode } from './textPolicy';

/** Public, immutable policy; authority and hashing stay in the trusted host. */
export const registrationPolicy = Object.freeze(policy);
export const renderRegistrationReply = (): string => registrationPolicy.prefix + registrationPolicy.shareUrl;

export type RegistrationClassification =
  | { kind: 'request'; reason: 'explicit_request' }
  | { kind: 'no_request'; reason: 'not_a_request' }
  | { kind: 'ambiguous'; reason: 'unsafe_or_unclear' };

/** Whole-message matching deliberately favors false negatives over unsolicited links. */
export function classifyRegistrationQuestion(text: unknown): RegistrationClassification {
  if (typeof text !== 'string' || text.length > 120 || !isWellFormedUnicode(text)) {
    return { kind: 'ambiguous', reason: 'unsafe_or_unclear' };
  }
  const value = text.trim();
  if (/[“”‘’"'「」『』《》<>]|(?:https?:\/\/|www\.|@|[0-9]{5,})/i.test(value)
    || /(?:不想|不用|不要|已经|已(?:经)?|取消|退出|查|别人|他说|她说|你说|刚说)/.test(value)) {
    return { kind: 'ambiguous', reason: 'unsafe_or_unclear' };
  }
  const ending = '[？?！!。\\s]*';
  const simple = `(?:怎么(?:报名|登记)|(?:报名|登记)(?:怎么(?:填|填写|参加)|(?:入口|链接|地址)(?:在哪|在哪里|是什么|再发一下|发一下|给我一下)))`;
  const compound = `(?:我想(?:报名|登记)[，, ]*(?:链接|入口|地址)(?:在哪|在哪里|是什么)|我想(?:报名|登记)[，, ]*怎么(?:填|填写|参加))`;
  if (new RegExp(`^(?:${simple}|${compound})${ending}$`).test(value)) {
    return { kind: 'request', reason: 'explicit_request' };
  }
  return { kind: 'no_request', reason: 'not_a_request' };
}
