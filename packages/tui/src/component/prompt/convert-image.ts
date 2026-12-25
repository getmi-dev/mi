import { copyFile, mkdtemp, rm, stat, symlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

/**
 * Image formats OpenTUI's `<image>` and common model APIs do not decode directly; pasted local files with these
 * extensions are converted on the fly to PNG (when transparent or an icon) or JPEG.
 */
export const CONVERTIBLE_IMAGE_EXTENSIONS = new Set([
  ".avif",
  ".bmp",
  ".heic",
  ".heif",
  ".ico",
  ".jxl",
  ".tif",
  ".tiff",
])

/** Cap source size before invoking a decoder so huge files cannot exhaust memory. */
export const MAX_CONVERTIBLE_SOURCE_BYTES = 50 * 1024 * 1024

const CONVERSION_TIMEOUT_MS = 15_000
const HEIF_CONVERT_EXTENSIONS = new Set([".heic", ".heif", ".avif"])
const TRANSPARENT_PIX_FMT = /(?:^|[^a-z])(?:rgba|bgra|argb|abgr|yuva|ya\d|pal8|gbrap)/i

export type ConvertedImage = Readonly<{
  mime: "image/jpeg" | "image/png"
  content: Uint8Array
  extension: ".jpg" | ".png"
}>

export type ImageConversionFailureReason = "no-converter" | "too-large" | "failed"

export type ConvertImageResult =
  | Readonly<{ ok: true; image: ConvertedImage }>
  | Readonly<{ ok: false; reason: ImageConversionFailureReason }>

export type CommandResult = Readonly<{
  exitCode: number
  stdout: Uint8Array
}>

export type ConverterRuntime = Readonly<{
  platform: string
  which(command: string): string | null
  run(args: readonly string[], timeoutMs: number): Promise<CommandResult>
}>

type TargetFormat = "jpeg" | "png"

export function isConvertibleImagePath(file: string) {
  return CONVERTIBLE_IMAGE_EXTENSIONS.has(path.extname(file).toLowerCase())
}

export function convertedAttachmentFilename(filepath: string, extension: ".jpg" | ".png") {
  const base = path.basename(filepath)
  const ext = path.extname(base)
  return (ext ? base.slice(0, -ext.length) : base) + extension
}

export function conversionWarningMessage(
  warning: Readonly<{ file: string; reason: ImageConversionFailureReason }>,
  platform: string,
) {
  const name = path.basename(warning.file)
  if (warning.reason === "too-large") {
    return `${name} is over the attachment size limit, so its path was pasted as text`
  }
  if (warning.reason === "no-converter") {
    const hint =
      platform === "darwin" ? "sips, ImageMagick, or ffmpeg unavailable" : "install ImageMagick, libheif, or ffmpeg"
    return `Could not convert ${name} (${hint}), so its path was pasted as text`
  }
  return `Could not convert ${name}, so its path was pasted as text`
}

export async function convertImageForAttachment(
  file: string,
  maxBytes: number,
  runtime: ConverterRuntime = defaultRuntime,
): Promise<ConvertImageResult> {
  const info = await stat(file).catch(() => undefined)
  if (!info?.isFile()) return { ok: false, reason: "failed" }
  if (info.size > MAX_CONVERTIBLE_SOURCE_BYTES) return { ok: false, reason: "too-large" }

  const ext = path.extname(file).toLowerCase()
  const dir = await mkdtemp(path.join(os.tmpdir(), "mi-image-"))
  try {
    // Symlink to a clean name so user paths with brackets, colons, or leading dashes never confuse CLI parsers.
    const input = path.join(dir, `input${ext}`)
    await symlink(path.resolve(file), input).catch(() => copyFile(file, input))

    const converters = orderedConverters(runtime, ext)
    if (converters.length === 0) return { ok: false, reason: "no-converter" }

    let tooLarge = false
    for (const converter of converters) {
      const attempt = await converter(input, dir, ext, maxBytes, runtime)
      if (attempt.ok) return attempt
      if (attempt.reason === "too-large") tooLarge = true
    }
    return { ok: false, reason: tooLarge ? "too-large" : "failed" }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

type ConverterAttempt = (
  input: string,
  dir: string,
  ext: string,
  maxBytes: number,
  runtime: ConverterRuntime,
) => Promise<ConvertImageResult>

function orderedConverters(runtime: ConverterRuntime, ext: string): ConverterAttempt[] {
  const list: ConverterAttempt[] = []
  const has = (cmd: string) => Boolean(runtime.which(cmd))

  if (runtime.platform === "darwin" && has("sips")) {
    list.push(convertWithSips)
  }
  if (has("magick")) {
    list.push(convertWithMagick)
  } else if (has("convert")) {
    list.push(convertWithLegacyConvert)
  }
  if (runtime.platform !== "darwin" && HEIF_CONVERT_EXTENSIONS.has(ext) && has("heif-convert")) {
    list.push(convertWithHeifConvert)
  }
  if (has("vips")) {
    list.push(convertWithVips)
  }
  if (runtime.platform === "darwin" && HEIF_CONVERT_EXTENSIONS.has(ext) && has("heif-convert")) {
    list.push(convertWithHeifConvert)
  }
  if (has("ffmpeg")) {
    list.push(convertWithFfmpeg)
  }
  return list
}

async function convertWithSips(
  input: string,
  dir: string,
  ext: string,
  maxBytes: number,
  runtime: ConverterRuntime,
): Promise<ConvertImageResult> {
  const format = await detectTargetFormat(ext, async () => {
    const probe = await runtime.run(["sips", "-g", "hasAlpha", input], CONVERSION_TIMEOUT_MS)
    return probe.exitCode === 0 && /hasAlpha:\s*yes/i.test(decodeUtf8(probe.stdout))
  })
  const output = outputPath(dir, "sips", format)
  const args =
    format === "png"
      ? ["sips", "-s", "format", "png", input, "--out", output]
      : ["sips", "-s", "format", "jpeg", "-s", "formatOptions", "90", input, "--out", output]
  const result = await runtime.run(args, CONVERSION_TIMEOUT_MS)
  if (result.exitCode !== 0) return { ok: false, reason: "failed" }
  return readConvertedOutput([output], format, maxBytes)
}

async function convertWithMagick(
  input: string,
  dir: string,
  ext: string,
  maxBytes: number,
  runtime: ConverterRuntime,
): Promise<ConvertImageResult> {
  return convertWithImageMagick("magick", ["magick", "identify"], input, dir, ext, maxBytes, runtime)
}

async function convertWithLegacyConvert(
  input: string,
  dir: string,
  ext: string,
  maxBytes: number,
  runtime: ConverterRuntime,
): Promise<ConvertImageResult> {
  const identify = runtime.which("identify") ? (["identify"] as const) : undefined
  return convertWithImageMagick("convert", identify, input, dir, ext, maxBytes, runtime)
}

async function convertWithImageMagick(
  command: string,
  identify: readonly string[] | undefined,
  input: string,
  dir: string,
  ext: string,
  maxBytes: number,
  runtime: ConverterRuntime,
): Promise<ConvertImageResult> {
  const frame = `${input}[0]`
  const format = await detectTargetFormat(ext, async () => {
    if (!identify) return false
    const probe = await runtime.run([...identify, "-format", "%[opaque]", frame], CONVERSION_TIMEOUT_MS)
    return probe.exitCode === 0 && decodeUtf8(probe.stdout).trim().toLowerCase() === "false"
  })
  const output = outputPath(dir, command, format)
  const args =
    format === "png"
      ? [command, frame, "-auto-orient", output]
      : [command, frame, "-auto-orient", "-background", "white", "-alpha", "remove", "-alpha", "off", "-quality", "90", output]
  const result = await runtime.run(args, CONVERSION_TIMEOUT_MS)
  if (result.exitCode !== 0) return { ok: false, reason: "failed" }
  return readConvertedOutput([output], format, maxBytes)
}

async function convertWithHeifConvert(
  input: string,
  dir: string,
  _ext: string,
  maxBytes: number,
  runtime: ConverterRuntime,
): Promise<ConvertImageResult> {
  const output = outputPath(dir, "heif", "jpeg")
  const result = await runtime.run(["heif-convert", "-q", "90", input, output], CONVERSION_TIMEOUT_MS)
  if (result.exitCode !== 0) return { ok: false, reason: "failed" }
  // Multi-image HEIC files make heif-convert suffix the primary output with `-1`.
  return readConvertedOutput([output, output.replace(/\.jpg$/, "-1.jpg")], "jpeg", maxBytes)
}

async function convertWithVips(
  input: string,
  dir: string,
  ext: string,
  maxBytes: number,
  runtime: ConverterRuntime,
): Promise<ConvertImageResult> {
  const format = await detectTargetFormat(ext, async () => {
    if (!runtime.which("vipsheader")) return false
    const probe = await runtime.run(["vipsheader", "-f", "bands", input], CONVERSION_TIMEOUT_MS)
    if (probe.exitCode !== 0) return false
    const bands = Number(decodeUtf8(probe.stdout).trim())
    return bands === 2 || bands === 4
  })
  const output = outputPath(dir, "vips", format)
  const destination = format === "png" ? output : `${output}[Q=90]`
  const result = await runtime.run(["vips", "autorot", input, destination], CONVERSION_TIMEOUT_MS)
  if (result.exitCode !== 0) return { ok: false, reason: "failed" }
  return readConvertedOutput([output], format, maxBytes)
}

async function convertWithFfmpeg(
  input: string,
  dir: string,
  ext: string,
  maxBytes: number,
  runtime: ConverterRuntime,
): Promise<ConvertImageResult> {
  const format = await detectTargetFormat(ext, async () => {
    if (!runtime.which("ffprobe")) return false
    const probe = await runtime.run(
      [
        "ffprobe",
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=pix_fmt",
        "-of",
        "default=nw=1:nk=1",
        input,
      ],
      CONVERSION_TIMEOUT_MS,
    )
    return probe.exitCode === 0 && TRANSPARENT_PIX_FMT.test(decodeUtf8(probe.stdout).trim())
  })
  const output = outputPath(dir, "ffmpeg", format)
  const args =
    format === "png"
      ? ["ffmpeg", "-v", "error", "-y", "-i", input, "-frames:v", "1", output]
      : ["ffmpeg", "-v", "error", "-y", "-i", input, "-frames:v", "1", "-q:v", "3", output]
  const result = await runtime.run(args, CONVERSION_TIMEOUT_MS)
  if (result.exitCode !== 0) return { ok: false, reason: "failed" }
  return readConvertedOutput([output], format, maxBytes)
}

async function detectTargetFormat(ext: string, hasAlpha: () => Promise<boolean>): Promise<TargetFormat> {
  if (ext === ".ico") return "png"
  return (await hasAlpha().catch(() => false)) ? "png" : "jpeg"
}

function outputPath(dir: string, tag: string, format: TargetFormat) {
  return path.join(dir, `${tag}.${format === "png" ? "png" : "jpg"}`)
}

async function readConvertedOutput(
  candidates: readonly string[],
  format: TargetFormat,
  maxBytes: number,
): Promise<ConvertImageResult> {
  for (const candidate of candidates) {
    const info = await stat(candidate).catch(() => undefined)
    if (!info?.isFile() || info.size === 0) continue
    if (info.size > maxBytes) return { ok: false, reason: "too-large" }
    const content = new Uint8Array(await Bun.file(candidate).arrayBuffer())
    if (content.byteLength > maxBytes) return { ok: false, reason: "too-large" }
    if (!matchesFormatMagic(content, format)) return { ok: false, reason: "failed" }
    return {
      ok: true,
      image:
        format === "png"
          ? { mime: "image/png", content, extension: ".png" }
          : { mime: "image/jpeg", content, extension: ".jpg" },
    }
  }
  return { ok: false, reason: "failed" }
}

function matchesFormatMagic(bytes: Uint8Array, format: TargetFormat) {
  if (format === "png") {
    return bytes.byteLength >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
  }
  return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
}

function decodeUtf8(bytes: Uint8Array) {
  return new TextDecoder().decode(bytes)
}

const defaultRuntime: ConverterRuntime = {
  platform: process.platform,
  which: (command) => Bun.which(command),
  async run(args, timeoutMs) {
    try {
      const proc = Bun.spawn([...args], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      })
      const timer = setTimeout(() => {
        try {
          proc.kill()
        } catch {}
      }, timeoutMs)
      try {
        const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).bytes(), proc.exited])
        return { exitCode, stdout }
      } finally {
        clearTimeout(timer)
      }
    } catch {
      return { exitCode: -1, stdout: new Uint8Array() }
    }
  },
}
