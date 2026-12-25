export type TerminalMultiplexer = "herdr" | "rex" | "cmux" | "tmux" | "zellij" | "screen"

export type TerminalEnv = Readonly<Record<string, string | undefined>>

const REMOTE_TRANSPORT_VARS = [
  "SSH_CONNECTION",
  "SSH_CLIENT",
  "SSH_TTY",
  "MOSH_CONNECTION",
  "MOSH_KEY",
  "ET_VERSION",
  "CODESPACES",
  "GITPOD_WORKSPACE_ID",
  "REX_REMOTE",
] as const

function nonEmpty(value: string | undefined): boolean {
  return typeof value === "string" && value.length > 0
}

/** Detects the enclosing terminal multiplexer or agent workspace from environment variables. */
export function detectMultiplexer(env: TerminalEnv = process.env): TerminalMultiplexer | undefined {
  if (env.HERDR_ENV === "1" || nonEmpty(env.HC_TERMINAL_ID) || nonEmpty(env.HERDR_PANE_ID)) return "herdr"
  if (nonEmpty(env.REX_SERVER) || nonEmpty(env.REX_BLOCK) || nonEmpty(env.REX_PANE_ID) || nonEmpty(env.REX_SESSION)) {
    return "rex"
  }
  if (nonEmpty(env.CMUX_WORKSPACE_ID) || nonEmpty(env.CMUX_SURFACE_ID) || nonEmpty(env.CMUX_SOCKET_PATH)) return "cmux"
  if (nonEmpty(env.TMUX)) return "tmux"
  if (nonEmpty(env.ZELLIJ) || nonEmpty(env.ZELLIJ_SESSION_NAME) || nonEmpty(env.ZELLIJ_PANE_ID)) return "zellij"
  if (nonEmpty(env.STY)) return "screen"
  return undefined
}

/** Returns true inside workspace-managed agent multiplexers where `tabs.mode === "auto"` hides Mi's built-in tabs. */
export function isAgentWorkspaceMultiplexer(env: TerminalEnv = process.env): boolean {
  const mux = detectMultiplexer(env)
  return mux === "herdr" || mux === "rex" || mux === "cmux"
}

/**
 * Returns true when the terminal attached to Mi is remote (SSH, Mosh, Eternal Terminal, Codespaces, Gitpod,
 * remote Rex/Herdr/multiplexer daemons on headless Linux) and should not touch host clipboard, audio, or openers.
 */
export function isRemoteTerminal(
  env: TerminalEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const override = env.MI_REMOTE?.trim().toLowerCase()
  if (override === "1" || override === "true" || override === "yes") return true
  if (override === "0" || override === "false" || override === "no") return false

  for (const key of REMOTE_TRANSPORT_VARS) {
    if (nonEmpty(env[key])) return true
  }

  // Headless Linux heuristic: catches remote Rex/Herdr/tmux/zellij/screen/Mosh sessions without SSH_* vars,
  // while local desktop sessions (Wayland/X11) and Linux VT consoles (TERM=linux) stay local.
  if (platform === "linux" && !nonEmpty(env.DISPLAY) && !nonEmpty(env.WAYLAND_DISPLAY) && env.TERM !== "linux") {
    return true
  }

  return false
}
