# 渠道模型：Alpha → 正式

## 渠道定义

| 渠道 | 含义 | 交付形式 |
|---|---|---|
| `alpha` | 公开试用，收反馈用 | 本仓库 GitHub Pre-release（tag `alpha-20261129-r2`）：归档 + `SHA256SUMS` + `release.json` + 发布说明 |
| `stable` | 正式版 | 与 alpha 完全相同的归档字节，换渠道登记 |

渠道不是代码分支，也不改插件字节：`stable` 记录的 `archiveSha256` 与
`installIdentity` 必须与来源 alpha 逐项相等（promote.mjs 强制）。

## 晋级流程（人工执行）

1. 反馈收口：GitHub Issues 上 alpha 反馈全部处置或登记为后续项（模板见
   [FEEDBACK.md](FEEDBACK.md)）。
2. 补齐台账 `promotion.gates` 中仍为 `pending` 的门槛（首版为 `feedback-window`
   与 `field-evidence`），逐项附可公开的证据路径并把状态改为 `passed`。
3. dry-run 核对：

   ```sh
   node release/pipeline/promote.mjs --alpha-record <alpha 交付>/release.json \
     --alpha-archive <alpha 交付>/<releaseId>.tar.gz --stable-out <新目录>
   ```

4. 确认晋级（同字节复制 + 渠道登记，不安装、不重启宿主）：

   ```sh
   node release/pipeline/promote.mjs … --execute --confirm <releaseId>
   ```

5. 在台账新增对应 `stable-*.json` 记录（promote --execute 已生成正式交付目录，
   把其中 release.json 复制进 `releases/` 并跑 `ledger-check`）；stable 渠道以
   正式 GitHub Release（非 prerelease）发布同一归档。
6. 部署动作永远人工触发，按 [INSTALL.md](INSTALL.md) 执行。

## 失败与回归

- 晋级前发现任何门槛补不齐 → 保持 alpha，按反馈修复后另发新 alpha（新提交、
  新归档、新台账记录；旧 alpha 原样保留）。
- 安装后冒烟失败 → 立即 `install.mjs --rollback`（由安装器校验 `previous`
  版本身份后原子换链）；本版候选保留在 `versions/` 下待查（见
  [ROLLBACK.md](ROLLBACK.md)）。
- 回退仍失败 → 使用安装前快照备份恢复，宿主回到回退版。
- 台账 `previousStableIdentity` 记录当前可回退版；每次成功安装后该值应更新为
  新的 previous。

## 反馈回路

公开用户按 [FEEDBACK.md](FEEDBACK.md) 在 GitHub Issues 提交；维护者可另用
交付目录内 `feedback/inbox/` 离线整理后转入 Issue。收口动作：逐条定性
（缺陷/期望/疑问）→ 缺陷走正常实现流程修复 → 在新 alpha 或晋级正式时附
处置记录。
