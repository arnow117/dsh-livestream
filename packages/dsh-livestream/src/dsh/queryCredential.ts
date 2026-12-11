export type QueryCredential =
  | { status: 'configured'; value: string }
  | { status: 'unconfigured' | 'error' };

/**
 * 凭据记录更新的进程内代次（第五轮复审 P1）：`credentials/reference-updated` 与
 * `credentials/record-updated` 事件驱动（index.ts 的凭据监听递增）。授权序列用它做
 * 「凭据读回等待期间凭据被撤」的无等待闭合：代次在凭据读取前采样，权威绑定读回之后
 * 同步比对——期间任何凭据更新事件都使已读回的凭据值不可信。
 */
let credentialEventGeneration = 0;

export function queryCredentialGeneration(): number {
  return credentialEventGeneration;
}

export function bumpQueryCredentialGeneration(): void {
  credentialEventGeneration += 1;
}

/** A present credential service is authoritative, including empty/error results. */
export async function resolveQueryCredential(
  service: { resolve(name: string): Promise<{ value?: unknown } | undefined> } | undefined,
  environmentValue: string | undefined,
): Promise<QueryCredential> {
  try {
    const value = service ? (await service.resolve('GLM_CODING_PLAN_API_KEY'))?.value : environmentValue;
    if (typeof value !== 'string' || !value.trim()) return { status: 'unconfigured' };
    return { status: 'configured', value: value.trim() };
  } catch {
    return { status: 'error' };
  }
}
