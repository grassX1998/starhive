import {
  apiErrorResponseSchema,
  artifactListResponseSchema,
  artifactUploadResponseSchema,
  configReloadResponseSchema,
  configResponseSchema,
  createJoinTokenResponseSchema,
  createSessionResponseSchema,
  deviceListResponseSchema,
  execResponseSchema,
  gatewayInfoResponseSchema,
  killExecResponseSchema,
  killSessionResponseSchema,
  listSessionsResponseSchema,
  loginResponseSchema,
  logoutResponseSchema,
  removeDeviceResponseSchema,
  updateListResponseSchema,
  updateResponseSchema,
  type ArtifactInfo,
  type ArtifactUploadRequest,
  type ConfigResponse,
  type CreateJoinTokenRequest,
  type CreateJoinTokenResponse,
  type DeviceSummary,
  type ExecRequest,
  type LoginResponse,
  type SessionInfo,
  type SessionKind,
  type UpdateRecord,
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
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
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

  listSessions(deviceId: string): Promise<{ sessions: SessionInfo[] }> {
    return this.request(
      'GET',
      `/api/devices/${encodeURIComponent(deviceId)}/sessions`,
      listSessionsResponseSchema,
    )
  }

  /**
   * Phase C 契约只允许新建 shell 会话；Web 的 agent 会话入口在后续阶段移除。
   * 这里保留宽类型让现有 UI 编译，实际请求由 gateway 按 creatableSessionKindSchema 校验。
   */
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
