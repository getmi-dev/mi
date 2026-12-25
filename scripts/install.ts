// Installs the build for this machine: bun run install-local [--skip-build] [--prefix <dir>] [--uninstall]
//
// The release (mi and its licenses) is unpacked into <prefix>/lib/mi-code/<version>/ and <prefix>/bin/mi links
// to it. The two most recent releases are kept so a bad build can be undone
// by pointing the link back. Mi's data (~/.local/share/mi) is never touched.
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { $ } from "bun"
import pkg from "../packages/cli/package.json"

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    "skip-build": { type: "boolean" },
    prefix: { type: "string", default: path.join(os.homedir(), ".local") },
    uninstall: { type: "boolean" },
  },
})

const root = path.resolve(import.meta.dir, "..")
const prefix = path.resolve(values.prefix!)
const releases = path.join(prefix, "lib", "mi-code")
const link = path.join(prefix, "bin", "mi")

if (values.uninstall) {
  let removedLink = false
  const stat = lstatSync(link, { throwIfNoEntry: false })
  if (stat) {
    if (stat.isSymbolicLink()) {
      const targetPath = path.resolve(path.dirname(link), readlinkSync(link))
      const rel = path.relative(releases, targetPath)
      if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        rmSync(link, { force: true })
        removedLink = true
      } else {
        console.warn(`install: leaving ${link} alone (points to ${targetPath}, outside ${releases})`)
      }
    } else {
      console.warn(`install: leaving ${link} alone (not a symlink)`)
    }
  }
  rmSync(releases, { recursive: true, force: true })
  console.log(removedLink ? `install: removed ${link} and ${releases}` : `install: removed ${releases}`)
  process.exit(0)
}

if (!values["skip-build"]) await $`bun run build`.cwd(root)

const name = `mi-code-${pkg.version}-${process.platform}-${process.arch}`
const tarball = path.join(root, "dist", `${name}.tar.gz`)
if (!existsSync(tarball)) {
  console.error(`install: ${tarball} is missing; run without --skip-build`)
  process.exit(1)
}

// Unpack beside the target and swap it in, so a running mi keeps its files until it exits.
mkdirSync(releases, { recursive: true })
const staging = path.join(releases, `.staging-${process.pid}`)
const target = path.join(releases, pkg.version)
const previous = path.join(releases, `.previous-${process.pid}`)
rmSync(staging, { recursive: true, force: true })
rmSync(previous, { recursive: true, force: true })
mkdirSync(staging)
let movedPrevious = false
try {
  await $`tar -xzf ${tarball} -C ${staging}`
  if (existsSync(target)) {
    renameSync(target, previous)
    movedPrevious = true
  }
  renameSync(path.join(staging, name), target)
} catch (error) {
  if (movedPrevious && !existsSync(target) && existsSync(previous)) {
    try {
      renameSync(previous, target)
    } catch {}
  }
  throw error
} finally {
  rmSync(staging, { recursive: true, force: true })
  rmSync(previous, { recursive: true, force: true })
}

mkdirSync(path.dirname(link), { recursive: true })
const temporary = `${link}.${process.pid}`
rmSync(temporary, { force: true })
symlinkSync(path.join(target, "mi"), temporary)
renameSync(temporary, link)

// Keep the current release and the one before it.
const previousReleases = readdirSync(releases)
  .filter((entry) => !entry.startsWith(".") && entry !== pkg.version)
  .map((entry) => ({ entry, time: Bun.file(path.join(releases, entry, "mi")).lastModified }))
  .sort((a, b) => b.time - a.time)
for (const { entry } of previousReleases.slice(1)) rmSync(path.join(releases, entry), { recursive: true, force: true })

const version = (await $`${link} --version`.text()).trim()
console.log(`install: mi ${version} → ${link}`)
if (!(process.env.PATH ?? "").split(":").includes(path.dirname(link)))
  console.log(`install: add ${path.dirname(link)} to PATH to run \`mi\``)
