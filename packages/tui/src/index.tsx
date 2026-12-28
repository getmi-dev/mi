export { run, type TuiInput, type TuiTerminalHost } from "./app"
export { createHostClient, MiClientSharedCache, type HostClientAdapterOptions, type MiClient } from "./client"
export { LogProvider, useLog, type LogLevel, type LogSink, type LogTags } from "./context/log"
export { scheduleNativeHeapTrim, trimNativeHeap } from "./util/memory"
