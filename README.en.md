# Message Edit for DSH

[简体中文](README.md) · [npm](https://www.npmjs.com/package/dsh-plugin-message-edit)

Edit an earlier message in [DSH](https://github.com/deepseek-ai/deepseek-harness) to get a new reply. You can switch back to the original conversation at any time.

![Editing a message and switching between replies](https://raw.githubusercontent.com/SpookySandwich/dsh-plugin-message-edit/b0b29c54b15060ea6eaf86d1f8386a6c598538d1/assets/demo.gif)

## Install

```bash
dsh plugin --profile web add dsh-plugin-message-edit
```

For DSH Desktop, replace `web` with `desktop`. Restart DSH after installation.

Hover over a message and click the pencil. While editing, you can also remove or add images. Use `‹ 2/2 ›` to switch replies, or open **Versions** to see all branches.

![Version tree](https://raw.githubusercontent.com/SpookySandwich/dsh-plugin-message-edit/b0b29c54b15060ea6eaf86d1f8386a6c598538d1/assets/tree-demo.png)

You can group all versions into one sidebar entry under **Settings → Message Edit**.

Based in part on Moeblack’s [dsh-message-edit](https://github.com/Moeblack/dsh-message-edit) ([MIT](LICENSE)).

## Appearance

Once a user message settles, this plugin renders the bubble itself and follows the DSH theme:

- Text uses `--dsh-content-font-size` (18px fallback), so **Settings → Appearance → Font size** applies to finalized user messages and the inline editor alike.
- The bubble uses a pale tint of DSH's blue accent (`--dsw-alias-accent-primary` at 12%), closer to the native optimistic echo shown while a message is being sent.
