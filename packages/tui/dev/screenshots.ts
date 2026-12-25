// Renders real Mi TUI screenshots (splash + working session) for every built-in preset as crisp SVGs in docs/assets/presets/.
// Run from repo root with: bun run docs:screenshots
import { createTestRenderer } from "@opentui/core/testing"
import { TextAttributes, type CapturedFrame, type RGBA } from "@opentui/core"
import { Effect, FileSystem } from "effect"
import { mkdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Global } from "@opencode/util/global"
import type {
  AgentInfo,
  ModelInfo,
  ProviderInfo,
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageInfo,
} from "@opencode/client"
import { run } from "../src/app"
import type { Config } from "../src/config"
import { PRESETS, type BuiltinPreset } from "../src/style/schema"
import { createEventStream, createFetch, json } from "../test/fixture/tui-client"

const REPO_ROOT = path.resolve(import.meta.dir, "../../..")
const OUT_DIR = path.join(REPO_ROOT, "docs/assets/presets")

const COLS = 112
const ROWS = 33

const directory = "/Users/dev/code/mi-code"
const project = { id: "proj_demo", directory, canonical: directory }
const location = { directory, project }
const now = Date.now()

const agents = [
  { id: "build", name: "build", mode: "primary", hidden: false, permissions: [] },
  { id: "plan", name: "plan", mode: "primary", hidden: false, permissions: [] },
] as unknown as AgentInfo[]

const providers = [
  { id: "claude", name: "Claude Code", activation: "enabled", package: "" },
  { id: "codex", name: "Codex", activation: "enabled", package: "" },
] as unknown as ProviderInfo[]

const model = (providerID: string, id: string, name: string) =>
  ({
    id,
    modelID: id,
    providerID,
    name,
    variants: ["high"],
    capabilities: {},
    cost: [],
    status: "active",
    enabled: true,
    limit: { context: 200_000, output: 64_000 },
    time: { released: 0 },
  }) as unknown as ModelInfo

const models = [model("claude", "claude-opus-4-6", "Claude Opus 4.6"), model("codex", "gpt-5-codex", "GPT-5 Codex")]

const main: SessionInfo = {
  id: "ses_demo_main",
  title: "Fix queue off-by-one",
  projectID: project.id,
  location: { directory },
  agent: "build",
  model: { providerID: "claude", id: "claude-opus-4-6" },
  cost: 0.14,
  tokens: { input: 18_400, output: 1_240, reasoning: 320, cache: { read: 0, write: 0 } },
  time: { created: now - 3 * 60_000, updated: now - 30_000 },
  metadata: { permissionMode: "full-access" },
}

const second: SessionInfo = {
  id: "ses_demo_second",
  title: "Compact left sidebar",
  projectID: project.id,
  location: { directory },
  agent: "build",
  model: { providerID: "codex", id: "gpt-5-codex" },
  cost: 0.08,
  tokens: { input: 9_200, output: 680, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: now - 25 * 60_000, updated: now - 24 * 60_000 },
  metadata: { permissionMode: "accept-edits" },
}

const sessionDiff = `--- a/src/session.ts
+++ b/src/session.ts
@@ -140,3 +140,4 @@ export function drain(queue: string[]) {
   if (queue.length === 0) return
-  while (index <= queue.length) {
+  while (index < queue.length) {
+    const next = queue[index++]
     dispatch(next)
`

const tool = (
  id: string,
  name: string,
  input: Record<string, unknown>,
  output: string,
  metadata: Record<string, unknown> = {},
): SessionMessageAssistant["content"][number] =>
  ({
    type: "tool",
    id,
    name,
    time: { created: now - 150_000, ran: now - 149_000, completed: now - 148_000 },
    state: { status: "completed", input, content: [{ type: "text", text: output }], metadata },
  }) as SessionMessageAssistant["content"][number]

const messages: SessionMessageInfo[] = [
  {
    id: "msg_demo_1",
    type: "user",
    time: { created: now - 2 * 60_000 },
    text: "Fix the off-by-one bound in src/session.ts and re-run the queue tests.",
  },
  {
    id: "msg_demo_2",
    type: "assistant",
    agent: "build",
    model: { providerID: "claude", id: "claude-opus-4-6" },
    time: { created: now - 118_000, completed: now - 113_800 },
    finish: "stop",
    tokens: { input: 18_400, output: 1_240, reasoning: 320, cache: { read: 0, write: 0 } },
    cost: 0.14,
    content: [
      tool("call_read", "read", { path: "src/session.ts", offset: 135, limit: 20 }, "read src/session.ts"),
      tool("call_edit", "edit", { path: "src/session.ts" }, "Edited src/session.ts", {
        files: [
          {
            type: "update",
            file: "src/session.ts",
            filePath: `${directory}/src/session.ts`,
            patch: sessionDiff,
            additions: 2,
            deletions: 1,
          },
        ],
      }),
      {
        type: "text",
        text: "Fixed the loop bound in `src/session.ts` (`index < queue.length`) and re-ran the queue tests — all 14 pass.",
      },
    ],
  },
]

function createDemoFetch() {
  const events = createEventStream()
  return createFetch(async (url, request) => {
    const list = (data: unknown) => json({ location, data })
    if (url.pathname === "/api/info")
      return json({ version: "0.1.0", pid: 0, urls: [], paths: { tmp: os.tmpdir() }, capabilities: {} })
    if (url.pathname === "/api/location") return json(location)
    if (url.pathname === "/api/vcs") return list({ branch: { current: "main", default: "main" } })
    if (url.pathname === "/api/fs/list") return list([])
    if (url.pathname === "/api/agent") return list(agents)
    if (url.pathname === "/api/provider") return list(providers)
    if (url.pathname === "/api/model") return list(models)
    if (url.pathname === "/api/experimental/usage/limits") return list({ workspace: { id: "mi", name: "Mi", usageURL: "" }, budgets: [] })
    if (url.pathname === "/api/session" && request.method === "GET") {
      const parent = url.searchParams.get("parentID")
      return json({ data: parent ? [] : [main, second], cursor: {} })
    }
    const match = url.pathname.match(/^\/api\/session\/([^/]+)(?:\/(.*))?$/)
    if (!match || match[1] === "active") return
    const [, id, rest] = match
    const info = [main, second].find((item) => item.id === id)
    if (!info) return
    if (rest === undefined && request.method === "GET") return json({ data: info })
    if (rest === "message") return json({ data: id === main.id ? messages.toReversed() : [], cursor: {} })
    if (rest === "diff") {
      return json({
        data:
          id === main.id
            ? [{ file: "src/session.ts", before: "", after: "", additions: 2, deletions: 1, status: "modified" }]
            : [],
      })
    }
    if (rest === "inbox" || rest === "form" || rest === "permission") return json({ data: [] })
    if (request.method !== "GET") return new Response(null, { status: 204 })
  }, events)
}

async function capturePreset(preset: BuiltinPreset, view: "splash" | "working"): Promise<CapturedFrame> {
  const root = path.join(os.tmpdir(), `mi-shot-${preset}-${view}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  const configDir = path.join(root, "config")
  await mkdir(configDir, { recursive: true })
  await writeFile(path.join(configDir, "style.toml"), `preset = ${JSON.stringify(preset)}\n[colors]\ntheme = "mi"\nmode = "dark"\n`)

  const setup = await createTestRenderer({ width: COLS, height: ROWS, kittyKeyboard: true, targetFps: 60 })
  await setup.renderer.setupTerminal()
  setup.renderer.start()
  const ready = Promise.withResolvers<void>()
  const calls = createDemoFetch()
  let config: Config.Info = {
    animations: false,
    prompt: { editor: false },
    tabs: { mode: "on", layout: "vertical" },
    session: { verbosity: "high", grouping: "none" },
  }
  const server = Bun.serve({ port: 0, fetch: (request) => calls.fetch(request) })

  const task = Effect.runPromise(
    run({
      app: { name: "mi", version: "0.1.0", channel: "release" },
      server: { endpoint: { url: server.url.toString() }, local: true },
      config: {
        get: async () => config,
        update: async (mutate) => {
          const next = structuredClone(config)
          mutate(next)
          config = next
          return next
        },
      },
      packages: { prepare: async () => ({ directory: "" }) },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: ready.resolve }),
      style: true,
      args: view === "working" ? { sessionID: main.id } : {},
      log: () => {},
    }).pipe(
      Effect.provide(
        Global.layerWith({
          home: "/Users/dev",
          data: path.join(root, "data"),
          cache: path.join(root, "cache"),
          config: configDir,
          state: path.join(root, "state"),
          bin: path.join(root, "cache", "bin"),
          log: path.join(root, "data", "log"),
          repos: path.join(root, "data", "repos"),
          tmp: path.join(root, "tmp"),
        }),
      ),
      Effect.provide(FileSystem.layerNoop({})),
    ),
  )

  try {
    await Promise.race([ready.promise, task])
    await setup.waitForFrame(
      (frame) =>
        view === "working"
          ? frame.includes("Fixed the loop bound") && frame.includes("src/session.ts")
          : frame.includes("Ask anything"),
      { maxPasses: 80 },
    )
    // Let metadata alpha animation and async diff summaries settle cleanly.
    await Bun.sleep(150)
    await setup.renderOnce()
    await setup.waitForVisualIdle({ quietFrames: 2, maxFrames: 20 })
    return setup.captureSpans()
  } finally {
    try {
      if (!setup.renderer.isDestroyed) setup.renderer.destroy()
      await task
    } finally {
      await server.stop()
      await rm(root, { recursive: true, force: true })
    }
  }
}

function hex(color: RGBA): string {
  const byte = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, "0")
  return `#${byte(color.r)}${byte(color.g)}${byte(color.b)}`
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

// Vector rendering for block and box-drawing glyphs so icons, borders, and horizontal rules stay razor-sharp in any browser/font.
function vectorGlyph(ch: string, x: number, y: number, w: number, h: number, color: string): string | undefined {
  const mx = +(x + w / 2).toFixed(2)
  const my = +(y + h / 2).toFixed(2)
  const x0 = +(x - 0.35).toFixed(2)
  const x1 = +(x + w + 0.35).toFixed(2)
  const y0 = +(y - 0.35).toFixed(2)
  const y1 = +(y + h + 0.35).toFixed(2)
  const rx = +x.toFixed(2)
  const ry = +y.toFixed(2)
  const rw = +(w + 0.35).toFixed(2)
  const rh = +(h + 0.35).toFixed(2)
  const hh = +(h / 2 + 0.35).toFixed(2)
  const r = 3
  switch (ch) {
    case "█":
      return `<rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" fill="${color}"/>`
    case "▀":
      return `<rect x="${rx}" y="${ry}" width="${rw}" height="${hh}" fill="${color}"/>`
    case "▄":
      return `<rect x="${rx}" y="${+(y + h / 2).toFixed(2)}" width="${rw}" height="${hh}" fill="${color}"/>`
    case "▌":
      return `<rect x="${rx}" y="${ry}" width="${+(w / 2 + 0.35).toFixed(2)}" height="${rh}" fill="${color}"/>`
    case "▐":
      return `<rect x="${mx}" y="${ry}" width="${+(w / 2 + 0.35).toFixed(2)}" height="${rh}" fill="${color}"/>`
    case "─":
      return `<line x1="${x0}" y1="${my}" x2="${x1}" y2="${my}" stroke="${color}" stroke-width="1"/>`
    case "━":
      return `<line x1="${x0}" y1="${my}" x2="${x1}" y2="${my}" stroke="${color}" stroke-width="2"/>`
    case "│":
      return `<line x1="${mx}" y1="${y0}" x2="${mx}" y2="${y1}" stroke="${color}" stroke-width="1"/>`
    case "┃":
      return `<line x1="${mx}" y1="${y0}" x2="${mx}" y2="${y1}" stroke="${color}" stroke-width="2.2"/>`
    case "╹":
      return `<line x1="${mx}" y1="${y0}" x2="${mx}" y2="${my}" stroke="${color}" stroke-width="2.2"/>`
    case "┌":
      return `<path d="M${mx} ${y1} V${my} H${x1}" fill="none" stroke="${color}" stroke-width="1"/>`
    case "┐":
      return `<path d="M${x0} ${my} H${mx} V${y1}" fill="none" stroke="${color}" stroke-width="1"/>`
    case "└":
      return `<path d="M${mx} ${y0} V${my} H${x1}" fill="none" stroke="${color}" stroke-width="1"/>`
    case "┘":
      return `<path d="M${x0} ${my} H${mx} V${y0}" fill="none" stroke="${color}" stroke-width="1"/>`
    case "╭":
      return `<path d="M${mx} ${y1} V${+(my + r).toFixed(2)} Q${mx} ${my} ${+(mx + r).toFixed(2)} ${my} H${x1}" fill="none" stroke="${color}" stroke-width="1"/>`
    case "╮":
      return `<path d="M${x0} ${my} H${+(mx - r).toFixed(2)} Q${mx} ${my} ${mx} ${+(my + r).toFixed(2)} V${y1}" fill="none" stroke="${color}" stroke-width="1"/>`
    case "╰":
      return `<path d="M${mx} ${y0} V${+(my - r).toFixed(2)} Q${mx} ${my} ${+(mx + r).toFixed(2)} ${my} H${x1}" fill="none" stroke="${color}" stroke-width="1"/>`
    case "╯":
      return `<path d="M${x0} ${my} H${+(mx - r).toFixed(2)} Q${mx} ${my} ${mx} ${+(my - r).toFixed(2)} V${y0}" fill="none" stroke="${color}" stroke-width="1"/>`
    default:
      return undefined
  }
}

function frameToSvg(frame: CapturedFrame, title: string): string {
  const cellW = 8.4
  const cellH = 17
  const padX = 14
  const padY = 12
  const width = Math.ceil(frame.cols * cellW + padX * 2)
  const height = Math.ceil(frame.rows * cellH + padY * 2)

  // Determine canvas background from top-left cell (falls back to Mi dark obsidian).
  const firstBg = frame.lines[0]?.spans[0]?.bg
  const canvasBg = firstBg && firstBg.a > 0 ? hex(firstBg) : "#0c0e14"

  const bgRects: string[] = []
  const shapes: string[] = []
  const texts: string[] = []

  for (let row = 0; row < frame.lines.length; row++) {
    const y = padY + row * cellH
    let col = 0
    for (const span of frame.lines[row]!.spans) {
      const x = padX + col * cellW
      const w = span.width * cellW
      const inverse = (span.attributes & TextAttributes.INVERSE) !== 0
      const fgRgba = inverse ? span.bg : span.fg
      const bgRgba = inverse ? span.fg : span.bg
      const fgColor = fgRgba.a > 0 ? hex(fgRgba) : "#e2e6f0"
      const bgColor = bgRgba.a > 0 ? hex(bgRgba) : undefined

      if (bgColor && bgColor !== canvasBg) {
        bgRects.push(
          `<rect x="${+x.toFixed(2)}" y="${+y.toFixed(2)}" width="${+(w + 0.35).toFixed(2)}" height="${+(cellH + 0.35).toFixed(2)}" fill="${bgColor}"/>`,
        )
      }

      if (span.text.trim().length > 0) {
        const chars = Array.from(span.text)
        const hasVector = chars.some((ch) => vectorGlyph(ch, 0, 0, cellW, cellH, fgColor) !== undefined)
        const bold = (span.attributes & TextAttributes.BOLD) !== 0
        const italic = (span.attributes & TextAttributes.ITALIC) !== 0
        const dim = (span.attributes & TextAttributes.DIM) !== 0
        const underline = (span.attributes & TextAttributes.UNDERLINE) !== 0
        const attrs = [
          `fill="${fgColor}"`,
          bold ? `font-weight="700"` : "",
          italic ? `font-style="italic"` : "",
          dim ? `opacity="0.6"` : "",
          underline ? `text-decoration="underline"` : "",
        ]
          .filter(Boolean)
          .join(" ")

        if (!hasVector) {
          texts.push(
            `<text x="${+x.toFixed(2)}" y="${+(y + 13).toFixed(2)}" ${attrs} xml:space="preserve">${escapeXml(span.text)}</text>`,
          )
        } else {
          let run = ""
          let runCol = col
          const flush = () => {
            if (!run) return
            if (run.trim().length > 0) {
              texts.push(
                `<text x="${+(padX + runCol * cellW).toFixed(2)}" y="${+(y + 13).toFixed(2)}" ${attrs} xml:space="preserve">${escapeXml(run)}</text>`,
              )
            }
            run = ""
          }
          let cur = col
          for (const ch of chars) {
            const glyph = vectorGlyph(ch, padX + cur * cellW, y, cellW, cellH, fgColor)
            if (glyph) {
              flush()
              shapes.push(glyph)
            } else {
              if (!run) runCol = cur
              run += ch
            }
            cur += 1
          }
          flush()
        }
      }
      col += span.width
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXml(title)}">`,
    `<title>${escapeXml(title)}</title>`,
    `<style>text{font-family:"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13.2px;font-variant-ligatures:none;}</style>`,
    `<rect width="${width}" height="${height}" fill="${canvasBg}"/>`,
    ...bgRects,
    ...shapes,
    ...texts,
    `</svg>`,
  ].join("\n")
}

await mkdir(OUT_DIR, { recursive: true })
const started = performance.now()
for (const preset of PRESETS) {
  for (const view of ["splash", "working"] as const) {
    const frame = await capturePreset(preset, view)
    const label = `Mi ${preset} preset — ${view === "splash" ? "start screen" : "working session"}`
    const file = path.join(OUT_DIR, `${preset}-${view}.svg`)
    await writeFile(file, frameToSvg(frame, label))
    console.log(`captured ${path.relative(REPO_ROOT, file)} (${frame.cols}x${frame.rows})`)
  }
}
console.log(`screenshots: ${PRESETS.length * 2} SVGs in ${Math.round(performance.now() - started)} ms`)
process.exit(0)
