import { z } from 'zod'

import { artifactKindSchema, protocolRangeSchema, sha256Schema } from '../artifacts.js'
import {
  brokerConfigParamsSchema,
  brokerConfigSchema,
  creatableSessionKindSchema,
  deviceStatusSchema,
  deviceSummarySchema,
  nonEmptyStringSchema,
  okResponseSchema,
  portSchema,
  sessionInfoSchema,
  timestampSchema,
  updateAvailableSchema,
  updateRecordSchema,
  updateStatusSchema,
  webBindModeSchema,
} from '../common.js'
import { MAX_DEVICE_NAME_CHARS } from '../constants.js'
import { protocolErrorSchema } from '../errors.js'
import { signedPeerDirectorySchema } from '../mesh.js'
import { workspaceIdSchema, workspaceRoleSchema } from '../workspace.js'

/** Phase 0 统一认证方式与主体抽象（支持未来平滑扩展 OIDC / Passkey）。 */
export const authMethodSchema = z.enum([
  'desktop-ipc',
  'device-challenge',
  'token',
  'ticket',
  'oidc',
  'passkey',
])
export type AuthMethod = z.infer<typeof authMethodSchema>

export const authPrincipalSchema = z.object({
  kind: z.enum(['desktop', 'local-admin', 'device', 'user']),
  id: nonEmptyStringSchema,
  role: z.union([workspaceRoleSchema, z.literal('admin')]),
  authMethod: authMethodSchema,
  displayName: nonEmptyStringSchema.optional(),
})

export type AuthPrincipal = z.infer<typeof authPrincipalSchema>

export const clientModeSchema = z.enum(['paired', 'unpaired', 'attached'])
export type ClientMode = z.infer<typeof clientModeSchema>

/** GET /api/gateway：gateway 当前运行版本与可用更新（管理员）。 */
export const gatewayInfoResponseSchema = z.object({
  version: nonEmptyStringSchema,
  protocol: z.number().int().positive(),
  startedAt: timestampSchema,
  updateAvailable: updateAvailableSchema.optional(),
  /** 启用 TLS 时：CA 证书 sha256 指纹（DER，hex）与服务器公钥钉扎值（curl --pinnedpubkey 格式 sha256//base64）。 */
  tls: z
    .object({
      caFingerprint: nonEmptyStringSchema,
      serverPin: nonEmptyStringSchema,
      caUrl: nonEmptyStringSchema,
    })
    .optional(),
  /** 配置 tailnet 时下发的可用入口列表（供 Web「添加设备」切换入口）。 */
  tailnet: z
    .object({
      entries: z.array(
        z.object({
          name: nonEmptyStringSchema,
          label: nonEmptyStringSchema,
        }),
      ),
    })
    .optional(),
  /** Zero-Hub Workspace 运行时身份与管理权限（用于前端区分管理角色与普通工作节点）。 */
  workspace: z
    .object({
      workspaceId: workspaceIdSchema,
      deviceId: nonEmptyStringSchema,
      role: workspaceRoleSchema,
      canWrite: z.boolean(),
    })
    .optional(),
  /** 当前会话认证主体（Phase 0 抽象）。 */
  principal: authPrincipalSchema.optional(),
  /** 桌面/移动宿主客户端配对状态（普通浏览器访问时省略）。 */
  clientMode: clientModeSchema.optional(),
})

export type GatewayInfoResponse = z.infer<typeof gatewayInfoResponseSchema>

/** POST /api/login/device/challenge：已入域客户端发起 Ed25519 挑战-响应免密登录。 */
export const deviceLoginChallengeRequestSchema = z
  .object({
    deviceId: z.string().min(1).max(128),
  })
  .strict()

export type DeviceLoginChallengeRequest = z.infer<typeof deviceLoginChallengeRequestSchema>

export const deviceLoginChallengeResponseSchema = z.object({
  challengeId: z.string().min(1).max(128),
  nonce: z.string().min(1).max(512),
  workspaceId: workspaceIdSchema,
  expiresAt: timestampSchema,
})

export type DeviceLoginChallengeResponse = z.infer<typeof deviceLoginChallengeResponseSchema>

/** POST /api/login/device/verify：提交 Ed25519 签名换取标准会话 Cookie。 */
export const deviceLoginVerifyRequestSchema = z
  .object({
    challengeId: z.string().min(1).max(128),
    deviceId: z.string().min(1).max(128),
    signature: z.string().min(1).max(512),
  })
  .strict()

export type DeviceLoginVerifyRequest = z.infer<typeof deviceLoginVerifyRequestSchema>

/** POST /api/login */
export const loginRequestSchema = z
  .object({
    token: nonEmptyStringSchema.max(512),
  })
  .strict()

export type LoginRequest = z.infer<typeof loginRequestSchema>

export const loginResponseSchema = z.object({
  expiresAt: timestampSchema,
})

export type LoginResponse = z.infer<typeof loginResponseSchema>

/** POST /api/logout：清除管理员 cookie 会话。 */
export const logoutResponseSchema = okResponseSchema

export type LogoutResponse = z.infer<typeof logoutResponseSchema>

/** 通用 REST 错误体：`{error:{code,message}}`（gateway 所有 /api/* 失败响应）。 */
export const apiErrorResponseSchema = z.object({ error: protocolErrorSchema })

export type ApiErrorResponse = z.infer<typeof apiErrorResponseSchema>

/** POST /api/join-tokens：明文 token 只在创建响应里出现一次。 */
export const createJoinTokenRequestSchema = z
  .object({
    ttlMs: z.number().int().positive().optional(),
    /** 只加入 tailnet（签 admin 标签 key），不签发 starhive join token。 */
    netOnly: z.boolean().optional(),
    /** 选择控制面入口（tailnet.entries[].name）；省略时用第一个入口。 */
    entry: nonEmptyStringSchema.optional(),
  })
  .strict()

export type CreateJoinTokenRequest = z.infer<typeof createJoinTokenRequestSchema>

export const createJoinTokenResponseSchema = z.object({
  /** netOnly 请求不签发 starhive join token。 */
  token: nonEmptyStringSchema.optional(),
  expiresAt: timestampSchema.optional(),
  /** 在新设备上运行的一行安装命令（gateway 按自身地址与 TLS 钉扎生成）；未配置对外地址时省略。 */
  installCommand: nonEmptyStringSchema.optional(),
  /** 配置 tailnet 时：先让设备入网的一行命令（拉取 net-front 的 join.sh）。 */
  netCommand: nonEmptyStringSchema.optional(),
  /** 配置 tailnet 时：authkey + join token 合成的接入码（join.sh 从终端隐藏读取）。 */
  accessCode: nonEmptyStringSchema.optional(),
})

export type CreateJoinTokenResponse = z.infer<typeof createJoinTokenResponseSchema>

/** POST /api/enroll（设备携带 join token 换取长期凭据，mesh.v1 可选同步提交 CSR 一步领证）。 */
export const enrollRequestSchema = z
  .object({
    token: nonEmptyStringSchema,
    hostname: nonEmptyStringSchema,
    os: nonEmptyStringSchema,
    arch: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
    protocol: z.number().int().positive(),
    csrPem: nonEmptyStringSchema.optional(),
    tailnetIp: nonEmptyStringSchema.optional(),
    tailnetName: nonEmptyStringSchema.optional(),
    peerPort: z.number().int().min(0).max(65535).optional(),
    webEnabled: z.boolean().optional(),
    webBind: webBindModeSchema.optional(),
    webPort: portSchema.optional(),
  })
  .strict()

export type EnrollRequest = z.infer<typeof enrollRequestSchema>

export const enrollResponseSchema = z.object({
  deviceId: nonEmptyStringSchema,
  deviceSecret: nonEmptyStringSchema,
  certPem: nonEmptyStringSchema.optional(),
  caPem: nonEmptyStringSchema.optional(),
  certSerial: nonEmptyStringSchema.optional(),
  certExpiresAt: timestampSchema.optional(),
  authorityPublicKeyPem: nonEmptyStringSchema.optional(),
  directory: signedPeerDirectorySchema.optional(),
})

export type EnrollResponse = z.infer<typeof enrollResponseSchema>

/** GET /api/devices */
export const deviceListResponseSchema = z.object({ devices: z.array(deviceSummarySchema) })

export type DeviceListResponse = z.infer<typeof deviceListResponseSchema>

/** 设备详情/状态查询复用 deviceSummarySchema；status 过滤用于列表。 */
export const deviceListQuerySchema = z
  .object({
    status: deviceStatusSchema.optional(),
  })
  .strict()

export type DeviceListQuery = z.infer<typeof deviceListQuerySchema>

/** POST /api/devices/:deviceId/exec */
export const execRequestSchema = z
  .object({
    cmd: nonEmptyStringSchema,
    cwd: nonEmptyStringSchema.optional(),
    timeoutMs: z.number().int().positive().optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict()

export type ExecRequest = z.infer<typeof execRequestSchema>

export const execResponseSchema = z.object({ execId: nonEmptyStringSchema })

export type ExecResponse = z.infer<typeof execResponseSchema>

/** POST /api/devices/:deviceId/exec/:execId/kill */
export const killExecResponseSchema = okResponseSchema

export type KillExecResponse = z.infer<typeof killExecResponseSchema>

/** POST /api/devices/:deviceId/sessions */
export const createSessionRequestSchema = z
  .object({
    kind: creatableSessionKindSchema,
    cwd: nonEmptyStringSchema,
    name: nonEmptyStringSchema.optional(),
  })
  .strict()

export type CreateSessionRequest = z.infer<typeof createSessionRequestSchema>

/** GET /api/devices/:deviceId/sessions */
export const listSessionsResponseSchema = z.object({ sessions: z.array(sessionInfoSchema) })

export type ListSessionsResponse = z.infer<typeof listSessionsResponseSchema>

export const createSessionResponseSchema = z.object({ session: sessionInfoSchema })

export type CreateSessionResponse = z.infer<typeof createSessionResponseSchema>

/** DELETE /api/devices/:deviceId/sessions/:name */
export const killSessionResponseSchema = okResponseSchema

export type KillSessionResponse = z.infer<typeof killSessionResponseSchema>

/** GET /api/config 与 PUT /api/config 的响应：运行期配置 `{rev,params}`。 */
export const configResponseSchema = brokerConfigSchema

export type ConfigResponse = z.infer<typeof configResponseSchema>

/** POST /api/config/reload 响应：与 GET /api/config 同构。 */
export const configReloadResponseSchema = brokerConfigSchema

export type ConfigReloadResponse = z.infer<typeof configReloadResponseSchema>

/** PUT /api/config：只允许 `{params}`，部分更新。 */
export const configUpdateRequestSchema = z.object({ params: brokerConfigParamsSchema }).strict()

export type ConfigUpdateRequest = z.infer<typeof configUpdateRequestSchema>

/** POST /api/updates：target 为 'gateway' 或 deviceId。 */
export const createUpdateRequestSchema = z
  .object({
    target: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
  })
  .strict()

export type CreateUpdateRequest = z.infer<typeof createUpdateRequestSchema>

/** GET /api/updates?target=&status=&limit= */
export const updatesQuerySchema = z
  .object({
    target: nonEmptyStringSchema.optional(),
    status: updateStatusSchema.optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict()

export type UpdatesQuery = z.infer<typeof updatesQuerySchema>

export const updateListResponseSchema = z.object({ updates: z.array(updateRecordSchema) })

export type UpdateListResponse = z.infer<typeof updateListResponseSchema>

/** GET /api/updates/:updateId */
export const updateResponseSchema = z.object({ update: updateRecordSchema })

export type UpdateResponse = z.infer<typeof updateResponseSchema>

/** GET /api/artifacts 列表项。 */
export const artifactInfoSchema = z.object({
  name: nonEmptyStringSchema,
  kind: artifactKindSchema,
  version: nonEmptyStringSchema,
  protocol: protocolRangeSchema,
  sha256: sha256Schema,
  signerFingerprint: nonEmptyStringSchema,
  uploadedAt: timestampSchema,
  sizeBytes: z.number().int().nonnegative(),
  /** 制品适用的设备平台；launcher 为 `any`。 */
  platform: nonEmptyStringSchema,
})

export type ArtifactInfo = z.infer<typeof artifactInfoSchema>

/**
 * POST /api/artifacts（管理员 + 同源）。
 * 三个字段都是 base64：签名对象是 manifest 的**原始字节**，因此不能用 JSON 重新编码。
 */
export const artifactUploadRequestSchema = z
  .object({
    tgzBase64: nonEmptyStringSchema,
    manifestBase64: nonEmptyStringSchema,
    signature: nonEmptyStringSchema,
  })
  .strict()

export type ArtifactUploadRequest = z.infer<typeof artifactUploadRequestSchema>

export const artifactUploadResponseSchema = z.object({ artifact: artifactInfoSchema })

export type ArtifactUploadResponse = z.infer<typeof artifactUploadResponseSchema>

export const artifactListResponseSchema = z.object({ artifacts: z.array(artifactInfoSchema) })

export type ArtifactListResponse = z.infer<typeof artifactListResponseSchema>

/** DELETE /api/devices/:deviceId：移除设备（吊销凭据并断开连接）。 */
export const removeDeviceResponseSchema = z.object({ removed: z.literal(true) })

/**
 * PATCH /api/devices/:deviceId：重命名设备。
 * `name` 为 `null` 或空白串时清除自定义名称，恢复为设备系统主机名。
 */
export const renameDeviceRequestSchema = z
  .object({
    name: z
      .string()
      .max(MAX_DEVICE_NAME_CHARS * 2)
      .refine(value => !/[\r\n\0]/.test(value), {
        message: 'device name must not contain control characters',
      })
      .refine(value => value.trim().length <= MAX_DEVICE_NAME_CHARS, {
        message: `device name must be at most ${MAX_DEVICE_NAME_CHARS} characters`,
      })
      .nullable(),
  })
  .strict()

export type RenameDeviceRequest = z.infer<typeof renameDeviceRequestSchema>

export const renameDeviceResponseSchema = z.object({
  device: deviceSummarySchema,
  systemHostname: nonEmptyStringSchema,
  customName: nonEmptyStringSchema.nullable(),
})

export type RenameDeviceResponse = z.infer<typeof renameDeviceResponseSchema>

/** POST /api/devices/self/push-token：已配对客户端注册或刷新 FCM Registration Token（严禁回显或打印 token）。 */
export const devicePushTokenPutRequestSchema = z
  .object({
    kind: z.literal('fcm'),
    token: z
      .string()
      .min(1)
      .max(4096)
      .refine(value => !/[\r\n\0\s]/.test(value), {
        message: 'push token must not contain whitespace or control characters',
      }),
  })
  .strict()

export type DevicePushTokenPutRequest = z.infer<typeof devicePushTokenPutRequestSchema>

export const devicePushTokenPutResponseSchema = z.object({
  ok: z.literal(true),
  kind: z.literal('fcm'),
  updatedAt: timestampSchema,
})

export type DevicePushTokenPutResponse = z.infer<typeof devicePushTokenPutResponseSchema>

/** DELETE /api/devices/self/push-token：已配对客户端登出/吊销前主动清除推送端点。 */
export const devicePushTokenDeleteResponseSchema = okResponseSchema

export type DevicePushTokenDeleteResponse = z.infer<typeof devicePushTokenDeleteResponseSchema>
