// What a Mi window can ask the host: every method takes one JSON object and answers JSON.
import type { Core, CreateInput } from "./core"
import * as git from "./git"
import { applyImproveProposal, type ImproveProposal, type ImproveReport, type ImproveScope } from "./improve"
import type { Mode } from "./permissions"
import type { SecretInput, SecretReply } from "./secrets"
import type { SudoReply } from "./sudo"
import type { PromptInput } from "./session"
import { computeStats, formatStats, formatStatsTabs, parsePeriod } from "./stats"

export const methods = (core: Core, host: { stop(why: string): void; pid: number; build: string; clients(): number }) => ({
  "host.info": () => ({ pid: host.pid, build: host.build, working: core.working }),
  /** Stops the host for a Mi of another build, when that Mi is its only window and no session is running. */
  "host.retire": () => {
    if (core.working || host.clients() > 1) return { stopping: false }
    setTimeout(() => host.stop("retired by a Mi of another build"), 10)
    return { stopping: true }
  },
  /** Stops the host when no session is running; every window then reconnects, starting a new one (/restart). */
  "host.restart": () => {
    if (core.working) return { restarting: false }
    setTimeout(() => host.stop("restarted from a window"), 10)
    return { restarting: true }
  },

  /** `/stats`: the local stats for a period (`7d`, `30d`, `all`), in every project or one, with the plan windows. */
  "stats.get": (input: { period?: string; directory?: string }) => {
    const harnesses = core.harnesses()
    const stats = computeStats(core.store, {
      since: parsePeriod(input.period ?? "30d"),
      ...(input.directory ? { directory: input.directory } : {}),
      limits: harnesses.flatMap((entry) => (entry.status.limits?.length ? [{ harness: entry.id, windows: entry.status.limits }] : [])),
    })
    const name = (id: string) => harnesses.find((entry) => entry.id === id)?.name ?? id
    const result = {
      stats,
      text: formatStats(stats, "text", name),
      markdown: formatStats(stats, "md", name),
      tabs: formatStatsTabs(stats, name),
    }
    core.store.shrinkMemory()
    return result
  },

  /** `/improve`: fast local session mining + on-demand Stage 2 writer synthesis. */
  "improve.run": (input: {
    runId?: string
    period?: string
    directory?: string
    baseDir?: string
    includePr?: boolean
    scope?: ImproveScope
    synthesize?: boolean
    offline?: boolean
    writer?: string
    includeApplied?: boolean
  }) => core.runImprove(input),
  "improve.cancel": (input: { runId: string }) => core.cancelImprove(input.runId),
  "improve.investigate": (input: {
    period?: string
    directory: string
    projectOnly?: boolean
    includePr?: boolean
    scope?: ImproveScope
    proposalId?: string
    report?: ImproveReport
    harness?: string
    model?: string
    variant?: string
    agent?: string
    mode?: Mode
  }) => core.investigateImprove(input),
  "improve.apply": (input: { proposal: ImproveProposal; directory: string }) => {
    const result = applyImproveProposal(input.proposal, input.directory)
    if (input.proposal.scope === "developer" && input.proposal.kind === "agents_md" && result.action !== "unchanged") {
      core.refreshManagedInstructionsSafe()
    }
    return result
  },

  /** `/commit` and `/pr`: the writer's text for the user to edit (`draft`), then the action itself (`apply`). */
  "git.draft": async (input: { session: string; action: "commit" | "pr" }) => {
    const context = await core.gitContext(input.session, false)
    if (input.action === "commit") return git.draftCommit(context, {})
    const draft = await git.draftPullRequest(context, {})
    return { ...draft, message: `${draft.title}\n\n${draft.body}` }
  },
  "git.apply": async (input: { session: string; action: "commit" | "pr"; message: string; base?: string }) => {
    const context = await core.gitContext(input.session, false)
    if (input.action === "commit") {
      const hash = await git.applyCommit(context.directory, { message: input.message })
      return { text: `Committed ${hash}` }
    }
    const [title = "", ...body] = input.message.trim().split("\n")
    const url = await git.applyPullRequest(context, { title, body: body.join("\n").trim(), base: input.base ?? "main" })
    return { text: `Opened ${url}`, url }
  },
  /** The open PR of the session's branch, for the `#123` next to the branch in the footer (`gh` once per branch). */
  "git.pr": async (input: { session: string }) => {
    const context = await core.gitContext(input.session, false)
    return { pr: (await git.branchPullRequest(context.directory, context.config)) ?? null }
  },

  "harness.list": () => core.harnesses(),
  /** The user's and the project's custom agents (after build and plan), with the agent files skipped and why. */
  "agent.list": (input: { project?: string }) => core.agentList(input.project),
  "harness.check": (input: { id: string }) => core.checkHarness(input.id),

  "session.list": (input: { project?: string }) => core.sessions(input.project),
  "session.active": () => core.active(),
  "session.create": (input: CreateInput) => core.createForAgent(input),
  "session.view": (input: { id: string }) => core.view(input.id),
  "session.info": (input: { id: string }) => core.info(input.id),
  "session.messages": (input: { id: string }) => core.messages(input.id),
  "session.message": (input: { id: string; messageID: string }) => core.message(input.id, input.messageID) ?? null,
  "session.permissions": (input: { id: string }) => core.permissions(input.id),
  "session.forms": (input: { id: string }) => core.forms(input.id),
  "session.inbox": (input: { id: string }) => core.inbox(input.id),
  "session.prompt": (input: PromptInput & { session: string }) => {
    const { session, ...prompt } = input
    return core.prompt(session, prompt)
  },
  "session.context": (input: { session: string; text: string }) => core.session(input.session).addContext(input.text),
  "session.shell": (input: { session: string; command: string; id?: string; env?: Record<string, string> }) =>
    core.session(input.session).shell(input.command, input.id, input.env),
  "session.compact": (input: { session: string; id: string }) => core.session(input.session).compact(input.id),
  "session.dequeue": (input: { session: string; id: string; action: "cancel" | "steer" }) =>
    core.session(input.session).dequeue(input.id, input.action),
  "session.interrupt": (input: { session: string }) => core.session(input.session).interrupt(),
  "session.wait": (input: { session: string; timeoutMs?: number }) => core.session(input.session).waitForIdle(input.timeoutMs),
  /** `agent`: build, plan, or a custom agent's name. */
  "session.update": async (input: { session: string; title?: string; archived?: boolean; mode?: Mode; agent?: string }) => {
    const { session, archived, title, agent, ...rest } = input
    await core.session(session).update({
      ...rest,
      ...(title ? { title, named: true } : {}),
      ...(archived === undefined ? {} : { archived: archived ? Date.now() : undefined }),
    })
    if (agent) await core.setAgent(session, agent)
  },
  "session.model": (input: { session: string; harness: string; model: string; variant?: string }) => {
    const { session, ...model } = input
    return core.session(session).setModel(model)
  },
  "session.delete": (input: { session: string }) => core.delete(input.session),
  "session.move": (input: { session: string; directory: string }) => core.move(input.session, input.directory),
  "worktree.create": (input: { project: string; name?: string; branch?: string; from?: string; directory?: string }) => core.createWorktree(input),
  "worktree.cleanup": (input: { project?: string; apply: boolean; manual?: boolean }) => core.cleanupWorktrees(input),
  "session.fork": (input: { session: string; before?: string }) => core.fork(input.session, input.before),
  "session.permission": (input: { session: string; id: string }) => core.session(input.session).pendingPermission(input.id),
  "session.permission.reply": (input: { session: string; id: string; decision: "once" | "always" | "project" | "global" | "reject"; message?: string }) =>
    core.session(input.session).reply(input.id, { decision: input.decision, ...(input.message ? { message: input.message } : {}) }),
  "session.form": (input: { session: string; id: string }) => core.session(input.session).pendingForm(input.id),
  "session.form.reply": (input: { session: string; id: string; answers?: Record<string, unknown> }) =>
    core.session(input.session).answer(input.id, input.answers),
  "session.revert.stage": (input: { session: string; message: string; files: boolean }) =>
    core.session(input.session).stageRevert(input.message, input.files),
  "session.revert.clear": (input: { session: string }) => core.session(input.session).clearRevert(),
  "session.revert.commit": (input: { session: string }) => core.session(input.session).commitRevert(),
  "session.diff": (input: { session: string }) => core.session(input.session).diff(),

  "native.list": (input: { directory?: string; limit?: number }) => core.nativeSessions(input),
  "native.import": (input: { harness: string; id: string; directory: string; project?: string; mode: Mode; title?: string }) =>
    core.importNative(input),

  // ── Built-in Blind Secrets Vault ─────────────────────────────────────────────────────────
  "secret.list": (input: { session: string }) => core.secretList(input.session),
  "secret.set": (input: { session: string } & SecretInput) => {
    const { session, ...secret } = input
    return core.secretSet(session, secret)
  },
  "secret.delete": (input: { session: string; name: string }) => ({ deleted: core.secretDelete(input.session, input.name) }),
  "secret.clear": (input: { session: string }) => ({ cleared: core.secretClear(input.session) }),
  "secret.pending": (input: { session?: string }) => core.pendingSecretRequests(input.session),
  "secret.reply": (input: { id: string; reply: SecretReply }) => ({ ok: core.replySecret(input.id, input.reply) }),

  // ── Built-in Sudo Prompt ─────────────────────────────────────────────────────────────────
  "sudo.pending": (input: { session?: string; project?: string }) => core.pendingSudoRequests(input.session, input.project),
  "sudo.reply": (input: { id: string; reply: SudoReply }) => ({ ok: core.replySudo(input.id, input.reply) }),

  // ── Plugins, Custom Tools & Project Trust ────────────────────────────────────────────────
  "plugin.list": (input: { project?: string }) => core.pluginInventory(input.project),
  "plugin.trust.status": (input: { project: string }) => core.pluginTrustStatus(input.project),
  "plugin.trust.approve": (input: { project: string }) => core.pluginTrustApprove(input.project),
  "plugin.trust.revoke": (input: { project: string }) => core.pluginTrustRevoke(input.project),
  "plugin.reload": (input: { project?: string }) => core.pluginReload(input.project),
  "plugin.rpc": (input: { pluginId: string; method: string; input?: Record<string, unknown>; directory: string; sessionId?: string }) =>
    core.pluginRpc(input.pluginId, input.method, input.input ?? {}, input.directory, input.sessionId),
  "plugin.ui.pending": (input: { session?: string }) => core.pendingPluginUiRequests(input.session),
  "plugin.ui.reply": (input: { id: string; result?: unknown }) => ({ ok: core.replyPluginUi(input.id, input.result) }),

  // ── Global AGENTS.md Instructions Sync ───────────────────────────────────────────────────
  "instructions.status": () => core.instructionsStatus(),
  "instructions.sync": (input: { harnesses?: ReadonlyArray<string>; force?: boolean; backup?: boolean; dryRun?: boolean }) =>
    core.instructionsSync(input),
  "instructions.unlink": (input: { harnesses?: ReadonlyArray<string>; dryRun?: boolean }) => core.instructionsUnlink(input),
  "instructions.adopt": (input: { from: string; force?: boolean; backup?: boolean }) => core.instructionsAdopt(input),
})

export type Methods = ReturnType<typeof methods>
export type Method = keyof Methods
export type Params<M extends Method> = Parameters<Methods[M]>[0]
export type Result<M extends Method> = Awaited<ReturnType<Methods[M]>>
