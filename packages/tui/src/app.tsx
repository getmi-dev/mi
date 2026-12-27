import path from "path"
import { render, useRenderer, useTerminalDimensions } from "@opentui/solid"
import "./component/spinner-renderable"
import { Effect, Latch } from "effect"
import { Service, type Endpoint } from "@opencode/client/effect/service"
import { OpenCode } from "@opencode/client"
import { Global } from "@opencode/util/global"
import { noTimeoutFetch } from "@opencode/util/no-timeout-fetch"
import { ClipboardProvider, useClipboard } from "./context/clipboard"
import { LogProvider, type LogSink } from "./context/log"
import { DialogConfirm } from "./ui/dialog-confirm"
import { ExitProvider, ReloadProvider, useExit, useReload, type Reload } from "./context/exit"
import { EpilogueProvider, useEpilogue } from "./context/epilogue"
import {
  epilogue,
  resolveEpilogueAppearance,
  type EpilogueTerminalSnapshot,
  type EpilogueTheme,
  type SessionEpilogue,
} from "./util/presentation"
import { paletteColor } from "./style/palette"
import type { IconRgb } from "./style/icon"
import { Selection } from "./util/selection"
import {
  CliRenderEvents,
  createCliRenderer,
  MouseButton,
  RGBA,
  type CliRenderer,
  type CliRendererConfig,
  type ThemeMode,
} from "@opentui/core"
import { RouteProvider, useRoute } from "./context/route"
import {
  Switch,
  Match,
  createEffect,
  createMemo,
  ErrorBoundary,
  createSignal,
  onMount,
  onCleanup,
  batch,
  Show,
  on,
  type ParentProps,
} from "solid-js"
import {
  TuiLifecycleProvider,
  TuiAppProvider,
  TuiPathsProvider,
  TuiStartupProvider,
  TuiTerminalEnvironmentProvider,
  useTuiPaths,
  useTuiStartup,
  useTuiTerminalEnvironment,
  type TuiApp,
} from "./context/runtime"
import { DialogProvider, useDialog } from "./ui/dialog"
import { ErrorComponent } from "./component/error-component"
import { PluginRouteMissing } from "./component/plugin-route-missing"
import { EditorContextProvider } from "./context/editor"
import { useEvent } from "./context/event"
import { ClientProvider, useClient } from "./context/client"
import { StartupLoading } from "./component/startup-loading"
import { Reconnecting } from "./component/reconnecting"
import { DataProvider, useData } from "./context/data"
import { SessionTabsProvider, useSessionTabs } from "./context/session-tabs"
import { LocationProvider, useLocation } from "./context/location"
import { LocalProvider, useLocal } from "./context/local"
import { PermissionProvider } from "./context/permission"
import { DialogModel } from "./component/dialog-model"
import { DialogUsage } from "./component/usage"
import { DialogAlert } from "./ui/dialog-alert"
import { harnessApi, harnessStatusText } from "./util/harness"
import { permissionModeLabel } from "./util/permission-mode"
import { DialogStats } from "./component/dialog-stats"
import { DialogImprove } from "./component/dialog-improve"
import { DialogInstructions } from "./component/dialog-instructions"
import { DialogPlugins } from "./component/dialog-plugins"
import { DialogSecretRequest, DialogSecrets, type SecretRequestPayload } from "./component/dialog-secret"
import { DialogSudoRequest, type SudoRequestPayload } from "./component/dialog-sudo"
import { DialogConfig } from "./component/dialog-config"
import { DialogDebug } from "./component/dialog-debug"
import { DialogPermissionMode } from "./component/dialog-permission-mode"
import { DialogHarnesses } from "./component/dialog-harness"
import { DialogThemeList } from "./component/dialog-theme-list"
import { DialogHelp } from "./ui/dialog-help"
import { DialogAgent } from "./component/dialog-agent"
import { DialogSessionList } from "./component/dialog-session-list"
import { SessionTabs } from "./component/session-tabs"
import { clampSessionTabsWidth, sessionTabsFitVertically, SESSION_SIDEBAR_WIDTH } from "./ui/layout"
import { createPaneResize } from "./ui/pane-resize"
import { PaneResizeHandle } from "./ui/pane-resize-handle"
import { clickedLink, openLink } from "./ui/link"
import { ThemeErrorToast } from "./component/theme-error-toast"
import { createThemeSource, ThemeProvider, useTheme, useThemes } from "./context/theme"
import { MemoryStyleProvider, StyleIssueToast, StyleProvider, useStyle, type MemoryStyleOptions } from "./style/context"
import { Home } from "./routes/home"
import { Sidebar } from "./routes/session/sidebar"
import { PromptHistoryProvider } from "./prompt/history"
import { FrecencyProvider } from "./prompt/frecency"
import { PromptStashProvider } from "./prompt/stash"
import { Toast, ToastProvider, useToast } from "./ui/toast"
import { isFallbackTitle } from "@opencode/util/session-title-fallback"
import * as Model from "./util/model"
import { ArgsProvider, useArgs, type Args } from "./context/args"
import { PromptRefProvider, usePromptRef } from "./context/prompt"
import { Config, ConfigProvider, useConfig } from "./config"
import { newSessionLocation } from "./config/new-session-location"
import { PluginProvider, usePlugin, type PackageSource } from "./plugin/context"
import { localPluginDirectories } from "./plugin/discovery"
import { PluginRoute, Slot } from "./plugin/render"
import { CommandPaletteDialog } from "./component/command-palette"
import { COMMAND_PALETTE_COMMAND, Keymap, type KeymapCommand } from "./context/keymap"

import { DialogVariant } from "./component/dialog-variant"
import { destroyRenderer, setTerminalTitle } from "./util/renderer"
import { acquireNativeHeapTrim } from "./util/memory"
import { installTreeSitterIdleCleanup } from "./util/tree-sitter-idle"
import { isRemoteTerminal } from "./util/terminal-context"
import { registerExternalEditor, type ExternalEditorRunner } from "./editor"
import { cliErrorMessage, errorFormat } from "./util/error"
import { AttentionProvider } from "./context/attention"
import { StorageProvider, useStorage } from "./context/storage"
import { PanelProvider, usePanel } from "./context/panel"
import { MediaHost, MediaProvider, useMedia } from "./context/media"
import { SessionFrame } from "./component/session-frame"
import { createTuiClipboard } from "./clipboard"

// Stopped while the media viewer is open: it shows one session's media, over that session.
const appGlobalBindingCommands = ["session.list", "session.new", "sidebar.toggle", "sidebar.inspector.toggle"] as const

const sessionTabBindingCommands = [
  "session.tab.next",
  "session.tab.previous",
  "session.tab.next_unread",
  "session.tab.previous_unread",
  "session.tab.close",
  "session.tab.reopen",
  "session.tab.select.1",
  "session.tab.select.2",
  "session.tab.select.3",
  "session.tab.select.4",
  "session.tab.select.5",
  "session.tab.select.6",
  "session.tab.select.7",
  "session.tab.select.8",
  "session.tab.select.9",
  "session.tab.select.10",
] as const

const pinnedSessionBindingCommands = [
  "session.quick_switch.1",
  "session.quick_switch.2",
  "session.quick_switch.3",
  "session.quick_switch.4",
  "session.quick_switch.5",
  "session.quick_switch.6",
  "session.quick_switch.7",
  "session.quick_switch.8",
  "session.quick_switch.9",
] as const

const appBindingCommands = [
  "command.palette.show",
  "model.list",
  "model.cycle_recent",
  "model.cycle_recent_reverse",
  "model.cycle_favorite",
  "model.cycle_favorite_reverse",
  "agent.list",
  "mode.switch",
  "provider.connect",
  "usage.show",
  "status.show",
  "mode.plan",
  "mode.cycle",
  "mode.cycle.reverse",
  "effort.cycle",
  "effort.list",
  "app.settings",
  "app.debug_info",
  "theme.switch",
  "theme.switch_mode",
  "theme.mode.lock",
  "help.show",
  "docs.open",
  "diff.open",
  "app.debug",
  "app.console",
  "terminal.title.toggle",
  "app.toggle.animations",
  "app.toggle.file_context",
  "app.toggle.diffwrap",
  "app.toggle.paste_summary",
] as const

export type TuiTerminalHost = {
  readonly stdin: NodeJS.ReadStream
  readonly stdout: NodeJS.WriteStream
  readonly isTTY?: boolean
  readonly onResize?: (listener: (cols: number, rows: number) => void) => () => void
  readonly onSignal?: (listener: (signal: string) => void) => () => void
  readonly suspend?: () => Promise<void>
  readonly openExternal?: ExternalEditorRunner
  readonly onExitOutput?: (output: { readonly stdout?: string; readonly stderr?: string }) => void
}

export type TuiInput = {
  app: TuiApp
  /** Mi: working directory for this window (defaults to `process.cwd()`). */
  cwd?: string
  /** Mi: custom terminal streams/signals when hosted inside the shared `mi ui` daemon. */
  terminal?: TuiTerminalHost
  server: {
    endpoint: Endpoint
    /**
     * Mi: the fetch every API request and the event stream go through. The in-process bridge passes its own
     * handler here, so no socket is needed; `endpoint.url` then only names the origin. Defaults to network fetch.
     */
    fetch?: typeof globalThis.fetch
    local?: boolean
    service?: {
      reconnect: (signal: AbortSignal) => Promise<Endpoint>
      restart: () => Promise<void>
    }
  }
  args: Args
  config: Config.Interface
  packages: PackageSource
  environment?: Readonly<Record<string, string>>
  terminalHandoff?: () => Promise<
    | {
        readonly renderer: CliRenderer
        readonly mode: ThemeMode | null
        readonly complete: () => void
      }
    | undefined
  >
  reconnectDelay?: number
  log?: LogSink
  /** Mi: called by `/reload` before the TUI exits; the CLI then starts the window again. */
  reload?: Reload
  /**
   * Mi: read style.toml and the palette themes from the global config directory, which then hold the theme
   * instead of config.json. Off in tests, which configure themes through config.json as upstream does.
   */
  style?: boolean | MemoryStyleOptions
}

export const run = Effect.fn("Tui.run")(function* (input: TuiInput) {
  const log = input.log ?? (() => {})
  const cwd = input.cwd ?? process.cwd()
  const terminalHost = input.terminal
  const envVars = input.environment
  const effectiveEnv = envVars ?? process.env
  const remoteTerminal = isRemoteTerminal(effectiveEnv)
  const canSuspend = terminalHost ? Boolean(terminalHost.suspend) : process.platform !== "win32"
  const global = yield* Global.Service
  const config = Config.resolve(yield* Effect.tryPromise(() => input.config.get()), {
    terminalSuspend: canSuspend,
    environment: envVars,
  })
  const headers = Service.headers(input.server.endpoint)
  const fetch = input.server.fetch ?? noTimeoutFetch
  const options = {
    baseUrl: input.server.endpoint.url,
    headers,
    fetch,
  }
  const api = OpenCode.make(options)
  const location = yield* Effect.tryPromise(() => api.file.list({ location: { directory: cwd } })).pipe(
    Effect.map((response) => response.location),
    Effect.catch(() => Effect.tryPromise(() => api.location.get())),
  )
  const directory = location.directory
  const pluginDirectories = yield* Effect.promise(() => localPluginDirectories(cwd, global.config))
  const mediaDirectory = path.join(global.cache, "media")
  const handoff = input.terminalHandoff ? yield* Effect.promise(input.terminalHandoff) : undefined
  const managed = input.server.service
  const service = managed
    ? {
        reconnect: async (signal: AbortSignal) => {
          const endpoint = await managed.reconnect(signal)
          const next = { baseUrl: endpoint.url, headers: Service.headers(endpoint), fetch }
          return { api: OpenCode.make(next), url: endpoint.url, headers: next.headers }
        },
        restart: managed.restart,
      }
    : undefined
  const exit = {
    session: undefined as SessionEpilogue | undefined,
    updatedVersion: undefined as string | undefined,
    theme: undefined as EpilogueTheme | undefined,
    terminal: undefined as EpilogueTerminalSnapshot | undefined,
    reason: undefined as unknown,
    reloading: false,
  }
  const result = yield* Effect.scoped(
    Effect.gen(function* () {
      const runtimeDir = envVars?.XDG_RUNTIME_DIR ?? process.env.XDG_RUNTIME_DIR
      const rendererEnv =
        envVars || runtimeDir
          ? {
              ...(envVars ?? {}),
              ...(runtimeDir ? { TMPDIR: runtimeDir } : {}),
            }
          : undefined
      const options = {
        externalOutputMode: "passthrough",
        targetFps: 60,
        gatherStats: false,
        exitOnCtrlC: false,
        useKittyKeyboard: {},
        autoFocus: false,
        openConsoleOnError: false,
        useMouse: config.mouse,
        ...(terminalHost
          ? {
              stdin: terminalHost.stdin,
              stdout: terminalHost.stdout,
              // Local thin-client windows share this host filesystem (enables fast Kitty t=f image transfer,
              // local clipboard, and media audio) unless the client is running remotely.
              remote: remoteTerminal,
              // Avoid hijacking/clobbering process-global `console` across windows in a shared daemon.
              consoleMode: "disabled" as const,
              forwardEnvKeys: [] as string[],
              exitSignals: [] as NodeJS.Signals[],
            }
          : remoteTerminal || effectiveEnv.MI_REMOTE !== undefined
            ? { remote: remoteTerminal }
            : {}),
        // Kitty frames pass through files in TMPDIR, which on a disk costs writes; the runtime directory is in memory.
        environment: rendererEnv,
        consoleOptions: {
          keyBindings: [{ name: "y", ctrl: true, action: "copy-selection" }],
        },
      } satisfies CliRendererConfig
      const renderer = yield* Effect.gen(function* () {
        if (handoff) {
          handoff.renderer.useMouse = options.useMouse
          return yield* Effect.acquireRelease(Effect.succeed(handoff.renderer), (renderer) =>
            Effect.promise(async () => {
              destroyRenderer(renderer)
              // closed rejects when the terminal is gone or the final flush times out; nothing is left to restore.
              await renderer.closed.catch(() => {})
            }),
          )
        }
        return yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => createCliRenderer(options),
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),
          (renderer) =>
            Effect.promise(async () => {
              destroyRenderer(renderer)
              await renderer.closed.catch(() => {})
            }),
        )
      })
      renderer.setMaxListeners(15)
      if (terminalHost?.openExternal) {
        const runner = terminalHost.openExternal
        yield* Effect.acquireRelease(
          Effect.sync(() => registerExternalEditor(renderer, runner)),
          (unregister) => Effect.sync(unregister),
        )
      }
      if (terminalHost?.onResize) {
        const subscribeResize = terminalHost.onResize
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const unsubscribe = subscribeResize((cols, rows) => {
              if (renderer.isDestroyed) return
              terminalHost.stdout.columns = cols
              terminalHost.stdout.rows = rows
              renderer.resize(cols, rows)
            })
            // Reconcile any resize that arrived while createCliRenderer was initializing asynchronously.
            const cols = terminalHost.stdout.columns
            const rows = terminalHost.stdout.rows
            if (
              !renderer.isDestroyed &&
              typeof cols === "number" &&
              typeof rows === "number" &&
              cols > 0 &&
              rows > 0 &&
              (cols !== renderer.width || rows !== renderer.height)
            ) {
              renderer.resize(cols, rows)
            }
            return unsubscribe
          }),
          (unsubscribe) => Effect.sync(unsubscribe),
        )
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const disposeTreeSitter = installTreeSitterIdleCleanup()
          const releaseHeapTrim = acquireNativeHeapTrim()
          return () => {
            disposeTreeSitter()
            releaseHeapTrim()
          }
        }),
        (dispose) => Effect.sync(dispose),
      )
      const clipboard = yield* Effect.acquireRelease(
        Effect.sync(() => createTuiClipboard(renderer, { remote: remoteTerminal })),
        (clipboard) =>
          Effect.tryPromise(() => clipboard.dispose()).pipe(
            Effect.catch((error) => Effect.sync(() => log("error", "Failed to dispose TUI clipboard", { error }))),
          ),
      )
      const finalizers = new Set<() => Promise<void>>()
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          const results = await Promise.allSettled([...finalizers].reverse().map((finalizer) => finalizer()))
          results
            .filter((result): result is PromiseRejectedResult => result.status === "rejected")
            .forEach((result) => log("error", "Failed to dispose TUI resource", { error: result.reason }))
        }),
      )
      const shutdown = yield* Latch.make()
      const captureTerminal = () => {
        if (exit.terminal) return
        exit.terminal = {
          capabilities: renderer.capabilities,
          resolution: renderer.resolution,
          width: renderer.width,
          height: renderer.height,
          isTTY: terminalHost ? (terminalHost.isTTY ?? true) : Boolean(process.stdout.isTTY),
          env: input.environment,
        }
      }
      const onTerminate = () => {
        captureTerminal()
        destroyRenderer(renderer)
      }
      if (terminalHost?.onSignal) {
        const subscribeSignal = terminalHost.onSignal
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            subscribeSignal((signal) => {
              if (signal === "SIGHUP" || signal === "SIGTERM" || signal === "SIGINT") onTerminate()
            }),
          ),
          (unsubscribe) => Effect.sync(unsubscribe),
        )
      } else {
        yield* Effect.acquireRelease(
          Effect.sync(() => process.on("SIGHUP", onTerminate)),
          () => Effect.sync(() => process.off("SIGHUP", onTerminate)),
        )
      }
      renderer.once("destroy", () => {
        captureTerminal()
        shutdown.openUnsafe()
      })
      yield* Effect.tryPromise(async () => {
        const mode = handoff?.mode ?? (await renderer.waitForThemeMode(1000)) ?? "dark"
        if (renderer.isDestroyed) return

        await render(() => {
          return (
            <LogProvider log={log}>
              <ExitProvider
                exit={(reason) => {
                  if (renderer.isDestroyed) return
                  exit.reason = reason
                  captureTerminal()
                  destroyRenderer(renderer)
                }}
              >
                <EpilogueProvider
                  value={{
                    session: (value) => (exit.session = value),
                    updatedVersion: (version) => (exit.updatedVersion = version),
                    theme: (value) => (exit.theme = value),
                  }}
                >
                  <ReloadProvider
                    reload={
                      input.reload &&
                      ((sessionID) => {
                        exit.reloading = true
                        input.reload!(sessionID)
                      })
                    }
                  >
                  <TuiAppProvider value={input.app}>
                    <ErrorBoundary
                      fallback={(error, reset) => (
                        <ClipboardProvider value={clipboard}>
                          <ErrorComponent error={error} reset={reset} mode={mode} environment={envVars} />
                        </ClipboardProvider>
                      )}
                    >
                      <TuiPathsProvider
                        value={{
                          cwd,
                          home: global.home,
                          state: global.state,
                          worktree: global.data + "/worktree",
                        }}
                      >
                        <StorageProvider>
                          <TuiLifecycleProvider
                            value={{
                              add(finalizer) {
                                finalizers.add(finalizer)
                                return () => finalizers.delete(finalizer)
                              },
                            }}
                          >
                            <TuiTerminalEnvironmentProvider
                              value={{
                                platform: process.platform,
                                variables: input.environment,
                                localServer: input.server.local,
                              }}
                            >
                              <TuiStartupProvider value={{ skipInitialLoading: false }}>
                                <ClipboardProvider value={clipboard}>
                                  <ArgsProvider {...input.args}>
                                    <ConfigProvider
                                      config={config}
                                      service={input.config}
                                      options={{ terminalSuspend: canSuspend, environment: input.environment }}
                                    >
                                      <OptionalStyleProvider
                                        enabled={input.style}
                                        directory={global.config}
                                        environment={envVars}
                                      >
                                      <Keymap.Provider>
                                        <ToastProvider>
                                          <RouteProvider>
                                            <ClientProvider
                                              api={api}
                                              url={input.server.endpoint.url}
                                              headers={headers}
                                              service={service}
                                              reconnectDelay={input.reconnectDelay}
                                            >
                                              <PermissionProvider>
                                                <DataProvider directory={directory}>
                                                  <LocationProvider>
                                                    <SessionTabsProvider>
                                                      <ThemeProvider
                                                        mode={mode}
                                                        source={createThemeSource(global.config, {
                                                          cwd,
                                                          subscribeRefresh: terminalHost?.onSignal
                                                            ? (refresh) =>
                                                                terminalHost.onSignal!((sig) => {
                                                                  if (sig === "SIGUSR2") refresh()
                                                                })
                                                            : undefined,
                                                        })}
                                                      >
                                                        <ThemeErrorToast />
                                                        <StyleIssueToast />
                                                        <LocalProvider>
                                                          <PromptStashProvider>
                                                            <DialogProvider>
                                                              <FrecencyProvider>
                                                                <PromptHistoryProvider>
                                                                  <PromptRefProvider>
                                                                    <EditorContextProvider>
                                                                      <AttentionProvider>
                                                                        <PanelProvider>
                                                                          <MediaProvider directory={mediaDirectory}>
                                                                            <PluginProvider
                                                                              packages={input.packages}
                                                                              directories={pluginDirectories}
                                                                            >
                                                                              <App
                                                                                suspend={terminalHost?.suspend}
                                                                                canSuspend={canSuspend}
                                                                              />
                                                                            </PluginProvider>
                                                                          </MediaProvider>
                                                                        </PanelProvider>
                                                                      </AttentionProvider>
                                                                    </EditorContextProvider>
                                                                  </PromptRefProvider>
                                                                </PromptHistoryProvider>
                                                              </FrecencyProvider>
                                                            </DialogProvider>
                                                          </PromptStashProvider>
                                                        </LocalProvider>
                                                      </ThemeProvider>
                                                    </SessionTabsProvider>
                                                  </LocationProvider>
                                                </DataProvider>
                                              </PermissionProvider>
                                            </ClientProvider>
                                          </RouteProvider>
                                        </ToastProvider>
                                      </Keymap.Provider>
                                      </OptionalStyleProvider>
                                    </ConfigProvider>
                                  </ArgsProvider>
                                </ClipboardProvider>
                              </TuiStartupProvider>
                            </TuiTerminalEnvironmentProvider>
                          </TuiLifecycleProvider>
                        </StorageProvider>
                      </TuiPathsProvider>
                    </ErrorBoundary>
                  </TuiAppProvider>
                  </ReloadProvider>
                </EpilogueProvider>
              </ExitProvider>
            </LogProvider>
          )
        }, renderer)
        if (handoff) {
          renderer.once(CliRenderEvents.FRAME, handoff.complete)
          renderer.requestRender()
        }
      })
      yield* shutdown.await
      return {
        session: exit.session,
        updatedVersion: exit.updatedVersion,
        theme: exit.theme,
        terminal: exit.terminal,
        reason: exit.reason,
        reloading: exit.reloading,
      }
    }),
  )
  yield* Effect.sync(() => {
    const stderrText =
      result.reason !== undefined ? (cliErrorMessage(result.reason) ?? errorFormat(result.reason)) + "\n" : undefined
    let stdoutText: string | undefined
    if (!result.reloading) {
      const appearance = resolveEpilogueAppearance(
        result.terminal ?? {
          isTTY: terminalHost ? (terminalHost.isTTY ?? true) : Boolean(process.stdout.isTTY),
          env: input.environment,
        },
        result.theme,
      )
      const text = epilogue({ session: result.session, updatedVersion: result.updatedVersion, appearance })
      if (text) stdoutText = text + "\n"
    }
    if (terminalHost?.onExitOutput) {
      terminalHost.onExitOutput({ stdout: stdoutText, stderr: stderrText })
      return
    }
    if (stderrText) process.stderr.write(stderrText)
    if (stdoutText) process.stdout.write(stdoutText)
  })
})

function App(props: { suspend?: () => Promise<void>; canSuspend: boolean }) {
  const startup = useTuiStartup()
  const paths = useTuiPaths()
  const terminalEnvironment = useTuiTerminalEnvironment()
  const config = useConfig()
  const route = useRoute()
  const dimensions = useTerminalDimensions()
  const renderer = useRenderer()
  const dialog = useDialog()
  const local = useLocal()
  const sessionTabs = useSessionTabs()
  const media = useMedia()
  const panels = usePanel()
  const keymap = Keymap.use()
  const event = useEvent()
  const client = useClient()
  const toast = useToast()
  const theme = useTheme()
  const { mode, supports, setMode, locked, lock, unlock, afterPaint, palette: themePalette } = useThemes()
  const data = useData()
  const location = useLocation()
  const exit = useExit()
  const epilogueState = useEpilogue()
  const { reload } = useReload()
  const promptRef = usePromptRef()
  const plugins = usePlugin()
  const clipboard = useClipboard()
  let paletteTimer: ReturnType<typeof setTimeout> | undefined
  const afterFrame = () => {
    // Show cached models immediately, then pick up catalog changes through provider and model events.
    void harnessApi(client.api).refresh().catch(() => undefined)
    // The native writer can still be flushing the frame when FRAME fires. Keep OSC probes behind visible app output.
    paletteTimer = setTimeout(() => {
      afterPaint()
    }, 50)
  }
  onMount(() => renderer.once(CliRenderEvents.FRAME, afterFrame))
  onCleanup(() => {
    renderer.off(CliRenderEvents.FRAME, afterFrame)
    if (paletteTimer) clearTimeout(paletteTimer)
  })
  const style = useStyle()
  createEffect(() => {
    const splash = style.style.splash
    const palette = themePalette()
    const toRgb = (value: RGBA): IconRgb => [
      Math.round(value.r * 255),
      Math.round(value.g * 255),
      Math.round(value.b * 255),
    ]
    const resolveSplashColor = (value: string) => {
      if (value === "muted") return theme.text.muted
      if (value === "foreground" || value === "text") return theme.text.base
      const hex = paletteColor(palette, value)
      return hex ? RGBA.fromHex(hex) : theme.text.base
    }
    const colors = splash.colors.map((entry) => toRgb(resolveSplashColor(entry)))
    epilogueState.theme?.({
      colors: colors.length > 0 ? colors : [toRgb(theme.hue.accent[500])],
      gradient: splash.gradient,
      style: splash.icon_style,
      background: toRgb(theme.background.base),
    })
  })
  const defaultSidebarWidth = () => style.style.spacing.sidebar_width ?? SESSION_SIDEBAR_WIDTH
  const [layout, updateLayout] = useStorage().store<{ verticalTabsWidth?: number }>("layout", {
    initial: {},
  })
  const tabsResize = createPaneResize({
    value: () => layout.verticalTabsWidth ?? defaultSidebarWidth(),
    defaultValue: defaultSidebarWidth,
    clamp: (width) => clampSessionTabsWidth(width, dimensions().width),
    fromMouse: (event) => event.x + 1,
    contains: (event, width) => event.x >= width - 1 && event.x <= width,
    onCommit: (width) => {
      void updateLayout((draft) => {
        draft.verticalTabsWidth = width
      }).catch((error) => console.error("Failed to persist TUI layout", error))
    },
  })
  const copyOnSelectEnabled = () =>
    (config.data.terminal?.copy ?? (process.platform === "win32" ? "manual" : "select")) === "select"

  // Selection copy/dismiss must precede both app bindings and the terminal pane's raw key forwarding.
  const offSelectionKeys = keymap.intercept(
    "key",
    ({ event }) => {
      Selection.handleSelectionKey(renderer, toast, event, clipboard, copyOnSelectEnabled())
    },
    { priority: 101 },
  )
  onCleanup(() => {
    offSelectionKeys()
  })

  // Wire up console copy-to-clipboard via opentui's onCopySelection callback
  renderer.console.onCopySelection = async (text: string) => {
    if (!text || text.length === 0) return

    await clipboard
      .write(text)
      .then(() => toast.show({ message: "Copied to clipboard", variant: "info" }))
      .catch(toast.error)

    renderer.clearSelection()
  }
  const terminalTitleEnabled = () => config.data.terminal?.title ?? true
  const pasteSummaryEnabled = () => config.data.prompt?.paste !== "full"
  const activeSessionID = () => (route.data.type === "session" ? route.data.sessionID : undefined)
  const [sidebarDrawer, setSidebarDrawer] = createSignal(false)
  const sidebarAuto = () => style.style.layout.sidebar === "auto"
  const inspectorEnabled = () => config.data.sidebar.inspectorEnabled
  const isVerticalLayout = () => config.data.tabs.layout === "vertical"
  const fitsVertical = () =>
    tabsAvailable() ? sessionTabsFitVertically(dimensions().width, tabsResize.size()) : dimensions().width > 120
  const tabsAvailable = () => sessionTabs.enabled() && sessionTabs.tabs().length > 0 && route.data.type !== "plugin"
  const hasLeftSidebarContent = () =>
    tabsAvailable() || (inspectorEnabled() && Boolean(activeSessionID()) && route.data.type !== "plugin")
  const fullscreenPanel = () =>
    route.data.type === "session" &&
    panels.current()?.sessionID === route.data.sessionID &&
    panels.presentation() === "fullscreen"
  const leftSidebarDocked = () =>
    !fullscreenPanel() && isVerticalLayout() && hasLeftSidebarContent() && sidebarAuto() && fitsVertical()
  // Fall back to top tabs whenever vertical tabs are not docked (narrow terminal or `[layout] sidebar = "hide"`).
  const topTabsVisible = () => !fullscreenPanel() && tabsAvailable() && !leftSidebarDocked()
  const leftSidebarOverlay = () =>
    !fullscreenPanel() &&
    !leftSidebarDocked() &&
    sidebarDrawer() &&
    (isVerticalLayout() ? hasLeftSidebarContent() : inspectorEnabled() && Boolean(activeSessionID()))
  const sidebarVisible = () => leftSidebarDocked() || leftSidebarOverlay()
  const overlaySidebarWidth = () =>
    Math.max(20, Math.min(tabsResize.size(), Math.max(20, dimensions().width - 4)))
  const toggleSidebar = () => {
    if (isVerticalLayout() && fitsVertical()) {
      const next = sidebarAuto() ? "hide" : "auto"
      setSidebarDrawer(false)
      style.setSidebar(next)
      return
    }
    if ((!isVerticalLayout() ? !inspectorEnabled() || !activeSessionID() : !hasLeftSidebarContent()) && !sidebarDrawer()) return
    setSidebarDrawer((open) => !open)
  }
  const toggleInspector = () => {
    const next = inspectorEnabled() ? "hide" : "show"
    void config
      .update((draft) => {
        draft.sidebar = { ...draft.sidebar, inspector: next }
      })
      .catch(toast.error)
  }

  createEffect(() => {
    if (leftSidebarDocked() || fullscreenPanel() || !hasLeftSidebarContent()) setSidebarDrawer(false)
  })

  // Measure the prospective split layout, even while full-screen hides the left sidebar.
  createEffect(() =>
    panels.setWidth(
      dimensions().width - (isVerticalLayout() && hasLeftSidebarContent() && sidebarAuto() && fitsVertical() ? tabsResize.size() : 0),
    ),
  )
  createEffect(() => {
    const current = panels.current()
    if (!current || (route.data.type === "session" && route.data.sessionID === current.sessionID)) return
    panels.close()
  })

  createEffect(() => {
    renderer.useMouse = config.data.mouse
  })

  let active: { id: string; title?: string } | undefined
  // Update terminal window title based on current route and session
  createEffect(() => {
    const session = route.data.type === "session" ? data.session.get(route.data.sessionID) : undefined
    if (session) active = { id: session.id, title: session.title }
    if (!terminalTitleEnabled()) return

    if (route.data.type === "home") {
      setTerminalTitle(renderer, "Mi")
      return
    }

    if (route.data.type === "session") {
      const title = session?.title
      if (!title || isFallbackTitle(title)) {
        setTerminalTitle(renderer, "Mi")
        return
      }

      setTerminalTitle(renderer, `Mi | ${title.length > 40 ? title.slice(0, 37) + "…" : title}`)
      return
    }

    if (route.data.type === "plugin") {
      setTerminalTitle(renderer, `Mi | ${route.data.name}`)
    }
  })

  const args = useArgs()
  const customAgentArg = args.agent && args.agent !== "build" && args.agent !== "plan" ? args.agent : undefined
  const startupText = args.sessionID || args.continue || customAgentArg ? args.takePrompt() : undefined
  const startupPrompt = startupText ? { text: startupText, files: [], agents: [], pasted: [] } : undefined
  onMount(() => {
    let explicitModel: { providerID: string; id: string } | undefined
    if (args.model) {
      const { providerID, modelID } = Model.parse(args.model)
      if (!providerID || !modelID) {
        toast.show({
          variant: "warning",
          message: `Invalid model format: ${args.model}`,
          duration: 3000,
        })
      } else {
        explicitModel = { providerID, id: modelID }
      }
    }
    if (customAgentArg && !args.sessionID && !args.continue) {
      const newSessionID = args.takeNewSessionID()
      const created = data.session.create({
        id: newSessionID,
        location: location.ref ?? data.location.default(),
        agent: customAgentArg,
        ...(explicitModel ? { model: explicitModel } : {}),
        ...(local.permissionMode.pending() ? { metadata: { permissionMode: local.permissionMode.pending() } } : {}),
      })
      void created.request.then(
        () => {
          route.navigate({
            type: "session",
            sessionID: created.id,
            prompt: startupPrompt,
          })
        },
        (error) => {
          if (newSessionID !== undefined) args.restoreNewSessionID(newSessionID)
          toast.show({
            title: `Could not start @${customAgentArg}`,
            message: error instanceof Error ? error.message : String(error),
            variant: "error",
          })
        },
      )
      return
    }
    batch(() => {
      if (customAgentArg) {
        toast.show({
          variant: "warning",
          message: `Agent @${customAgentArg} can only be set when starting a new session`,
          duration: 3000,
        })
      } else if (args.agent) {
        local.agent.set(args.agent)
      }
      if (explicitModel) {
        local.model.set({ providerID: explicitModel.providerID, modelID: explicitModel.id }, { recent: true })
      }
      if (args.sessionID && !args.fork) {
        route.navigate({
          type: "session",
          sessionID: args.sessionID,
          prompt: startupPrompt,
        })
      }
    })
  })

  // Built-in host modal queue (Blind Secrets Vault + Sudo authentication) + project trust notice.
  type HostModalItem =
    | { readonly kind: "secret"; readonly id: string; readonly payload: SecretRequestPayload }
    | { readonly kind: "sudo"; readonly id: string; readonly payload: SudoRequestPayload }
  const openHostModalQueue: HostModalItem[] = []
  let activeHostModalId: string | undefined
  const showNextHostModal = () => {
    if (activeHostModalId || openHostModalQueue.length === 0) return
    const next = openHostModalQueue.shift()!
    activeHostModalId = next.id
    const finish = () => {
      if (activeHostModalId === next.id) activeHostModalId = undefined
      showNextHostModal()
    }
    if (next.kind === "secret") {
      dialog.replace(() => <DialogSecretRequest request={next.payload} onDone={finish} />, finish)
    } else {
      dialog.replace(() => <DialogSudoRequest request={next.payload} onDone={finish} />, finish)
    }
  }
  const enqueueHostModal = (item: HostModalItem) => {
    if (!item.id || activeHostModalId === item.id || openHostModalQueue.some((queued) => queued.id === item.id)) return
    openHostModalQueue.push(item)
    showNextHostModal()
  }
  const resolveHostModal = (id: string | undefined) => {
    if (!id) return
    const idx = openHostModalQueue.findIndex((item) => item.id === id)
    if (idx >= 0) openHostModalQueue.splice(idx, 1)
    if (activeHostModalId === id) {
      activeHostModalId = undefined
      dialog.clear()
      showNextHostModal()
    }
  }
  onMount(() => {
    const onEvent = client.event.on as (type: string, cb: (event: { data?: unknown }) => void) => () => void
    const unsubSecretRequested = onEvent("mi.secret.requested", (event) => {
      const payload = event.data as SecretRequestPayload | undefined
      if (payload?.id && payload?.name) enqueueHostModal({ kind: "secret", id: payload.id, payload })
    })
    const unsubSecretResolved = onEvent("mi.secret.resolved", (event) => {
      resolveHostModal((event.data as { id?: string } | undefined)?.id)
    })
    const unsubSudoRequested = onEvent("mi.sudo.requested", (event) => {
      const payload = event.data as SudoRequestPayload | undefined
      if (payload?.id) enqueueHostModal({ kind: "sudo", id: payload.id, payload })
    })
    const unsubSudoResolved = onEvent("mi.sudo.resolved", (event) => {
      resolveHostModal((event.data as { id?: string } | undefined)?.id)
    })
    onCleanup(() => {
      unsubSecretRequested()
      unsubSecretResolved()
      unsubSudoRequested()
      unsubSudoResolved()
    })
    void client.api.rpc
      .call({ rpcID: "mi.host", method: "secret.pending", input: {} as never })
      .then((res) => {
        const list = Array.isArray(res.output) ? (res.output as SecretRequestPayload[]) : []
        for (const item of list) enqueueHostModal({ kind: "secret", id: item.id, payload: item })
      })
      .catch(() => undefined)
    void client.api.rpc
      .call({ rpcID: "mi.host", method: "sudo.pending", input: {} as never })
      .then((res) => {
        const list = Array.isArray(res.output) ? (res.output as SudoRequestPayload[]) : []
        for (const item of list) enqueueHostModal({ kind: "sudo", id: item.id, payload: item })
      })
      .catch(() => undefined)
    void client.api.rpc
      .call({ rpcID: "mi.host", method: "plugin.trust.status", input: {} as never })
      .then((res) => {
        const status = res.output as { state?: string; files?: string[] } | undefined
        if (status?.state === "untrusted" || status?.state === "changed") {
          const count = status.files?.length ?? 0
          toast.show({
            variant: "warning",
            title: status.state === "changed" ? "Project plugins/tools changed" : "Untrusted project plugins/tools",
            message: `${count} file${count === 1 ? "" : "s"} in .mi/ require approval. Run /plugins or \`mi trust approve\`.`,
            duration: 6000,
          })
        }
      })
      .catch(() => undefined)
    void Promise.all([
      client.api.rpc
        .call({ rpcID: "mi.host", method: "instructions.status", input: {} as never })
        .then(
          (res) =>
            res.output as { managedBrokenOrDrifted?: ReadonlyArray<{ id: string; state: string }> } | undefined,
        )
        .catch(() => undefined),
      client.api.rpc
        .call({ rpcID: "mi.host", method: "skills.status", input: {} as never })
        .then(
          (res) =>
            res.output as
              | { managedBrokenOrDrifted?: ReadonlyArray<{ target: string; skill: string }> }
              | undefined,
        )
        .catch(() => undefined),
    ]).then(([instStatus, skillStatus]) => {
      const instIssues = instStatus?.managedBrokenOrDrifted ?? []
      const skillIssues = skillStatus?.managedBrokenOrDrifted ?? []
      if (instIssues.length > 0 && skillIssues.length > 0) {
        toast.show({
          variant: "warning",
          title: "Global instructions & skills drifted",
          message: `Run /instructions and /skills manage (or \`mi instructions status\` / \`mi skills status\`).`,
          duration: 6000,
        })
      } else if (instIssues.length > 0) {
        const names = instIssues.map((item) => item.id).join(", ")
        const hasBroken = instIssues.some((item) => item.state === "broken-symlink")
        toast.show({
          variant: "warning",
          title: hasBroken ? "Global instructions symlink broken" : "Global instructions drifted",
          message: `${names} need attention. Run /instructions or \`mi instructions status\`.`,
          duration: 6000,
        })
      } else if (skillIssues.length > 0) {
        const targets = [...new Set(skillIssues.map((item) => item.target))].join(", ")
        toast.show({
          variant: "warning",
          title: "Managed skill symlinks drifted",
          message: `${targets} need attention. Run /skills manage or \`mi skills status\`.`,
          duration: 6000,
        })
      }
    })
  })

  let continued = false
  createEffect(() => {
    if (continued || !args.continue) return
    continued = true
    const location = data.location.default()
    void client.api.session
      .list({
        limit: 1,
        order: "desc",
        parentID: null,
        archived: false,
        directory: location.directory,
      })
      .then((response) => {
        const match = response.data[0]?.id
        if (!match) {
          toast.show({
            message: "No previous session to continue",
            variant: "info",
            duration: 4000,
          })
          if (startupPrompt) route.navigate({ type: "home", prompt: startupPrompt })
          return
        }
        if (!args.fork) {
          route.navigate({ type: "session", sessionID: match, prompt: startupPrompt })
          return
        }
        void client.api.session
          .fork({ sessionID: match })
          .then((result) => route.navigate({ type: "session", sessionID: result.id, prompt: startupPrompt }))
          .catch(toast.error)
      })
      .catch(toast.error)
  })

  // Handle --session with --fork once.
  let forked = false
  createEffect(() => {
    if (forked || !args.sessionID || !args.fork) return
    forked = true
    void client.api.session
      .fork({ sessionID: args.sessionID })
      .then((result) => route.navigate({ type: "session", sessionID: result.id, prompt: startupPrompt }))
      .catch(toast.error)
  })

  const hasSessions = createMemo(() => data.session.list().length > 0)
  const appCommands = createMemo(() =>
    [
      {
        name: COMMAND_PALETTE_COMMAND,
        title: "Show command palette",
        category: "System",
        palette: undefined,
        run: () => {
          dialog.replace(() => <CommandPaletteDialog />)
        },
      },
      {
        name: "session.list",
        title: "Switch session",
        category: "Session",
        suggested: hasSessions(),
        slash: { name: "sessions", aliases: ["resume", "continue"] },
        run: () => {
          dialog.replace(() => <DialogSessionList />)
        },
      },
      {
        name: "session.new",
        title: "New session",
        suggested: route.data.type === "session",
        category: "Session",
        slash: { name: "new" },
        run: () => {
          const model = local.model.current()
          const agent = local.agent.current()
          const current =
            route.data.type === "session"
              ? (data.session.get(route.data.sessionID)?.location ?? location.ref)
              : undefined
          route.navigate({
            type: "home",
            location: newSessionLocation(
              config.data.session.newLocation,
              data.location.default().directory,
              current,
              location.error?.location,
            ),
          })
          if (agent) local.agent.set(agent.id)
          if (model) local.model.set(model)
          dialog.clear()
        },
      },
      {
        name: "sidebar.toggle",
        title: sidebarVisible() ? "Hide sidebar" : "Show sidebar",
        category: "Session",
        run: () => {
          toggleSidebar()
          dialog.clear()
        },
      },
      {
        name: "sidebar.inspector.toggle",
        title: inspectorEnabled() ? "Hide session inspector" : "Show session inspector",
        category: "Session",
        run: () => {
          toggleInspector()
          dialog.clear()
        },
      },
      {
        name: "session.clear",
        title: "Clear session",
        category: "Session",
        slash: { name: "clear" },
        run: () => {
          const model = local.model.current()
          const agent = local.agent.current()
          const current =
            route.data.type === "session"
              ? (data.session.get(route.data.sessionID)?.location ?? location.ref)
              : undefined
          sessionTabs.close()
          route.navigate({
            type: "home",
            location: newSessionLocation(
              config.data.session.newLocation,
              data.location.default().directory,
              current,
              location.error?.location,
            ),
          })
          if (agent) local.agent.set(agent.id)
          if (model) local.model.set(model)
          dialog.clear()
        },
      },
      ...Array.from({ length: 9 }, (_, i) => ({
        name: `session.quick_switch.${i + 1}`,
        title: `Switch to session in quick slot ${i + 1}`,
        category: "Session",
        palette: undefined,
        enabled: () => !sessionTabs.enabled(),
        run: () => local.session.quickSwitch(i + 1),
      })),
      {
        name: "session.tab.next",
        title: "Next tab",
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.cycle(1),
      },
      {
        name: "session.tab.previous",
        title: "Previous tab",
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.cycle(-1),
      },
      {
        name: "session.tab.next_unread",
        title: "Next unread tab",
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.cycleUnread(1),
      },
      {
        name: "session.tab.previous_unread",
        title: "Previous unread tab",
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.cycleUnread(-1),
      },
      {
        name: "session.tab.close",
        title: "Close tab",
        category: "Session",
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.close(),
      },
      {
        name: "session.tab.reopen",
        title: "Reopen closed tab",
        category: "Session",
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.reopen(),
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        name: `session.tab.select.${i + 1}`,
        title: `Switch to tab ${i + 1}`,
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.selectIndex(i),
      })),
      {
        name: "model.list",
        title: "Switch model",
        suggested: true,
        category: "Agent",
        slash: { name: "models", aliases: ["model"] },
        run: () => {
          dialog.replace(() => <DialogModel />)
        },
      },
      {
        name: "model.cycle_recent",
        title: "Model cycle",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.model.cycle(1)
        },
      },
      {
        name: "model.cycle_recent_reverse",
        title: "Model cycle reverse",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.model.cycle(-1)
        },
      },
      {
        name: "model.cycle_favorite",
        title: "Favorite cycle",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.model.cycleFavorite(1)
        },
      },
      {
        name: "model.cycle_favorite_reverse",
        title: "Favorite cycle reverse",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.model.cycleFavorite(-1)
        },
      },
      {
        name: "agent.list",
        title: "Agents",
        category: "Agent",
        slash: { name: "agents", aliases: ["subagents"] },
        run: () => {
          // Mi: reread agent preset files as the dialog opens.
          data.location.agent.invalidate(location.ref)
          void data.location.agent.sync(location.ref).catch(() => {})
          dialog.replace(() => <DialogAgent />)
        },
      },
      {
        name: "mode.switch",
        title: "Switch permission mode",
        category: "Agent",
        slash: { name: "mode", aliases: ["permissions", "approvals"] },
        run: () => {
          dialog.replace(() => <DialogPermissionMode />)
        },
      },
      // Mi: harness sign-in, in place of OpenCode's integrations.
      {
        name: "provider.connect",
        title: "Sign in to harnesses",
        category: "Agent",
        slash: { name: "harnesses", aliases: ["login", "connect"] },
        run: () => {
          dialog.replace(() => <DialogHarnesses />)
        },
      },
      {
        name: "usage.show",
        title: "View usage",
        category: "Agent",
        slash: { name: "usage" },
        run: () => {
          dialog.replace(() => <DialogUsage />)
        },
      },
      // Mi: `/status` and `/plan` are fallbacks, offered while the harness has no command of that name.
      {
        name: "status.show",
        title: "View session status",
        category: "Agent",
        slash: { name: "status" },
        run: async () => {
          const model = local.model.parsed()
          const selection = local.model.current()
          const sessionID = route.data.type === "session" ? route.data.sessionID : undefined
          const harness = selection
            ? await harnessApi(client.api)
                .get(selection.providerID)
                .catch(() => undefined)
            : undefined
          const lines = [
            `Harness: ${model.provider}${harness ? ` · ${harnessStatusText(harness)}` : ""}`,
            `Model: ${model.model}${local.model.variant.current() ? ` · ${local.model.variant.current()}` : ""}`,
            `Agent: ${local.agent.current()?.name ?? "build"}`,
            `Mode: ${permissionModeLabel(local.permissionMode.current(sessionID)) ?? "Default"}`,
            `Directory: ${(sessionID ? data.session.get(sessionID)?.location?.directory : undefined) ?? data.location.default().directory}`,
            ...(sessionID ? [`Session: ${sessionID}`] : []),
          ]
          dialog.replace(() => <DialogAlert title="Status" message={lines.join("\n")} />)
        },
      },
      {
        name: "mode.plan",
        title: "Toggle plan mode",
        category: "Agent",
        slash: { name: "plan" },
        run: () => {
          local.agent.set(local.agent.current()?.id === "plan" ? "build" : "plan")
          dialog.clear()
        },
      },
      // Mi: where agent hours and money go, from the local database (`mi stats`).
      {
        name: "stats.show",
        title: "View stats",
        category: "Agent",
        slash: { name: "stats" },
        run: () => {
          dialog.replace(() => <DialogStats />)
        },
      },
      // Mi: local session mining and PR-review learning (`mi improve`).
      {
        name: "improve.show",
        title: "Mine improvements",
        category: "Agent",
        slash: { name: "improve" },
        run: () => {
          dialog.replace(() => <DialogImprove />)
        },
      },
      {
        name: "mode.cycle",
        title: "Agent cycle",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.agent.move(1)
        },
      },
      {
        name: "effort.cycle",
        title: "Cycle reasoning effort",
        category: "Agent",
        run: () => {
          local.model.variant.cycle()
        },
      },
      {
        name: "effort.list",
        title: "Select reasoning effort",
        category: "Agent",
        palette: local.model.variant.list().length === 0 ? undefined : (true as const),
        // Mi: no slash command for a model without reasoning effort levels.
        slash: local.model.variant.list().length === 0 ? undefined : { name: "effort", aliases: ["thinking", "reasoning"] },
        run: () => {
          if (local.model.variant.list().length === 0) {
            return toast.show({
              title: "No reasoning effort levels",
              message: "The current model does not support reasoning effort.",
              variant: "info",
            })
          }
          dialog.replace(() => <DialogVariant />)
        },
      },
      {
        name: "mode.cycle.reverse",
        title: "Agent cycle reverse",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.agent.move(-1)
        },
      },
      {
        name: "app.settings",
        title: "Open settings",
        suggested: true,
        slash: { name: "settings", aliases: ["config"] },
        run: () => {
          dialog.replace(() => <DialogConfig />)
        },
        category: "System",
      },
      {
        name: "mi.secrets",
        title: "Session blind secrets vault",
        slash: { name: "secrets" },
        run: () => {
          const sessionID = route.data.type === "session" ? route.data.sessionID : active?.id
          dialog.replace(() => <DialogSecrets sessionID={sessionID} />)
        },
        category: "System",
      },
      {
        name: "mi.plugins",
        title: "Plugins, custom tools & project trust",
        slash: { name: "plugins", aliases: ["trust"] },
        run: () => {
          dialog.replace(() => <DialogPlugins />)
        },
        category: "System",
      },
      {
        name: "mi.instructions",
        title: "Global AGENTS.md sync & symlinks",
        slash: { name: "instructions" },
        run: () => {
          dialog.replace(() => <DialogInstructions />)
        },
        category: "System",
      },
      {
        name: "app.debug_info",
        title: "View debug info",
        slash: { name: "debug" },
        run: () => {
          dialog.replace(() => <DialogDebug />)
        },
        category: "System",
      },
      {
        name: "theme.switch",
        title: "Switch theme",
        slash: { name: "themes", aliases: ["theme"] },
        run: () => {
          dialog.replace(() => <DialogThemeList />)
        },
        category: "System",
      },
      {
        name: "theme.switch_mode",
        title: mode() === "dark" ? "Switch to light mode" : "Switch to dark mode",
        palette: undefined,
        enabled: () => supports(mode() === "dark" ? "light" : "dark"),
        run: () => {
          setMode(mode() === "dark" ? "light" : "dark")
          dialog.clear()
        },
        category: "System",
      },
      {
        name: "theme.mode.lock",
        title: locked() ? "Unlock theme mode" : "Lock theme mode",
        palette: undefined,
        run: () => {
          if (locked()) unlock()
          else lock()
          dialog.clear()
        },
        category: "System",
      },
      {
        name: "help.show",
        title: "Help & shortcuts",
        slash: { name: "help" },
        run: () => {
          dialog.replace(() => <DialogHelp />)
        },
        category: "System",
      },
      {
        name: "docs.open",
        title: "Open docs",
        run: () => {
          openLink("https://getmi.dev", { remote: renderer.capabilities?.remote === true }).catch(toast.error)
          dialog.clear()
        },
        category: "System",
      },
      // Mi: /reload starts this window again (new settings, or a new mi after an update); /restart the host.
      {
        name: "app.reload",
        title: "Reload the TUI",
        palette: reload ? (true as const) : undefined,
        slash: reload ? { name: "reload" } : undefined,
        run: () => {
          reload?.(route.data.type === "session" ? route.data.sessionID : undefined)
          exit()
        },
        category: "System",
      },
      {
        name: "app.restart",
        title: "Restart Mi's host",
        slash: { name: "restart" },
        run: async () => {
          dialog.clear()
          let reconnected = false
          let markReconnected: (() => void) | undefined
          const reconnectedPromise = new Promise<void>((resolve) => {
            markReconnected = () => {
              reconnected = true
              resolve()
            }
          })
          const waitForReconnectOr = (ms: number) =>
            new Promise<void>((resolve) => {
              if (reconnected) return resolve()
              const timer = setTimeout(resolve, ms)
              void reconnectedPromise.then(() => {
                clearTimeout(timer)
                resolve()
              })
            })
          const unsubscribe = client.event.on("server.connected", () => markReconnected?.())
          try {
            const probeHost = () =>
              client.api.rpc
                .call({ rpcID: "mi.host", method: "info", input: {} as never })
                .then((response) => response.output as { pid?: number })
            const before = await probeHost().catch(() => undefined)
            const result = await client.api.rpc
              .call({ rpcID: "mi.host", method: "restart", input: {} as never })
              .then((response) => response.output as { restarting: boolean })
            if (!result.restarting) {
              toast.show({ title: "Not restarted", message: "A session is working. Restart once it's done.", variant: "warning" })
              return
            }
            toast.show({ message: "Restarting Mi's host...", variant: "info" })

            const deadline = Date.now() + 15_000
            await waitForReconnectOr(2_000)
            for (;;) {
              try {
                const after = await probeHost()
                if (reconnected || before?.pid === undefined || after?.pid !== before.pid) break
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                const transient =
                  message.includes("Mi's host is restarting") || message.includes("Lost the connection to Mi's host")
                if (!transient || Date.now() >= deadline) throw error
              }
              if (Date.now() >= deadline) throw new Error("Timed out waiting for Mi's host to restart")
              await waitForReconnectOr(200)
            }

            toast.show({ message: "Mi's host restarted", variant: "success" })
            if (!reload) return
            dialog.replace(() => (
              <DialogConfirm
                title="Reload the TUI?"
                message="The host runs the new mi now. Reload this window too to run its new TUI and settings."
                label={{ confirm: "reload", cancel: "not now" }}
                onConfirm={() => {
                  reload(route.data.type === "session" ? route.data.sessionID : undefined)
                  exit()
                }}
              />
            ))
          } catch (error) {
            toast.show({ title: "Restart failed", message: error instanceof Error ? error.message : String(error), variant: "error" })
          } finally {
            unsubscribe()
          }
        },
        category: "System",
      },
      {
        name: "app.exit",
        title: "Exit the app",
        slash: { name: "exit", aliases: ["quit", "q"] },
        run: () => exit(),
        category: "System",
      },
      {
        name: "app.debug",
        title: "Toggle debug panel",
        category: "System",
        palette: undefined,
        run: () => {
          renderer.toggleDebugOverlay()
          dialog.clear()
        },
      },
      {
        name: "app.console",
        title: "Toggle console",
        category: "System",
        run: () => {
          renderer.console.toggle()
          dialog.clear()
        },
      },
      {
        name: "terminal.suspend",
        title: "Suspend terminal",
        category: "System",
        palette: undefined,
        enabled: props.canSuspend,
        run: async () => {
          if (props.suspend) {
            await renderer.suspend()
            try {
              await props.suspend()
            } finally {
              renderer.resume()
            }
            return
          }
          if (!props.canSuspend) return
          await renderer.suspend()
          process.once("SIGCONT", () => renderer.resume())
          process.kill(0, "SIGTSTP")
        },
      },
      {
        name: "terminal.title.toggle",
        title: terminalTitleEnabled() ? "Disable terminal title" : "Enable terminal title",
        category: "System",
        palette: undefined,
        run: () => {
          const next = !terminalTitleEnabled()
          if (!next) setTerminalTitle(renderer, "")
          void config
            .update((draft) => {
              draft.terminal = { ...draft.terminal, title: next }
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
      {
        name: "app.toggle.animations",
        title: (config.data.animations ?? true) ? "Disable animations" : "Enable animations",
        category: "System",
        palette: undefined,
        run: () => {
          void config
            .update((draft) => {
              draft.animations = !(config.data.animations ?? true)
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
      {
        name: "app.toggle.file_context",
        title: (config.data.prompt?.editor ?? true) ? "Disable file context" : "Enable file context",
        category: "System",
        palette: undefined,
        run: () => {
          void config
            .update((draft) => {
              draft.prompt = { ...draft.prompt, editor: !(config.data.prompt?.editor ?? true) }
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
      {
        name: "app.toggle.diffwrap",
        title: (config.data.diffs?.wrap ?? "word") === "word" ? "Disable diff wrapping" : "Enable diff wrapping",
        category: "System",
        palette: undefined,
        run: () => {
          void config
            .update((draft) => {
              draft.diffs = {
                ...draft.diffs,
                wrap: (config.data.diffs?.wrap ?? "word") === "word" ? "none" : "word",
              }
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
      {
        name: "app.toggle.paste_summary",
        title: pasteSummaryEnabled() ? "Disable paste summary" : "Enable paste summary",
        category: "System",
        palette: undefined,
        run: () => {
          void config
            .update((draft) => {
              draft.prompt = { ...draft.prompt, paste: pasteSummaryEnabled() ? "full" : "compact" }
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
    ].map(
      ({ name, category, ...command }) =>
        ({
          id: name,
          group: category,
          bind: false,
          palette: true as const,
          ...command,
        }) satisfies KeymapCommand,
    ),
  )

  Keymap.createLayer(() => ({
    mode: "global",
    commands: appCommands(),
  }))

  Keymap.createLayer(() => ({
    bindings: appBindingCommands,
  }))

  Keymap.createLayer(() => ({
    mode: "global",
    bindings: ["terminal.suspend"],
  }))

  Keymap.createLayer(() => ({
    mode: "global",
    enabled: () => !media.viewer(),
    bindings: appGlobalBindingCommands,
  }))

  Keymap.createLayer(() => ({
    mode: "global",
    enabled: () => sessionTabs.enabled() && !media.viewer(),
    bindings: sessionTabBindingCommands,
  }))

  Keymap.createLayer(() => ({
    mode: "global",
    enabled: () => !sessionTabs.enabled() && !media.viewer(),
    bindings: pinnedSessionBindingCommands,
  }))

  Keymap.createLayer(() => ({
    mode: "global",
    priority: 10,
    enabled: () => leftSidebarOverlay() && dialog.stack.length === 0 && !media.viewer(),
    commands: [{ bind: "escape,ctrl+c", title: "Close sidebar", group: "Session", run: () => setSidebarDrawer(false) }],
  }))

  // A route change, however it comes, closes the viewer over the session it left.
  createEffect(
    on(
      () => (route.data.type === "session" ? route.data.sessionID : route.data.type),
      () => media.closeViewer(),
      { defer: true },
    ),
  )

  Keymap.createLayer(() => ({
    enabled: () => {
      const current = promptRef.current
      if (!current?.focused) return true
      return current.current.text === ""
    },
    bindings: ["app.exit"],
  }))

  onCleanup(
    event.on("tui.command.execute", (evt, { directory }) => {
      if (directory !== (location.current?.directory ?? data.location.default().directory)) return
      keymap.dispatch(evt.data.command)
    }),
  )

  onCleanup(
    event.on("tui.toast.show", (evt, { directory }) => {
      // Mi: accept bridge notifications addressed to either the active session's directory or the launch directory.
      const current = location.current?.directory
      const fallback = data.location.default().directory
      if (directory !== current && directory !== fallback) return
      toast.show({
        title: evt.data.title,
        message: evt.data.message,
        variant: evt.data.variant,
        duration: evt.data.duration,
      })
    }),
  )

  onCleanup(
    event.on("tui.session.select", (evt, { directory }) => {
      if (directory !== (location.current?.directory ?? data.location.default().directory)) return
      route.navigate({
        type: "session",
        sessionID: evt.data.sessionID,
      })
    }),
  )

  onCleanup(
    event.on("session.deleted", (evt) => {
      if (route.data.type === "session" && route.data.sessionID === evt.data.sessionID) {
        const title = active?.id === evt.data.sessionID ? active.title : undefined
        route.navigate({ type: "home" })
        toast.show({
          variant: "info",
          message: title ? `Session "${title}" was deleted` : "The current session was deleted",
        })
      }
    }),
  )

  // Suppress the full-screen overlay for transient startup and event-stream retry states.
  // Initial connection gets a longer grace period; retries surface more quickly.
  const [showReconnecting, setShowReconnecting] = createSignal(false)
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  createEffect(() => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
    const status = client.connection.status()
    if (status === "connected") {
      setShowReconnecting(false)
      return
    }
    reconnectTimer = setTimeout(
      () => {
        reconnectTimer = undefined
        setShowReconnecting(true)
      },
      status === "reconnecting" ? 1000 : 5000,
    ).unref()
  })
  onCleanup(() => {
    if (reconnectTimer) clearTimeout(reconnectTimer)
  })

  return (
    <box
      width={dimensions().width}
      height={dimensions().height}
      flexDirection="column"
      backgroundColor={theme.background.base}
      onMouseDown={(evt) => {
        if (copyOnSelectEnabled()) return
        if (evt.button !== MouseButton.RIGHT) return

        if (!Selection.copy(renderer, toast, clipboard)) return
        evt.preventDefault()
        evt.stopPropagation()
      }}
      onMouseUp={(event) => {
        const url = clickedLink(renderer, event)
        if (url) {
          if (media.openLink(url)) return
          const sessionID = route.data.type === "session" ? route.data.sessionID : undefined
          const directory =
            (sessionID ? data.session.get(sessionID)?.location?.directory : undefined) ?? data.location.default().directory
          return void openLink(url, {
            directory,
            home: paths.home,
            localServer: terminalEnvironment.localServer === true,
            remote: renderer.capabilities?.remote === true,
          }).catch(toast.error)
        }
        if (copyOnSelectEnabled()) Selection.copyOnSelectRelease(event, renderer, toast, clipboard)
      }}
    >
      <box
        flexGrow={1}
        minHeight={0}
        flexDirection="row"
        position="relative"
        onMouseDrag={tabsResize.onMouseDrag}
        onMouseDragEnd={tabsResize.onMouseDragEnd}
        onMouseUp={tabsResize.onMouseUp}
      >
        <Show when={leftSidebarDocked()}>
          <Show
            when={tabsAvailable()}
            fallback={
              <Show when={plugins.ready() ? activeSessionID() : undefined}>
                {(sessionID) => <Sidebar sessionID={sessionID()} width={tabsResize.size()} />}
              </Show>
            }
          >
            <SessionTabs
              orientation="vertical"
              width={tabsResize.size()}
              sessionID={plugins.ready() ? activeSessionID() : undefined}
            />
          </Show>
        </Show>
        <box flexGrow={1} minWidth={0} flexDirection="column">
          <Show when={plugins.ready()}>
            <box flexGrow={1} minHeight={0} flexDirection="column">
              <Show when={topTabsVisible()}>
                <SessionTabs sessionID={activeSessionID()} />
              </Show>
              <Switch>
                <Match when={route.data.type === "home"}>
                  <Home />
                </Match>
                <Match when={route.data.type === "session"}>
                  <Show when={route.data.type === "session" ? route.data.sessionID : undefined} keyed>
                    {(sessionID) => (
                      <SessionFrame
                        sessionID={sessionID}
                        verticalTabsWidth={leftSidebarDocked() ? tabsResize.size() : 0}
                      />
                    )}
                  </Show>
                </Match>
                <Match when={route.data.type === "plugin"}>
                  <PluginRoute
                    fallback={(id, name) => (
                      <PluginRouteMissing id={id} name={name} onHome={() => route.navigate({ type: "home" })} />
                    )}
                  />
                </Match>
              </Switch>
            </box>
            <Slot path="app" />
          </Show>
        </box>
        <Show when={leftSidebarDocked()}>
          <PaneResizeHandle resize={tabsResize} left={tabsResize.size() - 1} />
        </Show>
        <Show when={leftSidebarOverlay()}>
          <box
            position="absolute"
            top={0}
            left={0}
            right={0}
            bottom={0}
            zIndex={20}
            flexDirection="row"
            backgroundColor={RGBA.fromInts(0, 0, 0, 70)}
            onMouseUp={(event) => {
              if (event.x >= overlaySidebarWidth()) setSidebarDrawer(false)
            }}
          >
            <Show
              when={isVerticalLayout() && tabsAvailable()}
              fallback={
                <Show when={plugins.ready() ? activeSessionID() : undefined}>
                  {(sessionID) => <Sidebar sessionID={sessionID()} width={overlaySidebarWidth()} />}
                </Show>
              }
            >
              <SessionTabs
                orientation="vertical"
                width={overlaySidebarWidth()}
                sessionID={plugins.ready() ? activeSessionID() : undefined}
              />
            </Show>
          </box>
        </Show>
      </box>
      <Show when={!startup.skipInitialLoading}>
        <StartupLoading ready={plugins.ready} />
      </Show>
      <Show when={showReconnecting()}>
        <Reconnecting managed={client.restart !== undefined} />
      </Show>
      <MediaHost />
      <Toast />
    </box>
  )
}

// Mi: disk-backed style.toml when enabled === true (CLI / dev fixture), else an in-memory reactive store for tests.
function OptionalStyleProvider(
  props: ParentProps<{
    enabled?: boolean | MemoryStyleOptions
    directory: string
    environment?: Readonly<Record<string, string | undefined>>
  }>,
) {
  return (
    <Show
      when={props.enabled === true}
      fallback={
        <MemoryStyleProvider initial={typeof props.enabled === "object" ? props.enabled : undefined}>
          {props.children}
        </MemoryStyleProvider>
      }
    >
      <StyleProvider directory={props.directory} environment={props.environment}>
        {props.children}
      </StyleProvider>
    </Show>
  )
}
