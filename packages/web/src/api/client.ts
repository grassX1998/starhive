import type {
  AccountAdoptLocalRequest,
  AccountAdoptLocalResponse,
  AccountDeleteResponse,
  AccountLoginCancelRequest,
  AccountLoginCancelResponse,
  AccountLoginPollRequest,
  AccountLoginPollResponse,
  AccountLoginStartRequest,
  AccountLoginStartResponse,
  AccountLoginSubmitRequest,
  AccountLoginSubmitResponse,
  AccountPatchRequest,
  AccountPatchResponse,
  AccountRefreshQuotaResponse,
  AccountsListResponse,
  AgentConfigGetResponse,
  AgentConfigImportApplyRequest,
  AgentConfigImportApplyResponse,
  AgentConfigImportScanRequest,
  AgentConfigImportScanResponse,
  AgentConfigModelTestRequest,
  AgentConfigModelTestResponse,
  AgentConfigPutRequest,
  AgentConfigPutResponse,
  AgentConfigSecretDeleteResponse,
  AgentConfigSecretPutResponse,
  AgentConfigSkillFileUploadRequest,
  AgentConfigSkillFileUploadResponse,
  AgentConfigSkillSourceSyncResponse,
  AgentConfigSyncProviderModelsRequest,
  AgentConfigSyncProviderModelsResponse,
  AgentConfigSystemEngineUpdateRequest,
  AgentConfigSystemEngineUpdateResponse,
  ArtifactInfo,
  AutoUpdateSetResponse,
  DesktopAttachLocalRequest,
  DesktopPairImportBundleRequest,
  DesktopPairStartRequest,
  DesktopStatusResponse,
  DeviceEngineLoginCancelResponse,
  DeviceEngineLoginPollResponse,
  DeviceEngineLoginStartRequest,
  DeviceEngineLoginStartResponse,
  DeviceEngineLoginSubmitRequest,
  DeviceEngineLoginSubmitResponse,
  DeviceEnginesProbeAuthResponse,
  DeviceEnginesResponse,
  DeviceSummary,
  EngineAutoUpdateRunRequest,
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
  ExecRequest,
  GitHubReleasesResponse,
  GitHubSyncRequest,
  GitHubSyncResponse,
  LoginResponse,
  NodeWebConfigResponse,
  NodeWebConfigSetBody,
  Project,
  ReleaseSourceUpdateRequest,
  ReleaseSourceUpdateResponse,
  RenameDeviceResponse,
  SessionInfo,
  SessionKind,
  TailnetPolicyModel,
  TailnetPolicyPublishRequest,
  TailnetPolicyPublishResponse,
  TailnetPolicyRollbackRequest,
  TailnetPolicySimulateRequest,
  TailnetPolicySimulateResponse,
  TailnetPolicyStateResponse,
  TailnetPolicyValidateResponse,
  UpdateRecord,
  UsageAuthMode,
  UsageQueryResponse,
  UsageRange,
  WorkspaceApproveJoinRequest,
  WorkspaceApproveJoinResponse,
  WorkspaceInviteResponse,
  WorkspaceRejectJoinResponse,
  WorkspaceRevokeMemberResponse,
  WorkspaceStatusResponse,
} from '@starhive/protocol'

import { AgentConfigApi } from './agentConfig'
import { BotsApi } from './bots'
import { DevicesApi } from './devices'
import { ProjectsApi, type ProjectListResult } from './projects'
import { ApiError, ApiTransport, isApiError, type ApiClientOptions } from './transport'
import type { GatewayInfoResponse } from './types'
import { WorkspaceApi } from './workspace'

export { ApiError, isApiError, type ApiClientOptions, type ProjectListResult }

/** REST API 门面：聚合各领域子客户端，共享统一传输与 401 处理。 */
export class ApiClient {
  private readonly transport: ApiTransport
  readonly projects: ProjectsApi
  readonly devices: DevicesApi
  readonly agentConfig: AgentConfigApi
  readonly workspace: WorkspaceApi
  readonly bots: BotsApi

  constructor(options: ApiClientOptions = {}) {
    this.transport = new ApiTransport(options)
    this.projects = new ProjectsApi(this.transport.request)
    this.devices = new DevicesApi(this.transport.request)
    this.agentConfig = new AgentConfigApi(this.transport.request)
    this.workspace = new WorkspaceApi(this.transport.request)
    this.bots = new BotsApi(this.transport.request)
  }

  setUnauthorizedHandler(handler: (() => void) | undefined): void {
    this.transport.setUnauthorizedHandler(handler)
  }

  // Projects
  listProjects(): Promise<ProjectListResult> {
    return this.projects.listProjects()
  }
  addProject(deviceId: string, path: string): Promise<Project> {
    return this.projects.addProject(deviceId, path)
  }
  removeProject(deviceId: string, path: string): Promise<void> {
    return this.projects.removeProject(deviceId, path)
  }

  // Auth / Devices / Sessions / Updates
  login(token: string): Promise<LoginResponse> {
    return this.devices.login(token)
  }
  loginWithTicket(ticket: string): Promise<LoginResponse> {
    return this.devices.loginWithTicket(ticket)
  }
  getNodeWebConfig(deviceId: string): Promise<NodeWebConfigResponse> {
    return this.devices.getNodeWebConfig(deviceId)
  }
  setNodeWebConfig(deviceId: string, patch: NodeWebConfigSetBody): Promise<NodeWebConfigResponse> {
    return this.devices.setNodeWebConfig(deviceId, patch)
  }
  logout(): Promise<{ ok: true }> {
    return this.devices.logout()
  }
  getDevices(): Promise<{ devices: DeviceSummary[] }> {
    return this.devices.getDevices()
  }
  removeDevice(deviceId: string): Promise<{ removed: true }> {
    return this.devices.removeDevice(deviceId)
  }
  renameDevice(deviceId: string, name: string | null): Promise<RenameDeviceResponse> {
    return this.devices.renameDevice(deviceId, name)
  }
  listSessions(deviceId: string): Promise<{ sessions: SessionInfo[] }> {
    return this.devices.listSessions(deviceId)
  }
  createSession(
    deviceId: string,
    body: { kind: SessionKind; cwd: string; name?: string },
  ): Promise<{ session: SessionInfo }> {
    return this.devices.createSession(deviceId, body)
  }
  killSession(deviceId: string, name: string): Promise<{ ok: true }> {
    return this.devices.killSession(deviceId, name)
  }
  exec(deviceId: string, body: ExecRequest): Promise<{ execId: string }> {
    return this.devices.exec(deviceId, body)
  }
  killExec(deviceId: string, execId: string): Promise<{ ok: true }> {
    return this.devices.killExec(deviceId, execId)
  }
  getGatewayInfo(): Promise<GatewayInfoResponse | undefined> {
    return this.devices.getGatewayInfo()
  }
  listUpdates(query?: { target?: string; status?: string; limit?: number }): Promise<{
    updates: UpdateRecord[]
  }> {
    return this.devices.listUpdates(query)
  }
  createUpdate(target: string, version: string): Promise<{ update: UpdateRecord }> {
    return this.devices.createUpdate(target, version)
  }
  listArtifacts(): Promise<{ artifacts: ArtifactInfo[] }> {
    return this.devices.listArtifacts()
  }
  getGitHubReleases(): Promise<GitHubReleasesResponse | undefined> {
    return this.devices.getGitHubReleases()
  }
  updateReleaseSource(body: ReleaseSourceUpdateRequest): Promise<ReleaseSourceUpdateResponse> {
    return this.devices.updateReleaseSource(body)
  }
  syncGitHubReleases(body?: GitHubSyncRequest): Promise<GitHubSyncResponse> {
    return this.devices.syncGitHubReleases(body)
  }
  setAutoUpdate(target: string, enabled: boolean): Promise<AutoUpdateSetResponse> {
    return this.devices.setAutoUpdate(target, enabled)
  }

  // Agent Config / Engines / Usage
  getAgentConfig(): Promise<AgentConfigGetResponse> {
    return this.agentConfig.getAgentConfig()
  }
  putAgentConfig(body: AgentConfigPutRequest): Promise<AgentConfigPutResponse> {
    return this.agentConfig.putAgentConfig(body)
  }
  putAgentConfigSecret(secretId: string, value: string): Promise<AgentConfigSecretPutResponse> {
    return this.agentConfig.putAgentConfigSecret(secretId, value)
  }
  deleteAgentConfigSecret(secretId: string): Promise<AgentConfigSecretDeleteResponse> {
    return this.agentConfig.deleteAgentConfigSecret(secretId)
  }
  uploadAgentConfigSkillFile(
    skillId: string,
    body: AgentConfigSkillFileUploadRequest,
  ): Promise<AgentConfigSkillFileUploadResponse> {
    return this.agentConfig.uploadAgentConfigSkillFile(skillId, body)
  }
  syncAgentConfigSkillSource(sourceId: string): Promise<AgentConfigSkillSourceSyncResponse> {
    return this.agentConfig.syncAgentConfigSkillSource(sourceId)
  }
  testAgentConfigModel(body?: AgentConfigModelTestRequest): Promise<AgentConfigModelTestResponse> {
    return this.agentConfig.testAgentConfigModel(body)
  }
  syncAgentConfigProviderModels(
    body?: AgentConfigSyncProviderModelsRequest,
  ): Promise<AgentConfigSyncProviderModelsResponse> {
    return this.agentConfig.syncAgentConfigProviderModels(body)
  }
  scanAgentConfigImport(
    body: AgentConfigImportScanRequest,
  ): Promise<AgentConfigImportScanResponse> {
    return this.agentConfig.scanAgentConfigImport(body)
  }
  applyAgentConfigImport(
    body: AgentConfigImportApplyRequest,
  ): Promise<AgentConfigImportApplyResponse> {
    return this.agentConfig.applyAgentConfigImport(body)
  }
  getDeviceEngines(deviceId: string): Promise<DeviceEnginesResponse> {
    return this.agentConfig.getDeviceEngines(deviceId)
  }
  updateDeviceEnginePolicy(
    deviceId: string,
    policy: EngineInstallPolicy,
  ): Promise<EnginePolicyUpdateResponse> {
    return this.agentConfig.updateDeviceEnginePolicy(deviceId, policy)
  }
  ensureDeviceEngine(deviceId: string, engine: EngineName): Promise<EngineEnsureResponse> {
    return this.agentConfig.ensureDeviceEngine(deviceId, engine)
  }
  updateDeviceSystemEngine(
    deviceId: string,
    engine: EngineName,
  ): Promise<EngineSystemUpdateResponse> {
    return this.agentConfig.updateDeviceSystemEngine(deviceId, engine)
  }
  updateSystemEngineAll(
    body: AgentConfigSystemEngineUpdateRequest,
  ): Promise<AgentConfigSystemEngineUpdateResponse> {
    return this.agentConfig.updateSystemEngineAll(body)
  }
  checkEngineUpdates(): Promise<EngineVersionsCheckResponse> {
    return this.agentConfig.checkEngineUpdates()
  }
  updateEngineVersions(body: EngineVersionsPutRequest): Promise<EngineVersionsPutResponse> {
    return this.agentConfig.updateEngineVersions(body)
  }
  getEngineAutoUpdateStatus(): Promise<EngineAutoUpdateStatusResponse> {
    return this.agentConfig.getEngineAutoUpdateStatus()
  }
  runEngineAutoUpdate(body?: EngineAutoUpdateRunRequest): Promise<EngineAutoUpdateRunResponse> {
    return this.agentConfig.runEngineAutoUpdate(body)
  }
  probeDeviceEngineAuth(deviceId: string): Promise<DeviceEnginesProbeAuthResponse> {
    return this.agentConfig.probeDeviceEngineAuth(deviceId)
  }
  startDeviceEngineLogin(
    deviceId: string,
    engine: EngineName,
    body?: DeviceEngineLoginStartRequest,
  ): Promise<DeviceEngineLoginStartResponse> {
    return this.agentConfig.startDeviceEngineLogin(deviceId, engine, body)
  }
  pollDeviceEngineLogin(deviceId: string, sessionId: string): Promise<DeviceEngineLoginPollResponse> {
    return this.agentConfig.pollDeviceEngineLogin(deviceId, sessionId)
  }
  submitDeviceEngineLogin(
    deviceId: string,
    sessionId: string,
    body: DeviceEngineLoginSubmitRequest,
  ): Promise<DeviceEngineLoginSubmitResponse> {
    return this.agentConfig.submitDeviceEngineLogin(deviceId, sessionId, body)
  }
  cancelDeviceEngineLogin(
    deviceId: string,
    sessionId: string,
  ): Promise<DeviceEngineLoginCancelResponse> {
    return this.agentConfig.cancelDeviceEngineLogin(deviceId, sessionId)
  }
  listAccounts(): Promise<AccountsListResponse> {
    return this.agentConfig.listAccounts()
  }
  startAccountLogin(body: AccountLoginStartRequest): Promise<AccountLoginStartResponse> {
    return this.agentConfig.startAccountLogin(body)
  }
  pollAccountLogin(body: AccountLoginPollRequest): Promise<AccountLoginPollResponse> {
    return this.agentConfig.pollAccountLogin(body)
  }
  submitAccountLogin(body: AccountLoginSubmitRequest): Promise<AccountLoginSubmitResponse> {
    return this.agentConfig.submitAccountLogin(body)
  }
  cancelAccountLogin(body: AccountLoginCancelRequest): Promise<AccountLoginCancelResponse> {
    return this.agentConfig.cancelAccountLogin(body)
  }
  adoptLocalAccount(body: AccountAdoptLocalRequest): Promise<AccountAdoptLocalResponse> {
    return this.agentConfig.adoptLocalAccount(body)
  }
  updateAccount(accountId: string, body: AccountPatchRequest): Promise<AccountPatchResponse> {
    return this.agentConfig.updateAccount(accountId, body)
  }
  deleteAccount(accountId: string): Promise<AccountDeleteResponse> {
    return this.agentConfig.deleteAccount(accountId)
  }
  refreshAccountQuota(accountId: string): Promise<AccountRefreshQuotaResponse> {
    return this.agentConfig.refreshAccountQuota(accountId)
  }
  getUsage(query?: {
    range?: UsageRange
    deviceId?: string
    projectPath?: string
    engine?: EngineName
    authMode?: UsageAuthMode
  }): Promise<UsageQueryResponse> {
    return this.agentConfig.getUsage(query)
  }

  // Tailnet Policy & Zero-Hub Workspace
  getTailnetPolicy(): Promise<TailnetPolicyStateResponse> {
    return this.workspace.getTailnetPolicy()
  }
  validateTailnetPolicy(model: TailnetPolicyModel): Promise<TailnetPolicyValidateResponse> {
    return this.workspace.validateTailnetPolicy(model)
  }
  publishTailnetPolicy(body: TailnetPolicyPublishRequest): Promise<TailnetPolicyPublishResponse> {
    return this.workspace.publishTailnetPolicy(body)
  }
  rollbackTailnetPolicy(body: TailnetPolicyRollbackRequest): Promise<TailnetPolicyPublishResponse> {
    return this.workspace.rollbackTailnetPolicy(body)
  }
  simulateTailnetPolicy(body: TailnetPolicySimulateRequest): Promise<TailnetPolicySimulateResponse> {
    return this.workspace.simulateTailnetPolicy(body)
  }
  getWorkspaceStatus(): Promise<WorkspaceStatusResponse> {
    return this.workspace.getWorkspaceStatus()
  }
  createWorkspaceInvite(ttlMs?: number): Promise<WorkspaceInviteResponse> {
    return this.workspace.createWorkspaceInvite(ttlMs)
  }
  approveWorkspaceJoin(
    requestId: string,
    body: WorkspaceApproveJoinRequest,
  ): Promise<WorkspaceApproveJoinResponse> {
    return this.workspace.approveWorkspaceJoin(requestId, body)
  }
  rejectWorkspaceJoin(requestId: string, reason?: string): Promise<WorkspaceRejectJoinResponse> {
    return this.workspace.rejectWorkspaceJoin(requestId, reason)
  }
  revokeWorkspaceMember(
    deviceId: string,
    reason?: string,
  ): Promise<WorkspaceRevokeMemberResponse> {
    return this.workspace.revokeWorkspaceMember(deviceId, reason)
  }
  getDesktopStatus(): Promise<DesktopStatusResponse> {
    return this.workspace.getDesktopStatus()
  }
  startDesktopPairing(body: DesktopPairStartRequest): Promise<DesktopStatusResponse> {
    return this.workspace.startDesktopPairing(body)
  }
  cancelDesktopPairing(): Promise<DesktopStatusResponse> {
    return this.workspace.cancelDesktopPairing()
  }
  importDesktopBundle(body: DesktopPairImportBundleRequest): Promise<DesktopStatusResponse> {
    return this.workspace.importDesktopBundle(body)
  }
  attachDesktopLocalBroker(body?: DesktopAttachLocalRequest): Promise<DesktopStatusResponse> {
    return this.workspace.attachDesktopLocalBroker(body)
  }
}
