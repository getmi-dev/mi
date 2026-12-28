---
title: Diffs & media
section: Use
order: 4
description: Inline syntax-highlighted edit diffs in the transcript and the fullscreen terminal image viewer.
---

# Diffs & media

Mi renders syntax-highlighted edit diffs inline in the transcript and includes a terminal image viewer directly inside the TUI.

## Inline diffs

File edits and permission prompts render inline with syntax highlighting in split or unified layout.

- Configure layout (`diffs.view`: `auto`, `split`, or `unified`) and line wrapping (`diffs.wrap`: `word` or `none`) in [`config.json`](configuration.md#diffs) or `/settings`.
- Toggle wrapping anytime by searching **Diff wrapping** in the command palette (<kbd>ctrl+p</kbd>), or bind `app.toggle.diffwrap` to a key in [`config.json`](keybindings.md#app).
- Click the `+add -del` counter in the [session status bar](interface.md#session-status-bar) to inspect all files modified during the session with per-file `+`/`-` line counts.

---

## Rich media viewer

Mi auto-detects your terminal's best graphics protocol (**Kitty**, **Sixel**, or **Unicode blocks**) to render images inline and in a fullscreen viewer. Videos and other local files open in your OS default application when clicked.

- **Inline previews:** Attached images, tool screenshots, and linked local images in replies render inline (toggle with `session.imagePreview` and `prompt.imagePreview` in [`config.json`](configuration.md#session-status-bar-view)).
- **Fullscreen viewer:** Click any inline thumbnail or local image link, or press <kbd>leader</kbd> <kbd>i</kbd> to browse all session images in a gallery with a bottom filmstrip.
- **On-the-fly conversion:** Pasting `AVIF`, `BMP`, `HEIC`, `HEIF`, `ICO`, `JXL`, or `TIFF` paths converts them automatically to PNG or JPEG—see [Links and pasted images](sessions.md#links-and-pasted-images).

### Viewer controls

| Category | Key | Action |
|---|---|---|
| **Navigate** | <kbd>←</kbd> / <kbd>→</kbd>, <kbd>[</kbd> / <kbd>]</kbd>, PgUp / PgDn | Previous / next item |
| | <kbd>esc</kbd> / <kbd>q</kbd> | Close viewer |
| **Zoom & pan** | <kbd>+</kbd> / <kbd>-</kbd> or mouse wheel | Zoom in / out |
| | <kbd>f</kbd> / <kbd>r</kbd> | Cycle Fit / Fill / Actual size, or reset zoom |
| | Drag (or <kbd>shift+arrows</kbd>) | Pan zoomed image |
| **Info** | <kbd>i</kbd>, <kbd>c</kbd>, <kbd>?</kbd> | Toggle metadata overlay, copy path, shortcut help |
