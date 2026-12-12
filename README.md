# Message Edit · 消息编辑

[English](README.en.md) · [npm](https://www.npmjs.com/package/dsh-plugin-message-edit)

改掉之前发过的问题，[DSH](https://github.com/deepseek-ai/deepseek-harness) 会从那一轮重新回答。原来的对话也会保留。

![把日落改成日出，再切回原来的回答](https://raw.githubusercontent.com/SpookySandwich/dsh-plugin-message-edit/master/assets/demo-zh.gif)

## 安装

```bash
dsh plugin --profile web add dsh-plugin-message-edit
```

桌面版把 `web` 换成 `desktop`。安装后重启 DSH。

把鼠标移到消息上，点铅笔修改。用 `‹ 2/2 ›` 切换版本，或打开 **版本** 查看[所有分支](https://raw.githubusercontent.com/SpookySandwich/dsh-plugin-message-edit/master/assets/tree-demo-zh.png)。

在 **设置 → 消息编辑** 里，可以把同一对话的多个版本合并成一个侧栏入口。

部分代码来自 Moeblack 的 [dsh-message-edit](https://github.com/Moeblack/dsh-message-edit) ([MIT](LICENSE))。
