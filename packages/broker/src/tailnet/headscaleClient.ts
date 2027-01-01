import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { HeadscaleNodeLike } from '@starhive/protocol'

import type { Logger } from '../log.js'

export const MAX_PRE_AUTH_KEY_TTL_MS = 15 * 60_000

export interface TailnetControlMetadata {
  controlHost: string
  controlIp: string
  controlPort: number
  controlPin: string
  caSha256: string
}

export interface TailnetProviderConfig {
  kind: 'headscale'
  apiUrl: string
  apiKeyFile: string
  user: string
  control?: TailnetControlMetadata
}

export interface CreatePreAuthKeyInput {
  ttlMs?: number
  aclTags: readonly string[]
  reusable?: boolean
  ephemeral?: boolean
}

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

export interface HeadscalePolicySnapshot {
  policy: string
  updatedAt: string | null
  empty?: boolean
}

export type HeadscalePolicyCheckResult = { ok: true } | { ok: false; message: string }

export interface BrokerHeadscaleClientOptions {
  apiUrl: string
  apiKeyFile: string
  user: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  logger?: Logger
}

export class BrokerHeadscaleError extends Error {
  readonly status: number | undefined
  readonly detail: string | undefined

  constructor(message: string, status?: number, detail?: string) {
    super(message)
    this.name = 'BrokerHeadscaleError'
    this.status = status
    this.detail = detail
  }
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string' && value !== '') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function asStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item !== '')
    : []
}

function uniqueStrings(...lists: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const list of lists) {
    for (const item of list) {
      if (!seen.has(item)) {
        seen.add(item)
        out.push(item)
      }
    }
  }
  return out
}

function extractErrorDetail(text: string): string | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    const msg = asString(parsed.message) ?? asString(parsed.error)
    if (msg !== undefined) return msg
  } catch {
    // 非 JSON 错误体，取前 300 字符。
  }
  return trimmed.slice(0, 300)
}

function normalizePreAuthKey(value: unknown): HeadscalePreAuthKey | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const id = asString(record.id)
  const key = asString(record.key)
  if (id === undefined || key === undefined) return undefined
  const expiration = asString(record.expiration)
  const createdAt = asString(record.createdAt ?? record.created_at)
  return {
    id,
    key,
    reusable: record.reusable === true,
    ephemeral: record.ephemeral === true,
    used: record.used === true,
    ...(expiration !== undefined ? { expiration } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    aclTags: asStringList(record.aclTags ?? record.acl_tags),
  }
}

function normalizeNode(value: unknown): HeadscaleNodeLike | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const id = asString(record.id)
  const name = asString(record.name)
  if (id === undefined || name === undefined) return undefined
  const givenName = asString(record.givenName ?? record.given_name) ?? name
  const tags = uniqueStrings(
    asStringList(record.tags),
    asStringList(record.forcedTags ?? record.forced_tags),
    asStringList(record.validTags ?? record.valid_tags),
  )
  const lastSeen = asString(record.lastSeen ?? record.last_seen)
  return {
    id,
    name,
    givenName,
    ipAddresses: asStringList(record.ipAddresses ?? record.ip_addresses),
    online: record.online === true,
    tags,
    availableRoutes: uniqueStrings(asStringList(record.availableRoutes ?? record.available_routes)),
    approvedRoutes: uniqueStrings(asStringList(record.approvedRoutes ?? record.approved_routes)),
    subnetRoutes: uniqueStrings(asStringList(record.subnetRoutes ?? record.subnet_routes)),
    ...(lastSeen !== undefined ? { lastSeen } : {}),
  }
}

/**
 * 探测或加载本机 Tailnet 组网后端配置（Headscale）：
 * 1. 优先读取 `<root>/state/tailnet-provider.json` 显式配置；
 * 2. 开启 `autoDetect` 时，自动识别本机 `~/.local/share/starhive-net/config.yaml` 与 API Key 文件，
 *    使运行 Headscale 的节点无需依赖 `starhive-hub.service` 即可直接提供 `tailnet-admin` 能力。
 */
export function loadTailnetProviderConfig(
  root: string,
  options?: { autoDetect?: boolean; home?: string },
): TailnetProviderConfig | null {
  const explicitPath = join(root, 'state', 'tailnet-provider.json')
  if (existsSync(explicitPath)) {
    try {
      const parsed = JSON.parse(readFileSync(explicitPath, 'utf8')) as Partial<TailnetProviderConfig>
      if (
        parsed.kind === 'headscale' &&
        typeof parsed.apiUrl === 'string' &&
        parsed.apiUrl.trim() !== '' &&
        typeof parsed.apiKeyFile === 'string' &&
        parsed.apiKeyFile.trim() !== ''
      ) {
        return {
          kind: 'headscale',
          apiUrl: parsed.apiUrl.trim(),
          apiKeyFile: parsed.apiKeyFile.trim(),
          user: typeof parsed.user === 'string' && parsed.user.trim() !== '' ? parsed.user.trim() : 'starhive',
          ...(parsed.control !== undefined ? { control: parsed.control } : {}),
        }
      }
    } catch {
      // 忽略损坏的配置文件。
    }
  }

  if (options?.autoDetect === false) return null
  const home = options?.home ?? homedir()
  const netDir = join(home, '.local', 'share', 'starhive-net')
  const configYamlPath = join(netDir, 'config.yaml')
  const keyCandidates = [
    join(netDir, 'headscale-api-key'),
    join(home, '.local', 'share', 'starhive-hub', 'state', 'headscale-api-key'),
  ]
  const apiKeyFile = keyCandidates.find(p => existsSync(p))
  if (!existsSync(configYamlPath) || apiKeyFile === undefined) return null

  let apiUrl = 'http://127.0.0.1:18080'
  try {
    const yamlText = readFileSync(configYamlPath, 'utf8')
    const match = /^listen_addr:\s*['"]?([^\s'"]+)['"]?/m.exec(yamlText)
    if (match?.[1] !== undefined) {
      const addr = match[1].trim()
      apiUrl = addr.startsWith('http://') || addr.startsWith('https://') ? addr : `http://${addr}`
    }
  } catch {
    // 回退默认本地地址。
  }

  return {
    kind: 'headscale',
    apiUrl,
    apiKeyFile,
    user: 'starhive',
  }
}

/** Broker 侧 Headscale v0.29.7 管理 API 客户端。 */
export class BrokerHeadscaleClient {
  private readonly options: BrokerHeadscaleClientOptions
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly logger?: Logger
  private cachedUserId?: string

  constructor(options: BrokerHeadscaleClientOptions) {
    this.options = options
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.logger = options.logger
  }

  get user(): string {
    return this.options.user
  }

  private readApiKey(): string {
    const key = readFileSync(this.options.apiKeyFile, 'utf8').trim()
    if (key === '') throw new BrokerHeadscaleError(`headscale api key file is empty: ${this.options.apiKeyFile}`)
    return key
  }

  private async request(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    const url = `${this.options.apiUrl.replace(/\/+$/, '')}${path}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    timer.unref?.()
    try {
      const response = await this.fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${this.readApiKey()}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      })
      const text = await response.text()
      if (!response.ok) {
        const detail = extractErrorDetail(text)
        this.logger?.warn(`headscale ${method} ${path} failed (${response.status}): ${detail ?? 'unknown'}`)
        throw new BrokerHeadscaleError(
          `headscale ${method} ${path} failed (${response.status})${detail !== undefined ? `: ${detail}` : ''}`,
          response.status,
          detail,
        )
      }
      if (text.trim() === '') return {}
      const parsed = JSON.parse(text) as unknown
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    } catch (error) {
      if (error instanceof BrokerHeadscaleError) throw error
      throw new BrokerHeadscaleError(
        `headscale ${method} ${path} error: ${error instanceof Error ? error.message : String(error)}`,
      )
    } finally {
      clearTimeout(timer)
    }
  }

  async listNodes(): Promise<HeadscaleNodeLike[]> {
    const data = await this.request('GET', '/api/v1/node')
    const raw = Array.isArray(data.nodes) ? data.nodes : []
    const out: HeadscaleNodeLike[] = []
    for (const item of raw) {
      const node = normalizeNode(item)
      if (node !== undefined) out.push(node)
    }
    return out
  }

  async getPolicy(): Promise<HeadscalePolicySnapshot> {
    try {
      const data = await this.request('GET', '/api/v1/policy')
      const policy = typeof data.policy === 'string' ? data.policy : ''
      const updatedAt = asString(data.updatedAt ?? data.updated_at) ?? null
      return { policy, updatedAt }
    } catch (error) {
      if (
        error instanceof BrokerHeadscaleError &&
        (error.status === 404 || (error.detail !== undefined && /not found/i.test(error.detail)))
      ) {
        return { policy: '', updatedAt: null, empty: true }
      }
      throw error
    }
  }

  async checkPolicy(policy: string): Promise<HeadscalePolicyCheckResult> {
    try {
      await this.request('POST', '/api/v1/policy/check', { policy })
      return { ok: true }
    } catch (error) {
      if (error instanceof BrokerHeadscaleError && error.status !== undefined && error.status < 500) {
        return { ok: false, message: error.detail ?? error.message }
      }
      throw error
    }
  }

  async setPolicy(policy: string): Promise<HeadscalePolicySnapshot> {
    const data = await this.request('PUT', '/api/v1/policy', { policy })
    return {
      policy: typeof data.policy === 'string' ? data.policy : policy,
      updatedAt: asString(data.updatedAt ?? data.updated_at) ?? null,
    }
  }

  async setNodeTags(nodeId: string, tags: readonly string[]): Promise<void> {
    await this.request('POST', `/api/v1/node/${encodeURIComponent(nodeId)}/tags`, { tags: [...tags] })
  }

  async approveNodeRoutes(nodeId: string, routes: readonly string[]): Promise<void> {
    await this.request('POST', `/api/v1/node/${encodeURIComponent(nodeId)}/approve_routes`, {
      routes: [...routes],
    })
  }

  /** 解析 Headscale user ID（纯数字直接返回，否则查 `/api/v1/user?name=...` 并缓存）。 */
  async resolveUserId(): Promise<string> {
    if (this.cachedUserId !== undefined) return this.cachedUserId
    if (/^\d+$/.test(this.options.user)) {
      this.cachedUserId = this.options.user
      return this.cachedUserId
    }
    const data = await this.request('GET', `/api/v1/user?name=${encodeURIComponent(this.options.user)}`)
    const users = Array.isArray(data.users) ? data.users : []
    for (const item of users) {
      if (typeof item !== 'object' || item === null) continue
      const record = item as Record<string, unknown>
      const id = asString(record.id)
      const name = asString(record.name)
      if (name === this.options.user && id !== undefined) {
        this.cachedUserId = id
        return id
      }
    }
    throw new BrokerHeadscaleError(`headscale user not found: ${this.options.user}`, 404)
  }

  /**
   * 签发一次性 Headscale preAuthKey（`POST /api/v1/preauthkey`）：
   * - 服务端强制拒绝 `reusable: true`，并钳制 TTL ≤ 15 分钟；
   * - 绝不将签发的明文 `key` 写入任何日志。
   */
  async createPreAuthKey(input: CreatePreAuthKeyInput): Promise<HeadscalePreAuthKey> {
    if (input.reusable === true) {
      throw new BrokerHeadscaleError('reusable pre-auth keys are forbidden', 400)
    }
    const rawTtl = input.ttlMs ?? MAX_PRE_AUTH_KEY_TTL_MS
    const clampedTtlMs = Math.min(Math.max(1_000, Math.floor(rawTtl)), MAX_PRE_AUTH_KEY_TTL_MS)
    const expiration = new Date(Date.now() + clampedTtlMs).toISOString()
    const user = await this.resolveUserId()
    const data = await this.request('POST', '/api/v1/preauthkey', {
      user,
      reusable: false,
      ephemeral: input.ephemeral === true,
      expiration,
      aclTags: [...input.aclTags],
    })
    const parsed = normalizePreAuthKey(data.preAuthKey ?? data.pre_auth_key)
    if (parsed === undefined) {
      throw new BrokerHeadscaleError('headscale create preauthkey response is missing preAuthKey')
    }
    return parsed
  }
}
