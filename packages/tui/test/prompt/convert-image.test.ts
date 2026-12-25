import { describe, expect, test } from "bun:test"
import { truncate } from "node:fs/promises"
import path from "node:path"
import {
  conversionWarningMessage,
  convertedAttachmentFilename,
  convertImageForAttachment,
  MAX_CONVERTIBLE_SOURCE_BYTES,
  type ConverterRuntime,
} from "../../src/component/prompt/convert-image"
import { tmpdir } from "../fixture/fixture"

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function fakeRuntime(input: {
  platform?: string
  commands: readonly string[]
  run: (args: readonly string[]) => Promise<{ exitCode: number; stdout?: string | Uint8Array }>
}): ConverterRuntime {
  const available = new Set(input.commands)
  return {
    platform: input.platform ?? "linux",
    which: (command) => (available.has(command) ? `/usr/bin/${command}` : null),
    run: async (args) => {
      const result = await input.run(args)
      const stdout =
        typeof result.stdout === "string" ? new TextEncoder().encode(result.stdout) : (result.stdout ?? new Uint8Array())
      return { exitCode: result.exitCode, stdout }
    },
  }
}

describe("convertImageForAttachment", () => {
  test("returns no-converter when no system image tool is installed", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "photo.heic")
    await Bun.write(file, new Uint8Array([1, 2, 3]))

    const result = await convertImageForAttachment(
      file,
      1024,
      fakeRuntime({
        commands: [],
        run: async () => ({ exitCode: 1 }),
      }),
    )

    expect(result).toEqual({ ok: false, reason: "no-converter" })
  })

  test("prefers sips on macOS and converts opaque HEIC to JPEG", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "photo.heic")
    await Bun.write(file, new Uint8Array([1, 2, 3]))
    const calls: string[][] = []

    const result = await convertImageForAttachment(
      file,
      1024,
      fakeRuntime({
        platform: "darwin",
        commands: ["sips", "magick"],
        run: async (args) => {
          calls.push([...args])
          if (args[0] === "sips" && args[1] === "-g") {
            return { exitCode: 0, stdout: "  hasAlpha: no\n" }
          }
          if (args[0] === "sips" && args[1] === "-s") {
            await Bun.write(args.at(-1)!, JPEG_BYTES)
            return { exitCode: 0 }
          }
          return { exitCode: 1 }
        },
      }),
    )

    expect({ result, commands: calls.map((args) => args[0]) }).toEqual({
      result: { ok: true, image: { mime: "image/jpeg", content: JPEG_BYTES, extension: ".jpg" } },
      commands: ["sips", "sips"],
    })
  })

  test("converts transparent HEIC to PNG via sips when hasAlpha is yes", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "sticker.heic")
    await Bun.write(file, new Uint8Array([1, 2, 3]))

    const result = await convertImageForAttachment(
      file,
      1024,
      fakeRuntime({
        platform: "darwin",
        commands: ["sips"],
        run: async (args) => {
          if (args[1] === "-g") return { exitCode: 0, stdout: "  hasAlpha: yes\n" }
          await Bun.write(args.at(-1)!, PNG_BYTES)
          return { exitCode: 0 }
        },
      }),
    )

    expect(result).toEqual({
      ok: true,
      image: { mime: "image/png", content: PNG_BYTES, extension: ".png" },
    })
  })

  test("converts .ico directly to PNG without probing opacity", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "favicon.ico")
    await Bun.write(file, new Uint8Array([1, 2, 3]))
    const calls: string[][] = []

    const result = await convertImageForAttachment(
      file,
      1024,
      fakeRuntime({
        commands: ["magick"],
        run: async (args) => {
          calls.push([...args])
          await Bun.write(args.at(-1)!, PNG_BYTES)
          return { exitCode: 0 }
        },
      }),
    )

    expect({ result, callCount: calls.length }).toEqual({
      result: { ok: true, image: { mime: "image/png", content: PNG_BYTES, extension: ".png" } },
      callCount: 1,
    })
  })

  test("converts transparent TIFF to PNG when magick identify reports non-opaque", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "layer.tiff")
    await Bun.write(file, new Uint8Array([1, 2, 3]))

    const result = await convertImageForAttachment(
      file,
      1024,
      fakeRuntime({
        commands: ["magick"],
        run: async (args) => {
          if (args[1] === "identify") return { exitCode: 0, stdout: "False" }
          await Bun.write(args.at(-1)!, PNG_BYTES)
          return { exitCode: 0 }
        },
      }),
    )

    expect(result).toEqual({
      ok: true,
      image: { mime: "image/png", content: PNG_BYTES, extension: ".png" },
    })
  })

  test("falls back to heif-convert and reads its -1.jpg multi-image output", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "burst.heic")
    await Bun.write(file, new Uint8Array([1, 2, 3]))

    const result = await convertImageForAttachment(
      file,
      1024,
      fakeRuntime({
        commands: ["magick", "heif-convert"],
        run: async (args) => {
          if (args[0] === "magick") return { exitCode: 1 }
          if (args[0] === "heif-convert") {
            const output = args.at(-1)!.replace(/\.jpg$/, "-1.jpg")
            await Bun.write(output, JPEG_BYTES)
            return { exitCode: 0 }
          }
          return { exitCode: 1 }
        },
      }),
    )

    expect(result).toEqual({
      ok: true,
      image: { mime: "image/jpeg", content: JPEG_BYTES, extension: ".jpg" },
    })
  })

  test("rejects corrupt output bytes and falls back to the next converter", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "photo.avif")
    await Bun.write(file, new Uint8Array([1, 2, 3]))

    const result = await convertImageForAttachment(
      file,
      1024,
      fakeRuntime({
        commands: ["vips", "ffmpeg"],
        run: async (args) => {
          if (args[0] === "vips") {
            const output = args.at(-1)!.replace(/\[Q=90\]$/, "")
            await Bun.write(output, new Uint8Array([0x00, 0x01, 0x02, 0x03]))
            return { exitCode: 0 }
          }
          if (args[0] === "ffmpeg") {
            await Bun.write(args.at(-1)!, JPEG_BYTES)
            return { exitCode: 0 }
          }
          return { exitCode: 1 }
        },
      }),
    )

    expect(result).toEqual({
      ok: true,
      image: { mime: "image/jpeg", content: JPEG_BYTES, extension: ".jpg" },
    })
  })

  test("returns too-large when converted bytes exceed maxBytes", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "photo.heic")
    await Bun.write(file, new Uint8Array([1, 2, 3]))

    const result = await convertImageForAttachment(
      file,
      JPEG_BYTES.byteLength - 1,
      fakeRuntime({
        commands: ["magick"],
        run: async (args) => {
          if (args[1] === "identify") return { exitCode: 0, stdout: "True" }
          await Bun.write(args.at(-1)!, JPEG_BYTES)
          return { exitCode: 0 }
        },
      }),
    )

    expect(result).toEqual({ ok: false, reason: "too-large" })
  })

  test("rejects source files above the decoder size cap without invoking any tool", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "huge.tiff")
    await Bun.write(file, "")
    await truncate(file, MAX_CONVERTIBLE_SOURCE_BYTES + 1)
    let called = false

    const result = await convertImageForAttachment(
      file,
      1024,
      fakeRuntime({
        commands: ["magick"],
        run: async () => {
          called = true
          return { exitCode: 0 }
        },
      }),
    )

    expect({ result, called }).toEqual({ result: { ok: false, reason: "too-large" }, called: false })
  })

  test("replaces extension when naming converted attachments", () => {
    expect([
      convertedAttachmentFilename("/tmp/FullSizeRender.HEIC", ".jpg"),
      convertedAttachmentFilename("/tmp/favicon.ico", ".png"),
    ]).toEqual(["FullSizeRender.jpg", "favicon.png"])
  })

  test("formats platform-specific warning messages when no converter is installed", () => {
    expect([
      conversionWarningMessage({ file: "/tmp/FullSizeRender.heic", reason: "no-converter" }, "linux"),
      conversionWarningMessage({ file: "/tmp/FullSizeRender.heic", reason: "no-converter" }, "darwin"),
    ]).toEqual([
      "Could not convert FullSizeRender.heic (install ImageMagick, libheif, or ffmpeg), so its path was pasted as text",
      "Could not convert FullSizeRender.heic (sips, ImageMagick, or ffmpeg unavailable), so its path was pasted as text",
    ])
  })

  test.if(Boolean(Bun.which("magick")))(
    "converts real opaque BMP to JPEG and real transparent TIFF to PNG with installed tools",
    async () => {
      await using tmp = await tmpdir()
      const opaque = path.join(tmp.path, "photo[1].bmp")
      const transparent = path.join(tmp.path, "alpha.tiff")
      await Bun.spawn(["magick", "-size", "8x8", "xc:red", opaque]).exited
      await Bun.spawn(["magick", "-size", "8x8", "xc:none", "-fill", "blue", "-draw", "rectangle 2,2 6,6", transparent]).exited

      const [opaqueResult, transparentResult] = await Promise.all([
        convertImageForAttachment(opaque, 1024 * 1024),
        convertImageForAttachment(transparent, 1024 * 1024),
      ])

      expect([
        opaqueResult.ok ? [opaqueResult.image.mime, opaqueResult.image.extension] : opaqueResult.reason,
        transparentResult.ok
          ? [transparentResult.image.mime, transparentResult.image.extension]
          : transparentResult.reason,
      ]).toEqual([
        ["image/jpeg", ".jpg"],
        ["image/png", ".png"],
      ])
    },
  )
})
