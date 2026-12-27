// `mi trust [status|approve|revoke|list] [directory]`: inspect or manage repository trust
// for project-local `.mi/plugins/` and `.mi/tools/` without launching the TUI.
import { parseArgs } from "node:util"
import { miDirs, TrustStore } from "@mi-code/core"
import { resolveDirectory } from "./runtime"

export const TRUST_HELP = `mi trust [command] [directory]

Manage repository trust for project-local .mi/plugins/ and .mi/tools/.
Trust is pinned to exact SHA-256 file hashes; any change requires re-approval.

Commands:
  status [dir]    Show trust state and file hashes for a project (default)
  approve [dir]   Approve the current .mi/plugins and .mi/tools files
  revoke [dir]    Revoke trust for a project
  list            List all trusted projects

Options:
  -h, --help      Show this help`

export function runTrust(args: ReadonlyArray<string>): number {
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h", default: false },
      },
    })
  } catch (error) {
    console.error(`mi trust: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run `mi trust --help` for usage.")
    return 2
  }

  const cmd = parsed.positionals[0] ?? "status"
  if (parsed.values.help || cmd === "help") {
    console.log(TRUST_HELP)
    return 0
  }

  const store = new TrustStore(miDirs().data)

  if (cmd === "list") {
    if (parsed.positionals.length > 1) {
      console.error(`mi trust list: unexpected argument "${parsed.positionals[1]}"`)
      return 2
    }
    const entries = store.list()
    if (entries.length === 0) {
      console.log("No trusted projects.")
      return 0
    }
    for (const entry of entries) {
      console.log(`${entry.project}  (${entry.fileCount} file${entry.fileCount === 1 ? "" : "s"}, trusted ${new Date(entry.trustedAt).toISOString()})`)
    }
    return 0
  }

  if (cmd !== "status" && cmd !== "approve" && cmd !== "revoke") {
    console.error(`mi trust: unknown command "${cmd}" (use status, approve, revoke, or list)`)
    return 2
  }

  if (parsed.positionals.length > 2) {
    console.error(`mi trust ${cmd}: unexpected argument "${parsed.positionals[2]}"`)
    return 2
  }

  let target: string
  try {
    target = resolveDirectory(parsed.positionals[1])
  } catch (error) {
    console.error(`mi trust: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  if (cmd === "approve") {
    const status = store.approve(target)
    if (status.state === "none") {
      console.log(`No .mi/plugins or .mi/tools files found in ${status.project}.`)
      return 0
    }
    console.log(`Trusted ${status.files.length} file(s) in ${status.project}:`)
    for (const file of status.files) console.log(`  + ${file}`)
    return 0
  }
  if (cmd === "revoke") {
    const status = store.revoke(target)
    console.log(`Revoked trust for ${status.project} (current state: ${status.state}).`)
    return 0
  }

  const status = store.status(target)
  console.log(`Project: ${status.project}`)
  console.log(`State:   ${status.state}`)
  if (status.trustedAt) console.log(`Trusted: ${new Date(status.trustedAt).toISOString()}`)
  if (status.files.length > 0) {
    console.log("Files:")
    for (const file of status.files) console.log(`  - ${file}`)
  }
  if (status.changes.length > 0) {
    console.log("Pending changes requiring approval:")
    for (const change of status.changes) console.log(`  [${change.reason}] ${change.path}`)
  }
  return 0
}
