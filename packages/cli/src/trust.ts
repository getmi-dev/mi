// `mi trust [status|approve|revoke|list] [directory]`: inspect or manage repository trust
// for project-local `.mi/plugins/` and `.mi/tools/` without launching the TUI.
import path from "node:path"
import { miDirs, TrustStore } from "@mi-code/core"

export function runTrust(args: ReadonlyArray<string>): number {
  const cmd = args[0] ?? "status"
  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    console.log(`mi trust [command] [directory]

Manage repository trust for project-local .mi/plugins/ and .mi/tools/.
Trust is pinned to exact SHA-256 file hashes; any change requires re-approval.

Commands:
  status [dir]    Show trust state and file hashes for a project (default)
  approve [dir]   Approve the current .mi/plugins and .mi/tools files
  revoke [dir]    Revoke trust for a project
  list            List all trusted projects`)
    return 0
  }

  const store = new TrustStore(miDirs().data)

  if (cmd === "list") {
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

  const target = path.resolve(args[1] ?? process.cwd())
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
  if (cmd === "status") {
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

  console.error(`mi trust: unknown command "${cmd}" (use status, approve, revoke, or list)`)
  return 2
}
