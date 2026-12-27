import { expect, test } from "bun:test"
import FastCheck from "fast-check"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { resolveImageSource, serverFileExists } from "../../src/component/media/file"
import { tmpdir } from "../fixture/fixture"

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
const flag = FastCheck.boolean()
const holds = <T>(input: FastCheck.Arbitrary<T>, predicate: (value: T) => Promise<void>) =>
  FastCheck.assert(FastCheck.asyncProperty(input, predicate), { numRuns: 100 })

// A session's directory on a POSIX or Windows server, and others beside it; names that stay inside, or climb out raw,
// %-escaped, or behind an escaped separator. On a POSIX server, a backslash is part of a name.
const locations = ["/work|/work2", "/srv/my proj|/srv", "C:\\work|D:\\work"].map((roots) => roots.split("|"))
const NAMES = ["a", "my shot", "100%", "b.png", "..", "a\\..\\..\\b.png", "%2e%2e", "a%2F..%2F..", "a%5C..%5C.."]

// The "/"-separated path of a server file inside a directory, by a prefix test on its normalized path. A URL's path
// ending in "/" names the directory.
function within(file: string, directory: string) {
  const flavor = directory.includes("\\") ? path.win32 : path.posix
  const normal = flavor.normalize(file).replace(/(.)[\\/]$/, "$1")
  if (!normal.startsWith(directory + flavor.sep)) return undefined
  return normal.slice(directory.length + 1).replaceAll(flavor.sep, "/")
}

test("an image resolves to its own file on this machine, else to bytes from its URI, read from a remote server only inside the session's location", async () => {
  await using temporary = await tmpdir()
  const here = path.join(temporary.path, "here.png")
  await Bun.write(here, "here")
  const local = [here, path.join(temporary.path, "gone.png")].map((file) => pathToFileURL(file).href)
  const names = FastCheck.array(FastCheck.constantFrom(...NAMES), { minLength: 1, maxLength: 4 })
  const host = FastCheck.constantFrom("", "", "host")
  const server = FastCheck.tuple(FastCheck.constantFrom(...locations), flag, names, host)
  const item = FastCheck.record({
    kind: FastCheck.constant("image" as const),
    mime: FastCheck.constantFrom("image/png", "image/jpeg", "IMAGE/WEBP", "", "application/octet-stream"),
    name: FastCheck.constantFrom("shot.png", "shot.JPG", "shot", undefined),
    path: FastCheck.constantFrom(here, path.join(temporary.path, "gone.png"), undefined),
    uri: FastCheck.constantFrom("data", "media", "server", ...local),
    source: FastCheck.constantFrom(...local, undefined),
    located: flag,
    localServer: flag,
  })
  const bytes = FastCheck.uint8Array({ minLength: 1, maxLength: 32 })
  await holds(FastCheck.tuple(item, bytes, server), async ([input, bytes, [roots, other, names, host]]) => {
    const directory = roots[0]!
    const start = roots[other ? 1 : 0]!.replace(/^([A-Z]):\\/, "/$1:/").replaceAll(" ", "%20")
    const escaped = names.map((name) => (/%[25]/.test(name) ? name : encodeURIComponent(name)))
    const server = "file://" + host + start.replace(/\/$/, "") + "/" + escaped.join("/")
    const data = "data:" + input.mime + ";base64," + Buffer.from(bytes).toString("base64")
    const uri = { data, media: "media:" + sha256(bytes), server }[input.uri] ?? input.uri
    const location = input.located ? { directory } : undefined
    const reads: unknown[] = []
    const media = { read: async (ref: string) => (reads.push(ref), bytes) }
    const readFile = async (request: unknown) => (reads.push(request), bytes)
    const sources = { localServer: input.localServer, media, readFile }
    const outcome = await resolveImageSource({ ...input, id: "x", uri, location }, sources).catch(() => "rejected")
    // The file itself: a draft's, or on a local server the uri's or the source's a copy was read from.
    const own =
      input.path === here || (input.localServer && (uri.startsWith("file:") ? uri : input.source) === local[0])
    const url = URL.parse(uri)!
    const file = decodeURIComponent(url.pathname).replace(/^\/(?=[a-z]:)/i, "")
    const relative = url.protocol !== "file:" || url.host || !location ? undefined : within(file, directory)
    const read = uri.startsWith("media:") ? uri : relative !== undefined ? { path: relative, location } : undefined
    const copy = uri.startsWith("data:") ? uri : bytes
    const expected = own ? { outcome: here, reads: [] } : { outcome: copy, reads: read ? [read] : [] }
    const resolves = own || read || uri.startsWith("data:")
    expect({ outcome, reads }).toEqual(resolves ? expected : { outcome: "rejected", reads: [] })
  })
})

test("a remote server's file is looked for only inside the location, in its directory's listing", async () => {
  const names = FastCheck.array(FastCheck.constantFrom(...NAMES.slice(0, 6)), { minLength: 1, maxLength: 4 })
  const listing = FastCheck.subarray(["a", "b.png", "my shot"])
  const answer = FastCheck.constantFrom("file", "directory", "missing", "offline")
  const input = FastCheck.tuple(FastCheck.constantFrom(...locations), FastCheck.boolean(), names, listing, answer)
  await holds(input, async ([roots, other, parts, entries, type]) => {
    const location = { directory: roots[0]! }
    const separator = location.directory.includes("\\") ? "\\" : "/"
    const file = (other ? roots[1]! : location.directory) + separator + parts.join(separator)
    const listed: unknown[] = []
    const listFiles = async (request: { path: string }) => {
      listed.push(request)
      // A missing directory holds no file; another failure leaves the answer unknown.
      if (type === "missing") throw Object.assign(new Error("gone"), { _tag: "FileNotFoundError" })
      if (type === "offline") throw new Error("offline")
      return entries.map((name) => ({ path: request.path + "/" + name, type }))
    }
    const sources = { localServer: false, listFiles }
    const found = await serverFileExists(file, location, sources).catch(() => "unknown")
    const relative = within(file, location.directory)
    const named = type === "file" && entries.includes(path.posix.basename(relative ?? ""))
    const listing = [{ path: path.posix.dirname(relative ?? ""), location }]
    const expected = { found: type === "offline" ? "unknown" : named, listed: listing }
    expect({ found, listed }).toEqual(relative === undefined ? { found: false, listed: [] } : expected)
  })
})
