// mi stats [--period 30d] [--format text|md|json] [--project [directory]] [--no-diff-kept]
// Where agent hours and money go, read from Mi's local database without starting the host. Sends nothing.
import path from "node:path"
import { parseArgs } from "node:util"
import { miDirs } from "@mi-code/core"
import { formatStats, formatStatsTab, parsePeriod, readStats, type StatsTab } from "@mi-code/core/stats"

const FORMATS = ["text", "md", "json"] as const
type Format = (typeof FORMATS)[number]
const SECTIONS = ["all", "overview", "tools", "agents", "quality"] as const
type Section = (typeof SECTIONS)[number]

export const STATS_HELP = `mi stats [options]

Where your agent hours and money go, from Mi's local database. Nothing is sent anywhere.

Options:
      --period <period>     7d, 30d, 4w, … or all (default: 30d)
      --format <format>     text | md | json (default: text); md pastes into a retro
      --section <section>   all | overview | tools | agents | quality (default: all)
      --project [dir]       Only sessions in this project (default: the current directory)
      --no-diff-kept        Skip git diff-kept checks for file-changing turns
  -h, --help                Show this help`

export function parseStatsArgs(argv: string[], cwd = process.cwd()) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      period: { type: "string", default: "30d" },
      format: { type: "string", default: "text" },
      section: { type: "string", default: "all" },
      project: { type: "boolean" },
      "no-diff-kept": { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
  })
  if (!FORMATS.includes(values.format as Format)) throw new Error(`unknown format: ${values.format} (use ${FORMATS.join(", ")})`)
  if (!SECTIONS.includes(values.section as Section)) throw new Error(`unknown section: ${values.section} (use ${SECTIONS.join(", ")})`)
  if (positionals.length > (values.project ? 1 : 0)) throw new Error(`unexpected argument: ${positionals.at(-1)}`)
  return {
    period: values.period,
    format: values.format as Format,
    section: values.section as Section,
    ...(values.project ? { directory: path.resolve(cwd, positionals[0] ?? ".") } : {}),
    diffKept: !(values["no-diff-kept"] ?? false),
    help: values.help ?? false,
  }
}

export function runStats(argv: string[]): number {
  let args: ReturnType<typeof parseStatsArgs>
  let since: number | undefined
  try {
    args = parseStatsArgs(argv)
    since = parsePeriod(args.period)
  } catch (error) {
    console.error(`mi stats: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run `mi stats --help` for usage.")
    return 2
  }
  if (args.help) {
    console.log(STATS_HELP)
    return 0
  }
  const stats = readStats(miDirs().data, {
    ...(since !== undefined ? { since } : {}),
    ...(args.directory ? { directory: args.directory } : {}),
    section: args.section,
    ...(!args.diffKept ? { checkDiffKept: false } : {}),
  })
  const rendered =
    args.format === "json"
      ? `${JSON.stringify(stats, null, 2)}\n`
      : args.section === "all"
        ? formatStats(stats, args.format)
        : formatStatsTab(stats, args.section as StatsTab, args.format)
  process.stdout.write(rendered)
  if (args.format === "text" && stats.turns > 0) console.log("\nPlan limits: /stats in Mi. Paste into a retro: mi stats --format md")
  return 0
}
