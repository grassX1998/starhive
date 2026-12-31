import type {
  AgentConfigGetResponse,
  AgentConfigImportApplyRequest,
  AgentConfigImportApplyResponse,
  AgentConfigImportScanResponse,
  AgentConfigPutRequest,
  AgentConfigSecretDeleteResponse,
  AgentConfigSecretPutResponse,
  AgentConfigSkillFileUploadRequest,
  AgentConfigSkillFileUploadResponse,
  AgentConfigSkillSourceSyncResponse,
  AgentConfigSyncProviderModelsRequest,
  AgentConfigSyncProviderModelsResponse,
  AgentConfigSystemEngineUpdateResponse,
  AuthPrincipal,
  AutoUpdatePolicyState,
  BotDefinition,
  BotListResponse,
  BotUpsertInput,
  DiscoverNodeProjectsRequest,
  DiscoverNodeProjectsResult,
  IncubateScenarioBotsRequest,
  IncubateScenarioBotsResult,
  OnboardRemoteNodeRequest,
  OnboardRemoteNodeResult,
  RemoteNodeProbeResult,
  SshCredentialSubmitInput,
  SshCredentialTicketResponse,
  SshTargetInput,
  BrokerFeature,
  BrokerReqBody,
  BrokerReqOp,
  BrokerResBody,
  ClientMode,
  DesktopAttachLocalRequest,
  DesktopPairImportBundleRequest,
  DesktopPairStartRequest,
  DesktopStatusResponse,
  DeviceCap,
  DeviceEnginesResponse,
  DeviceLoginChallengeResponse,
  DevicePushTokenDeleteResponse,
  DevicePushTokenPutRequest,
  DevicePushTokenPutResponse,
  DeviceSummary,
  EngineAutoUpdateRunResponse,
  EngineAutoUpdateStatusResponse,
  EngineEnsureResponse,
  EngineInstallPolicy,
  EngineName,
  EnginePolicyUpdateResponse,
  EngineSystemUpdateResponse,
  EngineVersionsCheckResponse,
  EngineVersionsPutRequest,
  EngineVersionsPutResponse,
  GitHubReleasesResponse,
  GitHubSyncRequest,
  GitHubSyncResponse,
  PeerLinkMode,
  Project,
  ReleaseSourceConfig,
  ReleaseSourceUpdateRequest,
  RenameDeviceResponse,
  TailnetPolicyPublishResponse,
  UpdateRecord,
  UsageQueryResponse,
  WebProxyConfigTarget,
  WebProxyConfigTargetsResponse,
  WebProxyTargetDeleteResponse,
  WebProxyTargetUpsertRequest,
  WorkspaceApproveJoinRequest,
  WorkspaceApproveJoinResponse,
  WorkspaceInviteResponse,
  WorkspaceRejectJoinResponse,
  WorkspaceRevokeMemberResponse,
  WorkspaceRole,
  WorkspaceStatusResponse,
} from '@starhive/protocol'

export interface WorkspaceRuntimeInfo {
  workspaceId: string
  deviceId: string
  role: WorkspaceRole
  canWrite: boolean
}

export type OnTailnetPolicyPublished = (
  result: TailnetPolicyPublishResponse,
) => Promise<void> | void

export interface WebLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
  debug?(message: string): void
}

export interface WebSessionResult {
  cookieValue: string
  expiresAt: string
}

/** 已入域设备 Ed25519 挑战-响应校验适配器（由 Broker 注入，保持 web-server 与 workspace 零耦合）。 */
export interface DeviceChallengeVerifier {
  getWorkspaceId(): string | undefined
  getActiveMember(deviceId: string): { role: WorkspaceRole; label: string } | undefined
  verifySignature(input: {
    workspaceId: string
    deviceId: string
    nonce: string
    signature: string
  }): boolean
}

/** 浏览器与客户端登录会话校验接口（支持口令、一次性票据、桌面 IPC 密钥与设备挑战签名）。 */
export interface WebAuthProvider {
  readonly sessionTtlMs: number
  login(token: string): Promise<WebSessionResult | undefined> | WebSessionResult | undefined
  loginWithTicket?(ticket: string): WebSessionResult | undefined
  verifyDesktopSecret?(secret: string): AuthPrincipal | undefined
  verifySessionPrincipal?(cookieValue: string): AuthPrincipal | undefined
  issueDeviceLoginChallenge?(deviceId: string): DeviceLoginChallengeResponse | undefined
  verifyDeviceLoginChallenge?(input: {
    challengeId: string
    deviceId: string
    signature: string
  }): WebSessionResult | undefined
  verifySession(cookieValue: string): boolean
  logout(cookieValue: string): void
}

/** 桌面/移动宿主本地配对向导控制器（仅通过 `desktop-ipc` 会话暴露）。 */
export interface DesktopPairingController {
  getStatus(): DesktopStatusResponse
  startPairing(req: DesktopPairStartRequest): Promise<DesktopStatusResponse>
  cancelPairing(): Promise<DesktopStatusResponse>
  importBundle(req: DesktopPairImportBundleRequest): Promise<DesktopStatusResponse>
  attachLocalBroker?(req: DesktopAttachLocalRequest): Promise<DesktopStatusResponse>
}

export type ClientModeProvider = () => ClientMode | undefined

/**
 * 统一设备通信路由器抽象（取代原 UiHub 对单点 BrokerHub 的硬依赖）：
 * - 本机设备走进程内零拷贝直调（mode = 'local'）；
 * - 远端入域设备走 Tailnet mTLS P2P 直连（mode = 'direct'）；
 * - 未升级老设备可选走过渡期中继（mode = 'relay'）。
 */
export interface PeerRouter {
  readonly selfDeviceId?: string
  isOnline(deviceId: string): boolean
  hasCap(deviceId: string, cap: DeviceCap): boolean
  hasFeature(deviceId: string, feature: BrokerFeature): boolean
  hasEnginesV2(deviceId: string): boolean
  currentGen(deviceId: string): number | undefined
  getSummary(deviceId: string): DeviceSummary | undefined
  listSummaries(): DeviceSummary[]
  getLinkMode(deviceId: string): PeerLinkMode | 'offline'

  request<T extends BrokerReqOp>(
    deviceId: string,
    op: T,
    body: BrokerReqBody<T>,
    timeoutMs?: number,
  ): Promise<BrokerResBody<T>>

  startExec(deviceId: string, execId: string, body: BrokerReqBody<'exec.start'>): Promise<void>
  hasActiveExec(deviceId: string, execId: string): boolean
  sendTerminalFrame(deviceId: string, channel: number, payload: Uint8Array, gen?: number): boolean

  /** 分布式项目聚合与直连写入。 */
  listProjects(): Promise<Project[]>
  addProject(deviceId: string, path: string): Promise<Project>
  deleteProject(deviceId: string, path: string): Promise<void>

  /** 分布式用量聚合查询。 */
  queryUsage?(params: URLSearchParams): Promise<UsageQueryResponse>
}

export interface WebTlsMaterial {
  keyPem: string
  certPem: string
  caPem: string
}

export interface WebTlsPublicInfo {
  caFingerprint: string
  serverPin: string
  caUrl: string
}

/**
 * Zero-Hub 工作区本地权威控制器（注入给 `createMeshWebServer`，消除对中心 Hub 的代理依赖）：
 * - Workspace 成员、角色、入域邀请码、待审批队列与吊销；
 * - AgentConfig 与加密 Secrets（经 Workspace NS2 + WorkspaceBlobStore 同步）；
 * - 直连 GitHub Releases 检查与经 P2P RPC 触发节点自更新。
 */
export interface ZeroHubWebController {
  getWorkspaceStatus(): WorkspaceStatusResponse
  createWorkspaceInvite(ttlMs?: number): WorkspaceInviteResponse | Promise<WorkspaceInviteResponse>
  approveWorkspaceJoin(
    requestId: string,
    body: WorkspaceApproveJoinRequest,
  ): Promise<WorkspaceApproveJoinResponse>
  rejectWorkspaceJoin(requestId: string, reason?: string): Promise<WorkspaceRejectJoinResponse>
  revokeWorkspaceMember(deviceId: string, reason?: string): Promise<WorkspaceRevokeMemberResponse>
  renameDevice?(deviceId: string, name: string | null): Promise<RenameDeviceResponse>
  setDevicePushToken?(
    deviceId: string,
    body: DevicePushTokenPutRequest,
  ): Promise<DevicePushTokenPutResponse>
  deleteDevicePushToken?(deviceId: string): Promise<DevicePushTokenDeleteResponse>

  getAgentConfig?(): AgentConfigGetResponse
  putAgentConfig?(
    body: AgentConfigPutRequest,
  ): Promise<{ ok: true; rev: number; updatedAt: string } | { ok: false; conflict: true; rev: number }>
  putAgentConfigSecret?(secretId: string, value: string): Promise<AgentConfigSecretPutResponse>
  deleteAgentConfigSecret?(secretId: string): Promise<AgentConfigSecretDeleteResponse>
  uploadAgentConfigSkillFile?(
    skillId: string,
    body: AgentConfigSkillFileUploadRequest,
  ): AgentConfigSkillFileUploadResponse
  syncAgentConfigSkillSource?(sourceId: string): Promise<AgentConfigSkillSourceSyncResponse>
  syncAgentConfigProviderModels?(
    body: AgentConfigSyncProviderModelsRequest,
  ): Promise<AgentConfigSyncProviderModelsResponse>
  scanAgentConfigImport?(deviceId: string): Promise<AgentConfigImportScanResponse>
  applyAgentConfigImport?(
    body: AgentConfigImportApplyRequest,
  ): Promise<AgentConfigImportApplyResponse>

  getDeviceEngines?(deviceId: string): DeviceEnginesResponse
  updateDeviceEnginePolicy?(
    deviceId: string,
    policy: EngineInstallPolicy,
  ): Promise<EnginePolicyUpdateResponse>
  ensureDeviceEngine?(deviceId: string, engine: EngineName): Promise<EngineEnsureResponse>
  updateDeviceSystemEngine?(
    deviceId: string,
    engine: EngineName,
  ): Promise<EngineSystemUpdateResponse>
  updateSystemEngineAll?(engine: EngineName): Promise<AgentConfigSystemEngineUpdateResponse>
  checkEngineUpdates?(): Promise<EngineVersionsCheckResponse>
  updateEngineVersions?(body: EngineVersionsPutRequest): Promise<EngineVersionsPutResponse>
  getEngineAutoUpdateStatus?(): EngineAutoUpdateStatusResponse
  runEngineAutoUpdate?(engine?: EngineName): Promise<EngineAutoUpdateRunResponse>

  getGitHubReleases?(): GitHubReleasesResponse
  updateReleaseSource?(patch: ReleaseSourceUpdateRequest): Promise<ReleaseSourceConfig>
  syncGitHubReleases?(req?: GitHubSyncRequest): Promise<GitHubSyncResponse>
  setAutoUpdate?(target: string, enabled: boolean): Promise<AutoUpdatePolicyState>
  listUpdates?(query?: { target?: string; status?: string; limit?: number }): UpdateRecord[]
  createDirectUpdate?(
    target: string,
    version: string,
    options?: { allowDowngrade?: boolean },
  ): Promise<{ update: UpdateRecord }>

  listBots?(): BotListResponse
  getBot?(botId: string): BotDefinition | undefined
  upsertBot?(input: BotUpsertInput): Promise<BotDefinition>
  archiveBot?(botId: string): Promise<BotDefinition>
  setBotDefaultEngine?(botId: string, defaultEngine: EngineName | null): Promise<BotDefinition>

  issueOnboardingSshCredential?(input: SshCredentialSubmitInput): SshCredentialTicketResponse
  probeOnboardingNode?(target: SshTargetInput): Promise<RemoteNodeProbeResult>
  onboardRemoteNode?(req: OnboardRemoteNodeRequest): Promise<OnboardRemoteNodeResult>
  discoverOnboardingProjects?(req: DiscoverNodeProjectsRequest): Promise<DiscoverNodeProjectsResult>
  incubateOnboardingBots?(req: IncubateScenarioBotsRequest): Promise<IncubateScenarioBotsResult>

  listProxyConfigTargets?(): WebProxyConfigTargetsResponse
  upsertProxyConfigTarget?(
    id: string,
    input: WebProxyTargetUpsertRequest,
  ): Promise<WebProxyConfigTarget>
  deleteProxyConfigTarget?(id: string): Promise<WebProxyTargetDeleteResponse>
}
