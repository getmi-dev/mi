// Mi: the harnesses' own sessions (Claude Code's, …) that `/sessions` offers to import.
import type { MiClient, NativeSession } from "../client"

export type { NativeSession }

/** The option value of a harness session in the session list. */
export const nativeValue = (session: Pick<NativeSession, "harness" | "id">) => `native:${session.harness}:${session.id}`
export const isNativeValue = (value: string) => value.startsWith("native:")

export function nativeApi(api: Pick<MiClient, "native">) {
  return {
    /** Sessions Mi doesn't have yet: in `directory`, or every directory's with `all`. */
    list: (input: { directory?: string; all?: boolean }) => api.native.list(input),
    /** Makes a harness's session a Mi session that continues it. */
    import: (session: Pick<NativeSession, "harness" | "id" | "directory" | "title">) =>
      api.native.import({
        harness: session.harness,
        id: session.id,
        directory: session.directory,
        title: session.title,
      }),
  }
}
