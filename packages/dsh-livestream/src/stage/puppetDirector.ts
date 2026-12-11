/**
 * 骨骼动作的决策层（纯函数）：舞台状态（她的一句话、直播间事件的反应）→ 播哪个动作。
 *
 * 接线规则（对应六段动作设计）：
 *   - 没在说话：duty 值勤循环（抬腕看腕屏、小动作）；直播事件反应（关注→ack 克制致意、
 *     大礼物→alert 警觉转头）只在没说话时来，天然不打断说话（store 已按同样规则发）。
 *   - 开口：先 intro（被叫：手停→抬头直视→肩跟上）再接说话动作；一次性 intro 播完自动接。
 *   - 说话：短句 talk（平稳+小幅手势），长句（≥ longMs）talk-long（说明手势）。
 *   - 连续两句：直接换/保持说话动作，不重播 intro，也没有循环点头。
 *   - 说完：settle（稍停→低头抬腕看一眼→归位）→ 回 duty。
 *   - settle 没播完又开口：优先接话，直接进说话动作。
 *   - 嘉宾说话（line.speaker）：不算她开口，维持当前动作。
 */

export interface PuppetDirectorState {
  /** 正在播的动作名 */
  motion: string;
  /** 动作开始时刻（组件用 performance.now() 同源的时间） */
  startedAt: number;
  /** 这次切换的混合时长 */
  blendMs: number;
  /** 每次变化 +1（组件 useEffect 的依赖） */
  seq: number;
  /** 一次性动作播完后接的动作（duty/说话循环没有） */
  autoNext: string | null;
  /** 这个状态对应她哪一句话（null = 没在说她的句子） */
  lineId: string | null;
  /** 这句是不是长句（换了长度的连续句要切说话动作） */
  long?: boolean;
}

export interface DirectorInputs {
  /** 她正在说的句子；嘉宾的话带 speaker */
  line: { id: string; durationMs: number; speaker?: string } | null;
  /** 直播事件的反应（store 已保证只在没说话时来）：mood 是角色包 reactions 的值 */
  reaction: { key: string; mood: string } | null;
  /** 反应表情名 → 动作名（puppet.reactions） */
  reactionMotions: Record<string, string>;
  /** 可用动作名集合（manifest puppet.motions 的键），查不到的动作一律落回 idle */
  available: Set<string>;
  idle: string;
  intro?: string;
  settle?: string;
  talkShort: string;
  talkLong: string;
  longMs: number;
  /** 动作名 → 一次性时长（自动接续用；未知动作按 0 处理） */
  durations: Record<string, number>;
}

const BLEND = { enter: 320, talk: 240, react: 280, resume: 200 } as const;

/** 算下一句说话该用的动作与是否长句 */
function talkMotion(long: boolean, inputs: DirectorInputs): string {
  const want = long ? inputs.talkLong : inputs.talkShort;
  return inputs.available.has(want) ? want : inputs.idle;
}

/** 落回可播的 idle（配置坏了也不空转） */
function safeIdle(inputs: DirectorInputs): string {
  return inputs.available.has(inputs.idle) ? inputs.idle : (inputs.available.values().next().value ?? '');
}

export function isLongLine(durationMs: number, longMs: number): boolean {
  return durationMs >= longMs;
}

/**
 * 由上一个状态和当前输入算出下一个状态；没有变化时返回 prev（组件按 seq 跳过渲染）。
 * @param prev 上一个状态；null 表示刚挂载
 * @param nowMs 当前时刻（和 startedAt 同源）
 */
export function decideMotion(
  prev: PuppetDirectorState | null,
  inputs: DirectorInputs,
  nowMs: number,
): PuppetDirectorState {
  const idle = safeIdle(inputs);
  const seq = (prev?.seq ?? 0) + 1;
  const play = (motion: string, blendMs: number, autoNext: string | null, lineId: string | null, long?: boolean): PuppetDirectorState =>
    ({ motion, startedAt: nowMs, blendMs, seq, autoNext, lineId, long });

  // 她的句子（嘉宾的不算）
  const line = inputs.line && !inputs.line.speaker ? inputs.line : null;

  if (line) {
    const long = isLongLine(line.durationMs, inputs.longMs);
    // 同一句（包括它的 intro 还在播）：不动，intro→说话由自动接续管
    if (prev?.lineId === line.id) return prev;
    // 连续句（她还在说话状态时来了新句）：直接用对应说话动作，不重播 intro
    if (prev && prev.lineId !== null && prev.autoNext === null) {
      if (prev.long === long) return { ...prev, lineId: line.id, seq: prev.seq };
      return play(talkMotion(long, inputs), BLEND.talk, null, line.id, long);
    }
    // 刚开口：settle 没收完就优先接话，否则先 intro 再说话
    const finishingSettle = prev?.motion === inputs.settle && prev?.autoNext !== null && prev !== null;
    if (finishingSettle || !inputs.intro || !inputs.available.has(inputs.intro)) {
      return play(talkMotion(long, inputs), BLEND.resume, null, line.id, long);
    }
    return play(inputs.intro, BLEND.enter, talkMotion(long, inputs), line.id, long);
  }

  // 没在说她的句子：直播事件反应（关注/礼物）
  if (inputs.reaction && (!prev || prev.lineId === null)) {
    const motion = inputs.reactionMotions[inputs.reaction.mood];
    if (motion && inputs.available.has(motion)) return play(motion, BLEND.react, idle, null);
  }

  // 她的句子刚结束（上一状态还挂着 lineId）：收势
  if (prev && prev.lineId !== null) {
    const settleMotion = inputs.settle && inputs.available.has(inputs.settle) ? inputs.settle : idle;
    return play(settleMotion, BLEND.talk, settleMotion === idle ? null : idle, null);
  }

  // 刚挂载：值勤待机
  if (!prev) return play(idle, 0, null, null);
  return prev;
}

/** 一次性动作播完了：接 autoNext（没有就停在原地，循环动作不需要接） */
export function advanceIfDue(
  state: PuppetDirectorState,
  inputs: DirectorInputs,
  nowMs: number,
): PuppetDirectorState | null {
  if (!state.autoNext) return null;
  const duration = inputs.durations[state.motion] ?? 0;
  if (duration > 0 && nowMs - state.startedAt < duration) return null;
  const next = inputs.available.has(state.autoNext) ? state.autoNext : safeIdle(inputs);
  const blend = next === inputs.idle ? BLEND.talk : BLEND.resume;
  return { motion: next, startedAt: nowMs, blendMs: blend, seq: state.seq + 1, autoNext: null, lineId: state.lineId, long: state.long };
}
