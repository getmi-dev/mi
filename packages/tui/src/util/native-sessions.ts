// Mi: the harnesses' own sessions (Claude Code's, …) that `/sessions` offers to import. The bridge answers
// `mi.native` calls on OpenCode's generic RPC route (packages/bridge/src/routes/native.ts).
import type { OpenCodeClient, SessionInfo } from "@opencode/client"

export interface NativeSession {
  readonly id: string
  readonly harness: string
  readonly harnessName: string
  readonly title: string
  readonly directory: string
  readonly updated: number
}

/** The option value of a harness session in the session list. */
export const nativeValue = (session: Pick<NativeSession, "harness" | "id">) => `native:${session.harness}:${session.id}`
export const isNativeValue = (value: string) => value.startsWith("native:")

export function nativeApi(api: OpenCodeClient) {
  const call = async <T>(method: string, input: Record<string, unknown>) =>
    (await api.rpc.call({ rpcID: "mi.native", method, input: input as never })).output as T
  return {
    /** Sessions Mi doesn't have yet: in `directory`, or every directory's with `all`. */
    list: (input: { directory?: string; all?: boolean }) =>
      call<{ sessions: NativeSession[] }>("list", input).then((result) => result.sessions),
    /** Makes a harness's session a Mi session that continues it. */
    import: (session: Pick<NativeSession, "harness" | "id" | "directory" | "title">) =>
      call<{ session: SessionInfo }>("import", {
        harness: session.harness,
        id: session.id,
        directory: session.directory,
        title: session.title,
      }).then(
        (result) => result.session,
      ),
  }
}
