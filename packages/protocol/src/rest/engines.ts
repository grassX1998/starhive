import { z } from 'zod'

import { engineVersionTargetMapSchema } from '../agentConfig.js'
import {
  emptyObjectSchema,
  nonEmptyStringSchema,
  okResponseSchema,
  timestampSchema,
} from '../common.js'
import {
  engineInstallPolicySchema,
  engineLoginMethodSchema,
  engineLoginSessionSnapshotSchema,
  engineNameSchema,
  engineStatusMapSchema,
  projectEngineStatusMapWithoutAuth,
  projectEngineStatusMapWithoutSystemEngines,
} from '../engines.js'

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
export const engineEnsureRequestSchema = emptyObjectSchema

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
export const engineSystemUpdateRequestSchema = emptyObjectSchema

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
export const deviceEngineLoginCancelResponseSchema = okResponseSchema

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
