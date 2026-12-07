# Architecture

> Scope: `packages/dsh-livestream` 及其直接宿主边界。
> Status: current implementation.

范围：packages/dsh-livestream 的现有组件与边界。源码和测试说明当前行为；已确认产品、协议与活动 Feature 上下文定义本次变更目标。本文不承担任务状态或实现计划。

## Purpose and Scope

插件连接 Harness、平台输入和本地舞台，提供控制台与 Agent 工具接线。外部 Harness、DyHub、OBS 和语音服务有各自的生命周期，本仓库不拥有这些服务的全部运维责任。

## System at a Glance

```mermaid
flowchart LR
    Sources["B 站与抖音来源"] --> Hub["LiveHub"]
    Hub --> Show["LiveShow"]
    Simulator["本机模拟观众"] --> Show
    Show --> Agent["Harness 主播会话"]
    Store["智能门店线上投影"] --> Agent
    Agent --> Show
    Show --> Stage["独立舞台"]
```

平台采集、宿主运行时和舞台各自维护以下状态。

1. `LiveConnection → createLiveSource → BiliLiveSource/DouyinLiveSource → LiveHub → LiveShow → Stage → StageServer/browser store`。Hub 按 source 身份丢弃迟到回调；B 站 source 有自己的重试，抖音 source 不自动重新订阅。
2. owner SDK route 在 `dsh/index.ts` 装配 PublicChatHost，Agent 经 `runtime.publicChatBridge` 使用同一个 Host。抖音原事件经 `sourceIngress` 的 WeakMap 和 Hub 聚合前 listener 进入 Host，再由 trustedSender、controller、helper 处理。普通 ingest 或复制对象无法复制证明；bridge 清理按引用身份判断。
3. Console/owner 设置请求经 index 到 runtime；`saveSettings` 的同目录临时文件 rename 成功后才发布内存。runtime import 可能初始化设置并构造 LiveShow/StageServer；监听由 `index.apply` 的 effect 启动。Stage 消费事件并发送 said/audio/media 回执；preview 静音且不回执。
4. 舞台设计（[shared/stageDesign.ts](../packages/dsh-livestream/src/shared/stageDesign.ts) 契约）是独立于 settings 的版本化快照：owner multipart 路由写入 [dsh/stageDesign.ts](../packages/dsh-livestream/src/dsh/stageDesign.ts) 的 `stage-design-v1.json` 与私有资产目录（独占锁 + 临时清单 rename 提交，损坏保留文件并拒绝写入）。布局保留旧主画布与 PC 矩形，并可保存挂件的归一化位置、尺寸和首次编辑时的基准尺寸；编辑器预览通过绑定父窗口与来源的消息通道传递草稿与编辑目标（布置控件/调整主画布两个显式模式：控件模式主画布不参与任何指针，主画布模式控件让出指针整组挪动缩放），正式舞台只消费已保存快照。保存后 runtime 同步点名别名、经 `show.stage` 广播 `stage-design` 事件；新连的舞台页从 hello 拿同一快照。素材读取走 StageServer `/stage-design-assets/<id>`（舞台 token 只读、ID 在当前清单内）。浏览器设备采集只存在于顶层非预览舞台页（[pcMedia.tsx](../packages/dsh-livestream/src/stage/pcMedia.tsx)），轨道与设备信息不进保存、事件流或任何远端传输。
5. 本机舞台控制通道（[shared/localStage.ts](../packages/dsh-livestream/src/shared/localStage.ts) 契约）：owner 路由 `/api/dsh-livestream/local-stage`（[dsh/localStage.ts](../packages/dsh-livestream/src/dsh/localStage.ts) 进程内实例）经 `Stage.sendToWatcher` 只向当前绑定的可控窗口发 `local-stage-command`（不进 `Stage.latest`）；舞台经 StageServer `/local-stage/attach`（60 秒单次打开凭证、精确 Stage origin、单绑定）与 `/local-stage/report`（回执凭证 + reportSeq 单调）回传状态。绑定、凭证、命令序号与投影全是内存态，不落盘、不写日志；轨道与原始设备 ID 仍只在舞台窗口。随包试播素材由 `/local-stage-trial/{video.webm,game.html}` 提供（固定 MIME + nosniff + 有界 Range），只给试播渲染，不进正式媒体/游戏广播与任何业务写入。

## Responsibilities and Boundaries

| 组件 | 责任与主要入口 |
|---|---|
| 宿主 | [dsh/index.ts](../packages/dsh-livestream/src/dsh/index.ts) 装配路由、effects 与服务 |
| Agent | [dsh/agent.ts](../packages/dsh-livestream/src/dsh/agent.ts) 注册工具并绑定实际会话、原事件 |
| 共享运行时 | [runtime.ts](../packages/dsh-livestream/src/dsh/runtime.ts) 持有设置、直播对象和桥接引用 |
| 平台与直播行为 | [platforms](../packages/dsh-livestream/src/core/platforms/) 接入输入；body 组织行为与输出 |
| 客户端 | console 使用 owner API；stage 展示输出并发送相应回执 |
| 公屏执行 | [PublicChatHost](../packages/dsh-livestream/src/publicChat/publicChatHost.ts) 连接来源、身份与唯一执行链 |
| 构建 | [build.mjs](../packages/dsh-livestream/build.mjs) 生成宿主、Agent、client、stage，并保留受核源码闭包 |

## Implementations

平台选择集中在 [platforms/index.ts](../packages/dsh-livestream/src/core/platforms/index.ts)，实现共同遵循 [LiveConnection](../packages/dsh-livestream/src/core/live.ts) 的契约。B 站与抖音的重试和订阅行为有实际差异，不能仅按名称合并为统一重连策略。增加平台时同时检查 LiveConnection union、factory、目标校验、UI 和测试。

本机彩排直接创建主播会话。平台来源在各自适配器订阅，主人将指定来源接入本场后，才进入共享的事件、注意力和话题处理。舞台订阅与输入授权各自登记。新场使用统一主播预设，旧抖音会话保留原预设入口供恢复。人设按会话冻结，角色和舞台布局由展示层选择。可运行的来源、工具与角色扩展见 [贡献示例](../examples/README.md)。

B 站推流由宿主在接受请求时关联原生会话。推流确认后，宿主发现的账号房间只用于该会话开场。开场跨过异步检查时，提交前再次核对推流归属。当前场通过门店恢复流程换会话后，关联随场次移交。控制台在舞台尚未开场时提供停止入口，宿主核对要停止的推流归属。自动谢幕后停推时，宿主再次核对触发收尾的推流和场次代次。[宿主路由](../packages/dsh-livestream/src/dsh/index.ts) · [推流生命周期](../packages/dsh-livestream/src/body/broadcast.ts)

智能门店可为受管主播会话提供校验过的迎宾、导购正文以及本店线上商品。门店负责商品编辑、渠道绑定和报价投影。直播负责只读列表、本场选品、当前讲解商品与输出权限。创建、开播、话轮和舞台发布均按当时的绑定检查。授权失效时，用户可新开会话或下播重开，继续使用当前获准的门店。独立会话使用原有直播运营资料的前提是未配置门店，或同一直播渠道实例确认从未绑定。门店故障或撤权时继续提示不可用。[门店通道](../packages/dsh-livestream/src/dsh/storeChannel.ts) · [主播会话](../packages/dsh-livestream/src/dsh/sessionContextSessions.ts)

带准备编号的创建记录保存 owner 请求中的工作区、换店时要替换的会话，以及原生创建实际使用的工作区。历史回执按原请求核对；注销检查按原生会话实际使用的工作区执行。显式 cwd 会话始终以原生目录为准。[创建回执](../packages/dsh-livestream/src/dsh/workbenchJournal.ts)

公屏 trustedSender 按 schemaVersion 显式选择 frozen_http 与 session_http，Go request_builder 复用 session Client。普通文字的 TS 校验与 Go 请求构造都有约束；增加真实内容类型时，需要相应产品确认及全链契约，不能只放宽某一层文字校验。

## State and Lifecycle

| 状态 | owner 与生命周期 |
|---|---|
| 设置 | runtime 解析、写同目录临时文件并 rename，写成功后发布内存；宿主负责相关失效与副作用 |
| 直播与输出 | LiveShow、Stage 及其会话、输出代次约束；浏览器不是发送授权的 owner |
| 公屏操作 | 原 Controller/journal、grant 和 sender 共同维持操作身份、单在途及 unknown 恢复 |
| 原事件关联 | 来源对象、短期绑定与当前身份有关；普通 ingest 或复制对象不产生同等可信证明 |
| 工作台服务与语音 | 启动器持有本代进程句柄，Host 经控制管道请求收尾；service-start 记录持续到资源终态，重载时未完结记录变为 unknown。语音 job 原 ID 及业务终态独立记录，不能因资源退出而解除未决。 |

runtime 的 import 会创建对象、读取数据并可能初始化持久化；Stage 的实际监听由宿主 effect 启动。测试的 home 与端口准备必须发生在 import 之前。

## Boundary Invariants

- index 与 agent 使用同一 runtime 实例，构建使用共同 splitting/chunks。
- shared 同时包含跨端契约和 Node 专用支持模块。biliOperations.ts 使用 node:async_hooks 管理进程内计数、epoch 与 lease，由宿主、Agent 和 body/source 消费；浏览器只引用适用的契约/解析模块，不按目录名推定兼容性。
- SDK 的身份和来源校验先于对应 handler，模型参数不能充当 owner 或原事件证明。
- settings 保存失败不能发布新的内存设置；旧结果不能因配置变化被重新绑定到新操作。
- 发送结果不明沿原操作收尾并保持 hold，不以重启、换账号或新日志代替恢复核对。
- 独占服务只对本代持有的主句柄发信号，并核查固定组件路径、随机 scope 与监听释放；归属或终态无法证明时保持 unknown，不按端口或历史 PID 接管其他进程。

## Failure Modes and Recovery

平台接入失败按各自 source 的语义处理；控制台连接成功不等于直播或发送成功。公屏 HTTP 受理、平台可见与观众完成后续操作是不同结果。

构建输入在替换输出前核验；旧只读产物仅在身份匹配时进行有界移除。异常输入和不可识别旧输出应明确拒绝，不能以递归放宽权限代替校验。

## Key Files

优先从上述入口及 [shared](../packages/dsh-livestream/src/shared/)、[StageServer](../packages/dsh-livestream/src/body/server.ts)、[Stage store](../packages/dsh-livestream/src/stage/store.ts) 追踪实际消费者。协议、解析、实际实现与测试共同构成边界证据，目录名本身不证明分层成立。

## Focused Validation

检查分流见 [development](development.md)。平台行为、owner 访问、可信事件、取消迟到、持久化失败和 source/built 消费各自需要对应证据；完整 fixture 的布局和隔离由现有 [FIXTURE-CHECK](../packages/dsh-livestream/test/publicChat/FIXTURE-CHECK.md) 维护。

## Relationships to Other Documentation

[README](../README.md) 与 examples 负责用户步骤。活动需求与软件方案按仓库的任务记录定位，不能把本文的扩展位置当作未来需求已实现。

运营资料由私有 `operations-v1.json` 保存话术与商品，按域检查 revision 后原子写入。直播 Agent 使用本场话术快照，商品工具在同一原生回合使用同一目录版本。B 站续播按原场次 ID 和会话恢复 `live.json` 中的话术。应用音色的版本随语音设置一并保存。私有登记通过 SDK Gateway 的认证 Peer 和每请求独立内存根处理。宿主按 Lark CLI 1.0.99 的用户 Open ID 和单条记录矩阵核对身份及字段。模型只收到状态，固定投影仅返回主人。真实账号与表字段待授权验证。
