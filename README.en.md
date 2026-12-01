# dsh-plugin-message-edit

English | [简体中文](README.md)

[![npm](https://img.shields.io/npm/v/dsh-plugin-message-edit?color=cb3837&logo=npm)](https://www.npmjs.com/package/dsh-plugin-message-edit)
[![CI](https://github.com/SpookySandwich/dsh-plugin-message-edit/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/SpookySandwich/dsh-plugin-message-edit/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![dsh](https://img.shields.io/badge/dsh-0.2.3--alpha.3-4b8dff)](https://github.com/deepseek-ai/deepseek-harness)
[![stars](https://img.shields.io/github/stars/SpookySandwich/dsh-plugin-message-edit?style=flat&label=stars)](https://github.com/SpookySandwich/dsh-plugin-message-edit/stargazers)

Edit a message you already sent and the conversation **rewinds and branches** from that point, the way ChatGPT, Claude and DeepSeek all do it. The old version is not overwritten — a `‹ 2/4 ›` counter appears under the bubble, and a Versions tab draws the whole tree.

![demo](https://raw.githubusercontent.com/SpookySandwich/dsh-plugin-message-edit/master/assets/demo.gif)

## Version Tree Visualization

No matter how deeply conversations diverge or how many times prompts are edited, the **Versions** tab projects a clear, turn-level branching hierarchy with real-time active path highlights and instant navigation:

![Version Tree](https://raw.githubusercontent.com/SpookySandwich/dsh-plugin-message-edit/master/assets/tree-demo.png)

## What it does

- **Edit and branch.** Revise a past prompt and send: a new branch regenerates from the full context *before* that turn. This is a true rewind, not a fork that continues from the end. The branch keeps the conversation's model, reasoning effort, agent preset and **agent teamwork** setting. When the message and the history before it no longer fit the model's context window, the editor says so and suggests an earlier message instead of creating a branch that could never reply.
- **Version counter.** When a message has alternatives, `‹ n/m ›` appears beneath it. The arrows move between them instantaneously.
- **Version tree.** A **Versions** tab lays the branches out as a graph you can pan, zoom and drag. The current path is highlighted; click any node to jump to that conversation.
- **Zero-flicker instant switching.** Family-aware SWR client caching enables 0ms version switching and graph navigation without indicator flicker or loading delays.
- **In-memory host caching.** Parsed turns and version metadata are cached in host memory, eliminating redundant disk I/O and JSON parsing for deep branching trees.
- **Automatic cancellation.** Branching immediately cancels any still-streaming obsolete sibling turns across the conversation family to save tokens and compute.
- **Retry.** Re-run a turn without editing it (Claude layout).
- **Copy.** Put the message text on the clipboard.
- **Durable.** Every branch is a real persisted session, and version links are stored as durable events so the tree survives restarts. New branches automatically group into the parent session's workspace.

## Interface style

In **Settings → Message Edit**, enable **Group versions into one sidebar entry** to show an original conversation and its recorded edit/retry version family as a single sidebar row, including in search results. This option is **off by default** to preserve the existing list behavior.

- **Scope and lineage.** Each recorded edit/version family collapses to its original root row while all branches remain accessible in the **Versions** tab and `‹ n/m ›` bubble switcher. Native independent conversation copies (such as **Branch into a new conversation** in DSH `0.2.2-rc.1`, which deliberately omits parent lineage) have no recorded parentage and remain separate root entries. Orphan branches whose parent is missing remain visible, and subagents and side conversations (DSH `0.2.3-alpha.3` `/side`) are never merged into ordinary conversation versions.
- **One name per conversation.** Renaming the grouped row renames every version, whether you double-click the row, use its menu, rename from a version's header, or press the rename shortcut while viewing a version, so the row and each version's header always agree. A version created after a rename takes that name too. With grouping off, a rename changes only the session you rename.
- **Root ownership and aggregated activity.** The grouped row retains the original root session's actual title, workspace membership, pin state, and archive state. Pinning or archiving the grouped row acts on the root session only (it never batch-archives, deletes, or rewrites family branches). Latest activity timestamps, running states, and running subagent counts (`runningChildCount`) are aggregated across the family, and viewing any branch highlights the shared row.
- **Actionable status and click priority.** Projected status flags and ordinary row clicks use the same set of eligible, visible, non-archived ordinary family members (preferring the original root first within each priority level, then native catalog order):
  1. **Eligible pending interaction** (`approval`, `plan-review`, or `question`) first,
  2. **Eligible unread completion** next,
  3. The version **Open a conversation at** names: **the most recently active version** (the default; the non-archived member with the latest activity), **the version I last viewed**, or **the original**. A former **Remember the version I was viewing** choice carries over: on means last viewed, off means the original.
  Actionable status temporarily takes priority over that choice so hidden attention states remain directly reachable. The host acknowledges only the specific session actually opened (there is no automatic bulk mark-read across the family), so multiple unread versions can be visited individually on subsequent clicks. The row's native **Mark as read / Mark as unread** item acts on the original session, so on a row showing a hidden version's unread or failed mark it can offer **Mark as unread**; open the row to acknowledge that version.
- **Search navigation and known limits.** Clicking a search result with an explicit content snippet (or a unique hidden-version match) opens that matched version directly, taking precedence over pending/unread status and the **Open a conversation at** choice:
  1. In **Show archived** (`All conversations`), if the root is live and only archived hidden versions match a content search, the grouped result can render with the live root's styling and without an inline `Unarchive` button; clicking it clears the search query and displays the native archived-session notice (`Archived sessions cannot be opened. Unarchive it to view.`) rather than navigating or unarchiving. Unarchive the branch from the **Versions** tab or the ungrouped archived view instead.
  2. When full-text search is disabled and multiple hidden versions share a matching title (without the root title matching), clicking the deduplicated family hit opens a matching version (the first eligible match), not necessarily the remembered version.
  3. On older hosts (`0.2.0-rc.2`, `0.2.1-rc.2`, and `0.2.1-rc.5`), grouped fallback search can match hidden version session IDs, whereas native ordinary/root session-ID search is not supported by those hosts; DSH `0.2.2-rc.1` supports session-ID search for all sessions.

The three interfaces this imitates differ in **where the controls sit and which ones exist**, so the preset changes exactly that — never the colours, which stay native to DSH. Pick one under **Settings → Message Tree**; the panel previews it live.

| Preset | Controls under the bubble | Shown | Editor buttons |
| --- | --- | --- | --- |
| **ChatGPT** | edit, copy | on hover | `Cancel` / `Send` **inside** the box |
| **DeepSeek** | edit, copy | always — like DSH itself | `Cancel` / `Send` **inside** the box |
| **Claude** | **retry**, edit, copy | on hover | `Cancel` / `Save` **below** the box |

Only Claude offers retry on a user message, matching the real interface. There is no share button, because DSH has none.

## Install

```bash
dsh plugin --profile web add dsh-plugin-message-edit
```

Restart DSH afterwards — the host half loads with the server. The interface follows DSH's display language (English / 中文 / Русский). Russian is available in the language selector; untranslated host UI falls back to English.

## How it works

DSH sessions are append-only event logs with no in-session branching, so a rewind has to be built:

- The host half serves `/message-tree`. Editing a message creates a **new session seeded with every event before the target turn**, writes a durable `message-tree/version` marker naming what changed, and submits the edited prompt.
- Those markers are read back to reconstruct the tree, the `‹ n/m ›` ring, and which branch you are currently on.
- The marker is written with the envelope's `ignorable` flag. Plugin event types live outside the harness vocabulary, and without that flag the reader refuses to interpret the whole log — the session simply fails to open.
- Only the plain `user` message node is shadowed, at priority `-1`. Reasoning, tool calls and steering rows keep the host renderer.

The host-side branching logic derives from [dsh-message-edit](https://github.com/Moeblack/dsh-message-edit) (MIT © Moeblack), reworked for ChatGPT-style rewind semantics, sibling fan-out, and the interface presets above.

The names are similar, so to be explicit: this is a separate plugin. Its route, cordis id and durable event type keep a distinct `message-tree` spelling precisely so both can be installed side by side without colliding.

## Documentation

For technical details and developer guides, see:
- [Architecture Overview](docs/ARCHITECTURE.md): Host/client architecture, Cordis lifecycle injection, durable event storage, and HTTP API.
- [Tree Data Model & Algorithms](docs/TREE_DATA_MODEL.md): Turn-level message tree projection, sibling fan-out, ghost recovery, and active path calculation.
- [Development & Testing Guide](docs/DEVELOPMENT.md): Build pipeline, automated test suite, and local installation instructions.

## Compatibility

Unreleased: Support official DSH `0.2.3-alpha.3`, which requires Node `^24.22.3 || >=26.13.1`. Side conversations started with the alpha's `/side` are never treated as versions: they stay out of the Versions tree, a grouped row's activity and remembered version, and stop-on-edit. Editing or retrying a late message in a long conversation no longer creates a version that fails on every turn when the message and the history before it cannot fit the model's context window; the editor explains it in your language and suggests an earlier message ([#14](https://github.com/SpookySandwich/dsh-plugin-message-edit/issues/14), reported by [@guobolin15-ui](https://github.com/guobolin15-ui)). With versions grouped in the sidebar, renaming the row (or a version) renames every version, so each version's header matches the row; a version created after the user renamed its conversation takes that name ([#15](https://github.com/SpookySandwich/dsh-plugin-message-edit/issues/15), reported by [@heyongjun2000](https://github.com/heyongjun2000)). **Open a conversation at** replaces **Remember the version I was viewing** and adds **the most recently active version**, now the default; a saved on/off choice carries over as last viewed/original ([#16](https://github.com/SpookySandwich/dsh-plugin-message-edit/issues/16), reported by [@heyongjun2000](https://github.com/heyongjun2000)). Paging back to the original with `‹` or the Versions tree no longer jumps back to the version you came from. See the [unreleased notes](.github/release-notes/unreleased.md) for validation details.

Versions `1.6.3`–`1.6.5`: Support official DSH `0.2.3-alpha.1` and `0.2.3-alpha.2`. Edits and retries follow the alpha's fork contract: they pass DSH their parent session and the exact stored history they share, so its opt-in SQLite session store references that history instead of copying it. With versions grouped in the sidebar, a *Run failed* mark now belongs to the version the row opens. Alpha.1 requires Node `>=24.9.0`. Alpha.2 requires Node `^24.22.3 || >=26.13.1`. Also support official DSH `0.2.2-rc.4` and `0.2.2-rc.5` by admitting them explicitly in the declared host ranges, while retaining all previously supported hosts; neither needs a plugin runtime change. Users can still edit or retry prompts whose turns ended in `CONTENT_REFUSED`; branching keeps the correct turn boundary, and retained failed-attempt output stays outside successful answer history. Editing or retrying a message now keeps the conversation's **agent teamwork** mode, which DSH otherwise turns off in every new session ([#13](https://github.com/SpookySandwich/dsh-plugin-message-edit/issues/13), reported by [@Arkos123](https://github.com/Arkos123)); the branch's own task board and teammates start empty. Official DSH `0.2.2-rc.4` and `0.2.2-rc.5` require Node `>=24.9.0`. See the [1.6.3–1.6.5 notes](.github/release-notes/v1.6.5.md) for validation details.

Version `1.6.1`: Support official DSH `0.2.2-rc.3`. Editing or retrying imported history without a live agent now uses DSH's current default model when no `request/header` exists; native histories retain their recorded model and controls. Branches without a recorded agent preset resolve and mount DSH's configured default, preserving its persona, instructions and tools even after an imported chat gains native turns. File cards in both native and imported messages are passed to the host content renderer alongside images, including metadata-only files. The compatibility range admits `0.2.2-rc.3` explicitly and continues to exclude untested `0.2.2-rc.2` and future prereleases.

Version `1.6.0`: Add opt-in sidebar grouping for conversation versions ([#12](https://github.com/SpookySandwich/dsh-plugin-message-edit/pull/12), contributed by [@ganpig](https://github.com/ganpig)) and support official DSH `0.2.2-rc.1` (upstream tag `dsh-v0.2.2-rc.1`, commit `66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db`) while retaining `0.2.0-rc.2`, `0.2.1-rc.2`, and `0.2.1-rc.5` compatibility. Declared host compatibility ranges (`peerDependencies` and `engines.dsh`) explicitly include `0.2.2-rc.1` (`>=0.2.0-rc.2 <0.3.0-0 || 0.2.1-rc.2 || 0.2.1-rc.5 || 0.2.2-rc.1`). Official DSH `0.2.2-rc.1` requires Node `>=24.9.0`; the plugin retains Node `22.19+` and Node `24` compatibility for earlier supported DSH hosts without adding a higher global Node floor. Includes recorded-lineage sidebar grouping (off by default), root-owned workspace/pin/archive semantics, family running and subagent activity aggregation, actionable status priority (`approval`/`plan-review`/`question` → unread completion → remembered/root fallback with per-session host acknowledgement), explicit content-search target routing, streaming-stable search callbacks, native user-message text-interaction source marking for DSH `0.2.2` Quote selection, and light-theme card/control surface contrast (`--dsw-alias-bg-base`). Verified across 102 automated tests, release/package checks, fresh and restart API acceptance on official `0.2.0-rc.2`, `0.2.1-rc.2`, `0.2.1-rc.5`, and `0.2.2-rc.1` runtimes, and isolated real-browser Web acceptance on official `0.2.2-rc.1` and `0.2.1-rc.5`.

Version `1.5.0`: Support official DSH `0.2.1-rc.5` while retaining `0.2.0-rc.2` and `0.2.1-rc.2` compatibility. Declared host compatibility ranges (`peerDependencies` and `engines.dsh`) explicitly include `0.2.1-rc.5` (`>=0.2.0-rc.2 <0.3.0-0 || 0.2.1-rc.2 || 0.2.1-rc.5`). Verified on official `0.2.0-rc.2`, `0.2.1-rc.2`, and `0.2.1-rc.5` runtimes for fresh and restart acceptance, user message edits with retained images, version navigation, retry branching, and 400px More-menu navigation.

Version `1.4.1`: Override `@deepseek-ai/dsh-mcp-client` to `@modelcontextprotocol/client` `2.3.0` (with `@modelcontextprotocol/core` `2.3.0`) in this repository's checkout lockfile to cover [GHSA-6qxp-vccf-f47h](https://github.com/advisories/GHSA-6qxp-vccf-f47h) (`CVE-2026-104850`, fixed in `2.2.0`) and [GHSA-6prh-2h8m-c8cw](https://github.com/advisories/GHSA-6prh-2h8m-c8cw) (`CVE-2026-111769`, custom-header/body cross-origin redirect disclosure, fixed in `2.3.0`; Node HTTP transports in `2.3.0` follow same-origin redirects only and require the final URL for cross-origin MCP endpoints). This hardens development/test checkouts of this repository only; npm ignores dependency `overrides` and does not ship `package-lock.json`, so installing the plugin does not modify an existing user's DSH host.

Version `1.4.0`: Add a Russian (`ru` / `Русский`) client locale covering all 37 UI and image strings and register `Русский` in the DSH host language selector (with English fallback for untranslated host UI; if no explicit DSH language preference is stored and browser language preferences list Russian before Chinese, auto-detection selects Russian and falls back untranslated host UI to English; a preloaded `ru` language pack is respected, whereas a separate `ru` pack loaded after this plugin would collide on duplicate registration).

Version `1.3.1`: Render user message images through the host `conversation.chat.user.content` factory (preserving the native gallery and lightbox) when the legacy `renderMessageImages` callback is absent, with an async `loadImage` / `loadImage.peek` thumbnail fallback.

Version `1.3.0`: Admit official dsh `0.2.1-rc.2` in declared compatibility ranges and verify live/persisted edits and retries on official `0.2.0-rc.2` and `0.2.1-rc.2` runtimes.

Version `1.2.1`: Fix DSH 0.2 client activation and route edits, retries, and version switching through `uiWorkspace.openSession`.

Version `1.2.0`: Unarchive a version through `workspaceRegistry.unarchiveSession` on official dsh `0.2.0-rc.2`.

Version `1.1.0`: Fix seeded edit/retry creation, clear inherited pending input before publication, identify version markers by session ownership, preserve reasoning effort, and read persisted branches through disposable session observations.

The declared host range is `>=0.2.0-rc.2 <0.3.0-0 || 0.2.1-rc.2 || 0.2.1-rc.5 || 0.2.2-rc.1 || 0.2.2-rc.3 || 0.2.2-rc.4 || 0.2.2-rc.5 || 0.2.3-alpha.1 || 0.2.3-alpha.2 || 0.2.3-alpha.3`; official dsh `0.2.0-rc.2`, `0.2.1-rc.2`, `0.2.1-rc.5`, `0.2.2-rc.1`, `0.2.2-rc.3`, `0.2.2-rc.4`, `0.2.2-rc.5`, `0.2.3-alpha.1`, `0.2.3-alpha.2`, and `0.2.3-alpha.3` satisfy it. DSH `0.2.3-alpha.2` and `0.2.3-alpha.3` require Node `^24.22.3 || >=26.13.1`. Keep the previous plugin release on older DSH. [Validation record](.github/reviews/pr12-round2-actionable-status-2026-11-07.md) ([runtime matrix](.github/reviews/pr12-current-runtime-2026-11-07.md)).

Install published versions from [npm](https://www.npmjs.com/package/dsh-plugin-message-edit). To test the current source, run `npm ci` and `npm pack`, then `dsh plugin --profile desktop add ./dsh-plugin-message-edit-1.6.1.tgz`. See the [release procedure](.github/RELEASING.md) for publication checks.

Version `1.1.0` has been verified in an isolated DSH `0.1.5-rc.2` Web environment:
plugin loading, images, edit/retry, nested branches, and restored sessions. Model
responses use a local test adapter; remote model services were not exercised.

The compatibility layer retains the older `events` / `seedLength` interfaces,
covered by automated tests. Current source targets official dsh `0.2.3-alpha.3`.
Restart DSH after updating the plugin.

Coexists with [dsh-plugin-smooth-stream](https://github.com/SpookySandwich/dsh-plugin-smooth-stream) and [dsh-plugin-rollout-scout](https://github.com/SpookySandwich/dsh-plugin-rollout-scout).

## License

MIT © SpookySandwich. Portions of the host half derive from dsh-message-edit (MIT © Moeblack).
