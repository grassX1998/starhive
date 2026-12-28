import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto'

import {
  workspacePairStatusResponseSchema,
  workspacePairSubmitRequestSchema,
  workspacePairSubmitResponseSchema,
  workspacePairingTokenV1PayloadSchema,
  workspacePairingTokenV2PayloadSchema,
  type PairingEndpoint,
  type WorkspacePairStatusResponse,
  type WorkspacePairSubmitRequest,
  type WorkspacePairSubmitResponse,
  type WorkspacePairingTokenPayload,
} from '@starhive/protocol'

import { sha256Hex } from './canonical.js'
import type { WorkspaceRuntime } from './runtime.js'

export const PAIRING_TOKEN_V1_PREFIX = 'starhive-pair-v1:'
export const PAIRING_TOKEN_V2_PREFIX = 'starhive-pair-v2:'
export const PAIRING_TOKEN_PREFIX = PAIRING_TOKEN_V1_PREFIX
const MAX_PAIR_POLL_SESSIONS = 64
const PAIR_RATE_WINDOW_MS = 60_000
const MAX_SUBMIT_REQS_PER_IP = 10
const MAX_SUBMIT_REQS_GLOBAL = 30
const MAX_POLL_REQS_PER_IP = 60
const MAX_POLL_REQS_GLOBAL = 240
const MAX_POLL_TTL_MS = 15 * 60_000
const MAX_RATE_BUCKETS = 512

interface PairPollEntry {
  requestId: string
  deviceId: string
  signPubKey: string
  sasCode: string
  expiresAt: string
  expiresAtMs: number
  pollTokenDigest: Buffer
}

export class PairingHttpError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'PairingHttpError'
    this.status = status
    this.code = code
  }
}

/** 计算 X.509 证书（PEM 或 DER Buffer）的 SPKI SHA-256 钉扎值（`sha256//<base64>`）。 */
export function computeCertSpkiPin(certPemOrDer: string | Buffer): string {
  const cert = new X509Certificate(certPemOrDer)
  const spki = cert.publicKey.export({ type: 'spki', format: 'der' })
  return `sha256//${createHash('sha256').update(spki).digest('base64')}`
}

/** 编码一体化配对邀请令牌（按 `payload.v` 自动输出 `starhive-pair-v2:` 或 `starhive-pair-v1:`）。 */
export function encodePairingToken(payload: WorkspacePairingTokenPayload): string {
  if (payload.v === 2) {
    // 压缩二维码体积：当 webServerPin 与 serverPin 一致时省略 webServerPin（客户端默认回退 serverPin）。
    const compact =
      payload.webServerPin !== undefined && payload.webServerPin === payload.serverPin
        ? { ...payload, webServerPin: undefined }
        : payload
    if (compact.webServerPin === undefined) delete compact.webServerPin
    const validated = workspacePairingTokenV2PayloadSchema.parse(compact)
    const encoded = Buffer.from(JSON.stringify(validated), 'utf8').toString('base64url')
    return `${PAIRING_TOKEN_V2_PREFIX}${encoded}`
  }
  const validated = workspacePairingTokenV1PayloadSchema.parse(payload)
  const encoded = Buffer.from(JSON.stringify(validated), 'utf8').toString('base64url')
  return `${PAIRING_TOKEN_V1_PREFIX}${encoded}`
}

/** 解码并严格校验一体化配对邀请令牌（支持 `starhive-pair-v2:` 并向后兼容 `starhive-pair-v1:`）。 */
export function decodePairingToken(raw: string): WorkspacePairingTokenPayload {
  const trimmed = raw.trim()
  let version: 1 | 2
  let encoded: string
  if (trimmed.startsWith(PAIRING_TOKEN_V2_PREFIX)) {
    version = 2
    encoded = trimmed.slice(PAIRING_TOKEN_V2_PREFIX.length)
  } else if (trimmed.startsWith(PAIRING_TOKEN_V1_PREFIX)) {
    version = 1
    encoded = trimmed.slice(PAIRING_TOKEN_V1_PREFIX.length)
  } else {
    throw new PairingHttpError(400, 'BAD_REQUEST', 'invalid pairing token prefix')
  }
  if (encoded.length === 0 || encoded.length > 4096) {
    throw new PairingHttpError(400, 'BAD_REQUEST', 'invalid pairing token length')
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as unknown
  } catch {
    throw new PairingHttpError(400, 'BAD_REQUEST', 'malformed pairing token payload')
  }
  const result =
    version === 2
      ? workspacePairingTokenV2PayloadSchema.safeParse(parsedJson)
      : workspacePairingTokenV1PayloadSchema.safeParse(parsedJson)
  if (!result.success) {
    throw new PairingHttpError(400, 'BAD_REQUEST', 'invalid pairing token schema')
  }
  return result.data
}

/** 提取配对载荷中的全部候选端点（v2 优先 LAN 直连，再去重合并 Tailnet 端点）。 */
export function collectPairingEndpoints(token: WorkspacePairingTokenPayload): PairingEndpoint[] {
  const out: PairingEndpoint[] = []
  const seen = new Set<string>()
  const push = (ep: PairingEndpoint): void => {
    const key = `${ep.host}:${ep.port}`
    if (!seen.has(key)) {
      seen.add(key)
      out.push(ep)
    }
  }
  if (token.v === 2 && token.lanEndpoints !== undefined) {
    for (const ep of token.lanEndpoints) push(ep)
  }
  for (const ep of token.endpoints) push(ep)
  return out
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

class PairRateBucket {
  private readonly ipHits = new Map<string, number[]>()
  private globalHits: number[] = []
  private readonly perIpMax: number
  private readonly globalMax: number
  private readonly clock: () => number

  constructor(perIpMax: number, globalMax: number, clock: () => number) {
    this.perIpMax = perIpMax
    this.globalMax = globalMax
    this.clock = clock
  }

  checkOnly(remoteIp: string): void {
    const cutoff = this.clock() - PAIR_RATE_WINDOW_MS
    this.globalHits = this.globalHits.filter(ts => ts > cutoff)
    if (this.globalHits.length >= this.globalMax) {
      throw new PairingHttpError(429, 'UNAUTHORIZED', 'pairing endpoint rate limit exceeded')
    }
    const ipKey = remoteIp.length > 0 ? remoteIp : 'unknown'
    const fresh = (this.ipHits.get(ipKey) ?? []).filter(ts => ts > cutoff)
    if (fresh.length >= this.perIpMax) {
      this.ipHits.set(ipKey, fresh)
      throw new PairingHttpError(429, 'UNAUTHORIZED', 'too many pairing requests from this IP')
    }
  }

  consume(remoteIp: string): void {
    const now = this.clock()
    const cutoff = now - PAIR_RATE_WINDOW_MS
    this.globalHits = this.globalHits.filter(ts => ts > cutoff)
    if (this.globalHits.length >= this.globalMax) {
      throw new PairingHttpError(429, 'UNAUTHORIZED', 'pairing endpoint rate limit exceeded')
    }
    const ipKey = remoteIp.length > 0 ? remoteIp : 'unknown'
    const fresh = (this.ipHits.get(ipKey) ?? []).filter(ts => ts > cutoff)
    if (fresh.length >= this.perIpMax) {
      this.ipHits.set(ipKey, fresh)
      throw new PairingHttpError(429, 'UNAUTHORIZED', 'too many pairing requests from this IP')
    }
    fresh.push(now)
    this.ipHits.delete(ipKey)
    this.ipHits.set(ipKey, fresh)
    this.globalHits.push(now)
    while (this.ipHits.size > MAX_RATE_BUCKETS) {
      const oldest = this.ipHits.keys().next().value
      if (oldest === undefined) break
      this.ipHits.delete(oldest)
    }
  }
}

/**
 * `:8445` PeerServer 侧未认证配对会话注册表：
 * - 分离双限流桶：未认证 `submit` 与非法 `pollToken` 严控 10/min per IP + 30/min global，
 *   持有合法 `pollToken` 的状态轮询独立配额 60/min per IP，保障用户充裕时间核对 6 位 SAS 码；
 * - 校验一次性 `inviteCode` 与 `SignedJoinRequest` 签名后写入 NS3 并签发内存 `pollToken`；
 * - 审批通过时单次下发初始 `WorkspaceSnapshot` + `trustKeys`，随后立即作废 `pollToken`。
 */
export class PairSessionRegistry {
  private readonly clock: () => number
  private readonly pollSessions = new Map<string, PairPollEntry>()
  private readonly submitLimiter: PairRateBucket
  private readonly pollLimiter: PairRateBucket

  constructor(options: { clock?: () => number } = {}) {
    this.clock = options.clock ?? Date.now
    this.submitLimiter = new PairRateBucket(
      MAX_SUBMIT_REQS_PER_IP,
      MAX_SUBMIT_REQS_GLOBAL,
      this.clock,
    )
    this.pollLimiter = new PairRateBucket(MAX_POLL_REQS_PER_IP, MAX_POLL_REQS_GLOBAL, this.clock)
  }

  get activePollSessionCount(): number {
    this.sweepExpired()
    return this.pollSessions.size
  }

  /** 在读取未认证 POST body 前执行前置限流检查，抵御高频大包洪水。 */
  precheckSubmit(remoteIp: string): void {
    this.submitLimiter.checkOnly(remoteIp)
  }

  async submit(input: {
    workspace: WorkspaceRuntime
    rawBody: unknown
    remoteIp: string
  }): Promise<WorkspacePairSubmitResponse> {
    this.submitLimiter.consume(input.remoteIp)
    const parsed = workspacePairSubmitRequestSchema.safeParse(input.rawBody)
    if (!parsed.success) {
      throw new PairingHttpError(400, 'BAD_REQUEST', 'invalid pair submit payload')
    }
    const { inviteCode, request }: WorkspacePairSubmitRequest = parsed.data
    if (request.data.workspaceId !== input.workspace.workspaceId) {
      throw new PairingHttpError(403, 'UNAUTHORIZED', 'workspaceId mismatch')
    }
    if (request.data.inviteHash !== sha256Hex(inviteCode)) {
      throw new PairingHttpError(403, 'UNAUTHORIZED', 'inviteCode hash mismatch')
    }

    try {
      await input.workspace.acceptJoinRequest(request)
    } catch (error) {
      const code = (error as { code?: string })?.code ?? ''
      const message = error instanceof Error ? error.message : String(error)
      if (
        code === 'INVALID_INVITE' ||
        code === 'INVALID_INVITE_CODE' ||
        code === 'INVALID_JOIN_REQUEST' ||
        code === 'INVALID_SIGNATURE' ||
        code === 'DEVICE_REVOKED' ||
        code === 'WORKSPACE_MISMATCH'
      ) {
        throw new PairingHttpError(403, 'UNAUTHORIZED', message)
      }
      if (
        code === 'JOIN_QUEUE_FULL' ||
        code === 'ALREADY_MEMBER' ||
        code === 'DEVICE_ALREADY_KNOWN'
      ) {
        throw new PairingHttpError(409, 'CONFLICT', message)
      }
      throw new PairingHttpError(400, 'BAD_REQUEST', message)
    }

    this.sweepExpired()
    while (this.pollSessions.size >= MAX_PAIR_POLL_SESSIONS) {
      const oldest = this.pollSessions.keys().next().value
      if (oldest === undefined) break
      this.pollSessions.delete(oldest)
    }

    const pollToken = randomBytes(32).toString('base64url')
    const now = this.clock()
    const rawExpiresAtMs = Date.parse(request.data.expiresAt)
    const clampedExpiresAtMs = Number.isFinite(rawExpiresAtMs)
      ? Math.min(rawExpiresAtMs, now + MAX_POLL_TTL_MS)
      : now + MAX_POLL_TTL_MS
    const expiresAtIso = new Date(clampedExpiresAtMs).toISOString()

    this.pollSessions.set(request.data.requestId, {
      requestId: request.data.requestId,
      deviceId: request.data.deviceId,
      signPubKey: request.data.signPubKey,
      sasCode: request.data.sasCode,
      expiresAt: expiresAtIso,
      expiresAtMs: clampedExpiresAtMs,
      pollTokenDigest: sha256Digest(pollToken),
    })

    return workspacePairSubmitResponseSchema.parse({
      requestId: request.data.requestId,
      sasCode: request.data.sasCode,
      status: 'pending',
      expiresAt: expiresAtIso,
      pollToken,
    })
  }

  async getStatus(input: {
    workspace: WorkspaceRuntime
    requestId: string
    pollToken: string | undefined
    remoteIp: string
    readTrustKeys: () => Promise<string[]>
  }): Promise<WorkspacePairStatusResponse> {
    if (input.pollToken === undefined || input.pollToken.length === 0) {
      this.submitLimiter.consume(input.remoteIp)
      throw new PairingHttpError(401, 'UNAUTHORIZED', 'missing poll token')
    }
    const entry = this.pollSessions.get(input.requestId)
    if (entry === undefined) {
      this.submitLimiter.consume(input.remoteIp)
      throw new PairingHttpError(404, 'NOT_FOUND', 'pairing request not found')
    }
    const candidateDigest = sha256Digest(input.pollToken)
    if (!timingSafeEqual(candidateDigest, entry.pollTokenDigest)) {
      this.submitLimiter.consume(input.remoteIp)
      throw new PairingHttpError(401, 'UNAUTHORIZED', 'invalid poll token')
    }

    // 仅在 pollToken 校验通过后计入正常轮询桶（60/min），无效令牌消耗严格防爆破桶。
    this.pollLimiter.consume(input.remoteIp)

    const snap = input.workspace.store.getSnapshot()
    const member = snap.ns1.members[entry.deviceId]
    if (
      member !== undefined &&
      !input.workspace.isRevoked(entry.deviceId) &&
      member.data.signPubKey === entry.signPubKey &&
      (member.data.role === 'member' ||
        member.data.role === 'trusted' ||
        member.data.role === 'untrusted')
    ) {
      this.pollSessions.delete(input.requestId)
      const trustKeys = (await input.readTrustKeys().catch(() => [])).filter(k => k.trim() !== '')
      return workspacePairStatusResponseSchema.parse({
        status: 'approved',
        role: 'member',
        snapshot: snap,
        trustKeys,
      })
    }

    const rejected = snap.ns3.rejected[entry.requestId]
    if (rejected !== undefined) {
      this.pollSessions.delete(input.requestId)
      return workspacePairStatusResponseSchema.parse({
        status: 'rejected',
        ...(rejected.data.reason !== undefined ? { reason: rejected.data.reason } : {}),
      })
    }

    if (this.clock() >= entry.expiresAtMs) {
      this.pollSessions.delete(input.requestId)
      return workspacePairStatusResponseSchema.parse({ status: 'expired' })
    }

    return workspacePairStatusResponseSchema.parse({
      status: 'pending',
      sasCode: entry.sasCode,
      expiresAt: entry.expiresAt,
    })
  }

  private sweepExpired(): void {
    const now = this.clock()
    for (const [id, entry] of this.pollSessions) {
      if (now >= entry.expiresAtMs) this.pollSessions.delete(id)
    }
  }
}
