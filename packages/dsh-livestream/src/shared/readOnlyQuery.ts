/** Public, bounded representations shared by the host and console. */
export type QueryRequest =
  | { kind: 'weather'; location: string; date?: string; /** 原文里紧邻的上级行政区限定栈（「吉林省长春市朝阳区」的 [「吉林省」,「长春市」]），用于同名叶名的归属核对。 */ parent?: string[] }
  | { kind: 'public_search'; query: string };

export interface QuerySource {
  name: string;
  title: string | null;
  url: string;
  retrievedAt: string;
  providerTime: { kind: 'unknown'; value: null; verbatim: null }
    | { kind: 'observed' | 'forecast'; value: string; verbatim: string };
}

export type QueryStatus = 'evidence' | 'limited' | 'needs_clarification' | 'empty' | 'unavailable'
  | 'busy' | 'timeout' | 'failed' | 'unsupported_response' | 'cancelled';

export interface QueryResult {
  queryId?: string;
  kind: QueryRequest['kind'];
  status: QueryStatus;
  evidenceText: string;
  sources: QuerySource[];
  limitation?: string;
  /** Numeric values from the weather parser, independent of display prose. */
  weatherTemperatures?:
    | { kind: 'observed'; at: string; celsius: number }
    | { kind: 'forecast'; date: string; celsius: number[] };
}

export interface QuerySettings {
  weather: boolean;
  publicSearch: boolean;
}

export function mergeQuerySettings(current: QuerySettings | undefined, patch: unknown): QuerySettings {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('查询设置无效');
  const values = patch as Record<string, unknown>;
  for (const [name, value] of Object.entries(values)) {
    if (!['weather', 'publicSearch'].includes(name) || typeof value !== 'boolean') throw new Error('查询设置无效');
  }
  return {
    weather: values.weather as boolean | undefined ?? current?.weather ?? false,
    publicSearch: values.publicSearch as boolean | undefined ?? current?.publicSearch ?? false,
  };
}

/**
 * 逐次外发前的授权接缝（第四轮复审 r4-two-requests）：天气源的每个独立外发（geo=地理编码、
 * current=观测、forecast=预报）在实际 fetch 前回调；返回 false 时该次外发不发生。
 * 命中缓存的响应不外发、也不回调。回调方保证的边界由调用方（executeQuery）声明。
 */
export interface WeatherQueryContext {
  authorizeRequest?: (kind: 'geo' | 'current' | 'forecast', signal: AbortSignal) => Promise<boolean>;
}

/**
 * 由查询结果自身推导的受信来源时间说明（随工具结果交给模型，不属于检索内容）：
 * 只统计来源里有什么、缺什么，不引入新事实。没有可确认时间的来源不得被说成「最近」，
 * 检索时间（retrievedAt）永远不得冒充发布时间；来源内容里出现的日期只是「内容里提到」。
 */
export function queryTimeNote(result: QueryResult): string {
  if (result.kind !== 'public_search' || result.status !== 'evidence' || !result.sources.length) return '';
  const total = result.sources.length;
  const timed = result.sources.filter((source) => source.providerTime.kind !== 'unknown').length;
  const summary = timed === 0
    ? `本次 ${total} 条来源都没有可确认的发布时间（retrievedAt 只是检索时间）。`
    : timed === total
      ? `本次 ${total} 条来源都带有可确认的时间。`
      : `本次 ${total} 条来源中只有 ${timed} 条带有可确认的时间，其余没有发布时间。`;
  return `来源时间说明（来自查询工具本身，不是检索内容）：${summary}`
    + '回答时只为有可确认时间的条目标注时效；没有发布时间的条目不得说成「最近」「今天」「最新」或暗示刚发生，'
    + '观众问时效时明确说明来源没有标注发布时间、无法确认时效，仍可转述来源标题和内容本身；'
    + '来源内容里出现的日期只能说是「内容里提到」，不得当作确认过的发布时间。';
}
