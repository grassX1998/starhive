import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  DEFAULT_ENGINE_INSTALL_POLICY,
  ENGINE_NAMES,
  FEATURE_HEADER,
  agentConfigSystemEngineUpdateRequestSchema,
  agentConfigSystemEngineUpdateResponseSchema,
  deviceEngineLoginCancelResponseSchema,
  deviceEngineLoginPollResponseSchema,
  deviceEngineLoginStartRequestSchema,
  deviceEngineLoginStartResponseSchema,
  deviceEngineLoginSubmitRequestSchema,
  deviceEngineLoginSubmitResponseSchema,
  deviceEnginesProbeAuthResponseSchema,
  deviceEnginesResponseSchema,
  engineAutoUpdateRunRequestSchema,
  engineAutoUpdateRunResponseSchema,
  engineAutoUpdateStatusResponseSchema,
  engineEnsureRequestSchema,
  engineEnsureResponseSchema,
  enginePolicyUpdateRequestSchema,
  enginePolicyUpdateResponseSchema,
  engineSystemUpdateRequestSchema,
  engineSystemUpdateResponseSchema,
  engineVersionsCheckResponseSchema,
  engineVersionsPutRequestSchema,
  engineVersionsPutResponseSchema,
  getEngineLockEntry,
  hasAgentConfigV3,
  hasEnginesV2,
  isSystemEngine,
  normalizePlatform,
  parseFeatureHeader,
  projectDeviceEnginesResponseWithoutAuth,
  projectDeviceEnginesResponseWithoutSystemEngines,
  projectEngineStatusMapWithoutAuth,
  projectEngineStatusMapWithoutSystemEngines,
  type AuthPrincipal,
  type EngineEnsureResponse,
  type EngineName,
  type EngineStatusMap,
  type EngineSystemUpdateResponse,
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

export interface DeviceEngineRouteContext {
  req: IncomingMessage
  res: ServerResponse
  pathname: string
  method: string
  principal: AuthPrincipal
  router: PeerRouter
  workspaceInfo?: WorkspaceRuntimeInfo
  requireWorkspaceWrite?: boolean
  controller?: ZeroHubWebController
}

export interface AgentConfigEngineRouteContext {
  req: IncomingMessage
  res: ServerResponse
  pathname: string
  method: string
  principal: AuthPrincipal
  controller: ZeroHubWebController
  uiHub: MeshUiHub
  workspaceInfo: WorkspaceRuntimeInfo | undefined
}

function missingEngines(): EngineStatusMap {
  return {
    claude: { status: 'missing' },
    codex: { status: 'missing' },
    opencode: { status: 'missing' },
    agy: { status: 'missing' },
  }
}

function assertCanWriteEngine(
  principal: AuthPrincipal,
  info: WorkspaceRuntimeInfo | undefined,
  requireWorkspaceWrite: boolean,
  actionLabel: string,
): void {
  if (
    principal.role === 'untrusted' ||
    (requireWorkspaceWrite ? info?.canWrite !== true : info !== undefined && !info.canWrite)
  ) {
    throw new WebHttpError(
      403,
      'UNAUTHORIZED',
      `当前会话或节点不具备管理写权限，无权${actionLabel}；请在活跃 Root / Trusted 管理节点执行`,
    )
  }
}

function mapEngineControllerError(error: unknown): never {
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
  if (code === 'BAD_REQUEST' || code === 'PROTOCOL_UNSUPPORTED') {
    throw new WebHttpError(400, code as ErrorCode, message)
  }
  if (
    code === 'CONFLICT' ||
    code === 'DEVICE_REVOKED' ||
    code === 'BROKER_DISCONNECTED' ||
    code === 'BROKER_UPDATING'
  ) {
    throw new WebHttpError(
      409,
      code === 'DEVICE_REVOKED' ? 'CONFLICT' : (code as ErrorCode),
      message,
    )
  }
  if (code === 'UNSUPPORTED_BY_DEVICE') {
    throw new WebHttpError(501, 'UNSUPPORTED_BY_DEVICE', message)
  }
  if (code === 'TIMEOUT') {
    throw new WebHttpError(504, 'TIMEOUT', message)
  }
  throw error
}

function assertEngineName(raw: string): EngineName {
  if (!(ENGINE_NAMES as readonly string[]).includes(raw)) {
    throw new WebHttpError(404, 'NOT_FOUND', `unknown engine ${raw}`)
  }
  return raw as EngineName
}

async function fallbackEnsureDeviceEngine(
  router: PeerRouter,
  deviceId: string,
  engine: EngineName,
): Promise<EngineEnsureResponse> {
  const summary = router.getSummary(deviceId)
  if (summary === undefined) {
    throw new WebHttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
  }
  if (!router.isOnline(deviceId)) {
    throw new WebHttpError(409, 'BROKER_DISCONNECTED', `device ${deviceId} is offline`)
  }
  if (!router.hasFeature(deviceId, 'engines.v1')) {
    throw new WebHttpError(
      501,
      'UNSUPPORTED_BY_DEVICE',
      `device ${deviceId} did not negotiate engines.v1`,
    )
  }
  if (isSystemEngine(engine) && !router.hasEnginesV2(deviceId)) {
    throw new WebHttpError(
      501,
      'UNSUPPORTED_BY_DEVICE',
      `device ${deviceId} did not negotiate engines.v2`,
    )
  }
  const platform = normalizePlatform(summary.os, summary.arch)
  const lockEntry = getEngineLockEntry(engine, platform)
  if (lockEntry === undefined) {
    throw new WebHttpError(
      400,
      'BAD_REQUEST',
      `device ${deviceId} platform ${summary.os}/${summary.arch} has no engine lock`,
    )
  }
  const version = lockEntry.version
  await router.request(deviceId, 'engines.ensure', { engine, version })
  return { engine, version }
}

async function fallbackUpdateDeviceSystemEngine(
  router: PeerRouter,
  deviceId: string,
  engine: EngineName,
): Promise<EngineSystemUpdateResponse> {
  const summary = router.getSummary(deviceId)
  if (summary === undefined) {
    throw new WebHttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
  }
  if (!router.isOnline(deviceId)) {
    throw new WebHttpError(409, 'BROKER_DISCONNECTED', `device ${deviceId} is offline`)
  }
  if (!router.hasFeature(deviceId, 'engines.v1')) {
    throw new WebHttpError(
      501,
      'UNSUPPORTED_BY_DEVICE',
      `device ${deviceId} did not negotiate engines.v1`,
    )
  }
  if (isSystemEngine(engine) && !router.hasEnginesV2(deviceId)) {
    throw new WebHttpError(
      501,
      'UNSUPPORTED_BY_DEVICE',
      `device ${deviceId} did not negotiate engines.v2`,
    )
  }
  await router.request(deviceId, 'engines.updateSystem', { engine })
  return { engine, accepted: true }
}

/** 处理 `/api/devices/:id/engines*` 全部设备级引擎管理、登录与登录态探测路由。 */
export async function handleDeviceEngineRoutes(ctx: DeviceEngineRouteContext): Promise<boolean> {
  const { req, res, pathname, method, principal, router, workspaceInfo, controller } = ctx
  const requireWorkspaceWrite = ctx.requireWorkspaceWrite ?? controller !== undefined

  try {
    const deviceEnginesMatch = /^\/api\/devices\/([^/]+)\/engines$/.exec(pathname)
    if (deviceEnginesMatch !== null) {
      if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const deviceId = decodeURIComponent(deviceEnginesMatch[1] as string)
      let full
      if (controller?.getDeviceEngines !== undefined) {
        full = controller.getDeviceEngines(deviceId)
      } else {
        const summary = router.getSummary(deviceId)
        if (summary === undefined) {
          throw new WebHttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
        }
        full = {
          policy: DEFAULT_ENGINE_INSTALL_POLICY,
          engines: summary.engines ?? missingEngines(),
        }
      }
      const restFeatures = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
      let payload = hasEnginesV2(restFeatures)
        ? full
        : projectDeviceEnginesResponseWithoutSystemEngines(full)
      if (!hasAgentConfigV3(restFeatures)) {
        payload = projectDeviceEnginesResponseWithoutAuth(payload)
      }
      sendJson(req, res, 200, deviceEnginesResponseSchema.parse(payload))
      return true
    }

    const enginePolicyMatch = /^\/api\/devices\/([^/]+)\/engines\/policy$/.exec(pathname)
    if (enginePolicyMatch !== null) {
      if (method !== 'PUT') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWriteEngine(principal, workspaceInfo, requireWorkspaceWrite, '修改设备引擎安装策略')
      const deviceId = decodeURIComponent(enginePolicyMatch[1] as string)
      const body = parsePayload(enginePolicyUpdateRequestSchema, await readJsonBody(req))
      if (controller?.updateDeviceEnginePolicy === undefined) {
        if (router.getSummary(deviceId) === undefined) {
          throw new WebHttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
        }
        throw new WebHttpError(
          501,
          'UNSUPPORTED_BY_DEVICE',
          'engine policy management is unavailable on this node',
        )
      }
      const payload = await controller.updateDeviceEnginePolicy(deviceId, body.policy)
      sendJson(req, res, 200, enginePolicyUpdateResponseSchema.parse(payload))
      return true
    }

    const engineEnsureMatch = /^\/api\/devices\/([^/]+)\/engines\/([^/]+)\/ensure$/.exec(pathname)
    if (engineEnsureMatch !== null) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWriteEngine(principal, workspaceInfo, requireWorkspaceWrite, '下发安装或同步 Agent 引擎')
      const deviceId = decodeURIComponent(engineEnsureMatch[1] as string)
      const engine = assertEngineName(decodeURIComponent(engineEnsureMatch[2] as string))
      parsePayload(engineEnsureRequestSchema, (await readJsonBody(req)) ?? {})
      const payload =
        controller?.ensureDeviceEngine !== undefined
          ? await controller.ensureDeviceEngine(deviceId, engine)
          : await fallbackEnsureDeviceEngine(router, deviceId, engine)
      sendJson(req, res, 200, engineEnsureResponseSchema.parse(payload))
      return true
    }

    const engineUpdateMatch = /^\/api\/devices\/([^/]+)\/engines\/([^/]+)\/update$/.exec(pathname)
    if (engineUpdateMatch !== null) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWriteEngine(principal, workspaceInfo, requireWorkspaceWrite, '触发系统引擎更新')
      const deviceId = decodeURIComponent(engineUpdateMatch[1] as string)
      const engine = assertEngineName(decodeURIComponent(engineUpdateMatch[2] as string))
      parsePayload(engineSystemUpdateRequestSchema, (await readJsonBody(req)) ?? {})
      const payload =
        controller?.updateDeviceSystemEngine !== undefined
          ? await controller.updateDeviceSystemEngine(deviceId, engine)
          : await fallbackUpdateDeviceSystemEngine(router, deviceId, engine)
      sendJson(req, res, 200, engineSystemUpdateResponseSchema.parse(payload))
      return true
    }

    const engineProbeAuthMatch = /^\/api\/devices\/([^/]+)\/engines\/probe-auth$/.exec(pathname)
    if (engineProbeAuthMatch !== null) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWriteEngine(principal, workspaceInfo, requireWorkspaceWrite, '探测引擎认证状态')
      const deviceId = decodeURIComponent(engineProbeAuthMatch[1] as string)
      const probed = await router.request(deviceId, 'engines.probeAuth', {})
      const restFeatures = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
      let engines = hasEnginesV2(restFeatures)
        ? probed.engines
        : projectEngineStatusMapWithoutSystemEngines(probed.engines)
      if (!hasAgentConfigV3(restFeatures)) {
        engines = projectEngineStatusMapWithoutAuth(engines)
      }
      sendJson(req, res, 200, deviceEnginesProbeAuthResponseSchema.parse({ engines }))
      return true
    }

    const engineLoginStartMatch = /^\/api\/devices\/([^/]+)\/engines\/([^/]+)\/login\/start$/.exec(
      pathname,
    )
    if (engineLoginStartMatch !== null) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWriteEngine(principal, workspaceInfo, requireWorkspaceWrite, '启动引擎登录')
      const deviceId = decodeURIComponent(engineLoginStartMatch[1] as string)
      const engine = assertEngineName(decodeURIComponent(engineLoginStartMatch[2] as string))
      const body = parsePayload(deviceEngineLoginStartRequestSchema, (await readJsonBody(req)) ?? {})
      const resBody = await router.request(deviceId, 'engines.loginStart', {
        engine,
        ...(body.method !== undefined ? { method: body.method } : {}),
      })
      sendJson(req, res, 200, deviceEngineLoginStartResponseSchema.parse(resBody))
      return true
    }

    const engineLoginSubmitMatch = /^\/api\/devices\/([^/]+)\/engines\/login\/([^/]+)\/submit$/.exec(
      pathname,
    )
    if (engineLoginSubmitMatch !== null) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWriteEngine(principal, workspaceInfo, requireWorkspaceWrite, '提交引擎登录凭证')
      const deviceId = decodeURIComponent(engineLoginSubmitMatch[1] as string)
      const sessionId = decodeURIComponent(engineLoginSubmitMatch[2] as string)
      const body = parsePayload(
        deviceEngineLoginSubmitRequestSchema,
        (await readJsonBody(req)) ?? {},
      )
      const resBody = await router.request(deviceId, 'engines.loginSubmit', {
        sessionId,
        input: body.input,
      })
      sendJson(req, res, 200, deviceEngineLoginSubmitResponseSchema.parse(resBody))
      return true
    }

    const engineLoginCancelMatch = /^\/api\/devices\/([^/]+)\/engines\/login\/([^/]+)\/cancel$/.exec(
      pathname,
    )
    if (engineLoginCancelMatch !== null) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWriteEngine(principal, workspaceInfo, requireWorkspaceWrite, '取消引擎登录')
      const deviceId = decodeURIComponent(engineLoginCancelMatch[1] as string)
      const sessionId = decodeURIComponent(engineLoginCancelMatch[2] as string)
      await router.request(deviceId, 'engines.loginCancel', { sessionId })
      sendJson(req, res, 200, deviceEngineLoginCancelResponseSchema.parse({ ok: true }))
      return true
    }

    const engineLoginPollMatch = /^\/api\/devices\/([^/]+)\/engines\/login\/([^/]+)$/.exec(pathname)
    if (engineLoginPollMatch !== null) {
      if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWriteEngine(principal, workspaceInfo, requireWorkspaceWrite, '查看引擎登录状态')
      const deviceId = decodeURIComponent(engineLoginPollMatch[1] as string)
      const sessionId = decodeURIComponent(engineLoginPollMatch[2] as string)
      const polled = await router.request(deviceId, 'engines.loginPoll', { sessionId })
      const restFeatures = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
      let engines = polled.engines
      if (engines !== undefined) {
        if (!hasEnginesV2(restFeatures)) {
          engines = projectEngineStatusMapWithoutSystemEngines(engines)
        }
        if (!hasAgentConfigV3(restFeatures)) {
          engines = projectEngineStatusMapWithoutAuth(engines)
        }
      }
      sendJson(
        req,
        res,
        200,
        deviceEngineLoginPollResponseSchema.parse({
          session: polled.session,
          ...(engines !== undefined ? { engines } : {}),
        }),
      )
      return true
    }

    return false
  } catch (error) {
    mapEngineControllerError(error)
  }
}

/** 处理 `/api/agent-config/engines/*` 全局引擎版本、批量同步与自动热更新路由。 */
export async function handleAgentConfigEngineRoutes(
  ctx: AgentConfigEngineRouteContext,
): Promise<boolean> {
  const { req, res, pathname, method, principal, controller, uiHub, workspaceInfo } = ctx

  try {
    if (pathname === '/api/agent-config/engines/system-update') {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWriteEngine(principal, workspaceInfo, true, '批量下发 Agent 引擎安装/同步')
      const body = parsePayload(
        agentConfigSystemEngineUpdateRequestSchema,
        (await readJsonBody(req)) ?? { engine: 'agy' },
      )
      if (controller.updateSystemEngineAll === undefined) {
        throw new WebHttpError(
          501,
          'UNSUPPORTED_BY_DEVICE',
          'bulk engine update is unavailable on this node',
        )
      }
      const payload = await controller.updateSystemEngineAll(body.engine)
      sendJson(req, res, 200, agentConfigSystemEngineUpdateResponseSchema.parse(payload))
      return true
    }

    if (pathname === '/api/agent-config/engines/check-updates') {
      if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      if (controller.checkEngineUpdates === undefined) {
        throw new WebHttpError(
          501,
          'UNSUPPORTED_BY_DEVICE',
          'engine update check is unavailable on this node',
        )
      }
      const payload = await controller.checkEngineUpdates()
      sendJson(req, res, 200, engineVersionsCheckResponseSchema.parse(payload))
      return true
    }

    if (pathname === '/api/agent-config/engines/versions') {
      if (method !== 'PUT') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWriteEngine(principal, workspaceInfo, true, '修改 Agent 引擎目标版本')
      const body = parsePayload(engineVersionsPutRequestSchema, await readJsonBody(req))
      if (controller.updateEngineVersions === undefined) {
        throw new WebHttpError(
          501,
          'UNSUPPORTED_BY_DEVICE',
          'engine version management is unavailable on this node',
        )
      }
      const payload = await controller.updateEngineVersions(body)
      uiHub.agentConfigChanged(payload.rev)
      sendJson(req, res, 200, engineVersionsPutResponseSchema.parse(payload))
      return true
    }

    if (pathname === '/api/agent-config/engines/auto-update') {
      if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const payload = controller.getEngineAutoUpdateStatus?.() ?? { running: false, items: [] }
      sendJson(req, res, 200, engineAutoUpdateStatusResponseSchema.parse(payload))
      return true
    }

    if (pathname === '/api/agent-config/engines/auto-update/run') {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      assertCanWriteEngine(principal, workspaceInfo, true, '手动触发 Agent 引擎自动热更新')
      const body = parsePayload(engineAutoUpdateRunRequestSchema, (await readJsonBody(req)) ?? {})
      const payload =
        controller.runEngineAutoUpdate !== undefined
          ? await controller.runEngineAutoUpdate(body.engine)
          : { checkedAt: new Date().toISOString(), items: [] }
      if (
        payload.items.some(item => item.status === 'updated') &&
        controller.getAgentConfig !== undefined
      ) {
        uiHub.agentConfigChanged(controller.getAgentConfig().config.rev)
      }
      sendJson(req, res, 200, engineAutoUpdateRunResponseSchema.parse(payload))
      return true
    }

    return false
  } catch (error) {
    mapEngineControllerError(error)
  }
}
