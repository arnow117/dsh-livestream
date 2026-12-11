# dsh-livestream Alpha：双平台本地彩排点播

本版为 macOS Apple Silicon 的公开 Alpha。抖音和 B 站两种本地彩排都可以开启 B 站公开视频点播；上一个 Alpha 继续保留。

- 标签：`alpha-20261130-feat022`；源码：`064b92b45f2ec16aa81cf94363c34092df91d688`
- 归档：`alpha-20261130-064b92b.tar.gz`；SHA-256：`5f82380d9b2a95e64927d272d7451cd464c5cd569a536cd2ea90c577734b250c`
- 安装身份：`083ef99f0b9da5c0e2b7f96b9fb39f7a3dc61956c1f21cd7ee5766444e25fee0`

## 安装

需要 macOS arm64、Node 20 或更新版、ffmpeg/ffprobe，以及含 `@deepseek-ai/dsh` 的独立、已停止的 Harness 工作区。首次安装可能下载 Chrome 和约 2.8 GB 的语音模型；也可使用已校验的缓存。下载本 Release 的归档、`release.json` 和 `SHA256SUMS` 到同一目录，再执行：

```sh
shasum -a 256 -c SHA256SUMS
: "${HARNESS_ROOT:?请设置独立 Harness 工作区的绝对路径}"
release_dir=$(mktemp -d)
tar -xzf alpha-20261130-064b92b.tar.gz -C "$release_dir"
node "$release_dir/install.mjs" --harness-root "$HARNESS_ROOT" --profile web \
  --cache-dir "$HARNESS_ROOT/.alpha-cache"
```

安装回执应显示 `installed: true`、`harnessLinked: true`，且 `identity` 等于上面的安装身份。保留解包目录与旧版归档。完整说明见[安装指南](https://github.com/arnow117/dsh-livestream/blob/alpha-20261130-feat022/release/pipeline/INSTALL.md)；其中旧标签以本页标签为准。

## 使用本地彩排点播

1. 在启动 Harness 的进程环境中设置 `DSH_LIVESTREAM_LOCAL_REHEARSAL=1`。若用系统语音，另设 `DSH_LIVESTREAM_TTS_BACKEND=macos`，并准备可用的 ffmpeg/ffprobe。
2. 配置可用模型，在 DSH「直播」选择抖音或 B 站本地彩排预设。未开播时在「直播 → 设置 → Agent 工具」开启「B 站视频点播」；默认关闭，播中不可修改。
3. 开始彩排，打开控制台提供的本地独立舞台地址；用「模拟观众」提出点播请求。可用关键词搜索，或提供公开视频的 BV、av 号或链接；搜索无结果或暂不可用时可直接提供视频号或链接。结束时点击下播。

点播匿名只读访问 B 站公开内容，不使用开播账号。模拟观众与主播回复仍会调用配置的模型。彩排不推流、不发送公屏或私信。正式 B 站场沿用原有账号及视频权限；正式抖音场不提供本彩排匿名点播，公屏发送需单独配置和授权。公开构建的报名固定链接回复不可用。

## 验证范围

此提交独立验收：全量 1,000 项通过、8 项既有真实录制用例跳过；两种彩排的点播、关闭开关、故障提示、换场和分 P 使用受控夹具验证。另以一个真实公开 BV 的匿名 API 和 CDN 验证独立舞台开始播放与进度推进。正式场输入、账号、外发接收端等使用合成夹具；这些结果不代表真实直播间或真人观众验证。

本归档已在独立 Harness 根冷装，逐件验证安装身份；随机端口沙箱冒烟确认所服务的舞台脚本与归档一致、未授权请求返回 401，宿主正常退出且监听释放。反馈窗口和真实房间互动仍待观察。

## 回退与反馈

停止工作台后，在原 Harness 工作区用安装时解包的安装器执行：

```sh
node "$release_dir/install.mjs" --harness-root "$HARNESS_ROOT" --profile web --rollback
```

回退前确认存在可验证的 previous 版本；首次安装没有 previous 时不能用该命令回退。回退只切换安装版本，不恢复已变更的业务数据。安装前备份工作台及 `.dsh` 数据。详见[回退说明](https://github.com/arnow117/dsh-livestream/blob/alpha-20261130-feat022/release/pipeline/ROLLBACK.md)。

请在 [GitHub Issues](https://github.com/arnow117/dsh-livestream/issues/new/choose) 反馈，附 `alpha-20261130-064b92b`、安装身份前 8 位 `083ef99f`、复现步骤与环境；提交前移除凭据和个人信息。
