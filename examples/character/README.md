# 角色包示例：纸星

`characters/paper-star` 是独立的静态立绘角色包。`character.json` 使用现有的 image 渲染格式；
`star.svg` 是专为此示例绘制的几何图形，随包按 MIT 许可提供（见包内 LICENSE）。它只改变舞台
外观，不包含主播人设、声音配置或权限。

在任务独立的 Harness 和 `DSH_HOME` 中，从仓库根目录执行：

```sh
: "${DSH_HOME:?请先设置独立的 DSH_HOME}"
test ! -e "$DSH_HOME/dsh-livestream/characters/paper-star" || { echo 'paper-star 已存在，请选择空的 DSH_HOME'; exit 1; }
mkdir -p "$DSH_HOME/dsh-livestream/characters"
cp -R examples/character/characters/paper-star "$DSH_HOME/dsh-livestream/characters/"
```

重启该独立 Harness，在直播台的「主题 → 角色」选择「纸星」。舞台设计的外观须使用角色包，
且待机和说话槽没有覆盖角色素材。在独立舞台中应看到黄色星形立绘；切回原角色可以恢复原外观。
开始本机彩排前可设置一条容易辨认的人设，在同一场中切换角色前后继续对话，检查人设和会话
保持不变。模型和语音依赖按当前安装的设置运行，不需要平台账号或采集。

先在直播台切回原角色，确认舞台已恢复，再停止独立 Harness，只删除本次复制的目录：

```sh
: "${DSH_HOME:?请先设置独立的 DSH_HOME}"
rm -r "$DSH_HOME/dsh-livestream/characters/paper-star"
```

请先确认该路径仍是本次示例的副本；不要删除其他角色包或共用的 DSH 数据。

源码检验：在 `packages/dsh-livestream` 运行
`node node_modules/vitest/vitest.mjs run test/exampleCharacter.test.ts`。该测试只验证复制后的
正常包发现及素材文件，不代替独立舞台的实际渲染和同场会话验证。

更完整的贡献说明见[公开示例与贡献指南](../README.md)。
