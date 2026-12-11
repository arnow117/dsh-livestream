import type { QueryResult } from '../shared/readOnlyQuery';
import type { TrustedQueryInput } from './queryTurns';

export const ASK_SEPARATELY = '其他问题请单独再问。';

type ProductFact =
  | { kind: 'item'; id: string; name: string; priceFen: number | null; onSale: boolean; availableQuantity: number | null }
  | { kind: 'clarify'; term: string | null }
  | { kind: 'missing' };
export type { ProductFact };

export interface ProductEvidence {
  fact: ProductFact;
  current: () => boolean;
}

const sentenceSegmenter = new Intl.Segmenter('zh', { granularity: 'sentence' });
const PRODUCT_COUNTS = ['零', '一', '两', '三', '四', '五', '六', '七', '八', '九'];

// These are composable nominal forms used when a SKU name is spoken. A free-text
// label or note from the catalog is never interpolated merely because it came from a tool.
const productName = /^(?:(?:\d{1,4}(?:[.．]\d{1,2})? ?(?:毫升|升|克|千克|斤|袋|盒|瓶|支|片|只|个)) ?(?:装)?|(?:大|小|迷你|原味|低脂|无糖|全脂|鲜|纯|冰|蓝色|白色|黑色|红色){1,3})?(?:牛奶|鲜奶|酸奶|豆奶|奶茶|咖啡|矿泉水|果汁|红茶|绿茶|茶叶|饼干|面包|蛋糕|巧克力|随行杯|保温杯|水杯|纸巾|牙刷|毛巾|洗衣液)$/u;
const nominalQuantity = /^\d{1,4}(?:[.．]\d{1,2})? ?(?:毫升|升|克|千克|斤|袋|盒|瓶|支|片|只|个)装$/u;
const safeProductName = (name: string): boolean => productName.test(name) || nominalQuantity.test(name);

function formatFen(price: number | null): string | null {
  if (price === null || !Number.isSafeInteger(price) || price < 0) return null;
  const digits = String(price).padStart(3, '0');
  const decimals = digits.slice(-2).replace(/0+$/, '');
  return digits.slice(0, -2) + (decimals ? '.' + decimals : '');
}

export function productReplyOptions(evidence: readonly ProductEvidence[], inputs: readonly TrustedQueryInput[]): string[] {
  const facts = evidence.filter(({ current }) => current()).map(({ fact }) => fact);
  const items = [...new Map(facts.flatMap((fact) => fact.kind === 'item' ? [[fact.id, fact] as const] : [])).values()];
  const options = new Set<string>();
  for (const fact of facts) {
    if (fact.kind === 'clarify') {
      options.add('请问您想了解哪一款商品？');
      if (fact.term && safeProductName(fact.term)) options.add(`请问您想了解哪一款${fact.term}？`);
    }
    if (fact.kind === 'missing') options.add('本轮商品目录里没有找到这款商品。');
  }
  for (const item of items) {
    const title = safeProductName(item.name) ? item.name : items.length === 1 ? '这款商品' : null;
    if (!title) continue;
    const price = formatFen(item.priceFen);
    if (!item.onSale) options.add(`${title}当前停售。`);
    if (item.onSale) options.add(price === null ? `${title}暂无可确认的价格。` : `${title}售价 ${price} 元。`);
    if (item.availableQuantity === null) options.add(`${title}暂无可确认的库存。`);
    else if (Number.isSafeInteger(item.availableQuantity) && item.availableQuantity >= 0) {
      options.add(item.availableQuantity === 0 ? `${title}目前没有库存。` : `${title}当前库存 ${item.availableQuantity} 件。`);
    }
  }
  // Only use an unnamed comparison when one viewer explicitly named the items
  // and the input supplies an unambiguous order.
  const question = inputs.length === 1 ? inputs[0]!.text : '';
  if (items.length >= 2 && items.length < PRODUCT_COUNTS.length && new Set(items.map(({ name }) => name)).size === items.length
    && items.every(({ name, onSale, priceFen }) => safeProductName(name) && question.includes(name) && onSale && formatFen(priceFen) !== null)) {
    const ordered = [...items].sort((a, b) => question.indexOf(a.name) - question.indexOf(b.name));
    const prices = ordered.map(({ priceFen }) => `${formatFen(priceFen)} 元`);
    const lead = `${PRODUCT_COUNTS[items.length]}款分别是 `;
    options.add(lead + prices.join('、') + '。');
    options.add(lead + prices.slice(0, -1).join('、') + '和 ' + prices.at(-1) + '。');
  }
  return [...options];
}

export function weatherReplyOptions(result: QueryResult): string[] {
  if (result.kind !== 'weather') return [];
  if (result.status === 'needs_clarification') return ['请问您想查哪个地方、哪一天的天气？'];
  if (result.status !== 'evidence') return result.status === 'cancelled' ? [] : ['暂时没有可确认的天气资料。'];
  const facts = result.weatherTemperatures;
  if (!facts) return [];
  const validTemperature = (celsius: number) => Number.isFinite(celsius) && Math.abs(celsius) <= 100;
  if (facts.kind === 'observed' && validTemperature(facts.celsius) && Number.isFinite(Date.parse(facts.at))) {
    const time = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .format(new Date(facts.at));
    return [`北京时间 ${time} 的站点观测气温 ${facts.celsius}℃。`, `观测气温 ${facts.celsius}℃。`];
  }
  if (facts.kind === 'forecast' && /^\d{4}-\d{2}-\d{2}$/.test(facts.date)
    && facts.celsius.length > 0 && facts.celsius.length <= 24 && facts.celsius.every(validTemperature)) {
    const min = Math.min(...facts.celsius);
    const max = Math.max(...facts.celsius);
    return [`${facts.date} 已覆盖时点的预报气温为 ${min === max ? min : `${min} 至 ${max}`}℃。`];
  }
  return [];
}

// A full fictional sentence with a subject, setting and punchline.
// Each slot is closed. A “笑话” prefix is optional
// formatting and grants no permission to append dialogue, directions or quotes.
const animal = '(?:小?猫|小?狗|兔子|小?熊猫|企鹅|松鼠|鸭子|仓鼠|刺猬|狐狸|河马|浣熊)';
const object = '(?:鱼干|骨头|胡萝卜|竹子|瓜子|松果|饼干|鸡蛋|冰块|白菜|香蕉|蜂蜜|蘑菇|西瓜|小鱼|面包)';
const joke = new RegExp(`^(?:笑话[：:]\\s*)?${animal}(?:(?:开店|开餐厅|开面包店|开银行|当老板|上班|开会)(?:[，,]?(?:只收|只卖|只吃|只存|只发|只用|改收)${object}|[，,]?(?:工资|门票|奖金|饭钱)(?:都)?(?:是|换成了)${object})|(?:靠|拿)${object}(?:付账|开会|发工资|换午饭))[。！!]$`, 'u');

const approach = /^从(?:大门|门口|正门|入口|侧门|大厅)(?:走|步行)?进(?:去|来|门)?[，,]\s*/u;
const direction = '(?:[东西南北左右前后上下内外](?:手)?(?:侧|边|方|面)|(?:\\d{1,2}|[一二三四五六七八九十]+)[楼层](?:[东西南北左右](?:侧|边))?|正中间)';
const followsName = new RegExp(`^(?:在|位于|就在|设在)(?:入口|门口|大厅)?${direction}[。！!]$`, 'u');
const precedesName = new RegExp(`^(?:入口|门口|大厅)?${direction}(?:是|就是|便是)$`, 'u');

function isExplicitLocation(sentence: string, destinations: readonly string[]): boolean {
  // Both halves are fully consumed. A fragment with only a destination or
  // only a direction is insufficient.
  const candidate = sentence.replace(approach, '');
  return destinations.some((name) => {
    if (candidate.startsWith(name)) return followsName.test(candidate.slice(name.length));
    return /[。！!]$/.test(candidate) && candidate.slice(0, -1).endsWith(name)
      && precedesName.test(candidate.slice(0, -1 - name.length));
  });
}

export function verifiedMixedSuffix(
  residual: string,
  options: ReadonlySet<string>,
  destinations: readonly string[],
  askedForJoke: boolean,
): string {
  const kept: string[] = [];
  for (const { segment } of sentenceSegmenter.segment(residual)) {
    const sentence = segment.trim();
    if (!sentence || isExplicitLocation(sentence, destinations)) continue;
    if (options.has(sentence) || (askedForJoke && joke.test(sentence))) kept.push(sentence);
    else return ASK_SEPARATELY;
  }
  return kept.join('') || ASK_SEPARATELY;
}

export function requestsJoke(inputs: readonly TrustedQueryInput[]): boolean {
  return inputs.some(({ text }) => /(?:讲|说|来)(?:一?个|段|点|个好笑的)?(?:笑话|段子)/u.test(text));
}

export const SUPPORTED_JOKE_FORMAT = '笑话单独一句，用一个虚构动物做主语、常见活动作情境、生活物品作包袱（如用平常的食物发工资），不加引语或其它说明。';
