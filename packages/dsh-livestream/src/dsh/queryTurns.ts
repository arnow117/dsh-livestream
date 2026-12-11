import { MUNICIPALITY_NAMES, PREFECTURE_PROVINCES } from '../body/adminDivisions';
import { parseWeatherLocation } from '../body/weather';

export interface TrustedQueryInput {
  participant: string;
  text: string;
}

export interface QueryTurn {
  agent: object;
  turn: number;
  sessionId: string;
  epoch: string;
  signal: AbortSignal;
  callerSignal: AbortSignal;
  controller: AbortController;
  inputs: TrustedQueryInput[];
  called: boolean;
  queryId?: string;
  /** 本回合实际执行的查询种类（executeQuery 认领后置位）：派发钩子据此对不再携带
   * 该 schema 的续答核对原权限——旧证据仍在历史里，失效授权的续答不得外发。 */
  calledKind: 'weather' | 'public_search' | null;
  invalidated: boolean;
  clarificationRequested: boolean;
  /** 已发起查询的回合以 needs_clarification 结果登记（observeReply 的话术标记不算）。 */
  clarifyOutcome: boolean;
  /** 天气授权实际合并了上一轮澄清上下文：发布新澄清时才允许继承旧上下文。 */
  mergedContextUsed: boolean;
  /** claim 时同会话/同 epoch 的未消费澄清上下文：被查询消耗后仍可供 finishTurn 接续。 */
  inheritedClarification: { sessionId: string; epoch: string; participant: string; text: string } | null;
  valid(): boolean;
}

const WEATHER_INTENT = /天气|气温|温度|几度|冷不冷|热不热|下雨|降水|下雪|预报/;
/** The same weather vocabulary used by query authorization. */
export function hasWeatherIntent(text: string): boolean { return WEATHER_INTENT.test(text); }
// Do not interpret the overlap in “当前天气” or “目前天气” as “前天”.
const DATE_INTENT = /\d{4}-\d{2}-\d{2}|\d{1,2}月\d{1,2}[日号]|(?:(?:今|明|后|昨)|(?<![当目])前)(?:天|日|早|晚|夜|晨|上午|下午|中午)|下周|本周|这周|周末|星期|周[一二三四五六日天]|下个?月|明年|预报/;
/** Isolate the actual weather question from other questions in the same trusted input.
 * A clarification supplement is kept separately after the original question has been selected.
 */
type WeatherPart = { text: string; kind: 'question' | 'followup' | 'supplement' };

function weatherQuestionScope(text: string, location: string, supplement = false): WeatherPart[] {
  const connector = /我还想问|还想问|另外(?:我)?(?:还)?想问/u;
  const questions: WeatherPart[] = [];
  let previousWeather = false;
  for (const sentence of text.split(/[？?。！!；;\n]+/u)) {
    const requests = sentence.split(connector);
    for (const [index, request] of requests.entries()) {
      const hasAnotherRequest = index + 1 < requests.length;
      const clauses = request.split(/[，,]/u).map((part) => part.trim()).filter(Boolean);
      const accepted = new Set<number>();
      for (let i = 0; i < clauses.length; i++) {
        const clause = clauses[i];
        if (!WEATHER_INTENT.test(clause)) {
          // A bare time follow-up immediately after this weather question belongs
          // to it; a separate route clause cannot become a weather supplement.
          const compact = clause.replace(/\s+/g, '');
          const followup = /^(?:\d{4}-\d{2}-\d{2}|\d{1,2}月\d{1,2}[日号]|(?:今|明|后|昨|前)(?:天|日|早|晚|夜|晨)|下周|本周|这周|周末|星期[一二三四五六日天]?|周[一二三四五六日天])(?:呢|如何|怎么样|呢怎么样)?$/u.test(compact);
          const explicitQuestion = /(?:呢|如何|怎么样)$/.test(compact);
          // A bare date followed by another clause may belong to that predicate.
          if ((i > 0 ? accepted.has(i - 1) : previousWeather) && followup
            && ((i === clauses.length - 1 && !hasAnotherRequest) || explicitQuestion)) questions.push({ text: clause, kind: 'followup' });
          continue;
        }
        if (clause.includes(location)) {
          questions.push({ text: clause, kind: 'question' });
          accepted.add(i);
        } else if (i > 0 && clauses[i - 1].includes(location)) {
          questions.push({ text: `${clauses[i - 1]}，${clause}`, kind: 'question' });
          accepted.add(i);
        } else if (supplement && clauses.length === 1) {
          questions.push({ text: clause, kind: 'question' });
          accepted.add(i);
        }
      }
      previousWeather = accepted.has(clauses.length - 1);
    }
  }
  return questions;
}

const WEATHER_TIME = String.raw`(?:\d{4}-\d{2}-\d{2}|\d{1,2}月\d{1,2}[日号]|(?:(?:今|明|后|昨)|(?<![当目])前)(?:天|日|早|晚|夜|晨|上午|下午|中午)|下周|本周|这周|周末|星期[一二三四五六日天]?|周[一二三四五六日天]|下个?月|明年)`;
const WEATHER_WORD = String.raw`(?:天气|(?:(?:最高|最低)\s*)?(?:气温|温度)|几度|冷不冷|热不热|(?:(?:会不会|会|是否|能否)\s*)?(?:下雨|降水|下雪)|预报)`;
const WEATHER_LINK = String.raw`[\s，,的在于会将要]*`;

/** Only directly composed weather times or already validated clarification supplements. */
function weatherTimes(parts: WeatherPart[], locations: string[], clarification: boolean, strict = true): string[] {
  const escaped = `(?:${locations.map((location) => location.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`;
  const time = WEATHER_TIME, weather = WEATHER_WORD, link = WEATHER_LINK;
  // End the composed expression at a weather question, not an unrelated predicate.
  const ending = String.raw`(?:预报)?(?:${weather}|怎么样|如何|怎样|好不好|会不会|有没有雨|有雨|最高|最低|是多少|多少度|多少|吗|呢|么|吧|啊|\s)*$`;
  const prefix = String.raw`^(?:\s|请问|请|麻烦|帮我|帮忙|我想知道|我想问|我想|想知道|想问|查一下|查查|查询|查|一下|给我|能否|可以|能不能|告诉我|问一下|问问)*`;
  const results: string[] = [];
  for (const part of parts) {
    const compact = part.text.trim();
    if (!compact) continue;
    if (part.kind === 'supplement') {
      const stripped = normalizeWeatherSupplement(compact);
      const iso = stripped.match(/\d{4}-\d{2}-\d{2}/g) ?? [];
      const rest = stripped.replace(/\d{4}-\d{2}-\d{2}/g, '');
      if (iso.length === 1 && (!rest || parsesAsSupplementPlace(rest))) results.push(iso[0]);
      continue;
    }
    if (part.kind === 'followup') {
      const bare = new RegExp(`^(${time})\\s*(?:呢|如何|怎么样|呢怎么样)?$`, 'u').exec(compact);
      if (bare) results.push(bare[1]);
      continue;
    }
    const combinations = [
      `(${time})${link}${escaped}${link}${weather}`,
      `${escaped}${link}(${time})${link}${weather}`,
      `${escaped}${link}${weather}${link}(${time})`,
      `${weather}${link}${escaped}${link}(${time})`,
    ];
    if (clarification && !locations.some((location) => compact.includes(location))) {
      combinations.push(`(${time})${link}${weather}`, `${weather}${link}(${time})`);
    }
    for (const pattern of combinations) {
      for (const match of compact.matchAll(new RegExp((strict ? prefix : '') + pattern + (strict ? ending : ''), 'gu'))) results.push(match[1]);
    }
  }
  return [...new Set(results)];
}

/** Any extra time in the selected question is ambiguity evidence, never authorization. */
function competingWeatherTimes(question: string): string[] {
  return [...question.matchAll(new RegExp(WEATHER_TIME, 'gu'))].map((match) => match[0]);
}

/**
 * 只去标点，保留影响词义的符号：+/#/%/@/&/_ 在 \p{P} 里（如 C# 的 #），删除会让
 * 「C#许可证」和「C许可证」在规范化后相撞。\p{S} 全保留。
 */
const KEPT_MEANING_SYMBOLS = new Set(['+', '#', '%', '@', '&', '_']);
const SEARCH_PUNCTUATION = /\p{P}/gu;

/**
 * 有界的等价规范化：NFC、去标点/符号、连续空白折叠、去首尾空白、casefold。
 * 只吸收大小写、空白和中英文标点的书写差异；比较仍要求规范化后的 query
 * 是规范化原文的子串，改写、添加新词或另一个问题依旧拒绝。
 */
function normalizeSearchText(value: string): string {
  return value.normalize('NFC')
    .replace(/[＋＃％＠＆＿]/g, (char) => ({ '＋': '+', '＃': '#', '％': '%', '＠': '@', '＆': '&', '＿': '_' }[char]!))
    .replace(SEARCH_PUNCTUATION, (char) => (KEPT_MEANING_SYMBOLS.has(char) ? char : ''))
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** 撤回/否定表述检测：地点 + 撤回词（「杭州算了」「杭州市现在几度，不查了」「别查杭州了」）。 */
function withdrawsPendingCheck(current: string, location: string): boolean {
  if (!current.includes(location)) return false;
  return /(?:别查|不用查|不查|算了|取消|不聊|不问|别问了|不聊了)/.test(current);
}

/** Normalize a participant's terminal punctuation consistently across clarification checks. */
function normalizeWeatherSupplement(text: string): string {
  return text.replace(/\s+/g, '').replace(/[。？！，,.?!；;]+$/u, '');
}

/** Freezes host-attributed messages for a single agent turn. */
export class QueryTurns {
  private readonly pending = new Map<string, TrustedQueryInput[]>();
  private readonly current = new WeakMap<object, QueryTurn>();
  private readonly turns = new Map<string, QueryTurn>();
  private latest: QueryTurn | null = null;
  private clarification: { sessionId: string; epoch: string; participant: string; text: string } | null = null;
  /** 发布当前 clarification 的租约：该租约被取消时，澄清授权一并撤销。 */
  private clarificationSource: QueryTurn | null = null;

  remember(messageId: string, inputs: TrustedQueryInput[]): void {
    this.pending.set(messageId, inputs.map((input) => ({ ...input })));
    while (this.pending.size > 100) this.pending.delete(this.pending.keys().next().value!);
  }

  begin(agent: object, turn: number, sessionId: string, epoch: string, signal: AbortSignal, messages: Array<{ id?: string }>): QueryTurn {
    const old = this.current.get(agent);
    const inputs = messages.flatMap((message) => {
      const bound = message.id ? this.pending.get(message.id) : undefined;
      if (message.id) this.pending.delete(message.id);
      return bound ?? [];
    });
    if (old && old.turn === turn && old.sessionId === sessionId) {
      if (old.valid() && old.epoch === epoch && old.callerSignal === signal && !old.called) {
        old.inputs.push(...inputs);
      }
      return old;
    }
    const controller = new AbortController();
    const lease: QueryTurn = {
      agent, turn, sessionId, epoch, callerSignal: signal, controller,
      signal: AbortSignal.any([signal, controller.signal]), inputs, called: false, calledKind: null, invalidated: false, clarificationRequested: false, clarifyOutcome: false, mergedContextUsed: false, inheritedClarification: null,
      valid() { return !this.invalidated && !this.signal.aborted; },
    };
    this.current.set(agent, lease);
    this.turns.set(`${sessionId}:${turn}`, lease);
    while (this.turns.size > 100) this.turns.delete(this.turns.keys().next().value!);
    return lease;
  }

  find(agent: object, signal: AbortSignal): QueryTurn | undefined {
    const lease = this.current.get(agent);
    return lease?.callerSignal === signal && lease.valid() ? lease : undefined;
  }

  forTurn(sessionId: string, turn: number): QueryTurn | undefined {
    return this.turns.get(`${sessionId}:${turn}`);
  }

  invalidateAll(): void {
    for (const lease of this.turns.values()) {
      if (!lease.invalidated) {
        lease.invalidated = true;
        lease.controller.abort();
      }
    }
    this.pending.clear();
    this.clarification = null;
  }

  startQuery(lease: QueryTurn, queryId: string): void {
    lease.queryId = queryId;
    this.latest = lease;
  }

  cancel(sessionId: string, queryId: string, epoch: string): { lease: QueryTurn; alreadyCancelled: boolean } | undefined {
    const lease = this.latest;
    if (!lease || lease.sessionId !== sessionId || lease.queryId !== queryId || lease.epoch !== epoch) return undefined;
    const alreadyCancelled = lease.invalidated;
    if (!alreadyCancelled) {
      lease.invalidated = true;
      lease.controller.abort();
    }
    // 被取消的查询已发布的澄清授权一并撤销，不得供后续回合继承
    if (this.clarificationSource === lease) {
      this.clarification = null;
      this.clarificationSource = null;
    }
    return { lease, alreadyCancelled };
  }

  observeReply(lease: QueryTurn, text: string): void {
    if (/请.{0,12}(?:城市|地点|日期|省|市|县)|哪个城市|哪个地方|哪一天|什么日期|具体.{0,8}(?:城市|日期)/.test(text)) lease.clarificationRequested = true;
  }

  /** 天气查询以 needs_clarification 结束时登记：本轮已消耗查询额度，但澄清接续仍然成立。 */
  noteClarified(lease: QueryTurn): void {
    if (lease.valid()) {
      lease.clarificationRequested = true;
      lease.clarifyOutcome = true;
    }
  }

  finishTurn(lease: QueryTurn): void {
    if (!lease.valid() || !lease.clarificationRequested) return;
    // 已发起查询的回合：只有查询实际以澄清结束才发布授权上下文；成功查询沿用 observeReply 的话术标记不算
    if (lease.called && !lease.clarifyOutcome) return;
    const weatherInputs = lease.inputs.filter((input) => input.participant && WEATHER_INTENT.test(input.text));
    const participants = new Set(weatherInputs.map((input) => input.participant));
    // 已调用查询的回合只继承本轮授权实际合并的上下文（mergedContextUsed 由天气授权在合并路径上置位）；
    // 未调用查询的回合：待澄清已是完整问题（含日期或地点）而新消息本身可解析出地点（非补充形态）
    // 时，是独立新问题——以本轮原文为准重置；补充形态（纯地点/纯日期/地点加日期）仍继承。
    // 撤回表述（「别查杭州了」「杭州算了」）同样重置
    const previousText = this.clarification?.text ?? lease.inheritedClarification?.text ?? null;
    const pendingComplete = !!previousText && (/\d{4}-\d{2}-\d{2}/.test(previousText)
      || !!parseWeatherLocation(previousText.replace(/\s+/g, '').replace(/[。？！，,.?!]+$/, '')));
    const currentText = lease.inputs.map((input) => input.text).join('\n');
    const currentStripped = normalizeWeatherSupplement(currentText);
    const pendingPlace = previousText ? (parseWeatherLocation(previousText.replace(/\s+/g, '').replace(/[。？！，,.?!]+$/, ''))?.leaf ?? null) : null;
    const currentIsWithdrawal = !!pendingPlace && currentStripped.includes(pendingPlace)
      && /(?:别查|不用查|不查|算了|取消|别问了|不聊)/.test(currentStripped);
    // 撤回表述清空待澄清：旧地点/日期不再被后续授权引用
    if (currentIsWithdrawal) {
      this.clarification = null;
      this.clarificationSource = null;
      return;
    }
    const currentIndependent = !!currentStripped
      && !!parseWeatherLocation(currentStripped) && !parsesAsSupplementPlace(currentStripped);
    const previous = lease.called
      ? (lease.mergedContextUsed ? (this.clarification ?? lease.inheritedClarification) : null)
      : (pendingComplete && (currentIndependent || currentIsWithdrawal) ? null
        : (this.clarification ?? lease.inheritedClarification));
    const sameContext = previous?.sessionId === lease.sessionId && previous.epoch === lease.epoch;
    const canContinue = sameContext && lease.inputs.some((input) => input.participant === previous.participant)
      && (participants.size === 0 || (participants.size === 1 && participants.has(previous.participant)));
    const participant = canContinue ? previous.participant : participants.size === 1 ? [...participants][0] : null;
    if (!participant) {
      this.clarification = null;
      return;
    }
    const fragments = lease.inputs.filter((input) => input.participant === participant).map((input) => input.text);
    const text = [...(canContinue ? [previous.text] : []), ...fragments].join('\n');
    this.clarification = text.length <= 2000
      ? { sessionId: lease.sessionId, epoch: lease.epoch, participant, text }
      : null;
    this.clarificationSource = this.clarification ? lease : null;
  }

  claim(lease: QueryTurn): boolean {
    if (!lease.valid() || lease.called) return false;
    lease.called = true;
    lease.inheritedClarification = this.clarification;
    this.clarification = null;
    return true;
  }

  authorizesSearch(lease: QueryTurn, query: string): boolean {
    if (typeof query !== 'string') return false;
    const normalizedQuery = normalizeSearchText(query);
    if (!normalizedQuery) return false;
    return lease.inputs.some((input) => normalizeSearchText(input.text).includes(normalizedQuery));
  }


/** A weather request is attributed as a whole; location and date never cross participants. */
  /**
   * 校验天气查询并给出「原文限定后的有效地点」：查询参数是原文提及的截短时（如原文
   * 「北京市朝阳区」查「朝阳区」），返回带原文上级行政区限定的完整写法供地理编码核对，
   * 同名叶名不会落到异地；未获授权返回 null。
   */
  /**
   * 校验天气查询并给出「原文完整提及分解后的有效地点 + 限定栈」：
   * 每个出现位置取最长可解析行政区 span（逐字符左走停在问界、容忍空格；向右以层级字收尾为界），
   * 分解出 [省?, 市?] 限定与叶级地点；查询参数只要是原文提及的一部分（截短/全称/简称），
   * 都以叶级地点 + 限定栈做地理编码与归属核对；多处提及限定栈冲突时澄清；未获授权返回 null。
   */
  weatherLocationFor(lease: QueryTurn, location: string, date?: string, onMissingDate?: () => void): { effective: string; parent: string[] } | null {
    if (typeof location !== 'string' || !location) return null;
    const byParticipant = new Map<string, string[]>();
    for (const input of lease.inputs) {
      if (!input.participant) continue;
      const texts = byParticipant.get(input.participant) ?? [];
      texts.push(input.text);
      byParticipant.set(input.participant, texts);
    }
    const previous = this.clarification;
    const currentOnly = [...byParticipant].map(([participant, texts]) => ({ participant, current: texts.join('\n') }))
      .filter(({ current }) => WEATHER_INTENT.test(current) && current.includes(location));
    const canMerge = (participant: string) => previous?.sessionId === lease.sessionId
      && previous.epoch === lease.epoch && previous.participant === participant;
    let candidate: { context: string; current: string; canUseClarification: boolean } | null = null;
    if (currentOnly.length === 1) {
      // 当前轮原文已包含查询地点：本轮独立成立，不合并澄清上下文（旧日期/旧地点不泄入新问题）
      candidate = { context: currentOnly[0].current, current: currentOnly[0].current, canUseClarification: false };
      // 当前轮含撤回表述（「杭州市现在几度，不查了」）→ 授权拒绝（撤回清空待澄清在下方统一处理）
      if (withdrawsPendingCheck(candidate.current, location)) return null;
    } else {
      // 合并上一轮澄清只在当前轮本身是补充形态（纯地点/纯日期/地点加日期）时进行；
      // 当前轮是新的完整问题（如「北京市现在几度」）时，模型传来的上一轮参数一律拒绝。
      const strippedOf = normalizeWeatherSupplement;
      // 补充形态：纯地点/纯日期/地点加日期——不含天气意图词（含 = 完整新问题而非补充）、
      // 不含撤回/否定表述（含 = 撤回而非补充）
      const supplementShaped = (current: string) => {
        const stripped = strippedOf(current);
        if (WEATHER_INTENT.test(stripped)) return false;
        if (/(?:别查|不用查|不查|算了|取消|不聊|不问|别问了)/.test(stripped)) return false;
        if (/^\d{4}-\d{2}-\d{2}$/.test(stripped)) return true;
        if (parsesAsSupplementPlace(stripped)) return true;
        const withoutDates = stripped.replace(/\d{4}-\d{2}-\d{2}/g, '');
        return withoutDates.length > 0 && parsesAsSupplementPlace(withoutDates);
      };
      // 补充里明确给出了新的地点（「吉林市 2026-11-29」）时，旧地点不得再借用本轮合并授权；
      // 撤回表述（「别查杭州了」）同样阻断
      const namesDifferentPlace = (current: string) => {
        const stripped = strippedOf(current);
        const withoutDates = stripped.replace(/\d{4}-\d{2}-\d{2}/g, '');
        return withoutDates.length > 0 && parsesAsSupplementPlace(withoutDates) && !withoutDates.includes(location);
      };
      const withdrawsPending = (current: string) => current.includes(location)
        && /(?:算了|不查|别查|不用查|取消|不聊|不问|别问了)/.test(current);
      // 撤回作用域：仅待澄清参与者本人的撤回清空待澄清（其他观众的同名撤回不影响）
      const withdrawingParticipant = [...byParticipant.entries()]
        .find(([participant, texts]) => texts.join('\n').includes(location)
          && withdrawsPendingCheck(texts.join('\n'), location))?.[0];
      if (withdrawingParticipant && previous?.participant === withdrawingParticipant) this.clarification = null;
      const merged = [...byParticipant].map(([participant, texts]) => {
        const current = texts.join('\n');
        const canUseClarification = canMerge(participant) && supplementShaped(current) && !namesDifferentPlace(current) && !withdrawsPending(current);
        return { participant, current, canUseClarification, context: canUseClarification ? `${previous!.text}\n${current}` : current };
      }).filter(({ context, current, canUseClarification }) => context.includes(location)
        && (WEATHER_INTENT.test(context) || (supplementShaped(current) && canUseClarification)));
      if (merged.length !== 1) return null;
      candidate = merged[0];
      if (candidate.canUseClarification) lease.mergedContextUsed = true;
      if (candidate.canUseClarification && !candidate.current.includes(location)
        && !(date && candidate.current.includes(date)) && !WEATHER_INTENT.test(candidate.current)) return null;
    }
    const previousParts = candidate.canUseClarification ? previous!.text.split('\n') : [];
    const previousQuestions = previousParts.map((part) => weatherQuestionScope(part, location, true)).filter((parts) => parts.length > 0);
    const previousSupplements = previousParts.filter((part) => {
      const stripped = normalizeWeatherSupplement(part);
      if (WEATHER_INTENT.test(stripped) || /(?:别查|不用查|不查|算了|取消|不聊|不问|别问了)/.test(stripped)) return false;
      const withoutDates = stripped.replace(/\d{4}-\d{2}-\d{2}/g, '');
      return /^\d{4}-\d{2}-\d{2}$/.test(stripped) || (!!withoutDates && parsesAsSupplementPlace(withoutDates));
    });
    const questionParts: WeatherPart[] = candidate.canUseClarification
      ? (previousQuestions.length === 1 ? [...previousQuestions[0], ...previousSupplements.map((text): WeatherPart => ({ text, kind: 'supplement' })), { text: candidate.current, kind: 'supplement' }] : [])
      : weatherQuestionScope(candidate.context, location);
    if (!questionParts.length) return null;
    // Use the same selected parts for location and date authorization.
    candidate.context = questionParts.map((part) => part.text).join('\n');
    // 提及分解：对每个出现位置取最长干净 span，叶级地点与限定栈取自该 span 的解析分解；
    // 多处提及的叶级地点或限定栈不同 → 澄清（同一叶名的限定栈一致则放行）
    let seenStack: { leaf: string; qualifiers: string[] } | null = null;
    let effective: string | null = null;
    const weatherLocations = new Set([location]);
    for (let at = candidate.context.indexOf(location); at !== -1; at = candidate.context.indexOf(location, at + 1)) {
      const mention = longestCleanMention(candidate.context, at, at + location.length, location);
      if (mention === 'CONFLICT') return null;
      if (!mention) continue;
      weatherLocations.add(mention.text);
      const stack = mention.qualifiers;
      if (seenStack && (seenStack.leaf !== mention.leaf
        || seenStack.qualifiers.length !== stack.length
        || seenStack.qualifiers.some((item, index) => item !== stack[index]))) return null;
      seenStack = { leaf: mention.leaf, qualifiers: stack };
      effective = mention.leaf;
    }
    if (!effective) {
      // 无干净提及的查询（「大连」「石家庄」等无层级字后缀写法）以原词查证：数据集唯一性裁决；
      // 带层级字后缀的参数必须有干净提及——找不到说明它是正文片段（如「查查长春市朝阳区」）
      // 而非原文提及，拒绝授权（歧义拒绝），不得以原词放行。
      // 第五轮复审（P2-4）：行政区锚定的无后缀短叶参数（「辽宁省朝阳」「内蒙古包头」）按参数
      // 自身的解析取叶与限定——参数已是原文逐字子串（currentOnly/merged 已核对 includes），
      // 前缀行政区名即原文限定，叶级地名交由数据集唯一性与归属核对裁决。
      const parsedParam = parseWeatherLocation(location);
      const bareLeaf = parsedParam?.leaf;
      const suffixlessBare = !!parsedParam && parsedParam.kind === 'bare' && bareLeaf !== undefined
        && !MENTION_SUFFIX_END.test(bareLeaf);
      if (suffixlessBare) {
        effective = location;
      } else if (parsedParam && parsedParam.kind !== 'bare' && bareLeaf !== undefined
        && !MENTION_SUFFIX_END.test(bareLeaf) && unsuffixedLocalityLeaf(bareLeaf)) {
        effective = bareLeaf;
        seenStack = { leaf: bareLeaf, qualifiers: [parsedParam.names[0]] };
      } else {
        return null;
      }
    }
    if (candidate.canUseClarification) {
      // A clarification may expand the originally mentioned short leaf (朝阳 → 辽宁省朝阳市).
      // Only derive aliases from the authorized location, and still require the original
      // question to match the fully anchored weather grammar below.
      const leaf = parseWeatherLocation(location)?.leaf;
      const shortLeaf = leaf?.replace(/(?:自治县|自治旗|[市县区旗])$/u, '');
      for (const alias of [leaf, shortLeaf]) {
        if (alias && [...alias].length >= 2 && previous!.text.includes(alias)) weatherLocations.add(alias);
      }
    }
    const times = weatherTimes(questionParts, [...weatherLocations], candidate.canUseClarification);
    const dates = times.filter((value) => /^\d{4}-\d{2}-\d{2}$/.test(value));
    const currentQuestion = /(?:现在|此刻|当前|目前)\s*(?:的)?\s*(?:天气|气温|温度|几度|冷不冷|热不热)/.test(candidate.context);
    const currentSupplement = normalizeWeatherSupplement(candidate.current);
    const supplementPlace = currentSupplement.replace(/\d{4}-\d{2}-\d{2}/g, '');
    const clarifiedDate = !!date && candidate.canUseClarification
      && (currentSupplement === date || (currentSupplement.includes(date) && parsesAsSupplementPlace(supplementPlace)));
    const competing = [...new Set(competingWeatherTimes(candidate.context).filter((value) => value !== date))];
    const clarifiedRelative = clarifiedDate && competing.length === 1
      && !/^\d{4}-\d{2}-\d{2}$/.test(competing[0]) && times.includes(competing[0]);
    if (date) return dates.length === 1 && dates[0] === date
      && (times.length === 1 || clarifiedRelative) && (competing.length === 0 || clarifiedRelative)
      && !/(?:现在|此刻|当前|目前)/.test(candidate.context)
      ? { effective, parent: seenStack?.qualifiers ?? [] } : null;
    // Unrelated dates do not turn an explicit current-weather question into a forecast.
    const currentContext = candidate.context.replace(/今天|今日/g, '');
    const anotherWeatherTime = /(?:今|明|后|昨|前)(?:天|日|早|晚|夜|晨)\s*(?:的|会)?\s*(?:天气|气温|温度|几度|下雨|下雪|降水)/.test(candidate.context);
    const interwovenDate = currentQuestion && weatherTimes(questionParts, [...weatherLocations], candidate.canUseClarification, false)
      .some((value) => value !== '今天' && value !== '今日');
    if (interwovenDate || (currentQuestion && anotherWeatherTime) || (times.length > 0 && times.some((value) => value !== '今天' && value !== '今日'))
      || (!currentQuestion && DATE_INTENT.test(currentContext)) || (currentContext !== candidate.context && !currentQuestion
      && /(?:上午|下午|中午|早上|早晨|凌晨|傍晚|晚上|夜间|夜里|白天)/.test(currentContext))
      || (/会.{0,3}(?:下雨|下雪|降水)/.test(candidate.context)
        && !/(?:现在|此刻|当前)/.test(candidate.context))) {
      if (dates.length === 0) onMissingDate?.();
      return null;
    }
    return { effective, parent: seenStack?.qualifiers ?? [] };
  }

  authorizesWeather(lease: QueryTurn, location: string, date?: string): boolean {
    return this.weatherLocationFor(lease, location, date) !== null;
  }
}

/** 截短延伸检查的最长向右跨度：省级行全称（8）+ 叶名（13）已覆盖全部合法写法。 */
const MENTION_LIMIT = 21;
const MENTION_SUFFIX_END = /(?:自治县|自治旗|自治州|[市县区盟旗州省])$/;
const HAN_CHAR = /[\u4e00-\u9fff]/;
/** 省/自治区/直辖市名的有界白名单：宽松的省级语法会把「我想知道辽宁省」这类正文并成省名，白名单挡掉它们。 */
const KNOWN_ADMIN_NAMES = new Set([
  '北京市', '上海市', '天津市', '重庆市',
  '河北省', '山西省', '辽宁省', '吉林省', '黑龙江省', '江苏省', '浙江省', '安徽省', '福建省', '江西省', '山东省',
  '河南省', '湖北省', '湖南省', '广东省', '海南省', '四川省', '贵州省', '云南省', '陕西省', '甘肃省', '青海省', '台湾省',
  '内蒙古自治区', '广西壮族自治区', '西藏自治区', '宁夏回族自治区', '新疆维吾尔自治区',
  '内蒙古', '广西', '西藏', '宁夏', '新疆',
]);
/** 指代/泛称字：出现在叶名里说明不是地名（「北京市这座城市」「这座」）。 */
const DEMONSTRATIVE_CHARS = /[这座那些各每某该]/;
const CONTINUATION_STOP = new Set(['天气', '气温', '温度', '几度', '下雨', '下雪', '降水', '预报', '怎样', '如何', '怎么样', '现在', '最近', '今天', '目前', '当前', '此刻', '明天', '昨天', '今晚', '白天', '夜间', '傍晚', '上午', '下午', '中午', '这周', '下周', '本周', '周末', '星期', '有没有', '是不是', '会不会', '即将', '马上', '大概', '到底', '究竟', '外面', '里面', '附近', '周边', '本地', '平均', '全省', '境内', '当地']);
/** 无后缀短地名叶的长度界限（朝阳、包头、石家庄；≥2 排除单字正文残片，≤4 排除正文残留）。 */
const UNSUFFIXED_LOCALITY_LEAF = /^[一-鿿]{2,4}$/;

/**
 * 行政区锚定跨度里的无后缀短地名叶（第五轮复审 P2-4）：「辽宁省朝阳」的「朝阳」、
 * 「内蒙古包头」的「包头」。叶内不得含问句/时间词（「朝阳天气」「辽宁省现在」不是地名叶）
 * 或指代字（「辽宁省这」）；bare 跨度不用本判定（正文整段并成叶的防护维持既有后缀要求）。
 */
function unsuffixedLocalityLeaf(leaf: string): boolean {
  if (!UNSUFFIXED_LOCALITY_LEAF.test(leaf) || DEMONSTRATIVE_CHARS.test(leaf)) return false;
  for (const stop of CONTINUATION_STOP) {
    if (leaf.includes(stop)) return false;
  }
  return true;
}


/** 提及左缘不能以这些虚词/指代字开头（排除「问辽宁省」「这朝阳区」类正文片段被当作行政区提及）。 */
const MENTION_START_EXCLUDE = new Set(['问', '请', '这', '那', '哪', '去', '在', '到', '从', '和', '与', '把', '给', '是', '有', '说', '想', '要', '现', '很', '太', '最', '论', '比', '让', '叫']);

/**
 * 原文里查询位置之前的上级行政区限定：取左侧最长且可解析为行政区写法的 span
 * （允许断开处有空白；不能以虚词字开头），其省/直辖市/自治区名即父级限定。
 * 多处出现给出不同父级时返回 CONFLICT，由授权层澄清。
 */
/**
 * 提及分解：取以查询位置为锚、向两侧延伸的最长「干净」行政区写法（parseWeatherLocation 可解析，
 * 叶级地点以层级字收尾或恰为查询本身），分解出限定栈 [省?, 市?] 与叶级地点。
 * 正文片段（「杭州有什么活动」整句、「杭州市有」）因叶名不以层级字收尾而不成立。
 */
function longestCleanMention(
  context: string, occStart: number, occEnd: number, location: string,
): { leaf: string; qualifiers: string[]; text: string } | 'CONFLICT' | null {
  // 左缘逐字符回走：停在换行/标点（上一问的边界），容忍至多两个空格（「北京市 朝阳区」）
  let leftmost = occStart;
  let spaces = 0;
  for (let start = occStart - 1; start >= 0 && occStart - start <= MENTION_LIMIT; start--) {
    const char = context[start]!;
    if (HAN_CHAR.test(char)) { leftmost = start; spaces = 0; continue; }
    if ((char === ' ' || char === '\u3000') && spaces < 2) { spaces++; continue; }
    break;
  }
  // 右缘沿汉字延伸（叶名以层级字收尾时不得被截在半路），容忍至多两个空格（与左缘对称）
  let rightmost = occEnd;
  spaces = 0;
  for (let end = occEnd; end < context.length && end - occStart <= MENTION_LIMIT; end++) {
    const char = context[end]!;
    if (HAN_CHAR.test(char)) { rightmost = end + 1; spaces = 0; continue; }
    if ((char === ' ' || char === '\u3000') && spaces < 2) { spaces++; continue; }
    break;
  }
  let best: { leaf: string; qualifiers: string[]; text: string } | null = null;
  let bestLength = 0;
  let bestRank = 2;
  for (let s = leftmost; s <= occStart; s++) {
    // 左缘限定门（P2(4) 复审裁决：不再用固定主干字数判「像不像行政区名」，按真实行政区名单核对）：
    // chain = 前缀整体是行政区名链（「吉林省长春市」「云南省迪庆藏族自治州」）；
    // leafPrefix = 行政区名链后跟叶名前缀（「内蒙古自治区乌兰浩特新市」的「乌兰浩特新市」是
    // 叶级地名的一段）——它不是限定，只允许锚定开头的非 bare 跨度使用；
    // 其余（「我去过北京市」「查查长春市」「帮我查」不以行政区名起头）不是提及左界。
    let leafPrefixOnly = false;
    if (s < occStart) {
      const prefix = context.slice(s, occStart).replace(/\s+/g, '');
      const prefixParsed = parseWeatherLocation(prefix);
      const consumed = knownAdminChainLength(prefix);
      if (prefixParsed && consumed === prefix.length) {
        leafPrefixOnly = false;
      } else if (prefixParsed && consumed > 0) {
        leafPrefixOnly = true;
      } else if (!prefixParsed && consumed === prefix.length && consumed > 0) {
        // 纯行政区名链但不单独成写法（自治区简称「内蒙古」须带叶名才可解析）：
        // 作为提及左界成立，完整跨度由下游按锚定形状解析（非 bare 才采信）
        leafPrefixOnly = false;
      } else {
        continue;
      }
    }
    for (let e = rightmost; e >= occEnd; e--) {
      if (e - s < 2 || e - s > MENTION_LIMIT) continue;
      const span = context.slice(s, e).replace(/\s+/g, '');
      const first = span[0] ?? '';
      if (MENTION_START_EXCLUDE.has(first)) continue;
      const parsed = parseWeatherLocation(span);
      if (!parsed) continue;
      // 叶名前缀形态的左界只承认锚定开头的跨度（省/自治区/直辖市起头）；bare 跨度说明
      // 起点把正文并了进来，不是行政区提及的左界
      if (leafPrefixOnly && parsed.kind === 'bare') continue;
      // 宽松省级语法会把正文并进省名（「我想知道辽宁省」）——用省级名后缀白名单归一
      // （「我想知道辽宁省」→「辽宁省」；完全无省级后缀的 ✗ 跳过该 span）
      const provinceQualifier = knownAdminSuffix(parsed.names[0]);
      if (parsed.kind !== 'bare' && !provinceQualifier) continue;
      // 干净叶名：无叶名（省级/直辖市/自治区整名，须在省名白名单内）或以层级字收尾的 ≤13 字叶名
      // 且不含指代字（「北京市这座城市」含指代字、「…现在几度」带时间词的不算）。
      // 第五轮复审（P2-4）：行政区锚定跨度（直辖市/省/自治区起头，非 bare）里的无后缀短地名叶
      // 也成立（「辽宁省朝阳」「内蒙古包头」）——叶须 2–4 字纯汉字、不含指代字与问句/时间词
      // （「朝阳天气」「哈尔滨市的」不是地名叶），且跨度必须恰好终止于查询位置（e === occEnd）：
      // 右延残片（「朝阳区的」「朝阳市天」）不是地名叶，交给既有后缀规则裁决；bare 跨度不用本判定。
      const leaf = parsed.leaf;
      const leafClean = leaf === undefined
        || (MENTION_SUFFIX_END.test(leaf) && !DEMONSTRATIVE_CHARS.test(leaf) && [...leaf].length <= 13)
        || (parsed.kind !== 'bare' && e === occEnd && unsuffixedLocalityLeaf(leaf));
      if (!leafClean) continue;
      // 叶级分解：「省/自治区/直辖市? + 地级（市/盟/自治州/地区）? + 区县旗市叶」→ 限定栈
      // [省?, 地级?]，叶级地点 = 最后的单层行政区单元。限定单元必须是真实行政区名（名单核对，
      // P2(4) 复审裁决）：正文片段（「查查北京市朝阳区」）与合成市名的市级段不进名单，不分解——
      // 整名当叶级，裁决自然澄清。
      const decomposed = parsed.leaf === undefined ? null
        : /^([一-鿿]{1,7}市|[一-鿿]{1,8}?(?:自治州|盟|地区))([一-鿿]{1,8}[区县旗市])$/.exec(parsed.leaf);
      const cityUnit = decomposed?.[1] && isKnownCityUnit(decomposed[1]) ? decomposed[1] : null;
      if (parsed.kind === 'bare') {
        // bare 跨度的市级段不是真实行政区名、却以真实行政区名收尾（「查查长春市朝阳区」）：
        // 正文黏进了真实行政区边界，该跨度不是干净提及，整段拒绝
        if (decomposed && decomposed[1] && !cityUnit && endsWithKnownAdminName(decomposed[1])) continue;
        // 尾部黏着真实行政区名的 bare 跨度（第四轮复审 r4-mention「查查哈尔滨市」）：
        // 整段尾部最长行政区名短于整段时，多出的前缀是正文（动词/主语）——正文带非地点参数
        // 不得借城市名获准；恰好等于该行政区名本身（「哈尔滨市」单独出现）才是干净提及。
        // 名单驱动，不针对具体字符串硬编码。
        const bareLeaf = parsed.leaf;
        const tailAdmin = bareLeaf === undefined ? null : longestAdminNameSuffix(bareLeaf);
        if (bareLeaf !== undefined && tailAdmin !== null && tailAdmin.length < bareLeaf.length) continue;
      }
      const qualifiers: string[] = [];
      if (provinceQualifier && (!qualifiers.length || qualifiers[qualifiers.length - 1] !== provinceQualifier)) qualifiers.push(provinceQualifier);
      if (cityUnit && (!qualifiers.length || qualifiers[qualifiers.length - 1] !== cityUnit)) qualifiers.push(cityUnit);
      const leafUnit = parsed.leaf === undefined ? provinceQualifier ?? parsed.names[0] : (cityUnit ? decomposed![2]! : parsed.leaf);
      // 提及取舍：白名单解析形状（省/直辖市/自治区整名锚定开头）优先于裸名解析——正文片段
      // （「查查北京市朝阳区」）只能整体落成裸名，同长竞争时不得压过从行政区名起头的干净提及
      const rank = parsed.kind === 'bare' ? 1 : 0;
      if (rank < bestRank || (rank === bestRank && e - s > bestLength)) {
        best = { leaf: leafUnit, qualifiers, text: context.slice(s, e) };
        bestLength = e - s;
        bestRank = rank;
      }
    }
  }
  return best;
}

/** 名字尾部是否有已知的省/直辖市/自治区名（「我去过北京市」→「北京市」；「长春市」→ null）。 */
function knownAdminSuffix(name: string): string | null {
  let best: string | null = null;
  for (const known of KNOWN_ADMIN_NAMES) {
    if (name.endsWith(known) && (best === null || known.length > best.length)) best = known;
  }
  return best;
}

/** 直辖市的原文简称（parseWeatherLocation 的 municipality 分支同样接受）；限定链按这些名字消耗。 */
const MUNICIPALITY_SHORT_NAMES = ['北京', '上海', '天津', '重庆'];

/**
 * 从字符串头部按最长匹配消耗已知行政区名（省/直辖市/自治区/简称 + 地级市/州/盟/地区），
 * 返回可消耗的字符数。用于左界形态判定。
 */
function knownAdminChainLength(prefix: string): number {
  let rest = prefix;
  let consumed = 0;
  while (rest) {
    let matched: string | null = null;
    for (const known of KNOWN_ADMIN_NAMES) {
      if (rest.startsWith(known) && (matched === null || known.length > matched.length)) matched = known;
    }
    for (const known of Object.keys(PREFECTURE_PROVINCES)) {
      if (rest.startsWith(known) && (matched === null || known.length > matched.length)) matched = known;
    }
    // 第四轮复审（r4-mention）：直辖市简称（「北京朝阳区」的「北京」）是合法限定前缀，
    // parseWeatherLocation 的 municipality 分支本就接受；左界形态判定按同一份名单消耗。
    for (const known of MUNICIPALITY_SHORT_NAMES) {
      if (rest.startsWith(known) && (matched === null || known.length > matched.length)) matched = known;
    }
    if (!matched) break;
    consumed += matched.length;
    rest = rest.slice(matched.length);
  }
  return consumed;
}

/** 名字尾部的最长已知行政区名（省/直辖市/自治区/简称 + 地级市/州/盟/地区）；无则 null。 */
function longestAdminNameSuffix(name: string): string | null {
  let best: string | null = null;
  for (const known of KNOWN_ADMIN_NAMES) {
    if (name.endsWith(known) && (best === null || known.length > best.length)) best = known;
  }
  for (const known of Object.keys(PREFECTURE_PROVINCES)) {
    if (name.endsWith(known) && (best === null || known.length > best.length)) best = known;
  }
  return best;
}

/** 名字尾部是否吞着已知行政区名（「查查长春市」以「长春市」结尾）：说明该跨度把正文黏进了真实行政区边界。 */
function endsWithKnownAdminName(name: string): boolean {
  return longestAdminNameSuffix(name) !== null;
}

/** 市级限定单元必须是真实行政区名（直辖市或地级）：「长春市」成立，「查查长春市」不成立。 */
function isKnownCityUnit(name: string): boolean {
  return MUNICIPALITY_NAMES.has(name) || name in PREFECTURE_PROVINCES;
}

/**
 * 补充形态的宽松地名判定（只用于授权层判定「当前轮是不是纯地点补充」）：
 * 裸名主干 ≤13 字纯汉字即可（「石家庄」「大连」），最终授权仍要求地点逐字来自原文。
 */
function parsesAsSupplementPlace(text: string): boolean {
  const parsed = parseWeatherLocation(text);
  if (!parsed) return false;
  if (!parsed.leaf) return KNOWN_ADMIN_NAMES.has(parsed.names[0]);
  if (parsed.kind !== 'bare') return !DEMONSTRATIVE_CHARS.test(parsed.leaf);
  // 补充是纯地点：裸名主干 ≤4 字纯汉字（「石家庄」「大连」「我在北京」这类带主谓的正文的排除靠 ≤4 + 调用方 canMerge）
  const stem = parsed.leaf.replace(/[市县区盟旗省]$/, '');
  return /^[\u4e00-\u9fff]{1,4}$/.test(stem) && !DEMONSTRATIVE_CHARS.test(stem);
}

/** One process-local registry shared by the owner route and agent plugin. */
export const queryTurns = new QueryTurns();
