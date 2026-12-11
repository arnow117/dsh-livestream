# dsh-livestream — Alpha Pre-release（2026-11-29，alpha-20261129-1197d218）

公开 Alpha 准备版（第二轮）。安装件与说明随本仓库的 GitHub Pre-release
（tag `alpha-20261129-r2`）分发。本版取代同日更早的未发布本地准备轮：那一轮的
公开源码历史与安装归档内嵌了登记固定入口的真实分享链接，发布前逐文件核验发现
后，公开历史已整体重写、归档已从修订后源码干净重建；旧 tag 与归档从未向远端
推送，且已不再使用。

- 源码：<https://github.com/arnow117/dsh-livestream/tree/alpha-20261129-r2>（分支
  `release/alpha-public`）
- 发布记录：[releases/alpha-20261129-1197d218.json](releases/alpha-20261129-1197d218.json)

## 附件与哈希

| 文件 | SHA-256 |
|---|---|
| `alpha-20261129-1197d218.tar.gz`（归档，4941 成员） | `45da4eed009ff7d3464a3049e3c4f405db07adc80edb431219a3e99c36545eea` |
| 安装身份（归档内 contents-manifest 的 SHA-256） | `a5ec704770d8f86a6b0c09f1877a54d5adfa045236a71f2630fa6c0da7b27e60` |

下载后先核对归档 SHA-256，安装器再逐件校验安装身份。当前无代码签名；
`SHA256SUMS` 与本页哈希同源（发布记录为准）。

## 这是什么

DeepSeek Harness 的直播插件安装件：抖音直播工作台（运营管理、舞台、公屏）、
本地语音（yovoice + audio.cpp + VoxCPM2）、浏览器采集（DyHub 闭包）、
本地试播素材与骨骼/视频舞台。归档内容、各组件实际来源、随包/外置与许可见
[ARCHIVE.md](ARCHIVE.md)；角色素材 `dafeiyu`（大肥鱼）按 CC BY-NC-SA 4.0
单独许可随包保留署名。

## 安装（摘要）

前提：macOS arm64、Node ≥ 20、ffmpeg/ffprobe（Homebrew）、含
`@deepseek-ai/dsh` 的独立 Harness 工作区。完整步骤见 [INSTALL.md](INSTALL.md)。

```sh
shasum -a 256 alpha-20261129-1197d218.tar.gz   # 核对上行哈希
release_dir=$(mktemp -d) && tar -xzf alpha-20261129-1197d218.tar.gz -C "$release_dir"
node "$release_dir/install.mjs" --harness-root "$HARNESS_ROOT" --profile web \
  --cache-dir "$HARNESS_ROOT/.alpha-cache"
```

安装回执 `identity` 应等于上表安装身份。失败与回退见
[ROLLBACK.md](ROLLBACK.md)；冷冒烟验证见 [INSTALL.md](INSTALL.md) 第 3 节。

## 本版边界与已知限制

- 报名（登记问询固定链接回复）在**公开构建中不可用**：本构建未内置任何报名
  入口，也不支持自定义链接；发送账号 helper 按 fail-closed 拒绝加载登记策略，
  不会广播登记摘要、不会自动回复报名问询，也不会发送空文案或示例、占位链接。
  设置页明确显示不可用状态。具备固定入口的部署仅存在于维护者内部环境，
  其入口值不出现在公开源码、历史或安装件中。背景见 README「原问卷登记」与
  examples/douyin 说明。
- 语音模型与 Chrome 首次安装需联网下载（URL 与 SHA-256 由归档内
  `assets.json` 钉定）；离线环境请先准备缓存。
- 重建可复现安装身份但不承诺归档字节一致（esbuild 哈希盐含构建输出绝对
  路径）；完整性与晋级以发布归档的两级哈希为准。
- 仅限内部使用的角色包不随本公开版分发（默认主题与角色为 dafeiyu +
  「海边小屋」）。

## 冷装验收（发布前已执行）

1. `verify-package`：安装身份、归档 SHA、成员黑名单、归档与插件根逐件一致
   （`pluginRootMatched: true`）。
2. 独立冷试根（全新 Harness 工作区，`@deepseek-ai/dsh 0.2.2-rc.1`）安装：
   安装器回执 `identity` 与本记录一致；语音运行时（audio.cpp v0.9.1 Metal）
   就绪。
3. 冷沙箱冒烟：随机端口启动宿主，所服舞台字节与归档一致、无凭据舞台 401、
   宿主优雅退出 0、监听全部释放。
4. 私有值命中数核查为 0：对公开分支全部 3 个提交、修订后工作树、新归档
   解压流与冷装产物，分别以内部真实分享链接全文、其域名、其分享标识、内部
   角色包名与工作站路径作为检索项计数，全部为 0。
5. 公开快照回归差分：与修订前同一基线的全量单测差分为零（43 个失败均为
   两侧共同的环境性既有失败）；登记相关单测按公开默认（无入口）全部通过；
   Go helper 测试套件全部通过。
6. 公开默认面：角色仅 dafeiyu、模板仅 default/deepsea/sunset（源码与归档
   均无内部角色包引用）；公开设置页无报名开关或授权入口。

## 反馈

GitHub Issues（模板见 [.github/ISSUE_TEMPLATE](../../.github/ISSUE_TEMPLATE/alpha-feedback.yml)），
格式与收口约定见 [FEEDBACK.md](FEEDBACK.md)。
