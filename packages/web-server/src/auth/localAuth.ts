import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

import type { AdminAuthVerifier } from '@starhive/protocol'

import type { WebAuthProvider, WebSessionResult } from '../types.js'
export {
  ADMIN_COOKIE_NAME,
  buildSessionCookie,
  clearSessionCookie,
  parseCookie,
} from './cookies.js'

const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000
const DEFAULT_TICKET_TTL_MS = 60_000

interface SessionEntry {
  expiresAtMs: number
  authorityCookie?: string
}

interface TicketEntry {
  expiresAtMs: number
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function verifyScryptAdminPassword(
  candidate: string,
  verifier: AdminAuthVerifier,
): boolean {
  if (verifier.scheme !== 'scrypt-v1') return false
  try {
    const salt = Buffer.from(verifier.salt, 'base64url')
    const expected = Buffer.from(verifier.hash, 'base64url')
    const actual = scryptSync(candidate, salt, expected.byteLength, { N: 16384, r: 8, p: 1 })
    if (actual.byteLength !== expected.byteLength) return false
    return timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

export interface LocalWebAuthOptions {
  /** 从 Workspace NS1 读取域级 scrypt-v1 校验器。 */
  getVerifier: () => AdminAuthVerifier | undefined
  /** 可选：兼容旧 Authority 模式时交换会话 Cookie。 */
  exchangeAuthoritySession?: (adminToken: string) => Promise<string | undefined>
  sessionTtlMs?: number
  ticketTtlMs?: number
  clock?: () => number
}

/**
 * 分布式节点本地 Web 认证器：
 * - 使用 Workspace NS1 同步的 `scrypt-v1` 单向哈希验证管理员口令；
 * - 签发本节点独立的 HttpOnly Cookie Session；
 * - 支持 `starhive web open` 60 秒一次性免密 Ticket（单次核销，防重放）。
 */
export class LocalWebAuth implements WebAuthProvider {
  readonly sessionTtlMs: number
  private readonly ticketTtlMs: number
  private readonly getVerifier: () => AdminAuthVerifier | undefined
  private readonly exchangeAuthoritySession?: (adminToken: string) => Promise<string | undefined>
  private readonly clock: () => number
  private readonly sessions = new Map<string, SessionEntry>()
  private readonly tickets = new Map<string, TicketEntry>()

  constructor(options: LocalWebAuthOptions) {
    this.getVerifier = options.getVerifier
    this.exchangeAuthoritySession = options.exchangeAuthoritySession
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS
    this.ticketTtlMs = options.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS
    this.clock = options.clock ?? Date.now
  }

  async login(token: string): Promise<WebSessionResult | undefined> {
    const verifier = this.getVerifier()
    if (verifier === undefined) return undefined
    if (!verifyScryptAdminPassword(token, verifier)) return undefined
    let authorityCookie: string | undefined
    if (this.exchangeAuthoritySession !== undefined) {
      try {
        authorityCookie = await this.exchangeAuthoritySession(token)
      } catch {
        // 忽略外部会话交换失败，不阻断本地登录
      }
    }
    return this.createSession(authorityCookie)
  }

  /** 为本机 CLI `starhive web open` 签发 60s 一次性登录票据（仅存内存 sha256）。 */
  issueTicket(): { ticket: string; expiresAt: string } {
    this.sweepExpired()
    const ticket = randomBytes(32).toString('base64url')
    const expiresAtMs = this.clock() + this.ticketTtlMs
    this.tickets.set(sha256Hex(ticket), { expiresAtMs })
    return { ticket, expiresAt: new Date(expiresAtMs).toISOString() }
  }

  loginWithTicket(ticket: string): WebSessionResult | undefined {
    const hash = sha256Hex(ticket)
    const entry = this.tickets.get(hash)
    if (entry === undefined) return undefined
    this.tickets.delete(hash)
    if (this.clock() >= entry.expiresAtMs) return undefined
    return this.createSession()
  }

  verifySession(cookieValue: string): boolean {
    const hash = sha256Hex(cookieValue)
    const entry = this.sessions.get(hash)
    if (entry === undefined) return false
    if (this.clock() >= entry.expiresAtMs) {
      this.sessions.delete(hash)
      return false
    }
    return true
  }

  getAuthorityCookie(cookieValue: string): string | undefined {
    const entry = this.sessions.get(sha256Hex(cookieValue))
    if (entry === undefined || this.clock() >= entry.expiresAtMs) return undefined
    return entry.authorityCookie
  }

  logout(cookieValue: string): void {
    this.sessions.delete(sha256Hex(cookieValue))
  }

  private createSession(authorityCookie?: string): WebSessionResult {
    this.sweepExpired()
    const cookieValue = randomBytes(32).toString('base64url')
    const expiresAtMs = this.clock() + this.sessionTtlMs
    this.sessions.set(sha256Hex(cookieValue), {
      expiresAtMs,
      ...(authorityCookie !== undefined ? { authorityCookie } : {}),
    })
    return { cookieValue, expiresAt: new Date(expiresAtMs).toISOString() }
  }

  private sweepExpired(): void {
    const now = this.clock()
    for (const [k, v] of this.sessions) {
      if (now >= v.expiresAtMs) this.sessions.delete(k)
    }
    for (const [k, v] of this.tickets) {
      if (now >= v.expiresAtMs) this.tickets.delete(k)
    }
  }
}
