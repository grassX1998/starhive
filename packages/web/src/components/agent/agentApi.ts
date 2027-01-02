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
  DeviceEngineLoginCancelResponse,
  DeviceEngineLoginPollResponse,
  DeviceEngineLoginStartRequest,
  DeviceEngineLoginStartResponse,
  DeviceEngineLoginSubmitRequest,
  DeviceEngineLoginSubmitResponse,
  DeviceEnginesProbeAuthResponse,
  DeviceEnginesResponse,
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
  UsageAuthMode,
  UsageQueryResponse,
  UsageRange,
  WorkspaceStatusResponse,
} from '@starhive/protocol'

/**
 * Agent 配置视图只依赖这些 REST 能力；ApiClient 结构上满足它，组件测试可传替身。
 */
export interface UsageQuery {
  range?: UsageRange
  deviceId?: string
  projectPath?: string
  engine?: EngineName
  authMode?: UsageAuthMode
}

export interface AgentConfigApi {
  getAgentConfig(): Promise<AgentConfigGetResponse>
  putAgentConfig(body: AgentConfigPutRequest): Promise<AgentConfigPutResponse>
  putAgentConfigSecret(secretId: string, value: string): Promise<AgentConfigSecretPutResponse>
  deleteAgentConfigSecret(secretId: string): Promise<AgentConfigSecretDeleteResponse>
  uploadAgentConfigSkillFile(
    skillId: string,
    body: AgentConfigSkillFileUploadRequest,
  ): Promise<AgentConfigSkillFileUploadResponse>
  syncAgentConfigSkillSource?(sourceId: string): Promise<AgentConfigSkillSourceSyncResponse>
  testAgentConfigModel(body?: AgentConfigModelTestRequest): Promise<AgentConfigModelTestResponse>
  syncAgentConfigProviderModels(
    body?: AgentConfigSyncProviderModelsRequest,
  ): Promise<AgentConfigSyncProviderModelsResponse>
  scanAgentConfigImport(body: AgentConfigImportScanRequest): Promise<AgentConfigImportScanResponse>
  applyAgentConfigImport(body: AgentConfigImportApplyRequest): Promise<AgentConfigImportApplyResponse>
  getDeviceEngines(deviceId: string): Promise<DeviceEnginesResponse>
  updateDeviceEnginePolicy(
    deviceId: string,
    policy: EngineInstallPolicy,
  ): Promise<EnginePolicyUpdateResponse>
  ensureDeviceEngine(deviceId: string, engine: EngineName): Promise<EngineEnsureResponse>
  updateDeviceSystemEngine(
    deviceId: string,
    engine: EngineName,
  ): Promise<EngineSystemUpdateResponse>
  updateSystemEngineAll(
    body: AgentConfigSystemEngineUpdateRequest,
  ): Promise<AgentConfigSystemEngineUpdateResponse>
  checkEngineUpdates(): Promise<EngineVersionsCheckResponse>
  updateEngineVersions(body: EngineVersionsPutRequest): Promise<EngineVersionsPutResponse>
  getEngineAutoUpdateStatus?(): Promise<EngineAutoUpdateStatusResponse>
  runEngineAutoUpdate?(body?: EngineAutoUpdateRunRequest): Promise<EngineAutoUpdateRunResponse>
  probeDeviceEngineAuth(deviceId: string): Promise<DeviceEnginesProbeAuthResponse>
  startDeviceEngineLogin?(
    deviceId: string,
    engine: EngineName,
    body?: DeviceEngineLoginStartRequest,
  ): Promise<DeviceEngineLoginStartResponse>
  pollDeviceEngineLogin?(
    deviceId: string,
    sessionId: string,
  ): Promise<DeviceEngineLoginPollResponse>
  submitDeviceEngineLogin?(
    deviceId: string,
    sessionId: string,
    body: DeviceEngineLoginSubmitRequest,
  ): Promise<DeviceEngineLoginSubmitResponse>
  cancelDeviceEngineLogin?(
    deviceId: string,
    sessionId: string,
  ): Promise<DeviceEngineLoginCancelResponse>
  listAccounts?(): Promise<AccountsListResponse>
  startAccountLogin?(body: AccountLoginStartRequest): Promise<AccountLoginStartResponse>
  pollAccountLogin?(body: AccountLoginPollRequest): Promise<AccountLoginPollResponse>
  submitAccountLogin?(body: AccountLoginSubmitRequest): Promise<AccountLoginSubmitResponse>
  cancelAccountLogin?(body: AccountLoginCancelRequest): Promise<AccountLoginCancelResponse>
  adoptLocalAccount?(body: AccountAdoptLocalRequest): Promise<AccountAdoptLocalResponse>
  updateAccount?(accountId: string, body: AccountPatchRequest): Promise<AccountPatchResponse>
  deleteAccount?(accountId: string): Promise<AccountDeleteResponse>
  refreshAccountQuota?(accountId: string): Promise<AccountRefreshQuotaResponse>
  getUsage(query?: UsageQuery): Promise<UsageQueryResponse>
  getWorkspaceStatus?(): Promise<WorkspaceStatusResponse>
}
