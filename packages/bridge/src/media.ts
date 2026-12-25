// Prompt attachments: pasted images and files outside the project are saved where the harness can read them; files
// the prompt only mentions from the project stay mentions, since the harness opens those itself.
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { isInside } from "./context"
import { badRequest } from "./http"

/** A file from `POST session/:id/prompt`. */
export interface PromptFile {
  readonly uri: string
  readonly name?: string
  readonly description?: string
  readonly mention?: { start: number; end: number; text: string }
  readonly source?: { type: "inline" } | { type: "uri"; uri: string }
}

export interface Attachment {
  readonly path: string
  readonly mime: string
  readonly name?: string
}

const MAX_BYTES = 50 * 1024 * 1024
const MAX_BASE64_LENGTH = Math.ceil((MAX_BYTES * 4) / 3) + 4
const MAX_URI_LENGTH = MAX_BYTES * 3

type Resolved = { readonly kind: "saved"; readonly attachment: Attachment } | { readonly kind: "mention"; readonly mime: string }

/** The prompt's files for the harness, and as the transcript shows them. */
export async function promptFiles(input: { files: ReadonlyArray<PromptFile>; directory: string; attachmentsDir: string }) {
  const files: Attachment[] = []
  const shown: unknown[] = []
  for (const file of input.files) {
    // The transcript renders these as prompt attachments, which always carry a mime type and a source.
    const source = file.source ?? (file.uri.startsWith("data:") ? { type: "inline" } : { type: "uri", uri: file.uri })
    const resolved = await save(file, input)
    if (resolved.kind === "mention") {
      shown.push({ ...file, mime: resolved.mime, source })
      continue
    }
    const saved = resolved.attachment
    files.push(saved)
    shown.push({ ...file, uri: Bun.pathToFileURL(saved.path).href, mime: saved.mime, source, ...(saved.name ? { name: saved.name } : {}) })
  }
  return { files, shown }
}

async function save(file: PromptFile, input: { directory: string; attachmentsDir: string }): Promise<Resolved> {
  if (file.uri.startsWith("data:")) {
    const comma = file.uri.indexOf(",")
    if (comma < 0) throw badRequest(`${file.name ?? "An attachment"} is not a valid data URI`)
    const header = file.uri.slice(5, comma)
    const mime = header.split(";")[0] || "application/octet-stream"
    const payload = file.uri.slice(comma + 1)
    const isBase64 = header.endsWith(";base64")
    if (isBase64 && payload.length > MAX_BASE64_LENGTH) {
      throw badRequest(`${file.name ?? "An attachment"} is larger than 50 MB`)
    }
    if (!isBase64 && payload.length > MAX_URI_LENGTH) {
      throw badRequest(`${file.name ?? "An attachment"} is larger than 50 MB`)
    }
    let bytes: Buffer
    if (isBase64) {
      bytes = Buffer.from(payload, "base64")
    } else {
      try {
        bytes = Buffer.from(decodeURIComponent(payload), "utf8")
      } catch {
        throw badRequest(`${file.name ?? "An attachment"} has malformed percent-encoding`)
      }
    }
    if (bytes.byteLength > MAX_BYTES) throw badRequest(`${file.name ?? "An attachment"} is larger than 50 MB`)
    await mkdir(input.attachmentsDir, { recursive: true })
    const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 16)
    const name = file.name ?? `attachment.${mime.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "bin"}`
    const target = path.join(input.attachmentsDir, `${hash}-${path.basename(name)}`)
    if (!(await Bun.file(target).exists())) await Bun.write(target, bytes)
    return { kind: "saved", attachment: { path: target, mime, name } }
  }
  if (!file.uri.startsWith("file:")) throw badRequest(`Attachments from ${file.uri.split(":")[0]} URLs are not supported`)
  let url: URL
  let filePath: string
  try {
    url = new URL(file.uri)
    filePath = fileURLToPath(url)
  } catch {
    throw badRequest(`${file.name ?? file.uri} is not a valid file URI`)
  }
  const handle = Bun.file(filePath)
  const stat = await handle.stat().catch(() => undefined)
  if (!stat) throw badRequest(`${file.name ?? filePath} does not exist`)
  if (stat.isDirectory()) return { kind: "mention", mime: "application/x-directory" }
  const mime = handle.type.split(";")[0] || "application/octet-stream"
  const inProject = isInside(input.directory, filePath)
  // A directory, a line range or a project file the prompt mentions: the harness opens it itself.
  if (url.search || (inProject && !/^(image|video|audio)\//.test(mime))) return { kind: "mention", mime }
  return { kind: "saved", attachment: { path: filePath, mime, name: file.name ?? path.basename(filePath) } }
}
