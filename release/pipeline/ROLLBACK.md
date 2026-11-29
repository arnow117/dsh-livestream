# 回退 Alpha 安装

## 回退机制

安装器把版本落在 `<Harness根>/workbench/versions/<安装身份>/`，并用 `current`
/`previous` 原子换链。回退 = 校验 `previous` 版本身份后把 `current` 指回它；
安装、回退都不动版本目录之外的数据（settings、素材、运营资料、台账）。

## 回退命令（复用正式安装器）

```sh
# 用安装时的解包目录（或重新解包归档）里的 install.mjs：
node <解包目录>/install.mjs --harness-root <Harness 工作区根> --profile web --rollback
```

回退前后核对：

```sh
readlink <Harness根>/workbench/current      # 回退后应指向 previous 的 versions/<id>
shasum -a 256 <Harness根>/workbench/versions/<previous id>/.contents-manifest.json
# 应等于该版本的安装身份（版本身份未变）
```

## 失败回归口径

| 情形 | 动作 |
|---|---|
| 安装回执身份不符 / 冒烟失败 | `--rollback` 回到 previous；本版留在 `versions/` 待查 |
| 回退版本校验失败（previous 损坏） | 用安装前的快照备份恢复数据与链接；安装器的事务日志 `.publication-transition.json` 会在下次安装/回退时自动恢复 |
| 工作台台账有未决操作 | 安装器拒绝切换；先在控制台结束会话/服务，再重试 |
| 冷试根上无 previous（首次安装） | 回退不适用；直接删除 `versions/<本版身份>` 目录并移除 `workbench/current` 链接即回到未安装状态 |

首次安装前建议对 `<Harness根>/workbench` 与 `.dsh/` 做一次快照备份；回退只
恢复版本链，不重建已改动过的业务数据。
