import { mediaHashFromUri, type OpenCodeClient } from "@opencode/client"

export type MediaCache = ReturnType<typeof createMediaCache>

const DEFAULT_MAX_CACHE_BYTES = 32 * 1024 * 1024

/**
 * Bytes for `media:<hash>` refs, read from the server the first time something shows or restores them. A hash names
 * its bytes, so entries stay valid across reconnects. Bounded by an LRU byte budget so viewing media across sessions
 * does not retain raw payloads indefinitely.
 */
export function createMediaCache(
  api: () => { experimental: { media: Pick<OpenCodeClient["experimental"]["media"], "get"> } },
  options?: { maxBytes?: number },
) {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_CACHE_BYTES
  const bytes = new Map<string, Uint8Array>()
  const inflight = new Map<string, Promise<Uint8Array>>()
  let totalBytes = 0

  const touch = (hash: string, value: Uint8Array) => {
    bytes.delete(hash)
    bytes.set(hash, value)
  }

  const insert = (hash: string, value: Uint8Array) => {
    const previous = bytes.get(hash)
    if (previous) {
      totalBytes -= previous.byteLength
      bytes.delete(hash)
    }
    bytes.set(hash, value)
    totalBytes += value.byteLength
    while (totalBytes > maxBytes && bytes.size > 1) {
      const oldest = bytes.entries().next().value
      if (!oldest) break
      bytes.delete(oldest[0])
      totalBytes -= oldest[1].byteLength
    }
  }

  return {
    peek: (uri: string) => {
      const hash = mediaHashFromUri(uri)
      if (!hash) return undefined
      const cached = bytes.get(hash)
      if (cached) touch(hash, cached)
      return cached
    },
    read: (uri: string) => {
      const hash = mediaHashFromUri(uri)
      if (!hash) return Promise.reject(new Error(`Not a media ref: ${uri}`))
      const cached = bytes.get(hash)
      if (cached) {
        touch(hash, cached)
        return Promise.resolve(cached)
      }
      const pending =
        inflight.get(hash) ??
        api()
          .experimental.media.get({ hash })
          .then((result) => {
            insert(hash, result)
            return result
          })
          .finally(() => inflight.delete(hash))
      inflight.set(hash, pending)
      return pending
    },
  }
}

/** The server answered that the blob is gone (404), as opposed to a failure where it may still exist. */
export function isMissingMedia(error: unknown) {
  return error instanceof Error && error.name === "FileNotFoundError"
}
