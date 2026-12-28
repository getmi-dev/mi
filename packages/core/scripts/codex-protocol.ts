// Regenerates src/drivers/codex-protocol/ from the installed codex: `bun scripts/codex-protocol.ts`.
// `codex app-server generate-ts --experimental` writes the whole protocol (~800 files); only the files the driver
// imports, and what they import, are kept. Run it after upgrading codex, then typecheck.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const drivers = path.join(root, "src/drivers")
const target = path.join(drivers, "codex-protocol")
const generated = mkdtempSync(path.join(os.tmpdir(), "mi-codex-protocol-"))

const run = (args: string[]) => {
  const result = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error(`${args.join(" ")} failed: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

const version = run(["codex", "--version"])
run(["codex", "app-server", "generate-ts", "--experimental", "--out", generated])

const IMPORT = /from "(\.{1,2}\/[^"]+)"/g
/** The files a source imports from the protocol, relative to the protocol root. */
function imports(file: string, base: string) {
  return [...readFileSync(file, "utf8").matchAll(IMPORT)].map((match) => path.relative(base, path.resolve(path.dirname(file), `${match[1]}.ts`)))
}

const roots = readdirSync(drivers)
  .filter((name) => name.startsWith("codex") && name.endsWith(".ts"))
  .flatMap((name) => imports(path.join(drivers, name), target))
  .filter((file) => !file.startsWith("..") && file !== "VERSION.ts")
const keep = new Set<string>()
const queue = [...roots]
while (queue.length) {
  const file = queue.pop()!
  if (keep.has(file)) continue
  if (!existsSync(path.join(generated, file))) throw new Error(`codex's protocol has no ${file}`)
  keep.add(file)
  queue.push(...imports(path.join(generated, file), generated))
}

rmSync(target, { recursive: true, force: true })
for (const file of keep) {
  mkdirSync(path.dirname(path.join(target, file)), { recursive: true })
  cpSync(path.join(generated, file), path.join(target, file))
}
writeFileSync(path.join(target, "VERSION"), `${version}\n`)
rmSync(generated, { recursive: true, force: true })
console.log(`codex-protocol: ${keep.size} files from ${version}`)
