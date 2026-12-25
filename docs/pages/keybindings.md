---
title: Keybindings
section: Reference
order: 3
description: Default keys and how to change them in config.json.
---

# Keybindings

The leader key is <kbd>ctrl+x</kbd>: press it, then the next key within 2 s. `<leader>n` below means <kbd>ctrl+x</kbd> then <kbd>n</kbd>.

## Change a key

In `~/.config/mi/config.json`:

```json
{
  "keybinds": {
    "leader": "ctrl+space",
    "session.new": "<leader>n,ctrl+n",
    "model.list": ["<leader>m", "f3"],
    "terminal.suspend": "none"
  },
  "leader": { "timeout": 1500 }
}
```

- A string holds comma-separated alternatives; an array works too.
- `"none"` or `false` disables a binding.
- `enter`, `esc`, `pgup`, and `pgdown` are accepted key names.
- Unknown action names are errors—check spelling against the tables below.

## App

| Action | Default | Does |
|---|---|---|
| `command.palette.show` | `ctrl+p` | Command palette |
| `app.exit` | `ctrl+c`, `ctrl+d` | Quit (with an empty prompt) |
| `model.list` | `<leader>m` | Models |
| `model.cycle_recent` / `model.cycle_recent_reverse` | `f2` / `shift+f2` | Cycle recent models |
| `mode.cycle` | `shift+tab` | Toggle `build` and `plan` mode |
| `mode.switch` | `<leader>s` | Permission mode |
| `agent.list` | `<leader>a` | Subagent presets |
| `effort.cycle` | `ctrl+t` | Cycle reasoning effort |
| `terminal.suspend` | `ctrl+z` | Suspend to the shell |

Unbound by default (bind them yourself): `app.settings`, `app.debug_info`, `theme.switch`, `theme.switch_mode`, `provider.connect`, `usage.show`, `status.show`, `session.context`, `sidebar.inspector.toggle`, `session.verbosity.cycle`, `mode.plan`, `effort.list`, `help.show`, `diff.open`, `worktrees.open`, `model.cycle_favorite`, `prompt.stash`, `prompt.stash.pop`, `prompt.stash.list`, `media.pip.close`.

## Sessions

| Action | Default | Does |
|---|---|---|
| `session.new` | `<leader>n` | New session |
| `session.list` | `<leader>l` | Sessions |
| `session.interrupt` | `esc` (twice) | Stop the turn |
| `session.undo` / `session.redo` | `<leader>u` / `<leader>r` | Undo / redo |
| `session.compact` | `<leader>c` | Compact |
| `session.timeline` | `<leader>g` | Jump to a message |
| `session.find` | `<leader>f`, `super+f` | Find in transcript |
| `session.export` | `<leader>x` | Export |
| `messages.copy` | `<leader>y` | Copy the last reply |
| `sidebar.toggle` | `<leader>b` | Left sidebar ([Interface & sidebar](interface.md#left-sidebar)) |
| `session.queued_prompts` | `<leader>q` | Queued prompts |
| `session.child.first` / `session.parent` | `down` / `up` | Subagent picker / parent session |
| `session.media.view` | `<leader>i` | Images and videos in the session ([Diffs & media](diffs-media.md#rich-media-viewer)) |

In the session list: <kbd>ctrl+r</kbd> renames, <kbd>ctrl+d</kbd> (twice) deletes, <kbd>ctrl+f</kbd> pins (when tabs are off), <kbd>ctrl+a</kbd> shows all projects.

In `/worktrees`: <kbd>ctrl+a</kbd> new worktree, <kbd>ctrl+m</kbd> move session, <kbd>ctrl+d</kbd> (twice) delete, <kbd>ctrl+r</kbd> refresh (rebindable as `dialog.worktrees.*`).

## Tabs

| Action | Default |
|---|---|
| `session.tab.next` / `previous` | `ctrl+tab`, `alt+down` / `ctrl+shift+tab`, `alt+up` |
| `session.tab.next_unread` / `previous_unread` | `alt+shift+down` / `alt+shift+up` |
| `session.tab.close` / `reopen` | `<leader>w` / `ctrl+shift+t` |
| `session.tab.select.1`–`10` | `<leader>1`–`0`, `ctrl+1`–`0` |

Tabs are on unless `tabs.mode` is `off`, or `auto` inside Herdr, Rex, or cmux. Without tabs, `<leader>1`–`9` switch between recent sessions.

## Scrolling the transcript

| Action | Default |
|---|---|
| `session.page.up` / `down` | `pageup`, `ctrl+alt+b` / `pagedown`, `ctrl+alt+f` |
| `session.half.page.up` / `down` | `ctrl+alt+u` / `ctrl+alt+d` |
| `session.line.up` / `down` | `ctrl+alt+y` / `ctrl+alt+e` |
| `session.first` / `last` | `ctrl+g`, `home` / `ctrl+alt+g`, `end` |
| `session.messages_last_user` | `alt+end` |

## Prompt

| Action | Default | Does |
|---|---|---|
| `input.submit` | `enter` | Send (steers a running turn) |
| `input.newline` | `shift+enter`, `ctrl+enter`, `ctrl+j` (`alt+enter` outside the prompt) | New line |
| `prompt.queue` | `alt+enter` (`option+enter` on macOS) | Queue the prompt |
| `prompt.editor` | `<leader>e` | Edit in `$EDITOR` |
| `prompt.clear` | `ctrl+c` | Clear |
| `prompt.paste` | `ctrl+v` | Paste text, an image, or a local file path |
| `prompt.history.previous` / `next` | `up` / `down` | History |
| `prompt.history.search` | `alt+r` | Search sent prompts (`enter` inserts, `esc` keeps draft) |
| `prompt.images.view` | `<leader>i` | Attached images |
| `input.undo` / `input.redo` | `ctrl+-`, `super+z` / `ctrl+.`, `super+shift+z` | Undo typing |

Editing is Emacs-style: <kbd>ctrl+a</kbd>/<kbd>ctrl+e</kbd> line start/end, <kbd>ctrl+k</kbd>/<kbd>ctrl+u</kbd> delete to end/start, <kbd>ctrl+w</kbd> delete word, <kbd>alt+f</kbd>/<kbd>alt+b</kbd> move by word.

## Lists and dialogs

| Action | Default |
|---|---|
| `dialog.select.prev` / `next` | `up`, `ctrl+p` / `down`, `ctrl+n` |
| `dialog.select.submit` | `enter` |
| `prompt.autocomplete.complete` | `tab` |
| `model.dialog.favorite` | `ctrl+f` |
| `permission.prompt.fullscreen` | `ctrl+f` |

In a permission prompt: <kbd>←</kbd>/<kbd>→</kbd> (or <kbd>h</kbd>/<kbd>l</kbd>) choose, <kbd>enter</kbd> confirms, <kbd>esc</kbd> rejects.

## Diff viewer

| Key | Does | Key | Does |
|---|---|---|---|
| `j` `k`, `↓` `↑` | Cursor line down / up | `]` `[` | Next / previous hunk |
| `h` `l`, `←` `→` | Left / right side (split) | `n` `p`, `alt+↓` `alt+↑` | Next / previous file |
| `ctrl+d` `ctrl+u` | Half page down / up | `b` | File tree |
| `ctrl+f` `ctrl+b`, `pagedown` `pageup` | Page down / up | `v` | Split / unified |
| `gg` `G` | First / last line | `s` | Single file / all files |
| `d` | Switch source / base branch | `f` | Full screen |
| `m` | Mark reviewed | `?` | Shortcut help |
| `c` / click line | Comment / edit on cursor line | `C` (`shift+c`) | Toggle comments overview (`ctrl+d` deletes) |
| `S` (`shift+s`) | Send review comments to agent | `q` `esc` | Close |

Diff keys (except split-side `h`/`l` and `←`/`→`) are rebindable `diff.*` actions, including `diff.comment_delete` (`ctrl+d`). See [Diffs & media](diffs-media.md#diff-viewer).

## Panes & Picture-in-Picture

| Action | Default | Does |
|---|---|---|
| `pane.focus.left` / `right` | `<leader>left` / `<leader>right` | Move focus between transcript and diff pane |
| `media.pip.toggle` / `expand` | `<leader>p` / `<leader>o` | Play/pause or reopen PiP video in viewer |
