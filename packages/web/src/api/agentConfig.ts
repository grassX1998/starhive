import {
  accountAdoptLocalResponseSchema,
  accountDeleteResponseSchema,
  accountLoginCancelResponseSchema,
  accountLoginPollResponseSchema,
  accountLoginStartResponseSchema,
  accountLoginSubmitResponseSchema,
  accountPatchResponseSchema,
  accountRefreshQuotaResponseSchema,
  accountsListResponseSchema,
  agentConfigGetResponseSchema,
  agentConfigImportApplyResponseSchema,
  agentConfigImportScanResponseSchema,
  agentConfigModelTestResponseSchema,
  agentConfigPutResponseSchema,
  agentConfigSecretDeleteResponseSchema,
  agentConfigSecretPutResponseSchema,
  agentConfigSkillFileUploadResponseSchema,
  agentConfigSkillSourceSyncResponseSchema,
  agentConfigSyncProviderModelsResponseSchema,
  agentConfigSystemEngineUpdateResponseSchema,
  deviceEngineLoginCancelResponseSchema,
  deviceEngineLoginPollResponseSchema,
  deviceEngineLoginStartResponseSchema,
  deviceEngineLoginSubmitResponseSchema,
  deviceEnginesProbeAuthResponseSchema,
  deviceEnginesResponseSchema,
  engineAutoUpdateRunResponseSchema,
  engineAutoUpdateStatusResponseSchema,
  engineEnsureResponseSchema,
  enginePolicyUpdateResponseSchema,
  engineSystemUpdateResponseSchema,
  engineVersionsCheckResponseSchema,
  engineVersionsPutResponseSchema,
  usageQueryResponseSchema,
  type AccountAdoptLocalRequest,
  type AccountAdoptLocalResponse,
  type AccountDeleteResponse,
  type AccountLoginCancelRequest,
  type AccountLoginCancelResponse,
  type AccountLoginPollRequest,
  type AccountLoginPollResponse,
  type AccountLoginStartRequest,
  type AccountLoginStartResponse,
  type AccountLoginSubmitRequest,
  type AccountLoginSubmitResponse,
  type AccountPatchRequest,
  type AccountPatchResponse,
  type AccountRefreshQuotaResponse,
  type AccountsListResponse,
  type AgentConfigGetResponse,
  type AgentConfigImportApplyRequest,
  type AgentConfigImportApplyResponse,
  type AgentConfigImportScanRequest,
  type AgentConfigImportScanResponse,
  type AgentConfigModelTestRequest,
  type AgentConfigModelTestResponse,
  type AgentConfigPutRequest,
  type AgentConfigPutResponse,
  type AgentConfigSecretDeleteResponse,
  type AgentConfigSecretPutResponse,
  type AgentConfigSkillFileUploadRequest,
  type AgentConfigSkillFileUploadResponse,
  type AgentConfigSkillSourceSyncResponse,
  type AgentConfigSyncProviderModelsRequest,
  type AgentConfigSyncProviderModelsResponse,
  type AgentConfigSystemEngineUpdateRequest,
  type AgentConfigSystemEngineUpdateResponse,
  type DeviceEngineLoginCancelResponse,
  type DeviceEngineLoginPollResponse,
  type DeviceEngineLoginStartRequest,
  type DeviceEngineLoginStartResponse,
  type DeviceEngineLoginSubmitRequest,
  type DeviceEngineLoginSubmitResponse,
  type DeviceEnginesProbeAuthResponse,
  type DeviceEnginesResponse,
  type EngineAutoUpdateRunRequest,
  type EngineAutoUpdateRunResponse,
  type EngineAutoUpdateStatusResponse,
  type EngineEnsureResponse,
  type EngineInstallPolicy,
  type EngineName,
  type EnginePolicyUpdateResponse,
  type EngineSystemUpdateResponse,
  type EngineVersionsCheckResponse,
  type EngineVersionsPutRequest,
  type EngineVersionsPutResponse,
  type UsageAuthMode,
  type UsageQueryResponse,
  type UsageRange,
} from '@starhive/protocol'

import type { ApiRequestFn } from './transport'

/** Agent 配置中心、引擎安装/登录/更新与用量查询 REST 域客户端。 */
export class AgentConfigApi {
  constructor(private readonly request: ApiRequestFn) {}

  getAgentConfig(): Promise<AgentConfigGetResponse> {
    return this.request('GET', '/api/agent-config', agentConfigGetResponseSchema)
  }

  putAgentConfig(body: AgentConfigPutRequest): Promise<AgentConfigPutResponse> {
    return this.request('PUT', '/api/agent-config', agentConfigPutResponseSchema, body)
  }

  putAgentConfigSecret(
    secretId: string,
    value: string,
  ): Promise<AgentConfigSecretPutResponse> {
    return this.request(
      'PUT',
      `/api/agent-config/secrets/${encodeURIComponent(secretId)}`,
      agentConfigSecretPutResponseSchema,
      { value },
    )
  }

  deleteAgentConfigSecret(secretId: string): Promise<AgentConfigSecretDeleteResponse> {
    return this.request(
      'DELETE',
      `/api/agent-config/secrets/${encodeURIComponent(secretId)}`,
      agentConfigSecretDeleteResponseSchema,
    )
  }

  uploadAgentConfigSkillFile(
    skillId: string,
    body: AgentConfigSkillFileUploadRequest,
  ): Promise<AgentConfigSkillFileUploadResponse> {
    return this.request(
      'POST',
      `/api/agent-config/skills/${encodeURIComponent(skillId)}/files`,
      agentConfigSkillFileUploadResponseSchema,
      body,
    )
  }

  syncAgentConfigSkillSource(sourceId: string): Promise<AgentConfigSkillSourceSyncResponse> {
    return this.request(
      'POST',
      `/api/agent-config/skill-sources/${encodeURIComponent(sourceId)}/sync`,
      agentConfigSkillSourceSyncResponseSchema,
      {},
    )
  }

  testAgentConfigModel(
    body: AgentConfigModelTestRequest = {},
  ): Promise<AgentConfigModelTestResponse> {
    return this.request(
      'POST',
      '/api/agent-config/model-test',
      agentConfigModelTestResponseSchema,
      body,
    )
  }

  syncAgentConfigProviderModels(
    body: AgentConfigSyncProviderModelsRequest = {},
  ): Promise<AgentConfigSyncProviderModelsResponse> {
    return this.request(
      'POST',
      '/api/agent-config/providers/sync-models',
      agentConfigSyncProviderModelsResponseSchema,
      body,
    )
  }

  scanAgentConfigImport(
    body: AgentConfigImportScanRequest,
  ): Promise<AgentConfigImportScanResponse> {
    return this.request(
      'POST',
      '/api/agent-config/import/scan',
      agentConfigImportScanResponseSchema,
      body,
    )
  }

  applyAgentConfigImport(
    body: AgentConfigImportApplyRequest,
  ): Promise<AgentConfigImportApplyResponse> {
    return this.request(
      'POST',
      '/api/agent-config/import/apply',
      agentConfigImportApplyResponseSchema,
      body,
    )
  }

  getDeviceEngines(deviceId: string): Promise<DeviceEnginesResponse> {
    return this.request(
      'GET',
      `/api/devices/${encodeURIComponent(deviceId)}/engines`,
      deviceEnginesResponseSchema,
    )
  }

  updateDeviceEnginePolicy(
    deviceId: string,
    policy: EngineInstallPolicy,
  ): Promise<EnginePolicyUpdateResponse> {
    return this.request(
      'PUT',
      `/api/devices/${encodeURIComponent(deviceId)}/engines/policy`,
      enginePolicyUpdateResponseSchema,
      { policy },
    )
  }

  ensureDeviceEngine(
    deviceId: string,
    engine: EngineName,
  ): Promise<EngineEnsureResponse> {
    return this.request(
      'POST',
      `/api/devices/${encodeURIComponent(deviceId)}/engines/${encodeURIComponent(engine)}/ensure`,
      engineEnsureResponseSchema,
      {},
    )
  }

  updateDeviceSystemEngine(
    deviceId: string,
    engine: EngineName,
  ): Promise<EngineSystemUpdateResponse> {
    return this.request(
      'POST',
      `/api/devices/${encodeURIComponent(deviceId)}/engines/${encodeURIComponent(engine)}/update`,
      engineSystemUpdateResponseSchema,
      {},
    )
  }

  updateSystemEngineAll(
    body: AgentConfigSystemEngineUpdateRequest,
  ): Promise<AgentConfigSystemEngineUpdateResponse> {
    return this.request(
      'POST',
      '/api/agent-config/engines/system-update',
      agentConfigSystemEngineUpdateResponseSchema,
      body,
    )
  }

  checkEngineUpdates(): Promise<EngineVersionsCheckResponse> {
    return this.request(
      'GET',
      '/api/agent-config/engines/check-updates',
      engineVersionsCheckResponseSchema,
    )
  }

  updateEngineVersions(body: EngineVersionsPutRequest): Promise<EngineVersionsPutResponse> {
    return this.request(
      'PUT',
      '/api/agent-config/engines/versions',
      engineVersionsPutResponseSchema,
      body,
    )
  }

  getEngineAutoUpdateStatus(): Promise<EngineAutoUpdateStatusResponse> {
    return this.request(
      'GET',
      '/api/agent-config/engines/auto-update',
      engineAutoUpdateStatusResponseSchema,
    )
  }

  runEngineAutoUpdate(
    body: EngineAutoUpdateRunRequest = {},
  ): Promise<EngineAutoUpdateRunResponse> {
    return this.request(
      'POST',
      '/api/agent-config/engines/auto-update/run',
      engineAutoUpdateRunResponseSchema,
      body,
    )
  }

  probeDeviceEngineAuth(deviceId: string): Promise<DeviceEnginesProbeAuthResponse> {
    return this.request(
      'POST',
      `/api/devices/${encodeURIComponent(deviceId)}/engines/probe-auth`,
      deviceEnginesProbeAuthResponseSchema,
      {},
    )
  }

  startDeviceEngineLogin(
    deviceId: string,
    engine: EngineName,
    body: DeviceEngineLoginStartRequest = {},
  ): Promise<DeviceEngineLoginStartResponse> {
    return this.request(
      'POST',
      `/api/devices/${encodeURIComponent(deviceId)}/engines/${encodeURIComponent(engine)}/login/start`,
      deviceEngineLoginStartResponseSchema,
      body,
    )
  }

  pollDeviceEngineLogin(
    deviceId: string,
    sessionId: string,
  ): Promise<DeviceEngineLoginPollResponse> {
    return this.request(
      'GET',
      `/api/devices/${encodeURIComponent(deviceId)}/engines/login/${encodeURIComponent(sessionId)}`,
      deviceEngineLoginPollResponseSchema,
    )
  }

  submitDeviceEngineLogin(
    deviceId: string,
    sessionId: string,
    body: DeviceEngineLoginSubmitRequest,
  ): Promise<DeviceEngineLoginSubmitResponse> {
    return this.request(
      'POST',
      `/api/devices/${encodeURIComponent(deviceId)}/engines/login/${encodeURIComponent(sessionId)}/submit`,
      deviceEngineLoginSubmitResponseSchema,
      body,
    )
  }

  cancelDeviceEngineLogin(
    deviceId: string,
    sessionId: string,
  ): Promise<DeviceEngineLoginCancelResponse> {
    return this.request(
      'POST',
      `/api/devices/${encodeURIComponent(deviceId)}/engines/login/${encodeURIComponent(sessionId)}/cancel`,
      deviceEngineLoginCancelResponseSchema,
      {},
    )
  }

  listAccounts(): Promise<AccountsListResponse> {
    return this.request('GET', '/api/accounts', accountsListResponseSchema)
  }

  startAccountLogin(body: AccountLoginStartRequest): Promise<AccountLoginStartResponse> {
    return this.request('POST', '/api/accounts/login/start', accountLoginStartResponseSchema, body)
  }

  pollAccountLogin(body: AccountLoginPollRequest): Promise<AccountLoginPollResponse> {
    return this.request('POST', '/api/accounts/login/poll', accountLoginPollResponseSchema, body)
  }

  submitAccountLogin(body: AccountLoginSubmitRequest): Promise<AccountLoginSubmitResponse> {
    return this.request('POST', '/api/accounts/login/submit', accountLoginSubmitResponseSchema, body)
  }

  cancelAccountLogin(body: AccountLoginCancelRequest): Promise<AccountLoginCancelResponse> {
    return this.request('POST', '/api/accounts/login/cancel', accountLoginCancelResponseSchema, body)
  }

  adoptLocalAccount(body: AccountAdoptLocalRequest): Promise<AccountAdoptLocalResponse> {
    return this.request('POST', '/api/accounts/adopt-local', accountAdoptLocalResponseSchema, body)
  }

  updateAccount(accountId: string, body: AccountPatchRequest): Promise<AccountPatchResponse> {
    return this.request(
      'PATCH',
      `/api/accounts/${encodeURIComponent(accountId)}`,
      accountPatchResponseSchema,
      body,
    )
  }

  deleteAccount(accountId: string): Promise<AccountDeleteResponse> {
    return this.request(
      'DELETE',
      `/api/accounts/${encodeURIComponent(accountId)}`,
      accountDeleteResponseSchema,
    )
  }

  refreshAccountQuota(accountId: string): Promise<AccountRefreshQuotaResponse> {
    return this.request(
      'POST',
      `/api/accounts/${encodeURIComponent(accountId)}/refresh-quota`,
      accountRefreshQuotaResponseSchema,
      {},
    )
  }

  getUsage(
    query: {
      range?: UsageRange
      deviceId?: string
      projectPath?: string
      engine?: EngineName
      authMode?: UsageAuthMode
    } = {},
  ): Promise<UsageQueryResponse> {
    const params = new URLSearchParams()
    if (query.range !== undefined) params.set('range', query.range)
    if (query.deviceId !== undefined && query.deviceId !== '') params.set('deviceId', query.deviceId)
    if (query.projectPath !== undefined && query.projectPath !== '') {
      params.set('projectPath', query.projectPath)
    }
    if (query.engine !== undefined) params.set('engine', query.engine)
    if (query.authMode !== undefined) params.set('authMode', query.authMode)
    const search = params.toString()
    return this.request('GET', search ? `/api/usage?${search}` : '/api/usage', usageQueryResponseSchema)
  }
}
