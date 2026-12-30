# Message Edit for DSH

[简体中文](README.md) · [npm](https://www.npmjs.com/package/dsh-plugin-message-edit)

Edit an earlier message in [DSH](https://github.com/deepseek-ai/deepseek-harness) to get a new reply. You can switch back to the original conversation at any time.

![Editing a message and switching between replies](https://raw.githubusercontent.com/SpookySandwich/dsh-plugin-message-edit/b0b29c54b15060ea6eaf86d1f8386a6c598538d1/assets/demo.gif)

## Install

```bash
dsh plugin --profile web add dsh-plugin-message-edit
```

For DSH Desktop, replace `web` with `desktop`. Restart DSH after installation. Editing and retrying have been verified on DSH `0.4.0-rc.2` and `0.4.1-alpha.1`.

Hover over a message and click the pencil. While editing, you can also remove or add images. Use `‹ 2/2 ›` to switch replies, or open **Versions** to see all branches.

A new edit or retry branch keeps the session mode and permission settings of the version you’re working from. If that version has no recorded mode, DSH uses its current default. If an edit or retry stops an in-progress reply, queued messages stay in the source conversation.

![Version tree](https://raw.githubusercontent.com/SpookySandwich/dsh-plugin-message-edit/b0b29c54b15060ea6eaf86d1f8386a6c598538d1/assets/tree-demo.png)

You can group all versions into one sidebar entry under **Settings → Message Edit**. With grouping enabled, selecting an available content match in sidebar search opens the version that contains it.

## Appearance

Sent messages and the inline editor follow **Settings → Appearance → Font size**. Their backgrounds follow DSH’s native message bubble in both light and dark themes.

Based in part on Moeblack’s [dsh-message-edit](https://github.com/Moeblack/dsh-message-edit) ([MIT](LICENSE)).
