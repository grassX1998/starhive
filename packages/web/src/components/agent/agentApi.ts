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
  DeviceEnginesResponse,
  EngineEnsureResponse,
  EngineInstallPolicy,
  EngineName,
  EnginePolicyUpdateResponse,
} from '@starhive/protocol'

/**
 * Agent 配置视图只依赖这些 REST 能力；ApiClient 结构上满足它，组件测试可传替身。
 */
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
  scanAgentConfigImport(body: AgentConfigImportScanRequest): Promise<AgentConfigImportScanResponse>
  applyAgentConfigImport(body: AgentConfigImportApplyRequest): Promise<AgentConfigImportApplyResponse>
  getDeviceEngines(deviceId: string): Promise<DeviceEnginesResponse>
  updateDeviceEnginePolicy(
    deviceId: string,
    policy: EngineInstallPolicy,
  ): Promise<EnginePolicyUpdateResponse>
  ensureDeviceEngine(deviceId: string, engine: EngineName): Promise<EngineEnsureResponse>
}
