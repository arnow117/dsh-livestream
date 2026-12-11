/**
 * 受管问路回合的公开指引归属与发布边界裁决（FEAT-026 Review 返修）。
 *
 * 归属只来自宿主自己提交、并由 SDK 原生提交成功的公开指引消息：记录 Session、turn、
 * SDK 原生消息标识，以及该消息里公开指引的精确字符范围。比较源是这些**实际公开过**的句子，
 * 从不取自历史任意句、用户输入、模型自报标签或关键词表。
 *
 * 边界（不得被当成任意文本的语义保证）：只认与已公开句**逐字相同且正好独立成句**的片段。
 * 同义改述、句中提及、引号里的转述一律保留——它们不是"已播过的公开指引"。
 */
import { sameStoreBinding, type StoreBinding } from './storeChannel';
import { createHash } from 'node:crypto';

/** 一条已成功提交的公开指引在原生消息里的归属。 */
export interface RouteAttribution {
  readonly sessionId: string;
  /** 提交该指引的原生回合号。 */
  readonly turn: number;
  /** SDK 原生消息标识。 */
  readonly messageId: string;
  /** 公开指引在该消息文本中的精确字符范围终点。 */
  readonly routeEnd: number;
  /** 发布时的门店绑定身份：只有同一绑定的归属参与比较。 */
  readonly binding: StoreBinding;
}

/** 宿主已公开、等待原生提交确认的指引。 */
interface PendingPublication {
  readonly sessionId: string;
  readonly turn: number;
  /** 用摘要确认原生提交，不跨轮保留门店原文。 */
  readonly publishedDigest: string;
  /** 公开指引在已公开文本中的精确字符范围终点。 */
  readonly routeEnd: number;
  readonly binding: StoreBinding;
}

/** 每场会话保留的归属条数上限（有界索引）。 */
const MAX_ATTRIBUTIONS_PER_SESSION = 16;
/** 待确认的已发布指引上限。 */
const MAX_PENDING = 32;
const MAX_SESSIONS = 64;

/**
 * 已提交公开指引的有界归属索引。
 *
 * 归属只在原生提交确认之后才落库：候选文字取自已提交的原生消息本身，不保留门店读回的
 * 原值，也不从历史里猜。
 */
export class RouteAttributionIndex {
  private readonly pending = new Map<string, PendingPublication>();
  private readonly bySession = new Map<string, RouteAttribution[]>();

  /** 宿主公开一条指引时登记：提交成功后才成为归属。 */
  expect(sessionId: string, turn: number, publishedText: string, routeEnd: number, binding: StoreBinding): void {
    this.pending.set(`${sessionId}:${turn}`, { sessionId, turn, publishedDigest: digest(publishedText), routeEnd, binding });
    while (this.pending.size > MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);
  }

  /**
   * 原生消息提交成功时确认归属：只有内容与宿主公开文本逐字相同的那条才算数。
   */
  confirm(sessionId: string, turn: number, messageId: string, committedText: string): void {
    const key = `${sessionId}:${turn}`;
    const pending = this.pending.get(key);
    if (!pending) return;
    if (digest(committedText) !== pending.publishedDigest) return;
    this.pending.delete(key);
    // 缺值轮公开的是求助话术而不是公开指引：没有可比较的路线归属。
    if (pending.routeEnd <= 0) return;
    const list = this.bySession.get(sessionId) ?? [];
    list.push({ sessionId, turn, messageId, routeEnd: pending.routeEnd, binding: pending.binding });
    while (list.length > MAX_ATTRIBUTIONS_PER_SESSION) list.shift();
    this.bySession.delete(sessionId);
    this.bySession.set(sessionId, list);
    while (this.bySession.size > MAX_SESSIONS) this.bySession.delete(this.bySession.keys().next().value!);
  }

  /** 本会话同一绑定下已提交成功的归属。 */
  candidates(sessionId: string, binding: StoreBinding): RouteAttribution[] {
    return (this.bySession.get(sessionId) ?? []).filter((attribution) => sameStoreBinding(attribution.binding, binding));
  }

  forget(sessionId: string): void {
    this.bySession.delete(sessionId);
    for (const key of [...this.pending.keys()]) if (key.startsWith(`${sessionId}:`)) this.pending.delete(key);
  }
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

const sentenceSegmenter = new Intl.Segmenter('zh', { granularity: 'sentence' });

/**
 * 去掉与 fact 逐字相同、且正好独立成句的片段。
 *
 * 只有从句边界开始、并在句边界结束的 fact 才算命中：句中提及、引号里的转述、同义
 * 改述都不动。
 */
export function removeStandaloneSentence(text: string, fact: string): string {
  if (!text || !fact) return text;
  const segments = [...sentenceSegmenter.segment(text)];
  const ends = new Set(segments.map(({ index, segment }) => index + segment.trimEnd().length));
  let cursor = 0;
  let kept = '';
  for (const { index } of segments) {
    if (index < cursor || !text.startsWith(fact, index) || !ends.has(index + fact.length)) continue;
    kept += text.slice(cursor, index);
    cursor = index + fact.length;
  }
  return kept + text.slice(cursor);
}

/**
 * 发布边界裁决：去掉与已证历史冲突逐字相同且独立成句的片段，以及被模型重复的当轮同句；
 * 其余文本原样保留。
 *
 * @param text 模型的完整最终文本（多块拼接后的原文）。
 * @param facts 本轮要比对的句子：此前实际公开过的路线句，外加本轮即将公开的当轮指引。
 */
export function arbitrateRouteEcho(text: string, facts: readonly string[]): string {
  let out = text;
  // A removal can make previously separated fragments adjacent; repeat until
  // no further complete, attributed sentence can be removed.
  let previous: string;
  do {
    previous = out;
    for (const fact of facts) out = removeStandaloneSentence(out, fact);
  } while (out !== previous);
  return out.trim();
}

/** Extract only destinations explicitly named before a location question. */
export function guidanceDestinations(inputs: readonly { text: string }[]): string[] {
  const found = new Set<string>();
  for (const { text } of inputs) {
    for (const clause of text.split(/[，,。；;！？!?\n]/)) {
      const match = clause.trim().match(/^(?:请问|您好|你好)?\s*(.{1,16}?)(?:在哪里|在哪儿|在哪边|在哪|位于哪里|的位置(?:在哪里|在哪儿|在哪))$/);
      const destination = match?.[1]?.trim();
      if (destination) found.add(destination);
    }
  }
  return [...found];
}

/**
 * 从已提交的原生消息里取回实际公开过的路线句。
 *
 * @param candidates 本会话同一绑定下的归属。
 * @param readText 按原生消息标识读回该消息的已公开文本；读不到则该候选不可比。
 */
export function publishedRouteTexts(
  candidates: readonly RouteAttribution[],
  readText: (messageId: string) => string | undefined,
): string[] {
  const routes: string[] = [];
  for (const candidate of candidates) {
    const text = readText(candidate.messageId);
    if (text === undefined) continue;
    const route = text.slice(0, candidate.routeEnd);
    if (route && !routes.includes(route)) routes.push(route);
  }
  return routes;
}
