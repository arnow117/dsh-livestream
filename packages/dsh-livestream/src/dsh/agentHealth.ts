/**
 * agent 入口的装载状态（FEAT-023 返修）。
 *
 * 正式安装是复制安装：安装件落到版本目录后没有包管理器补依赖，
 * 宿主提供的包就解析不到，预设挂着的 dsh-livestream/agent 入口模块
 * 根本加载不了，预设被宿主标成 broken。宿主这时仍会开出一个
 * "没有直播能力"的空会话，主人看不出问题在哪。
 *
 * 入口装载后打一个标记（宿主路由与 agent 入口共享同一份运行时），
 * 宿主据此判断这一场是不是真的有直播能力，并在没有时给出可操作的原因。
 */
let started = false;

/** agent 入口真的装载了。 */
export function markAgentEntryStarted(): void {
  started = true;
}

/** agent 入口是否已装载：没装载说明宿主预设里的直播入口没起来。 */
export function isAgentEntryStarted(): boolean {
  return started;
}

/** 只给测试用：把装载标记复位，模拟"入口没起来"的部署。 */
export function resetAgentEntryStartedForTest(): void {
  started = false;
}
