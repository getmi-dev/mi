import { CliRenderEvents, NativeImage, RGBA, TextAttributes, resolveImageRenderProtocol, type TimerHandle } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, Show, type JSX } from "solid-js"
import { readFileSync } from "node:fs"
import os from "node:os"
import { useRenderer, useTerminalDimensions } from "@opentui/solid"
import { useTheme, useThemes } from "../context/theme"
import { tint } from "../theme/color"
import { useStyle } from "../style/context"
import { artWidth, renderText } from "../style/figlet"
import { iconAspect, iconRows, iconText, rasterizeIcon, renderIcon, type IconCell, type IconRgb } from "../style/icon"
import { paletteColor } from "../style/palette"

const toRgb = (value: RGBA): IconRgb => [Math.round(value.r * 255), Math.round(value.g * 255), Math.round(value.b * 255)]

type Run = { text: string; fg: RGBA; bg?: RGBA; bold: boolean }

function sameColor(a: RGBA | undefined, b: RGBA | undefined) {
  if (a === b) return true
  if (!a || !b) return false
  return a.equals(b)
}

function appendRun(runs: Run[], char: string, fg: RGBA, bg: RGBA | undefined, bold: boolean) {
  const last = runs[runs.length - 1]
  if (last && last.bold === bold && sameColor(last.fg, fg) && sameColor(last.bg, bg)) {
    last.text += char
    return
  }
  runs.push({ text: char, fg, bg, bold })
}

// Mi: the splash comes from style.toml [splash]: the Mi icon, block wordmark, compact header, or an art file,
// in one color or a gradient. The default draws the icon in the theme's accent.
export function Logo() {
  const renderer = useRenderer()
  const theme = useTheme()
  const themes = useThemes()
  const style = useStyle().style
  const splash = () => style.splash
  const dimensions = useTerminalDimensions()

  const readTerminal = () => {
    const resolution = renderer.resolution
    const protocol = resolveImageRenderProtocol("auto", renderer.capabilities, resolution !== null)
    const hasPixels =
      resolution !== null && resolution.width > 0 && resolution.height > 0 && renderer.width > 0 && renderer.height > 0
    const cellWidth = hasPixels ? resolution.width / renderer.width : 0
    const cellHeight = hasPixels ? resolution.height / renderer.height : 0
    const cellAspect = cellWidth > 0 && cellHeight > 0 ? cellHeight / cellWidth : 2
    return { protocol, cellWidth, cellHeight, cellAspect }
  }
  const [terminal, setTerminal] = createSignal(readTerminal(), {
    equals: (a, b) =>
      a.protocol === b.protocol &&
      a.cellWidth === b.cellWidth &&
      a.cellHeight === b.cellHeight &&
      a.cellAspect === b.cellAspect,
  })
  const [imageFailed, setImageFailed] = createSignal(false)

  // OpenTUI learns pixel resolution asynchronously after startup and resizes without a dedicated event.
  // Poll briefly while a graphics-capable terminal has not reported its pixel dimensions yet.
  let poll: TimerHandle | undefined
  let polls = 0
  const stopPoll = () => {
    if (poll) renderer.clock.clearTimeout(poll)
    poll = undefined
  }
  const updateTerminal = () => {
    stopPoll()
    setTerminal(readTerminal())
    const caps = renderer.capabilities
    const wantsPixels = Boolean(caps && caps.multiplexer !== "tmux" && (caps.kitty_graphics || caps.sixel))
    if (renderer.resolution || !wantsPixels || polls++ >= 40) return
    poll = renderer.clock.setTimeout(updateTerminal, 250)
  }
  const restartTerminal = () => {
    polls = 0
    updateTerminal()
  }
  restartTerminal()
  renderer.on(CliRenderEvents.CAPABILITIES, restartTerminal)
  renderer.on(CliRenderEvents.RESIZE, restartTerminal)
  onCleanup(() => {
    renderer.off(CliRenderEvents.CAPABILITIES, restartTerminal)
    renderer.off(CliRenderEvents.RESIZE, restartTerminal)
    stopPoll()
  })

  createEffect(() => {
    terminal().protocol
    splash().art
    splash().icon_size
    splash().icon_style
    setImageFailed(false)
  })

  const color = (value: string) => {
    if (value === "muted") return theme.text.muted
    if (value === "foreground" || value === "text") return theme.text.base
    const hex = paletteColor(themes.palette(), value)
    return hex ? RGBA.fromHex(hex) : theme.text.base
  }

  const colorStops = createMemo(() => splash().colors.map(color))

  const art = createMemo(() => {
    const options = splash()
    if (options.art_file) {
      try {
        const file = options.art_file.replace(/^~(?=$|\/)/, os.homedir())
        const lines = readFileSync(file, "utf8").replace(/\s+$/, "").split("\n")
        return { lines, shadow: false, text: "", custom: true }
      } catch {}
    }
    if (options.art === "icon") {
      const cells = renderIcon(options.icon_size, options.icon_style)
      return { lines: iconText(cells), shadow: false, text: "", custom: true, cells }
    }
    if (options.art === "compact") {
      const label = options.text || "mi"
      return { lines: [`◆ ${label}`], shadow: false, text: label, custom: true, compact: true }
    }
    return { ...renderText(options.text), text: options.text, custom: false }
  })

  const cellColor = (row: number, column: number, rows: number, width: number) => {
    const options = splash()
    const stops = colorStops()
    if (options.gradient === "none" || stops.length < 2) {
      return { fg: stops[0] ?? theme.text.base, bold: true }
    }
    const t = options.gradient === "vertical" ? row / Math.max(1, rows - 1) : column / Math.max(1, width - 1)
    const scaled = t * (stops.length - 1)
    const index = Math.min(stops.length - 2, Math.floor(scaled))
    return { fg: tint(stops[index]!, stops[index + 1]!, scaled - index), bold: true }
  }

  const renderRuns = (runs: Run[]): JSX.Element => (
    <text selectable={false} wrapMode="none">
      {runs.map((run) => (
        <span
          style={{
            fg: run.fg,
            ...(run.bg ? { bg: run.bg } : {}),
            ...(run.bold ? { attributes: TextAttributes.BOLD } : {}),
          }}
        >
          {run.text}
        </span>
      ))}
    </text>
  )

  const renderLine = (line: string, row: number, rows: number, width: number, shadow: boolean): JSX.Element => {
    const runs: Run[] = []
    const chars = Array.from(line)
    for (let column = 0; column < chars.length; column++) {
      const char = chars[column]!
      const { fg, bold } = cellColor(row, column, rows, width)
      if (shadow && (char === "_" || char === "^" || char === "~")) {
        const shade = tint(theme.background.base, fg, 0.25)
        if (char === "_") appendRun(runs, " ", fg, shade, bold)
        else if (char === "^") appendRun(runs, "▀", fg, shade, bold)
        else appendRun(runs, "▀", shade, undefined, bold)
        continue
      }
      appendRun(runs, char, fg, undefined, bold)
    }
    return renderRuns(runs)
  }

  // The icon's half blocks: each tone shades the splash color at the cell, lighter towards white, darker towards
  // the background.
  const renderCells = (cells: IconCell[], row: number, rows: number, width: number): JSX.Element => {
    const white = RGBA.fromInts(255, 255, 255)
    const shade = (base: RGBA, tone: number) =>
      tone < 0 ? tint(base, white, -tone * 0.45) : tint(base, theme.background.base, tone * 0.6)
    const runs: Run[] = []
    for (let column = 0; column < cells.length; column++) {
      const cell = cells[column]!
      const { fg } = cellColor(row, column, rows, width)
      const cellFg = cell.fg === undefined ? fg : shade(fg, cell.fg)
      const cellBg = cell.bg === undefined ? undefined : shade(fg, cell.bg)
      appendRun(runs, cell.char, cellFg, cellBg, false)
    }
    return renderRuns(runs)
  }

  // Too wide for the terminal: fall back to plain text.
  const layout = createMemo((): { lines: string[]; shadow: boolean; cells?: IconCell[][] } => {
    const current = art()
    const available = dimensions().width - 4
    if (artWidth(current.lines) <= available)
      return { lines: current.lines, shadow: current.shadow, cells: "cells" in current ? current.cells : undefined }
    return { lines: [current.text || "mi"], shadow: false }
  })

  // Anti-aliased pixel rendering of assets/icon/mi.svg on Kitty/Sixel terminals; falls back to half blocks elsewhere.
  const pixelLogo = createMemo(() => {
    if (imageFailed()) return undefined
    const options = splash()
    if (options.art_file || options.art !== "icon") return undefined
    const term = terminal()
    if (term.protocol === "blocks") return undefined

    const rows = iconRows(options.icon_size, options.icon_style)
    const aspect = iconAspect(options.icon_size, options.icon_style)
    const cols = Math.ceil(rows * aspect * term.cellAspect)
    if (cols > dimensions().width - 4) return undefined

    const pixelHeight =
      term.cellHeight > 0 ? Math.min(512, Math.max(96, Math.round(rows * term.cellHeight))) : rows * 32
    const pixelWidth = Math.max(1, Math.round(pixelHeight * aspect))
    const colors = colorStops().map(toRgb)
    const background = toRgb(theme.background.base)
    const bitmap = rasterizeIcon({
      width: pixelWidth,
      height: pixelHeight,
      size: options.icon_size,
      style: options.icon_style,
      colors,
      gradient: options.gradient,
      background,
      // Composite onto the theme background whenever it is opaque, so Kitty terminals whose default
      // background differs from the TUI theme (e.g. Herdr) do not show through transparent pixels.
      opaqueBackground: term.protocol === "sixel" || theme.background.base.a > 0,
    })
    try {
      const image = NativeImage.fromRgba(bitmap.pixels, bitmap.width, bitmap.height)
      onCleanup(() => {
        try {
          image.dispose()
        } catch {}
      })
      return { image, cols, rows }
    } catch {
      return undefined
    }
  })

  const visible = () => {
    const rows = pixelLogo()?.rows ?? layout().lines.length
    return dimensions().height >= rows + 8
  }

  return (
    <Show when={visible()}>
      <Show
        when={"compact" in art() && art().compact}
        fallback={
          <Show
            when={pixelLogo()}
            fallback={
              <box>
                <For each={layout().lines}>
                  {(line, row) => {
                    const cells = () => layout().cells?.[row()]
                    const rows = () => layout().lines.length
                    const width = () => artWidth(layout().lines)
                    return (
                      <box flexDirection="row">
                        {cells()
                          ? renderCells(cells()!, row(), rows(), width())
                          : renderLine(line, row(), rows(), width(), layout().shadow)}
                      </box>
                    )
                  }}
                </For>
              </box>
            }
          >
            {(logo) => (
              <image
                id="splash-logo-image"
                source={logo().image}
                fit="fit"
                protocol="auto"
                width={logo().cols}
                height={logo().rows}
                onError={() => setImageFailed(true)}
              />
            )}
          </Show>
        }
      >
        <text selectable={false} wrapMode="none">
          <span style={{ fg: colorStops()[0] ?? theme.hue.accent[500], attributes: TextAttributes.BOLD }}>◆ </span>
          <span style={{ fg: theme.text.base, attributes: TextAttributes.BOLD }}>{art().text}</span>
        </text>
      </Show>
    </Show>
  )
}
