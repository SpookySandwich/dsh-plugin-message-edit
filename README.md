# Message Edit · 消息编辑

[English](README.en.md) · [npm](https://www.npmjs.com/package/dsh-plugin-message-edit)

改掉之前发过的问题，[DSH](https://github.com/deepseek-ai/deepseek-harness) 会从那一轮重新回答。原来的对话也会保留。

![修改已发送的消息，再切换版本](https://raw.githubusercontent.com/SpookySandwich/dsh-plugin-message-edit/b0b29c54b15060ea6eaf86d1f8386a6c598538d1/assets/demo-zh.gif)

## 安装

```bash
dsh plugin --profile web add dsh-plugin-message-edit
```

桌面版把 `web` 换成 `desktop`。安装后重启 DSH。插件支持在 DSH `0.4.0-rc.1` 中编辑和重试历史消息。

把鼠标移到消息上，点铅笔修改。修改时也可以移除或添加图片。用 `‹ 2/2 ›` 切换版本，或打开 **版本** 查看所有分支。

![版本树](https://raw.githubusercontent.com/SpookySandwich/dsh-plugin-message-edit/b0b29c54b15060ea6eaf86d1f8386a6c598538d1/assets/tree-demo.png)

在 **设置 → 消息编辑** 里，可以把同一对话的多个版本合并成一个侧栏入口。开启后，在侧栏搜索中点击可打开的正文匹配结果，会直接跳到匹配的版本。

## 外观

已发送消息和内联编辑框的字号跟随 **设置 → 外观 → 字体大小**。在浅色和深色主题下，两者的底色都与 DSH 原生消息气泡一致。

部分代码来自 Moeblack 的 [dsh-message-edit](https://github.com/Moeblack/dsh-message-edit) ([MIT](LICENSE))。
