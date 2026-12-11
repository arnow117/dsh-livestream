# 安装 Alpha（GitHub Pre-release）

目标 Harness 工作区：一个含 `node_modules/.bin/dsh`（npm 包 `@deepseek-ai/dsh`）
与 `.dsh/` 数据根的目录。**请使用独立、已停止的 Harness 工作区安装本版**；
不要对正在运行的工作台原地安装。

## 0. 下载并验哈希

在 [GitHub Releases](https://github.com/arnow117/dsh-livestream/releases) 选择所需的 Alpha 版本，将该版本的安装归档、`release.json`、`RELEASE-NOTES.md` 和 `SHA256SUMS` 下载到同一目录。

```sh
shasum -a 256 -c SHA256SUMS        # 或单独核对发布说明里的 archiveSha256
```

哈希不符时停止：不要安装来历不明的归档。

## 1. 安装

```sh
: "${HARNESS_ROOT:?请先设置独立 Harness 工作区的绝对路径}"
release_dir=$(mktemp -d)
tar -xzf <releaseId>.tar.gz -C "$release_dir" || exit 1
node "$release_dir/install.mjs" --harness-root "$HARNESS_ROOT" --profile web \
  --cache-dir "$HARNESS_ROOT/.alpha-cache"
```

保留解包目录以便使用同一安装器回退。成功回执形如
`{"installed":true,"harnessLinked":true,"identity":"…"}`；回执里的 `identity`
应等于 `release.json` 的 `installIdentity`。

安装器自带：逐件摘要校验、安装锁、工作台台账未决检查、崩溃恢复、
`current`/`previous` 原子换链。已有同身份版本时只做校验，不重复落盘。

### 宿主依赖绑定（环境绑定）

正式安装是复制安装：安装件落到版本目录后没有包管理器补依赖，宿主提供的包
就再也解析不到——直播预设挂着的 agent 入口因此起不来。安装器按宿主自己的
解析位置，把宿主正在用的那一份挂进版本目录：

```
<版本目录>/node_modules/@deepseek-ai/dsh-tools → 宿主依赖树里那一份的 realpath
```

- 挂的是宿主进程真正加载的那一份（同一 ESM 实例），不是另抄一份。
- 绑定是**环境**，不在 `.contents-manifest.json` 的内容清单里；逐件核对看
  版本目录下的 `.host-peers.json`（记明依赖名、声明范围、实际版本与来源）。
- 每个版本目录各挂各的：上一版与回退后的版本互不覆盖，安装失败也不改动
  活动版本的环境。已经是同一实例时不重写，同版重装不产生新的符号链接。
- 判定口径：按宿主真实解析位置取最近的一份，多个入口指向同一 realpath 算
  同一份实例；版本范围按标准 semver 判定，预发布版本（如 `0.2.2-rc.1`）按
  npm 规则单独处理。

以下情况安装器会明确失败且不激活候选（此时 `current` 保持原版本）：

| 提示 | 含义 |
|---|---|
| `宿主没有提供插件声明的依赖 <名>（<范围>）` | 宿主的依赖树里没有这个包 |
| `宿主提供的 <名>@<版本> 不满足插件声明的 <范围>` | 宿主那份的版本与插件声明不一致（含预发布版本） |
| `宿主依赖树里有多个 <名>（<范围>）的不同实例` | 有两份不同实例同时落在声明范围内，无法确定宿主用的是哪一份 |
| `宿主依赖挂载点已有非本安装器创建的内容` | 挂载点上有人放的内容；安装器不删除，请人工核对 |

### profile 插件入口（声明、实际链接与恢复）

profile 用 `link:` 依赖登记插件，声明的稳定入口是 `workbench/current/plugin`；
安装器同时核对声明和磁盘上的实际链接：

正常添加方式是 `dsh plugin --profile <profile> add link:<Harness根>/workbench/current/plugin`；
依赖声明保留这个稳定路径。实际链接应解析到同一入口；安装器恢复入口时使用相对文本 `../../../../workbench/current/plugin`。

| 声明 | 磁盘实际链接 | 处理 |
|---|---|---|
| 稳定入口 `workbench/current/plugin` | 同一入口 | 通过，不改 |
| 稳定入口 | 当前受管版本 `workbench/versions/<安装身份>/plugin` | 受管版本身份核对通过后**恢复成稳定入口** |
| 稳定入口 | 旧版本 / 未知路径 / 工作台外路径 | 拒绝：`profile 实际插件链接归属不匹配`，保留原配置 |
| 旧格式 `workbench/plugin` | 同一入口 | 按旧格式契约处理，行为不变 |

第二行是已观察到的历史 profile 形态：实际链接固化为当时的版本路径，
链接不再跟着 `current` 走，升级换链之后 profile 仍加载旧版本。恢复用安装器自己的
原子换链（临时链接 + rename），写出的相对文本指向依赖声明的稳定入口
（`../../../../workbench/current/plugin`），
之后的换链由 profile 跟着走。恢复在安装锁与工作台台账未决检查及当前版本完整校验之后、换链之前发生；
若后续步骤失败，入口可能已恢复但版本尚未切换，可在排除失败原因后重试。入口已经稳定时不会再次改写该链接。

装完核对：

```sh
readlink "<Harness根>/.dsh/profiles/<profile>/node_modules/dsh-livestream"
# 由安装器恢复的入口应为 ../../../../workbench/current/plugin；已有稳定入口也可能使用绝对路径
readlink "<Harness根>/workbench/current"
# 应为 versions/<当前安装身份>
```

### 安装器与归档的关系

安装器随归档分发并受内容清单校验。安装前核对归档 SHA-256 和安装身份；
版本切换后按上面的命令读回 profile 与 current。出现失败时按 [ROLLBACK.md](ROLLBACK.md) 恢复。

## 2. 前提

| 项 | 要求 |
|---|---|
| macOS arm64 (Apple Silicon) | 引擎为 Metal 构建 |
| Node ≥ 22 | 运行安装器与宿主 |
| ffmpeg/ffprobe | `/opt/homebrew/bin/`，或 `DSH_WORKBENCH_FFMPEG`/`DSH_WORKBENCH_FFPROBE` 覆盖 |
| 无缓存时网络 | dl.google.com（Chrome 157.0.8103.79）+ huggingface.co（voxcpm2-q8 模型，约 2.8 GB） |

Chrome 与语音模型按归档内 `assets.json` 钉住的 URL 下载并做 SHA-256 校验；
已有核对过的缓存可用 `--cache-dir` 复用（详见 [ARCHIVE.md](ARCHIVE.md)）。
私有数据（语音模型库、工作台数据）保留在版本目录之外，重装不覆盖。

## 3. 安装后验证

```sh
cd <仓库检出>/release/pipeline
node smoke-cold.mjs --archive <releaseId>.tar.gz \
  --harness-root "$HARNESS_ROOT" --expect-identity <release.json 的 installIdentity> \
  [--allow-reseed]   # 仅限自有冷试根
```

期望 JSON：`servedStageSha256 == stageSha256`（舞台字节与归档一致）、
`unauthorizedStatus == 401`、`hostExit == 0`、`ownedListenersReleased == true`。
冒烟通过后即可打开工作台使用；失败时按 [ROLLBACK.md](ROLLBACK.md) 回退。

## 4. 本版边界

- 语音模型与 Chrome 首次下载体积较大；离线环境请先准备缓存目录。
- 报名（登记问询固定链接回复）在公开 Alpha 构建中不可用：本构建未内置固定
  报名入口，也不支持自定义链接，不会自动回复报名问询（具备固定入口的部署为
  维护者内部环境）。背景见仓库 README 的「原问卷登记」与 examples/douyin 说明。
- 发现问题按 [FEEDBACK.md](FEEDBACK.md) 提交 Issue。
