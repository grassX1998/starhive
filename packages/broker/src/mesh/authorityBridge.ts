import type { IncomingMessage, ServerResponse } from 'node:http'

import type { UpdateRecord } from '@starhive/protocol'
import type { AuthorityBridge } from '@starhive/web-server'

import { gatewayRequest } from '../http.js'

const AUTHORITY_PREFIXES = [
  '/api/agent-config',
  '/api/join-tokens',
  '/api/artifacts',
  '/api/updates',
  '/api/releases',
  '/api/config',
]

function isAuthorityRoute(method: string, pathname: string): boolean {
  if (AUTHORITY_PREFIXES.some(p => pathname === p || pathname.startsWith(`${p}/`))) return true
  if (method === 'DELETE' && /^\/api\/devices\/[^/]+$/.test(pathname)) return true
  return false
}

export interface AuthorityBridgeOptions {
  authorityUrl: string
  getCaPem: () => string | null
  getAuthorityCookie: (localSessionCookie: string) => string | undefined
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
 * - 当 Authority 离线或不可达时返回 503，明确告知不影响本地与直连开发。
 */
export class MtlsAuthorityBridge implements AuthorityBridge {
  private readonly authorityUrl: string
  private readonly getCaPem: () => string | null
  private readonly getAuthorityCookie: (localSessionCookie: string) => string | undefined

  constructor(options: AuthorityBridgeOptions) {
    this.authorityUrl = options.authorityUrl.replace(/\/+$/, '')
    this.getCaPem = options.getCaPem
    this.getAuthorityCookie = options.getAuthorityCookie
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

  listUpdates(_ids?: readonly string[]): UpdateRecord[] {
    return []
  }
}
