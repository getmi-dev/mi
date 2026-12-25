// Mi: `/commit` and `/pr`. The host stages the changes (or reads the branch's commits) and has the writer draft the
// commit message or the PR's title (first line) and body; the user edits it here, and the host commits, or pushes
// and opens the PR. No agent turn.
import { createSignal, onMount, Show } from "solid-js"
import { useClient } from "../context/client"
import { DialogPrompt } from "../ui/dialog-prompt"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"
import { refreshPullRequest } from "./pr-indicator"

type Action = "commit" | "pr"
const TITLES: Record<Action, string> = { commit: "Commit", pr: "Pull request" }

export function DialogGit(props: { sessionID: string; action: Action }) {
  const client = useClient()
  const dialog = useDialog()
  const toast = useToast()
  const [draft, setDraft] = createSignal<{ message: string; base?: string }>()
  const [busy, setBusy] = createSignal(false)
  const call = (method: string, input: Record<string, unknown>) =>
    client.api.rpc.call({ rpcID: "mi.host", method, input: { session: props.sessionID, action: props.action, ...input } as never }).then((response) => response.output as Record<string, unknown>)
  const fail = (error: unknown) => {
    toast.show({ message: `${TITLES[props.action]}: ${errorMessage(error)}`, variant: "error", duration: 8000 })
    dialog.clear()
  }

  onMount(() => {
    call("git.draft", {})
      .then((output) => setDraft({ message: String(output.message ?? ""), ...(typeof output.base === "string" ? { base: output.base } : {}) }))
      .catch(fail)
  })

  const confirm = (message: string) => {
    if (!message.trim()) return
    setBusy(true)
    call("git.apply", { message, ...(draft()?.base ? { base: draft()!.base } : {}) })
      .then((output) => {
        toast.show({ message: String(output.text ?? "Done"), variant: "success", duration: 5000 })
        if (props.action === "pr") refreshPullRequest()
        dialog.clear()
      })
      .catch(fail)
  }

  const subtitle = () => (props.action === "pr" ? `First line is the title · base ${draft()?.base ?? "…"}` : "Edit the message, then submit to commit")
  return (
    <Show when={draft()} fallback={<DialogPrompt title={TITLES[props.action]} size="large" height={12} busy busyText="Writing…" onCancel={() => dialog.clear()} />}>
      {(current) => (
        <DialogPrompt
          title={TITLES[props.action]}
          subtitle={subtitle()}
          size="large"
          height={12}
          value={current().message}
          busy={busy()}
          busyText={props.action === "pr" ? "Pushing and opening the pull request…" : "Committing…"}
          onConfirm={confirm}
          onCancel={() => dialog.clear()}
        />
      )}
    </Show>
  )
}
