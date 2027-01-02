import { z } from 'zod'

import {
  deviceCapsSchema,
  httpUrlSchema,
  nonEmptyStringSchema,
  portSchema,
  projectSchema,
  proxyUrlSchema,
  timestampSchema,
  webBindModeSchema,
} from './common.js'
import { usageLedgerRecordSchema } from './usage.js'

/** 分布式 Mesh 节点默认端口。 */
export const DEFAULT_PEER_PORT = 8445
export const DEFAULT_WEB_PORT = 8443

export const WEB_PROXY_TARGET_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/
export const WEB_PROXY_QUERY_AUTH_PARAM_PATTERN = /^[A-Za-z0-9_-]{1,32}$/
export const WEB_PROXY_MAX_TARGETS = 32

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    if (part.length > 1 && part.startsWith('0')) return null
    const num = Number(part)
    if (!Number.isInteger(num) || num < 0 || num > 255) return null
    octets.push(num)
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!]
}

function isAllowedIpv4Octets([a, b]: [number, number, number, number]): boolean {
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 10) return true // 10.0.0.0/8 RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true // 192.168.0.0/16 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 Tailscale / CGNAT
  return false
}

/**
 * 严格校验反代上游 URL，防止 SSRF：
 * - 仅允许 `http:` / `https:` 且禁止内嵌用户名/密码；
 * - 仅允许 `localhost`、回环（`127.0.0.0/8` / `::1`）、RFC1918 私网、Tailscale CGNAT（`100.64.0.0/10`）及 IPv6 ULA（`fc00::/7`）；
 * - 拒绝所有公网 IP、域名、`0.0.0.0/8` 以及链路本地/云元数据地址（`169.254.0.0/16`、`fe80::/10`）。
 */
export function isAllowedProxyTargetUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (parsed.username !== '' || parsed.password !== '') return false
  const rawHost = parsed.hostname.toLowerCase()
  if (rawHost === '') return false
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true

  const ipv4 = parseIpv4Octets(host)
  if (ipv4 !== null) {
    return isAllowedIpv4Octets(ipv4)
  }

  // IPv4-mapped IPv6（如 ::ffff:100.64.0.5 或 URL 归一化后的 ::ffff:6440:5）
  if (host.startsWith('::ffff:')) {
    const tail = host.slice('::ffff:'.length)
    const mappedV4 = parseIpv4Octets(tail)
    if (mappedV4 !== null) return isAllowedIpv4Octets(mappedV4)
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail)
    if (hexMatch !== null) {
      const hi = Number.parseInt(hexMatch[1]!, 16)
      const lo = Number.parseInt(hexMatch[2]!, 16)
      return isAllowedIpv4Octets([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff])
    }
    return false
  }

  // IPv6 ULA fc00::/7（fcxx / fdxx）
  if (host.includes(':')) {
    const firstGroup = host.split(':')[0] ?? ''
    if (/^[0-9a-f]{1,4}$/.test(firstGroup)) {
      const firstVal = Number.parseInt(firstGroup, 16)
      if ((firstVal & 0xfe00) === 0xfc00) return true
    }
    return false
  }

  return false
}

export const webProxyTargetIdSchema = z
  .string()
  .regex(WEB_PROXY_TARGET_ID_PATTERN, 'proxy target id must match /^[a-z0-9][a-z0-9-]{0,47}$/')
export type WebProxyTargetId = z.infer<typeof webProxyTargetIdSchema>

export const webProxyTargetKindSchema = z.enum(['dsh', 'generic'])
export type WebProxyTargetKind = z.infer<typeof webProxyTargetKindSchema>

export const webProxyEmbedModeSchema = z.enum(['iframe', 'external-only'])
export type WebProxyEmbedMode = z.infer<typeof webProxyEmbedModeSchema>

export const webProxyTargetSourceSchema = z.enum(['local', 'cluster'])
export type WebProxyTargetSource = z.infer<typeof webProxyTargetSourceSchema>

const allowedProxyTargetUrlSchema = z
  .string()
  .url()
  .refine(
    isAllowedProxyTargetUrl,
    'URL must use http/https and point to loopback, RFC1918 private, Tailscale 100.64.0.0/10, or IPv6 ULA address',
  )

export const webProxyQueryAuthSchema = z
  .object({
    param: z
      .string()
      .regex(
        WEB_PROXY_QUERY_AUTH_PARAM_PATTERN,
        'queryAuth.param must match /^[A-Za-z0-9_-]{1,32}$/',
      ),
    label: z.string().trim().min(1).max(64).optional(),
    placeholder: z.string().trim().min(1).max(128).optional(),
  })
  .strict()
export type WebProxyQueryAuth = z.infer<typeof webProxyQueryAuthSchema>

export const webProxyDeviceEndpointSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    protocol: z.enum(['http', 'https']).default('http'),
    port: portSchema,
    basePath: z
      .string()
      .startsWith('/')
      .max(256)
      .refine(
        p => !p.startsWith('//') && !p.includes('?') && !p.includes('#'),
        'basePath must start with a single "/" and not contain query or fragment',
      )
      .default('/'),
    preferLoopback: z.boolean().default(false),
  })
  .strict()
export type WebProxyDeviceEndpoint = z.infer<typeof webProxyDeviceEndpointSchema>
export type WebProxyDeviceEndpointInput = z.input<typeof webProxyDeviceEndpointSchema>

export const webProxyTargetAuthSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }).strict(),
  z
    .object({
      type: z.literal('dsh-broker'),
      deviceId: nonEmptyStringSchema.optional(),
      dshHome: nonEmptyStringSchema.max(512).optional(),
    })
    .strict(),
])
export type WebProxyTargetAuth = z.infer<typeof webProxyTargetAuthSchema>

const webProxyTargetMutableShape = {
  label: z.string().trim().min(1).max(64),
  kind: webProxyTargetKindSchema.default('dsh'),
  targetUrl: allowedProxyTargetUrlSchema.optional(),
  healthPath: z.string().startsWith('/').max(256).default('/'),
  auth: webProxyTargetAuthSchema.optional(),
  group: z.string().trim().min(1).max(32).optional(),
  order: z.number().int().default(0),
  icon: z.string().trim().min(1).max(8).optional(),
  description: z.string().trim().min(1).max(160).optional(),
  embedMode: webProxyEmbedModeSchema.default('iframe'),
  directUrl: allowedProxyTargetUrlSchema.optional(),
  allowUpstreamAuthorization: z.boolean().default(false),
  queryAuth: webProxyQueryAuthSchema.optional(),
  deviceEndpoint: webProxyDeviceEndpointSchema.optional(),
}

function hasTargetUrlOrDeviceEndpoint(val: {
  targetUrl?: string | undefined
  deviceEndpoint?: unknown
}): boolean {
  return val.targetUrl !== undefined || val.deviceEndpoint !== undefined
}

export const webProxyTargetSchema = z
  .object({
    id: webProxyTargetIdSchema,
    ...webProxyTargetMutableShape,
  })
  .strict()
  .refine(hasTargetUrlOrDeviceEndpoint, {
    message: 'either targetUrl or deviceEndpoint must be provided',
    path: ['targetUrl'],
  })
export type WebProxyTarget = z.infer<typeof webProxyTargetSchema>
export type WebProxyTargetInput = z.input<typeof webProxyTargetSchema>

/**
 * 解析反代目标的有效上游鉴权策略：
 * - 显式配置了 `auth` 时以显式配置为准（`{ type: 'none' }` 可关闭自动授权）；
 * - 省略 `auth` 且 `kind === 'dsh'` 时默认启用 `{ type: 'dsh-broker' }`（零配置免密，失败静默降级）。
 */
export function effectiveProxyTargetAuth(
  target: Pick<WebProxyTargetInput, 'kind' | 'auth'>,
): WebProxyTargetAuth {
  if (target.auth !== undefined) return target.auth
  return (target.kind ?? 'dsh') === 'dsh' ? { type: 'dsh-broker' } : { type: 'none' }
}

/** 公开反代目标视图（绝不泄露 targetUrl / deviceId / dshHome / deviceEndpoint / auth）。 */
export const webProxyPublicTargetSchema = z.object({
  id: webProxyTargetIdSchema,
  label: z.string().trim().min(1).max(64),
  kind: webProxyTargetKindSchema,
  mountPath: z.string().startsWith('/proxy/').endsWith('/'),
  autoAuth: z.boolean().optional(),
  group: z.string().trim().min(1).max(32).optional(),
  order: z.number().int().optional(),
  icon: z.string().trim().min(1).max(8).optional(),
  description: z.string().trim().min(1).max(160).optional(),
  embedMode: webProxyEmbedModeSchema.optional(),
  directUrl: allowedProxyTargetUrlSchema.optional(),
  queryAuth: webProxyQueryAuthSchema.optional(),
  source: webProxyTargetSourceSchema.optional(),
  resolved: z.boolean().optional(),
})
export type WebProxyPublicTarget = z.infer<typeof webProxyPublicTargetSchema>

export const webProxyTargetsResponseSchema = z.object({
  targets: z.array(webProxyPublicTargetSchema).max(WEB_PROXY_MAX_TARGETS),
})
export type WebProxyTargetsResponse = z.infer<typeof webProxyTargetsResponseSchema>

export const webProxyHealthResponseSchema = z.object({
  id: webProxyTargetIdSchema,
  online: z.boolean(),
  statusCode: z.number().int().min(100).max(599).optional(),
  authRequired: z.boolean().optional(),
  latencyMs: z.number().int().nonnegative(),
  checkedAt: timestampSchema,
  error: z.string().max(256).optional(),
})
export type WebProxyHealthResponse = z.infer<typeof webProxyHealthResponseSchema>

export const webProxyBatchHealthResponseSchema = z.object({
  results: z.array(webProxyHealthResponseSchema).max(WEB_PROXY_MAX_TARGETS),
  checkedAt: timestampSchema,
})
export type WebProxyBatchHealthResponse = z.infer<typeof webProxyBatchHealthResponseSchema>

/** 管理员配置视图反代目标条目（仅受 canWrite 保护的 /api/proxy/config/targets 返回）。 */
export const webProxyConfigTargetSchema = z
  .object({
    id: webProxyTargetIdSchema,
    ...webProxyTargetMutableShape,
    source: webProxyTargetSourceSchema,
    resolved: z.boolean().optional(),
    resolvedTargetUrl: allowedProxyTargetUrlSchema.optional(),
    unresolvedReason: z.string().max(256).optional(),
  })
  .strict()
  .refine(hasTargetUrlOrDeviceEndpoint, {
    message: 'either targetUrl or deviceEndpoint must be provided',
    path: ['targetUrl'],
  })
export type WebProxyConfigTarget = z.infer<typeof webProxyConfigTargetSchema>

export const webProxyConfigTargetsResponseSchema = z.object({
  targets: z.array(webProxyConfigTargetSchema).max(WEB_PROXY_MAX_TARGETS),
})
export type WebProxyConfigTargetsResponse = z.infer<typeof webProxyConfigTargetsResponseSchema>

export const webProxyTargetUpsertRequestSchema = z
  .object({
    id: webProxyTargetIdSchema.optional(),
    ...webProxyTargetMutableShape,
  })
  .strict()
  .refine(hasTargetUrlOrDeviceEndpoint, {
    message: 'either targetUrl or deviceEndpoint must be provided',
    path: ['targetUrl'],
  })
export type WebProxyTargetUpsertRequest = z.infer<typeof webProxyTargetUpsertRequestSchema>
export type WebProxyTargetUpsertRequestInput = z.input<typeof webProxyTargetUpsertRequestSchema>

export const webProxyTargetUpsertResponseSchema = z.object({
  target: webProxyConfigTargetSchema,
})
export type WebProxyTargetUpsertResponse = z.infer<typeof webProxyTargetUpsertResponseSchema>

export const webProxyTargetDeleteResponseSchema = z.object({
  ok: z.literal(true),
  id: webProxyTargetIdSchema,
})
export type WebProxyTargetDeleteResponse = z.infer<typeof webProxyTargetDeleteResponseSchema>

/** 节点本地 Web 服务配置。 */
export const nodeWebConfigSchema = z
  .object({
    enabled: z.boolean(),
    bind: webBindModeSchema,
    port: portSchema,
    proxyTargets: z
      .array(webProxyTargetSchema)
      .max(WEB_PROXY_MAX_TARGETS)
      .refine(
        items => new Set(items.map(item => item.id)).size === items.length,
        'duplicate proxy target ids are not allowed',
      )
      .optional(),
  })
  .strict()

export type NodeWebConfig = z.infer<typeof nodeWebConfigSchema>

/** Authority 下发的管理员口令单向校验器（绝不广播明文令牌）。 */
export const adminAuthVerifierSchema = z
  .object({
    scheme: z.literal('scrypt-v1'),
    salt: nonEmptyStringSchema,
    hash: nonEmptyStringSchema,
    rev: z.number().int().nonnegative(),
  })
  .strict()

export type AdminAuthVerifier = z.infer<typeof adminAuthVerifierSchema>

/** 节点特性标识（前向兼容）：允许未来版本新增 feature，消费侧按 `isBrokerFeature` 过滤。 */
const brokerFeatureNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9._-]+$/)

/** 签名 Peer 目录中的单台设备条目。 */
export const peerDirectoryEntrySchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    hostname: nonEmptyStringSchema,
    os: nonEmptyStringSchema,
    arch: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
    home: nonEmptyStringSchema.optional(),
    tailnetIp: nonEmptyStringSchema.optional(),
    tailnetName: nonEmptyStringSchema.optional(),
    /** 0 表示旧版设备尚未开启 Peer Server。 */
    peerPort: z.number().int().min(0).max(65535),
    webEnabled: z.boolean(),
    webBind: webBindModeSchema.optional(),
    webPort: portSchema.optional(),
    features: z.array(brokerFeatureNameSchema).max(128),
    caps: deviceCapsSchema,
    lastSeenAt: timestampSchema.nullable(),
  })
  .strict()

export type PeerDirectoryEntry = z.infer<typeof peerDirectoryEntrySchema>

/** 已吊销设备条目（全网 Peer 据此立即踢除并拒绝 mTLS 握手）。 */
export const revokedDeviceEntrySchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    revokedAt: timestampSchema,
    reason: z.string().max(256).optional(),
  })
  .strict()

export type RevokedDeviceEntry = z.infer<typeof revokedDeviceEntrySchema>

/** Peer 目录明文载荷（经规范 JSON 序列化后由 Authority Ed25519 私钥签名）。 */
export const peerDirectoryDocumentSchema = z
  .object({
    version: z.literal(1),
    epoch: z.number().int().nonnegative(),
    generatedAt: timestampSchema,
    expiresAt: timestampSchema,
    authorityUrl: nonEmptyStringSchema.optional(),
    adminAuth: adminAuthVerifierSchema,
    devices: z.array(peerDirectoryEntrySchema),
    revoked: z.array(revokedDeviceEntrySchema),
  })
  .strict()

export type PeerDirectoryDocument = z.infer<typeof peerDirectoryDocumentSchema>

/** 签名后的 Peer 目录信封（GET /api/directory 与 directory.sync 共用）。 */
export const signedPeerDirectorySchema = z
  .object({
    payload: nonEmptyStringSchema,
    signature: nonEmptyStringSchema,
  })
  .strict()

export type SignedPeerDirectory = z.infer<typeof signedPeerDirectorySchema>

/** 存量设备无感领证请求（POST /api/certs/bootstrap，凭现有 Bearer 鉴权）。 */
export const certBootstrapRequestSchema = z
  .object({
    csrPem: nonEmptyStringSchema,
    tailnetIp: nonEmptyStringSchema.optional(),
    tailnetName: nonEmptyStringSchema.optional(),
    peerPort: z.number().int().min(0).max(65535).optional(),
    webEnabled: z.boolean().optional(),
    webBind: webBindModeSchema.optional(),
    webPort: portSchema.optional(),
  })
  .strict()

export type CertBootstrapRequest = z.infer<typeof certBootstrapRequestSchema>

/** 设备证书续签请求（POST /api/certs/renew）。 */
export const certRenewRequestSchema = z
  .object({
    csrPem: nonEmptyStringSchema,
    tailnetIp: nonEmptyStringSchema.optional(),
    tailnetName: nonEmptyStringSchema.optional(),
    peerPort: z.number().int().min(0).max(65535).optional(),
    webEnabled: z.boolean().optional(),
    webBind: webBindModeSchema.optional(),
    webPort: portSchema.optional(),
  })
  .strict()

export type CertRenewRequest = z.infer<typeof certRenewRequestSchema>

/** 证书签发/续签响应。 */
export const certIssueResponseSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    certPem: nonEmptyStringSchema,
    caPem: nonEmptyStringSchema,
    serial: nonEmptyStringSchema,
    expiresAt: timestampSchema,
    authorityPublicKeyPem: nonEmptyStringSchema,
    directory: signedPeerDirectorySchema,
  })
  .strict()

export type CertIssueResponse = z.infer<typeof certIssueResponseSchema>

/** 本机 `starhive web open` 一次性登录票据核销请求（POST /api/login/ticket）。 */
export const loginTicketRequestSchema = z
  .object({
    ticket: nonEmptyStringSchema.max(512),
  })
  .strict()

export type LoginTicketRequest = z.infer<typeof loginTicketRequestSchema>

// ---------------------------------------------------------------------------
// mesh.v1 Peer/Broker RPC Schema
// ---------------------------------------------------------------------------

export const peerProjectItemSchema = z
  .object({
    path: nonEmptyStringSchema,
    addedAt: timestampSchema,
  })
  .strict()

export type PeerProjectItem = z.infer<typeof peerProjectItemSchema>

export const projectsListResponseSchema = z
  .object({
    projects: z.array(peerProjectItemSchema),
  })
  .strict()

export type ProjectsListResponse = z.infer<typeof projectsListResponseSchema>

export const projectPathBodySchema = z
  .object({
    path: nonEmptyStringSchema,
  })
  .strict()

export type ProjectPathBody = z.infer<typeof projectPathBodySchema>

export const projectAddResponseSchema = z
  .object({
    project: peerProjectItemSchema,
  })
  .strict()

export type ProjectAddResponse = z.infer<typeof projectAddResponseSchema>

export const projectsChangedBodySchema = z
  .object({
    projects: z.array(peerProjectItemSchema),
  })
  .strict()

export type ProjectsChangedBody = z.infer<typeof projectsChangedBodySchema>

export const nodeWebConfigSetBodySchema = z
  .object({
    enabled: z.boolean().optional(),
    bind: webBindModeSchema.optional(),
    port: portSchema.optional(),
  })
  .strict()

export type NodeWebConfigSetBody = z.infer<typeof nodeWebConfigSetBodySchema>

export const nodeWebConfigResponseSchema = z.object({
  config: nodeWebConfigSchema,
  urls: z.array(nonEmptyStringSchema),
})

export type NodeWebConfigResponse = z.infer<typeof nodeWebConfigResponseSchema>

export const peerUsageQueryBodySchema = z
  .object({
    sinceMs: z.number().int().nonnegative().optional(),
  })
  .strict()

export type PeerUsageQueryBody = z.infer<typeof peerUsageQueryBodySchema>

export const peerUsageQueryResponseSchema = z
  .object({
    records: z.array(usageLedgerRecordSchema),
  })
  .strict()

export type PeerUsageQueryResponse = z.infer<typeof peerUsageQueryResponseSchema>

export const directorySyncBodySchema = z
  .object({
    directory: signedPeerDirectorySchema,
  })
  .strict()

export type DirectorySyncBody = z.infer<typeof directorySyncBodySchema>

/** Zero-Hub 节点直连 GitHub Release 三件套热更新 RPC 请求体。 */
export const brokerDirectUpdateBodySchema = z
  .object({
    updateId: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
    tgzUrl: httpUrlSchema,
    manifestUrl: httpUrlSchema,
    sigUrl: httpUrlSchema,
    proxyUrl: proxyUrlSchema.optional(),
    allowDowngrade: z.boolean().optional(),
    expectedFromVersion: nonEmptyStringSchema.optional(),
  })
  .strict()

export type BrokerDirectUpdateBody = z.infer<typeof brokerDirectUpdateBodySchema>

/** 目标节点原地签发上游反代短效鉴权凭据 RPC 请求体（原始密钥永不离机）。 */
export const proxyIssueUpstreamAuthBodySchema = z
  .object({
    kind: z.literal('dsh'),
    authority: nonEmptyStringSchema.max(256),
    dshHome: nonEmptyStringSchema.max(512).optional(),
  })
  .strict()
export type ProxyIssueUpstreamAuthBody = z.infer<typeof proxyIssueUpstreamAuthBodySchema>

/** 目标节点原地签发上游反代短效鉴权凭据 RPC 响应体。 */
export const proxyIssueUpstreamAuthResponseSchema = z
  .object({
    cookieName: z.string().regex(/^dsh-auth-[A-Za-z0-9_-]{1,128}$/),
    cookieValue: z.string().min(1).max(2048),
    expiresAt: timestampSchema,
  })
  .strict()
export type ProxyIssueUpstreamAuthResponse = z.infer<typeof proxyIssueUpstreamAuthResponseSchema>

export {
  ACCOUNT_LEND_ERROR_CODES,
  ACCOUNT_REVOKE_REASONS,
  SENSITIVE_PEER_RPC_OPS,
  accountAdoptLocalBodySchema,
  accountAdoptLocalPeerResponseSchema,
  accountLendAgyResponseSchema,
  accountLendBodySchema,
  accountLendCodexResponseSchema,
  accountLendCodexTokensSchema,
  accountLendResponseSchema,
  accountRevokeBodySchema,
  accountRevokeReasonSchema,
  accountRevokeResponseSchema,
  accountStatusBodySchema,
  accountStatusResponseSchema,
  containsRefreshTokenField,
  type AccountAdoptLocalBody,
  type AccountAdoptLocalPeerResponse,
  type AccountLendAgyResponse,
  type AccountLendBody,
  type AccountLendCodexResponse,
  type AccountLendErrorCode,
  type AccountLendResponse,
  type AccountRevokeBody,
  type AccountRevokeReason,
  type AccountRevokeResponse,
  type AccountStatusBody,
  type AccountStatusResponse,
} from './accountMesh.js'

/** 辅助：把单设备本地项目列表转为带 deviceId 的 Project 数组。 */
export function peerProjectsToProjects(
  deviceId: string,
  items: readonly PeerProjectItem[],
): z.infer<typeof projectSchema>[] {
  return items.map(item => ({ deviceId, path: item.path, addedAt: item.addedAt }))
}
