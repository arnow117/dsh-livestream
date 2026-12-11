import type { TrustedQueryInput } from './queryTurns';

/**
 * FR-04/AC-05「歧义先澄清」的纯商品匹配判定。
 *
 * 只依据本轮租约的实际输入（按参与者归属，与 weather 的归属口径一致）和同一份目录快照：
 * - 同一参与者的问题里出现了目录中唯一的名称/别名 → 明确指定（含比较），交回原语义查询；
 * - 出现了对应多件商品的共用名称/别名，且同一参与者没有更明确的指定 → 判定歧义；
 *   此时确定的商品查询边界必须先澄清，不提供任何未选定商品的事实；
 * - 不同观众的输入永不拼接成一个「明确商品」：B 观众的明确指定不能消解 A 观众的歧义；
 * - 「这款」、非商品输入、没有商品提及的回合 → none，不影响原有 fallback 和工具行为。
 */

/** 目录条目的只读投影（与 operations 视图字段兼容）。 */
export interface ProductCatalogItem {
  readonly id: string;
  readonly name: string;
  readonly aliases: readonly string[];
}

/** 歧义时的可区分候选：供口播的名称与别名，不含任何事实。 */
export interface ProductClarifyCandidates {
  /** 触发歧义的共用说法（目录中的原词展示形）。 */
  readonly term: string;
  /** 匹配到该说法的全部商品（目录顺序，已去重）。 */
  readonly items: ReadonlyArray<ProductCatalogItem>;
}

export type ProductQuestionJudgment =
  | { readonly kind: 'explicit'; readonly productIds: readonly string[] }
  | { readonly kind: 'ambiguous'; readonly candidates: ProductClarifyCandidates }
  | { readonly kind: 'none' };

/** 有界规范化：NFC、去全部空白、casefold。只吸收书写差异，不解释语义。 */
const normalizeTerm = (value: string): string =>
  value.normalize('NFC').replace(/\s+/g, '').toLocaleLowerCase();

interface TermEntry {
  /** 目录中的原词（首个登记的展示形）。 */
  readonly display: string;
  readonly ids: Set<string>;
  readonly items: ProductCatalogItem[];
}

/** 名称/别名 → 商品集合。同一词挂多件商品即为「共用说法」。 */
function buildTermMap(items: ReadonlyArray<ProductCatalogItem>): Map<string, TermEntry> {
  const map = new Map<string, TermEntry>();
  for (const item of items) {
    for (const term of [item.name, ...item.aliases]) {
      if (typeof term !== 'string') continue;
      const key = normalizeTerm(term);
      if (!key) continue;
      const entry = map.get(key);
      if (entry) {
        if (!entry.ids.has(item.id)) {
          entry.ids.add(item.id);
          entry.items.push(item);
        }
      } else {
        map.set(key, { display: term, ids: new Set([item.id]), items: [item] });
      }
    }
  }
  return map;
}

/**
 * 判定本轮（一个原生回合）的商品问题形态。inputs 是租约里宿主归属的实际输入；
 * items 必须来自工具已冻结的同一目录快照。结果只影响 get_live_product 的确定性边界，
 * 不改变 list、weather/search/skill 等工具和既有 fallback。
 */
export function judgeProductQuestion(
  inputs: ReadonlyArray<TrustedQueryInput>,
  items: ReadonlyArray<ProductCatalogItem>,
): ProductQuestionJudgment {
  const termMap = buildTermMap(items);
  const explicitIds = new Set<string>();
  let ambiguity: ProductClarifyCandidates | null = null;
  // 输入按参与者归属：一次判定内不跨参与者拼接文本
  const byParticipant = new Map<string, string[]>();
  for (const input of inputs) {
    if (!input || typeof input.text !== 'string' || !input.text.trim()) continue;
    if (typeof input.participant !== 'string' || !input.participant) continue;
    const texts = byParticipant.get(input.participant);
    if (texts) texts.push(input.text);
    else byParticipant.set(input.participant, [input.text]);
  }
  for (const texts of byParticipant.values()) {
    const normalized = normalizeTerm(texts.join('\n'));
    if (!normalized) continue;
    const participantExplicit = new Set<string>();
    let participantAmbiguous: ProductCatalogItem[] | null = null;
    let ambiguousTerm = '';
    for (const [key, entry] of termMap) {
      if (!normalized.includes(key)) continue;
      if (entry.ids.size === 1) {
        for (const id of entry.ids) participantExplicit.add(id);
      } else {
        participantAmbiguous = participantAmbiguous ?? [];
        for (const item of entry.items) {
          if (!participantAmbiguous.some((existing) => existing.id === item.id)) participantAmbiguous.push(item);
        }
        ambiguousTerm = ambiguousTerm || entry.display;
      }
    }
    if (participantExplicit.size > 0) {
      // 同一参与者有明确指定：优先于共用说法（含「随行杯和蓝蓝杯」这类混合提及）
      for (const id of participantExplicit) explicitIds.add(id);
    } else if (participantAmbiguous && !ambiguity) {
      ambiguity = { term: ambiguousTerm, items: participantAmbiguous };
    }
  }
  if (ambiguity) return { kind: 'ambiguous', candidates: ambiguity };
  if (explicitIds.size > 0) return { kind: 'explicit', productIds: [...explicitIds] };
  return { kind: 'none' };
}

/** 供口播的澄清指令：只含可区分的候选名称/别名与先澄清要求，不含任何商品事实。 */
export function productClarifyText(candidates: ProductClarifyCandidates): string {
  const list = candidates.items
    .map((item) => `${item.name}（别名：${item.aliases.filter((alias) => typeof alias === 'string' && alias.trim()).join('、') || '无'}）`)
    .join('、');
  return `当前问题里的「${candidates.term}」对应目录里多件商品：${list}。先向观众澄清是哪一款；`
    + `观众明确选择之前，不要再查或念出其中任何一款的容量等资料（包括之前回合已经查过的资料），也不要用当前讲解商品代替观众的选择。`;
}

/** Resolve only a pronoun-only question against this show's current SKU. */
export function resolveCurrentProduct(
  inputs: ReadonlyArray<TrustedQueryInput>,
  items: ReadonlyArray<ProductCatalogItem>,
  currentId: string | null,
  requestedId: string,
): { kind: 'item'; id: string } | { kind: 'clarify'; text: string } {
  const judgment = judgeProductQuestion(inputs, items);
  if (judgment.kind === 'ambiguous') return { kind: 'clarify', text: productClarifyText(judgment.candidates) };
  if (judgment.kind === 'none' && inputs.some((input) => /这(?:款|个|件|种)/.test(input.text))) {
    if (!currentId || !items.some((item) => item.id === currentId)) return { kind: 'clarify', text: '当前没有可用的讲解商品，请先向观众澄清具体商品和规格，不要猜价格。' };
    return { kind: 'item', id: currentId };
  }
  return { kind: 'item', id: requestedId };
}
