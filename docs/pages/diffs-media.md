---
title: Diffs & media
section: Use
order: 4
description: Built-in diff review viewer with four sources, review tracking, inline review comments and image diffs, plus the fullscreen terminal image viewer.
---

# Diffs & media

Mi includes a built-in diff review viewer and terminal image viewer directly inside the TUI.

## Diff viewer

Open `/diff`, run `diff.open` from the palette (<kbd>ctrl+p</kbd>), or click **Files** in the [sidebar inspector](interface.md#session-inspector).

Inside a session it docks on the right (switch focus with <kbd>leader</kbd> <kbd>left</kbd> / <kbd>leader</kbd> <kbd>right</kbd>); press <kbd>f</kbd> for fullscreen. Outside a session it opens fullscreen automatically.

### Four diff sources

Press <kbd>d</kbd> (or click the source label) to switch:

| Source (`diffs.source`) | Label | Compares |
|---|---|---|
| `branch` *(default)* | **All** | Branch commits + uncommitted local changes against the base branch |
| `committed` | **Committed** | Branch commits only against the base branch |
| `working` | **Uncommitted** | Local working-tree changes against `HEAD` |
| `turn` | **Last turn** | Per-session snapshot diff for the latest turn (auto-refreshes when a turn finishes) |

In **All** and **Committed** modes, open <kbd>d</kbd> and choose **Base** to pick any local or remote Git branch as the comparison base (remembered per repo/branch until the TUI exits).

### Reviewing files & inline comments

- **Inline review comments (<kbd>c</kbd> or click a line):** Move the cursor with <kbd>j</kbd>/<kbd>k</kbd> (and <kbd>h</kbd>/<kbd>l</kbd> between split sides) and press <kbd>c</kbd>—or click any diff line—to attach a comment with its exact `file:line` and snippet. Manage comments in the **Comments** overview (<kbd>C</kbd>, <kbd>ctrl+d</kbd> to delete), then press <kbd>S</kbd> (or click **send review**) to send all pending comments to the active agent in one structured prompt.
- **Mark files reviewed (<kbd>m</kbd>):** Press <kbd>m</kbd> (or right-click a file header/tree row) to toggle reviewed state (`✓` badge and `reviewed/total` progress). In single-file mode (<kbd>s</kbd>), marking a file reviewed advances to the next file.
- **Layouts & file tree:** Toggle the file tree (<kbd>b</kbd>), split/unified view (<kbd>v</kbd>; `auto` splits at ≥100 columns), and single-file mode (<kbd>s</kbd>). Choices persist to [`diffs`](configuration.md#diffs) in `config.json`.
- **Inline image diffs:** Changed `.png`, `.jpg`, `.jpeg`, `.webp`, and `.gif` files preview inline with dimensions (working-tree modes; click to enlarge).
- **Large files:** Newly added files over 3,000 lines virtualize into 128-line chunks with fast Tree-sitter highlighting.

Press <kbd>?</kbd> inside the diff viewer for the shortcut overlay, or see the full table in [Keybindings](keybindings.md#diff-viewer).

---

## Rich media viewer

Mi auto-detects your terminal's best graphics protocol (**Kitty**, **Sixel**, or **Unicode blocks**) to render images inline and in a fullscreen viewer. Videos and other local files open in your OS default application when clicked.

- **Inline previews:** Attached images, tool screenshots, and linked local images in replies render inline (toggle with `session.imagePreview` and `prompt.imagePreview` in [`config.json`](configuration.md#sidebar-session-view)).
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
