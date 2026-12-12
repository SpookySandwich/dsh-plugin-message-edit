# Message Edit for DSH

[简体中文](README.md) · [npm](https://www.npmjs.com/package/dsh-plugin-message-edit)

Edit an earlier message in [DSH](https://github.com/deepseek-ai/deepseek-harness) to get a new reply. You can switch back to the original conversation at any time.

![Editing a message and switching between replies](https://raw.githubusercontent.com/SpookySandwich/dsh-plugin-message-edit/master/assets/demo.gif?raw=1)

## Install

```bash
dsh plugin --profile web add dsh-plugin-message-edit
```

For DSH Desktop, replace `web` with `desktop`. Restart DSH after installation.

Hover over a message and click the pencil. Use `‹ 2/2 ›` to switch replies, or open **Versions** to see all branches.

![Version tree](https://raw.githubusercontent.com/SpookySandwich/dsh-plugin-message-edit/master/assets/tree-demo.png?raw=1)

You can group all versions into one sidebar entry under **Settings → Message Edit**.

Based in part on Moeblack’s [dsh-message-edit](https://github.com/Moeblack/dsh-message-edit) ([MIT](LICENSE)).
