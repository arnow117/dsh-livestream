# 安装归档：内容、来源与许可

`<releaseId>.tar.gz` 是随 GitHub Pre-release 分发的安装件。本文列出它的全部
成员类别、每项的实际来源、随包/外置属性与许可条款；机器可读口径见归档内
`assets.json`（含每个外置组件的 URL、SHA-256 与字节数）。

## 随包成员

| 成员 | 实际来源 | 许可 |
|---|---|---|
| `plugin/` | 本仓库源码在干净检出上的构建产物（lib、assets、stage） | 仓库 LICENSE（MIT；角色素材单独许可见下） |
| `vendor/collector/` | DyHub 0.3.1（commit `3a79c57d85…`）浏览器运行闭包的构建副本；打包器静态校验闭包不含 AGPL 签名材料（`third_party/douyin-sign`） | MIT（随包附 `vendor/collector/LICENSE`） |
| `vendor/yovoice/` | 官方 yovoice CLI v0.3.1 发行解包目录 | 见随包 `vendor/yovoice/LICENSE` 与 `THIRD_PARTY_NOTICES.md` |
| `vendor/yovoice/…ffmpeg-source.tar.gz` | yovoice 官方 Release 附带的对应 FFmpeg 源码归档（URL 与 SHA-256 见 `assets.json`） | FFmpeg 许可（随包附 `FFmpeg-LICENSE.txt`） |
| `engine/audio-v0.9.1-bin-macos-arm64-metal.tar.gz` | audio.cpp 官方 v0.9.1 GitHub Release 的 macOS arm64 Metal 构建 | Apache-2.0 |
| `install.mjs`、`assets.json`、`contents-manifest.json`、`NOTICE.md` | 本仓库与打包器生成 | 仓库 LICENSE |

**角色素材许可**：随包唯一的角色包 `dafeiyu`（大肥鱼）按
[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans)
单独许可（署名、非商业、相同方式共享），仓库 MIT 许可不覆盖它；署名与来源
见 `plugin/assets/characters/dafeiyu/LICENSE.md`。仅限内部使用的角色包
（不随插件再分发）不随包分发。

## 外置依赖（不随包，安装时按需获取或复用本地缓存）

| 组件 | 获取方式 | 条款 |
|---|---|---|
| Google Chrome 157.0.8103.79 | `assets.json` 钉住的官方 dl.google.com DMG（SHA-256 固定），或本地缓存 | 随官方分发包 |
| voxcpm2-q8 语音模型 | HuggingFace `audio-cpp/audio.cpp-gguf` 钉定版本（SHA-256 固定），或本地缓存 | VoxCPM2 代码 Apache-2.0；模型权重按来源仓库条款使用 |
| ffmpeg / ffprobe | 目标机 Homebrew（`/opt/homebrew/bin/`），或 `DSH_WORKBENCH_FFMPEG`/`DSH_WORKBENCH_FFPROBE` 指定 | 按发行版二进制的 GPL/LGPL 条款 |

外置依赖一律带 SHA-256 校验；已核对过的缓存目录可用 `--assets-dir` /
`--cache-dir` 复用，无缓存且不可联网时安装器会明确报错而不是跳过校验。

## 仓库与归档的分工

- **仓库托管**：集成源码、打包/安装脚本、依赖锁定摘要（`assets.json`）、
  `pnpm-lock.yaml`、文档与发布台账。
- **归档承载**：本仓库构建产物 + 上述随包官方组件；内容身份为
  `contents-manifest.json` 的 SHA-256（安装身份），归档文件本身另有 SHA-256。
- **安装时获取**：上表外置依赖。

## 完整性与签名

发布说明与 `SHA256SUMS` 给出归档的两级哈希；下载后先核对
`archiveSha256`，安装器再逐件校验 `installIdentity`。当前没有代码签名
基础设施：真实性以 Release 附件 + 仓库台账记录为准；如需对抗发布渠道被篡改，
后续可加 minisign/SSH 签名步骤（尚未实现）。

## 不随包的内容（黑名单强制）

归档成员黑名单（`release/pipeline/lib.mjs`）在打包、校验、安装三处强制拒绝：
私有运行数据目录（`.dsh`、`live-cutover`）、现场宿主目录（`owner`、
`field-owner`、`field-backup`）、环境凭据文件（`.env*`）、凭据类 JSON/YAML/TXT、
私钥材料（`.pem/.p12/.pfx`）。任何一步发现即失败，不做静默剔除。

## 目标机前提

| 前提 | 说明 |
|---|---|
| macOS arm64 (Apple Silicon) | 引擎为 Metal 构建；安装器校验 Chrome arm64 |
| macOS 自带 `/usr/bin/lockf`、`codesign`、`hdiutil`、`tar` | 安装器依赖 |
| Node ≥ 20 | 运行安装器与宿主 |
| Harness 工作区 | 含 `node_modules/.bin/dsh`（`@deepseek-ai/dsh`）与 `.dsh/` 数据根，见 INSTALL.md |
| ffmpeg/ffprobe | `/opt/homebrew/bin/`，或环境变量覆盖 |
| 网络 | 无缓存时需访问 dl.google.com 与 huggingface.co；有缓存/已核对目录可离线 |
| 端口 | 宿主与舞台端口按部署配置；验证一律用随机端口 |
