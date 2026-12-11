export interface ShowIdentity {
  onAir: boolean;
  brainSession: string | null;
  shareGeneration: string | null;
}

export type GameSummary = { title: string; status: 'running' | 'paused' | 'finished' };

/** Select a deliberately small, current-state-only subset of the game response. */
export function readGameSummary(value: unknown): GameSummary | null {
  if (!value || typeof value !== 'object') return null;
  const { title, status } = value as Record<string, unknown>;
  if (typeof title !== 'string' || !['running', 'paused', 'finished'].includes(String(status))) return null;
  const cleanTitle = title.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 100);
  if (!cleanTitle) return null;
  return { title: cleanTitle, status: status as GameSummary['status'] };
}

export async function shareGameSummary(
  initial: ShowIdentity | null,
  current: () => ShowIdentity | null,
  read: () => Promise<unknown>,
  send: (input: GameSummary & { sessionId: string; generation: string }) => Promise<unknown>,
): Promise<void> {
  if (!initial?.onAir || !initial.brainSession || !initial.shareGeneration) throw new Error('当前没有可分享的直播场次');
  const summary = readGameSummary(await read());
  const after = current();
  if (!after?.onAir || after.brainSession !== initial.brainSession || after.shareGeneration !== initial.shareGeneration) throw new Error('场次已变化，请重新分享');
  if (!summary) throw new Error('当前没有可分享的游戏状态');
  await send({ sessionId: initial.brainSession, generation: initial.shareGeneration, ...summary });
}
