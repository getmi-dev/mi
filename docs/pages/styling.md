---
title: Styling
section: Configure
order: 2
description: style.toml reference — harness presets with real screenshots, layout controls, borders, splash, spacing, icons, prompt, messages and UI plugins.
---

# Styling

Mi ships six built-in harness presets — defaulting to OpenCode's layout (`opencode` preset) with the `mi` theme — and lets you reshape the CLI interface, customize any prebuilt preset, or save your own. Everything about how Mi looks lives in `~/.config/mi/style.toml`.

- Mi writes the file on first run with every option commented out at its default.
- Saved edits apply immediately.
- An invalid value keeps the previous one and shows a toast with `style.toml:<line>`.
- Unknown keys are warned about once.
- Edit theme and mode from Mi with `/themes`; most of `config.json` with `/settings`.

## Presets

```toml
preset = "opencode"   # opencode | claude | codex | pi | gemini | fx | <name>
```

Each preset sets a distinct layout and visual style. Override any section below in `style.toml` to tweak a prebuilt preset, or save a reusable one in `~/.config/mi/presets/<name>.toml`.

<section class="preset-card" id="preset-opencode">
<div class="preset-head"><h3>opencode (default)</h3><code>preset = "opencode"</code></div>
<p>OpenCode's panel and sidebar look: left session inspector with todos, subagents, files, and context meter, centered Mi icon splash, raised panel surfaces, left accent bars on the prompt and tool blocks, and metadata inside the prompt.</p>
<div class="preset-shots">
<figure class="preset-shot"><figcaption class="preset-cap"><span>opencode</span><span>start / splash</span></figcaption><img src="assets/presets/opencode-splash.svg" alt="Mi opencode preset start screen with centered icon splash and left-bar prompt" loading="lazy"></figure>
<figure class="preset-shot"><figcaption class="preset-cap"><span>opencode</span><span>working session</span></figcaption><img src="assets/presets/opencode-working.svg" alt="Mi opencode preset working session with left sidebar, left-bar tool blocks and diff" loading="lazy"></figure>
</div>
</section>

<section class="preset-card" id="preset-claude">
<div class="preset-head"><h3>claude</h3><code>preset = "claude"</code></div>
<p>Claude Code's single-column flow: no sidebar, compact left-aligned header, horizontal <code>───</code> rules around a transparent <code>❯</code> prompt, <code>●</code> bulleted tool calls, shaded user messages, and model metadata beneath the bottom rule.</p>
<div class="preset-shots">
<figure class="preset-shot"><figcaption class="preset-cap"><span>claude</span><span>start / splash</span></figcaption><img src="assets/presets/claude-splash.svg" alt="Mi claude preset start screen with compact header and ruled prompt" loading="lazy"></figure>
<figure class="preset-shot"><figcaption class="preset-cap"><span>claude</span><span>working session</span></figcaption><img src="assets/presets/claude-working.svg" alt="Mi claude preset working session with bulleted tools and ruled prompt" loading="lazy"></figure>
</div>
</section>

<section class="preset-card" id="preset-codex">
<div class="preset-head"><h3>codex</h3><code>preset = "codex"</code></div>
<p>Codex CLI's quiet single-column layout: compact header, crisp thin single-line box composer with <code>›</code> prompt prefix, plain <code>›</code> user messages, <code>•</code> bulleted tools with framed diffs, and a calm status strip below.</p>
<div class="preset-shots">
<figure class="preset-shot"><figcaption class="preset-cap"><span>codex</span><span>start / splash</span></figcaption><img src="assets/presets/codex-splash.svg" alt="Mi codex preset start screen with compact header and single-box prompt" loading="lazy"></figure>
<figure class="preset-shot"><figcaption class="preset-cap"><span>codex</span><span>working session</span></figcaption><img src="assets/presets/codex-working.svg" alt="Mi codex preset working session with plain user prompt, bulleted tools and single-box composer" loading="lazy"></figure>
</div>
</section>

<section class="preset-card" id="preset-pi">
<div class="preset-head"><h3>pi</h3><code>preset = "pi"</code></div>
<p>Pi's minimal editor layout: no sidebar, no splash, compact spacing, accent <code>───</code> horizontal rules around a flat prompt with no inner metadata clutter, plain inline tool blocks, and a single pinned status bar showing repo, model, context and cost.</p>
<div class="preset-shots">
<figure class="preset-shot"><figcaption class="preset-cap"><span>pi</span><span>start / splash</span></figcaption><img src="assets/presets/pi-splash.svg" alt="Mi pi preset start screen with no splash, bottom ruled editor and single-line status bar" loading="lazy"></figure>
<figure class="preset-shot"><figcaption class="preset-cap"><span>pi</span><span>working session</span></figcaption><img src="assets/presets/pi-working.svg" alt="Mi pi preset working session with compact transcript, ruled editor and pinned status bar" loading="lazy"></figure>
</div>
</section>

<section class="preset-card" id="preset-gemini">
<div class="preset-head"><h3>gemini</h3><code>preset = "gemini"</code></div>
<p>Gemini CLI's framed card layout: single-column with a horizontal-gradient ASCII wordmark splash, rounded <code>╭─╮</code> box prompt with <code>&gt;</code> prefix, rounded user message frames, and rounded tool and diff cards.</p>
<div class="preset-shots">
<figure class="preset-shot"><figcaption class="preset-cap"><span>gemini</span><span>start / splash</span></figcaption><img src="assets/presets/gemini-splash.svg" alt="Mi gemini preset start screen with gradient ASCII splash and rounded box prompt" loading="lazy"></figure>
<figure class="preset-shot"><figcaption class="preset-cap"><span>gemini</span><span>working session</span></figcaption><img src="assets/presets/gemini-working.svg" alt="Mi gemini preset working session with rounded message and tool cards" loading="lazy"></figure>
</div>
</section>

<section class="preset-card" id="preset-fx">
<div class="preset-head"><h3>fx</h3><code>preset = "fx"</code></div>
<p>Vercel <code>fx</code>'s raw Unix CLI look: no sidebar, no splash, no borders, transparent flat surfaces, ASCII glyphs, bare <code>&gt;</code> prompt, plain inline tool output, and a quiet one-line repo and model strip.</p>
<div class="preset-shots">
<figure class="preset-shot"><figcaption class="preset-cap"><span>fx</span><span>start / splash</span></figcaption><img src="assets/presets/fx-splash.svg" alt="Mi fx preset start screen with bare prompt and zero borders" loading="lazy"></figure>
<figure class="preset-shot"><figcaption class="preset-cap"><span>fx</span><span>working session</span></figcaption><img src="assets/presets/fx-working.svg" alt="Mi fx preset working session with borderless plain transcript and bare prompt" loading="lazy"></figure>
</div>
</section>

### Custom presets

Create your own reusable preset in `~/.config/mi/presets/<name>.toml` using the same sections as `style.toml`. Optionally set `preset` at the top to inherit from a built-in preset (`opencode`, `claude`, `codex`, `pi`, `gemini`, or `fx`); omitting it starts from `opencode`'s defaults.

```toml
# ~/.config/mi/presets/compact-claude.toml
preset = "claude"

[spacing]
density = "compact"

[icons]
set = "nerd"
```

Select it in `~/.config/mi/style.toml` — any options set in `style.toml` still win on top:

```toml
# ~/.config/mi/style.toml
preset = "compact-claude"

[borders]
prompt = "rounded"
```

Saved edits to preset files apply immediately, and errors appear in a toast. Naming a file after a built-in preset (such as `presets/claude.toml`) overrides that built-in preset while still letting it inherit from the built-in with `preset = "claude"`.

## [layout]

Reshape Mi's overall CLI chrome without writing code:

```toml
[layout]
sidebar = "auto"            # auto | hide (default inspector visibility when sidebar.inspector is auto)
surfaces = "panel"          # panel | flat (transparent terminal surfaces)
prompt_footer = "inside"    # inside | below | hidden
```

| Key | Values | Effect |
|---|---|---|
| `sidebar` | `auto`, `hide` | Default session inspector visibility when `sidebar.inspector` is `auto` (also toggled with `<leader>b` and `/settings`). |
| `surfaces` | `panel`, `flat` | Raised backgrounds on prompt and tool blocks, or transparent terminal background. |
| `prompt_footer` | `inside`, `below`, `hidden` | Place agent/model/mode metadata inside the prompt box, beneath its border/rule, or hide it (combine with `[prompt] status = ["location", "model", "usage"]`). |

## [colors]

```toml
[colors]
theme = "mi"                # mi (default) | any built-in | system | omarchy | <custom-name>
mode = "auto"               # auto | dark | light
accent = "magenta"          # hex or palette name; feeds TOML and Omarchy themes
border_focused = "accent"
```

| Key | Values |
|---|---|
| `theme` | See [Themes](themes.md). `/themes` writes it. |
| `mode` | `auto`, `dark`, `light`. The mode lock writes it. |
| `accent` | Hex or palette name. Applies to Omarchy and TOML themes. |
| any role below | Hex or palette name |

Roles you can set: `border_focused`, `text`, `muted`, `background`, `panel`, `border`, `selection`, `user_message`, `assistant_text`, `tool`, `reasoning`, `diff_added`, `diff_removed`, `markdown_heading`, `link`, `code`, `error`, `warning`, `success`, `info`.

Colors are hex (`#rgb`, `#rrggbb`, `#rrggbbaa`) or palette names: `accent`, `foreground`, `muted`, `background`, `red`, `yellow`, `orange`, `green`, `cyan`, `blue`, `magenta`, `bright_*`, `selection`, and the rest of Omarchy's `colors.toml` keys. For JSON themes the palette is derived from the theme.

## [borders]

```toml
[borders]
default = ""     # when set: every element not set below
prompt = "bar"
```

Styles: `none`, `single`, `rounded`, `double`, `heavy`, `bar` (left accent bar), `rule` (top and bottom `───` lines), `ascii`.

Elements: `prompt`, `dialog`, `sidebar`, `tool`, `toast`, `user_message`, `code`. `default` fills only the elements you leave unset.

## [splash]

```toml
[splash]
art = "icon"                # icon | text | compact
icon_size = "large"         # large (9 rows) | small (6 rows)
icon_style = "shadow"       # large icon: shadow | bevel | gradient
text = "mi"                 # with art = "text" (block wordmark) or "compact"
art_file = ""               # your own ASCII art; replaces the icon and text
colors = ["accent"]         # one color or gradient stops
gradient = "none"           # none | horizontal | vertical
tagline = "every harness | one interface"   # "" hides it; \n stacks lines
align = "center"            # center | left
show = true                 # false starts straight at the bottom prompt
```

## [spacing]

```toml
[spacing]
density = "comfortable"     # comfortable | compact
transcript_padding = 2      # 0–8
prompt_padding = 2          # 0–8
dialog_padding = 0          # 0–6
sidebar_width = 28          # 20–72
```

`density = "compact"` lowers the defaults to padding 1, sidebar 24 and message spacing 0.

## [icons]

```toml
[icons]
set = "unicode"             # unicode | mi | nerd | ascii
spinner = "braille"         # braille | dots | line | arc | circle | bounce | blocks | none
tool = ""                   # uniform glyph for all tool lines ("" uses the set's per-tool glyphs)
user = ""                   # before user messages (user_style = plain)
assistant = ""              # before the assistant label
```

## [prompt]

```toml
[prompt]
prefix = ""                 # e.g. "❯ ", "› ", "> "
placeholder = "Ask anything… (@ files · / commands · ! shell)"
footer = ["agent", "auto", "model", "harness", "effort", "mode", "limits"]
separator = "·"
status = ["location", "usage", "hints"]
```

| Key | Effect |
|---|---|
| `prefix` | Inline glyph before the input (`"❯ "`, `"› "`, `"> "`, or `""`) |
| `placeholder` | The empty prompt's text (`""` hides it) |
| `footer` | Metadata items, in order: `agent`, `auto`, `model`, `harness`, `effort`, `mode`, `limits` |
| `separator` | Between footer items |
| `status` | Bottom status line items: `location`, `model`, `usage`, `hints` (controls shortcut hints like `ctrl+p commands`) |

## [messages]

```toml
[messages]
user_style = "bar"          # bar | box | background | plain
tool_style = "bar"          # bar | bullet | box | plain
assistant_label = "agent"   # agent | none | your text
timestamps = "off"          # off | on | relative
spacing = 1                 # 0–4
```

Transcript detail controls (`session.verbosity`, `session.toolOutput`, `session.grouping`, `session.thinking`) live in [`config.json`](configuration.md#session-inspector-view).

## [cursor]

```toml
[cursor]
style = "block"             # block | underline | line | default
blinking = true             # no effect when style = "default"
```

## Customizing the CLI interface with plugins

Beyond `style.toml`, you can extend or replace parts of Mi's TUI with local plugins — similar to Pi's extensions and custom status lines.

- Drop plugins into `~/.config/mi/plugins/<name>/` (global, implicitly trusted) or `<project>/.mi/plugins/<name>/` (project-local, requires hash-pinned approval via `/plugins` or `mi trust approve`). Local plugins are auto-discovered without needing an entry in `config.json`.
- Disable any built-in UI piece under [`plugins`](configuration.md#plugins) in `~/.config/mi/config.json` by setting its ID to `false` (for example `{ "mi.home.footer": false, "mi.sidebar.context": false }`).
- Mount your own widgets into Mi's UI slots: `home.footer`, `home.footer.status`, `prompt.footer`, `prompt.footer.status`, `prompt.footer.file`, `session.composer.top`, `session.panel`, `sidebar.content`, `sidebar.footer`, and `app`.

See [Plugins & custom tools](plugins.md) to write host and TUI plugins, [Configuration](configuration.md#plugins) for built-in plugin IDs and options, and [Commands](commands.md#renaming-commands) to rename or hide slash commands.
