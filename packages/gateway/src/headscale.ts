import { readFileSync } from 'node:fs'

import type { Logger } from './types.js'

/**
 * headscale v0.29.7 REST 客户端（只使用管理 API，不用将被移除的 gRPC）。
 *
 * 参考：
 * - proto: https://github.com/juanfont/headscale/blob/v0.29.7/proto/headscale/v1/preauthkey.proto
 * - proto: https://github.com/juanfont/headscale/blob/v0.29.7/proto/headscale/v1/node.proto
 * - OpenAPI: https://github.com/juanfont/headscale/blob/v0.29.7/gen/openapiv2/headscale/v1/headscale.swagger.json
 *
 * 路径与字段（grpc-gateway lowerCamel JSON）：
 * - GET  /api/v1/user?name=<name>          → { users: [{ id, name }] }
 * - POST /api/v1/preauthkey                → { preAuthKey: { id, key, expiration, aclTags, ... } }
 * - POST /api/v1/preauthkey/expire         body { id }
 * - GET  /api/v1/node                      → { nodes: [{ id, name, ipAddresses, preAuthKey, ... }] }
 * - DELETE /api/v1/node/{nodeId}
 */

export interface HeadscalePreAuthKey {
  id: string
  key: string
  reusable: boolean
  ephemeral: boolean
  used: boolean
  expiration?: string
  createdAt?: string
  aclTags: string[]
}

export interface HeadscaleNode {
  id: string
  name: string
  ipAddresses: string[]
  online: boolean
  preAuthKeyId?: string
  preAuthKey?: string
}

export interface HeadscaleClientOptions {
  /** headscale API 根地址，如 http://127.0.0.1:8080。 */
  apiUrl: string
  /** Bearer API key 文件；每次请求读取，便于轮换。 */
  apiKeyFile: string
  /** 用户名或数字 user id。 */
  user: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  logger?: Logger
}

export class HeadscaleError extends Error {
  readonly status: number | undefined

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'HeadscaleError'
    this.status = status
  }
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string' && value !== '') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function normalizePreAuthKey(value: unknown): HeadscalePreAuthKey | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const id = asString(record.id)
  const key = asString(record.key)
  if (id === undefined || key === undefined) return undefined
  return {
    id,
    key,
    reusable: record.reusable === true,
    ephemeral: record.ephemeral === true,
    used: record.used === true,
    ...(asString(record.expiration) !== undefined ? { expiration: asString(record.expiration) } : {}),
    ...(asString(record.createdAt) !== undefined ? { createdAt: asString(record.createdAt) } : {}),
    aclTags: asArray(record.aclTags).filter((tag): tag is string => typeof tag === 'string'),
  }
}

function normalizeNode(value: unknown): HeadscaleNode | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const id = asString(record.id)
  const name = asString(record.name)
  if (id === undefined || name === undefined) return undefined
  const preAuth = record.preAuthKey
  const preAuthRecord =
    typeof preAuth === 'object' && preAuth !== null && !Array.isArray(preAuth)
      ? (preAuth as Record<string, unknown>)
      : undefined
  const preAuthKeyId = preAuthRecord === undefined ? undefined : asString(preAuthRecord.id)
  const preAuthKey = preAuthRecord === undefined ? undefined : asString(preAuthRecord.key)
  return {
    id,
    name,
    ipAddresses: asArray(record.ipAddresses).filter(
      (address): address is string => typeof address === 'string',
    ),
    online: record.online === true,
    ...(preAuthKeyId !== undefined ? { preAuthKeyId } : {}),
    ...(preAuthKey !== undefined ? { preAuthKey } : {}),
  }
}

export class HeadscaleClient {
  private readonly options: HeadscaleClientOptions
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly logger: Logger | undefined
  private userId: string | undefined

  constructor(options: HeadscaleClientOptions) {
    this.options = options
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.logger = options.logger
  }

  private apiKey(): string {
    // API key 只在此处读取，不进日志、不进错误信息。
    const key = readFileSync(this.options.apiKeyFile, 'utf8').trim()
    if (key === '') throw new HeadscaleError('headscale API key file is empty')
    return key
  }

  private url(path: string): string {
    return `${this.options.apiUrl.replace(/\/+$/, '')}${path}`
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.apiKey()}` }
    if (body !== undefined) headers['content-type'] = 'application/json'
    let response: Response
    try {
      response = await this.fetchImpl(this.url(path), {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      throw new HeadscaleError(
        `headscale ${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const text = await response.text()
    if (!response.ok) {
      throw new HeadscaleError(`headscale ${method} ${path} failed: HTTP ${response.status}`, response.status)
    }
    if (text.trim() === '') return {}
    try {
      return JSON.parse(text) as unknown
    } catch {
      throw new HeadscaleError(`headscale ${method} ${path} returned invalid JSON`, response.status)
    }
  }

  /** 解析 user：纯数字直接当 id，否则按 name 查询（GET /api/v1/user?name=...）。 */
  async resolveUserId(): Promise<string> {
    if (this.userId !== undefined) return this.userId
    if (/^\d+$/.test(this.options.user)) {
      this.userId = this.options.user
      return this.userId
    }
    const body = await this.request('GET', `/api/v1/user?name=${encodeURIComponent(this.options.user)}`)
    const users = asArray((body as { users?: unknown }).users)
    for (const entry of users) {
      if (typeof entry !== 'object' || entry === null) continue
      const record = entry as Record<string, unknown>
      const id = asString(record.id)
      const name = asString(record.name)
      if (name === this.options.user && id !== undefined) {
        this.userId = id
        return id
      }
    }
    throw new HeadscaleError(`headscale user not found: ${this.options.user}`)
  }

  /** POST /api/v1/preauthkey：一次性、非 ephemeral，带 aclTags。 */
  async createPreAuthKey(input: {
    expiration: Date | string
    aclTags: readonly string[]
  }): Promise<HeadscalePreAuthKey> {
    const expiration =
      typeof input.expiration === 'string' ? input.expiration : input.expiration.toISOString()
    const body = {
      user: await this.resolveUserId(),
      reusable: false,
      ephemeral: false,
      expiration,
      aclTags: [...input.aclTags],
    }
    const response = await this.request('POST', '/api/v1/preauthkey', body)
    const preAuthKey = normalizePreAuthKey((response as { preAuthKey?: unknown }).preAuthKey)
    if (preAuthKey === undefined) {
      throw new HeadscaleError('headscale create preauthkey response is missing preAuthKey')
    }
    return preAuthKey
  }

  /** POST /api/v1/preauthkey/expire。 */
  async expirePreAuthKey(id: string): Promise<void> {
    await this.request('POST', '/api/v1/preauthkey/expire', { id: String(id) })
  }

  /** GET /api/v1/node。 */
  async listNodes(): Promise<HeadscaleNode[]> {
    const response = await this.request('GET', '/api/v1/node')
    const nodes = asArray((response as { nodes?: unknown }).nodes)
    const normalized: HeadscaleNode[] = []
    for (const node of nodes) {
      const value = normalizeNode(node)
      if (value !== undefined) normalized.push(value)
    }
    return normalized
  }

  /** 按 pre-auth key id 或明文 key 找到已注册节点（清理与绑定用）。 */
  async findNodeByPreAuthKey(input: { id?: string; key?: string }): Promise<HeadscaleNode | undefined> {
    const id = input.id === undefined ? undefined : String(input.id)
    const nodes = await this.listNodes()
    return nodes.find(node => {
      if (id !== undefined && node.preAuthKeyId === id) return true
      if (input.key !== undefined && node.preAuthKey === input.key) return true
      return false
    })
  }

  /** DELETE /api/v1/node/{nodeId}。 */
  async deleteNode(id: string): Promise<void> {
    await this.request('DELETE', `/api/v1/node/${encodeURIComponent(String(id))}`)
  }
}
