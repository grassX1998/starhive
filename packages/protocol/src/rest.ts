import { z } from 'zod'

import {
  brokerConfigParamsSchema,
  brokerConfigSchema,
  creatableSessionKindSchema,
  deviceStatusSchema,
  deviceSummarySchema,
  isStandardBase64,
  nonEmptyStringSchema,
  projectSchema,
  safeRelativePathSchema,
  sessionInfoSchema,
  sha256HexSchema,
  timestampSchema,
  updateAvailableSchema,
  updateRecordSchema,
  updateStatusSchema,
  webBindModeSchema,
} from './common.js'
import { signedPeerDirectorySchema } from './mesh.js'
import { workspaceIdSchema, workspaceRoleSchema } from './workspace.js'
import {
  MAX_AGENT_SKILL_FILE_BASE64_CHARS,
  MAX_AGENT_SKILL_FILE_BYTES,
  MAX_CHAT_TEXT_CHARS,
  MAX_DEVICE_NAME_CHARS,
  MAX_PATH_CHARS,
} from './constants.js'
import { protocolErrorSchema } from './errors.js'
import {
  agentConfigAppliedErrorSchema,
  agentConfigImportScopeSchema,
  agentConfigImportSelectionSchema,
  agentConfigSchema,
  engineVersionTargetMapSchema,
  importScanSchema,
  modelEntrySchema,
  projectAgentConfigWithoutSystemEngines,
  skillFileSchema,
} from './agentConfig.js'
import {
  engineInstallPolicySchema,
  engineLoginMethodSchema,
  engineLoginSessionSnapshotSchema,
  engineNameSchema,
  engineStatusMapSchema,
  managedEngineNameSchema,
  projectEngineStatusMapWithoutAuth,
  projectEngineStatusMapWithoutSystemEngines,
} from './engines.js'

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
    /** Zero-Hub Workspace 运行时身份与管理权限（用于前端区分管理角色与普通工作节点）。 */
    workspace: z
      .object({
        workspaceId: workspaceIdSchema,
        deviceId: nonEmptyStringSchema,
        role: workspaceRoleSchema,
        canWrite: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict()

export type GatewayInfoResponse = z.infer<typeof gatewayInfoResponseSchema>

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
    webPort: z.number().int().min(1).max(65535).optional(),
  })
  .strict()

export type EnrollRequest = z.infer<typeof enrollRequestSchema>

export const enrollResponseSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    deviceSecret: nonEmptyStringSchema,
    certPem: nonEmptyStringSchema.optional(),
    caPem: nonEmptyStringSchema.optional(),
    certSerial: nonEmptyStringSchema.optional(),
    certExpiresAt: timestampSchema.optional(),
    authorityPublicKeyPem: nonEmptyStringSchema.optional(),
    directory: signedPeerDirectorySchema.optional(),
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
    kind: creatableSessionKindSchema,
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

export const renameDeviceResponseSchema = z
  .object({
    device: deviceSummarySchema,
    systemHostname: nonEmptyStringSchema,
    customName: nonEmptyStringSchema.nullable(),
  })
  .strict()

export type RenameDeviceResponse = z.infer<typeof renameDeviceResponseSchema>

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

// ---------------------------------------------------------------------------
// Agent 配置中心（Phase C）
// ---------------------------------------------------------------------------

/** 密钥只回传状态，永不回显原文。 */
export const agentConfigSecretStatusSchema = z
  .object({
    set: z.boolean(),
    updatedAt: timestampSchema.optional(),
  })
  .strict()

export type AgentConfigSecretStatus = z.infer<typeof agentConfigSecretStatusSchema>

/** GET /api/agent-config：配置 + 各密钥状态 + 各设备应用进度。 */
export const agentConfigDeviceStatusSchema = z
  .object({
    appliedRev: z.number().int().nonnegative().optional(),
    pendingRev: z.number().int().nonnegative().optional(),
    error: agentConfigAppliedErrorSchema.optional(),
  })
  .strict()

export type AgentConfigDeviceStatus = z.infer<typeof agentConfigDeviceStatusSchema>

export const agentConfigGetResponseSchema = z
  .object({
    config: agentConfigSchema,
    secrets: z.record(nonEmptyStringSchema.max(128), agentConfigSecretStatusSchema),
    devices: z.record(nonEmptyStringSchema.max(128), agentConfigDeviceStatusSchema),
  })
  .strict()

export type AgentConfigGetResponse = z.infer<typeof agentConfigGetResponseSchema>

/** 未协商 engines.v2 的 Web GET：配置去掉 systemEngines（A3）。 */
export function projectAgentConfigGetResponseWithoutSystemEngines(
  response: AgentConfigGetResponse,
): AgentConfigGetResponse {
  return { ...response, config: projectAgentConfigWithoutSystemEngines(response.config) }
}

/**
 * PUT /api/agent-config：乐观并发。
 * `rev` 是客户端读到的当前版本；gateway 与存储版本不匹配时返回 409。
 */
export const agentConfigPutRequestSchema = z
  .object({
    rev: z.number().int().nonnegative(),
    config: agentConfigSchema,
  })
  .strict()

export type AgentConfigPutRequest = z.infer<typeof agentConfigPutRequestSchema>

/** PUT 成功响应。 */
export const agentConfigPutResponseSchema = z
  .object({
    rev: z.number().int().nonnegative(),
    updatedAt: timestampSchema,
  })
  .strict()

export type AgentConfigPutResponse = z.infer<typeof agentConfigPutResponseSchema>

/** PUT 版本冲突（HTTP 409）。 */
export const agentConfigConflictResponseSchema = z
  .object({
    error: z.literal('CONFLICT'),
    rev: z.number().int().nonnegative(),
  })
  .strict()

export type AgentConfigConflictResponse = z.infer<typeof agentConfigConflictResponseSchema>

/** PUT /api/agent-config/secrets/:secretId：只写，响应不回显原文。 */
export const agentConfigSecretPutRequestSchema = z
  .object({
    value: z.string().min(1).max(MAX_CHAT_TEXT_CHARS),
  })
  .strict()

export type AgentConfigSecretPutRequest = z.infer<typeof agentConfigSecretPutRequestSchema>

export const agentConfigSecretPutResponseSchema = z
  .object({
    set: z.literal(true),
    updatedAt: timestampSchema,
  })
  .strict()

export type AgentConfigSecretPutResponse = z.infer<typeof agentConfigSecretPutResponseSchema>

/** DELETE /api/agent-config/secrets/:secretId。 */
export const agentConfigSecretDeleteResponseSchema = z.object({ set: z.literal(false) }).strict()

export type AgentConfigSecretDeleteResponse = z.infer<typeof agentConfigSecretDeleteResponseSchema>

/**
 * Skill 附件的安全相对路径；符号链接由 broker 在写入时另做 lstat 拒绝。
 * 与 agentConfig 共用 common 里的 safeRelativePathSchema。
 */
export const agentConfigSkillRelativePathSchema = safeRelativePathSchema

/** base64 解码后的原始字节数（调用前已通过 isStandardBase64 校验）。 */
function decodedBase64Bytes(value: string): number {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  return (value.length / 4) * 3 - padding
}

/** POST /api/agent-config/skills/:id/files：单个附件 ≤ 5 MiB。 */
export const agentConfigSkillFileUploadRequestSchema = z
  .object({
    relativePath: agentConfigSkillRelativePathSchema,
    dataBase64: z
      .string()
      .max(MAX_AGENT_SKILL_FILE_BASE64_CHARS)
      .refine(isStandardBase64, 'dataBase64 must be standard base64')
      .refine(value => decodedBase64Bytes(value) <= MAX_AGENT_SKILL_FILE_BYTES, {
        message: 'file must not exceed 5 MiB',
      }),
    executable: z.boolean().optional(),
  })
  .strict()

export type AgentConfigSkillFileUploadRequest = z.infer<
  typeof agentConfigSkillFileUploadRequestSchema
>

export const agentConfigSkillFileUploadResponseSchema = z.object({ file: skillFileSchema }).strict()

export type AgentConfigSkillFileUploadResponse = z.infer<
  typeof agentConfigSkillFileUploadResponseSchema
>

/** POST /api/agent-config/model-test：省略 deviceId 时由 gateway 发起，否则由该设备发起；可指定 providerId。 */
export const agentConfigModelTestRequestSchema = z
  .object({
    deviceId: nonEmptyStringSchema.optional(),
    providerId: nonEmptyStringSchema.max(64).optional(),
  })
  .strict()

export type AgentConfigModelTestRequest = z.infer<typeof agentConfigModelTestRequestSchema>

/** POST /api/agent-config/import/scan：broker 只读扫描，不读密钥原文。 */
export const agentConfigImportScanRequestSchema = z.object({ deviceId: nonEmptyStringSchema }).strict()

export type AgentConfigImportScanRequest = z.infer<typeof agentConfigImportScanRequestSchema>

export const agentConfigImportScanResponseSchema = importScanSchema

export type AgentConfigImportScanResponse = z.infer<typeof agentConfigImportScanResponseSchema>

/** POST /api/agent-config/import/apply（scanId 绑定来源设备、10 分钟内有效、只能 apply 一次）。 */
export const agentConfigImportApplyRequestSchema = z
  .object({
    scanId: nonEmptyStringSchema,
    selection: agentConfigImportSelectionSchema,
    scope: agentConfigImportScopeSchema,
    expectedRev: z.number().int().nonnegative(),
  })
  .strict()

export type AgentConfigImportApplyRequest = z.infer<typeof agentConfigImportApplyRequestSchema>

export const agentConfigImportApplyResponseSchema = z.object({ ok: z.literal(true) }).strict()

export type AgentConfigImportApplyResponse = z.infer<typeof agentConfigImportApplyResponseSchema>

// ---------------------------------------------------------------------------
// 设备引擎安装（M4）
// ---------------------------------------------------------------------------

/** GET /api/devices/:id/engines。 */
export const deviceEnginesResponseSchema = z
  .object({
    policy: engineInstallPolicySchema,
    engines: engineStatusMapSchema,
  })
  .strict()

export type DeviceEnginesResponse = z.infer<typeof deviceEnginesResponseSchema>

/** 未协商 engines.v2 的 Web（REST 以请求头为准）：去掉系统引擎键（A4）。 */
export function projectDeviceEnginesResponseWithoutSystemEngines(
  response: DeviceEnginesResponse,
): DeviceEnginesResponse {
  return { ...response, engines: projectEngineStatusMapWithoutSystemEngines(response.engines) }
}

/** PUT /api/devices/:id/engines/policy。 */
export const enginePolicyUpdateRequestSchema = z.object({ policy: engineInstallPolicySchema }).strict()

export type EnginePolicyUpdateRequest = z.infer<typeof enginePolicyUpdateRequestSchema>

export const enginePolicyUpdateResponseSchema = z.object({ policy: engineInstallPolicySchema }).strict()

export type EnginePolicyUpdateResponse = z.infer<typeof enginePolicyUpdateResponseSchema>

/**
 * POST /api/devices/:id/engines/:engine/ensure：手动安装或重试。
 * 响应只表示已受理；同一目标在途请求合并，完成与否以 engines.status 的 ready 为准。
 */
export const engineEnsureRequestSchema = z.object({}).strict()

export type EngineEnsureRequest = z.infer<typeof engineEnsureRequestSchema>

export const engineEnsureResponseSchema = z
  .object({
    engine: engineNameSchema,
    version: z.string().min(1).max(64),
  })
  .strict()

export type EngineEnsureResponse = z.infer<typeof engineEnsureResponseSchema>

/**
 * POST /api/devices/:id/engines/:engine/update：触发系统引擎自更新（四引擎统一支持）。
 * 响应只表示已受理；同一设备在途请求合并，结果以 engines.status 为准。
 */
export const engineSystemUpdateRequestSchema = z.object({}).strict()

export type EngineSystemUpdateRequest = z.infer<typeof engineSystemUpdateRequestSchema>

export const engineSystemUpdateResponseSchema = z
  .object({
    engine: engineNameSchema,
    accepted: z.literal(true),
  })
  .strict()

export type EngineSystemUpdateResponse = z.infer<typeof engineSystemUpdateResponseSchema>

/** POST /api/agent-config/engines/system-update：向全部在线已安装设备派发系统引擎自更新。 */
export const agentConfigSystemEngineUpdateRequestSchema = z
  .object({
    engine: engineNameSchema,
  })
  .strict()

export type AgentConfigSystemEngineUpdateRequest = z.infer<
  typeof agentConfigSystemEngineUpdateRequestSchema
>

export const agentConfigSystemEngineUpdateItemSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    hostname: nonEmptyStringSchema,
    status: z.enum(['accepted', 'skipped', 'failed']),
    reason: z.string().min(1).max(500).optional(),
  })
  .strict()

export type AgentConfigSystemEngineUpdateItem = z.infer<
  typeof agentConfigSystemEngineUpdateItemSchema
>

export const agentConfigSystemEngineUpdateResponseSchema = z
  .object({
    engine: engineNameSchema,
    dispatched: z.array(nonEmptyStringSchema),
    results: z.array(agentConfigSystemEngineUpdateItemSchema),
  })
  .strict()

export type AgentConfigSystemEngineUpdateResponse = z.infer<
  typeof agentConfigSystemEngineUpdateResponseSchema
>

/** POST /api/devices/:id/engines/probe-auth：立即探测该设备四引擎官方订阅登录态。 */
export const deviceEnginesProbeAuthResponseSchema = z
  .object({
    engines: engineStatusMapSchema,
  })
  .strict()

export type DeviceEnginesProbeAuthResponse = z.infer<typeof deviceEnginesProbeAuthResponseSchema>

/** POST /api/devices/:id/engines/:engine/login/start：启动目标设备指定引擎的托管网页登录。 */
export const deviceEngineLoginStartRequestSchema = z
  .object({
    method: engineLoginMethodSchema.optional(),
  })
  .strict()

export type DeviceEngineLoginStartRequest = z.infer<typeof deviceEngineLoginStartRequestSchema>

export const deviceEngineLoginStartResponseSchema = z
  .object({
    session: engineLoginSessionSnapshotSchema,
  })
  .strict()

export type DeviceEngineLoginStartResponse = z.infer<typeof deviceEngineLoginStartResponseSchema>

/** GET /api/devices/:id/engines/login/:sessionId：轮询托管网页登录状态。 */
export const deviceEngineLoginPollResponseSchema = z
  .object({
    session: engineLoginSessionSnapshotSchema,
    engines: engineStatusMapSchema.optional(),
  })
  .strict()

export type DeviceEngineLoginPollResponse = z.infer<typeof deviceEngineLoginPollResponseSchema>

/** POST /api/devices/:id/engines/login/:sessionId/submit：提交浏览器授权码或回调链接。 */
export const deviceEngineLoginSubmitRequestSchema = z
  .object({
    input: z.string().min(1).max(4096),
  })
  .strict()

export type DeviceEngineLoginSubmitRequest = z.infer<typeof deviceEngineLoginSubmitRequestSchema>

export const deviceEngineLoginSubmitResponseSchema = z
  .object({
    session: engineLoginSessionSnapshotSchema,
  })
  .strict()

export type DeviceEngineLoginSubmitResponse = z.infer<typeof deviceEngineLoginSubmitResponseSchema>

/** POST /api/devices/:id/engines/login/:sessionId/cancel：取消托管网页登录会话。 */
export const deviceEngineLoginCancelResponseSchema = z
  .object({
    ok: z.literal(true),
  })
  .strict()

export type DeviceEngineLoginCancelResponse = z.infer<typeof deviceEngineLoginCancelResponseSchema>

/** 未协商 agentConfig.v3 的 Web GET：去掉每个引擎上的 auth 登录态字段。 */
export function projectDeviceEnginesResponseWithoutAuth(
  response: DeviceEnginesResponse,
): DeviceEnginesResponse {
  const engines = projectEngineStatusMapWithoutAuth(response.engines)
  return engines === response.engines ? response : { ...response, engines }
}

/** GET /api/agent-config/engines/check-updates：检查四引擎官方最新版与当前配置目标版本。 */
export const engineVersionCheckItemSchema = z
  .object({
    engine: engineNameSchema,
    lockedVersion: z.string().min(1).max(64),
    configuredVersion: z.string().min(1).max(64),
    latestVersion: z.string().min(1).max(64).optional(),
    error: z.string().min(1).max(500).optional(),
  })
  .strict()

export type EngineVersionCheckItem = z.infer<typeof engineVersionCheckItemSchema>

export const engineVersionsCheckResponseSchema = z
  .object({
    checkedAt: timestampSchema,
    engines: z.array(engineVersionCheckItemSchema),
  })
  .strict()

export type EngineVersionsCheckResponse = z.infer<typeof engineVersionsCheckResponseSchema>

/** PUT /api/agent-config/engines/versions：锁定目标版本并可选下发在线设备安装/升级。 */
export const engineVersionsPutRequestSchema = z
  .object({
    targets: z
      .object({
        claude: z.string().min(1).max(64).nullable().optional(),
        codex: z.string().min(1).max(64).nullable().optional(),
        opencode: z.string().min(1).max(64).nullable().optional(),
        agy: z.string().min(1).max(64).nullable().optional(),
      })
      .strict(),
    applyOnline: z.boolean().optional(),
  })
  .strict()

export type EngineVersionsPutRequest = z.infer<typeof engineVersionsPutRequestSchema>

export const engineVersionsPutResponseSchema = z
  .object({
    rev: z.number().int().nonnegative(),
    updatedAt: timestampSchema,
    engineVersions: engineVersionTargetMapSchema.optional(),
    dispatched: z.array(
      z
        .object({
          deviceId: nonEmptyStringSchema,
          engine: engineNameSchema,
          version: z.string().min(1).max(64),
        })
        .strict(),
    ),
  })
  .strict()

export type EngineVersionsPutResponse = z.infer<typeof engineVersionsPutResponseSchema>

/** GET /api/agent-config/engines/auto-update & POST /run：Agent 版本自动热更新状态与手动触发。 */
export const engineAutoUpdateItemSchema = z
  .object({
    engine: engineNameSchema,
    effectiveEnabled: z.boolean(),
    status: z.enum(['idle', 'updated', 'up-to-date', 'skipped', 'failed']),
    fromVersion: z.string().min(1).max(64).optional(),
    toVersion: z.string().min(1).max(64).optional(),
    dispatchedDevices: z.number().int().nonnegative().optional(),
    reason: z.string().min(1).max(500).optional(),
    updatedAt: timestampSchema.optional(),
  })
  .strict()

export type EngineAutoUpdateItem = z.infer<typeof engineAutoUpdateItemSchema>

export const engineAutoUpdateStatusResponseSchema = z
  .object({
    running: z.boolean(),
    lastCheckedAt: timestampSchema.optional(),
    nextCheckAt: timestampSchema.optional(),
    items: z.array(engineAutoUpdateItemSchema),
  })
  .strict()

export type EngineAutoUpdateStatusResponse = z.infer<typeof engineAutoUpdateStatusResponseSchema>

export const engineAutoUpdateRunRequestSchema = z
  .object({
    engine: engineNameSchema.optional(),
  })
  .strict()

export type EngineAutoUpdateRunRequest = z.infer<typeof engineAutoUpdateRunRequestSchema>

export const engineAutoUpdateRunResponseSchema = z
  .object({
    checkedAt: timestampSchema,
    items: z.array(engineAutoUpdateItemSchema),
  })
  .strict()

export type EngineAutoUpdateRunResponse = z.infer<typeof engineAutoUpdateRunResponseSchema>

/** POST /api/agent-config/providers/sync-models：从 Provider 的 /v1/models 同步模型目录。 */
export const agentConfigSyncProviderModelsRequestSchema = z
  .object({
    providerId: nonEmptyStringSchema.max(64).optional(),
    baseUrl: z.string().url().optional(),
    secretId: nonEmptyStringSchema.max(128).optional(),
    persist: z.boolean().optional(),
  })
  .strict()

export type AgentConfigSyncProviderModelsRequest = z.infer<
  typeof agentConfigSyncProviderModelsRequestSchema
>

export const agentConfigSyncProviderModelsItemSchema = z
  .object({
    providerId: nonEmptyStringSchema.max(64),
    ok: z.boolean(),
    count: z.number().int().nonnegative(),
    models: z.array(modelEntrySchema).max(256).optional(),
    error: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
  })
  .strict()

export type AgentConfigSyncProviderModelsItem = z.infer<
  typeof agentConfigSyncProviderModelsItemSchema
>

export const agentConfigSyncProviderModelsResponseSchema = z
  .object({
    rev: z.number().int().nonnegative().optional(),
    updatedAt: timestampSchema.optional(),
    changed: z.boolean(),
    results: z.array(agentConfigSyncProviderModelsItemSchema),
  })
  .strict()

export type AgentConfigSyncProviderModelsResponse = z.infer<
  typeof agentConfigSyncProviderModelsResponseSchema
>
