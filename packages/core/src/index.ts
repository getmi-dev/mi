export { HostClient, HostError, type HostClientOptions, type HostConnection } from "./client"
export { TRANSCRIPT_EVENTS, eventSessionId } from "./protocol"
export type { CoreEvent } from "./diff"
export type { HostEvent, HarnessEntry, CreateInput } from "./core"
export type { Agent, CommandInfo, CommandSource, SkillOrigin, HarnessStatus, ModelInfo, UsageWindow, NativeSession } from "./driver"
export { miDirs, resolveConfigFile, type Dirs } from "./dirs"
export { parsePatch } from "./patch"
export { MODES, modeOf, type Mode } from "./permissions"
export type { SessionView } from "./view"
export type { Stats, StatsFormat } from "./stats"
export type { ImproveProposal, ImproveReport, ImproveScope, ImproveFormat } from "./improve"
export type { Method, Params, Result } from "./methods"
export {
  TrustStore,
  canonicalProject,
  fingerprintProjectCode,
  type ProjectTrustStatus,
  type TrustChange,
  type TrustEntry,
} from "./trust"
export {
  SecretVault,
  SECRET_SCOPES,
  isValidSecretName,
  scrubValues,
  type SecretInput,
  type SecretKind,
  type SecretMetadata,
  type SecretRecord,
  type SecretReply,
  type SecretRequestPayload,
  type SecretScope,
} from "./secrets"
export {
  parseSudoPromptMode,
  type SudoExecInput,
  type SudoPromptMode,
  type SudoReply,
  type SudoRequestPayload,
  type SudoSource,
} from "./sudo"
export {
  BUILTIN_INSTRUCTION_HARNESSES,
  InstructionsArgumentError,
  adoptInstructions,
  formatInstructionsStatus,
  formatStateLabel,
  inspectInstructions,
  parseInstructionsConfig,
  readInstructionsConfigFile,
  refreshManagedInstructions,
  renderCombinedInstructions,
  resolveGeneratedInstructionsDir,
  resolveSidecarPath,
  resolveSourceInstructionsPath,
  shortenHome,
  syncInstructions,
  unlinkInstructions,
  type AdoptInstructionsOptions,
  type BuiltinInstructionHarness,
  type InstructionAdoptResult,
  type InstructionConfigEntry,
  type InstructionLinkMode,
  type InstructionSyncAction,
  type InstructionSyncResult,
  type InstructionTargetState,
  type InstructionTargetStatus,
  type InstructionsConfig,
  type InstructionsOptions,
  type InstructionsStatusReport,
  type SyncActionKind,
  type SyncInstructionsOptions,
  type UnlinkInstructionsOptions,
} from "./instructions"
export {
  PluginManager,
  type MiHookHandler,
  type MiHookName,
  type MiHookPayloads,
  type MiHostPlugin,
  type MiPluginApi,
  type MiPluginManifest,
  type MiRpcHandler,
  type MiToolAnnotations,
  type MiToolContext,
  type MiToolDefinition,
  type PluginInventory,
  type PluginScope,
  type PluginSummary,
  type PluginUiRequest,
} from "./plugins"
