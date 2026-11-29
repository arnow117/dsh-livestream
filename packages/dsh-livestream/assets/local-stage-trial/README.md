# 本地试播素材（REQ-023 / FEAT-020-T002）

随包交付的两个离线示例，供主播开播前在独立舞台窗口检查视频布局与游戏布局。
运行期没有生成器、没有外部资源、零网络请求；两个文件都是项目原创。

| 文件 | 内容 | 校验 |
|---|---|---|
| `video.webm` | 640×360、6 秒、30fps 的 VP8 静音片段：深蓝底、两个匀速移动色块 + 像素字帧号（FRAME 001..180），无音轨 | SHA-256 `0d38c0044213091e03efc8489573925e45521de19e104abc0ede4c09bc5326f6`（38 207 字节） |
| `game.html` | 同页 HTML/CSS 的「本地游戏示例」：6×6 棋盘 + 循环行走的棋子 + 纯 CSS 角色与体力/回合指标，CSS 动画驱动画面持续变化 | 无 `<script>`、无外部引用（`grep -icE "<script\|http\|url\(\|@import\|src="` 为 0） |

## video.webm 的生成方式（离线、可复现）

生成器：维护者本地任务工作区的 `generate-trial-video.py`（不在本仓库内）
（纯标准库 zlib/struct 写 PNG，逐帧绘制移动图形与帧号），共三步：

```sh
# ① 生成 180 帧 PNG（纯 Python 标准库，零依赖）
uv run python generate-trial-video.py trial-frames/

# ② ffmpeg 编码成 VP8、无音轨（单线程，载荷确定）
ffmpeg -y -threads 1 -framerate 30 -i trial-frames/trial-%04d.png \
  -c:v libvpx -threads 1 -b:v 500k -crf 12 -an assets/local-stage-trial/video.webm

# ③ 归零 Matroska muxer 随机写的两个 8 字节 UID（0x73C5/0x63C5），使输出字节级一致
uv run python generate-trial-video.py --normalize assets/local-stage-trial/video.webm
```

- 实测环境：ffmpeg 9.0.2（Homebrew，Apple clang 21）、Python 3.15（uv 管理）。同环境重复执行三步得到相同 SHA-256（已两轮实测一致）。
- 不做第 ③ 步时文件仍可播放，只是 WebM 容器头里的 UID 每次不同（编码载荷一致）。
- StageServer 以固定 MIME（`video/webm`）+ `nosniff` + 有界 Range 提供这两个文件（见 `src/body/server.ts` 的 `trialAsset`），运行期只读。

## 许可

两个文件由本插件项目为本地试播功能原创生成（MIT，与仓库 LICENSE 一致），不含任何第三方素材、字体或运行时依赖。
