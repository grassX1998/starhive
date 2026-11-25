import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { EnrollRequest, EnrollResponse } from '@starhive/protocol'

import type { Store } from './store.js'
import { nowIso, type Clock, type Logger } from './types.js'

export const ADMIN_COOKIE_NAME = 'starhive_session'

export interface AuthOptions {
  root: string
  adminToken?: string
  clock: Clock
  logger: Logger
  adminSessionTtlMs: number
  joinTokenTtlMs: number
}

export interface LoginSession {
  cookieValue: string
  expiresAt: string
}

export interface CreatedJoinToken {
  token: string
  expiresAt: string
}

export interface DeviceCredentials {
  deviceId: string
  secret: string
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

/** 令牌/密钥固定长度摘要比对：始终做 timingSafeEqual，长度固定为 32 字节。 */
function safeEqualDigest(candidate: string, expectedHex: string): boolean {
  const actual = sha256Buffer(candidate)
  const expected = Buffer.from(expectedHex, 'hex')
  if (expected.length !== actual.length) return false
  return timingSafeEqual(actual, expected)
}

export function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() !== name) continue
    const value = part.slice(eq + 1).trim()
    try {
      return decodeURIComponent(value)
    } catch {
      return value
    }
  }
  return undefined
}

export function buildSessionCookie(value: string, maxAgeSec: number, secure = false): string {
  const suffix = secure ? '; Secure' : ''
  return `${ADMIN_COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${suffix}`
}

export function clearSessionCookie(): string {
  return `${ADMIN_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`
}

/** 解析 `Authorization: Bearer <deviceId>.<secret>`。 */
export function parseDeviceAuthorization(header: string | undefined): DeviceCredentials | undefined {
  if (!header) return undefined
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match) return undefined
  const value = match[1] as string
  const dot = value.indexOf('.')
  if (dot <= 0 || dot === value.length - 1) return undefined
  return { deviceId: value.slice(0, dot), secret: value.slice(dot + 1) }
}

/**
 * 管理员与设备凭据。
 *
 * - 管理员令牌来自 `STARHIVE_ADMIN_TOKEN` / options，或首次启动生成的 0600 文件。
 * - cookie 会话只在库里保存 sha256，12h 过期。
 * - join token / deviceSecret 只保存 sha256；join token 由 Store 单条条件 UPDATE 原子消费。
 */
export class Auth {
  readonly adminTokenFile: string | null
  private readonly adminToken: string
  private readonly store: Store
  private readonly clock: Clock
  private readonly logger: Logger
  readonly adminSessionTtlMs: number
  readonly joinTokenTtlMs: number

  constructor(store: Store, options: AuthOptions) {
    this.store = store
    this.clock = options.clock
    this.logger = options.logger
    this.adminSessionTtlMs = options.adminSessionTtlMs
    this.joinTokenTtlMs = options.joinTokenTtlMs

    const fromOptions = options.adminToken ?? process.env.STARHIVE_ADMIN_TOKEN
    if (fromOptions !== undefined && fromOptions.trim() !== '') {
      this.adminToken = fromOptions
      this.adminTokenFile = null
      return
    }

    const stateDir = join(options.root, 'state')
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const file = join(stateDir, 'admin-token')
    this.adminTokenFile = file
    this.adminToken = this.readOrCreateAdminToken(file)
  }

  private readOrCreateAdminToken(file: string): string {
    try {
      const existing = readFileSync(file, 'utf8').trim()
      if (existing !== '') {
        try {
          chmodSync(file, 0o600)
        } catch {
          // 权限设置失败不阻断启动；文件本身仍是唯一读取路径。
        }
        this.logger.info(`admin token loaded from ${file}`)
        return existing
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }

    const generated = randomBytes(32).toString('base64url')
    try {
      writeFileSync(file, `${generated}\n`, { mode: 0o600, flag: 'wx' })
      this.logger.info(`admin token generated at ${file}`)
      return generated
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        const existing = readFileSync(file, 'utf8').trim()
        if (existing === '') throw new Error(`admin token file ${file} is empty`)
        this.logger.info(`admin token loaded from ${file}`)
        return existing
      }
      throw error
    }
  }

  verifyAdminToken(candidate: string): boolean {
    return safeEqualDigest(candidate, sha256Hex(this.adminToken))
  }

  /** 管理员令牌的单向摘要，仅用于检测 admin-token 文件是否变更，不用于对外认证。 */
  adminTokenFingerprint(): string {
    return sha256Hex(this.adminToken)
  }

  /** 为分布式节点派生 scrypt-v1 单向校验哈希（绝不暴露明文令牌）。 */
  deriveAdminScryptHash(salt: Buffer): Buffer {
    return scryptSync(this.adminToken, salt, 32, { N: 16384, r: 8, p: 1 })
  }

  login(candidate: string): LoginSession | undefined {
    if (!this.verifyAdminToken(candidate)) return undefined
    const cookieValue = randomBytes(32).toString('base64url')
    const now = this.clock()
    const expiresAt = new Date(now + this.adminSessionTtlMs).toISOString()
    this.store.createAdminSession({
      idHash: sha256Hex(cookieValue),
      createdAt: new Date(now).toISOString(),
      expiresAt,
    })
    return { cookieValue, expiresAt }
  }

  verifySession(cookieValue: string): boolean {
    return this.store.getAdminSession(sha256Hex(cookieValue), nowIso(this.clock)) !== undefined
  }

  logout(cookieValue: string): void {
    this.store.deleteAdminSession(sha256Hex(cookieValue))
  }

  createJoinToken(ttlMs = this.joinTokenTtlMs): CreatedJoinToken {
    const token = randomBytes(32).toString('base64url')
    const now = this.clock()
    const expiresAt = new Date(now + ttlMs).toISOString()
    this.store.createJoinToken({
      hash: sha256Hex(token),
      createdAt: new Date(now).toISOString(),
      expiresAt,
    })
    return { token, expiresAt }
  }

  /** 校验 join token 可用（未使用且未过期），不消费。 */
  isJoinTokenUsable(token: string): boolean {
    if (token === '') return false
    return this.store.isJoinTokenUsable(sha256Hex(token), nowIso(this.clock))
  }

  enroll(request: EnrollRequest): EnrollResponse | undefined {
    const deviceId = randomUUID()
    const deviceSecret = randomBytes(32).toString('base64url')
    const createdAt = nowIso(this.clock)
    const ok = this.store.enrollDevice({
      tokenHash: sha256Hex(request.token),
      now: createdAt,
      device: {
        id: deviceId,
        hostname: request.hostname,
        secretHash: sha256Hex(deviceSecret),
        createdAt,
        lastSeenAt: null,
        version: request.version,
        os: request.os,
        arch: request.arch,
        configRevApplied: null,
      },
    })
    if (!ok) return undefined
    return { deviceId, deviceSecret }
  }

  /**
   * 校验 broker 的 deviceSecret，返回设备行。
   * 设备不存在时也做一次等长摘要比对，避免通过耗时区分「设备不存在」与「密钥错误」。
   */
  verifyDevice(deviceId: string, secret: string) {
    const device = this.store.getDevice(deviceId)
    if (device === undefined) {
      safeEqualDigest(secret, sha256Hex(randomUUID()))
      return undefined
    }
    if (!safeEqualDigest(secret, device.secretHash)) return undefined
    return device
  }
}
