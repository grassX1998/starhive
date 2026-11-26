import type {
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
  AgentConfigSyncProviderModelsRequest,
  AgentConfigSyncProviderModelsResponse,
  AgentConfigSystemEngineUpdateRequest,
  AgentConfigSystemEngineUpdateResponse,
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
  SystemEngine,
  UsageAuthMode,
  UsageQueryResponse,
  UsageRange,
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
    engine: SystemEngine,
  ): Promise<EngineSystemUpdateResponse>
  updateSystemEngineAll(
    body: AgentConfigSystemEngineUpdateRequest,
  ): Promise<AgentConfigSystemEngineUpdateResponse>
  checkEngineUpdates(): Promise<EngineVersionsCheckResponse>
  updateEngineVersions(body: EngineVersionsPutRequest): Promise<EngineVersionsPutResponse>
  getEngineAutoUpdateStatus?(): Promise<EngineAutoUpdateStatusResponse>
  runEngineAutoUpdate?(body?: EngineAutoUpdateRunRequest): Promise<EngineAutoUpdateRunResponse>
  probeDeviceEngineAuth(deviceId: string): Promise<DeviceEnginesProbeAuthResponse>
  getUsage(query?: UsageQuery): Promise<UsageQueryResponse>
}
