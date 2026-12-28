---
title: Themes
section: Configure
order: 3
description: Live gallery of all 24 built-in themes plus custom TOML/JSON themes and live Omarchy colors.
---

# Themes

Mi ships **24 built-in themes** (all previewed live below), plus `system` (your terminal's ANSI palette), live [Omarchy](https://omarchy.org) colors (`omarchy`, updating live on `omarchy theme set`), and custom palettes. Click any swatch or press <kbd>t</kbd> to preview it on this site.

{{themes}}

Pick a theme inside Mi with `/themes` (writes `[colors] theme` in `~/.config/mi/style.toml`). Dual-mode themes follow `[colors] mode` (`auto`, `dark`, `light`); single-mode themes look the same in dark and light mode. See [Styling](styling.md#colors) for color roles and overrides.

## Custom themes

Drop a palette in `~/.config/mi/themes/<name>.toml` or `<project>/.mi/themes/<name>.toml` using Omarchy's `colors.toml` keys (plus an optional `[overrides]` table for any UI token from [Styling `[colors]`](styling.md#colors)):

```toml
background = "#1a1b26"
foreground = "#a9b1d6"
accent = "#7aa2f7"
red = "#f7768e"
yellow = "#e0af68"
green = "#9ece6a"
cyan = "#449dab"
blue = "#7aa2f7"
magenta = "#ad8ee6"
```

Saved edits reload immediately. Native v2 JSON theme files (`base` plus `dark` and/or `light` mode blocks) in `~/.config/mi/themes/` and `<project>/.mi/themes/` also work.
