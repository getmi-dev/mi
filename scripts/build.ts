#!/usr/bin/env bun
// bun run build [--target <os>-<arch>]
// Builds dist/mi-code-<version>-<os>-<arch>.tar.gz:
//   mi                  one executable, compiled with bun: the CLI, TUI and core (packages/cli/src/main.ts; the
//                       host every window shares is `mi host`). It embeds the TUI's syntax grammars as a zstd
//                       tarball, extracted to its cache on first use.
//   LICENSE, licenses/  Mi's license, OpenCode's, and third-party notices
// Only host builds are tested; --target is passed to bun for other platforms.
import { $ } from "bun"
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { fetchGrammars } from "./grammars"

const root = path.resolve(import.meta.dir, "..")
const tuiDir = path.join(root, "packages/tui")
const cliDir = path.join(root, "packages/cli")
const version: string = (await Bun.file(path.join(cliDir, "package.json")).json()).version

const host = `${process.platform}-${process.arch}`
let target: string
try {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      target: { type: "string" },
    },
  })
  target = values.target ?? host
} catch (error) {
  console.error(`build: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}
const [os, arch] = target.split("-") as [string, string]
if (!["linux", "darwin"].includes(os) || !["arm64", "x64"].includes(arch)) {
  console.error(`build: unsupported target ${target} (expected linux|darwin-arm64|x64)`)
  process.exit(2)
}
if (target !== host) console.warn(`build: cross-building ${target} on ${host} is untested.`)

const name = `mi-code-${version}-${target}`
const dist = path.join(root, "dist")
const out = path.join(dist, name)
const work = path.join(dist, `.work-${target}`)
for (const dir of [out, work]) {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
}

// ── Embedded archives ────────────────────────────────────────────────────────────────────────

interface Archive {
  readonly file: string
  readonly hash: string
}

/**
 * A zstd-compressed tarball of `dir`'s contents, checked by extracting it as `mi` will (Bun.Archive, which
 * skips hard links and special files): every file must come back, executables still executable.
 */
async function packDirectory(dir: string, file: string): Promise<Archive> {
  const reproducible =
    process.platform === "linux"
      ? ["--sort=name", "--owner=0", "--group=0", "--numeric-owner", "--mtime=@0", "--hard-dereference"]
      : []
  const tar = await $`tar ${reproducible} -cf - -C ${dir} .`.arrayBuffer()
  const compressed = Bun.zstdCompressSync(new Uint8Array(tar), { level: 19 })
  await Bun.write(file, compressed)

  const check = `${file}.check`
  rmSync(check, { recursive: true, force: true })
  mkdirSync(check)
  let expected: Map<string, number>
  let actual: Map<string, number>
  try {
    await new Bun.Archive(Bun.zstdDecompressSync(compressed)).extract(check)
    const listing = (base: string) => {
      const files = new Map<string, number>()
      const walk = (current: string) => {
        for (const entry of readdirSync(current, { withFileTypes: true })) {
          const child = path.join(current, entry.name)
          if (entry.isDirectory()) walk(child)
          else files.set(path.relative(base, child), statSync(child).mode & 0o111)
        }
      }
      walk(base)
      return files
    }
    expected = listing(dir)
    actual = listing(check)
  } finally {
    rmSync(check, { recursive: true, force: true })
  }
  const missing = [...expected].filter(([entry, exec]) => actual.get(entry) !== exec).map(([entry]) => entry)
  if (missing.length || actual.size !== expected.size)
    throw new Error(`build: ${path.basename(file)} does not extract as packed: ${missing.slice(0, 5).join(", ")}`)
  const hash = new Bun.CryptoHasher("sha256").update(compressed).digest("hex").slice(0, 16)
  console.log(`build: ${path.basename(file)} ${(compressed.length / 1024 / 1024).toFixed(1)} MiB (${expected.size} files)`)
  return { file, hash }
}

/** The TUI's syntax grammars, verified against scripts/grammars.lock.json, as an archive. */
async function packGrammars(): Promise<{ archive: Archive; licenses: string }> {
  console.log("build: grammars")
  const cache = path.join(root, ".cache/grammars")
  const dir = path.join(work, "grammars")
  await fetchGrammars(cache)
  await fetchGrammars(dir, cache)
  return { archive: await packDirectory(dir, path.join(work, "grammars.tar.zst")), licenses: path.join(dir, "LICENSES.md") }
}

// ── mi ───────────────────────────────────────────────────────────────────────────────────────

async function buildMi(grammars: Archive): Promise<string[]> {
  console.log("build: compiling mi")
  const { createSolidTransformPlugin } = await import(Bun.resolveSync("@opentui/solid/bun-plugin", tuiDir))
  // TUI plugins load `effect` and `@opencode/plugin` modules found on disk at runtime; the binary has
  // no node_modules, so generate static loaders for them, as OpenCode's own build does.
  const pluginPackage = path.dirname(Bun.resolveSync("@opencode/plugin/package.json", tuiDir))
  const runtimeModules = await import(path.join(pluginPackage, "dist/runtime-modules.js"))
  const entries: Map<string, string> = runtimeModules.discoverPluginRuntimeSpecifiers()
  const loaderFor = (specifier: string, resolved: string) => {
    // Fold effect/* subpaths that simply re-export a member of their parent module (eliminates ~394 wrapper chunks).
    if (specifier.startsWith("effect/")) {
      const slash = specifier.lastIndexOf("/")
      const parent = specifier.slice(0, slash)
      const member = specifier.slice(slash + 1)
      const parentResolved = entries.get(parent)
      if (member !== "index" && parentResolved) {
        try {
          if (require(parentResolved)[member] === require(resolved)) {
            return `() => require(${JSON.stringify(parentResolved)})[${JSON.stringify(member)}]`
          }
        } catch {}
      }
    }
    return `() => require(${JSON.stringify(resolved)})`
  }
  const runtimeModulesSource = [
    "export const resolveHostPackageRoots = () => []",
    "const modules = {",
    // By resolved path: some subpaths resolve on disk but not through the package's exports.
    ...[...entries].map(([specifier, resolved]) => `  ${JSON.stringify(specifier)}: ${loaderFor(specifier, resolved)},`),
    "}",
    "export const loadRuntimeModules = () => modules",
  ].join("\n")
  const embedded = [
    `import grammarsFile from ${JSON.stringify(grammars.file)} with { type: "file" }`,
    `export const grammars = { file: grammarsFile, hash: ${JSON.stringify(grammars.hash)} }`,
  ].join("\n")
  const useThinClient = (os === "linux" || os === "darwin") && Boolean(Bun.which("zig"))
  const outfile = path.join(out, useThinClient ? "mi-runtime" : "mi")
  const result = await Bun.build({
    entrypoints: [path.join(cliDir, "src/main.ts")],
    plugins: [
      createSolidTransformPlugin(),
      {
        name: "mi-plugin-runtime",
        setup(build) {
          build.onLoad({ filter: /@opencode[/\\]plugin[/\\]dist[/\\]runtime-modules\.js$/ }, () => ({
            contents: runtimeModulesSource,
            loader: "js",
          }))
        },
      },
      {
        // The runtime JSX transform is for running from source; the build already transformed everything.
        name: "mi-no-preload",
        setup(build) {
          build.onResolve({ filter: /^@mi-code\/tui\/preload$/ }, () => ({ path: "preload", namespace: "mi-empty" }))
          build.onLoad({ filter: /.*/, namespace: "mi-empty" }, () => ({ contents: "export {}", loader: "js" }))
        },
      },
      {
        // The archives above (packages/cli/src/virtual-modules.d.ts).
        name: "mi-embedded",
        setup(build) {
          build.onResolve({ filter: /^mi:embedded$/ }, () => ({ path: "embedded", namespace: "mi-embedded" }))
          build.onLoad({ filter: /.*/, namespace: "mi-embedded" }, () => ({ contents: embedded, loader: "js" }))
        },
      },
    ],
    format: "esm",
    minify: true,
    // Precompiled bytecode: mi starts evaluating its modules in ~20 ms instead of ~170 ms, so the TUI's first
    // frame comes ~200 ms after launch.
    bytecode: true,
    metafile: true,
    // The build's environment must not be inlined.
    env: "disable",
    compile: {
      target: `bun-${os}-${arch}` as Bun.Build.CompileTarget,
      outfile,
      // A user's bunfig.toml or .env must not change how mi runs.
      autoloadBunfig: false,
      autoloadDotenv: false,
    },
    define: os === "linux" ? { "process.env.OPENTUI_LIBC": JSON.stringify("glibc") } : {},
  })
  if (!result.success) {
    for (const message of result.logs) console.error(message)
    throw new Error("bun build failed")
  }
  if (useThinClient) {
    const zigTargetMap: Record<string, string> = {
      "linux-x64": "x86_64-linux-musl",
      "linux-arm64": "aarch64-linux-musl",
      "darwin-x64": "x86_64-macos",
      "darwin-arm64": "aarch64-macos",
    }
    const zigTarget = zigTargetMap[target]
    if (!zigTarget) throw new Error(`build: no zig target mapping for ${target}`)
    const clientSrc = path.join(cliDir, "native/mi-client.zig")
    const clientOut = path.join(out, "mi")
    console.log(`build: compiling thin client mi (${zigTarget})`)
    await $`zig build-exe -target ${zigTarget} -O ReleaseSmall -fstrip -lc -femit-bin=${clientOut} ${clientSrc}`
  }
  const metafile = typeof result.metafile === "string" ? JSON.parse(result.metafile) : result.metafile
  return Object.keys(metafile?.inputs ?? {})
}

// ── Licenses ─────────────────────────────────────────────────────────────────────────────────

interface PackageInfo {
  name: string
  version: string
  license: string
  dir: string
}

/** The package.json `license` (or legacy `licenses`). */
function declaredLicense(dir: string): string {
  const manifest = path.join(dir, "package.json")
  const pkg = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")) : {}
  const declared =
    typeof pkg.license === "string"
      ? pkg.license
      : (pkg.license?.type ??
        (Array.isArray(pkg.licenses) ? pkg.licenses.map((l: { type?: string }) => l.type).join(" OR ") : undefined))
  return declared || "Unknown"
}

/** License files in the package, plus the file a `SEE LICENSE IN <file>` declaration names, verbatim. */
function licenseTexts(p: PackageInfo): { texts: string[]; missing?: string } {
  if (!existsSync(p.dir)) return { texts: [] }
  const rootDir = path.resolve(p.dir)
  const files = readdirSync(rootDir).filter((file) => {
    if (!/^(licen[cs]e|copying|notice)/i.test(file)) return false
    try {
      return statSync(path.join(rootDir, file)).isFile()
    } catch {
      return false
    }
  })
  const referenced = /^SEE LICEN[CS]E IN (.+)$/i.exec(p.license)?.[1]?.trim()
  let missing: string | undefined
  if (referenced) {
    const resolved = path.resolve(rootDir, referenced)
    const rel = path.relative(rootDir, resolved)
    const inside = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)
    let isFile = false
    if (inside) {
      try {
        isFile = statSync(resolved).isFile()
      } catch {}
    }
    if (!isFile) missing = referenced
    else if (!files.includes(rel)) files.push(rel)
  }
  const texts = files.sort().map((file) => `### ${file}\n\n${readFileSync(path.join(rootDir, file), "utf8").trim()}`)
  return { texts, missing }
}

/** Writes the notices and returns the packages that have no license text. */
function writeNotices(file: string, title: string, packages: PackageInfo[]): string[] {
  const unique = [...new Map(packages.map((p) => [`${p.name}@${p.version}`, p])).values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  )
  const withoutText: string[] = []
  const sections = unique.map((p) => {
    const { texts, missing } = licenseTexts(p)
    const notes = [
      ...(missing ? [`The package declares \`${p.license}\`, but has no ${missing}.`] : []),
      ...(texts.length ? [] : ["No license file in the package."]),
    ]
    if (!texts.length) withoutText.push(`${p.name}@${p.version} (${p.license})`)
    return [`## ${p.name}@${p.version} (${p.license})`, ...notes, ...texts].join("\n\n")
  })
  writeFileSync(file, `# ${title}\n\n${sections.join("\n\n")}\n`)
  return withoutText
}

const packageInfo = (dir: string): PackageInfo[] => {
  const manifest = path.join(dir, "package.json")
  if (!existsSync(manifest)) return []
  const pkg = JSON.parse(readFileSync(manifest, "utf8"))
  return pkg.name ? [{ name: pkg.name, version: pkg.version, license: declaredLicense(dir), dir }] : []
}

/** Packages bundled into mi, from the build's module inputs. */
function bundledPackages(inputs: string[]): PackageInfo[] {
  const dirs = new Set<string>()
  for (const input of inputs) {
    const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(path.resolve(root, input))
    if (match?.[1]) dirs.add(match[1])
  }
  return [...dirs].flatMap(packageInfo)
}

async function writeLicenses(inputs: string[], grammarLicenses: string) {
  const licenses = path.join(out, "licenses")
  mkdirSync(licenses, { recursive: true })
  cpSync(path.join(root, "LICENSE"), path.join(out, "LICENSE"))
  cpSync(path.join(tuiDir, "LICENSE"), path.join(licenses, "OpenCode-LICENSE"))
  cpSync(grammarLicenses, path.join(licenses, "THIRD-PARTY-NOTICES-grammars.md"))
  const withoutText = writeNotices(path.join(licenses, "THIRD-PARTY-NOTICES-mi.md"), "Third-party packages bundled into mi", bundledPackages(inputs))
  if (withoutText.length) console.warn(`build: no license text in ${withoutText.length} packages:\n  ${withoutText.join("\n  ")}`)
}

// ── Main ─────────────────────────────────────────────────────────────────────────────────────

try {
  const grammars = await packGrammars()
  const inputs = await buildMi(grammars.archive)
  await writeLicenses(inputs, grammars.licenses)
  const archive = path.join(dist, `${name}.tar.gz`)
  rmSync(archive, { force: true })
  await $`tar -czf ${archive} -C ${dist} ${name}`
  const size = (file: string) => `${(statSync(file).size / 1024 / 1024).toFixed(1)} MiB`
  console.log(`build: wrote ${path.relative(root, archive)} (${size(archive)}; mi ${size(path.join(out, "mi"))})`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
