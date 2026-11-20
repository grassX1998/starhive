import { z } from 'zod'

import {
  deviceStatusSchema,
  deviceSummarySchema,
  nonEmptyStringSchema,
  projectSchema,
  sessionInfoSchema,
  sessionKindSchema,
  sha256HexSchema,
  timestampSchema,
  updateAvailableSchema,
  updateRecordSchema,
  updateStatusSchema,
} from './common.js'
import { MAX_PATH_CHARS } from './constants.js'
import { protocolErrorSchema } from './errors.js'
import { brokerConfigParamsSchema, brokerConfigSchema } from './broker.js'

/** GET /api/gateway：gateway 当前运行版本与可用更新（管理员）。 */
export const gatewayInfoResponseSchema = z
  .object({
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
      .strict()
      .optional(),
    /** 配置 tailnet 时下发的可用入口列表（供 Web「添加设备」切换入口）。 */
    tailnet: z
      .object({
        entries: z.array(
          z
            .object({
              name: nonEmptyStringSchema,
              label: nonEmptyStringSchema,
            })
            .strict(),
        ),
      })
      .strict()
      .optional(),
  })
  .strict()

/** POST /api/login */
export const loginRequestSchema = z
  .object({
    token: nonEmptyStringSchema,
  })
  .strict()

export type LoginRequest = z.infer<typeof loginRequestSchema>

export const loginResponseSchema = z
  .object({
    expiresAt: timestampSchema,
  })
  .strict()

export type LoginResponse = z.infer<typeof loginResponseSchema>

/** POST /api/logout：清除管理员 cookie 会话。 */
export const logoutResponseSchema = z.object({ ok: z.literal(true) }).strict()

export type LogoutResponse = z.infer<typeof logoutResponseSchema>

/** 通用 REST 错误体：`{error:{code,message}}`（gateway 所有 /api/* 失败响应）。 */
export const apiErrorResponseSchema = z.object({ error: protocolErrorSchema }).strict()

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

export const createJoinTokenResponseSchema = z
  .object({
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
  .strict()

export type CreateJoinTokenResponse = z.infer<typeof createJoinTokenResponseSchema>

/** POST /api/enroll（设备携带 join token 换取长期凭据）。 */
export const enrollRequestSchema = z
  .object({
    token: nonEmptyStringSchema,
    hostname: nonEmptyStringSchema,
    os: nonEmptyStringSchema,
    arch: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
    protocol: z.number().int().positive(),
  })
  .strict()

export type EnrollRequest = z.infer<typeof enrollRequestSchema>

export const enrollResponseSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    deviceSecret: nonEmptyStringSchema,
  })
  .strict()

export type EnrollResponse = z.infer<typeof enrollResponseSchema>

/** GET /api/devices */
export const deviceListResponseSchema = z.object({ devices: z.array(deviceSummarySchema) }).strict()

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

export const execResponseSchema = z.object({ execId: nonEmptyStringSchema }).strict()

export type ExecResponse = z.infer<typeof execResponseSchema>

/** POST /api/devices/:deviceId/exec/:execId/kill */
export const killExecResponseSchema = z.object({ ok: z.literal(true) }).strict()

export type KillExecResponse = z.infer<typeof killExecResponseSchema>

/** POST /api/devices/:deviceId/sessions */
export const createSessionRequestSchema = z
  .object({
    kind: sessionKindSchema,
    cwd: nonEmptyStringSchema,
    name: nonEmptyStringSchema.optional(),
  })
  .strict()

export type CreateSessionRequest = z.infer<typeof createSessionRequestSchema>

/** GET /api/devices/:deviceId/sessions */
export const listSessionsResponseSchema = z.object({ sessions: z.array(sessionInfoSchema) }).strict()

export type ListSessionsResponse = z.infer<typeof listSessionsResponseSchema>

export const createSessionResponseSchema = z.object({ session: sessionInfoSchema }).strict()

export type CreateSessionResponse = z.infer<typeof createSessionResponseSchema>

/** DELETE /api/devices/:deviceId/sessions/:name */
export const killSessionResponseSchema = z.object({ ok: z.literal(true) }).strict()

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

export const updateListResponseSchema = z.object({ updates: z.array(updateRecordSchema) }).strict()

export type UpdateListResponse = z.infer<typeof updateListResponseSchema>

/** GET /api/updates/:updateId */
export const updateResponseSchema = z.object({ update: updateRecordSchema }).strict()

export type UpdateResponse = z.infer<typeof updateResponseSchema>

/** 制品 sha256：64 位小写十六进制（与 common.sha256HexSchema 同一定义）。 */
export const sha256Schema = sha256HexSchema

/** 制品协议区间：gateway/broker 只接受 [min, max] 内的 PROTOCOL_VERSION。 */
export const protocolRangeSchema = z
  .object({
    min: z.number().int().nonnegative(),
    max: z.number().int().nonnegative(),
  })
  .strict()
  .refine(range => range.min <= range.max, {
    message: 'protocol.min must be <= protocol.max',
    path: ['protocol'],
  })

export type ProtocolRange = z.infer<typeof protocolRangeSchema>

/**
 * 外置制品 manifest（与 tgz 同目录，另有 .manifest.sig）。
 * 字段以 architecture.md §3 为准：name、version、protocol 区间、sha256、node、platform。
 */
export const artifactManifestSchema = z
  .object({
    name: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
    protocol: protocolRangeSchema,
    sha256: sha256Schema,
    node: nonEmptyStringSchema,
    platform: nonEmptyStringSchema,
  })
  .strict()

export type ArtifactManifest = z.infer<typeof artifactManifestSchema>

/**
 * 制品种类：由 manifest.name 归一化得到。
 * runtime/launcher 是设备安装制品，与 gateway/broker 一样走制品仓库与签名校验。
 */
export const ARTIFACT_KINDS = ['gateway', 'broker', 'runtime', 'launcher'] as const

export const artifactKindSchema = z.enum(ARTIFACT_KINDS)

export type ArtifactKind = z.infer<typeof artifactKindSchema>

/** manifest.name 归一化为制品种类；runtime/launcher 也作为签名制品管理。 */
export function artifactKindOfName(name: string): ArtifactKind | undefined {
  const base = name.startsWith('@') ? (name.split('/')[1] ?? '') : name
  if (base === 'gateway' || base === 'starhive-gateway') return 'gateway'
  if (base === 'broker' || base === 'starhive-broker') return 'broker'
  if (base === 'runtime' || base === 'starhive-runtime') return 'runtime'
  if (base === 'launcher' || base === 'starhive-launcher') return 'launcher'
  return undefined
}

/** GET /api/artifacts 列表项。 */
export const artifactInfoSchema = z
  .object({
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
  .strict()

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

export const artifactUploadResponseSchema = z.object({ artifact: artifactInfoSchema }).strict()

export type ArtifactUploadResponse = z.infer<typeof artifactUploadResponseSchema>

export const artifactListResponseSchema = z.object({ artifacts: z.array(artifactInfoSchema) }).strict()

export type ArtifactListResponse = z.infer<typeof artifactListResponseSchema>

/** DELETE /api/devices/:deviceId：移除设备（吊销凭据并断开连接）。 */
export const removeDeviceResponseSchema = z.object({ removed: z.literal(true) }).strict()

/** 项目路径：必须是绝对路径（以 `/` 开头），不含 NUL 与 `.`/`..` 段。不展开 `~`，不访问设备文件系统。 */
export const projectPathSchema = z
  .string()
  .min(1)
  .max(MAX_PATH_CHARS)
  .refine(path => path.startsWith('/'), { message: 'project path must be absolute (start with /)' })
  .refine(path => !path.includes('\0'), { message: 'project path must not contain NUL' })
  .refine(path => path.split('/').every(segment => segment !== '.' && segment !== '..'), {
    message: 'project path must not contain . or .. segments',
  })

/** GET /api/projects：全部设备的项目列表。 */
export const projectListResponseSchema = z.object({ projects: z.array(projectSchema) }).strict()

export type ProjectListResponse = z.infer<typeof projectListResponseSchema>

/** POST /api/projects 与 DELETE /api/projects 的请求体（项目 = 设备 + 绝对路径）。 */
export const projectRequestSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    path: projectPathSchema,
  })
  .strict()

export type ProjectRequest = z.infer<typeof projectRequestSchema>

/** POST /api/projects：幂等，已存在时返回原记录。 */
export const createProjectResponseSchema = z.object({ project: projectSchema }).strict()

export type CreateProjectResponse = z.infer<typeof createProjectResponseSchema>

/** DELETE /api/projects：不存在也返回 ok。 */
export const deleteProjectResponseSchema = z.object({ ok: z.literal(true) }).strict()

export type DeleteProjectResponse = z.infer<typeof deleteProjectResponseSchema>
