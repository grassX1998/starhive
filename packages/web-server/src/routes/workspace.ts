import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  FEATURE_HEADER,
  MAX_AGENT_SKILL_FILE_BASE64_CHARS,
  agentConfigConflictResponseSchema,
  agentConfigGetResponseSchema,
  agentConfigModelTestRequestSchema,
  agentConfigModelTestResponseSchema,
  agentConfigPutRequestSchema,
  agentConfigPutResponseSchema,
  agentConfigSecretDeleteResponseSchema,
  agentConfigSecretPutRequestSchema,
  agentConfigSecretPutResponseSchema,
  agentConfigSkillFileUploadRequestSchema,
  agentConfigSkillFileUploadResponseSchema,
  agentConfigSkillSourceSyncResponseSchema,
  artifactListResponseSchema,
  autoUpdateSetRequestSchema,
  autoUpdateSetResponseSchema,
  createUpdateRequestSchema,
  githubReleasesResponseSchema,
  githubSyncRequestSchema,
  githubSyncResponseSchema,
  hasAgentConfigV3,
  hasAgentConfigV4,
  hasAgentConfigV5,
  hasAgentConfigV6,
  hasAgentConfigV7,
  hasAgentConfigV8,
  hasEnginesV2,
  parseFeatureHeader,
  preserveAgentConfigV3OnLegacyPut,
  preserveAgentConfigV4OnLegacyPut,
  preserveAgentConfigV5OnLegacyPut,
  preserveAgentConfigV6OnLegacyPut,
  preserveAgentConfigV7OnLegacyPut,
  preserveAgentConfigV8OnLegacyPut,
  preserveSystemEnginesOnLegacyPut,
  projectAgentConfigModelTestResponseWithoutV6,
  projectAgentConfigWithoutModels,
  projectAgentConfigWithoutSystemEngines,
  projectAgentConfigWithoutV3,
  projectAgentConfigWithoutV4,
  projectAgentConfigWithoutV5,
  projectAgentConfigWithoutV6,
  projectAgentConfigWithoutV7,
  projectAgentConfigWithoutV8,
  pruneSystemEngineDevices,
  releaseSourceUpdateRequestSchema,
  releaseSourceUpdateResponseSchema,
  removeDeviceResponseSchema,
  renameDeviceRequestSchema,
  renameDeviceResponseSchema,
  updateListResponseSchema,
  updateResponseSchema,
  workspaceApproveJoinRequestSchema,
  workspaceApproveJoinResponseSchema,
  workspaceInviteRequestSchema,
  workspaceInviteResponseSchema,
  workspaceRejectJoinRequestSchema,
  workspaceRejectJoinResponseSchema,
  workspaceRevokeMemberRequestSchema,
  workspaceRevokeMemberResponseSchema,
  workspaceStatusResponseSchema,
  type AuthPrincipal,
  type ErrorCode,
} from '@starhive/protocol'

import {
  WebHttpError,
  headerValue,
  parsePayload,
  readJsonBody,
  sendJson,
} from '../http/helpers.js'
import type { PeerRouter, WorkspaceRuntimeInfo, ZeroHubWebController } from '../types.js'
import type { MeshUiHub } from '../ui/hub.js'
import { projectDeviceSummaryForRest } from './devices.js'
import { handleAgentConfigExtraRoutes } from './agentConfigExtras.js'
import { handleBotRoutes } from './bots.js'
import { handleOnboardingRoutes } from './onboarding.js'
import { handleAgentConfigEngineRoutes } from './engines.js'

/**
 * Skill 附件上传的专属请求体预算：只放宽这一条路由，不改全站 1 MiB 默认上限。
 * 5 MiB 原始字节经 base64 约 6.99M 字符，再留出 JSON 字段开销。
 */
export const MAX_AGENT_SKILL_FILE_BODY_BYTES = MAX_AGENT_SKILL_FILE_BASE64_CHARS + 256 * 1024

export interface ZeroHubRouteContext {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  pathname: string
  method: string
  principal: AuthPrincipal
  controller: ZeroHubWebController
  router: PeerRouter
  uiHub: MeshUiHub
  workspaceInfo: WorkspaceRuntimeInfo | undefined
}

function assertCanWrite(
  principal: AuthPrincipal,
  info: WorkspaceRuntimeInfo | undefined,
  actionLabel: string,
): void {
  if (principal.role === 'untrusted' || info?.canWrite !== true) {
    throw new WebHttpError(
      403,
      'UNAUTHORIZED',
      `当前会话或节点不具备管理写权限，无权${actionLabel}；请在活跃 Root / Trusted 管理节点执行`,
    )
  }
}

function mapControllerError(error: unknown): never {
  if (error instanceof WebHttpError) throw error
  const err = error as { code?: string; message?: string }
  const code = err?.code
  const message = err?.message ?? String(error)
  if (
    code === 'UNAUTHORIZED' ||
    code === 'TRUSTED_DEVICE_REQUIRED' ||
    code === 'ROOT_KEY_REQUIRED'
  ) {
    throw new WebHttpError(403, 'UNAUTHORIZED', message)
  }
  if (code === 'NOT_FOUND') {
    throw new WebHttpError(404, 'NOT_FOUND', message)
  }
  if (
    code === 'CONFLICT' ||
    code === 'DEVICE_REVOKED' ||
    code === 'BROKER_DISCONNECTED' ||
    code === 'UNSUPPORTED_BY_DEVICE'
  ) {
    throw new WebHttpError(
      409,
      code === 'DEVICE_REVOKED' ? 'CONFLICT' : (code as ErrorCode),
      message,
    )
  }
  if (code === 'BAD_REQUEST') {
    throw new WebHttpError(400, 'BAD_REQUEST', message)
  }
  throw error
}

function assertCanRevokeTarget(
  principal: AuthPrincipal,
  workspaceInfo: WorkspaceRuntimeInfo | undefined,
  controller: ZeroHubWebController,
  targetDeviceId: string,
): void {
  assertCanWrite(principal, workspaceInfo, '吊销工作区成员')
  if (workspaceInfo?.role === 'root') return
  const target = controller
    .getWorkspaceStatus()
    .members.find(member => member.deviceId === targetDeviceId)
  if (target === undefined || target.role !== 'untrusted') {
    throw new WebHttpError(
      403,
      'UNAUTHORIZED',
      '仅 Root 管理节点有权吊销 Root/Trusted 成员；当前角色只能吊销 untrusted 成员',
    )
  }
}

/**
 * 处理 Zero-Hub 工作区本地权威 REST 路由：
 * 包括 `/api/workspace/*`、`/api/agent-config*`、`/api/releases/*`、`/api/updates` 与 `DELETE /api/devices/:id`。
 */
export async function handleZeroHubRoute(ctx: ZeroHubRouteContext): Promise<boolean> {
  const { req, res, url, pathname, method, principal, controller, router, uiHub, workspaceInfo } = ctx

  try {
    // 0. Scenario Bot 注册表与领地标签路由（/api/bots*）
    if (pathname === '/api/bots' || pathname.startsWith('/api/bots/')) {
      const handled = await handleBotRoutes({
        req,
        res,
        pathname,
        method,
        principal,
        controller,
        uiHub,
        workspaceInfo,
        assertCanWrite: label => assertCanWrite(principal, workspaceInfo, label),
      })
      if (handled) return true
    }

    // 0.5 Vibe Onboarding 冷启动纳管与孵化路由（/api/onboarding/*）
    if (pathname.startsWith('/api/onboarding/')) {
      const handled = await handleOnboardingRoutes({
        req,
        res,
        pathname,
        method,
        controller,
        uiHub,
        assertCanWrite: label => assertCanWrite(principal, workspaceInfo, label),
      })
      if (handled) return true
    }

    // 1. Workspace 成员、角色、入域邀请码与待审批队列（/api/workspace/*）
    if (pathname === '/api/workspace/status') {
      if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const raw = controller.getWorkspaceStatus()
      const projected =
        workspaceInfo !== undefined
          ? {
              ...raw,
              role: workspaceInfo.role,
              canWrite: workspaceInfo.canWrite,
              isRoot: workspaceInfo.role === 'root',
            }
          : {
              ...raw,
              role: 'untrusted' as const,
              canWrite: false,
              isRoot: false,
            }
      sendJson(req, res, 200, workspaceStatusResponseSchema.parse(projected))
      return true
    }

    if (pathname === '/api/workspace/invites') {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWrite(principal, workspaceInfo, '签发工作区入域邀请码')
      const body = parsePayload(workspaceInviteRequestSchema, (await readJsonBody(req)) ?? {})
      const invite = controller.createWorkspaceInvite(body.ttlMs)
      sendJson(req, res, 200, workspaceInviteResponseSchema.parse(invite))
      return true
    }

    const approveMatch = /^\/api\/workspace\/join-requests\/([^/]+)\/approve$/.exec(pathname)
    if (approveMatch !== null) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWrite(principal, workspaceInfo, '审批设备入域')
      const requestId = decodeURIComponent(approveMatch[1] as string)
      const body = parsePayload(workspaceApproveJoinRequestSchema, await readJsonBody(req))
      if (body.role === 'trusted' && workspaceInfo?.role !== 'root') {
        throw new WebHttpError(
          403,
          'UNAUTHORIZED',
          '授予 Trusted 管理角色必须由 Root 管理节点执行',
        )
      }
      const approved = await controller.approveWorkspaceJoin(requestId, body)
      sendJson(req, res, 200, workspaceApproveJoinResponseSchema.parse(approved))
      return true
    }

    const rejectMatch = /^\/api\/workspace\/join-requests\/([^/]+)\/reject$/.exec(pathname)
    if (rejectMatch !== null) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWrite(principal, workspaceInfo, '拒绝设备入域申请')
      const requestId = decodeURIComponent(rejectMatch[1] as string)
      const body = parsePayload(workspaceRejectJoinRequestSchema, (await readJsonBody(req)) ?? {})
      const rejected = await controller.rejectWorkspaceJoin(requestId, body.reason)
      sendJson(req, res, 200, workspaceRejectJoinResponseSchema.parse(rejected))
      return true
    }

    const revokeMatch = /^\/api\/workspace\/members\/([^/]+)\/revoke$/.exec(pathname)
    if (revokeMatch !== null) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const deviceId = decodeURIComponent(revokeMatch[1] as string)
      assertCanRevokeTarget(principal, workspaceInfo, controller, deviceId)
      const body = parsePayload(workspaceRevokeMemberRequestSchema, (await readJsonBody(req)) ?? {})
      const revoked = await controller.revokeWorkspaceMember(deviceId, body.reason)
      uiHub.disconnectByDeviceId(deviceId, 'device_revoked')
      sendJson(req, res, 200, workspaceRevokeMemberResponseSchema.parse(revoked))
      return true
    }

    // 2. Zero-Hub 模式下的设备移除与重命名（DELETE / PATCH /api/devices/:id）
    const deviceMatch = /^\/api\/devices\/([^/]+)$/.exec(pathname)
    if (deviceMatch !== null) {
      const deviceId = decodeURIComponent(deviceMatch[1] as string)
      if (method === 'DELETE') {
        assertCanRevokeTarget(principal, workspaceInfo, controller, deviceId)
        await controller.revokeWorkspaceMember(deviceId, 'removed_from_web')
        uiHub.disconnectByDeviceId(deviceId, 'device_revoked')
        sendJson(req, res, 200, removeDeviceResponseSchema.parse({ removed: true }))
        return true
      }
      if (method === 'PATCH' && controller.renameDevice !== undefined) {
        assertCanWrite(principal, workspaceInfo, '重命名设备')
        const body = parsePayload(renameDeviceRequestSchema, await readJsonBody(req))
        const result = await controller.renameDevice(deviceId, body.name)
        const projected = projectDeviceSummaryForRest(req, result.device)
        sendJson(
          req,
          res,
          200,
          renameDeviceResponseSchema.parse({
            ...result,
            device: projected,
          }),
        )
        return true
      }
    }

    // 3. Zero-Hub AgentConfig & Encrypted Secrets（NS2 CRDT）
    if (pathname === '/api/agent-config' && controller.getAgentConfig !== undefined) {
      const restFeatures = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
      const supportsModelCatalog = restFeatures.includes('agentConfig.v2')
      const supportsSystemEngines = hasEnginesV2(restFeatures)
      const supportsAgentConfigV3 = hasAgentConfigV3(restFeatures)
      const supportsAgentConfigV4 = hasAgentConfigV4(restFeatures)
      const supportsAgentConfigV5 = hasAgentConfigV5(restFeatures)
      const supportsAgentConfigV6 = hasAgentConfigV6(restFeatures)
      const supportsAgentConfigV7 = hasAgentConfigV7(restFeatures)
      const supportsAgentConfigV8 = hasAgentConfigV8(restFeatures)

      if (method === 'GET') {
        const full = controller.getAgentConfig()
        let config = supportsModelCatalog ? full.config : projectAgentConfigWithoutModels(full.config)
        if (!supportsSystemEngines) config = projectAgentConfigWithoutSystemEngines(config)
        if (!supportsAgentConfigV3) config = projectAgentConfigWithoutV3(config)
        if (!supportsAgentConfigV4) config = projectAgentConfigWithoutV4(config)
        if (!supportsAgentConfigV5) config = projectAgentConfigWithoutV5(config)
        if (!supportsAgentConfigV6) config = projectAgentConfigWithoutV6(config)
        if (!supportsAgentConfigV7) config = projectAgentConfigWithoutV7(config)
        if (!supportsAgentConfigV8) config = projectAgentConfigWithoutV8(config)
        let devices = full.devices
        if (!supportsAgentConfigV8) {
          const stripped: typeof full.devices = {}
          for (const [id, status] of Object.entries(full.devices)) {
            if (status.supportsV6 !== undefined || status.supportsV8 !== undefined) {
              const { supportsV6: _supportsV6, supportsV8: _supportsV8, ...restStatus } = status
              stripped[id] = restStatus
            } else {
              stripped[id] = status
            }
          }
          devices = stripped
        }
        const payload =
          config === full.config && devices === full.devices ? full : { ...full, config, devices }
        sendJson(req, res, 200, agentConfigGetResponseSchema.parse(payload))
        return true
      }
      if (method === 'PUT' && controller.putAgentConfig !== undefined) {
        assertCanWrite(principal, workspaceInfo, '修改 Agent 配置')
        const body = parsePayload(agentConfigPutRequestSchema, await readJsonBody(req))
        const existing = controller.getAgentConfig().config
        if (!supportsModelCatalog && existing.model.models !== undefined) {
          body.config = {
            ...body.config,
            model: { ...body.config.model, models: existing.model.models },
          }
        }
        const knownDeviceIds = router.listSummaries().map(d => d.deviceId)
        if (!supportsSystemEngines) {
          body.config = preserveSystemEnginesOnLegacyPut(body.config, existing, knownDeviceIds)
        } else if (body.config.systemEngines !== undefined) {
          body.config = {
            ...body.config,
            systemEngines: pruneSystemEngineDevices(body.config.systemEngines, knownDeviceIds),
          }
        }
        if (!supportsAgentConfigV3) {
          body.config = preserveAgentConfigV3OnLegacyPut(body.config, existing)
        }
        if (!supportsAgentConfigV4) {
          body.config = preserveAgentConfigV4OnLegacyPut(body.config, existing)
        }
        if (!supportsAgentConfigV5) {
          body.config = preserveAgentConfigV5OnLegacyPut(body.config, existing)
        }
        if (!supportsAgentConfigV6) {
          body.config = preserveAgentConfigV6OnLegacyPut(body.config, existing)
        }
        if (!supportsAgentConfigV7) {
          body.config = preserveAgentConfigV7OnLegacyPut(body.config, existing)
        }
        if (!supportsAgentConfigV8) {
          body.config = preserveAgentConfigV8OnLegacyPut(body.config, existing)
        }
        const result = await controller.putAgentConfig(body)
        if (!result.ok) {
          sendJson(
            req,
            res,
            409,
            agentConfigConflictResponseSchema.parse({ error: 'CONFLICT', rev: result.rev }),
          )
          return true
        }
        uiHub.agentConfigChanged(result.rev)
        sendJson(
          req,
          res,
          200,
          agentConfigPutResponseSchema.parse({ rev: result.rev, updatedAt: result.updatedAt }),
        )
        return true
      }
      throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    }

    if (pathname === '/api/agent-config/model-test') {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const restFeatures = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
      const body = parsePayload(agentConfigModelTestRequestSchema, (await readJsonBody(req)) ?? {})
      const selfDeviceId = router.selfDeviceId
      const targetDeviceId =
        body.deviceId ??
        (selfDeviceId !== undefined && router.isOnline(selfDeviceId)
          ? selfDeviceId
          : router
              .listSummaries()
              .find(device => device.status === 'online' && router.isOnline(device.deviceId))
              ?.deviceId)
      if (targetDeviceId === undefined) {
        throw new WebHttpError(503, 'BROKER_DISCONNECTED', '没有可用的在线设备执行连通测试')
      }
      if (!router.isOnline(targetDeviceId)) {
        throw new WebHttpError(503, 'BROKER_DISCONNECTED', '目标设备离线，无法执行连通测试')
      }
      const rpcBody = {
        ...(body.providerId !== undefined && router.hasFeature(targetDeviceId, 'agentConfig.v3')
          ? { providerId: body.providerId }
          : {}),
        ...(body.protocol !== undefined && router.hasFeature(targetDeviceId, 'agentConfig.v6')
          ? { protocol: body.protocol }
          : {}),
      }
      const rawResult = await router.request(targetDeviceId, 'agentConfig.modelTest', rpcBody, 30_000)
      const parsedResult = agentConfigModelTestResponseSchema.parse(rawResult)
      const responsePayload = hasAgentConfigV6(restFeatures)
        ? parsedResult
        : projectAgentConfigModelTestResponseWithoutV6(parsedResult)
      sendJson(req, res, 200, responsePayload)
      return true
    }

    const secretMatch = /^\/api\/agent-config\/secrets\/([^/]+)$/.exec(pathname)
    if (secretMatch !== null && controller.putAgentConfigSecret !== undefined) {
      const secretId = decodeURIComponent(secretMatch[1] as string)
      if (method === 'PUT') {
        assertCanWrite(principal, workspaceInfo, '修改 Agent 密钥')
        const body = parsePayload(agentConfigSecretPutRequestSchema, await readJsonBody(req))
        const result = await controller.putAgentConfigSecret(secretId, body.value)
        sendJson(req, res, 200, agentConfigSecretPutResponseSchema.parse(result))
        return true
      }
      if (method === 'DELETE' && controller.deleteAgentConfigSecret !== undefined) {
        assertCanWrite(principal, workspaceInfo, '删除 Agent 密钥')
        const result = await controller.deleteAgentConfigSecret(secretId)
        sendJson(req, res, 200, agentConfigSecretDeleteResponseSchema.parse(result))
        return true
      }
      throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    }

    const skillFileMatch = /^\/api\/agent-config\/skills\/([^/]+)\/files$/.exec(pathname)
    if (skillFileMatch !== null && controller.uploadAgentConfigSkillFile !== undefined) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWrite(principal, workspaceInfo, '上传 Skill 附件')
      const skillId = decodeURIComponent(skillFileMatch[1] as string)
      const body = parsePayload(
        agentConfigSkillFileUploadRequestSchema,
        await readJsonBody(req, MAX_AGENT_SKILL_FILE_BODY_BYTES),
      )
      const uploaded = controller.uploadAgentConfigSkillFile(skillId, body)
      sendJson(req, res, 200, agentConfigSkillFileUploadResponseSchema.parse(uploaded))
      return true
    }

    const skillSourceSyncMatch = /^\/api\/agent-config\/skill-sources\/([^/]+)\/sync$/.exec(pathname)
    if (skillSourceSyncMatch !== null && controller.syncAgentConfigSkillSource !== undefined) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWrite(principal, workspaceInfo, '同步 Skill 仓库源')
      const sourceId = decodeURIComponent(skillSourceSyncMatch[1] as string)
      const synced = await controller.syncAgentConfigSkillSource(sourceId)
      if (synced.changed) uiHub.agentConfigChanged(synced.rev)
      sendJson(req, res, 200, agentConfigSkillSourceSyncResponseSchema.parse(synced))
      return true
    }

    if (
      await handleAgentConfigEngineRoutes({
        req,
        res,
        pathname,
        method,
        principal,
        controller,
        uiHub,
        workspaceInfo,
      })
    ) {
      return true
    }

    if (
      await handleAgentConfigExtraRoutes({
        req,
        res,
        pathname,
        method,
        principal,
        controller,
        uiHub,
        workspaceInfo,
      })
    ) {
      return true
    }

    // 4. Zero-Hub 直连 GitHub Releases 与节点自更新
    if (pathname === '/api/releases/github' && controller.getGitHubReleases !== undefined) {
      if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      sendJson(req, res, 200, githubReleasesResponseSchema.parse(controller.getGitHubReleases()))
      return true
    }

    if (pathname === '/api/releases/source' && controller.updateReleaseSource !== undefined) {
      if (method !== 'PUT') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWrite(principal, workspaceInfo, '修改 GitHub 发布源配置')
      const body = parsePayload(releaseSourceUpdateRequestSchema, await readJsonBody(req))
      const source = await controller.updateReleaseSource(body)
      sendJson(req, res, 200, releaseSourceUpdateResponseSchema.parse({ source }))
      return true
    }

    if (pathname === '/api/releases/sync' && controller.syncGitHubReleases !== undefined) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWrite(principal, workspaceInfo, '同步 GitHub 发布列表')
      const body = parsePayload(githubSyncRequestSchema, (await readJsonBody(req)) ?? {})
      const synced = await controller.syncGitHubReleases(body)
      sendJson(req, res, 200, githubSyncResponseSchema.parse(synced))
      return true
    }

    if (pathname === '/api/releases/auto-update' && controller.setAutoUpdate !== undefined) {
      if (method !== 'PUT') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWrite(principal, workspaceInfo, '修改自动更新开关')
      const body = parsePayload(autoUpdateSetRequestSchema, await readJsonBody(req))
      const autoUpdate = await controller.setAutoUpdate(body.target, body.enabled)
      sendJson(req, res, 200, autoUpdateSetResponseSchema.parse({ autoUpdate }))
      return true
    }

    if (pathname === '/api/updates' && controller.listUpdates !== undefined) {
      if (method === 'GET') {
        const target = url.searchParams.get('target') ?? undefined
        const status = url.searchParams.get('status') ?? undefined
        const limitRaw = url.searchParams.get('limit')
        const limit =
          limitRaw !== null && Number.isFinite(Number(limitRaw)) ? Number(limitRaw) : undefined
        const updates = controller.listUpdates({
          ...(target !== undefined ? { target } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(limit !== undefined ? { limit } : {}),
        })
        sendJson(req, res, 200, updateListResponseSchema.parse({ updates }))
        return true
      }
      if (method === 'POST' && controller.createDirectUpdate !== undefined) {
        assertCanWrite(principal, workspaceInfo, '触发设备热更新')
        const body = parsePayload(createUpdateRequestSchema, await readJsonBody(req))
        const result = await controller.createDirectUpdate(body.target, body.version)
        sendJson(req, res, 200, updateResponseSchema.parse(result))
        return true
      }
      throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    }

    if (pathname === '/api/artifacts' && method === 'GET') {
      sendJson(req, res, 200, artifactListResponseSchema.parse({ artifacts: [] }))
      return true
    }

    return false
  } catch (error) {
    mapControllerError(error)
  }
}
