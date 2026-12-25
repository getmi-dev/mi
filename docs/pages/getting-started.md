---
title: Getting started
section: Start
order: 2
description: Install Mi, sign in to a harness and run your first session.
---

# Getting started

## Requirements

- macOS or Linux (`x64`/`arm64`, glibc on Linux).
- `git` — used for turn snapshots and undo, worktrees, and file search.
- At least one signed-in harness CLI — see [Supported harnesses](harnesses.md#supported-harnesses) for all 10 built-in harnesses and sign-in commands, or add any [custom ACP harness](harnesses.md#custom-acp-harnesses).

Mi never signs in for you and never touches a harness's credentials. Run `/harnesses` inside Mi to check installation and sign-in status.

## Install

Install a prebuilt binary on macOS or Linux (`x64`/`arm64`):

```sh
# Install script (installs to ~/.local/bin/mi; override with MI_PREFIX or MI_VERSION)
curl -fsSL https://getmi.dev/install.sh | bash

# Homebrew (macOS & Linux)
brew install getmi-dev/tap/mi

# Arch Linux (AUR)
yay -S mi-code-bin
```

Prebuilt tarballs and `SHA256SUMS.txt` are also available on [GitHub Releases](https://github.com/getmi-dev/mi/releases).

## Build from source

Requires [Bun](https://bun.sh) 1.4.4+, `git`, and `tar`. If `zig` is on `PATH`, the build also compiles the native thin client alongside `mi-runtime`.

```sh
git clone https://github.com/getmi-dev/mi.git
cd mi
bun run setup          # install dependencies and bundled syntax grammars
bun run install-local  # build and install to ~/.local/bin/mi
```

Or run directly from the checkout without installing:

```sh
bun run dev                    # run from the repo
cd packages/cli && bun link    # or link the `mi` command globally
```

## First session

```sh
cd ~/code/my-project
mi
```

1. Open `/models` to pick a harness, model, and (where supported) reasoning effort.
2. Type a prompt and press <kbd>enter</kbd>. Toggle between `build` and `plan` mode with <kbd>shift+tab</kbd> (or `/plan`).
3. Mi starts in **Full access** mode by default. Switch to **Ask** or **Accept edits** with `/mode`, or add rules and OS sandbox settings in [Permissions](permissions.md).

Closing the terminal doesn't stop an active turn—sessions run in a local background host and resume right where you left off when you reopen Mi.

## Open a project or session directly

Launch directly into a directory (`mi ~/code/other-project`), continue or fork a session (`mi -c`, `mi -c --fork`, `mi -s <id>`), send an initial prompt (`mi -p "..."`), or override the permission mode (`mi -m ask`). See [CLI](cli.md) for every flag, example, and subcommand (`mi stats`, `mi improve`, `mi trust`, `mi instructions`).

## Next

- [Examples](examples.md): combined multi-feature workflows.
- [Harnesses](harnesses.md): sign-in commands, capabilities, and custom ACP setup.
- [Styling](styling.md): presets, themes, and layout options.
