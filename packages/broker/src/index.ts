export { createBroker } from './bootstrap/createBroker.js'
export type { Broker, CreateBrokerOptions } from './bootstrap/createBroker.js'
export { issueDshBrowserCookie } from './proxy/dshCookieIssuer.js'
export type { IssueDshBrowserCookieInput } from './proxy/dshCookieIssuer.js'
export { BrokerClient, BrokerRequestError, DEFAULT_CHAT_SUPPORTED, DEFAULT_TIMEOUTS, expandHomeCwd, resolveSessionCwd } from './client.js'
export type {
  BrokerChatOptions,
  BrokerClientOptions,
  BrokerClientState,
  ClientTimeouts,
  ReadyInfo,
} from './client.js'
export {
  credentialsPath,
  enrollDevice,
  readCredentials,
  writeCredentials,
  writeEnrollmentState,
} from './enroll.js'
export type { Credentials, EnrollOptions } from './enroll.js'
export { gatewayRequest, downloadToFile } from './http.js'
export type { GatewayHttpOptions, GatewayHttpResponse, DownloadOptions } from './http.js'
export { createExecManager } from './exec.js'
export type {
  ExecEventSink,
  ExecManager,
  ExecManagerOptions,
  StartExecInput,
} from './exec.js'
export { createConsoleLogger, silentLogger } from './log.js'
export type { Logger } from './log.js'
export { collectMetrics } from './metrics.js'
export type { MetricsOptions } from './metrics.js'
export {
  createTerminalManager,
  TerminalChannelBusyError,
  TerminalSessionGoneError,
} from './terminal.js'
export type {
  OpenTerminalInput,
  TerminalManager,
  TerminalManagerOptions,
  TerminalSink,
} from './terminal.js'
export {
  createTmuxManager,
  splitCommand,
  TmuxOperationError,
  TmuxServerUnavailableError,
  TmuxSessionExitedError,
  TmuxSessionNotFoundError,
} from './tmux.js'
export type {
  CreateSessionInput,
  TmuxCommands,
  TmuxManager,
  TmuxManagerOptions,
} from './tmux.js'
export { createAgyAdapter, createEngineAdapter } from './chat/adapters/index.js'
export { AGY_SLASH_ESCAPE, escapeLeadingSlash } from './chat/adapters/agy.js'
export type {
  AcpMcpServer,
  AdapterEvent,
  EngineAdapter,
  EngineRuntime,
  EngineRuntimePin,
  EngineStartOptions,
} from './chat/contracts.js'
export { detectTools } from './tools.js'
export type { DetectToolsOptions } from './tools.js'
export { gatewayCaPath, isSecureGatewayUrl, loadGatewayCa, strictTlsOptions } from './tls.js'
export type { GatewayCaOptions } from './tls.js'
export { addTrustKey, addTrustKeyFile, readTrustKeys, trustPath } from './trust.js'
export type { AddTrustKeyResult } from './trust.js'
export {
  loadPendingUpdateReceipt,
  markUpdateReceiptReported,
  receiptFromTxn,
  reportedPath,
} from './update-receipt.js'
export type { PendingUpdateReceipt } from './update-receipt.js'
export {
  DEFAULT_UPDATER_TIMEOUTS,
  UPDATE_GUARD_REASON_PREFIXES,
  UpdateGuardError,
  UpdateInProgressError,
  UpdateInvalidError,
  UpdateStepError,
  createUpdater,
} from './updater.js'
export type {
  StartUpdateInput,
  StartUpdateResult,
  UpdateGuardReason,
  Updater,
  UpdaterOptions,
  UpdaterSink,
  UpdaterSwitchGuard,
  UpdaterTimeouts,
} from './updater.js'
export { brokerArtifactUrls, brokerUrl, enrollUrl, normalizeGatewayUrl } from './url.js'
export type { BrokerArtifactUrls } from './url.js'
export { getBrokerVersion } from './version.js'
export {
  LocalProjectsStore,
  normalizeLocalProjectPath,
} from './mesh/localProjects.js'
export { LocalUsageStore } from './mesh/localUsage.js'
export { extractDeviceIdFromCert, type DeviceTlsMaterial } from './shared/tlsMaterial.js'
export {
  UNTRUSTED_DATA_NOTICE,
  fenceUntrustedContent,
  sanitizeUntrustedText,
  type SanitizeUntrustedOptions,
  type UntrustedFenceOptions,
  type UntrustedSourceKind,
} from './shared/untrustedFence.js'
export {
  DEFAULT_SPEC_LOOP_DELIVERY_MODE,
  DEFAULT_SPEC_LOOP_LOCK_TTL_MS,
  FreshContextSpecLoopEngine,
  SpecLoopSingleFlightLock,
  buildSpecLoopLockKey,
  consolidateSpecPlan,
  dedupeSpecWorkItems,
  resolveSpecLoopDeliveryMode,
  type InFlightTaskSnapshot,
  type ProjectSpecLoopPolicy,
  type ResolvedSpecLoopDeliveryMode,
  type SpecLoopDeliveryMode,
  type SpecLoopEngineDeps,
  type SpecLoopLockSnapshot,
  type SpecLoopPhase,
  type SpecLoopRunRequest,
  type SpecLoopRunResult,
  type SpecWorkItem,
} from './flow/index.js'
export { DeviceRuntime, PeerSession } from './mesh/peerSession.js'
export type {
  DeviceRuntimeDeps,
  PeerSessionOptions,
  PeerSessionSink,
  WebConfigController,
} from './mesh/peerSession.js'
export { PeerServer } from './mesh/peerServer.js'
export type { PeerListenResult, PeerServerOptions } from './mesh/peerServer.js'
export { MtlsPeerPool } from './mesh/peerPool.js'
export type { MtlsPeerPoolOptions, PeerPoolCallbacks } from './mesh/peerPool.js'
export { MeshPeerRouter } from './mesh/peerRouter.js'
export type { MeshPeerRouterOptions } from './mesh/peerRouter.js'
export { LocalWebService } from './mesh/localWeb.js'
export type { LocalWebServiceOptions } from './mesh/localWeb.js'
export {
  BotInstanceStore,
  BotManager,
  WorkspaceBotRegistryService,
  type BotDispatchTaskInput,
  type BotInstanceMeta,
  type BotManagerDeps,
  type ListBotsOptions,
} from './bot/index.js'
export {
  LocalControlServer,
  controlSocketPath,
  sendControlCommand,
} from './mesh/controlSocket.js'
export type {
  ControlAction,
  ControlHandler,
  ControlRequest,
  ControlResponse,
} from './mesh/controlSocket.js'
export {
  EngineError,
  createEngineManager,
  createSystemEngineProbe,
  isExecutable,
} from './engines/index.js'
export type {
  SystemEngineProbe,
  SystemEngineProbeOptions,
  SystemProbeResult,
  EngineManager,
  EngineManagerOptions,
  EngineStatusListener,
} from './engines/index.js'
export {
  AgentConfigError,
  BlobError,
  WORKSPACE_AGENT_CONFIG_KEY,
  WorkspaceAgentConfigService,
  buildAcpMcpServers,
  buildEngineEnv,
  collectBlobRefs,
  createAgentConfigManager,
  emptyWorkspaceAgentConfig,
  fetchBlob,
  fetchBlobs,
  parseFrontmatter,
  parseToml,
  renderEngine,
  renderSystemInstructions,
  safeName,
  scanLocalConfigs,
  secretEnvName,
  uniqueSafeNames,
} from './agentConfig/index.js'
export type {
  AgentConfigManager,
  AgentConfigManagerOptions,
  BlobChunk,
  BlobGetter,
  BlobRef,
  RenderContext,
  RenderedEngine,
  RenderedFile,
  ScanOptions,
  ScanResult,
  SecretValueLookup,
  WorkspaceAgentConfigServiceOptions,
} from './agentConfig/index.js'
export * from './workspace/index.js'
export * from './tailnet/index.js'
export * from './releases/index.js'
