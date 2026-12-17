export {
  assertMemoryAccess,
  formatMemoryUri,
  isValidMemorySlug,
  listAccessibleManagedProjects,
  memoryRootDir,
  normalizeMemoryProjectPath,
  parseMemoryUri,
  projectMemoryHash,
  resolveMemoryScopeDir,
  resolveScopeRefForActor,
  safeBotMemoryDirName,
  sanitizeMemorySlug,
  type MemoryActor,
  type MemoryScopeRef,
  type ParsedMemoryUri,
} from './paths.js'
export {
  parseTopicDocument,
  serializeTopicDocument,
  type SerializeTopicInput,
} from './frontmatter.js'
export {
  buildLayer0MemoryProjection,
  renderProjectDirectoryLines,
  renderScopeIndexMd,
  sortTopicsDeterministically,
  type ProjectMemoryOverview,
} from './indexRenderer.js'
export {
  HierarchicalMemoryStore,
  type AppendInboxNoteInput,
  type ForgetMemoryResult,
  type UpsertMemoryTopicInput,
} from './store.js'
export {
  mergeDeduplicatedLines,
  migrateLegacyMemoryOnce,
  type LegacyMemoryMigrationReport,
} from './migration.js'
export {
  isTaintedInboxEntry,
  isTaintedText,
  isTaintedTranscriptEntry,
  sanitizeMemoryText,
} from './sanitize.js'
export {
  appendDreamLog,
  listTrashedTopics,
  purgeExpiredInbox,
  purgeExpiredTrash,
  readDreamLog,
  readDreamWatermark,
  restoreTopicFromTrash,
  writeDreamWatermark,
  type TrashedTopicInfo,
} from './dreamState.js'
export {
  computeTopicRetentionScore,
  enforceTopicBodyBudget,
  isTopicTtlExpired,
  needsScopeBudgetMaintenance,
  rankScopeTopics,
  runScopeDecayGovernance,
  type DecayGovernanceResult,
  type ScoredMemoryTopic,
} from './decay.js'
export {
  DEFAULT_DREAM_EXPLICIT_COOLDOWN_MS,
  DEFAULT_DREAM_IDLE_EXPLICIT_MS,
  DEFAULT_DREAM_IDLE_PERIODIC_MS,
  DEFAULT_DREAM_MAINTENANCE_INTERVAL_MS,
  DEFAULT_DREAM_MIN_NEW_INTERACTIONS,
  DEFAULT_DREAM_PERIODIC_INTERVAL_MS,
  DEFAULT_DREAM_SILENT_EVENT_THRESHOLD,
  DEFAULT_DREAM_SILENT_WINDOW_MS,
  DEFAULT_DREAM_STARTUP_RECONCILE_DELAY_MS,
  computeDreamBackoffMs,
  evaluateDreamGate,
  type DreamGateDecision,
  type DreamGateInput,
  type DreamGateThresholds,
} from './dreamGate.js'
export {
  DREAM_SYSTEM_PROMPT,
  MAX_DREAM_INGEST_CHARS,
  MAX_DREAM_RELATED_TOPICS,
  buildDreamIngestClues,
  buildDreamUserPrompt,
  parseDreamPatchResponse,
  type DreamArchiveDigestInput,
  type DreamCompressionSpanInput,
  type DreamPromptScopeSnapshot,
} from './dreamPrompt.js'
export {
  MemoryDreamEngine,
  type DreamLlmCaller,
  type DreamLlmCallResult,
  type DreamRunInput,
  type DreamRunResult,
} from './dreamEngine.js'
export {
  clearMemoryScopeForOps,
  deleteMemoryTopicForOps,
  inspectMemoryScopes,
  readMemoryTopicForOps,
} from './ops.js'
