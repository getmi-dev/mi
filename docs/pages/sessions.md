---
title: Sessions
section: Use
order: 2
description: Sessions, build and plan modes, undo and redo, diffs, forks, handoff between harnesses and importing harness sessions.
---

# Sessions

A session belongs to Mi, not the harness. Its transcript, title, model, and backing harness sessions live in `~/.local/share/mi/mi.db`, uniformly across every harness.

## Build and plan modes

Every session runs in either `build` or `plan` mode. Toggle anytime with <kbd>shift+tab</kbd> or `/plan` without losing context.

Unlike asking "make a plan first" in chat, `plan` mode enforces planning at the harness level:

- **Hard read-only fence:** Claude Code, Pi, Muse Code, OpenCode, and ACP harnesses switch into their native read-only / plan modes until you return to `build`.
- **Native planning workflow:** Codex switches into its native planning mode, asking structured clarifying questions and emitting a plan before editing.
- **Zero-cost flip:** Press <kbd>shift+tab</kbd> again to return to `build` in the exact same conversation.

## Undo and redo

`/undo` restores files changed by the last turn from per-turn shadow Git snapshots (`~/.local/share/mi/snapshots`, respecting `.gitignore` without touching your repo's Git state) and returns the prompt to the composer. Your edits to other files stay untouched. `/redo` restores it, and `/timeline` reverts to any earlier prompt.

Your next prompt commits the undo: the transcript truncates and the harness rewinds natively (or starts a fresh session with a transcript handoff where native rewind isn't supported; see [Harnesses](harnesses.md#supported-harnesses)). Mi never snapshots `/` or your home directory. To review changes before undoing or committing, open `/diff` (see [Diffs & media](diffs-media.md#diff-viewer)).

## Fork

Fork copies a session up to a chosen prompt via `/fork`, `/timeline`, or `mi -c --fork` / `mi -s <id> --fork`. Harnesses with native forking copy their session too; others start a fresh session with the kept transcript handed over.

## Switch harness mid-session

Pick another harness's model in `/models` (or ask in plain words) to hand the session over. The new harness gets unseen turns as a `<mi-handoff>` block (~16k tokens, always keeping your first request and latest prompt) and can page back through earlier messages in this or another project session with Mi's `session_read` tool. Switching back resumes the original harness session with only what happened since. This handoff is the only text Mi ever adds to a prompt.

## Import harness sessions

`/sessions` lists sessions started directly in your installed harnesses. Press <kbd>ctrl+a</kbd> to include other projects. Opening one imports its transcript and continues the harness's own session.

## Titles

A session starts with the cleaned first line of its first prompt until you `/rename` it.

- **Native titles:** Most harnesses replace the initial title automatically when emitted (Pi only if an extension sets one).
- **Fallback titles (`titles`):** For harnesses that don't name sessions, Mi generates a 3–6 word title in a hidden read-only turn after the first turn finishes whenever top-level [`writer`](configuration.md#writer) is configured (e.g. `{ "writer": "claude/haiku" }`). Stays off when `writer` is unset; set `{ "titles": false }` to disable it even when `writer` is configured.

## Links and pasted images

- **Links:** Click `http(s)` URLs to open in your browser, `mailto:` in your mail app, local images in Mi's [rich media viewer](diffs-media.md#rich-media-viewer), or local file paths including videos (`:line` / `#fragment` stripped) in the OS default application. In remote sessions (`SSH`, `Mosh`, `MI_REMOTE=1`), local openers are skipped.
- **Pasted images:** Pasting paths to `AVIF`, `BMP`, `HEIC`, `HEIF`, `ICO`, `JXL`, or `TIFF` files (up to 50 MB) converts them on the fly to PNG or JPEG using `sips`, ImageMagick, `heif-convert`, `vips`, or `ffmpeg`.

## Sessions outlive the window

Every window connects to one shared background host that keeps running turns alive after you close the terminal. Once the last window closes with no active work, the shared UI daemon stops after ~10 s and the host stops ~10 s later (~20 s total; ~10 s when running without the UI daemon). Idle harness subprocesses close after 5 minutes and resume automatically. See [Development](development.md#layout) for process architecture.

| Command | Does |
|---|---|
| `/restart` | Restarts the background host when idle; every window reconnects and offers to reload (use after an update) |
| `/reload` | Restarts only this window on the same session |
