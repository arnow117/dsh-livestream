/** Owner-facing operations data; no paths, credentials or external identifiers. */
export interface LiveProduct {
  id: string;
  name: string;
  aliases: string[];
  details: string;
}

/** 留空或未保存人设时，主直播 preset 系统提示使用的默认鲸鱼娘身份（原文）。 */
export const DEFAULT_LIVE_PERSONA = '你是大肥鱼：DeepSeek 的鲸鱼娘形象，一个住在电脑里的 AI。';

/** 已保存人设为空（显式清空或从未保存）时回落默认鲸鱼娘；值是字面文本。 */
export function effectiveLivePersona(persona: string | undefined, fallback = DEFAULT_LIVE_PERSONA): string {
  return persona && persona.trim() ? persona : fallback;
}

export interface OperationsView {
  script: { revision: number; text: string; opening?: string; persona?: string };
  products: { revision: number; items: LiveProduct[] };
}

export type OperationsSave =
  | { domain: 'script'; expectedRevision: number; text: string; opening?: string; persona?: string }
  | { domain: 'products'; expectedRevision: number; items: LiveProduct[] };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function exact(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value);
}
export function parseOperationsSave(value: unknown): OperationsSave | null {
  if (!record(value) || !Number.isSafeInteger(value.expectedRevision) || Number(value.expectedRevision) < 0) return null;
  if (value.domain === 'script' && validText(value.text, 12000)
    && (!Object.hasOwn(value, 'opening') || validText(value.opening, 200))
    && (!Object.hasOwn(value, 'persona') || validText(value.persona, 2000))) {
    const keys = ['domain', 'expectedRevision', 'text', ...(Object.hasOwn(value, 'opening') ? ['opening'] : []), ...(Object.hasOwn(value, 'persona') ? ['persona'] : [])];
    if (!exact(value, keys)) return null;
    return { domain: 'script', expectedRevision: Number(value.expectedRevision), text: value.text, ...(Object.hasOwn(value, 'opening') ? { opening: value.opening as string } : {}), ...(Object.hasOwn(value, 'persona') ? { persona: value.persona as string } : {}) };
  }
  if (value.domain !== 'products' || !exact(value, ['domain', 'expectedRevision', 'items']) || !Array.isArray(value.items) || value.items.length > 50) return null;
  const ids = new Set<string>();
  const items: LiveProduct[] = [];
  for (const item of value.items) {
    if (!record(item) || !exact(item, ['id', 'name', 'aliases', 'details']) || typeof item.id !== 'string'
      || !/^[a-zA-Z0-9_-]{1,64}$/.test(item.id) || ids.has(item.id)
      || !validText(item.name, 100) || !item.name.trim() || !validText(item.details, 8000)
      || !Array.isArray(item.aliases) || item.aliases.length > 20
      || !item.aliases.every((alias: unknown) => validText(alias, 100) && !!alias.trim())) return null;
    ids.add(item.id);
    items.push({ id: item.id, name: item.name, aliases: [...item.aliases], details: item.details });
  }
  return { domain: 'products', expectedRevision: Number(value.expectedRevision), items };
}
