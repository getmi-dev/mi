import { isFileNotFoundError, mediaHashFromUri, type LocationRef } from "@opencode/client"
import { stat } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { locationPath, pathFlavor, type MediaItem } from "./model"

export type MediaSources = Readonly<{
  /** The server runs on this machine, so `file://` uris name local files. */
  localServer: boolean
  media?: Readonly<{ read: (uri: string) => Promise<Uint8Array> }>
  readFile?: (input: { path: string; location: LocationRef }) => Promise<Uint8Array>
  listFiles?: (input: { path: string; location: LocationRef }) => Promise<readonly { path: string; type: string }[]>
}>

/**
 * What `<image>` can load: its own file, a data URI, or the bytes of a media ref or server file. Rejects other URLs,
 * which `<image>` would fetch or read on this machine.
 */
export async function resolveImageSource(item: MediaItem, sources: MediaSources): Promise<string | Uint8Array> {
  const local = await localFile(item, sources.localServer)
  if (local) return local
  if (item.uri.startsWith("data:")) return item.uri
  if (mediaHashFromUri(item.uri)) return readMedia(item, sources)
  return readServerFile(item, sources)
}

// A draft's path, or the file a sent attachment was read from, may be gone while its uri still holds the bytes.
async function localFile(item: MediaItem, localServer: boolean) {
  if (item.path && (await Bun.file(item.path).exists())) return item.path
  const uri = item.uri.startsWith("file:") ? item.uri : item.source
  const file = localServer && uri ? filePath(uri) : undefined
  return file && (await Bun.file(file).exists()) ? file : undefined
}

// Another host's file has no path on a POSIX terminal.
function filePath(uri: string) {
  try {
    return fileURLToPath(uri)
  } catch {
    return undefined
  }
}

function readMedia(item: MediaItem, sources: MediaSources) {
  if (!sources.media) throw new Error(`No client to read ${item.uri}`)
  return sources.media.read(item.uri)
}

/**
 * Whether a file exists at a server path. A remote server is asked for a listing of its directory, and only inside
 * `location`, the only place this terminal could read it from.
 */
export async function serverFileExists(file: string, location: LocationRef, sources: MediaSources) {
  if (sources.localServer)
    return stat(file).then(
      (info) => info.isFile(),
      () => false,
    )
  const relative = locationPath(file, location.directory)
  if (relative === undefined || !sources.listFiles) return false
  const name = path.posix.basename(relative)
  // A missing directory holds no file; another failure leaves the answer unknown.
  const entries = await sources
    .listFiles({ path: path.posix.dirname(relative), location })
    .catch((error) => (isFileNotFoundError(error) ? [] : Promise.reject(error)))
  return entries.some((entry) => entry.type === "file" && pathFlavor(location.directory).basename(entry.path) === name)
}

async function readServerFile(item: MediaItem, sources: MediaSources) {
  const url = URL.parse(item.uri)
  const location = item.location
  if (url?.protocol !== "file:" || url.host || !location || !sources.readFile)
    throw new Error(`Cannot read ${item.uri} from this terminal`)
  const pathname = decodeURIComponent(url.pathname)
  const relative = locationPath(/^\/[a-z]:\//i.test(pathname) ? pathname.slice(1) : pathname, location.directory)
  if (relative === undefined) throw new Error(`${item.uri} lies outside ${location.directory}`)
  return sources.readFile({ path: relative, location })
}
