import { createHash, createSign } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  isHighPriorityTaskConfirmation,
  type DevicePushEndpoint,
  type HostAgentStreamEvent,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'

/** FCM Service Account 凭据固定路径（严格隔离于 `<root>/state/` 禁区，绝不入库、绝不经文件 API 暴露）。 */
export const FCM_SERVICE_ACCOUNT_REL_PATH = join('state', 'push', 'fcm-service-account.json')
export const DEFAULT_FCM_COOLDOWN_MS = 15_000
const DEFAULT_OAUTH_TOKEN_URI = 'https://oauth2.googleapis.com/token'
const FCM_MESSAGING_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging'
const ACCESS_TOKEN_REFRESH_MARGIN_MS = 60_000
const DEFAULT_HTTP_TIMEOUT_MS = 8_000

export interface FcmServiceAccount {
  project_id: string
  client_email: string
  private_key: string
  token_uri?: string
}

function parseFcmServiceAccount(raw: unknown): FcmServiceAccount | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const projectId = typeof obj.project_id === 'string' ? obj.project_id.trim() : ''
  const clientEmail = typeof obj.client_email === 'string' ? obj.client_email.trim() : ''
  const privateKey = typeof obj.private_key === 'string' ? obj.private_key : ''
  if (
    projectId.length === 0 ||
    projectId.length > 256 ||
    clientEmail.length === 0 ||
    clientEmail.length > 256 ||
    privateKey.length < 32
  ) {
    return null
  }
  let tokenUri: string | undefined
  if (obj.token_uri !== undefined) {
    if (typeof obj.token_uri !== 'string') return null
    try {
      const parsed = new URL(obj.token_uri)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
      tokenUri = obj.token_uri
    } catch {
      return null
    }
  }
  return {
    project_id: projectId,
    client_email: clientEmail,
    private_key: privateKey,
    ...(tokenUri !== undefined ? { token_uri: tokenUri } : {}),
  }
}

export interface FcmWakeupDataPayload {
  t: 'wake'
  ws: string
  seq: string
  ts: string
}

export interface FcmWakeupHttpV1Request {
  message: {
    token: string
    android: {
      priority: 'high'
      ttl: string
    }
    data: FcmWakeupDataPayload
  }
}

export interface FcmWakeupTarget {
  deviceId: string
  endpoint: DevicePushEndpoint
}

export type FcmFetchLike = (
  url: string,
  init: {
    method: 'POST'
    headers: Record<string, string>
    body: string
    signal?: AbortSignal
  },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>

export interface FcmWakeupSenderOptions {
  root: string
  workspaceId: string
  listEndpoints: () => readonly FcmWakeupTarget[]
  isDeviceActiveOnUi: (deviceId: string) => boolean
  cooldownMs?: number
  now?: () => number
  fetchImpl?: FcmFetchLike
  logger?: Logger
}

export interface FcmWakeupDispatchSummary {
  sent: string[]
  skippedActiveUi: string[]
  skippedCooldown: string[]
  failed: string[]
  disabled: boolean
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

/** 计算 16 位十六进制工作区哈希，供 Android 端校验唤醒目标，绝不泄露原始 workspaceId 或业务明文。 */
export function computeWorkspaceWakeHash(workspaceId: string): string {
  return createHash('sha256').update(workspaceId, 'utf8').digest('hex').slice(0, 16)
}

/** 构造严格零明文 FCM HTTP v1 纯数据唤醒载荷（无 notification 字段、无任何标题/正文/Bot 名/IP/密钥）。 */
export function buildFcmWakeupPayload(input: {
  token: string
  workspaceId: string
  seq: string
  ts: string
}): FcmWakeupHttpV1Request {
  return {
    message: {
      token: input.token,
      android: {
        priority: 'high',
        ttl: '60s',
      },
      data: {
        t: 'wake',
        ws: computeWorkspaceWakeHash(input.workspaceId),
        seq: input.seq,
        ts: input.ts,
      },
    },
  }
}

/** 使用 Service Account RSA 私钥签发 Google OAuth2 RS256 JWT Assertion。 */
export function signGoogleOAuthJwt(
  account: FcmServiceAccount,
  nowSec: number,
): string {
  const tokenUri = account.token_uri ?? DEFAULT_OAUTH_TOKEN_URI
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = base64UrlEncode(
    JSON.stringify({
      iss: account.client_email,
      scope: FCM_MESSAGING_SCOPE,
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  )
  const signingInput = `${header}.${claims}`
  const signer = createSign('RSA-SHA256')
  signer.update(signingInput, 'utf8')
  signer.end()
  const sig = base64UrlEncode(signer.sign(account.private_key))
  return `${signingInput}.${sig}`
}

/**
 * 判断一条 `bot.event` 是否包含需要唤醒后台 Android 设备的高优待办
 *（pending 高优任务确认或 pending 决策/审批请求）。
 */
export function isHighPriorityBotEventForWakeup(event: HostAgentStreamEvent): boolean {
  if (event.type !== 'state_board') return false
  const board = event.board
  if (board.pendingDecisions.length > 0) return true
  const confirmations = board.pendingTaskConfirmations ?? []
  return confirmations.some(
    item => item.state === 'pending' && isHighPriorityTaskConfirmation(item),
  )
}

/**
 * Broker 侧 FCM 零明文唤醒发送器：
 * - 从 `<root>/state/push/fcm-service-account.json` 加载 Service Account（缺失时静默禁用并打一次性 info 日志）；
 * - 通过 Google OAuth2 JWT 换取并缓存 Access Token，调用 FCM HTTP v1 API 发送 `priority: "high"` 纯数据唤醒指针；
 * - 按每设备 15s 冷却窗口限流，并自动跳过当前已有活跃 `/ws/ui` 连接的设备；
 * - 严格脱敏：任何日志与错误消息绝不包含 FCM token、private_key、JWT 或 access_token。
 */
export class FcmWakeupSender {
  readonly credentialPath: string
  private readonly workspaceId: string
  private readonly listEndpoints: () => readonly FcmWakeupTarget[]
  private readonly isDeviceActiveOnUi: (deviceId: string) => boolean
  private readonly cooldownMs: number
  private readonly now: () => number
  private readonly fetchImpl: FcmFetchLike
  private readonly logger: Logger
  private readonly serviceAccount: FcmServiceAccount | null
  private readonly lastSentAt = new Map<string, number>()
  private cachedAccessToken: { token: string; expiresAtMs: number } | null = null
  private wakeSeq = 0

  constructor(options: FcmWakeupSenderOptions) {
    this.credentialPath = join(options.root, FCM_SERVICE_ACCOUNT_REL_PATH)
    this.workspaceId = options.workspaceId
    this.listEndpoints = options.listEndpoints
    this.isDeviceActiveOnUi = options.isDeviceActiveOnUi
    this.cooldownMs = options.cooldownMs ?? DEFAULT_FCM_COOLDOWN_MS
    this.now = options.now ?? (() => Date.now())
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.logger = options.logger ?? silentLogger
    this.serviceAccount = this.loadServiceAccountOnce()
  }

  get enabled(): boolean {
    return this.serviceAccount !== null
  }

  private loadServiceAccountOnce(): FcmServiceAccount | null {
    if (!existsSync(this.credentialPath)) {
      this.logger.info(
        `FCM wakeup disabled: service account not configured at ${FCM_SERVICE_ACCOUNT_REL_PATH}`,
      )
      return null
    }
    try {
      const raw = readFileSync(this.credentialPath, 'utf8')
      const parsed = parseFcmServiceAccount(JSON.parse(raw))
      if (parsed === null) {
        this.logger.warn(
          `FCM wakeup disabled: invalid service account schema at ${FCM_SERVICE_ACCOUNT_REL_PATH}`,
        )
        return null
      }
      this.logger.info(`FCM wakeup enabled for project ${parsed.project_id}`)
      return parsed
    } catch {
      this.logger.warn(
        `FCM wakeup disabled: failed to read service account at ${FCM_SERVICE_ACCOUNT_REL_PATH}`,
      )
      return null
    }
  }

  /** 向当前无活跃 `/ws/ui` 连接且已过冷却期的已注册设备发送零明文唤醒指针。 */
  async notifyHighPriorityAttention(seqOverride?: string): Promise<FcmWakeupDispatchSummary> {
    const summary: FcmWakeupDispatchSummary = {
      sent: [],
      skippedActiveUi: [],
      skippedCooldown: [],
      failed: [],
      disabled: this.serviceAccount === null,
    }
    if (this.serviceAccount === null) return summary

    const targets = this.listEndpoints().filter(t => t.endpoint.kind === 'fcm')
    if (targets.length === 0) return summary

    const nowMs = Math.floor(this.now())
    const eligible: FcmWakeupTarget[] = []
    for (const target of targets) {
      if (this.isDeviceActiveOnUi(target.deviceId)) {
        summary.skippedActiveUi.push(target.deviceId)
        continue
      }
      const prev = this.lastSentAt.get(target.deviceId)
      if (prev !== undefined && nowMs - prev < this.cooldownMs) {
        summary.skippedCooldown.push(target.deviceId)
        continue
      }
      this.lastSentAt.set(target.deviceId, nowMs)
      eligible.push(target)
    }
    if (eligible.length === 0) return summary

    let accessToken: string
    try {
      accessToken = await this.getAccessToken(this.serviceAccount)
    } catch (error) {
      this.logger.warn(
        `FCM OAuth2 token exchange failed: ${error instanceof Error ? error.message : 'unknown_error'}`,
      )
      for (const target of eligible) summary.failed.push(target.deviceId)
      return summary
    }

    const seq = seqOverride ?? String(++this.wakeSeq)
    const ts = String(nowMs)
    const endpointUrl = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.serviceAccount.project_id)}/messages:send`

    await Promise.all(
      eligible.map(async target => {
        const payload = buildFcmWakeupPayload({
          token: target.endpoint.token,
          workspaceId: this.workspaceId,
          seq,
          ts,
        })
        try {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), DEFAULT_HTTP_TIMEOUT_MS)
          timer.unref?.()
          try {
            const res = await this.fetchImpl(endpointUrl, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json; charset=utf-8',
              },
              body: JSON.stringify(payload),
              signal: controller.signal,
            })
            if (res.ok) {
              summary.sent.push(target.deviceId)
            } else {
              // 绝不记录响应体中可能回显的任何敏感信息，仅记 HTTP 状态码与 deviceId
              this.logger.warn(
                `FCM wakeup send failed for device ${target.deviceId} (HTTP ${String(res.status)})`,
              )
              summary.failed.push(target.deviceId)
            }
          } finally {
            clearTimeout(timer)
          }
        } catch {
          this.logger.warn(`FCM wakeup network error for device ${target.deviceId}`)
          summary.failed.push(target.deviceId)
        }
      }),
    )

    return summary
  }

  private async getAccessToken(account: FcmServiceAccount): Promise<string> {
    const nowMs = Math.floor(this.now())
    if (
      this.cachedAccessToken !== null &&
      this.cachedAccessToken.expiresAtMs - ACCESS_TOKEN_REFRESH_MARGIN_MS > nowMs
    ) {
      return this.cachedAccessToken.token
    }

    const assertion = signGoogleOAuthJwt(account, Math.floor(nowMs / 1000))
    const tokenUri = account.token_uri ?? DEFAULT_OAUTH_TOKEN_URI
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString()

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), DEFAULT_HTTP_TIMEOUT_MS)
    timer.unref?.()
    try {
      const res = await this.fetchImpl(tokenUri, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
        signal: controller.signal,
      })
      if (!res.ok) {
        throw new Error(`HTTP ${String(res.status)}`)
      }
      const parsed = JSON.parse(await res.text()) as {
        access_token?: unknown
        expires_in?: unknown
      }
      if (typeof parsed.access_token !== 'string' || parsed.access_token.length === 0) {
        throw new Error('missing_access_token')
      }
      const expiresInSec =
        typeof parsed.expires_in === 'number' && parsed.expires_in > 0 ? parsed.expires_in : 3600
      this.cachedAccessToken = {
        token: parsed.access_token,
        expiresAtMs: nowMs + expiresInSec * 1000,
      }
      return parsed.access_token
    } finally {
      clearTimeout(timer)
    }
  }
}
