import { describe, expect, test } from "bun:test"
import { detectMultiplexer, isAgentWorkspaceMultiplexer, isRemoteTerminal } from "../../src/util/terminal-context"
import { describeTerminal } from "../../src/util/system"

describe("terminal-context", () => {
  test("detectMultiplexer recognizes Herdr, Rex, cmux, tmux, zellij, and screen", () => {
    expect(detectMultiplexer({})).toBeUndefined()
    expect(detectMultiplexer({ HERDR_ENV: "1" })).toBe("herdr")
    expect(detectMultiplexer({ HERDR_ENV: "0" })).toBeUndefined()
    expect(detectMultiplexer({ HC_TERMINAL_ID: "pane-1" })).toBe("herdr")
    expect(detectMultiplexer({ HERDR_PANE_ID: "p-1" })).toBe("herdr")
    expect(detectMultiplexer({ REX_SERVER: "1" })).toBe("rex")
    expect(detectMultiplexer({ REX_BLOCK: "b-1" })).toBe("rex")
    expect(detectMultiplexer({ REX_PANE_ID: "r-1" })).toBe("rex")
    expect(detectMultiplexer({ REX_SESSION: "s-1" })).toBe("rex")
    expect(detectMultiplexer({ CMUX_WORKSPACE_ID: "ws-1" })).toBe("cmux")
    expect(detectMultiplexer({ CMUX_SURFACE_ID: "sf-1" })).toBe("cmux")
    expect(detectMultiplexer({ CMUX_SOCKET_PATH: "/tmp/cmux.sock" })).toBe("cmux")
    expect(detectMultiplexer({ TMUX: "/tmp/tmux-1000/default,123,0" })).toBe("tmux")
    expect(detectMultiplexer({ ZELLIJ: "0" })).toBe("zellij")
    expect(detectMultiplexer({ ZELLIJ_SESSION_NAME: "main" })).toBe("zellij")
    expect(detectMultiplexer({ ZELLIJ_PANE_ID: "4" })).toBe("zellij")
    expect(detectMultiplexer({ STY: "1234.pts-0.host" })).toBe("screen")
    // Empty values are ignored.
    expect(detectMultiplexer({ HC_TERMINAL_ID: "", REX_SERVER: "", CMUX_WORKSPACE_ID: "", TMUX: "", STY: "" })).toBeUndefined()
    // Precedence: workspace multiplexers take precedence over nested classic multiplexers.
    expect(detectMultiplexer({ HERDR_ENV: "1", TMUX: "/tmp/tmux" })).toBe("herdr")
    expect(detectMultiplexer({ REX_SESSION: "dev", TMUX: "/tmp/tmux" })).toBe("rex")
    expect(detectMultiplexer({ CMUX_WORKSPACE_ID: "ws", STY: "1.host" })).toBe("cmux")
  })

  test("isAgentWorkspaceMultiplexer matches only Herdr, Rex, and cmux", () => {
    expect(isAgentWorkspaceMultiplexer({ HERDR_ENV: "1" })).toBe(true)
    expect(isAgentWorkspaceMultiplexer({ HC_TERMINAL_ID: "t1" })).toBe(true)
    expect(isAgentWorkspaceMultiplexer({ REX_SERVER: "1" })).toBe(true)
    expect(isAgentWorkspaceMultiplexer({ CMUX_WORKSPACE_ID: "ws" })).toBe(true)
    expect(isAgentWorkspaceMultiplexer({ TMUX: "/tmp/tmux" })).toBe(false)
    expect(isAgentWorkspaceMultiplexer({ ZELLIJ: "0" })).toBe(false)
    expect(isAgentWorkspaceMultiplexer({ STY: "123.pts" })).toBe(false)
    expect(isAgentWorkspaceMultiplexer({})).toBe(false)
  })

  test("isRemoteTerminal honors explicit MI_REMOTE overrides", () => {
    for (const truthy of ["1", "true", "yes", "TRUE", " Yes "]) {
      expect(isRemoteTerminal({ MI_REMOTE: truthy, WAYLAND_DISPLAY: "wayland-1" }, "linux")).toBe(true)
      expect(isRemoteTerminal({ MI_REMOTE: truthy }, "darwin")).toBe(true)
    }
    for (const falsy of ["0", "false", "no", "FALSE", " No "]) {
      expect(isRemoteTerminal({ MI_REMOTE: falsy, SSH_CONNECTION: "1.2.3.4 22" }, "linux")).toBe(false)
      expect(isRemoteTerminal({ MI_REMOTE: falsy, TERM: "xterm-256color" }, "linux")).toBe(false)
    }
  })

  test("isRemoteTerminal detects known remote transport environment variables", () => {
    const vars = [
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
    for (const key of vars) {
      expect(isRemoteTerminal({ [key]: "1", WAYLAND_DISPLAY: "wayland-1" }, "linux")).toBe(true)
      expect(isRemoteTerminal({ [key]: "1" }, "darwin")).toBe(true)
    }
  })

  test("isRemoteTerminal applies headless Linux heuristic without false positives on local desktop or VT", () => {
    expect(isRemoteTerminal({ TERM: "xterm-256color" }, "linux")).toBe(true)
    expect(isRemoteTerminal({ TERM: "xterm-ghostty", REX_SERVER: "1" }, "linux")).toBe(true)
    expect(isRemoteTerminal({ TERM: "xterm-256color", DISPLAY: ":0" }, "linux")).toBe(false)
    expect(isRemoteTerminal({ TERM: "xterm-256color", WAYLAND_DISPLAY: "wayland-1" }, "linux")).toBe(false)
    expect(isRemoteTerminal({ TERM: "linux" }, "linux")).toBe(false)
    expect(isRemoteTerminal({ TERM: "xterm-256color" }, "darwin")).toBe(false)
    expect(isRemoteTerminal({ TERM: "xterm-256color" }, "win32")).toBe(false)
  })

  test("describeTerminal uses provided environment and includes detected multiplexer", () => {
    expect(describeTerminal({ TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.2.0", REX_SESSION: "main" })).toBe(
      "ghostty 1.2.0 in rex",
    )
    expect(describeTerminal({ TERM_PROGRAM: "kitty", HERDR_ENV: "1" })).toBe("kitty in herdr")
    expect(describeTerminal({ TERM: "xterm-256color", CMUX_WORKSPACE_ID: "ws-1" })).toBe("xterm-256color in cmux")
    expect(describeTerminal({ TERM: "xterm-256color", ZELLIJ_SESSION_NAME: "dev" })).toBe("xterm-256color in zellij")
    expect(describeTerminal({ TERM_PROGRAM: "tmux", TERM_PROGRAM_VERSION: "3.8", TMUX: "/tmp/tmux-1000/default,1,0" })).toBe("tmux 3.8")
    expect(describeTerminal({ TERM: "xterm-256color" })).toBe("xterm-256color")
  })
})
