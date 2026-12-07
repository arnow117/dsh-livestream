# 安装 Alpha（GitHub Pre-release）

目标 Harness 工作区：一个含 `node_modules/.bin/dsh`（npm 包 `@deepseek-ai/dsh`）
与 `.dsh/` 数据根的目录。**请使用独立、已停止的 Harness 工作区安装本版**；
不要对正在运行的工作台原地安装。

## 0. 下载并验哈希

从本仓库的 GitHub Pre-release（tag `alpha-20261129-r2`）下载 `<releaseId>.tar.gz` 与
`SHA256SUMS`：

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

## 2. 前提

| 项 | 要求 |
|---|---|
| macOS arm64 (Apple Silicon) | 引擎为 Metal 构建 |
| Node ≥ 20 | 运行安装器与宿主 |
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
