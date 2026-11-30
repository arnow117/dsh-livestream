# Development

本指引说明检查入口和前置条件。Verified 只表示所述配方在明确的隔离候选和依赖上实际执行过；不代表完整宿主、安装或现场验证。未执行的组合保持 NOT_RUN，具体运行结果以任务证据为准。包目录为 packages/dsh-livestream，下文命令在该目录执行；版本和依赖以 manifests/lockfile 为准。实际执行结果仍记录在当前任务或 Feature 的证据中。

## Prerequisites

先明确本次被测提交、变更范围、SDK/fixture 来源以及任务输出根。准备独占 home、cache、构建与报告目录；首次导入 runtime 前，在自有 DSH_HOME 下写入 settings.stagePort=0。import 本身不等于开始监听，但后续宿主 apply 会启用相应 effect。

默认全构建替换 lib，宿主还会缓存 client。独占构建不会更新正在运行的插件；真正安装或重载是另外的操作，须符合当前任务授权。

源投影中运行默认 Vitest 配置加载器时，投影的 node_modules 应是任务自有目录：依赖入口可指向已核版本的只读安装项，.vite-temp 等可变缓存必须留在任务目录。不要将整个目录链接到受保护安装位置。integration 配置所在目录是 e2e 的 projectRoot，报告目录须位于其内，并与缓存和 app 日志分开。

## Setup

以下命令形状已在隔离候选执行（Verified，使用实际任务输出路径）；替换路径后仍需当前任务授权和依赖：

    DSH_LIVESTREAM_BUILD_OUT=/absolute/task/build node build.mjs

把示例路径替换为本次任务的实际绝对目录。四个入口为 index.js、agent.js、client.js、stage.js，宿主与 Agent 共享 runtime chunk；完整构建另外生成内部 `workbench-launcher.js`，由工作台通过 Node 和专用 IPC 启动。公屏固定源码闭包还需要逐字核对。

--client 只重建 client/stage，不能代替宿主完整构建或证明 sender/helper 同版。不要把旧产物、旧 manifest 或别的工作区的通过记录当作本次输入。

## Commands

| 范围 | 入口与覆盖边界 |
|---|---|
| 类型 | `node node_modules/typescript/bin/tsc -p tsconfig.json`（Verified）；当前 tsconfig 只 include src，不代表测试已检查 |
| 普通回归 | vitest.config.ts；默认发现 .test.ts/.test.tsx，不包含公屏 .case.ts |
| 公屏 case | test/publicChat/vitest.public-chat.config.ts；显式选择该目录的 .case.ts，需要相应 fixture 前置 |
| SDK | 使用真实 connection SDK 的合成身份；证明实际 handler 的访问控制，不代表生产 Harness 身份已验收 |
| Go helper | 在 httpHelper 模块按变更选择合成/loopback 测试；生产 helper 与 test-only fixture 的运行权限不同 |
| Web | e2e 配置各自选择旅程；默认 test:e2e 不等于运行全部查询、会话、公屏配置 |
| 差分覆盖 | test/coverage-diff.mjs 按明确基线和同版报告检查；普通 coverage 默认目录不是所有 Feature 的最终报告 |
| 临时目录 | macOS 默认 `TMPDIR`（`/var/folders/...`）位于 `/var` 符号链接之下，路径别名守卫（`realpathSync` 比对）会拒绝全部临时目录 fixture，表现为批量「不可安全使用 / Unsafe source file」失败。运行 vitest 前改用物理目录：`TMPDIR=$(mktemp -d /private/tmp/XXXXXX)`（Verified：物理 TMPDIR 下 945 项通过、9 项跳过、0 项失败，默认 TMPDIR 下 43 项环境性失败） |

完整 publicChat config 的发现集合与 [fixture-runner.cjs](../packages/dsh-livestream/test/publicChat/fixture-runner.cjs) 的 21-file 选择不同。候选布局、固定浏览器、source/built 和完整隔离流程直接见 [FIXTURE-CHECK](../packages/dsh-livestream/test/publicChat/FIXTURE-CHECK.md)，这里不复制其执行配方。

## Focused Validation

| 参数 | 用途与来源 |
|---|---|
| DSH_HOME | 本次隔离数据根；SDK 测试不得借用用户设置 |
| DSH_SDK_FIXTURE_ROOT | 本次明确准备的 SDK 根，包含所需 @deepseek-ai 包；缺少时相关消费者明确失败 |
| DSH_PUBLIC_CHAT_E2E_SDK_ROOT | 另一现有 Web server 的 SDK 入口；按实际消费者提供，不能与上一参数随意改名 |
| DSH_PUBLIC_CHAT_E2E_ROOT | 本次公屏 Web 数据、home 和 fixture 根；e2e 报告与 replay cache 另按实际 config projectRoot 选择独立目录 |
| DSH_PUBLIC_CHAT_VITEST_CACHE | 专用 Vitest 的任务 cache；仍须核对实际 runner/config |
| DSH_PUBLIC_CHAT_PACKAGE_DIR | Web launcher 消费的候选包路径；不是生产安装目录 |
| DSH_PUBLIC_CHAT_E2E_CDP_ENDPOINT | integration 配置使用的任务自有 Chromium CDP WebSocket；外层验证程序启动指定浏览器与独立 profile，并在测试结束后关闭和核对 PID/端口。隔离候选的 built desktop 配方已使用实际 157 版本浏览器执行通过（Verified，Build 自测）；依赖来源由主随后核定并保留此前遗漏声明的记录，正式验收见 Feature 上下文。其他目标及真实服务不在该结果范围。 |

fixture/sender 的 Playwright 与 Web engine 内部 Playwright 是两条依赖链。本维护已执行配方使用固定候选 runtime 的 playwright-core 1.62.1、protobufjs 8.8.0、pako 3.0.1 和 long 5.3.2；四包的完整文件集合、内容和权限已与候选清单绑定的 tar 归档核对。Web engine 0.15.5 内部使用 playwright-core 1.64.1；不能把这两条链或主包的 protobufjs 7.6.6 当作同一输入。具体来源路径、摘要与来源遗漏的确认保留在对应 Feature 证据中，后续任务须重新明确来源并核对，不按私人路径回退。

其余 sender/raw/helper/browser 参数来自对应已提交的 runner/config 和本次准备的制品。配置中存在某项不代表它已准备；不要使用私人工作区回退或临时下载填补缺口。

## Common Workflows

保存实际 argv、cwd、脱敏参数、提交/输入摘要、起止、退出码与原始日志。合成身份、loopback 响应、Web fixture、实际安装加载及观众现场分别说明；零收集、跳过或缺少前置不能当通过。

有监听或浏览器的检查记录实际 owner、PID/端口和收尾；只停止已确认属于本次的资源。没有最终计数时，按 FIXTURE-CHECK 的约定保留 unknown，不把 Agent 结束或父命令 exit 0 当作所有资源已释放。

任务自有的会话、查询和工作台 Web 浏览器使用独立 profile，以无界面模式启动。macOS 下传入 `--use-mock-keychain`，让测试浏览器使用模拟钥匙串。

## Troubleshooting

- 普通测试通过，不代表 .case.ts、Go 或其他 Web 配置已执行。
- owner 与 guest/未认证反例应在真实 SDK/handler 边界验证，不以 DOM 隐藏代替。
- 资源记录包装也可能改变测试语义。例如 execFile 带自定义 promisify，包装时要确认该语义未丢失。
- 构建特殊文件反例应在有限子进程中验证明确拒绝；超时或 kill 本身不能算正例。
- 完整 sender 闭包、manifest、helper 与实际消费版本是组合关系，某个独立构建成功不能推出全部同版。

## Related Documentation

架构、接口耦合及状态归属见 [architecture](architecture.md)；用户操作沿用 [README](../README.md) 和 examples。Feature 特有基线、命令组合、授权与结果留在现有 SDLC 上下文，长期指南不维护第二份进度表。

运营资料定向检查使用 `test/operations.test.ts`；owner SDK 与原生 AgentLoop 的隔离探针分别为 `test/e2e-workbench/operations-owner-sdk.mjs` 和 `operations-agent-probe.mjs`，依赖任务自有 home、构建及固定 SDK。检查和结果需绑定同一候选。

舞台设计（REQ-023）定向检查：契约与存储为 `test/stageDesign*.test.ts`（含投影框、告示替换与素材读取边界）；owner Gateway 反例为 `test/e2e-workbench/stage-design-owner-sdk.mjs`（同样依赖任务自有 home、构建与固定 SDK）；浏览器旅程用 `e2e-stage-design.config.ts`（复用工作台隔离启动器与任务自有 headless Chrome，1440 与 390 两目标）；拖动、缩放和触摸可在独立 fixture 上用 `DSH_DRAG_ORIGIN=<loopback fixture URL> DSH_TEST_HEADLESS=<Chrome 可执行路径> node test/e2e-workbench/stage-design-drag.mjs` 检查；设备启停为 `test/e2e-workbench/stage-design-media-check.mjs`（真实 Chrome `--use-fake-device-for-media-stream`，占用反例为注入并注明模拟）。这些入口均不接入真实设备、不触碰安装。

本机舞台控制与本地试播（REQ-023 / T002）定向检查：`test/localStage.test.ts`（绑定、命令白名单、回执单调与失效边界）、`test/stageLocalTrial.test.ts`（随包素材路由与试播状态机）、`test/stageWindowEntry.test.tsx`（直播台预览旁唯一「打开舞台／回到舞台」入口：单窗口、连续点击去重、失败收尾、关窗重开与句柄丢失处理）、`test/e2e-workbench/stage-design-media-check.mjs`（直播台+可控舞台窗口两页面驱动设备链路，真实 Chrome 合成设备）、`test/e2e-workbench/local-stage-host.mjs`（实际 Harness Web 两窗口两 origin、owner Gateway 反例与断外网试播，依赖任务独占 harness 与 `DSH_TEST_HEADLESS`）。均不接入真实设备、不触碰共享安装。
