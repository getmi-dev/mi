export * as Config from "."

import { createBindingLookup } from "@opentui/keymap/extras"
import { Vcs } from "@opencode/schema/vcs"
import { Schema } from "effect"
import { createContext, onCleanup, type JSX, useContext } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { safeWatch } from "../util/watch"
import { existsSync, lstatSync, realpathSync } from "node:fs"
import path from "path"
import { TuiKeybind } from "./keybind"
import { isAgentWorkspaceMultiplexer } from "../util/terminal-context"

export interface Interface {
  readonly path?: string
  readonly get: () => Promise<Info>
  readonly update: (update: (draft: any) => void) => Promise<Info>
}

export const AttentionSoundName = Schema.Literals([
  "default",
  "question",
  "permission",
  "error",
  "done",
  "subagent_done",
])
export type AttentionSoundName = Schema.Schema.Type<typeof AttentionSoundName>
export type AttentionSoundPaths = Partial<Record<AttentionSoundName, string>>

export const Plugin = Schema.Union([
  Schema.Boolean,
  Schema.Record(Schema.String, Schema.Any),
])

export const DiffSource = Schema.Union([Vcs.Mode, Schema.Literal("turn")])
export type DiffSource = Schema.Schema.Type<typeof DiffSource>

export const Info = Schema.Struct({
  keybinds: Schema.optional(TuiKeybind.KeybindOverrides).annotate({ description: "Custom key bindings" }),
  // Mi: slash command overrides (util/slash-commands.ts).
  commands: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Union([
        Schema.String,
        Schema.Literal(false),
        Schema.Struct({
          name: Schema.optional(Schema.String),
          aliases: Schema.optional(Schema.Array(Schema.String)),
        }),
      ]),
    ),
  ).annotate({
    description:
      "Rename (\"model\"), hide (false) or alias ({ name, aliases }) slash commands, keyed by Mi's name or the harness command's; \"claude:review\" applies to one harness",
  }),
  plugins: Schema.optional(Schema.Record(Schema.String, Plugin)).annotate({
    description:
      "Plugin configuration keyed by plugin ID or package/path: false disables, true enables, object passes options to both host.ts (api.options) and tui.tsx (ctx.options)",
  }),
  instructions: Schema.optional(
    Schema.Record(Schema.String, Schema.Union([Schema.Boolean, Schema.String])),
  ).annotate({
    description:
      'Global AGENTS.md sync settings: optional "source" sets the source AGENTS.md path (defaults to ~/.config/mi/AGENTS.md if present, else ~/.agents/AGENTS.md); harness IDs accept true, false, or a custom target path',
  }),
  skills: Schema.optional(
    Schema.Struct({
      source: Schema.optional(Schema.String).annotate({
        description: "Shared skills source directory; defaults to ~/.agents/skills",
      }),
      builtins: Schema.optional(
        Schema.Union([Schema.Boolean, Schema.Record(Schema.String, Schema.Boolean)]),
      ).annotate({
        description:
          'Configure Mi built-in skills (mi-commit, mi-pr, mi-pr-review, mi-1password): false disables all, or map names to true/false (e.g. { "mi-pr": false }); default true',
      }),
      harnesses: Schema.optional(
        Schema.Record(Schema.String, Schema.Union([Schema.Boolean, Schema.String])),
      ).annotate({
        description:
          "Per-harness skills sync overrides: true forces symlinks, false disables, string sets a custom skills directory path",
      }),
    }),
  ).annotate({
    description: "Built-in Mi skills and cross-harness shared skills sync settings",
  }),
  leader: Schema.optional(
    Schema.Struct({
      timeout: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
        description: "Time in milliseconds to wait for a key after the leader key",
      }),
    }),
  ).annotate({ description: "Leader key behavior" }),
  scroll: Schema.optional(
    Schema.Struct({
      speed: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0.001))).annotate({
        description: "Distance scrolled per input tick",
      }),
      acceleration: Schema.optional(Schema.Boolean).annotate({
        description: "Accelerate scrolling from repeated input",
      }),
    }),
  ).annotate({ description: "Scrolling behavior" }),
  attention: Schema.optional(
    Schema.Struct({
      notifications: Schema.optional(Schema.Boolean).annotate({ description: "Show system notifications" }),
      sound: Schema.optional(Schema.Boolean).annotate({ description: "Play attention sounds" }),
      volume: Schema.optional(
        Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
      ).annotate({ description: "Attention sound volume from 0 to 1" }),
      sounds: Schema.optional(Schema.Record(AttentionSoundName, Schema.optionalKey(Schema.String))).annotate({
        description: "Sound file overrides by attention event",
      }),
    }),
  ).annotate({ description: "System notification and sound settings" }),
  diffs: Schema.optional(
    Schema.Struct({
      source: Schema.optional(DiffSource).annotate({
        description:
          "Initial diff source; defaults to 'branch' (branch and uncommitted changes). 'turn' shows the session's last turn and falls back to 'branch' outside a session",
      }),
      wrap: Schema.optional(Schema.Literals(["word", "none"])).annotate({
        description: "Line wrapping behavior in diff output",
      }),
      tree: Schema.optional(Schema.Boolean).annotate({ description: "Show the diff file tree" }),
      single: Schema.optional(Schema.Boolean).annotate({ description: "Show only the selected file patch" }),
      fullscreen: Schema.optional(Schema.Boolean).annotate({
        description: "Open the diff side panel full screen; remembers the last full screen toggle",
      }),
      view: Schema.optional(Schema.Literals(["auto", "split", "unified"])).annotate({
        description: "Diff layout; 'auto' selects a layout from the available width",
      }),
    }),
  ).annotate({ description: "Diff presentation settings" }),
  worktrees: Schema.optional(
    Schema.Struct({
      location: Schema.optional(Schema.String).annotate({
        description:
          "Where new worktrees go: '~', an absolute path, or a path relative to the repository root; '{repo}' is the repository's directory name. Defaults to Mi's data directory",
      }),
      branchPrefix: Schema.optional(Schema.String).annotate({ description: "Prefix of new worktree branches; defaults to 'mi/'" }),
      cleanup: Schema.optional(
        Schema.Union([Schema.Literals(["merged", "never"]), Schema.Finite.check(Schema.isGreaterThan(0))]),
      ).annotate({
        description:
          "Remove worktrees Mi created once their branch is merged ('merged', default), never, or after this many days without session activity",
      }),
      keepDirty: Schema.optional(Schema.Boolean).annotate({
        description: "Never remove a worktree with uncommitted changes or unpushed commits; defaults to true",
      }),
    }),
  ).annotate({ description: "Worktree location and cleanup" }),
  terminal: Schema.optional(
    Schema.Struct({
      title: Schema.optional(Schema.Boolean).annotate({ description: "Update the terminal window title" }),
      copy: Schema.optional(Schema.Literals(["manual", "select"])).annotate({
        description: "Copy text manually or immediately after selecting it",
      }),
    }),
  ).annotate({ description: "Terminal integration settings" }),
  prompt: Schema.optional(
    Schema.Struct({
      editor: Schema.optional(Schema.Boolean).annotate({
        description: "Include the active editor file or selection as prompt context",
      }),
      paste: Schema.optional(Schema.Literals(["compact", "full"])).annotate({
        description: "Display large pastes as compact placeholders or full text",
      }),
      imagePreview: Schema.optional(Schema.Boolean).annotate({
        description: "Show image attachment previews above the prompt input",
      }),
    }),
  ).annotate({ description: "Prompt input behavior" }),
  sidebar: Schema.optional(
    Schema.Struct({
      inspector: Schema.optional(Schema.Literals(["auto", "show", "hide"])).annotate({
        description:
          "Show compact session inspector (context, limits, todos, subagents, files) always, never, or automatically (hidden inside Herdr, Rex, and cmux)",
      }),
    }),
  ).annotate({ description: "Left sidebar inspector settings" }),
  session: Schema.optional(
    Schema.Struct({
      scrollbar: Schema.optional(Schema.Boolean).annotate({ description: "Show the session transcript scrollbar" }),
      submitScroll: Schema.optional(Schema.Literals(["bottom", "keep"])).annotate({
        description: "Jump to the latest message when sending a prompt, or keep the current transcript position",
      }),
      thinking: Schema.optional(Schema.Literals(["show", "hide"])).annotate({
        description: "Show or hide model reasoning by default",
      }),
      grouping: Schema.optional(Schema.Literals(["auto", "none"])).annotate({
        description: "Group related transcript items automatically or render each item separately",
      }),
      verbosity: Schema.optional(Schema.Literals(["low", "medium", "high"])).annotate({
        description:
          "Transcript detail level: low summarizes each run of tools and thoughts, high opens exploration and instruction groups",
      }),
      toolOutput: Schema.optional(Schema.Literals(["collapsed", "expanded"])).annotate({
        description: "Whether shell and tool output starts collapsed or expanded in the transcript",
      }),
      imagePreview: Schema.optional(Schema.Boolean).annotate({
        description: "Show user attachment and tool-result images in the session transcript",
      }),
      tps: Schema.optional(Schema.Boolean).annotate({
        description: "Show output tokens per second while the model streams",
      }),
      markdown: Schema.optional(Schema.Literals(["source", "rendered"])).annotate({
        description: "Show Markdown syntax markers or conceal them in rendered transcript content",
      }),
      newLocation: Schema.optional(Schema.Literals(["launch", "inherit"])).annotate({
        description: "Start new sessions in the TUI launch directory or inherit the active session location",
      }),
    }),
  ).annotate({ description: "Session transcript presentation settings" }),
  tabs: Schema.optional(
    Schema.Struct({
      mode: Schema.optional(Schema.Literals(["auto", "on", "off"])).annotate({
        description: "Use session tabs always, never, or when the terminal environment supports them",
      }),
      scope: Schema.optional(Schema.Literals(["global", "cwd"])).annotate({
        description: "Share tabs globally or keep a separate set for each working directory",
      }),
      layout: Schema.optional(Schema.Literals(["horizontal", "vertical"])).annotate({
        description: "Show tabs and session info in a left sidebar or a horizontal top strip",
      }),
      indicators: Schema.optional(Schema.Literals(["status", "numbers"])).annotate({
        description: "Show status icons or always show tab numbers",
      }),
    }),
  ).annotate({ description: "Tab strip settings" }),
  debug: Schema.optional(
    Schema.Struct({
      turnTokens: Schema.optional(Schema.Union([Schema.Boolean, Schema.Literal("verbose")])).annotate({
        description: "Show per-turn token usage diagnostics, optionally with tool call inputs",
      }),
    }),
  ).annotate({ description: "Debugging settings" }),
  animations: Schema.optional(Schema.Boolean).annotate({ description: "Enable interface animations" }),
  mouse: Schema.optional(Schema.Boolean).annotate({ description: "Enable terminal mouse capture" }),
  // Mi: default permission mode for new sessions (`--mode` and `MI_MODE` take precedence).
  mode: Schema.optional(Schema.Literals(["ask", "accept-edits", "full-access"])).annotate({
    description: "Default permission mode for new sessions: ask, accept-edits, or full-access (default full-access)",
  }),
  // Mi: OS-level sandbox policy for harnesses that support it (Codex, Claude Code, Muse).
  sandbox: Schema.optional(
    Schema.Union([
      Schema.Literals(["auto", "workspace-write", "read-only", "off"]),
      Schema.Struct({
        mode: Schema.optional(Schema.Literals(["auto", "workspace-write", "read-only", "off"])).annotate({
          description: "OS sandbox mode (default auto: workspace-write unless mode is full-access)",
        }),
        network: Schema.optional(Schema.Boolean).annotate({
          description: "Allow network access inside the OS sandbox (default false when sandboxed)",
        }),
        writable: Schema.optional(Schema.Array(Schema.String)).annotate({
          description: "Additional writable paths outside the workspace",
        }),
      }),
    ]),
  ).annotate({
    description: "OS sandbox policy for harnesses that support one (Codex, Claude Code, Muse)",
  }),
  // Mi: permission rules applied by the host to every harness's approval requests.
  permissions: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Union([
        Schema.Literals(["allow", "deny", "ask"]),
        Schema.Record(Schema.String, Schema.Literals(["allow", "deny", "ask"])),
      ]),
    ),
  ).annotate({
    description:
      'Permission rules for every harness (action map: { "<action>": "allow"|"ask"|"deny" | { "<resource>": "allow"|"ask"|"deny" } }); user deny rules always win over project rules',
  }),
  // Mi: MCP servers; the host adds these servers to every harness session, on top of the harness's own.
  mcp: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Union([
        Schema.Struct({
          type: Schema.Literal("local"),
          command: Schema.Array(Schema.String).annotate({ description: "The command and its arguments" }),
          env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
          enabled: Schema.optional(Schema.Boolean),
        }),
        Schema.Struct({
          type: Schema.Literal("remote"),
          url: Schema.String.annotate({ description: "A streamable HTTP MCP endpoint" }),
          headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
          enabled: Schema.optional(Schema.Boolean),
        }),
      ]),
    ),
  ).annotate({ description: "MCP servers for every harness (read by Mi's host), added to each harness's own servers" }),
  // Mi: privilege elevation prompt strategy for the `sudo` tool (`core/src/sudo.ts`).
  sudo: Schema.optional(Schema.Literals(["auto", "native", "tui"])).annotate({
    description: "Sudo prompt preference for the Mi sudo tool (default auto: native OS dialog when GUI is available, TUI fallback)",
  }),
  // Mi: custom ACP harnesses read by the host (`core/src/drivers/custom-acp.ts`).
  harnesses: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        name: Schema.optional(Schema.String).annotate({ description: "Display name in /models and /harnesses (defaults to the harness ID)" }),
        command: Schema.Array(Schema.String).annotate({ description: "ACP command and its arguments, e.g. [\"kimi\", \"acp\"]" }),
        env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
        signIn: Schema.optional(Schema.String).annotate({ description: "Hint shown when the harness is not signed in" }),
        buildMode: Schema.optional(Schema.String).annotate({ description: "ACP mode ID for build mode (default \"default\")" }),
        reopen: Schema.optional(Schema.Literals(["load", "resume"])).annotate({ description: "How stored sessions reopen (default \"load\")" }),
        steers: Schema.optional(Schema.Boolean).annotate({ description: "Whether mid-turn prompts steer the running turn (default false)" }),
        alwaysSetModel: Schema.optional(Schema.Boolean).annotate({ description: "Always send the model option even when it matches the default" }),
        httpMcpOnly: Schema.optional(Schema.Boolean).annotate({ description: "Send only HTTP MCP servers to this harness, skipping local stdio servers" }),
        authMethodId: Schema.optional(Schema.String).annotate({ description: "ACP authenticate methodId, if the harness requires one" }),
        enabled: Schema.optional(Schema.Boolean),
      }),
    ),
  ).annotate({ description: "Additional custom ACP harnesses (read by Mi's host), shown alongside built-in harnesses" }),
  // Mi: Mi's `subagent` tool and built-in/custom subagent presets (`~/.config/mi/agents/`, `.mi/agents/`).
  subagents: Schema.optional(
    Schema.Union([Schema.Boolean, Schema.Record(Schema.String, Schema.Boolean)]),
  ).annotate({
    description:
      'Configure Mi subagents: false disables the `subagent` tool; an object enables or disables presets by name (e.g. { "worker": false }); default true',
  }),
  // Mi: cheap harness/model for hidden utility turns (fallback session titles and `/improve --ai`).
  writer: Schema.optional(Schema.String).annotate({
    description:
      'harness/model for hidden utility turns (fallback session titles and `/improve` AI refinement), e.g. "claude/haiku"',
  }),
  // Mi: fallback session title generation when a harness does not emit a native title (requires `writer`; default true).
  titles: Schema.optional(Schema.Boolean).annotate({
    description:
      "Generate fallback session titles with `writer` when a harness does not name sessions (default true; requires `writer`)",
  }),
})
export type Info = Schema.Schema.Type<typeof Info>

export type Resolved = Omit<
  Info,
  "attention" | "keybinds" | "leader" | "mouse" | "sidebar" | "session" | "tabs"
> & {
  attention: {
    notifications: boolean
    sound: boolean
    volume: number
    sounds: AttentionSoundPaths
  }
  keybinds: TuiKeybind.BindingLookupView
  leader: { timeout: number }
  mouse: boolean
  sidebar: {
    inspector: "auto" | "show" | "hide"
    inspectorEnabled: boolean
  }
  session: Omit<NonNullable<Info["session"]>, "newLocation" | "tps"> & {
    newLocation: "launch" | "inherit"
    tps: boolean
  }
  tabs: {
    mode: "auto" | "on" | "off"
    enabled: boolean
    scope: "global" | "cwd"
    layout: "horizontal" | "vertical"
    indicators: "status" | "numbers"
  }
}

export function resolve(
  input: Info,
  options: { terminalSuspend: boolean; environment?: Readonly<Record<string, string | undefined>> },
): Resolved {
  const environment = options.environment ?? process.env
  const inWorkspaceMux = isAgentWorkspaceMultiplexer(environment)
  const tabsMode = input.tabs?.mode ?? "auto"
  const inspector = input.sidebar?.inspector ?? "auto"
  const keybinds: TuiKeybind.KeybindOverrides = { ...input.keybinds }
  if (!options.terminalSuspend) {
    keybinds["terminal.suspend"] = "none"
    if (keybinds["input.undo"] === undefined) {
      const inputUndo = TuiKeybind.defaultValue("input.undo")
      keybinds["input.undo"] = ["ctrl+z", ...(typeof inputUndo === "string" ? inputUndo.split(",") : [])]
        .filter((value, index, values) => values.indexOf(value) === index)
        .join(",")
    }
  }

  return {
    ...input,
    attention: {
      notifications: input.attention?.notifications ?? false,
      sound: input.attention?.sound ?? false,
      volume: input.attention?.volume ?? 0.4,
      sounds: input.attention?.sounds ?? {},
    },
    keybinds: createBindingLookup(TuiKeybind.toBindingConfig(TuiKeybind.parse(keybinds)), {
      bindingDefaults: TuiKeybind.bindingDefaults(),
    }),
    leader: { timeout: input.leader?.timeout ?? 2000 },
    mouse: input.mouse ?? true,
    sidebar: {
      inspector,
      // Auto-hide the session inspector inside workspace-managed agent multiplexers (Herdr, Rex, cmux).
      inspectorEnabled: inspector === "show" || (inspector === "auto" && !inWorkspaceMux),
    },
    session: {
      ...input.session,
      newLocation: input.session?.newLocation ?? "launch",
      tps: input.session?.tps ?? true,
    },
    tabs: {
      ...input.tabs,
      mode: tabsMode,
      // Auto-hide built-in tabs inside workspace-managed agent multiplexers (Herdr, Rex, cmux).
      enabled: tabsMode === "on" || (tabsMode === "auto" && !inWorkspaceMux),
      scope: input.tabs?.scope ?? "cwd",
      layout: input.tabs?.layout ?? "vertical",
      indicators: input.tabs?.indicators ?? "status",
    },
  }
}

const ConfigContext = createContext<{
  data: Resolved
  path?: string
  update: Interface["update"]
}>()

export function ConfigProvider(props: {
  config: Resolved
  service?: Interface
  options?: { terminalSuspend: boolean; environment?: Readonly<Record<string, string | undefined>> }
  children: JSX.Element
}) {
  const [config, setConfig] = createStore(props.config)
  const host = props.service
  const resolveOptions = () => props.options ?? { terminalSuspend: true }
  const apply = (info: Info) => setConfig(reconcile(resolve(info, resolveOptions())))
  let pending: Promise<unknown> = Promise.resolve()
  const update: Interface["update"] = async (mutate) => {
    if (!host) throw new Error("Config updates are not available")
    const save = pending.then(async () => {
      const info = await host.update(mutate)
      apply(info)
      return info
    })
    pending = save.catch(() => {})
    return save
  }
  // Mi: debounce reloads and filter directory events to the config file itself so sibling edits (e.g. style.toml) don't reload config.json.
  let reloadTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleReload = () => {
    if (!host) return
    if (reloadTimer) clearTimeout(reloadTimer)
    reloadTimer = setTimeout(() => {
      reloadTimer = undefined
      pending = pending
        .then(() => host.get())
        .then(apply)
        .catch(() => {})
    }, 50)
  }
  const unwatch = host?.path ? subscribeWatchFile(host.path, scheduleReload) : undefined
  onCleanup(() => {
    if (reloadTimer) clearTimeout(reloadTimer)
    unwatch?.()
  })
  return (
    <ConfigContext.Provider value={{ data: config, path: host?.path, update }}>{props.children}</ConfigContext.Provider>
  )
}

type SharedFileWatch = {
  listeners: Set<() => void>
  watchers: ReturnType<typeof safeWatch>[]
}

const sharedFileWatches = new Map<string, SharedFileWatch>()

// Ref-counted wrapper around watchFile so multiple daemon windows sharing a config path share one set of watchers.
function subscribeWatchFile(file: string, reload: () => void): () => void {
  const key = path.resolve(file)
  let entry = sharedFileWatches.get(key)
  if (!entry) {
    const listeners = new Set<() => void>()
    const watchers = watchFile(key, () => {
      for (const listener of listeners) listener()
    })
    entry = { listeners, watchers }
    sharedFileWatches.set(key, entry)
  }
  entry.listeners.add(reload)
  let unsubscribed = false
  return () => {
    if (unsubscribed) return
    unsubscribed = true
    entry.listeners.delete(reload)
    if (entry.listeners.size === 0) {
      if (sharedFileWatches.get(key) === entry) sharedFileWatches.delete(key)
      for (const watcher of entry.watchers) watcher?.close()
    }
  }
}

// Editing a symlinked file's target changes nothing in the link's directory, so also watch the target's directory.
function watchFile(file: string, reload: () => void) {
  const base = path.basename(file)
  const watcher = safeWatch(path.dirname(file), (_event, filename) => {
    if (filename === null || filename === base) reload()
  })
  if (!lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() || !existsSync(file)) return [watcher]
  const target = realpathSync(file)
  if (path.dirname(target) === realpathSync(path.dirname(file))) return [watcher]
  return [
    watcher,
    safeWatch(path.dirname(target), (_event, filename) => {
      if (filename === null || filename === path.basename(target)) reload()
    }),
  ]
}

export function useConfig() {
  const value = useContext(ConfigContext)
  if (!value) throw new Error("ConfigProvider is missing")
  return value
}
