import { resolve, type Info } from "../../src/config"
import { TuiKeybind } from "../../src/config/keybind"

type ResolvedInput = Omit<Info, "keybinds" | "leader"> & {
  keybinds?: Partial<TuiKeybind.Keybinds>
  leader?: { timeout?: number }
}

export function createTuiResolvedConfig(input: ResolvedInput = {}) {
  return resolve(input, { terminalSuspend: process.platform !== "win32", environment: {} })
}
