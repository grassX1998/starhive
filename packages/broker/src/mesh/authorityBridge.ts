import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  BROKER_FEATURES,
  FEATURE_HEADER,
  deviceListResponseSchema,
  formatFeatureHeader,
  gatewayInfoResponseSchema,
  updateListResponseSchema,
  updateResponseSchema,
  usageQueryResponseSchema,
  type GatewayInfoResponse,
  type UpdateAvailable,
  type UpdateRecord,
  type UsageQueryResponse,
} from '@starhive/protocol'
import type { AuthorityBridge } from '@starhive/web-server'

import { gatewayRequest } from '../http.js'

const AUTHORITY_PREFIXES = [
  '/api/agent-config',
  '/api/join-tokens',
  '/api/artifacts',
  '/api/updates',
  '/api/releases',
  '/api/config',
  '/api/tailnet',
]

const DEVICE_UPDATES_SYNC_TTL_MS = 10_000
const UPDATE_POLL_INTERVAL_MS = 1_000
const UPDATE_POLL_MAX_DURATION_MS = 90_000
const MAX_CACHED_UPDATES = 100

function isAuthorityRoute(method: string, pathname: string): boolean {
  if (AUTHORITY_PREFIXES.some(p => pathname === p || pathname.startsWith(`${p}/`))) return true
  if ((method === 'DELETE' || method === 'PATCH') && /^\/api\/devices\/[^/]+$/.test(pathname)) return true
  return false
}

function isActiveUpdateStatus(status: UpdateRecord['status']): boolean {
  return status === 'pending' || status === 'running'
}

function updateRecordKey(update: UpdateRecord): string {
  return `${update.status}\u0000${update.detail ?? ''}\u0000${update.finishedAt ?? ''}`
}

export interface AuthorityBridgeOptions {
  authorityUrl: string
  getCaPem: () => string | null
  getAuthorityCookie: (localSessionCookie: string) => string | undefined
  /** Authority 返回的设备可更新版本发生变化时触发（用于广播 device.status）。 */
  onDeviceUpdatesChanged?: () => void
  /** 经代理发起的升级任务状态变化时触发（用于广播 update.status）。 */
  onUpdateStatus?: (update: UpdateRecord) => void
}

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer))
  }
  return Buffer.concat(chunks)
}

/**
 * 分布式 Web BFF → Authority 的安全控制面代理：
 * - 仅代理全局管理路由（AgentConfig / 入域令牌 / 设备移除 / 制品与升级）；
 * - 严格使用用户登录时由管理员口令换取的 Authority Admin Session Cookie（绝不用设备 cert 越权）；
 * - 同步控制面版本、设备可用更新（`updateAvailable`）与升级进度，保证分布式本地 Web 升级体验与中心一致；
 * - 当 Authority 离线或不可达时返回 503 或静默降级，绝不影响本地与直连开发。
 */
export class MtlsAuthorityBridge implements AuthorityBridge {
  private readonly authorityUrl: string
  private readonly getCaPem: () => string | null
  private readonly getAuthorityCookie: (localSessionCookie: string) => string | undefined
  private readonly onDeviceUpdatesChanged?: () => void
  private readonly onUpdateStatus?: (update: UpdateRecord) => void
  private readonly updateAvailableByDevice = new Map<string, UpdateAvailable>()
  private readonly activePolls = new Map<string, NodeJS.Timeout>()
  private cachedUpdates: UpdateRecord[] = []
  private lastDeviceUpdatesSyncMs = 0
  private syncInflight: Promise<void> | null = null
  private closed = false

  constructor(options: AuthorityBridgeOptions) {
    this.authorityUrl = options.authorityUrl.replace(/\/+$/, '')
    this.getCaPem = options.getCaPem
    this.getAuthorityCookie = options.getAuthorityCookie
    this.onDeviceUpdatesChanged = options.onDeviceUpdatesChanged
    this.onUpdateStatus = options.onUpdateStatus
  }

  get available(): boolean {
    return this.authorityUrl.length > 0
  }

  /** 用户在本机登录时尝试同步换取 Authority Admin Session（Authority 离线时静默返回 undefined）。 */
  async exchangeAdminSession(adminToken: string): Promise<string | undefined> {
    const origin = new URL(this.authorityUrl).origin
    const ca = this.getCaPem()
    try {
      const res = await gatewayRequest(`${this.authorityUrl}/api/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin,
        },
        body: JSON.stringify({ token: adminToken }),
        ...(ca !== null ? { ca } : {}),
        timeoutMs: 5_000,
      })
      if (res.status !== 200) return undefined
      const rawCookie = res.headers['set-cookie']
      const first = Array.isArray(rawCookie) ? rawCookie[0] : rawCookie
      return first?.split(';')[0]
    } catch {
      return undefined
    }
  }

  /** 查询 Authority 真实服务版本与可更新状态；Authority 离线或无管理会话时返回 undefined。 */
  async getGatewayInfo(sessionCookie: string): Promise<GatewayInfoResponse | undefined> {
    if (!this.available || this.closed) return undefined
    const authCookie = this.getAuthorityCookie(sessionCookie)
    if (authCookie === undefined) return undefined
    const origin = new URL(this.authorityUrl).origin
    const ca = this.getCaPem()
    try {
      const res = await gatewayRequest(`${this.authorityUrl}/api/gateway`, {
        method: 'GET',
        headers: {
          cookie: authCookie,
          origin,
        },
        ...(ca !== null ? { ca } : {}),
        timeoutMs: 5_000,
      })
      if (res.status !== 200) return undefined
      const parsed = gatewayInfoResponseSchema.safeParse(JSON.parse(res.body.toString('utf8')))
      return parsed.success ? parsed.data : undefined
    } catch {
      return undefined
    }
  }

  /** 查询 Authority 全量用量统计（含离线设备与历史账本）；Authority 离线或无管理会话时返回 undefined。 */
  async getUsage(search: string, sessionCookie: string): Promise<UsageQueryResponse | undefined> {
    if (!this.available || this.closed) return undefined
    const authCookie = this.getAuthorityCookie(sessionCookie)
    if (authCookie === undefined) return undefined
    const origin = new URL(this.authorityUrl).origin
    const ca = this.getCaPem()
    try {
      const res = await gatewayRequest(`${this.authorityUrl}/api/usage${search}`, {
        method: 'GET',
        headers: {
          cookie: authCookie,
          origin,
        },
        ...(ca !== null ? { ca } : {}),
        timeoutMs: 10_000,
      })
      if (res.status !== 200) return undefined
      const parsed = usageQueryResponseSchema.safeParse(JSON.parse(res.body.toString('utf8')))
      return parsed.success ? parsed.data : undefined
    } catch {
      return undefined
    }
  }

  /** 从 Authority 拉取最新设备可更新版本缓存（内置短期去重；离线静默忽略）。 */
  async syncDeviceUpdates(
    sessionCookie: string,
    options?: { force?: boolean },
  ): Promise<void> {
    if (!this.available || this.closed) return
    const authCookie = this.getAuthorityCookie(sessionCookie)
    if (authCookie === undefined) return
    const force = options?.force === true
    if (!force && Date.now() - this.lastDeviceUpdatesSyncMs < DEVICE_UPDATES_SYNC_TTL_MS) {
      return
    }
    if (this.syncInflight !== null) {
      if (!force) return this.syncInflight
      await this.syncInflight.catch(() => undefined)
    }
    const run = this.fetchDeviceUpdates(authCookie).finally(() => {
      if (this.syncInflight === run) this.syncInflight = null
    })
    this.syncInflight = run
    return run
  }

  getDeviceUpdateAvailable(deviceId: string, currentVersion: string): UpdateAvailable | undefined {
    const cached = this.updateAvailableByDevice.get(deviceId)
    if (cached === undefined || cached.version === currentVersion) return undefined
    return cached
  }

  async proxyRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    sessionCookie: string,
  ): Promise<boolean> {
    const method = req.method ?? 'GET'
    if (!isAuthorityRoute(method, url.pathname)) return false

    const authCookie = this.getAuthorityCookie(sessionCookie)
    if (authCookie === undefined) {
      const body = JSON.stringify({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: '控制面会话未就绪（控制面离线或经本机快捷票据登录），请使用管理员口令重新登录后操作全局配置',
        },
      })
      res.statusCode = 503
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('content-length', Buffer.byteLength(body))
      res.end(body)
      return true
    }

    const origin = new URL(this.authorityUrl).origin
    const ca = this.getCaPem()
    const rawBody = method === 'GET' || method === 'HEAD' ? undefined : await readRawBody(req)
    const headers: Record<string, string> = {
      cookie: authCookie,
      origin,
      ...(typeof req.headers['content-type'] === 'string'
        ? { 'content-type': req.headers['content-type'] }
        : {}),
      ...(typeof req.headers['x-starhive-features'] === 'string'
        ? { 'x-starhive-features': req.headers['x-starhive-features'] }
        : {}),
    }

    try {
      const upstream = await gatewayRequest(`${this.authorityUrl}${url.pathname}${url.search}`, {
        method,
        headers,
        ...(rawBody !== undefined && rawBody.byteLength > 0 ? { body: rawBody } : {}),
        ...(ca !== null ? { ca } : {}),
        timeoutMs: 15_000,
      })

      if (upstream.status >= 200 && upstream.status < 300) {
        await this.observeProxySuccess(method, url.pathname, upstream.body, sessionCookie, authCookie)
      }

      res.statusCode = upstream.status
      const ct = upstream.headers['content-type']
      if (typeof ct === 'string') res.setHeader('content-type', ct)
      res.setHeader('cache-control', 'no-store')
      res.setHeader('content-length', upstream.body.byteLength)
      res.end(method === 'HEAD' ? undefined : upstream.body)
      return true
    } catch {
      const body = JSON.stringify({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: '控制面当前离线，暂无法修改全局配置或管理设备，不影响本地与直连设备使用',
        },
      })
      res.statusCode = 503
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('content-length', Buffer.byteLength(body))
      res.end(body)
      return true
    }
  }

  listUpdates(ids?: readonly string[]): UpdateRecord[] {
    if (ids === undefined || ids.length === 0) return [...this.cachedUpdates]
    const set = new Set(ids)
    return this.cachedUpdates.filter(item => set.has(item.updateId))
  }

  close(): void {
    this.closed = true
    for (const timer of this.activePolls.values()) clearTimeout(timer)
    this.activePolls.clear()
  }

  private async fetchDeviceUpdates(authCookie: string): Promise<void> {
    if (this.closed) return
    const origin = new URL(this.authorityUrl).origin
    const ca = this.getCaPem()
    try {
      const res = await gatewayRequest(`${this.authorityUrl}/api/devices`, {
        method: 'GET',
        headers: {
          cookie: authCookie,
          origin,
          [FEATURE_HEADER]: formatFeatureHeader(BROKER_FEATURES),
        },
        ...(ca !== null ? { ca } : {}),
        timeoutMs: 5_000,
      })
      if (res.status !== 200 || this.closed) return
      const parsed = deviceListResponseSchema.safeParse(JSON.parse(res.body.toString('utf8')))
      if (!parsed.success) return
      this.lastDeviceUpdatesSyncMs = Date.now()
      const next = new Map<string, UpdateAvailable>()
      for (const device of parsed.data.devices) {
        if (device.updateAvailable !== undefined) {
          next.set(device.deviceId, device.updateAvailable)
        }
      }
      if (this.replaceDeviceUpdates(next)) {
        this.onDeviceUpdatesChanged?.()
      }
    } catch {
      // Authority 离线时不阻断本地与直连设备摘要返回。
    }
  }

  private replaceDeviceUpdates(next: Map<string, UpdateAvailable>): boolean {
    let changed = next.size !== this.updateAvailableByDevice.size
    if (!changed) {
      for (const [id, value] of next) {
        if (this.updateAvailableByDevice.get(id)?.version !== value.version) {
          changed = true
          break
        }
      }
    }
    if (!changed) return false
    this.updateAvailableByDevice.clear()
    for (const [id, value] of next) this.updateAvailableByDevice.set(id, value)
    return true
  }

  private async observeProxySuccess(
    method: string,
    pathname: string,
    body: Buffer,
    sessionCookie: string,
    authCookie: string,
  ): Promise<void> {
    if (method === 'GET' && pathname === '/api/updates') {
      try {
        const parsed = updateListResponseSchema.safeParse(JSON.parse(body.toString('utf8')))
        if (parsed.success) {
          this.cachedUpdates = parsed.data.updates.slice(0, MAX_CACHED_UPDATES)
        }
      } catch {
        // ignore parse failure
      }
      return
    }

    if (method === 'GET' && pathname === '/api/releases/github') {
      void this.syncDeviceUpdates(sessionCookie)
      return
    }

    if (method === 'POST' && (pathname === '/api/releases/sync' || pathname === '/api/artifacts')) {
      await this.syncDeviceUpdates(sessionCookie, { force: true })
      return
    }

    if (method === 'POST' && pathname === '/api/updates') {
      try {
        const parsed = updateResponseSchema.safeParse(JSON.parse(body.toString('utf8')))
        if (!parsed.success) return
        const update = parsed.data.update
        this.upsertCachedUpdate(update)
        this.onUpdateStatus?.(update)
        if (isActiveUpdateStatus(update.status)) {
          this.startUpdatePolling(update, sessionCookie, authCookie)
        } else {
          void this.syncDeviceUpdates(sessionCookie, { force: true })
        }
      } catch {
        // ignore parse failure
      }
    }
  }

  private upsertCachedUpdate(update: UpdateRecord): void {
    this.cachedUpdates = [
      update,
      ...this.cachedUpdates.filter(item => item.updateId !== update.updateId),
    ]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, MAX_CACHED_UPDATES)
  }

  private startUpdatePolling(
    initial: UpdateRecord,
    sessionCookie: string,
    authCookie: string,
  ): void {
    if (this.closed) return
    const existing = this.activePolls.get(initial.updateId)
    if (existing !== undefined) clearTimeout(existing)

    const startedAtMs = Date.now()
    let lastKey = updateRecordKey(initial)

    const schedule = (): void => {
      if (this.closed) return
      const timer = setTimeout(() => {
        void pollOnce()
      }, UPDATE_POLL_INTERVAL_MS)
      timer.unref()
      this.activePolls.set(initial.updateId, timer)
    }

    const pollOnce = async (): Promise<void> => {
      this.activePolls.delete(initial.updateId)
      if (this.closed) return
      if (Date.now() - startedAtMs > UPDATE_POLL_MAX_DURATION_MS) return

      const origin = new URL(this.authorityUrl).origin
      const ca = this.getCaPem()
      try {
        const res = await gatewayRequest(
          `${this.authorityUrl}/api/updates/${encodeURIComponent(initial.updateId)}`,
          {
            method: 'GET',
            headers: { cookie: authCookie, origin },
            ...(ca !== null ? { ca } : {}),
            timeoutMs: 5_000,
          },
        )
        if (this.closed) return
        if (res.status === 200) {
          const parsed = updateResponseSchema.safeParse(JSON.parse(res.body.toString('utf8')))
          if (parsed.success) {
            const current = parsed.data.update
            const key = updateRecordKey(current)
            if (key !== lastKey) {
              lastKey = key
              this.upsertCachedUpdate(current)
              this.onUpdateStatus?.(current)
            }
            if (!isActiveUpdateStatus(current.status)) {
              void this.syncDeviceUpdates(sessionCookie, { force: true })
              return
            }
          }
        }
      } catch {
        // 控制面自升级重启期间短暂不可达，继续轮询至恢复。
      }
      schedule()
    }

    schedule()
  }
}
