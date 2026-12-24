# Message Edit · 消息编辑

[English](README.en.md) · [npm](https://www.npmjs.com/package/dsh-plugin-message-edit)

改掉之前发过的问题，[DSH](https://github.com/deepseek-ai/deepseek-harness) 会从那一轮重新回答。原来的对话也会保留。

![修改已发送的消息，再切换版本](https://raw.githubusercontent.com/SpookySandwich/dsh-plugin-message-edit/b0b29c54b15060ea6eaf86d1f8386a6c598538d1/assets/demo-zh.gif)

## 安装

```bash
dsh plugin --profile web add dsh-plugin-message-edit
```

桌面版把 `web` 换成 `desktop`。安装后重启 DSH。

把鼠标移到消息上，点铅笔修改。修改时也可以移除或添加图片。用 `‹ 2/2 ›` 切换版本，或打开 **版本** 查看所有分支。

![版本树](https://raw.githubusercontent.com/SpookySandwich/dsh-plugin-message-edit/b0b29c54b15060ea6eaf86d1f8386a6c598538d1/assets/tree-demo.png)

在 **设置 → 消息编辑** 里，可以把同一对话的多个版本合并成一个侧栏入口。

部分代码来自 Moeblack 的 [dsh-message-edit](https://github.com/Moeblack/dsh-message-edit) ([MIT](LICENSE))。

## 外观

用户消息落定后由本插件复刻气泡，外观跟随 DSH 主题：

- 字号读取 `--dsh-content-font-size`（缺省 18px），修改「设置 → 外观 → 字体大小」会同步生效；内联编辑输入框同样使用该字号。
- 气泡底色使用 DSH 品牌蓝的淡色底（`--dsw-alias-accent-primary` 12%），与发送时的原生回显保持相近观感。
