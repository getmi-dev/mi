#!/usr/bin/env bun
// bun scripts/grammars.ts [--out <dir>] [--update]
// Fetches the tree-sitter grammars and highlight queries named in packages/tui/src/parsers-config.ts, so the TUI never
// downloads them at runtime. Every file comes from its pinned URL in scripts/grammars.lock.json and must match the
// recorded sha256. Writes <dir>/manifest.json (source URL → local file), which packages/tui/src/util/grammars.ts reads,
// and <dir>/LICENSES.md with the license of every repository a file comes from. <dir> defaults to .cache/grammars.
// --update pins every source URL (branches resolve to their current commit) and records new hashes.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import parsersConfig from "../packages/tui/src/parsers-config"

const root = path.resolve(import.meta.dir, "..")
const lockFile = path.join(import.meta.dir, "grammars.lock.json")

interface Pin {
  url: string
  sha256: string
}
interface Lock {
  files: Record<string, Pin>
  licenses: Record<string, Pin>
}

// The Nix grammar is built from nix-community/tree-sitter-nix and published on ast-grep's website.
const GRAMMAR_REPOSITORY: Record<string, string> = { "ast-grep/ast-grep.github.io": "nix-community/tree-sitter-nix" }
const LICENSE_FILES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENSE-MIT", "COPYING", "COPYING.txt"]

const FETCH_TIMEOUT_MS = 30_000
const CONCURRENCY = 8

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")

async function download(url: string): Promise<Uint8Array> {
  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (!response.ok) throw new Error(`grammars: GET ${url}: ${response.status} ${response.statusText}`)
  return new Uint8Array(await response.arrayBuffer())
}

async function runPool<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>) {
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!
      await worker(item)
    }
  })
  await Promise.all(runners)
}

/** Owner/repository and ref of a GitHub release asset or raw file URL. */
export function parseGitHubUrl(url: string): { repo: string; ref: string; file?: string } {
  const release = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\//.exec(url)
  if (release) return { repo: release[1]!, ref: release[2]! }
  const raw =
    /^https:\/\/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\/(.+)$/.exec(url) ??
    /^https:\/\/github\.com\/([^/]+\/[^/]+)\/raw\/(.+)$/.exec(url)
  if (!raw) throw new Error(`grammars: not a GitHub URL: ${url}`)
  const rest = raw[2]!
  const branch = /^refs\/(?:heads|tags)\/([^/]+)\/(.+)$/.exec(rest)
  if (branch) return { repo: raw[1]!, ref: branch[1]!, file: branch[2]! }
  const slash = rest.indexOf("/")
  if (slash === -1) throw new Error(`grammars: missing file path in GitHub URL: ${url}`)
  return { repo: raw[1]!, ref: rest.slice(0, slash), file: rest.slice(slash + 1) }
}

const commits = new Map<string, Promise<string>>()
/** The commit a branch or tag points to now. */
function resolveCommit(repo: string, ref: string): Promise<string> {
  if (/^[0-9a-f]{40}$/.test(ref)) return Promise.resolve(ref)
  const key = `${repo}@${ref}`
  let commit = commits.get(key)
  if (!commit) {
    commit = (async () => {
      const patterns = ref === "HEAD" ? ["HEAD"] : [`refs/heads/${ref}`, `refs/tags/${ref}`, `refs/tags/${ref}^{}`]
      const proc = Bun.spawn(["git", "ls-remote", "--", `https://github.com/${repo}`, ...patterns], {
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
      const lines = stdout.trim().split("\n").filter(Boolean)
      // A peeled annotated tag (`^{}`) names the commit; otherwise prefer exact tag or branch match.
      const line =
        ref === "HEAD"
          ? lines.find((entry) => entry.endsWith("\tHEAD"))
          : (lines.find((entry) => entry.endsWith(`\trefs/tags/${ref}^{}`)) ??
            lines.find((entry) => entry.endsWith(`\trefs/tags/${ref}`)) ??
            lines.find((entry) => entry.endsWith(`\trefs/heads/${ref}`)))
      if (exitCode !== 0 || !line) throw new Error(`grammars: cannot resolve ${key}`)
      return line.split("\t")[0]!
    })()
    commits.set(key, commit)
  }
  return commit
}

/** Release assets are pinned by tag (and hash); raw files by commit. */
async function pinUrl(url: string): Promise<string> {
  const { repo, ref, file } = parseGitHubUrl(url)
  if (file === undefined) return url
  return `https://raw.githubusercontent.com/${repo}/${await resolveCommit(repo, ref)}/${file}`
}

async function pinLicense(repo: string, ref: string): Promise<Pin> {
  const commit = await resolveCommit(repo, ref)
  for (const name of LICENSE_FILES) {
    const url = `https://raw.githubusercontent.com/${repo}/${commit}/${name}`
    const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (response.ok) return { url, sha256: sha256(new Uint8Array(await response.arrayBuffer())) }
  }
  throw new Error(`grammars: no license file in ${repo}@${commit}`)
}

/** Source URLs per parser, as the TUI passes them to OpenTUI (which ignores `locals`). */
function sources() {
  return parsersConfig.parsers.map((parser) => {
    const queries = parser.queries as { highlights: string[]; injections?: string[] }
    return {
      filetype: parser.filetype,
      files: [
        { url: parser.wasm, name: path.basename(new URL(parser.wasm).pathname) },
        ...queries.highlights.map((url, i) => ({ url, name: `highlights${i ? `-${i}` : ""}.scm` })),
        ...(queries.injections ?? []).map((url, i) => ({ url, name: `injections${i ? `-${i}` : ""}.scm` })),
      ],
    }
  })
}

/** The repository whose license covers a file. */
const licenseRepo = (url: string) => {
  const { repo } = parseGitHubUrl(url)
  return GRAMMAR_REPOSITORY[repo] ?? repo
}
const licenseFile = (repo: string) => `licenses/${repo.replace("/", "_")}.txt`

async function update(): Promise<Lock> {
  const urls = sources().flatMap((parser) => parser.files.map((file) => file.url))
  const lock: Lock = { files: {}, licenses: {} }
  await runPool(urls, CONCURRENCY, async (url) => {
    const pinned = await pinUrl(url)
    lock.files[url] = { url: pinned, sha256: sha256(await download(pinned)) }
  })
  // A repository's license at the release its grammar comes from, else at the ref its queries come from.
  const refs = new Map<string, string>()
  for (const url of urls) {
    const { repo, ref, file } = parseGitHubUrl(url)
    if (GRAMMAR_REPOSITORY[repo]) refs.set(GRAMMAR_REPOSITORY[repo], "HEAD")
    else if (!refs.has(repo) || file === undefined) refs.set(repo, ref)
  }
  await runPool([...refs], CONCURRENCY, async ([repo, ref]) => {
    lock.licenses[repo] = await pinLicense(repo, ref)
  })
  const sorted = (record: Record<string, Pin>) => Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)))
  return { files: sorted(lock.files), licenses: sorted(lock.licenses) }
}

function readVerified(file: string, expectedSha256: string): Uint8Array | undefined {
  if (!existsSync(file)) return undefined
  const data = readFileSync(file)
  return sha256(data) === expectedSha256 ? data : undefined
}

/** Writes `pin` to `file` unless it is there already, copying it from `cached` if that matches; fails on a hash mismatch. */
async function fetchPinned(pin: Pin, file: string, cached?: string) {
  if (readVerified(file, pin.sha256)) return
  let data = cached ? readVerified(cached, pin.sha256) : undefined
  if (!data) {
    data = await download(pin.url)
    const actual = sha256(data)
    if (actual !== pin.sha256) throw new Error(`grammars: ${pin.url} has sha256 ${actual}, expected ${pin.sha256}`)
  }
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, data)
}

/** Fills `out`, taking verified files from the `cache` directory of an earlier run where possible. */
export async function fetchGrammars(out: string, cache?: string) {
  const lock: Lock = JSON.parse(readFileSync(lockFile, "utf8"))
  const parsers = sources()
  const manifest: Record<string, string> = {}
  const tasks: Array<{ pin: Pin; file: string; cached?: string }> = []
  for (const parser of parsers) {
    for (const { url, name } of parser.files) {
      const pin = lock.files[url]
      if (!pin) throw new Error(`grammars: ${url} is not in scripts/grammars.lock.json; run \`bun scripts/grammars.ts --update\``)
      const relative = `${parser.filetype}/${name}`
      manifest[url] = relative
      tasks.push({ pin, file: path.join(out, relative), cached: cache && path.join(cache, relative) })
    }
  }
  const repos = [...new Set(Object.keys(manifest).map(licenseRepo))].sort()
  for (const repo of repos) {
    const pin = lock.licenses[repo]
    if (!pin) throw new Error(`grammars: no license for ${repo} in scripts/grammars.lock.json; run with --update`)
    tasks.push({ pin, file: path.join(out, licenseFile(repo)), cached: cache && path.join(cache, licenseFile(repo)) })
  }
  await runPool(tasks, CONCURRENCY, ({ pin, file, cached }) => fetchPinned(pin, file, cached))

  const notices = repos.map((repo) => {
    const used = parsers.filter((parser) => parser.files.some((file) => licenseRepo(file.url) === repo))
    const text = readFileSync(path.join(out, licenseFile(repo)), "utf8").trim()
    const header = `## ${repo} (${used.map((parser) => parser.filetype).join(", ")})`
    return [header, "", `From ${lock.licenses[repo]!.url}`, "", text].join("\n")
  })
  writeFileSync(
    path.join(out, "LICENSES.md"),
    `# Tree-sitter grammars and highlight queries\n\nSources and sha256 hashes: manifest.json.\n\n${notices.join("\n\n")}\n`,
  )
  const files = Object.fromEntries(Object.entries(manifest).sort(([a], [b]) => a.localeCompare(b)))
  const pins = Object.fromEntries(Object.keys(files).map((url) => [url, lock.files[url]]))
  writeFileSync(path.join(out, "manifest.json"), `${JSON.stringify({ files, pins }, null, 2)}\n`)
}

if (import.meta.main) {
  let values: { out?: string; update?: boolean }
  try {
    ;({ values } = parseArgs({
      args: Bun.argv.slice(2),
      options: {
        out: { type: "string" },
        update: { type: "boolean" },
      },
    }))
  } catch (error) {
    console.error(`grammars: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(2)
  }
  const out = path.resolve(values.out ?? path.join(root, ".cache/grammars"))
  if (values.update) {
    writeFileSync(lockFile, `${JSON.stringify(await update(), null, 2)}\n`)
    console.log(`grammars: pinned ${path.relative(root, lockFile)}`)
  }
  await fetchGrammars(out)
  console.log(`grammars: ${path.relative(process.cwd(), out) || "."} is up to date`)
}
