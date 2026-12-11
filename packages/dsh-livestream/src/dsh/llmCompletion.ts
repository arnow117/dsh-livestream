import { randomUUID } from 'node:crypto';

/** One direct DSH model call, without creating an agent session or enabling tools. */
export async function completeWithDsh(
  ctx: { get?: (name: string) => any }, model: string, system: string, user: string,
  options: { signal?: AbortSignal; maxTokens?: number; purpose?: string; reasoningEffort?: 'off' } = {},
): Promise<string> {
  const llm = ctx.get?.('llm');
  if (!llm || typeof llm.stream !== 'function') throw new Error('DSH 的模型服务不可用');
  const slash = model.indexOf('/');
  if (slash <= 0 || slash === model.length - 1) throw new Error('模型配置无效');
  const signal = options.signal ?? AbortSignal.timeout(120_000);
  let out = '';
  for await (const chunk of llm.stream({
    provider: model.slice(0, slash), model: model.slice(slash + 1), system,
    messages: [{ id: randomUUID(), role: 'user', content: [{ type: 'text', text: user }], source: { kind: 'dsh-livestream' } }],
    maxTokens: options.maxTokens ?? 3000,
    ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    purpose: options.purpose ?? 'dsh-livestream-memory', signal,
  })) {
    signal.throwIfAborted();
    if (options.purpose === 'dsh-livestream-rehearsal' && chunk.type === 'finish'
      && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) throw new Error('模型生成未完成');
    if (chunk.type === 'text-delta') out += chunk.text;
    if (options.maxTokens && out.length > 4000) throw new Error('模型回答过长');
  }
  signal.throwIfAborted();
  return out.trim();
}
