import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

import type {
  AdminAuthVerifier,
  AuthPrincipal,
  DeviceLoginChallengeResponse,
  WorkspaceRole,
} from '@starhive/protocol'

import type { DeviceChallengeVerifier, WebAuthProvider, WebSessionResult } from '../types.js'
export {
  ADMIN_COOKIE_NAME,
  DESKTOP_COOKIE_NAME,
  buildSessionCookie,
  clearSessionCookie,
  parseCookie,
} from './cookies.js'

const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000
const DEFAULT_TICKET_TTL_MS = 60_000
const DEFAULT_DEVICE_CHALLENGE_TTL_MS = 30_000
const MAX_PENDING_DEVICE_CHALLENGES = 128
const MAX_CHALLENGES_PER_DEVICE = 4
const MAX_ACTIVE_SESSIONS = 512
const MAX_PENDING_TICKETS = 256
const MAX_LOGIN_PASSWORD_BYTES = 512

interface SessionEntry {
  expiresAtMs: number
  principal: AuthPrincipal
  authorityCookie?: string
}

interface TicketEntry {
  expiresAtMs: number
}

interface DeviceChallengeEntry {
  deviceId: string
  workspaceId: string
  nonce: string
  expiresAtMs: number
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function sha256Bytes(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

const DEFAULT_MAX_CONCURRENT_SCRYPT = 4
const DEFAULT_MAX_QUEUED_SCRYPT = 8

let activeScryptCount = 0
const scryptWaitQueue: Array<() => void> = []

function acquireScryptSlot(maxConcurrent: number, maxQueued: number): Promise<boolean> {
  if (activeScryptCount < maxConcurrent) {
    activeScryptCount += 1
    return Promise.resolve(true)
  }
  if (scryptWaitQueue.length >= maxQueued) {
    return Promise.resolve(false)
  }
  return new Promise<boolean>(resolve => {
    scryptWaitQueue.push(() => {
      activeScryptCount += 1
      resolve(true)
    })
  })
}

function releaseScryptSlot(): void {
  activeScryptCount = Math.max(0, activeScryptCount - 1)
  const next = scryptWaitQueue.shift()
  if (next !== undefined) next()
}

export async function verifyScryptAdminPassword(
  candidate: string,
  verifier: AdminAuthVerifier,
  options?: { maxConcurrent?: number; maxQueued?: number },
): Promise<boolean> {
  if (verifier.scheme !== 'scrypt-v1') return false
  if (Buffer.byteLength(candidate, 'utf8') > MAX_LOGIN_PASSWORD_BYTES) return false
  const maxConcurrent = Math.max(1, options?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_SCRYPT)
  const maxQueued = Math.max(0, options?.maxQueued ?? DEFAULT_MAX_QUEUED_SCRYPT)
  const acquired = await acquireScryptSlot(maxConcurrent, maxQueued)
  if (!acquired) return false
  try {
    const salt = Buffer.from(verifier.salt, 'base64url')
    const expected = Buffer.from(verifier.hash, 'base64url')
    if (expected.byteLength === 0) return false
    const actual = await new Promise<Buffer>((resolve, reject) => {
      scrypt(candidate, salt, expected.byteLength, { N: 16384, r: 8, p: 1 }, (err, derived) => {
        if (err !== null) reject(err)
        else resolve(derived)
      })
    })
    if (actual.byteLength !== expected.byteLength) return false
    return timingSafeEqual(actual, expected)
  } catch {
    return false
  } finally {
    releaseScryptSlot()
  }
}

export const verifyScryptAdminPasswordAsync = verifyScryptAdminPassword

export interface LocalWebAuthOptions {
  /** 从 Workspace NS1 读取域级 scrypt-v1 校验器。 */
  getVerifier: () => AdminAuthVerifier | undefined
  /** 可选：桌面/移动宿主进程通过私有 IPC 注入的内存密钥（仅用于 `starhive_desktop_session`）。 */
  desktopSecret?: string
  /** 可选：读取当前宿主节点角色（供 `desktop-ipc` 主体透出）。 */
  getDesktopRole?: () => WorkspaceRole
  /** 可选：NS1 已入域设备 Ed25519 挑战-响应校验器（供 Android 纯客户端及跨节点免密登录）。 */
  deviceChallenge?: DeviceChallengeVerifier
  /** 可选：兼容旧 Authority 模式时交换会话 Cookie。 */
  exchangeAuthoritySession?: (adminToken: string) => Promise<string | undefined>
  sessionTtlMs?: number
  ticketTtlMs?: number
  deviceChallengeTtlMs?: number
  clock?: () => number
}

/**
 * 分布式节点本地 Web 认证器：
 * - 使用 Workspace NS1 同步的 `scrypt-v1` 单向哈希验证管理员口令；
 * - 支持 `starhive web open` 60 秒一次性免密 Ticket（单次核销，防重放）；
 * - 支持 Electron/移动宿主内存级 `desktopSecret`（定长摘要 `timingSafeEqual`，绝不落盘）；
 * - 支持 NS1 已入域设备 Ed25519 挑战-响应免密登录（30 秒单次挑战，每次验签实时检查吊销状态）。
 */
export class LocalWebAuth implements WebAuthProvider {
  readonly sessionTtlMs: number
  private readonly ticketTtlMs: number
  private readonly deviceChallengeTtlMs: number
  private readonly getVerifier: () => AdminAuthVerifier | undefined
  private readonly desktopSecretDigest: Buffer | undefined
  private readonly getDesktopRole: (() => WorkspaceRole) | undefined
  private readonly deviceChallenge: DeviceChallengeVerifier | undefined
  private readonly exchangeAuthoritySession?: (adminToken: string) => Promise<string | undefined>
  private readonly clock: () => number
  private readonly sessions = new Map<string, SessionEntry>()
  private readonly tickets = new Map<string, TicketEntry>()
  private readonly deviceChallenges = new Map<string, DeviceChallengeEntry>()

  constructor(options: LocalWebAuthOptions) {
    this.getVerifier = options.getVerifier
    if (options.desktopSecret !== undefined) {
      if (options.desktopSecret.length < 16 || /\s/.test(options.desktopSecret)) {
        throw new Error('desktopSecret must be at least 16 non-whitespace characters')
      }
      this.desktopSecretDigest = sha256Bytes(options.desktopSecret)
    } else {
      this.desktopSecretDigest = undefined
    }
    this.getDesktopRole = options.getDesktopRole
    this.deviceChallenge = options.deviceChallenge
    this.exchangeAuthoritySession = options.exchangeAuthoritySession
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS
    this.ticketTtlMs = options.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS
    this.deviceChallengeTtlMs = options.deviceChallengeTtlMs ?? DEFAULT_DEVICE_CHALLENGE_TTL_MS
    this.clock = options.clock ?? Date.now
  }

  async login(token: string): Promise<WebSessionResult | undefined> {
    const verifier = this.getVerifier()
    if (verifier === undefined) return undefined
    if (!(await verifyScryptAdminPasswordAsync(token, verifier))) return undefined
    let authorityCookie: string | undefined
    if (this.exchangeAuthoritySession !== undefined) {
      try {
        authorityCookie = await this.exchangeAuthoritySession(token)
      } catch {
        // 忽略外部会话交换失败，不阻断本地登录
      }
    }
    return this.createSession(
      {
        kind: 'local-admin',
        id: 'local-admin',
        role: 'admin',
        authMethod: 'token',
      },
      authorityCookie,
    )
  }

  /** 为本机 CLI `starhive web open` 签发 60s 一次性登录票据（仅存内存 sha256）。 */
  issueTicket(): { ticket: string; expiresAt: string } {
    this.sweepExpired()
    while (this.tickets.size >= MAX_PENDING_TICKETS) {
      const oldest = this.tickets.keys().next().value
      if (oldest === undefined) break
      this.tickets.delete(oldest)
    }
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
    return this.createSession({
      kind: 'local-admin',
      id: 'local-ticket',
      role: 'admin',
      authMethod: 'ticket',
    })
  }

  /** 校验桌面/移动宿主内存级 `starhive_desktop_session` 凭据。 */
  verifyDesktopSecret(secret: string): AuthPrincipal | undefined {
    if (this.desktopSecretDigest === undefined || secret.length === 0) return undefined
    const actual = sha256Bytes(secret)
    if (!timingSafeEqual(actual, this.desktopSecretDigest)) return undefined
    return {
      kind: 'desktop',
      id: 'desktop-local',
      role: this.getDesktopRole?.() ?? 'untrusted',
      authMethod: 'desktop-ipc',
    }
  }

  /** 为 NS1 中活跃的已入域设备签发 30s 一次性 Ed25519 登录挑战（单设备最多 4 个在途，全局最多 128 个）。 */
  issueDeviceLoginChallenge(deviceId: string): DeviceLoginChallengeResponse | undefined {
    if (this.deviceChallenge === undefined) return undefined
    const workspaceId = this.deviceChallenge.getWorkspaceId()
    if (workspaceId === undefined) return undefined
    if (this.deviceChallenge.getActiveMember(deviceId) === undefined) return undefined
    this.sweepExpired()
    const ownedIds: string[] = []
    for (const [id, item] of this.deviceChallenges) {
      if (item.deviceId === deviceId) ownedIds.push(id)
    }
    while (ownedIds.length >= MAX_CHALLENGES_PER_DEVICE) {
      const oldestOwned = ownedIds.shift()
      if (oldestOwned !== undefined) this.deviceChallenges.delete(oldestOwned)
    }
    if (this.deviceChallenges.size >= MAX_PENDING_DEVICE_CHALLENGES) return undefined
    const challengeId = randomBytes(16).toString('base64url')
    const nonce = randomBytes(32).toString('base64url')
    const expiresAtMs = this.clock() + this.deviceChallengeTtlMs
    this.deviceChallenges.set(challengeId, { deviceId, workspaceId, nonce, expiresAtMs })
    return {
      challengeId,
      nonce,
      workspaceId,
      expiresAt: new Date(expiresAtMs).toISOString(),
    }
  }

  /** 原子消费挑战并验签设备 Ed25519 签名，通过后签发受 NS1 吊销约束的设备会话。 */
  verifyDeviceLoginChallenge(input: {
    challengeId: string
    deviceId: string
    signature: string
  }): WebSessionResult | undefined {
    if (this.deviceChallenge === undefined) return undefined
    const entry = this.deviceChallenges.get(input.challengeId)
    if (entry === undefined) return undefined
    this.deviceChallenges.delete(input.challengeId)
    if (this.clock() >= entry.expiresAtMs) return undefined
    if (entry.deviceId !== input.deviceId) return undefined
    const member = this.deviceChallenge.getActiveMember(input.deviceId)
    if (member === undefined) return undefined
    const ok = this.deviceChallenge.verifySignature({
      workspaceId: entry.workspaceId,
      deviceId: entry.deviceId,
      nonce: entry.nonce,
      signature: input.signature,
    })
    if (!ok) return undefined
    return this.createSession({
      kind: 'device',
      id: entry.deviceId,
      role: member.role,
      authMethod: 'device-challenge',
      displayName: member.label,
    })
  }

  verifySessionPrincipal(cookieValue: string): AuthPrincipal | undefined {
    const hash = sha256Hex(cookieValue)
    const entry = this.sessions.get(hash)
    if (entry === undefined) return undefined
    if (this.clock() >= entry.expiresAtMs) {
      this.sessions.delete(hash)
      return undefined
    }
    if (entry.principal.authMethod === 'device-challenge') {
      if (this.deviceChallenge === undefined) {
        this.sessions.delete(hash)
        return undefined
      }
      const member = this.deviceChallenge.getActiveMember(entry.principal.id)
      if (member === undefined) {
        this.sessions.delete(hash)
        return undefined
      }
      return {
        ...entry.principal,
        role: member.role,
        displayName: member.label,
      }
    }
    return entry.principal
  }

  verifySession(cookieValue: string): boolean {
    return this.verifySessionPrincipal(cookieValue) !== undefined
  }

  getAuthorityCookie(cookieValue: string): string | undefined {
    const entry = this.sessions.get(sha256Hex(cookieValue))
    if (entry === undefined || this.clock() >= entry.expiresAtMs) return undefined
    return entry.authorityCookie
  }

  logout(cookieValue: string): void {
    this.sessions.delete(sha256Hex(cookieValue))
  }

  private createSession(principal: AuthPrincipal, authorityCookie?: string): WebSessionResult {
    this.sweepExpired()
    while (this.sessions.size >= MAX_ACTIVE_SESSIONS) {
      const oldest = this.sessions.keys().next().value
      if (oldest === undefined) break
      this.sessions.delete(oldest)
    }
    const cookieValue = randomBytes(32).toString('base64url')
    const expiresAtMs = this.clock() + this.sessionTtlMs
    this.sessions.set(sha256Hex(cookieValue), {
      expiresAtMs,
      principal,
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
    for (const [k, v] of this.deviceChallenges) {
      if (now >= v.expiresAtMs) this.deviceChallenges.delete(k)
    }
  }
}
