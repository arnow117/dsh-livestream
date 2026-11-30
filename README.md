<p align="center">
  <img src="docs/hero.jpg" alt="大肥鱼直播计划" width="100%">
</p>

<h1 align="center">dsh-livestream</h1>

**macOS arm64 · Alpha 试用**

[下载 Alpha 安装包](https://github.com/arnow117/dsh-livestream/releases/tag/alpha-20261129-r2) · [安装说明](https://github.com/arnow117/dsh-livestream/blob/release/alpha-public/release/pipeline/INSTALL.md) · [回退说明](https://github.com/arnow117/dsh-livestream/blob/release/alpha-public/release/pipeline/ROLLBACK.md) · [提交试用反馈](https://github.com/arnow117/dsh-livestream/issues/new?template=alpha-feedback.yml)

<p align="center">
  <b>DeepSeek Harness 的直播插件：让 DSH 里的 agent 在 B 站直播间当主播。</b><br>
  默认角色是「大肥鱼」。她自己看弹幕、谢礼物、点播视频、给观众写私信，用自己的声音说话。
</p>

<p align="center">
  <a href="LICENSE"><img alt="code: MIT" src="https://img.shields.io/badge/code-MIT-3f7cf0"></a>
  <a href="packages/dsh-livestream/assets/characters/dafeiyu/LICENSE.md"><img alt="大肥鱼素材: CC BY-NC-SA 4.0" src="https://img.shields.io/badge/大肥鱼素材-CC%20BY--NC--SA%204.0-e0763c"></a>
  <img alt="DeepSeek Harness 插件" src="https://img.shields.io/badge/DeepSeek%20Harness-插件-283270">
  <img alt="Bilibili 直播" src="https://img.shields.io/badge/Bilibili-直播-fb7299">
</p>

<p align="center">演示视频：<a href="https://www.bilibili.com/video/BV1xpn66GExn/">《大肥鱼你来B站直播嘛！大肥鱼彩排、Claudia被记仇？》</a>（B 站）</p>

---

## 是真的在直播

<p align="center"><img src="docs/live-proof.jpg" alt="左边本机 DSH 里的她，右边 B 站直播间里的她" width="100%"></p>

左边是本机 DSH 控制台里的她，右边是 B 站直播间里观众看到的她：同一个她，B 站那边晚几秒。插件调 B 站开播接口、驱动本机 OBS 推流，弹幕和礼物从 B 站直播间的消息服务实时收进来。

## 她会做什么

<table>
<tr>
<td width="38%" align="center"><img src="docs/expressions.gif" alt="边说话边换表情" width="100%"></td>
<td>

**自己的声音、自己的表情**
豆包语音合成，字幕按发音一个字一个字亮；她在话里写个 `[shocked]`、`[shy]`，念到那里就换表情。换表情时挑姿势最像的那一帧切，不叠影。

**接住直播间里的事**
弹幕、礼物、SC、上舰、进场、关注，插件按轻重缓急一件一件交给她，她自己决定怎么回。人多的时候先回舰长和老粉，冷场了她会自己找话说。

**记得人**
这一场和以前来过的观众、他们说过的话，她都记得；常来的人会被认出来。

</td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/video.jpg" alt="在直播间里放 B 站视频" width="100%"></td>
<td width="50%"><img src="docs/ending.jpg" alt="下播谢幕" width="100%"></td>
</tr>
<tr>
<td><b>点播视频</b>：观众想看什么，她自己去 B 站搜、在直播间里放，她说话时视频自动调小声；还能看主页、写私信。每次用工具，舞台终端里都记一行「调用 …」，观众看得到她做了什么。</td>
<td><b>开播和下播</b>：控制台一键开播，下播前她先道别，舞台出谢幕画面（播了多久、几条弹幕、吃了几粒米、谢谢的人）。右上角的饭碗是这场用掉的 token 换算成的米饭。</td>
</tr>
</table>

## 控制台

<p align="center"><img src="docs/console.jpg" alt="DSH 里的直播控制台" width="100%"></p>

在 DSH 侧边栏打开「直播」，可查看舞台预览、跟她说话和模拟观众。在「运营后台 → 直播话术」编辑基础人设和开场白并点「保存给下一场」。新场开头会播报保存的原文，留空时由 Agent 生成；基础人设留空使用默认鲸鱼娘。

在「运营后台 → 舞台与互动 → 舞台设计」可改本机舞台的显示名、房间标题、等待文案、外观素材（背景、等待封面、待机与说话槽；「简洁」外观不使用任何角色包素材）和布局（预览上方用「编辑目标」切换：默认「布置控件」直接拖动挂件、等待卡和本机音视频层，拖右下角缩放，主画布不参与指针、不会抢走控件把手；切到「调整主画布」后满幅时先拖右下角把手缩小，再从主画布边界内按住拖动整组，任意重叠位置靠模式区分，无需输入数字或先挪开控件；也可用方向键移动、Shift 加方向键缩放，支持触摸及分别重置舞台布局和本机音视频）。每个素材槽显示当前效果；替换后可同时查看「恢复默认后」的效果，待机与说话视频预览静音。选文件或恢复默认先形成草稿，点击「保存舞台设计」才生效。保存后开着的独立舞台和预览就地更新；显示名同时是字幕默认名和点名别名，默认告示里的名字跟着改，保存过的自定义告示按原文保留。直播台预览旁是唯一舞台入口：「打开舞台」开一个可由直播台控制的独立舞台窗口（弹窗地址带一次性凭证，60 秒有效），窗口已连接时变成「回到舞台」聚焦同一窗口，关窗或断开后可重新打开；旁边状态文案显示未打开、连接中、已连接或打开失败（含弹窗被拦截）。「复制 OBS 地址」复制原普通输出地址，继续供 OBS 浏览器源使用。直播台「主题」旁的「本机音视频」与「本地试播」两张卡（REQ-023）复用同一份连接状态。设备启停、选择麦克风、本机监听与全部停止都从直播台发起，设备授权在独立舞台窗口的浏览器处理；摄像头单独采集不录声，麦克风和监听默认关，监听被浏览器拦住时到舞台窗口点「开启声音」。拒绝、占用或拔出会给出原因并可按设备重试；停止、禁用本机层或游戏窗口接管布局都会立即释放轨道。「本地试播」只在未开播时可用，用随包的静音运动视频和本地网页游戏示例检查当前布局，画面标注「本地试播」，实际窗口游戏仍由 OBS 捕获游戏窗口并合成；试播不进场次、设置与任何正式回执。真实开播标题、基础人设和声音仍在各自原入口设置。

## 需要

- DeepSeek Harness（网页版）
- OBS Studio 30 以上（开 WebSocket）
- B 站账号的 cookie（开播需要实名认证过的账号）
- 豆包语音（火山引擎）的 API Key / App ID / Access Key

## 安装（开发方式）

```bash
pnpm install
pnpm -C packages/dsh-livestream build
```

把 `packages/dsh-livestream` 链接到 DSH 主目录的插件目录（例如 `$DSH_HOME/profiles/web/node_modules/dsh-livestream`），重启 DSH。

密钥写在 DSH 主目录的 `.env`：

```
BILIBILI_COOKIE=...
DOUBAO_TTS_API_KEY=...
DOUBAO_TTS_APP_ID=...
DOUBAO_TTS_ACCESS_KEY=...
```

然后在 DSH 侧边栏打开「直播」：填房间号，选「本地彩排」或「推流到 B 站」，开播。

## 许可

- **代码**：MIT（见 [`LICENSE`](LICENSE)）。
- **大肥鱼的动画片段**（`packages/dsh-livestream/assets/characters/dafeiyu/`）：CC BY-NC-SA 4.0，是社区作品的衍生作品，署名和来源见那个目录里的 [`LICENSE.md`](packages/dsh-livestream/assets/characters/dafeiyu/LICENSE.md)。只能非商业使用；商业用途请自备角色素材，或向原作者申请许可。
- `docs/` 里的截图来自演示视频的录制，其中 B 站视频的画面做了模糊处理。

<a id="LIVE-DOUYIN-CONNECT"></a>
<a id="LIVE-DOUYIN-DISCONNECT"></a>
<a id="LIVE-ROOM-CONFIG"></a>
<a id="LIVE-DOUYIN-RETRY"></a>
<a id="LIVE-DOUYIN-STOP"></a>
## 配置直播间与抖音只读接入

Harness 主人在「直播」主页选择 B 站或抖音，填写房间并点击「保存」；输入中的草稿不会改变当前目标。抖音需要预先运行独立匿名采集器，连接后可在本地舞台互动；出错时在同页显式重试。断开只停止本插件接收；要停止该房间采集，确认对其他使用者的影响后点击「停止此房间采集」。若结果未确认，页面会保护原目标，不能通过重复连接或停止来猜测结果。具体准备、账号前提、恢复限制与未验证范围见 [抖音接入说明](examples/douyin/README.md)。

安装同版工作台候选、准备本人音色和两项独占服务的步骤见 [Mac 工作台安装与声音](examples/macos-yovoice/README.md#同版工作台候选)。

主人可在「直播」→「运营后台」保存下一场基础人设、话术和商品名称、常用叫法与事实详情，管理本人音色。基础人设和话术在开播时取当前保存版本，播中保存只影响之后新开的场次；清空基础人设则下一场恢复默认鲸鱼娘。商品更新供下一次查询使用。直播台可选本场正在讲解的商品，观众的问题仍以明确名称或叫法优先。保存冲突时重新读取并核对草稿。私有登记默认关闭，仅在维护者配置已授权的固定绑定后可用；不要在直播会话中输入私人登记数据。详见 [运营内容与声音](examples/macos-yovoice/README.md#运营内容与声音)。

## macOS 本地彩排

在启动 Harness 的进程环境中设置 `DSH_LIVESTREAM_LOCAL_REHEARSAL=1` 和 `DSH_LIVESTREAM_TTS_BACKEND=macos`。本地语音调用系统 `say`、PATH 中的 `ffmpeg` 和 `ffprobe`，不需要豆包密钥；默认使用 `Tingting`，可通过 `DSH_LIVESTREAM_MACOS_VOICE` 指定已安装的系统音色。语音转换需要能够访问 macOS 的语音服务；某些沙箱会让 `say` 输出空音频。字幕时间按实际音频时长均分估算，并非逐字强制对齐。文字通过临时文件传递，不经过 shell；取消或超时后清理文件。

本机彩排可选 B 站或抖音预设，通过模拟观众在独立舞台互动；不登录 B 站、不推流、不探测 OBS，也不提供账号或游戏操作。抖音真实房间的只读采集另需独立采集器，见上方说明。`show_stats` 及查询工具以当轮实际权限为准；天气和公开资料查询还需主人启用并满足凭据条件。彩排不恢复之前未结束的直播。

「直播 → 设置 → Agent 工具」中的「B 站视频点播」默认关闭，只能在未开播时修改。两种彩排预设开启后均可匿名只读搜索并在独立舞台播放 B 站公开视频；搜索无结果或不可用时可提供 BV 号、av 号或链接。这不使用开播账号。正式场不使用此彩排开关：B 站正式场沿用原有账号和视频能力及其权限；抖音正式场不提供此匿名点播，公屏发送仍须单独满足配置与授权条件。正式直播不设置 `DSH_LIVESTREAM_LOCAL_REHEARSAL`；没有保存过后端且不设置语音后端时使用豆包。

启动前，在插件设置中把 `distillModel` 设为现有的 `provider/model`，例如本机 GLM 路由 `glm-coding-plan/glm-5.3-flash`，并在 Harness 会话中选择同一模型。这样需要提炼记忆时也会使用该路由。控制台中打开直播并用模拟观众发送消息，舞台地址可在本机浏览器打开；结束时点击下播。不开 B 站、无需 OBS 或 B 站 Cookie。模拟事件和主播回复仍会调用所选模型并消耗其额度。

也可将 `DSH_LIVESTREAM_TTS_BACKEND` 设为 `yovoice`，并在 Harness 进程环境中提供 `YOVOICE_URL` 和 `YOVOICE_API_TOKEN`。此后端使用 yovoice 的任务接口，默认选择 `voxcpm2-q8` 和中文女声描述；可分别通过 `DSH_LIVESTREAM_YOVOICE_MODEL`、`DSH_LIVESTREAM_YOVOICE_VOICE` 设置尚未保存字段的初始值。它将任务串行提交，取消时请求服务端取消并等待终态，音频转成 MP3 后按时长估算字幕；不会自动切换到其他语音服务。如果无法确认被取消任务的终态，插件会停止提交后续 yovoice 任务；先检查该任务和共享服务状态，再重启 Harness。模型冷启动可能较慢，服务闲置后会再次冷启动。


<a id="LIVE-QUERY-WEATHER"></a>
<a id="LIVE-QUERY-SEARCH"></a>
<a id="LIVE-QUERY-CONTROL"></a>
### 天气与公开资料

主人在「直播 → 设置 → Agent 工具」中分别启用天气查询和公开资料搜索，两项首次均关闭。查询沿用已有 `GLM_CODING_PLAN_API_KEY` 的启用校验，公开资料搜索使用该凭据；天气来源请求不发送此凭据或身份。它与模型共用，修改也会影响模型。启动新的直播会话后，可在「跟她说话」中询问“北京天气如何”或“OBS Studio 许可证是什么”；有明确日期时可写“北京 2026-11-12 天气预报”。控制台显示查询状态、可核对的来源与检索时间；资料不足、服务失败或来源时间未知时不会当作已确认的天气事实。要撤销本次查询尚未播放的回复，在查询区点击「停止查询回复」；会话的「停止生成」只作用于正在生成的轮次。舞台预览静音，旧舞台需要显式刷新；控制台提示“舞台已连接”仅表示兼容连接，不表示音频已播放。

配置、来源限制、离线验收入口和未验证范围见 [天气与资料查询说明](examples/macos-yovoice/README.md#天气与公开资料查询)。当前天气使用区域内站点观测，指定日期使用预报；站点覆盖不足时返回资料不足。查询会使用联网服务及其额度；已在隔离环境验证正式抖音预设的真实天气/公开搜索工具调用与 GLM 续答，当前候选尚未部署，实际舞台和正式观众端播放仍待验收。

<a id="LIVE-SESSION-CONTEXT"></a>
<a id="LIVE-SKILL-LOAD"></a>
<a id="LIVE-MATERIAL-READ"></a>
### 新直播会话：工作目录、Skill 与资料

主人在「直播 → 设置 → 会话环境」保存工作目录、显式 Skill 来源和资料根；保存成功后，下一次在控制台新建的直播会话使用该配置，正在播的会话不变。Skill 只从显式来源加载 Markdown（同名异源冲突会被拒绝；每个启用的来源必须实际发现有效声明，空容器不能保存），正文在该会话内冻结，同一轮内同名 Skill 只注入一次完整正文；资料只能按快照内的资料根只读读取，越界、绝对路径和符号链接一律拒绝且零内容返回。活动会话跟随真实开播状态，下播后显示无活动。Skill 不获得脚本执行、依赖安装或文件写入能力。清空、关闭或删除条目也只影响之后的新会话。配置细节、失效恢复与支持范围见 [新直播会话说明](examples/macos-yovoice/README.md#新直播会话)。

<a id="LIVE-REGISTRATION-FORM"></a>
### 原问卷登记

访客可使用主人提供的原分享问卷登记。提交结果未知时保留原提交关联证据，先核实再处理；原分享链接本身不证明登记已保存。自动问卷链接回复及其真实使用路径仍待单独交付和验证。

**公开 Alpha 构建**：不包含任何报名/登记入口，也不支持自定义链接；「登记问询固定链接回复」在公开版不可用，设置页会明确显示不可用状态，不会自动回复报名问询，也不会发送空文案或示例、占位链接。固定入口仅存在于维护者的内部部署，不随公开源码或安装件分发。
<a id="LIVE-VOICE-EDIT"></a>
<a id="LIVE-VOICE-PREVIEW"></a>
<a id="LIVE-VOICE-BACKEND"></a>
### 声音设置与试听

主人在 Harness 侧栏打开「直播 → 设置 → 语音服务」，选择 yovoice、Mac 本地语音或豆包，编辑对应音色后点「保存声音」。保存成功后新语音立即使用新设置，不需要重启；已在生成或播放的语音继续使用原设置。可先填写短句点「试听」，只在当前浏览器播放，不发到舞台，也不需要开播；修改设置、取消试听或关闭设置会停止并清理试听。

首次缺少保存值时使用启动环境变量作为默认；保存后每个已保存字段优先。yovoice 地址和 token 仍由启动环境提供，Mac 音色须事先在系统安装；豆包密钥通过现有 DSH 凭据服务或环境变量提供，不写入声音设置。保存成功不等于服务可用：试听失败时检查所选模型、服务和对应凭据。具体步骤、范围和取消恢复见 [声音操作说明](examples/macos-yovoice/README.md#声音设置与试听)。

可复用的 Harness、GLM 和 yovoice 配置模板及启动说明见 [Mac 本地语音示例](examples/macos-yovoice/README.md)，已完成的检查及实测范围见 [验证记录](examples/macos-yovoice/VALIDATION.md)。

<a id="LIVE-PUBLIC-CHAT"></a>
### 抖音公屏文字（可选）

Harness 主人在「直播」→「设置」→「公屏文字」保存开关和手动草稿；保存不会连接发送账号或授权。核对固定主体与房间后，依次维护发送材料、核查资格、明确授权，才能提交一条普通文字。Agent 回复、进场欢迎和礼物感谢分别开启，默认均关闭。结果未知时按原请求核对，不能换 ID 重发。部署前提、参数、操作和限制见 [抖音公屏文字说明](examples/douyin/README.md#公屏文字发送)，普通账号单条试用见 [Mac 操作说明](examples/macos-yovoice/README.md#抖音公屏文字)；Mac 启动环境的导航见 [Mac 示例](examples/macos-yovoice/README.md#抖音公屏文字)。

#### US-DY-REGISTRATION-01 登记问询固定链接回复（默认关闭，对应 REQ-004）

> **公开 Alpha 构建：本能力不可用。** 公开版固定策略不含入口（`shareUrl` 为空）：
> 发送账号 helper 以 fail-closed 方式拒绝加载登记策略，不广播登记摘要；设置页
> 明确显示「本构建不可用」，没有登记开关或授权入口。以下说明描述具备固定入口的
> 部署（仅维护者内部环境）的行为契约。

当前观众明确询问报名/登记入口时，对这一原事件自动回复一次固定文案「报名/登记请自愿填写：<唯一固定问卷链接>」；同一房间每次开始发送后冷却 60 秒，冷却内、忙或限流时直接跳过，不排队补发。回复内容固定：不能由模型、观众输入或任意参数改写链接或文案。该能力默认关闭；保存配置不登录、不联网、不授权，配置或入口变化会使旧资格与授权失效。启用前提是按产品验收（REQ-004 AC-01）在现场核实目标公屏完整展示且独立观众可打开链接，之后由主人重新核查账号、房间并显式授权（单条试用至多 1 条；持续响应另需明确授权）。软件仅交付到离线可验证状态，现场可用性未验证。配置、授权与状态说明见 [抖音公屏文字说明](examples/douyin/README.md#公屏文字发送)。

## 维护文档

- [Agent 仓库入口](AGENTS.md)
- [架构与组件职责](docs/architecture.md)
- [开发与验证指引](docs/development.md)
