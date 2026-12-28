import { release } from "node:os"
import { detectMultiplexer, type TerminalEnv } from "./terminal-context"

export function describeOS() {
  const name =
    process.platform === "darwin"
      ? "macOS"
      : process.platform === "win32"
        ? "Windows"
        : process.platform === "linux"
          ? "Linux"
          : process.platform
  // Under emulation on Windows ARM64, process.arch reads x64 but PROCESSOR_IDENTIFIER still names the ARM host.
  const emulated =
    process.platform === "win32" && process.arch === "x64" && process.env.PROCESSOR_IDENTIFIER?.startsWith("ARM")
  return `${name} ${release()} (${process.arch}${emulated ? ", emulated on ARM64" : ""})`
}

export function describeTerminal(env: TerminalEnv = process.env) {
  const program = env.TERM_PROGRAM || env.TERM || "unknown"
  const version = env.TERM_PROGRAM_VERSION ? ` ${env.TERM_PROGRAM_VERSION}` : ""
  const mux = detectMultiplexer(env)
  const multiplexer = mux && program.toLowerCase() !== mux.toLowerCase() ? ` in ${mux}` : ""
  return `${program}${version}${multiplexer}`
}
