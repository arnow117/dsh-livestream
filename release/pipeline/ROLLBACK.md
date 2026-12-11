# 回退 Alpha 安装

## 回退机制

安装器把版本落在 `<Harness根>/workbench/versions/<安装身份>/`，并用 `current`
/`previous` 原子换链。回退 = 校验 `previous` 版本身份后把 `current` 指回它；
安装、回退都不动版本目录之外的数据（settings、素材、运营资料、台账）。

回退同样要补齐宿主依赖绑定：绑定按**目标版本**自己在
`<版本目录>/plugin/package.json` 里的 `peerDependencies` 判定，装到目标版本
目录自己的 `node_modules/` 下。已知旧版的声明不完整（只写了一部分），所以
再按本次候选的声明补齐其余项；每一项的来源在回执的 `hostPeerBindings[].source`
里标明（`version` = 目标版本自己声明的，`current-installer` = 按本次候选补齐的），
不把本次候选的声明冒充成目标版本的。绑定完成后才换链。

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
readlink <Harness根>/.dsh/profiles/<profile>/node_modules/dsh-livestream
# 应指向 workbench/current/plugin（恢复后的相对路径为 ../../../../workbench/current/plugin）
```

## 失败回归口径

| 情形 | 动作 |
|---|---|
| 安装回执身份不符 / 冒烟失败 | `--rollback` 回到 previous；本版留在 `versions/` 待查 |
| 回退版本校验失败（previous 损坏） | 用安装前的快照备份恢复数据与链接；安装器的事务日志 `.publication-transition.json` 会在下次安装/回退时自动恢复 |
| 工作台台账有未决操作 | 安装器拒绝切换；先在控制台结束会话/服务，再重试 |
| 上次安装中断（候选未激活） | 暂存目录已由安装器清理，`current` 仍是原版本；直接重跑安装即可。只有换链写了一半时才会留下 `.publication-transition.json`，下次安装/回退会自动补完 |
| 冷试根上无 previous（首次安装） | 回退不适用；直接删除 `versions/<本版身份>` 目录并移除 `workbench/current` 链接即回到未安装状态 |

台账里的未决记录是**事实**，不是障碍物：安装器只会拒绝切换，不会替人清账。
需要核对时按原身份核对宿主里的真实证据（会话是否落成、服务是否真的停了），
确认后再由控制台把该条结算；直接改台账文件会让未决状态消失而事实还在。

首次安装前建议对 `<Harness根>/workbench` 与 `.dsh/` 做一次快照备份；回退只
恢复版本链，不重建已改动过的业务数据。
