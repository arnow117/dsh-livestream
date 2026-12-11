# Alpha 发布流水线

面向 dsh-livestream 工作台安装件的最小发布编排：复用仓库正式打包器
`packages/dsh-livestream/release/workbench/package.mjs` 与安装/回退器
`release/workbench/install.mjs`，只补齐渠道治理、追溯登记与验证入口。
打包与安装的实质逻辑不在本目录重复实现。

## 渠道与分发

- `alpha` 渠道以 **公开 GitHub Pre-release** 分发（本仓库，tag `alpha-20261211-feat026`）：
  归档 + `SHA256SUMS` + `release.json` + 发布说明。任何人可下载，安装前提见
  [INSTALL.md](INSTALL.md)。
- `stable` 渠道沿用同一份归档字节换渠道登记（见 [CHANNEL.md](CHANNEL.md)）。

## 两级追溯

| 层 | 值 | 含义 |
|---|---|---|
| `archiveSha256` | 归档文件的 SHA256 | 标识交付的字节流；渠道交付与分发核对用它 |
| `installIdentity` | 归档内 `contents-manifest.json` 的 SHA256 | 安装内容身份，等于 Harness 里 `workbench/versions/<id>` 的目录名 |

tar 归档包含成员时间戳；esbuild 的 chunk 哈希名还混入构建输出目录的绝对路径
（实测：同 cwd 同 out 路径重建逐字节一致；out 路径不同则仅 chunk 哈希名不同、
语义等价但 `installIdentity` 不同）。因此重建只在同一构建根复现同一身份，
**渠道完整性与晋级永远以原始归档文件的两级哈希为准**，重建只作功能回归
（见 CHANNEL.md 与 promote.mjs）。

## 子命令

| 命令 | 作用 | 关键输入 |
|---|---|---|
| `run-release.mjs verify-source` | 校验源码提交、ref 指纹、工作树洁净度 | 仓库内路径 + 完整 SHA |
| `run-release.mjs build` | `DSH_LIVESTREAM_BUILD_OUT` 隔离构建并组装插件根，可对照逐件摘要 | 干净源码检出（含 node_modules） |
| `run-release.mjs package` | 调用正式打包器出 `candidate.tar.gz`，登记两级哈希 | 插件根 + 打包输入根（assets.json 所列） |
| `run-release.mjs verify-package` | 安装身份、归档 SHA、成员黑名单、与插件根逐件比对 | 归档 + 期望身份 |
| `run-release.mjs deliver` | 组装不可变渠道交付目录（归档 + SHA256SUMS + release.json + feedback/） | 记录 + 归档 |
| `run-release.mjs install` | 解包并调用正式安装器，核对回执身份 | 归档 + Harness 根 + 缓存/固定资产 |
| `run-release.mjs ledger-check` | 校验 `releases/*.json` 台账（CI 与本地共用） | 仓库 |
| `smoke-cold.mjs` | 冷隔离冒烟：随机端口 + 沙箱启动宿主，核对舞台字节与 401 | 已安装同身份的 Harness 根 |
| `promote.mjs` | 渠道晋级守卫：同字节 + 门槛全过 + 显式确认 | alpha 交付记录 |

所有产物路径由参数指定。约定在仓库工作树之外运行，产物不落进业务脏树。

## 发布与审计边界

**公开发布的内容**（tag `alpha-20261211-feat026` 与对应 GitHub Pre-release）：

- 发布分支上的全部源码与文档：公开快照提交 + 发布编排。快照已剔除内部工作
  上下文（`.sdlc-v1/`、验证证据记录、机器人现场脚本）与仅限内部使用、不随插件再分发的角色包
  （公开版不随包、不出现在源码与历史里）。
- 安装归档：成员全部来自本仓库自身构建或允许再分发的官方组件
  （清单、来源与许可见 [ARCHIVE.md](ARCHIVE.md) 与归档内 `assets.json`），
  并经成员黑名单扫描（`.dsh`、现场目录、凭据类文件名一律拒绝）。

**不公开发布的内容**：

- 打包输入根（collector 闭包、yovoice 解包、engine 归档）的本地构建环境；
  归档使用者按 `assets.json` 的公开上游 URL 与摘要自行核对或下载。
- 任何私有运行数据（`.dsh`、owner/field 目录、房间与账号数据）、工作站路径
  与内部证据文件；这些同时被归档成员黑名单拒绝。
- 私有开发历史：发布分支从公开基线（origin/main）重新开始，未审计的私有
  提交不出现在公开分支祖先里。

CI（[release-alpha.yml](../../.github/workflows/release-alpha.yml)）只做只读
检查：台账校验、源码构建冒烟（产物在本 job 内丢弃），以及手动触发的发布归档
下载回读校验。CI 不产出、不上传任何安装件工件。

## 本地自查（不依赖打包输入）

```sh
node release/pipeline/run-release.mjs verify-source --repo <仓库> --commit <源码SHA> \
  --ref refs/tags/alpha-20261211-feat026
node release/pipeline/run-release.mjs ledger-check --repo <仓库>
```

完整安装、验证与回退见 [INSTALL.md](INSTALL.md)、[ROLLBACK.md](ROLLBACK.md)；
归档内容与外部依赖见 [ARCHIVE.md](ARCHIVE.md)；反馈渠道见 [FEEDBACK.md](FEEDBACK.md)。
