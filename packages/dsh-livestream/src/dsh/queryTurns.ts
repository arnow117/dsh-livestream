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
// Do not interpret the overlap in “当前天气” or “目前天气” as “前天”.
const DATE_INTENT = /\d{4}-\d{2}-\d{2}|\d{1,2}月\d{1,2}[日号]|(?:(?:今|明|后|昨)|(?<![当目])前)(?:天|日|早|晚|夜|晨|上午|下午|中午)|下周|本周|这周|周末|星期|周[一二三四五六日天]|下个?月|明年|预报/;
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
      signal: AbortSignal.any([signal, controller.signal]), inputs, called: false, invalidated: false, clarificationRequested: false, clarifyOutcome: false, mergedContextUsed: false, inheritedClarification: null,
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
    const currentStripped = currentText.replace(/\s+/g, '').replace(/[。？！，,.?!]+$/, '');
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
  weatherLocationFor(lease: QueryTurn, location: string, date?: string): { effective: string; parent: string[] } | null {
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
      const strippedOf = (current: string) => current.replace(/\s+/g, '').replace(/[。？！，,.?!]+$/, '');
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
    // 提及分解：对每个出现位置取最长干净 span，叶级地点与限定栈取自该 span 的解析分解；
    // 多处提及的叶级地点或限定栈不同 → 澄清（同一叶名的限定栈一致则放行）
    let seenStack: { leaf: string; qualifiers: string[] } | null = null;
    let effective: string | null = null;
    for (let at = candidate.context.indexOf(location); at !== -1; at = candidate.context.indexOf(location, at + 1)) {
      const mention = longestCleanMention(candidate.context, at, at + location.length, location);
      if (mention === 'CONFLICT') return null;
      if (!mention) continue;
      const stack = mention.qualifiers;
      if (seenStack && (seenStack.leaf !== mention.leaf
        || seenStack.qualifiers.length !== stack.length
        || seenStack.qualifiers.some((item, index) => item !== stack[index]))) return null;
      seenStack = { leaf: mention.leaf, qualifiers: stack };
      effective = mention.leaf;
    }
    // 无干净提及的查询（「大连」「石家庄」等无层级字后缀写法）以原词查证：数据集唯一性裁决
    if (!effective) effective = location;
    const dates = candidate.context.match(/\d{4}-\d{2}-\d{2}/g) ?? [];
    if (date) return dates.length > 0 && dates.every((value) => value === date) ? { effective, parent: seenStack?.qualifiers ?? [] } : null;
    if (DATE_INTENT.test(candidate.context)) return null;
    if (/会.{0,3}(?:下雨|下雪|降水)/.test(candidate.context)
      && !/(?:现在|此刻|当前)/.test(candidate.context)) return null;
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
): { leaf: string; qualifiers: string[] } | 'CONFLICT' | null {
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
  let best: { leaf: string; qualifiers: string[] } | null = null;
  let bestLength = 0;
  for (let s = leftmost; s <= occStart; s++) {
    // 左缘限定门：查询起点之前的文字必须是合法行政区限定（省名/市名），否则该起点不是提及左界
    // （「我去过北京市」的「我去过」「帮我查大连市」的「帮我查」被排除；「河北省」「长春市」「北京市」通过）
    if (s < occStart) {
      const prefix = context.slice(s, occStart).replace(/\s+/g, '');
      const prefixParsed = parseWeatherLocation(prefix);
      if (!prefixParsed || (prefixParsed.leaf !== undefined && !/[市县旗]$/.test(prefixParsed.leaf))) continue;
    }
    for (let e = rightmost; e >= occEnd; e--) {
      if (e - s < 2 || e - s > MENTION_LIMIT) continue;
      const span = context.slice(s, e).replace(/\s+/g, '');
      const first = span[0] ?? '';
      if (MENTION_START_EXCLUDE.has(first)) continue;
      const parsed = parseWeatherLocation(span);
      if (!parsed) continue;
      // 干净叶名：无叶名（省级/直辖市/自治区整名，须在省名白名单内）或以层级字收尾的 ≤13 字叶名
      // 且不含指代字（「北京市这座城市」含指代字、「…现在几度」带时间词的不算）
      const leaf = parsed.leaf;
      const leafClean = leaf === undefined
        || (MENTION_SUFFIX_END.test(leaf) && !DEMONSTRATIVE_CHARS.test(leaf) && [...leaf].length <= 13);
      if (!leafClean) continue;
      // 宽松省级语法会把正文并进省名（「我想知道辽宁省」）——用省级名后缀白名单归一
      // （「我想知道辽宁省」→「辽宁省」；完全无省级后缀的 ✗ 跳过该 span）
      const provinceQualifier = knownAdminSuffix(parsed.names[0]);
      if (parsed.kind !== 'bare' && !provinceQualifier) continue;
      // 叶级分解：「省/自治区/直辖市? + 市? + 区县旗」→ 限定栈 [省?, 市?]，叶级地点 = 最后的区县旗单元
      const qualifiers: string[] = [];
      const decomposed = parsed.leaf === undefined ? null
        : /^([一-鿿]{1,7}市)?([一-鿿]{1,8}[区县旗])$/.exec(parsed.leaf);
      if (provinceQualifier && (!qualifiers.length || qualifiers[qualifiers.length - 1] !== provinceQualifier)) qualifiers.push(provinceQualifier);
      if (decomposed?.[1] && (!qualifiers.length || qualifiers[qualifiers.length - 1] !== decomposed[1])) qualifiers.push(decomposed[1]);
      const leafUnit = parsed.leaf === undefined ? provinceQualifier ?? parsed.names[0] : (decomposed?.[2] ?? parsed.leaf);
      if (e - s > bestLength) {
        best = { leaf: leafUnit, qualifiers };
        bestLength = e - s;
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
}/**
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

/** 截短延伸检查的最长向右跨度：省级行全称（8）+ 叶名（13）已覆盖全部合法写法。 */
/** One process-local registry shared by the owner route and agent plugin. */
export const queryTurns = new QueryTurns();
