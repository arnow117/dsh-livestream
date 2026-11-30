# dsh-livestream

DeepSeek Harness 的直播插件，提供直播控制台和舞台资源。实际直播、问卷提交与外部发送是否可用，需要在目标宿主和相应平台分别核验；本包本身不证明这些流程已完成。

在已安装并启用插件的 DSH 界面，从侧边栏打开「直播」。会话 Skill、资料根、天气和公屏等操作及其前提见 [根 README](../../README.md) 和 [操作说明](../../examples/macos-yovoice/README.md)。

本机彩排（`DSH_LIVESTREAM_LOCAL_REHEARSAL=1`）里，可在「直播 → 设置 → Agent 工具」开启「B 站视频点播」（默认关闭，只在未开播时可改）。开启后本场主播可以用 `search_videos` 匿名搜索、`play_video` 播放、`stop_video` 停止 B 站公开视频，画面在独立舞台播放；匿名搜索可能没有结果或暂不可用，那时请观众直接给 BV 号、av 号或视频链接。该能力只读访问公开内容，不使用开播账号，也不提供公屏发送、私信等账号操作；正式 B 站与抖音直播场次不受影响。

代码许可见 [LICENSE](LICENSE)；素材和内置组件的单独许可证与声明随包保留。
