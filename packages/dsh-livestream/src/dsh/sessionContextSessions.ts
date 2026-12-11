/**
 * 原生会话适配：控制台显式新会话 → 捕获保存版本 → 冻结快照 → native sessionController.create()。
 *
 * 由 index.ts 的 owner 路由调用；不接收模型提交的 sessionId、cwd、根路径或设置。
 * native create 的 mkdir 不作为校验或目录创建功能：prepare 之前目录必须已存在且绑定一致。
 */

import { randomUUID } from 'node:crypto';
import {
  captureSaved,
  checkHostComposition,
  currentRecord,
  discardActiveSession,
  prepareSnapshot,
  registerActiveSession,
  registerObservationSession,
  snapshotView,
  writeSnapshot,
  type SessionContextSnapshot,
} from './sessionContext';
import { bindDirectory, verifyDirectory } from './sessionContextPaths';
import { PRESET_ID, storeChannel } from './runtime';
import { sameStoreBinding, type StoreBinding, type StoreSkill } from './storeChannel';

export interface AdapterContext {
  get?(name: string): any;
}

export interface CreateSessionInput {
  workspaceId?: unknown;
  platform: 'bilibili' | 'douyin';
  /**
   * 开始意图决定场次权限；平台归属仍按保存值记录。
   */
  intent?: 'platform' | 'rehearsal';
  storeBinding?: StoreBinding;
  canCreate?: () => boolean;
}

export type CreateSessionOutcome =
  | { ok: true; sessionId: string; sessionContext: ReturnType<typeof snapshotView> }
  | { ok: false; status: number; error: string };

/** 本地舞台（只读）预设：抖音只读接入与本机彩排都用它。 */
export const LOCAL_STAGE_PRESET_ID = 'dsh-livestream-douyin';

/** 新场共用主播预设；旧抖音预设仅用于解析历史会话。 */
export function presetForPlatform(platform: 'bilibili' | 'douyin', intent: 'platform' | 'rehearsal' = 'platform'): string {
  return PRESET_ID;
}

/**
 * 原生会话创建失败的脱敏说明。
 *
 * 只讲宿主侧的事实与主人能做的动作：不回显宿主内部错误文本、不带路径、
 * 不带凭据。识别不了的失败一律说"原因未确认"，不猜。
 */
export function nativeCreateFailure(error: unknown): { code: string; error: string } {
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? '');
  if (/ERR_MODULE_NOT_FOUND|Cannot find package|Cannot find module/i.test(text)) {
    return { code: 'host_dependency_missing', error: '安装件缺少宿主依赖，直播预设没有装载：请重新安装或重新加载工作台后重试' };
  }
  if (/agent-preset|preset/i.test(text)) {
    return { code: 'preset_unavailable', error: '宿主的直播预设没有装载或不可用：请重新加载工作台后重试' };
  }
  if (/model|provider|api[ -]?key|credential/i.test(text)) {
    return { code: 'model_unavailable', error: '宿主没有可用的模型：请先在设置里配置模型后重试' };
  }
  if (/workspace/i.test(text)) {
    return { code: 'workspace_unavailable', error: '默认工作区在宿主中不可用：请先在 DSH 打开一个工作区后重试' };
  }
  return { code: 'host_create_failed', error: '宿主会话创建失败，原因未确认：请在宿主里核对原会话后再重试' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 生成宿主可作快照文件名的全新 SessionId */
export function generateSessionId(): string {
  return `livestream-${randomUUID()}`;
}

/**
 * 管理会话创建的完整流程（工程上下文时序第 2 步）。
 * 捕获点在任何 await 之前：之后保存 B 不修改正在准备的 A。
 */
export async function createManagedSession(ctx: AdapterContext, input: CreateSessionInput): Promise<CreateSessionOutcome> {
  const controller = ctx.get?.('sessionController');
  if (!controller || typeof controller.create !== 'function') {
    return { ok: false, status: 503, error: '宿主缺少公开会话创建服务，无法创建管理会话' };
  }
  if (typeof input.workspaceId !== 'undefined' && (typeof input.workspaceId !== 'string' || !input.workspaceId || input.workspaceId.length > 128)) {
    return { ok: false, status: 400, error: '工作区标识无效' };
  }
  const preset = presetForPlatform(input.platform, input.intent === 'rehearsal' ? 'rehearsal' : 'platform');
  // 线性化点：同步取得最近成功发布的完整保存记录
  if (currentRecord()?.kind === 'invalid') return { ok: false, status: 409, error: '会话设置已损坏，无法创建会话' };
  const record = captureSaved() ?? (input.storeBinding ? {
    schemaVersion: 1, revision: 0,
    config: { enabled: true, cwd: '', skillSources: [], readRoots: [] },
    bindings: { cwd: null, skills: [], roots: [] },
  } : null);
  if (!record) return { ok: false, status: 409, error: '没有已成功保存的会话设置；请先保存或使用原有创建方式' };
  let capturedSkills: readonly StoreSkill[] | undefined;
  if (input.storeBinding) {
    // Until the bound-session tool and output consumption boundaries are
    // implemented, do not admit owner-configured local materials into it.
    if (record.config.enabled && (record.config.skillSources.some((entry) => entry.enabled) || record.config.readRoots.some((entry) => entry.enabled))) {
      return { ok: false, status: 409, error: '店铺会话尚不能使用本地 Skill 或资料根，请先清空启用项' };
    }
    try { capturedSkills = await storeChannel.skills(input.storeBinding); } catch { return { ok: false, status: 503, error: '店铺岗位资料校验失败，无法创建会话' }; }
  }
  // 空 cwd 分支（沿用原 workspace）：创建前先按宿主 workspace 信息核对存在性，
  // 缺失时返回可修正错误，不依赖 native 内部报错（与 sessionController.create 同一 workspaceRegistry 判定）
  if (!(record.config.enabled && record.config.cwd !== '')) {
    const registry = ctx.get?.('workspaceRegistry');
    if (registry && typeof registry.get === 'function') {
      const known = input.workspaceId === undefined ? undefined : registry.get(String(input.workspaceId));
      if (!known) {
        return { ok: false, status: 409, error: '默认工作区在宿主中不存在：请先在 DSH 打开一个工作区，或保存有效的工作目录后再创建会话' };
      }
    }
  }
  const composition = checkHostComposition(ctx.get?.('loader'), !!input.storeBinding);
  const sessionId = generateSessionId();
  const prepared = await prepareSnapshot(record, sessionId, input.platform, preset);
  if (!prepared.ok) return { ok: false, status: prepared.status, error: prepared.error };
  const snapshot: SessionContextSnapshot = prepared.snapshot;
  const useWorkspace = !snapshot.effectiveCwd;
  if (input.storeBinding) {
    const { availableSkillBundle, ...binding } = input.storeBinding;
    snapshot.storeBinding = binding;
    snapshot.storeBundle = { identity: availableSkillBundle ?? { version: '1.0.0', manifestSha256: '024a07c87659d6c134290a44c29f379ed7e6361175bdcb58689e90216696f9a4' }, skills: [...capturedSkills!] };
    if (!sameStoreBinding(binding, await storeChannel.binding())) return { ok: false, status: 409, error: '店铺绑定已变化，请重新开始' };
    if (useWorkspace) {
      const workspacePath = typeof input.workspaceId === 'string' ? ctx.get?.('workspaceRegistry')?.get?.(input.workspaceId)?.path : undefined;
      if (typeof workspacePath !== 'string') return { ok: false, status: 409, error: '无法核对默认工作区目录，已拒绝本次会话' };
      const directory = await bindDirectory(workspacePath);
      if (typeof directory === 'string' || directory.path !== workspacePath) return { ok: false, status: 409, error: '默认工作区目录不可用，已拒绝本次会话' };
      snapshot.effectiveCwd = directory.path;
      snapshot.cwdBinding = directory;
    }
  }
  if (record.config.enabled && !composition.ok) {
    return { ok: false, status: 503, error: `宿主组合不支持受限会话：${composition.reason}` };
  }
  if (input.canCreate?.() === false) {
    return { ok: false, status: 409, error: '会话创建条件已变化，请重新开始' };
  }
  const persisted = writeSnapshot(snapshot);
  if (!persisted.ok) {
    // 快照落盘失败：没有可用的无快照授权，直接拒绝创建
    return { ok: false, status: 503, error: `会话快照无法保存：${persisted.error}` };
  }
  const nativeRequest = !useWorkspace
    ? { sessionId, cwd: snapshot.effectiveCwd, agentPreset: preset }
    : { sessionId, workspaceId: input.workspaceId, agentPreset: preset };
  let native: unknown;
  try {
    native = await controller.create(nativeRequest);
  } catch (error) {
    // agent/created 内的恢复/绑定失败或其他创建失败已让原生回滚会话；
    // 丢弃恢复阶段登记的活动快照（不留幽灵活动会话），预备快照文件留在磁盘可诊断
    discardActiveSession(sessionId);
    // 保存校验与调用之间目录消失等情况下：该次创建失败并禁止 onair，不把 native 的创建结果当成有效已选目录
    const failure = nativeCreateFailure(error);
    return { ok: false, status: 503, error: `${failure.error}；未修改既有会话` };
  }
  if (!isRecord(native) || native.sessionId !== sessionId) {
    // native API 返回另一个 id：拒绝复用，不事后改旧 header
    discardActiveSession(sessionId);
    return { ok: false, status: 409, error: '宿主返回的会话标识与请求不一致，已拒绝本次会话' };
  }
  if (native.agentPreset !== undefined && native.agentPreset !== preset) {
    discardActiveSession(sessionId);
    return { ok: false, status: 409, error: '宿主返回的预设与请求不一致，已拒绝本次会话' };
  }
  // 成功后核对返回 id/preset、Agent 的 header.cwd 与 effective workingDirectory
  const expectedCwd = snapshot.effectiveCwd;
  if (input.storeBinding && !expectedCwd) {
    discardActiveSession(sessionId);
    return { ok: false, status: 409, error: '无法核对默认工作区目录，已拒绝本次会话' };
  }
  if (expectedCwd) {
    const verification = await verifyNativeSession(ctx, sessionId, expectedCwd);
    if (!verification.ok) {
      discardActiveSession(sessionId);
      return { ok: false, status: verification.status, error: verification.error };
    }
    const bindingFailure = snapshot.cwdBinding ? await verifyDirectory(snapshot.cwdBinding) : null;
    if (bindingFailure) {
      discardActiveSession(sessionId);
      return { ok: false, status: 409, error: '工作目录在创建过程中失效，已拒绝本次会话' };
    }
  }
  if (input.storeBinding && !sameStoreBinding(input.storeBinding, await storeChannel.binding())) {
    discardActiveSession(sessionId);
    return { ok: false, status: 409, error: '店铺绑定已变化，请重新开始' };
  }
  registerActiveSession(snapshot, composition);
  registerObservationSession(sessionId);
  return { ok: true, sessionId, sessionContext: snapshotView(snapshot) };
}

async function verifyNativeSession(ctx: AdapterContext, sessionId: string, expectedCwd: string): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const agents = ctx.get?.('agents');
  const found = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined;
  const agent = found?.session ? found : found?.agent;
  if (!agent?.session) return { ok: false, status: 409, error: '无法核对创建后的会话，已拒绝本次会话' };
  const headerCwd = agent.session.header?.cwd;
  if (headerCwd !== expectedCwd) return { ok: false, status: 409, error: '会话 header 的工作目录与所选目录不一致，已拒绝本次会话' };
  const workingDirectory = ctx.get?.('workingDirectory');
  if (!workingDirectory || typeof workingDirectory.get !== 'function') {
    return { ok: false, status: 409, error: '宿主缺少工作目录服务，无法核对实际生效目录' };
  }
  const effective = workingDirectory.get(agent.session);
  if (effective !== expectedCwd) return { ok: false, status: 409, error: '实际生效的工作目录与所选目录不一致，已拒绝本次会话' };
  return { ok: true };
}
