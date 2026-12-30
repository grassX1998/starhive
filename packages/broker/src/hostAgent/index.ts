export { HostCheckpointStore } from './checkpointStore.js'
export type {
  HostPendingTurnRecord,
  HostRecoveryState,
  HostTurnCheckpoint,
  HostTurnInterruptReason,
} from './checkpointStore.js'
export { TaskConfirmationStore, confirmationIdForChat } from './confirmationStore.js'
export {
  buildDeterministicSpanSummary,
  buildPrunedLlmMessages,
  computeContextBudgets,
  estimateTokens,
  estimateToolsTokens,
  mergeCompressionSpan,
  searchTranscriptHistory,
} from './contextPruner.js'
export {
  extractKeyToolArgs,
  readTranscriptHistory,
  searchTranscriptHistorySnippets,
} from './historyRecall.js'
export type { HistorySearchHit, ReadHistoryEntryView, ReadHistoryResult } from './historyRecall.js'
export { findUncoveredSeqRanges, summarizeSpanWithLlm } from './spanSummarizer.js'
export {
  DEFAULT_IDLE_COMPRESS_AFTER_MS,
  DEFAULT_IDLE_COMPRESS_KEEP_TAIL_ENTRIES,
  DEFAULT_IDLE_COMPRESS_KEEP_TAIL_USER_TURNS,
  DEFAULT_IDLE_COMPRESS_MIN_ENTRIES,
  DEFAULT_IDLE_COMPRESS_MIN_TOKENS,
  HostIdleCompressor,
  selectIdleCompressionRanges,
} from './idleCompression.js'
export type {
  HostIdleCompressionOptions,
  IdleCompressionSelection,
} from './idleCompression.js'
export { HostEventBus, formatEventBatchSummary } from './eventBus.js'
export type { HostControlEvent, HostEventBatch, HostEventBusOptions } from './eventBus.js'
export { HostLlmError, streamHostLlm } from './llmClient.js'
export type { HostLlmErrorOptions, HostLlmFetch } from './llmClient.js'
export {
  MISSING_TOOLS_SENTINEL,
  SENTINEL_PREFIX_BUFFER_MAX_CHARS,
  classifySentinelStreamPrefix,
  createClientRequestId,
  createMissingToolsStreamGuard,
  detectMissingControlToolsDegradation,
  formatToolContractDiagnostic,
  isMissingToolsError,
  logSuspiciousZeroToolColdCacheTurn,
  logToolContractAnomaly,
  matchesMissingToolsSentinel,
  reportMissingControlToolsAndThrow,
  resolveErrorWireFallback,
  responseMetaToDiagnosticFields,
  streamWithToolContractGuard,
} from './toolContractGuard.js'
export type {
  MissingToolsDegradationInput,
  MissingToolsDegradationMatch,
  MissingToolsStreamGuard,
  SentinelStreamPrefixState,
  ToolContractDiagnostic,
} from './toolContractGuard.js'
export {
  DEFAULT_TOOL_CONTRACT_HEALTH_WINDOW_MS,
  ToolContractRouteHealthTracker,
  extractToolContractAnomalyMeta,
  formatHostTurnErrorWithRouteHealth,
  getDefaultToolContractHealthTracker,
  recordHostTurnRetryHealth,
} from './toolContractHealth.js'
export type {
  ToolContractAnomalyMeta,
  ToolContractRouteHealthSnapshot,
  ToolContractRouteKey,
} from './toolContractHealth.js'
export { runHostAgentLoop } from './loop.js'
export type { RunHostAgentLoopOptions } from './loop.js'
export { HostAgentManager } from './manager.js'
export type { HostAgentDrainOptions, HostAgentManagerOptions, HostCronBridge } from './manager.js'
export {
  DEFAULT_HOST_ABORT_GRACE_MS,
  DEFAULT_HOST_STOP_DRAIN_MS,
  MAX_HOST_RECOVERY_AGE_MS,
  MAX_HOST_TURN_RESUME_ATTEMPTS,
  buildExhaustedRecoveryMessage,
  buildRecoveryTailPayload,
  isTurnSeqAlreadyAnswered,
} from './recovery.js'
export {
  attachLiveBoardToPayload,
  buildLayer0SystemPrefix,
  renderLayer2LiveStateBoard,
} from './stateProjection.js'
export {
  DEFAULT_HARD_BUDGET_TOKENS,
  DEFAULT_SOFT_BUDGET_TOKENS,
  HostAgentStore,
  defaultTitleForScope,
  emptyCompressionStats,
  hostDirNameForId,
  hostIdForScope,
  normalizeProjectPath,
} from './store.js'
export type { ArchiveDigestRecord, CompressionSpan, HostAgentMetaRecord } from './store.js'
export { HostTaskBridge } from './taskBridge.js'
export {
  cancelDeviceWorkspaceWarmup,
  deviceWorkspacePathFor,
  ensureDeviceWorkspace,
  scheduleDeviceWorkspaceWarmup,
  writeBasicScaffold,
} from './deviceWorkspace.js'
export {
  extractProjectDisplayName,
  listManagedProjectDetails,
  parseEnvAllowedProjectRoots,
  registerManagedProject,
  resolveAllowedProjectRoots,
  validateRegisterProjectPath,
} from './projectAdmin.js'
export type {
  ManagedProjectDetail,
  RegisterProjectInput,
  RegisterProjectResult,
  ValidateProjectPathOptions,
  ValidateProjectPathResult,
} from './projectAdmin.js'
export {
  deleteSkillSourceAdmin,
  listSkillSourcesAdmin,
  syncSkillSourceAdmin,
  upsertSkillSourceAdmin,
} from './skillSourcesAdmin.js'
export type {
  DeleteSkillSourceResult,
  ListSkillSourcesResult,
  SkillSourceView,
  SkillSourcesAdminDeps,
  UpsertSkillSourceInput,
  UpsertSkillSourceResult,
} from './skillSourcesAdmin.js'
export { buildHostControlTools } from './tools.js'
export type { HostToolsBackend } from './tools.js'
export type {
  HostAgentLoopHooks,
  HostAgentLoopResult,
  HostToolDefinition,
  HostToolExecutionContext,
  HostTurnOrigin,
  LlmMessage,
  LlmStreamRequest,
  LlmStreamResponse,
  LlmToolCall,
  LlmToolDefinition,
  LlmToolResultBlock,
} from './types.js'
