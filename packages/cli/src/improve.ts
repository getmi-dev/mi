// mi improve [--period 30d] [--project [dir]] [--pr] [--scope project|developer] [--format text|md|json]
//            [--apply <id|all>] [--ai] [--agent] [--harness harness[/model]]
// Fast local session mining by default (no automatic LLM calls). Pass `--ai` to synthesize
// repo-specific proposals on demand, or `--agent` to launch a live investigation session.
import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import path from "node:path"
import readline from "node:readline/promises"
import { parseArgs } from "node:util"
import { HostClient, miDirs, readInstructionsConfigFile, refreshManagedInstructions, resolveConfigFile } from "@mi-code/core"
import { parsePeriod } from "@mi-code/core/stats"
import {
  applyImproveProposal,
  formatImproveReport,
  readImprove,
  type ImproveReport,
  type ImproveScope,
  type ImproveSynthesizer,
  type PrCommentFetcher,
} from "@mi-code/core/improve"
import pkg from "../package.json"
import { resolveSelfBinary } from "./runtime"

const FORMATS = ["text", "md", "json"] as const
type Format = (typeof FORMATS)[number]

const SCOPES = ["developer", "project"] as const

export const IMPROVE_HELP = `mi improve [options]

Mine your local Mi sessions (and optionally recent merged PR reviews) for concrete improvements
to AGENTS.md, .mi/permissions.json, skills, subagents, and model routing.

Runs fast local mining by default without calling any model. Launch an agent only on demand:
  --ai                      Refine findings with a read-only LLM synthesis pass
  --agent                   Pick an agent and launch an interactive investigation session

Options:
      --period <period>        7d, 30d, 4w, … or all (default: 30d)
      --project [dir]          Only sessions in this project (default: the current directory)
      --pr                     Also analyze human review comments from recent merged PRs via \`gh\`
      --scope <scope>          project | developer (default: project)
      --format <format>        text | md | json (default: text; json skips TUI with \`--agent\`)
      --apply <id|all>         Apply one proposal by id, or all proposals
      --ai                     Run on-demand LLM writer synthesis (uses \`--harness\`, \`writer\`, or recent agent)
      --agent                  Launch an interactive investigation session backed by \`session_read\`
      --harness <harness[/m]>  Harness (or harness/model) for \`--ai\` or \`--agent\`
  -h, --help                   Show this help`

export interface ImproveCliArgs {
  readonly period: string
  readonly format: Format
  readonly scope: ImproveScope
  readonly directory?: string
  readonly includePr: boolean
  readonly apply?: string
  readonly ai: boolean
  readonly agent: boolean
  readonly harness?: string
  readonly help: boolean
}

export function parseImproveArgs(argv: string[], cwd = process.cwd()): ImproveCliArgs {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      period: { type: "string", default: "30d" },
      format: { type: "string", default: "text" },
      scope: { type: "string", default: "project" },
      project: { type: "boolean", default: false },
      pr: { type: "boolean", default: false },
      apply: { type: "string" },
      ai: { type: "boolean", default: false },
      agent: { type: "boolean", default: false },
      harness: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  })
  if (!FORMATS.includes(values.format as Format)) {
    throw new Error(`unknown format: ${values.format} (use ${FORMATS.join(", ")})`)
  }
  if (!SCOPES.includes(values.scope as ImproveScope)) {
    throw new Error(`unknown scope: ${values.scope} (use ${SCOPES.join(", ")})`)
  }
  if (positionals.length > (values.project ? 1 : 0)) {
    throw new Error(`unexpected argument: ${positionals.at(-1)}`)
  }
  const apply = values.apply !== undefined ? values.apply.trim() : undefined
  if (values.apply !== undefined && !apply) {
    throw new Error("`--apply` requires a proposal id or `all`")
  }
  const ai = values.ai ?? false
  const agent = values.agent ?? false
  if (apply && agent) {
    throw new Error("`--apply` and `--agent` cannot be combined")
  }
  if (ai && agent) {
    throw new Error("`--ai` and `--agent` cannot be combined")
  }
  const harness = values.harness !== undefined ? values.harness.trim() : undefined
  if (values.harness !== undefined && !harness) {
    throw new Error("`--harness` requires a harness or `harness/model`")
  }
  if (harness && !ai && !agent) {
    throw new Error("`--harness` requires `--ai` or `--agent`")
  }
  return {
    period: values.period,
    format: values.format as Format,
    scope: values.scope as ImproveScope,
    ...(values.project ? { directory: path.resolve(cwd, positionals[0] ?? ".") } : {}),
    includePr: values.pr ?? false,
    ...(apply ? { apply } : {}),
    ai,
    agent,
    ...(harness ? { harness } : {}),
    help: values.help ?? false,
  }
}

export interface AgentChoice {
  readonly harness: string
  readonly name: string
  readonly model: string
  readonly models: ReadonlyArray<string>
}

export interface InvestigateResult {
  readonly sessionID: string
  readonly harness: string
  readonly model: string
  readonly title: string
}

export interface RunImproveOptions {
  readonly cwd?: string
  readonly dataDir?: string
  readonly homeDir?: string
  readonly prFetcher?: PrCommentFetcher
  readonly synthesizer?: ImproveSynthesizer
  /** Override host connection in tests (defaults to true only when `dataDir` is not explicitly overridden). */
  readonly connectHost?: boolean
  /** Test hook for `--agent` investigation without spawning a live host/TUI. */
  readonly investigate?: (input: {
    period: string
    directory: string
    projectOnly: boolean
    includePr: boolean
    scope: ImproveScope
    harness?: string
    model?: string
  }) => Promise<InvestigateResult>
  /** Test hook to pick an agent when `--agent` is invoked without `--harness`. */
  readonly pickAgent?: (choices: ReadonlyArray<AgentChoice>) => Promise<{ harness: string; model?: string } | undefined>
  /** Test hook for listing available agents when `pickAgent` is used. */
  readonly listAgents?: () => Promise<ReadonlyArray<AgentChoice>>
  readonly stdout?: (text: string) => void
  readonly stderr?: (text: string) => void
}

function createCliHostClient() {
  const dirs = miDirs()
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  const isBuilt = import.meta.url.includes("/$bunfs/") || import.meta.url.includes("/~BUN/")
  const selfBinary = isBuilt ? resolveSelfBinary(process.argv0, process.execPath) : process.execPath
  const command = isBuilt
    ? { command: selfBinary, args: ["host"] }
    : { command: process.execPath, args: [path.join(import.meta.dir, "../../core/src/host.ts")] }
  return { client: new HostClient({ dirs, build: isBuilt ? pkg.version : "dev-cli", command }), isBuilt, selfBinary }
}

async function promptAgentChoice(
  choices: ReadonlyArray<AgentChoice>,
  writeOut: (text: string) => void,
): Promise<{ harness: string; model?: string } | undefined> {
  if (choices.length === 0) return undefined
  if (choices.length === 1) {
    const only = choices[0]!
    return { harness: only.harness, model: only.model }
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    const first = choices[0]!
    return { harness: first.harness, model: first.model }
  }

  writeOut("Choose an agent to launch the investigation:\n")
  choices.forEach((choice, idx) => {
    writeOut(`  ${idx + 1}) ${choice.name} (${choice.harness}/${choice.model})${idx === 0 ? " [default]" : ""}\n`)
  })

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    const raw = (await rl.question(`Select [1-${choices.length}] (default 1, or harness/model): `)).trim()
    if (!raw) return { harness: choices[0]!.harness, model: choices[0]!.model }
    const num = Number(raw)
    if (Number.isInteger(num) && num >= 1 && num <= choices.length) {
      const picked = choices[num - 1]!
      return { harness: picked.harness, model: picked.model }
    }
    const [h, ...rest] = raw.split("/")
    return { harness: h!.trim(), ...(rest.length ? { model: rest.join("/").trim() } : {}) }
  } finally {
    rl.close()
  }
}

export async function runImprove(argv: string[], options: RunImproveOptions = {}): Promise<number> {
  const cwd = options.cwd ?? process.cwd()
  const writeOut = options.stdout ?? ((text: string) => process.stdout.write(text))
  const writeErr = options.stderr ?? ((text: string) => process.stderr.write(text))

  let args: ImproveCliArgs
  let since: number | undefined
  try {
    args = parseImproveArgs(argv, cwd)
    since = parsePeriod(args.period)
  } catch (error) {
    writeErr(`mi improve: ${error instanceof Error ? error.message : String(error)}\n`)
    writeErr("Run `mi improve --help` for usage.\n")
    return 2
  }

  if (args.help) {
    writeOut(`${IMPROVE_HELP}\n`)
    return 0
  }

  const baseDir = args.directory ?? cwd

  // ── Agentic investigation mode (`mi improve --agent`) ────────────────────────────────────
  if (args.agent) {
    if (options.investigate) {
      let harness = args.harness
      let model: string | undefined
      if (!harness && options.listAgents) {
        const choices = await options.listAgents()
        const picked = options.pickAgent ? await options.pickAgent(choices) : choices[0]
        if (picked) {
          harness = picked.harness
          model = picked.model
        }
      }
      const res = await options.investigate({
        period: args.period,
        directory: baseDir,
        projectOnly: Boolean(args.directory),
        includePr: args.includePr,
        scope: args.scope,
        ...(harness ? { harness } : {}),
        ...(model ? { model } : {}),
      })
      if (args.format === "json") {
        writeOut(`${JSON.stringify(res, null, 2)}\n`)
      } else {
        writeOut(`Started investigation session ${res.sessionID} on ${res.harness}/${res.model}\n`)
        writeOut(`Open in Mi: mi --session ${res.sessionID}\n`)
      }
      return 0
    }

    const { client, isBuilt, selfBinary } = createCliHostClient()
    try {
      let harness = args.harness
      let model: string | undefined
      if (!harness) {
        const [harnesses, sessions] = await Promise.all([
          client.call("harness.list"),
          client.call("session.list", { project: baseDir }).catch(() => []),
        ])
        const recent = sessions[0]?.model
        const ready = harnesses
          .filter((h) => h.status.installed && h.status.signedIn !== false && !h.status.problem)
          .toSorted((a, b) => {
            const aRecent = recent && a.id === recent.providerID ? 1 : 0
            const bRecent = recent && b.id === recent.providerID ? 1 : 0
            if (aRecent !== bRecent) return bRecent - aRecent
            const aSigned = a.status.signedIn === true ? 1 : 0
            const bSigned = b.status.signedIn === true ? 1 : 0
            return bSigned - aSigned
          })
        const choices: AgentChoice[] = ready.map((h) => ({
          harness: h.id,
          name: h.name,
          model:
            (recent && h.id === recent.providerID ? recent.id : undefined) ??
            h.status.defaultModel ??
            h.status.models[0]?.id ??
            "default",
          models: h.status.models.map((m) => m.id),
        }))
        const picked = await (options.pickAgent ? options.pickAgent(choices) : promptAgentChoice(choices, writeOut))
        if (picked) {
          harness = picked.harness
          model = picked.model
        }
      }

      const res = await client.call("improve.investigate", {
        period: args.period,
        directory: baseDir,
        projectOnly: Boolean(args.directory),
        includePr: args.includePr,
        scope: args.scope,
        ...(harness ? { harness } : {}),
        ...(model ? { model } : {}),
      })

      if (args.format === "json" || !process.stdout.isTTY || !process.stdin.isTTY) {
        if (args.format === "json") {
          writeOut(`${JSON.stringify(res, null, 2)}\n`)
        } else {
          writeOut(`Started investigation session ${res.sessionID} on ${res.harness}/${res.model}\n`)
          writeOut(`Open in Mi: mi --session ${res.sessionID}\n`)
        }
        return 0
      }

      client.close()
      const cmd = isBuilt ? selfBinary : process.execPath
      const cmdArgs = isBuilt
        ? [baseDir, "--session", res.sessionID]
        : [path.join(import.meta.dir, "main.ts"), baseDir, "--session", res.sessionID]
      const child = spawnSync(cmd, cmdArgs, { stdio: "inherit" })
      return child.status ?? 0
    } catch (error) {
      writeErr(`mi improve: ${error instanceof Error ? error.message : String(error)}\n`)
      return 1
    } finally {
      client.close()
    }
  }

  // ── Fast local mining by default; on-demand AI synthesis via `--ai` ──────────────────────
  const dataDir = options.dataDir ?? miDirs().data
  const shouldUseHost =
    args.ai &&
    !options.synthesizer &&
    !options.prFetcher &&
    (options.connectHost ?? options.dataDir === undefined)

  let report: ImproveReport | undefined
  let hostFallbackNote: string | undefined

  if (shouldUseHost) {
    const { client } = createCliHostClient()
    try {
      const response = await client.call("improve.run", {
        period: args.period,
        ...(args.directory ? { directory: args.directory } : {}),
        baseDir,
        includePr: args.includePr,
        scope: args.scope,
        synthesize: true,
        ...(args.harness ? { writer: args.harness } : {}),
        ...(args.apply ? { includeApplied: true } : {}),
      })
      report = response.report
    } catch (error) {
      if (args.harness) {
        writeErr(`mi improve: ${error instanceof Error ? error.message : String(error)}\n`)
        return 1
      }
      const msg = error instanceof Error ? error.message : String(error)
      hostFallbackNote = `Host unavailable for writer synthesis (${msg}); showing deterministic findings.`
    } finally {
      client.close()
    }
  }

  if (!report) {
    report = await readImprove(dataDir, {
      ...(since !== undefined ? { since } : {}),
      ...(args.directory ? { directory: args.directory } : {}),
      baseDir,
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      scope: args.scope,
      includePr: args.includePr,
      ...(args.apply ? { includeApplied: true } : {}),
      ...(!args.ai ? { offline: true } : {}),
      ...(args.harness ? { writer: args.harness } : {}),
      ...(options.prFetcher ? { prFetcher: options.prFetcher } : {}),
      ...(args.ai && options.synthesizer ? { synthesizer: options.synthesizer } : {}),
    })
    if (hostFallbackNote && !report.synthesisNote) {
      report = { ...report, synthesisNote: hostFallbackNote }
    }
  }

  if (args.apply) {
    const selected =
      args.apply === "all"
        ? report.proposals
        : report.proposals.filter((proposal) => proposal.id === args.apply)

    if (args.apply !== "all" && selected.length === 0) {
      const available = report.proposals.map((p) => p.id).join(", ")
      writeErr(
        `mi improve: unknown proposal id "${args.apply}"${available ? ` (available: ${available})` : " (no proposals available)"}\n`,
      )
      return 2
    }

    const applied = selected.map((proposal) => ({
      id: proposal.id,
      kind: proposal.kind,
      ...applyImproveProposal(proposal, baseDir, options.homeDir ? { homeDir: options.homeDir } : undefined),
    }))

    if (applied.some((item) => item.kind === "agents_md" && args.scope === "developer" && item.action !== "unchanged")) {
      try {
        const dirs = miDirs(process.env, options.homeDir)
        const cfgFile = resolveConfigFile(dirs.config)
        const { config, customHarnessNames } = readInstructionsConfigFile(cfgFile)
        refreshManagedInstructions({
          configDir: dirs.config,
          dataDir: options.dataDir ?? dirs.data,
          ...(options.homeDir ? { home: options.homeDir } : {}),
          config,
          customHarnessNames,
        })
      } catch {}
    }

    if (args.format === "json") {
      writeOut(`${JSON.stringify({ applied }, null, 2)}\n`)
    } else if (applied.length === 0) {
      writeOut("No proposals to apply.\n")
    } else {
      for (const item of applied) {
        writeOut(`${item.action.padEnd(9)} ${item.id} -> ${item.path}\n`)
      }
    }
    return 0
  }

  writeOut(args.format === "json" ? `${JSON.stringify(report, null, 2)}\n` : formatImproveReport(report, args.format))
  return 0
}
