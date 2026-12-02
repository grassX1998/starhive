import {
  artifactListResponseSchema,
  artifactUploadResponseSchema,
  autoUpdateSetResponseSchema,
  configReloadResponseSchema,
  configResponseSchema,
  createJoinTokenResponseSchema,
  createSessionResponseSchema,
  deviceListResponseSchema,
  execResponseSchema,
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
  updateListResponseSchema,
  updateResponseSchema,
  type ArtifactInfo,
  type ArtifactUploadRequest,
  type AutoUpdateSetResponse,
  type ConfigResponse,
  type CreateJoinTokenRequest,
  type CreateJoinTokenResponse,
  type DeviceSummary,
  type ExecRequest,
  type GitHubReleasesResponse,
  type GitHubSyncRequest,
  type GitHubSyncResponse,
  type LoginResponse,
  type NodeWebConfigResponse,
  type NodeWebConfigSetBody,
  type ReleaseSourceUpdateRequest,
  type ReleaseSourceUpdateResponse,
  type RenameDeviceResponse,
  type SessionInfo,
  type SessionKind,
  type UpdateRecord,
} from '@starhive/protocol'

import { isApiError, type ApiRequestFn } from './transport'
import type { BrokerConfigParams, GatewayInfoResponse } from './types'

/** 认证、设备管理、会话/命令执行、配置与版本更新 REST 域客户端。 */
export class DevicesApi {
  constructor(private readonly request: ApiRequestFn) {}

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
}
