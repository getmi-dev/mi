// What a tool call asks to do, in OpenCode's permission terms: an action and its resources. Drivers report tool
// calls by Mi's tool names (OpenCode's: bash, read, edit, write, glob, grep, webfetch, websearch, task) or the
// harness's own, with the harness's input; both are understood here.
import nodePath from "node:path"
import { homedir } from "node:os"

export interface Subject {
  readonly action: string
  /** Shell commands one per simple command; paths relative to the session's directory when inside it. */
  readonly resources: ReadonlyArray<string>
  /** Directories outside the session's directory the request reaches, as `dir/*` (`external_directory`). */
  readonly external: ReadonlyArray<string>
  /** Patterns "Allow always" approves for the session. */
  readonly save: ReadonlyArray<string>
  /**
   * Files a shell command reads with a plain file reader (`cat .env`), checked as `read` too: harnesses without a
   * read tool (Codex) read through the shell, and `read` rules should still hold.
   */
  readonly reads?: { readonly resources: ReadonlyArray<string>; readonly external: ReadonlyArray<string> }
  /**
   * Files a shell command writes or modifies (output redirections `> .env`, `rm`, `mv`, `cp`, `tee`, `sed -i`, …),
   * checked as `edit` and `external_directory` too.
   */
  readonly writes?: { readonly resources: ReadonlyArray<string>; readonly external: ReadonlyArray<string> }
  readonly metadata: Record<string, unknown>
  /** Why this request always goes to the user (questions to the user, sandbox grants); a deny still applies. */
  readonly askReason?: string
  /**
   * Why Mi can't fully read the request (an opaque command, a call without details). A deny rule for its
   * action could apply to what it hides, so with one configured the request asks instead of being allowed.
   */
  readonly unverifiable?: string
}

/** The subject of a call to `tool` with `input`, for a session working in `directory`. */
export function subjectFor(tool: string, input: Record<string, unknown>, directory: string): Subject {
  const name = tool.toLowerCase().replaceAll(/[\s_-]/g, "")
  const text = (...keys: string[]) =>
    keys.map((key) => input[key]).find((value): value is string => typeof value === "string" && value.trim() !== "")
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool) ?? /^mcp:([^:]+):(.+)$/.exec(tool)
  if (mcp) return simple(`${mcp[1]}_${mcp[2]}`, "*", ["*"], { input })
  switch (name) {
    case "bash":
    case "shell": {
      const base = text("command") ? shell(text("command")!, directory) : unverifiable("shell", "the command is missing")
      const unsandboxed = text("unsandboxed")
      return unsandboxed ? { ...base, save: [], askReason: unsandboxed } : base
    }
    case "read":
    case "ls":
    case "notebookread": {
      const paths = Array.isArray(input.paths) ? input.paths.filter((item): item is string => typeof item === "string") : []
      const file = text("file_path", "filePath", "path", "notebook_path")
      const all = file ? [file, ...paths] : paths
      return all.length ? files("read", all, directory, { filepath: all[0] }) : unverifiable("read", "the path is missing")
    }
    case "edit":
    case "multiedit":
    case "write":
    case "notebookedit": {
      const paths = Array.isArray(input.paths) ? input.paths.filter((item): item is string => typeof item === "string") : []
      const file = text("file_path", "filePath", "path", "notebook_path")
      const all = file ? [file, ...paths] : paths
      return all.length
        ? files("edit", all, directory, { filepath: all[0], ...(text("diff") ? { diff: text("diff") } : {}) })
        : unverifiable("edit", "the path is missing")
    }
    case "glob":
    case "grep": {
      const pattern = text("pattern") ?? "*"
      return simple(name, pattern, ["*"], { pattern })
    }
    case "webfetch":
      return text("url") ? web("webfetch", text("url")!) : unverifiable("webfetch", "the URL is missing")
    case "websearch":
      return text("query") ? web("websearch", text("query")!) : unverifiable("websearch", "the query is missing")
    case "task":
    case "agent":
    case "subagent": {
      const agent = text("subagent_type", "agent") ?? "general"
      return simple("subagent", agent, [agent], { description: text("description") })
    }
    case "skill":
    case "loadskill":
    case "useskill": {
      const skill = text("skill", "name", "skill_name", "id") ?? "*"
      return simple("skill", skill, [skill], { skill })
    }
    case "permission": {
      const reason = text("reason")
      return {
        ...simple("permission", "*", [], { ...(reason ? { reason } : {}), input }),
        askReason: reason ?? "the agent requested additional permissions",
      }
    }
    default: {
      const normalized = tool.trim().toLowerCase()
      return simple(normalized || "tool", "*", ["*"], { input })
    }
  }
}

const unverifiable = (action: string, why: string): Subject => ({
  action,
  resources: ["*"],
  external: [],
  save: [],
  metadata: {},
  unverifiable: why,
})

const simple = (action: string, resource: string, save: string[], metadata: Record<string, unknown>): Subject => ({
  action,
  resources: [resource],
  external: [],
  save,
  metadata: Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined)),
})

const web = (action: "webfetch" | "websearch", value: string) =>
  action === "webfetch" ? simple(action, value, site(value), { url: value }) : simple(action, value, ["*"], { query: value })

/** OpenCode's `Permission.site`: "Allow always" for a URL approves its site. */
export function site(url: string) {
  const origin = /^https?:\/\/[^/\\?#@\s*]+(?=[/\\?#]|$)/i.exec(url)?.[0]
  if (origin) return [origin, `${origin}/*`]
  return /[*?]/.test(url) ? [] : [url]
}

// ── Files ─────────────────────────────────────────────────────────────────────────────────────

const expandHome = (file: string) => (file === "~" ? homedir() : file.startsWith("~/") ? nodePath.join(homedir(), file.slice(2)) : file)

/** A path as rules see it: relative to `directory` inside it, absolute outside, with `/` separators. */
export function pathResource(directory: string, file: string) {
  const expanded = expandHome(file)
  const absolute = nodePath.resolve(directory, expanded)
  const relative = nodePath.relative(directory, absolute)
  const inside = !relative.startsWith("..") && !nodePath.isAbsolute(relative)
  return {
    resource: (inside ? relative || "." : absolute).replaceAll("\\", "/"),
    external: inside ? undefined : `${nodePath.dirname(absolute).replaceAll("\\", "/")}/*`,
  }
}

function files(action: "read" | "edit", paths: ReadonlyArray<string>, directory: string, metadata: Record<string, unknown>): Subject {
  const resolved = paths.filter(Boolean).map((file) => pathResource(directory, file))
  return {
    action,
    resources: resolved.map((item) => item.resource),
    external: [...new Set(resolved.flatMap((item) => (item.external ? [item.external] : [])))],
    // OpenCode's "always" for a file action covers every file.
    save: ["*"],
    metadata,
  }
}

// ── Shell ─────────────────────────────────────────────────────────────────────────────────────

function shell(command: string, directory: string): Subject {
  const parsed = parseShell(command)
  if (parsed.opaque)
    return {
      action: "shell",
      resources: [command],
      external: [],
      save: [],
      metadata: { command },
      unverifiable: `Mi can't split this command (${parsed.opaque})`,
    }
  const reads = parsed.commands.flatMap((item) => item.reads ?? []).map((file) => pathResource(directory, file))
  const readExternal = [...new Set([...reads.flatMap((item) => (item.external ? [item.external] : [])), ...(parsed.unknownCwdReads ? ["*"] : [])])]
  const writes = parsed.commands.flatMap((item) => item.writes ?? []).map((file) => pathResource(directory, file))
  const writeExternal = [...new Set([...writes.flatMap((item) => (item.external ? [item.external] : [])), ...(parsed.unknownCwdWrites ? ["*"] : [])])]
  const dirExternal = [
    ...new Set(
      parsed.commands
        .flatMap((item) => item.dirs ?? [])
        .map((dir) => pathResource(directory, dir))
        .flatMap((item) => (item.external ? [item.external] : [])),
    ),
  ]
  return {
    action: "shell",
    resources: parsed.commands.map((item) => item.resource),
    external: dirExternal,
    save: [...new Set(parsed.commands.map((item) => item.save))],
    metadata: { command },
    ...(parsed.unknownCwd ? { unverifiable: "working directory changed to an unresolvable path" } : {}),
    ...(reads.length
      ? {
          reads: {
            resources: reads.map((item) => item.resource),
            external: readExternal,
          },
        }
      : {}),
    ...(writes.length
      ? {
          writes: {
            resources: writes.map((item) => item.resource),
            external: writeExternal,
          },
        }
      : {}),
  }
}

/** Programs that only read the files they name. */
const READERS = new Set("cat tac head tail less more bat nl strings xxd od hexdump base64 wc".split(" "))
const DEV_SINKS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"])

/** Output redirection targets (`> file`, `>> file`, `2>file`, `&>file`), ignoring `/dev/null` and fd dups (`>&2`). */
function redirectionWritesOf(words: ReadonlyArray<string>): string[] {
  const files: string[] = []
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!
    if (/^\d*>&\d+$/.test(word) || word === ">&-" || /^\d*>&-$/.test(word)) continue
    const separate = /^(?:\d*|&)>>?\|?$/.test(word)
    if (separate) {
      const target = words[index + 1]
      if (target && !DEV_SINKS.has(target) && !/^&\d+$/.test(target)) files.push(target)
      index++
      continue
    }
    const attached = /^(?:\d*|&)>>?\|?(.+)$/.exec(word)
    if (attached) {
      const target = attached[1]!
      if (!DEV_SINKS.has(target) && !/^&\d+$/.test(target)) files.push(target)
    }
  }
  return files
}

/** Command arguments excluding redirections and their targets. */
function argsWithoutRedirections(words: ReadonlyArray<string>): string[] {
  const out: string[] = []
  for (let index = 1; index < words.length; index++) {
    const word = words[index]!
    if (/^\d*[<>]/.test(word) || /^&>>?/.test(word) || word === "<<<") {
      if (/^(?:\d*|&)[<>]+\|?&?$/.test(word) || word === "<<<") index++
      continue
    }
    out.push(word)
  }
  return out
}

/** Files modified or removed by common file-mutating shell commands and redirections. */
function writesOf(words: ReadonlyArray<string>): string[] {
  const files = redirectionWritesOf(words)
  const program = words[0]?.split("/").at(-1) ?? ""
  const args = argsWithoutRedirections(words)
  const positional = (valueFlags?: RegExp) => {
    const out: string[] = []
    let literal = false
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (!literal && arg === "--") {
        literal = true
        continue
      }
      if (!literal && arg.startsWith("-") && arg !== "-") {
        if (valueFlags?.test(arg)) i++
        continue
      }
      out.push(arg)
    }
    return out
  }
  switch (program) {
    case "rm":
    case "rmdir":
    case "touch":
      files.push(...positional(/^-[dt]$/))
      break
    case "tee":
      files.push(...positional().filter((arg) => arg !== "-"))
      break
    case "truncate":
      files.push(...positional(/^-[sr]$/))
      break
    case "chmod":
    case "chown": {
      const pos = positional(/^--reference$/)
      // First positional is mode/owner unless `--reference=...` was passed.
      const hasRef = args.some((arg) => arg === "--reference" || arg.startsWith("--reference="))
      files.push(...(hasRef ? pos : pos.slice(1)))
      break
    }
    case "cp": {
      const pos = positional(/^-[tS]$/)
      const tIdx = args.findIndex((arg) => arg === "-t" || arg === "--target-directory")
      if (tIdx >= 0 && args[tIdx + 1]) files.push(args[tIdx + 1]!)
      else if (pos.length >= 2) files.push(pos[pos.length - 1]!)
      break
    }
    case "mv": {
      const pos = positional(/^-[tS]$/)
      const tIdx = args.findIndex((arg) => arg === "-t" || arg === "--target-directory")
      if (tIdx >= 0 && args[tIdx + 1]) files.push(...pos, args[tIdx + 1]!)
      else files.push(...pos)
      break
    }
    case "find": {
      let i = 0
      const roots: string[] = []
      let seenExpr = false
      let hasDelete = false
      while (i < args.length) {
        const arg = args[i]!
        if (!seenExpr && (arg === "-H" || arg === "-L" || arg === "-P" || arg === "-O0" || arg === "-O1" || arg === "-O2" || arg === "-O3")) {
          i++
          continue
        }
        if (!seenExpr && arg === "-D") {
          i += 2
          continue
        }
        if (!seenExpr && !arg.startsWith("-") && arg !== "!" && arg !== "(" && arg !== ")") {
          roots.push(arg)
          i++
          continue
        }
        seenExpr = true
        if (arg === "-delete") {
          hasDelete = true
        } else if (arg === "-fprint" || arg === "-fprint0" || arg === "-fls") {
          if (args[i + 1]) files.push(args[i + 1]!)
          i++
        } else if (arg === "-fprintf") {
          if (args[i + 1]) files.push(args[i + 1]!)
          i += 2
        }
        i++
      }
      if (hasDelete) files.push(...(roots.length ? roots : ["."]))
      break
    }
    case "sed": {
      const inPlace = args.some((arg) => arg === "-i" || arg.startsWith("-i") || arg === "--in-place" || arg.startsWith("--in-place="))
      if (inPlace) {
        const hasExplicitScript = args.some((arg) => arg === "-e" || arg === "-f" || arg.startsWith("-e") || arg.startsWith("-f"))
        const pos = positional(/^-[ef]$/)
        files.push(...(hasExplicitScript ? pos : pos.slice(1)))
      }
      break
    }
    case "perl": {
      const inPlace = args.some((arg) => /^-[a-zA-Z]*i/.test(arg))
      if (inPlace) {
        const hasCode = args.some((arg) => arg === "-e" || arg === "-E" || arg.startsWith("-e") || arg.startsWith("-E"))
        const pos = positional(/^-[eEI]$/)
        files.push(...(hasCode ? pos : pos.slice(1)))
      }
      break
    }
  }
  return files
}

/** Strips git global flags before the subcommand (`git -C repo push` -> `git push`) and records `-C` / `--git-dir` paths. */
function normalizeGit(simple: ReadonlyArray<string>): { normalized: ReadonlyArray<string>; dirs: string[]; dynamicDir: boolean } {
  const program = simple[0]?.split("/").at(-1) ?? ""
  if (program !== "git" || simple.length < 2) return { normalized: simple, dirs: [], dynamicDir: false }
  const dirs: string[] = []
  let dynamicDir = false
  let i = 1
  const valueFlags = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix"])
  const boolFlags = new Set([
    "-p",
    "--paginate",
    "-P",
    "--no-pager",
    "--bare",
    "--no-replace-objects",
    "--literal-pathspecs",
    "--glob-pathspecs",
    "--noglob-pathspecs",
    "--icase-pathspecs",
    "--no-optional-locks",
    "--no-lazy-fetch",
  ])
  while (i < simple.length) {
    const arg = simple[i]!
    if (arg === "--") {
      i++
      break
    }
    if (!arg.startsWith("-")) break
    if (valueFlags.has(arg)) {
      const val = simple[i + 1]
      if (val !== undefined && (arg === "-C" || arg === "--git-dir" || arg === "--work-tree")) {
        if (isDynamicTarget(val)) dynamicDir = true
        else dirs.push(val)
      }
      i += val !== undefined ? 2 : 1
      continue
    }
    if (arg.startsWith("--git-dir=") || arg.startsWith("--work-tree=") || arg.startsWith("-C")) {
      const val = arg.startsWith("-C") ? arg.slice(2) : arg.slice(arg.indexOf("=") + 1)
      if (val) {
        if (isDynamicTarget(val)) dynamicDir = true
        else dirs.push(val)
      }
      i++
      continue
    }
    if (boolFlags.has(arg) || arg.startsWith("-c") || arg.startsWith("--config-env=") || arg.startsWith("--namespace=")) {
      i++
      continue
    }
    break
  }
  if (i === 1 || i >= simple.length) return { normalized: simple, dirs, dynamicDir }
  return { normalized: [simple[0]!, ...simple.slice(i)], dirs, dynamicDir }
}

/** The files a plain reader names: its arguments that aren't options, option values or redirections. */
function readsOf(words: ReadonlyArray<string>) {
  const program = words[0]?.split("/").at(-1) ?? ""
  if (!READERS.has(program)) return undefined
  const files: string[] = []
  for (let index = 1; index < words.length; index++) {
    const word = words[index]!
    if (/^\d*[<>]/.test(word) || word === "<<<") {
      // A redirection's target follows it unless attached (`>out`); input redirections are reads too.
      const target = /^\d*<$/.test(word) ? words[index + 1] : /^\d*<(.+)$/.exec(word)?.[1]
      if (target) files.push(target)
      if (/^\d*[<>]+&?$/.test(word) || word === "<<<") index++
      continue
    }
    if (word.startsWith("-")) {
      // `head -n 5`, `tail -c 10`: options that take a value.
      if (/^-[nc]$/.test(word)) index++
      continue
    }
    files.push(word)
  }
  return files
}

export interface ParsedShell {
  readonly commands: ReadonlyArray<{
    resource: string
    save: string
    reads?: ReadonlyArray<string>
    writes?: ReadonlyArray<string>
    dirs?: ReadonlyArray<string>
  }>
  /** Why the command can't be split into simple commands (OpenCode treats these as opaque too). */
  readonly opaque?: string
  /** A command ran after an unresolvable working-directory change (`cd $DIR`, `cd -`). */
  readonly unknownCwd?: boolean
  /** A relative file read occurred after an unresolvable working-directory change. */
  readonly unknownCwdReads?: boolean
  /** A relative file write occurred after an unresolvable working-directory change. */
  readonly unknownCwdWrites?: boolean
}

const SEPARATORS = ["&&", "||", "|&", ";;", ";", "|", "&", "\n"]
const SHELLS = new Set(["bash", "sh", "zsh", "dash"])
const COMPOUND = new Set(["for", "case", "select", "function", "while", "until", "coproc", "eval"])
const PREFIX_KEYWORDS = new Set(["if", "then", "else", "elif", "do", "!", "time"])
const CLOSERS = new Set(["fi", "done", "esac"])
const CWD = new Set(["cd", "pushd", "popd", "chdir"])
const MAX_SHELL_DEPTH = 5
const isAssignment = (word: string) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)
const isRedirectionToken = (word: string) => /^\d*[<>]/.test(word) || /^&>>?/.test(word) || word === "<<<"
const stripPath = (word: string) => word.split("/").at(-1) || word
const isRelativePath = (file: string) => file !== "~" && !file.startsWith("~/") && !nodePath.isAbsolute(file)
const isDynamicTarget = (arg: string) => arg === "-" || /[$*?[\]`]/.test(arg) || (arg.startsWith("~") && arg !== "~" && !arg.startsWith("~/"))

/** Unwraps common command prefix runners (`env`, `command`, `nohup`, `nice`, `timeout`, `exec`, `stdbuf`) and strips executable paths (`/bin/rm` -> `rm`). */
function unwrapPrefixRunners(input: ReadonlyArray<string>): {
  words: ReadonlyArray<string>
  dirs: string[]
  dynamicDir: boolean
  opaque?: string
} {
  let words = input
  const dirs: string[] = []
  let dynamicDir = false
  for (let steps = 0; steps < 16 && words.length > 0; steps++) {
    while (words.length && (isAssignment(words[0]!) || PREFIX_KEYWORDS.has(words[0]!))) words = words.slice(1)
    if (words.length === 0) break
    const program = stripPath(words[0]!)
    if (program === "env") {
      let i = 1
      let sawSplitString = false
      while (i < words.length) {
        const arg = words[i]!
        if (arg === "--") {
          i++
          break
        }
        if (arg === "-S" || arg === "--split-string" || arg.startsWith("-S") || arg.startsWith("--split-string=")) {
          sawSplitString = true
          break
        }
        if (arg === "-u" || arg === "--unset" || arg === "-P" || arg === "--default-signal" || arg === "--ignore-signal" || arg === "--block-signal") {
          i += words[i + 1] !== undefined ? 2 : 1
          continue
        }
        if (arg === "-C" || arg === "--chdir") {
          const val = words[i + 1]
          if (val !== undefined) {
            if (isDynamicTarget(val)) dynamicDir = true
            else dirs.push(val)
          }
          i += val !== undefined ? 2 : 1
          continue
        }
        if (arg.startsWith("--chdir=") || (arg.startsWith("-C") && arg.length > 2)) {
          const val = arg.startsWith("-C") ? arg.slice(2) : arg.slice(arg.indexOf("=") + 1)
          if (val) {
            if (isDynamicTarget(val)) dynamicDir = true
            else dirs.push(val)
          }
          i++
          continue
        }
        if (arg.startsWith("-") && arg !== "-") {
          i++
          continue
        }
        if (isAssignment(arg)) {
          i++
          continue
        }
        break
      }
      if (sawSplitString) return { words, dirs, dynamicDir, opaque: "env -S" }
      while (i < words.length && isAssignment(words[i]!)) i++
      if (i < words.length && !isRedirectionToken(words[i]!)) {
        words = words.slice(i)
        continue
      }
      break
    }
    if (program === "command") {
      let i = 1
      let queryOnly = false
      while (i < words.length) {
        const arg = words[i]!
        if (arg === "--") {
          i++
          break
        }
        if (arg === "-v" || arg === "-V" || /^-[a-zA-Z]*[vV]/.test(arg)) {
          queryOnly = true
          break
        }
        if (arg.startsWith("-") && arg !== "-") {
          i++
          continue
        }
        break
      }
      if (!queryOnly && i < words.length && !isRedirectionToken(words[i]!)) {
        words = words.slice(i)
        continue
      }
      break
    }
    if (program === "nohup") {
      let i = 1
      if (words[i] === "--") i++
      if (i < words.length && !isRedirectionToken(words[i]!)) {
        words = words.slice(i)
        continue
      }
      break
    }
    if (program === "nice") {
      let i = 1
      while (i < words.length) {
        const arg = words[i]!
        if (arg === "--") {
          i++
          break
        }
        if (arg === "-n" || arg === "--adjustment") {
          i += words[i + 1] !== undefined ? 2 : 1
          continue
        }
        if (arg.startsWith("-") && arg !== "-") {
          i++
          continue
        }
        break
      }
      if (i < words.length && !isRedirectionToken(words[i]!)) {
        words = words.slice(i)
        continue
      }
      break
    }
    if (program === "timeout") {
      let i = 1
      while (i < words.length) {
        const arg = words[i]!
        if (arg === "--") {
          i++
          break
        }
        if (arg === "-k" || arg === "--kill-after" || arg === "-s" || arg === "--signal") {
          i += words[i + 1] !== undefined ? 2 : 1
          continue
        }
        if (arg.startsWith("-") && arg !== "-") {
          i++
          continue
        }
        break
      }
      if (i < words.length) i++
      if (i < words.length && !isRedirectionToken(words[i]!)) {
        words = words.slice(i)
        continue
      }
      break
    }
    if (program === "exec") {
      let i = 1
      while (i < words.length) {
        const arg = words[i]!
        if (arg === "--") {
          i++
          break
        }
        if (arg === "-a") {
          i += words[i + 1] !== undefined ? 2 : 1
          continue
        }
        if (arg.startsWith("-") && arg !== "-") {
          i++
          continue
        }
        break
      }
      if (i < words.length && !isRedirectionToken(words[i]!)) {
        words = words.slice(i)
        continue
      }
      break
    }
    if (program === "stdbuf") {
      let i = 1
      while (i < words.length) {
        const arg = words[i]!
        if (arg === "--") {
          i++
          break
        }
        if (arg === "-i" || arg === "--input" || arg === "-o" || arg === "--output" || arg === "-e" || arg === "--error") {
          i += words[i + 1] !== undefined ? 2 : 1
          continue
        }
        if (arg.startsWith("-") && arg !== "-") {
          i++
          continue
        }
        break
      }
      if (i < words.length && !isRedirectionToken(words[i]!)) {
        words = words.slice(i)
        continue
      }
      break
    }
    break
  }
  if (words.length > 0 && words[0]!.includes("/")) {
    words = [stripPath(words[0]!), ...words.slice(1)]
  }
  return { words, dirs, dynamicDir }
}

function resolveCwd(cwd: string | null, arg: string): string | null {
  if (isDynamicTarget(arg)) return null
  if (arg === "~" || arg.startsWith("~/")) return expandHome(arg)
  if (nodePath.isAbsolute(arg)) return nodePath.normalize(arg)
  if (cwd === null) return null
  return nodePath.normalize(cwd === "." ? arg : nodePath.join(cwd, arg))
}

function applyCwd(simple: ReadonlyArray<string>, cwd: string | null, stack: Array<string | null>): string | null {
  const head = simple[0]!
  if (head === "popd") return stack.length > 0 ? stack.pop()! : null
  const args: string[] = []
  let literal = false
  for (let i = 1; i < simple.length; i++) {
    const word = simple[i]!
    if (!literal && word === "--") {
      literal = true
      continue
    }
    if (!literal && (word === "-L" || word === "-P" || word === "-e" || word === "-@")) continue
    args.push(word)
  }
  if (head === "pushd") {
    if (args.length !== 1) return null
    stack.push(cwd)
    return resolveCwd(cwd, args[0]!)
  }
  if (args.length === 0) return homedir()
  if (args.length > 1) return null
  return resolveCwd(cwd, args[0]!)
}

/**
 * Splits a POSIX command line into its simple commands, as OpenCode's shell scanner does for its rules: `a && b | c`
 * is three resources. `bash -lc '…'` (how Codex runs commands) is unwrapped. Command substitution, subshells,
 * groups, heredocs and loops make it opaque.
 */
export function parseShell(command: string): ParsedShell {
  return parseShellAt(command, 0, ".")
}

function parseShellAt(command: string, depth: number, initialCwd: string | null): ParsedShell {
  const words = tokenize(command)
  if (typeof words === "string") return { commands: [], opaque: words }
  const commands: Array<{
    resource: string
    save: string
    reads?: ReadonlyArray<string>
    writes?: ReadonlyArray<string>
    dirs?: ReadonlyArray<string>
  }> = []
  const dirStack: Array<string | null> = []
  let cwd: string | null = initialCwd
  let unknownCwd = false
  let unknownCwdReads = false
  let unknownCwdWrites = false
  let current: string[] = []
  const resolveRelative = (file: string, markUnknown: () => void) => {
    if (!isRelativePath(file)) return file
    if (cwd === null) {
      markUnknown()
      return file
    }
    return cwd === "." ? file : nodePath.join(cwd, file)
  }
  const flush = (): string | undefined => {
    const rawSimple = current
    current = []
    let simple: ReadonlyArray<string> = rawSimple
    while (simple.length && (isAssignment(simple[0]!) || PREFIX_KEYWORDS.has(simple[0]!))) simple = simple.slice(1)
    if (simple.length === 0 || (simple.length === 1 && CLOSERS.has(simple[0]!))) return
    const unwrapped = unwrapPrefixRunners(simple)
    if (unwrapped.opaque) return unwrapped.opaque
    simple = unwrapped.words
    if (simple.length === 0 || (simple.length === 1 && CLOSERS.has(simple[0]!))) return
    const head = simple[0]!
    if (COMPOUND.has(head)) return "compound command"
    if (CWD.has(head)) {
      cwd = applyCwd(simple, cwd, dirStack)
      return
    }
    const program = stripPath(head)
    if (program === "find") {
      const args = argsWithoutRedirections(simple)
      if (args.some((arg) => arg === "-exec" || arg === "-execdir" || arg === "-ok" || arg === "-okdir")) {
        return "find command execution"
      }
    }
    if (program === "sed") {
      const sedOpaque = checkSedOpaque(argsWithoutRedirections(simple))
      if (sedOpaque) return sedOpaque
    }
    if (SHELLS.has(program)) {
      const flag = simple.findIndex((word, index) => index > 0 && /^-[a-z]*c[a-z]*$/.test(word))
      if (flag > 0) {
        const scriptIndex = simple[flag + 1] === "--" ? flag + 2 : flag + 1
        if (simple[scriptIndex] !== undefined) {
          if (depth >= MAX_SHELL_DEPTH) return "nested shell too deep"
          const inner = parseShellAt(simple[scriptIndex]!, depth + 1, cwd)
          if (inner.opaque) return inner.opaque
          if (inner.unknownCwd) unknownCwd = true
          if (inner.unknownCwdReads) unknownCwdReads = true
          if (inner.unknownCwdWrites) unknownCwdWrites = true
          commands.push(...inner.commands)
          return
        }
      }
    }
    if (cwd === null || unwrapped.dynamicDir) unknownCwd = true
    const gitNorm = normalizeGit(simple)
    if (gitNorm.dynamicDir) unknownCwd = true
    const dirs = [...unwrapped.dirs, ...gitNorm.dirs].map((dir) => resolveRelative(dir, () => (unknownCwd = true)))
    const rawReads = readsOf(simple)
    const reads = rawReads?.map((file) => resolveRelative(file, () => (unknownCwdReads = true)))
    const rawWrites = writesOf(simple)
    const writes = rawWrites.length ? rawWrites.map((file) => resolveRelative(file, () => (unknownCwdWrites = true))) : undefined
    const effective = gitNorm.normalized
    commands.push({
      resource: effective.join(" "),
      save: `${prefix(effective).join(" ")} *`,
      ...(reads?.length ? { reads } : {}),
      ...(writes?.length ? { writes } : {}),
      ...(dirs.length ? { dirs } : {}),
    })
  }
  for (const word of words) {
    if (word.separator) {
      const opaque = flush()
      if (opaque) return { commands: [], opaque }
      continue
    }
    current.push(word.text)
  }
  const opaque = flush()
  if (opaque) return { commands: [], opaque }
  return {
    commands,
    ...(unknownCwd ? { unknownCwd } : {}),
    ...(unknownCwdReads ? { unknownCwdReads } : {}),
    ...(unknownCwdWrites ? { unknownCwdWrites } : {}),
  }
}

type Token = { text: string; separator?: boolean }

function tokenize(input: string): Token[] | string {
  const tokens: Token[] = []
  let word = ""
  let started = false
  const end = () => {
    if (started) tokens.push({ text: word })
    word = ""
    started = false
  }
  for (let index = 0; index < input.length; index++) {
    const char = input[index]!
    const next = input[index + 1]
    if (char === "'") {
      const close = input.indexOf("'", index + 1)
      if (close < 0) return "unterminated quote"
      word += input.slice(index + 1, close)
      started = true
      index = close
      continue
    }
    if (char === '"') {
      let close = index + 1
      let text = ""
      for (; close < input.length && input[close] !== '"'; close++) {
        const inner = input[close]!
        if (inner === "\\" && close + 1 < input.length && '"\\$`\n'.includes(input[close + 1]!)) {
          text += input[++close]
          continue
        }
        if (inner === "`" || (inner === "$" && input[close + 1] === "(")) return "command substitution"
        text += inner
      }
      if (close >= input.length) return "unterminated quote"
      word += text
      started = true
      index = close
      continue
    }
    if (char === "\\") {
      if (index + 1 >= input.length) return "unterminated escape"
      if (next !== "\n") word += next
      started = true
      index++
      continue
    }
    if (char === "`" || (next === "(" && (char === "$" || char === "<" || char === ">"))) return "command substitution"
    if (char === "<" && next === "<") {
      if (input[index + 2] === "<") {
        // A here-string's word is an argument like any other.
        end()
        tokens.push({ text: "<<<" })
        index += 2
        continue
      }
      return "heredoc"
    }
    if (char === "(" || char === ")") return "subshell"
    if ((char === "{" || char === "}") && !started && (next === undefined || next === ";" || /\s/.test(next))) return "command group"
    if (char === "#" && !started) {
      const newline = input.indexOf("\n", index)
      index = newline < 0 ? input.length : newline - 1
      continue
    }
    const separator = SEPARATORS.find((candidate) => input.startsWith(candidate, index))
    // `2>&1`, `&>file` and `>&2` are redirections, not background jobs.
    if (separator === "&" && (/[<>]$/.test(word) || next === ">")) {
      word += char
      started = true
      continue
    }
    if (separator) {
      end()
      tokens.push({ text: separator, separator: true })
      index += separator.length - 1
      continue
    }
    if (char === " " || char === "\t") {
      end()
      continue
    }
    word += char
    started = true
  }
  end()
  return tokens
}

// OpenCode's permission prefixes (`core/src/shell/parse.ts`): "Allow always" for `git status -s` approves `git status *`.
const TWO_WORD = new Set(
  "bazel brew bun cargo cdk cf cmake composer consul crictl deno docker eksctl firebase flyctl git go gradle helm heroku hugo ip kind kubectl kustomize make mc minikube mongosh mysql mvn ng npm npx nvm nx openssl pip pipenv pnpm poetry podman psql pulumi python pyenv rake rbenv redis-cli rustup serverless skaffold sls sst swift systemctl terraform tmux turbo ufw vault vercel volta wp yarn".split(
    " ",
  ),
)
const THREE_WORD = new Set(["aws", "az", "doctl", "gcloud", "gh", "sfdx"])
const THREE_PAIR = new Set(
  "bun run|bun x|cargo add|cargo run|consul kv|deno task|docker builder|docker compose|docker container|docker image|docker network|docker volume|eksctl create|git config|git remote|git stash|ip addr|ip link|ip netns|ip route|kind create|kubectl kustomize|kubectl rollout|mc admin|npm exec|npm init|npm run|npm view|openssl req|openssl x509|pnpm dlx|pnpm exec|pnpm run|podman container|podman image|pulumi stack|terraform workspace|vault auth|vault kv|yarn dlx|yarn run".split(
    "|",
  ),
)

function prefix(words: ReadonlyArray<string>) {
  const head = words[0] ?? ""
  if (words.length > 1 && THREE_PAIR.has(`${head} ${words[1]}`)) return words.slice(0, 3)
  if (THREE_WORD.has(head)) return words.slice(0, 3)
  return TWO_WORD.has(head) ? words.slice(0, 2) : words.slice(0, 1)
}

/** Detects `sed` flags or scripts that read an external script file (`-f`) or execute/write via GNU `e`/`w`/`W`. */
function checkSedOpaque(args: ReadonlyArray<string>): string | undefined {
  const scripts: string[] = []
  let literal = false
  let firstPositional: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (!literal && arg === "--") {
      literal = true
      continue
    }
    if (!literal && (arg === "-f" || arg === "--file" || arg.startsWith("--file=") || (/^-[a-zA-Z]*f/.test(arg) && !arg.startsWith("--")))) {
      return "sed script file"
    }
    if (!literal && (arg === "-e" || arg === "--expression")) {
      if (args[i + 1] !== undefined) scripts.push(args[++i]!)
      continue
    }
    if (!literal && arg.startsWith("--expression=")) {
      scripts.push(arg.slice("--expression=".length))
      continue
    }
    if (!literal && arg.startsWith("-e") && arg.length > 2) {
      scripts.push(arg.slice(2))
      continue
    }
    if (!literal && arg.startsWith("-") && arg !== "-") continue
    if (firstPositional === undefined) firstPositional = arg
  }
  if (scripts.length === 0 && firstPositional !== undefined) scripts.push(firstPositional)
  for (const script of scripts) {
    if (sedScriptHasWriteOrExec(script)) return "sed write/execute command"
  }
  return undefined
}

/** Walks a sed script skipping regex/substitution bodies so `/error/p` stays allowed while `1e`, `s/.../.../e`, and `w`/`W` are caught. */
function sedScriptHasWriteOrExec(script: string): boolean {
  let i = 0
  const n = script.length
  const skipDelimited = (delim: string) => {
    while (i < n) {
      const ch = script[i++]!
      if (ch === "\\") {
        i++
        continue
      }
      if (ch === delim) return
    }
  }
  while (i < n) {
    // Skip whitespace, separators, and addresses (numbers, $, ~, +, ,, !, { , }, /regex/, \XregexX)
    while (i < n) {
      const ch = script[i]!
      if (/[\s;0-9$,!~+{}-]/.test(ch)) {
        i++
        continue
      }
      if (ch === "/") {
        i++
        skipDelimited("/")
        continue
      }
      if (ch === "\\" && i + 1 < n) {
        const delim = script[i + 1]!
        i += 2
        skipDelimited(delim)
        continue
      }
      break
    }
    if (i >= n) break
    const cmd = script[i++]!
    if (cmd === "#") {
      while (i < n && script[i] !== "\n") i++
      continue
    }
    if (cmd === "e" || cmd === "w" || cmd === "W") return true
    if (cmd === "s" && i < n) {
      const delim = script[i++]!
      skipDelimited(delim)
      skipDelimited(delim)
      while (i < n && /[a-zA-Z0-9]/.test(script[i]!)) {
        const flag = script[i++]!
        if (flag === "e" || flag === "w" || flag === "W") return true
      }
      continue
    }
    if (cmd === "y" && i < n) {
      const delim = script[i++]!
      skipDelimited(delim)
      skipDelimited(delim)
      continue
    }
    if (cmd === "a" || cmd === "i" || cmd === "c" || cmd === "r" || cmd === "R" || cmd === ":" || cmd === "b" || cmd === "t" || cmd === "T") {
      while (i < n && script[i] !== "\n" && script[i] !== ";") i++
      continue
    }
  }
  return false
}

