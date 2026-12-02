import {
  BROKER_FEATURES,
  FEATURE_HEADER,
  agentConfigGetResponseSchema,
  agentConfigPutResponseSchema,
  agentConfigSecretDeleteResponseSchema,
  agentConfigSecretPutResponseSchema,
  agentConfigSkillFileUploadResponseSchema,
  agentConfigSkillSourceSyncResponseSchema,
  agentConfigModelTestResponseSchema,
  agentConfigSyncProviderModelsResponseSchema,
  agentConfigImportScanResponseSchema,
  agentConfigImportApplyResponseSchema,
  deviceEnginesResponseSchema,
  enginePolicyUpdateResponseSchema,
  engineEnsureResponseSchema,
  engineSystemUpdateResponseSchema,
  agentConfigSystemEngineUpdateResponseSchema,
  apiErrorResponseSchema,
  artifactListResponseSchema,
  artifactUploadResponseSchema,
  autoUpdateSetResponseSchema,
  configReloadResponseSchema,
  configResponseSchema,
  createJoinTokenResponseSchema,
  createSessionResponseSchema,
  deviceListResponseSchema,
  execResponseSchema,
  formatFeatureHeader,
  deviceEngineLoginCancelResponseSchema,
  deviceEngineLoginPollResponseSchema,
  deviceEngineLoginStartResponseSchema,
  deviceEngineLoginSubmitResponseSchema,
  deviceEnginesProbeAuthResponseSchema,
  engineAutoUpdateRunResponseSchema,
  engineAutoUpdateStatusResponseSchema,
  engineVersionsCheckResponseSchema,
  engineVersionsPutResponseSchema,
  gatewayInfoResponseSchema,
  githubReleasesResponseSchema,
  githubSyncResponseSchema,
  killExecResponseSchema,
  killSessionResponseSchema,
  listSessionsResponseSchema,
  loginResponseSchema,
  logoutResponseSchema,
  nodeWebConfigResponseSchema,
  releaseSourceUpdateResponseSchema,
  removeDeviceResponseSchema,
  renameDeviceResponseSchema,
  tailnetPolicyPublishResponseSchema,
  tailnetPolicySimulateResponseSchema,
  tailnetPolicyStateResponseSchema,
  tailnetPolicyValidateResponseSchema,
  updateListResponseSchema,
  updateResponseSchema,
  usageQueryResponseSchema,
  workspaceApproveJoinResponseSchema,
  workspaceInviteResponseSchema,
  workspaceRejectJoinResponseSchema,
  workspaceRevokeMemberResponseSchema,
  workspaceStatusResponseSchema,
  type WorkspaceApproveJoinRequest,
  type WorkspaceApproveJoinResponse,
  type WorkspaceInviteResponse,
  type WorkspaceRejectJoinResponse,
  type WorkspaceRevokeMemberResponse,
  type WorkspaceStatusResponse,
  type ArtifactInfo,
  type ArtifactUploadRequest,
  type AutoUpdateSetResponse,
  type GitHubReleasesResponse,
  type GitHubSyncRequest,
  type GitHubSyncResponse,
  type ReleaseSourceUpdateRequest,
  type ReleaseSourceUpdateResponse,
  type RenameDeviceResponse,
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
  type ConfigResponse,
  type CreateJoinTokenRequest,
  type CreateJoinTokenResponse,
  type DeviceEngineLoginCancelResponse,
  type DeviceEngineLoginPollResponse,
  type DeviceEngineLoginStartRequest,
  type DeviceEngineLoginStartResponse,
  type DeviceEngineLoginSubmitRequest,
  type DeviceEngineLoginSubmitResponse,
  type DeviceEnginesProbeAuthResponse,
  type DeviceEnginesResponse,
  type DeviceSummary,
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
  type ExecRequest,
  type LoginResponse,
  type NodeWebConfigResponse,
  type NodeWebConfigSetBody,
  type SessionInfo,
  type SessionKind,
  type SystemEngine,
  type TailnetPolicyModel,
  type TailnetPolicyPublishRequest,
  type TailnetPolicyPublishResponse,
  type TailnetPolicyRollbackRequest,
  type TailnetPolicySimulateRequest,
  type TailnetPolicySimulateResponse,
  type TailnetPolicyStateResponse,
  type TailnetPolicyValidateResponse,
  type UpdateRecord,
  type UsageAuthMode,
  type UsageQueryResponse,
  type UsageRange,
} from '@starhive/protocol'

import type { BrokerConfigParams, GatewayInfoResponse } from './types'

interface SchemaLike<T> {
  safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: unknown }
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string | undefined

  constructor(status: number, code: string | undefined, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface ApiClientOptions {
  fetchImpl?: FetchLike
  onUnauthorized?: () => void
}

function unwrap<T>(schema: SchemaLike<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new ApiError(500, 'INTERNAL', `unexpected ${what} response`)
  }
  return parsed.data
}

export class ApiClient {
  private readonly fetchImpl: FetchLike
  private onUnauthorized: (() => void) | undefined

  constructor(options: ApiClientOptions = {}) {
    this.fetchImpl =
      options.fetchImpl ??
      ((input, init) => {
        // jsdom 的 fetch 可能不存在；生产浏览器始终有。
        if (typeof fetch !== 'function') {
          return Promise.reject(new TypeError('fetch is not available'))
        }
        return fetch(input, init)
      })
    this.onUnauthorized = options.onUnauthorized
  }

  setUnauthorizedHandler(handler: (() => void) | undefined): void {
    this.onUnauthorized = handler
  }

  private async request<T>(
    method: string,
    path: string,
    schema: SchemaLike<T>,
    body?: unknown,
  ): Promise<T> {
    let response: Response
    try {
      response = await this.fetchImpl(path, {
        method,
        credentials: 'include',
        headers: {
          // Web 用 REST 请求头 opt-in 新字段（/ws/ui 用查询参数，见 UiConnection）。
          [FEATURE_HEADER]: formatFeatureHeader(BROKER_FEATURES),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch {
      throw new ApiError(0, undefined, 'network request failed')
    }

    if (!response.ok) {
      let code: string | undefined
      try {
        const parsed = apiErrorResponseSchema.safeParse(await response.json())
        if (parsed.success) code = parsed.data.error.code
      } catch {
        // 错误体不是 JSON 时按状态码处理。
      }
      if (response.status === 401) this.onUnauthorized?.()
      throw new ApiError(response.status, code, `request failed: ${method} ${path}`)
    }

    if (response.status === 204) {
      return unwrap(schema, {}, path)
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new ApiError(response.status, 'INTERNAL', `invalid JSON in ${path}`)
    }
    return unwrap(schema, payload, path)
  }

  login(token: string): Promise<LoginResponse> {
    return this.request('POST', '/api/login', loginResponseSchema, { token })
  }

  /** 本机 `starhive web open` 一次性登录票据核销（mesh.v1）。 */
  loginWithTicket(ticket: string): Promise<LoginResponse> {
    return this.request('POST', '/api/login/ticket', loginResponseSchema, { ticket })
  }

  getNodeWebConfig(deviceId: string): Promise<NodeWebConfigResponse> {
    return this.request(
      'GET',
      `/api/devices/${encodeURIComponent(deviceId)}/web-config`,
      nodeWebConfigResponseSchema,
    )
  }

  setNodeWebConfig(
    deviceId: string,
    patch: NodeWebConfigSetBody,
  ): Promise<NodeWebConfigResponse> {
    return this.request(
      'PUT',
      `/api/devices/${encodeURIComponent(deviceId)}/web-config`,
      nodeWebConfigResponseSchema,
      patch,
    )
  }

  logout(): Promise<{ ok: true }> {
    return this.request('POST', '/api/logout', logoutResponseSchema)
  }

  getDevices(): Promise<{ devices: DeviceSummary[] }> {
    return this.request('GET', '/api/devices', deviceListResponseSchema)
  }

  /** 移除设备：吊销凭据并断开连接；设备上的 tmux 会话不受影响。 */
  removeDevice(deviceId: string): Promise<{ removed: true }> {
    return this.request(
      'DELETE',
      `/api/devices/${encodeURIComponent(deviceId)}`,
      removeDeviceResponseSchema,
    )
  }

  /** 重命名设备：传入 null 或空串恢复为系统默认主机名。 */
  renameDevice(deviceId: string, name: string | null): Promise<RenameDeviceResponse> {
    return this.request(
      'PATCH',
      `/api/devices/${encodeURIComponent(deviceId)}`,
      renameDeviceResponseSchema,
      { name },
    )
  }

  listSessions(deviceId: string): Promise<{ sessions: SessionInfo[] }> {
    return this.request(
      'GET',
      `/api/devices/${encodeURIComponent(deviceId)}/sessions`,
      listSessionsResponseSchema,
    )
  }

  /** 新建 tmux 会话（shell / claude / opencode / agy / codex）。 */
  createSession(
    deviceId: string,
    body: { kind: SessionKind; cwd: string; name?: string },
  ): Promise<{ session: SessionInfo }> {
    return this.request(
      'POST',
      `/api/devices/${encodeURIComponent(deviceId)}/sessions`,
      createSessionResponseSchema,
      body,
    )
  }

  killSession(deviceId: string, name: string): Promise<{ ok: true }> {
    return this.request(
      'DELETE',
      `/api/devices/${encodeURIComponent(deviceId)}/sessions/${encodeURIComponent(name)}`,
      killSessionResponseSchema,
    )
  }

  exec(deviceId: string, body: ExecRequest): Promise<{ execId: string }> {
    return this.request(
      'POST',
      `/api/devices/${encodeURIComponent(deviceId)}/exec`,
      execResponseSchema,
      body,
    )
  }

  killExec(deviceId: string, execId: string): Promise<{ ok: true }> {
    return this.request(
      'POST',
      `/api/devices/${encodeURIComponent(deviceId)}/exec/${encodeURIComponent(execId)}/kill`,
      killExecResponseSchema,
    )
  }

  /** 新契约；后端未就绪（404）时返回 undefined，界面优雅降级。 */
  async getGatewayInfo(): Promise<GatewayInfoResponse | undefined> {
    try {
      return await this.request('GET', '/api/gateway', gatewayInfoResponseSchema)
    } catch (error) {
      if (isApiError(error) && (error.status === 404 || error.code === 'NOT_FOUND')) return undefined
      throw error
    }
  }

  getConfig(): Promise<ConfigResponse> {
    return this.request('GET', '/api/config', configResponseSchema)
  }

  updateConfig(params: BrokerConfigParams): Promise<ConfigResponse> {
    return this.request('PUT', '/api/config', configResponseSchema, { params })
  }

  reloadConfig(): Promise<ConfigResponse> {
    return this.request('POST', '/api/config/reload', configReloadResponseSchema)
  }

  listUpdates(query: { target?: string; status?: string; limit?: number } = {}): Promise<{
    updates: UpdateRecord[]
  }> {
    const search = new URLSearchParams()
    if (query.target !== undefined) search.set('target', query.target)
    if (query.status !== undefined) search.set('status', query.status)
    if (query.limit !== undefined) search.set('limit', String(query.limit))
    const suffix = search.size === 0 ? '' : `?${search.toString()}`
    return this.request('GET', `/api/updates${suffix}`, updateListResponseSchema)
  }

  createUpdate(target: string, version: string): Promise<{ update: UpdateRecord }> {
    return this.request('POST', '/api/updates', updateResponseSchema, { target, version })
  }

  listArtifacts(): Promise<{ artifacts: ArtifactInfo[] }> {
    return this.request('GET', '/api/artifacts', artifactListResponseSchema)
  }

  uploadArtifact(body: ArtifactUploadRequest): Promise<{ artifact: ArtifactInfo }> {
    return this.request('POST', '/api/artifacts', artifactUploadResponseSchema, body)
  }

  /** GitHub Release 同步状态、Changelog 列表与自动更新开关；旧后端 404 时返回 undefined。 */
  async getGitHubReleases(): Promise<GitHubReleasesResponse | undefined> {
    try {
      return await this.request('GET', '/api/releases/github', githubReleasesResponseSchema)
    } catch (error) {
      if (isApiError(error) && (error.status === 404 || error.code === 'NOT_FOUND')) return undefined
      throw error
    }
  }

  updateReleaseSource(body: ReleaseSourceUpdateRequest): Promise<ReleaseSourceUpdateResponse> {
    return this.request('PUT', '/api/releases/source', releaseSourceUpdateResponseSchema, body)
  }

  syncGitHubReleases(body: GitHubSyncRequest = {}): Promise<GitHubSyncResponse> {
    return this.request('POST', '/api/releases/sync', githubSyncResponseSchema, body)
  }

  setAutoUpdate(target: string, enabled: boolean): Promise<AutoUpdateSetResponse> {
    return this.request('PUT', '/api/releases/auto-update', autoUpdateSetResponseSchema, {
      target,
      enabled,
    })
  }

  createJoinToken(options?: CreateJoinTokenRequest | number): Promise<CreateJoinTokenResponse> {
    const body =
      options === undefined
        ? {}
        : typeof options === 'number'
          ? { ttlMs: options }
          : options
    return this.request('POST', '/api/join-tokens', createJoinTokenResponseSchema, body)
  }

  // -------------------------------------------------------------------------
  // Agent 配置中心（Phase C）
  // -------------------------------------------------------------------------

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

  getTailnetPolicy(): Promise<TailnetPolicyStateResponse> {
    return this.request('GET', '/api/tailnet/policy', tailnetPolicyStateResponseSchema)
  }

  validateTailnetPolicy(model: TailnetPolicyModel): Promise<TailnetPolicyValidateResponse> {
    return this.request('POST', '/api/tailnet/policy/validate', tailnetPolicyValidateResponseSchema, {
      model,
    })
  }

  publishTailnetPolicy(body: TailnetPolicyPublishRequest): Promise<TailnetPolicyPublishResponse> {
    return this.request('PUT', '/api/tailnet/policy', tailnetPolicyPublishResponseSchema, body)
  }

  rollbackTailnetPolicy(body: TailnetPolicyRollbackRequest): Promise<TailnetPolicyPublishResponse> {
    return this.request(
      'POST',
      '/api/tailnet/policy/rollback',
      tailnetPolicyPublishResponseSchema,
      body,
    )
  }

  simulateTailnetPolicy(body: TailnetPolicySimulateRequest): Promise<TailnetPolicySimulateResponse> {
    return this.request(
      'POST',
      '/api/tailnet/policy/simulate',
      tailnetPolicySimulateResponseSchema,
      body,
    )
  }

  // -------------------------------------------------------------------------
  // Zero-Hub Workspace 成员、角色与入域审批
  // -------------------------------------------------------------------------

  getWorkspaceStatus(): Promise<WorkspaceStatusResponse> {
    return this.request('GET', '/api/workspace/status', workspaceStatusResponseSchema)
  }

  createWorkspaceInvite(ttlMs?: number): Promise<WorkspaceInviteResponse> {
    return this.request(
      'POST',
      '/api/workspace/invites',
      workspaceInviteResponseSchema,
      ttlMs !== undefined ? { ttlMs } : {},
    )
  }

  approveWorkspaceJoin(
    requestId: string,
    body: WorkspaceApproveJoinRequest,
  ): Promise<WorkspaceApproveJoinResponse> {
    return this.request(
      'POST',
      `/api/workspace/join-requests/${encodeURIComponent(requestId)}/approve`,
      workspaceApproveJoinResponseSchema,
      body,
    )
  }

  rejectWorkspaceJoin(requestId: string, reason?: string): Promise<WorkspaceRejectJoinResponse> {
    return this.request(
      'POST',
      `/api/workspace/join-requests/${encodeURIComponent(requestId)}/reject`,
      workspaceRejectJoinResponseSchema,
      reason !== undefined ? { reason } : {},
    )
  }

  revokeWorkspaceMember(
    deviceId: string,
    reason?: string,
  ): Promise<WorkspaceRevokeMemberResponse> {
    return this.request(
      'POST',
      `/api/workspace/members/${encodeURIComponent(deviceId)}/revoke`,
      workspaceRevokeMemberResponseSchema,
      reason !== undefined ? { reason } : {},
    )
  }
}

type JoinTokenResponse = import('@starhive/protocol').CreateJoinTokenResponse

/** File → base64（签名对象是原始字节，不能重新编码 JSON）。 */
export async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}

export async function fileToText(file: File): Promise<string> {
  return file.text()
}
