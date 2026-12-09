import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  DEFAULT_ENGINE_INSTALL_POLICY,
  ENGINE_LOCK,
  ENGINE_NAMES,
  FEATURE_HEADER,
  createProjectResponseSchema,
  createSessionRequestSchema,
  createSessionResponseSchema,
  deleteProjectResponseSchema,
  deviceEngineLoginCancelResponseSchema,
  deviceEngineLoginPollResponseSchema,
  deviceEngineLoginStartRequestSchema,
  deviceEngineLoginStartResponseSchema,
  deviceEngineLoginSubmitRequestSchema,
  deviceEngineLoginSubmitResponseSchema,
  deviceEnginesProbeAuthResponseSchema,
  deviceEnginesResponseSchema,
  deviceListQuerySchema,
  deviceListResponseSchema,
  engineEnsureRequestSchema,
  engineEnsureResponseSchema,
  enginePolicyUpdateRequestSchema,
  enginePolicyUpdateResponseSchema,
  engineSystemUpdateRequestSchema,
  engineSystemUpdateResponseSchema,
  execRequestSchema,
  execResponseSchema,
  hasAgentConfigV3,
  hasEnginesV2,
  hasMeshV1,
  killExecResponseSchema,
  killSessionResponseSchema,
  listSessionsResponseSchema,
  nodeWebConfigResponseSchema,
  nodeWebConfigSetBodySchema,
  parseFeatureHeader,
  projectDeviceEnginesResponseWithoutAuth,
  projectDeviceEnginesResponseWithoutSystemEngines,
  projectDeviceSummaryWithoutEngineAuth,
  projectDeviceSummaryWithoutMesh,
  projectDeviceSummaryWithoutSystemEngines,
  projectEngineStatusMapWithoutAuth,
  projectEngineStatusMapWithoutSystemEngines,
  projectLegacyDeviceSummary,
  projectListResponseSchema,
  projectRequestSchema,
  projectSessionsWithoutSystemEngines,
  type DeviceSummary,
  type EngineName,
  type EngineStatusMap,
} from '@starhive/protocol'

import {
  WebHttpError,
  formatZodIssues,
  headerValue,
  parsePayload,
  readJsonBody,
  sendJson,
} from '../http/helpers.js'
import type { PeerRouter, WorkspaceRuntimeInfo, ZeroHubWebController } from '../types.js'
import type { MeshUiHub } from '../ui/hub.js'

export interface DeviceRouteContext {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  pathname: string
  method: string
  router: PeerRouter
  uiHub: MeshUiHub
  workspaceInfo?: WorkspaceRuntimeInfo
  zeroHubControl?: ZeroHubWebController
}

/** 处理 `/api/devices*`、`/api/projects` 与设备级 `sessions`/`exec`/`web-config`/`engines/*` 路由。 */
export async function handleDeviceRoutes(ctx: DeviceRouteContext): Promise<boolean> {
  const { req, res, url, pathname, method, router, uiHub } = ctx

  if (pathname === '/api/devices') {
    if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const query: Record<string, string> = {}
    for (const [key, value] of url.searchParams) {
      if (key in query) {
        throw new WebHttpError(400, 'BAD_REQUEST', `duplicate query parameter: ${key}`)
      }
      query[key] = value
    }
    const parsedQuery = deviceListQuerySchema.safeParse(query)
    if (!parsedQuery.success) {
      throw new WebHttpError(400, 'BAD_REQUEST', formatZodIssues(parsedQuery.error))
    }
    let devices = router.listSummaries()
    if (parsedQuery.data.status !== undefined) {
      devices = devices.filter(d => d.status === parsedQuery.data.status)
    }
    const restFeatures = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
    if (!restFeatures.includes('engines.v1')) {
      devices = devices.map(projectLegacyDeviceSummary) as unknown as DeviceSummary[]
    } else {
      if (!hasEnginesV2(restFeatures)) devices = devices.map(projectDeviceSummaryWithoutSystemEngines)
      if (!hasAgentConfigV3(restFeatures)) devices = devices.map(projectDeviceSummaryWithoutEngineAuth)
      if (!hasMeshV1(restFeatures)) devices = devices.map(projectDeviceSummaryWithoutMesh)
    }
    sendJson(req, res, 200, deviceListResponseSchema.parse({ devices }))
    return true
  }

  if (pathname === '/api/projects') {
    if (method === 'GET') {
      const projects = await router.listProjects()
      sendJson(req, res, 200, projectListResponseSchema.parse({ projects }))
      return true
    }
    if (method === 'POST') {
      const body = parsePayload(projectRequestSchema, await readJsonBody(req))
      const project = await router.addProject(body.deviceId, body.path)
      const all = await router.listProjects()
      uiHub.projectsChanged(all)
      sendJson(req, res, 200, createProjectResponseSchema.parse({ project }))
      return true
    }
    if (method === 'DELETE') {
      const body = parsePayload(projectRequestSchema, await readJsonBody(req))
      await router.deleteProject(body.deviceId, body.path)
      const all = await router.listProjects()
      uiHub.projectsChanged(all)
      sendJson(req, res, 200, deleteProjectResponseSchema.parse({ ok: true }))
      return true
    }
    throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
  }

  const sessionsMatch = /^\/api\/devices\/([^/]+)\/sessions$/.exec(pathname)
  if (sessionsMatch !== null) {
    const deviceId = decodeURIComponent(sessionsMatch[1] as string)
    if (method === 'GET') {
      const result = await router.request(deviceId, 'session.list', {})
      const restFeatures = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
      const sessions = hasEnginesV2(restFeatures)
        ? result.sessions
        : projectSessionsWithoutSystemEngines(result.sessions)
      sendJson(req, res, 200, listSessionsResponseSchema.parse({ sessions }))
      return true
    }
    if (method === 'POST') {
      const body = parsePayload(createSessionRequestSchema, await readJsonBody(req))
      if (
        body.kind === 'agy' &&
        !(router.hasFeature(deviceId, 'engines.v1') && router.hasFeature(deviceId, 'engines.v2'))
      ) {
        throw new WebHttpError(501, 'UNSUPPORTED_BY_DEVICE', 'device does not support agy terminal sessions')
      }
      const created = await router.request(deviceId, 'session.create', body)
      sendJson(req, res, 200, createSessionResponseSchema.parse(created))
      return true
    }
    throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
  }

  const sessionKillMatch = /^\/api\/devices\/([^/]+)\/sessions\/([^/]+)$/.exec(pathname)
  if (sessionKillMatch !== null) {
    if (method !== 'DELETE') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const deviceId = decodeURIComponent(sessionKillMatch[1] as string)
    const name = decodeURIComponent(sessionKillMatch[2] as string)
    await router.request(deviceId, 'session.kill', { name })
    sendJson(req, res, 200, killSessionResponseSchema.parse({ ok: true }))
    return true
  }

  const execMatch = /^\/api\/devices\/([^/]+)\/exec$/.exec(pathname)
  if (execMatch !== null) {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const deviceId = decodeURIComponent(execMatch[1] as string)
    const body = parsePayload(execRequestSchema, await readJsonBody(req))
    const execId = randomUUID()
    await router.startExec(deviceId, execId, { execId, ...body })
    sendJson(req, res, 200, execResponseSchema.parse({ execId }))
    return true
  }

  const execKillMatch = /^\/api\/devices\/([^/]+)\/exec\/([^/]+)\/kill$/.exec(pathname)
  if (execKillMatch !== null) {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const deviceId = decodeURIComponent(execKillMatch[1] as string)
    const execId = decodeURIComponent(execKillMatch[2] as string)
    if (!router.hasActiveExec(deviceId, execId)) {
      throw new WebHttpError(404, 'NOT_FOUND', `exec ${execId} not found`)
    }
    await router.request(deviceId, 'exec.kill', { execId })
    sendJson(req, res, 200, killExecResponseSchema.parse({ ok: true }))
    return true
  }

  const webConfigMatch = /^\/api\/devices\/([^/]+)\/web-config$/.exec(pathname)
  if (webConfigMatch !== null) {
    const deviceId = decodeURIComponent(webConfigMatch[1] as string)
    if (method === 'GET') {
      const resBody = await router.request(deviceId, 'node.webConfig.get', {})
      sendJson(req, res, 200, nodeWebConfigResponseSchema.parse(resBody))
      return true
    }
    if (method === 'PUT') {
      if (ctx.workspaceInfo !== undefined && !ctx.workspaceInfo.canWrite) {
        throw new WebHttpError(
          403,
          'UNAUTHORIZED',
          '当前会话为非管理角色（untrusted），无权修改节点 Web 服务配置',
        )
      }
      const body = parsePayload(nodeWebConfigSetBodySchema, await readJsonBody(req))
      const resBody = await router.request(deviceId, 'node.webConfig.set', body)
      sendJson(req, res, 200, nodeWebConfigResponseSchema.parse(resBody))
      return true
    }
    throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
  }

  return handleDeviceEngineRoutes(ctx)
}

function fallbackEngineStatusMap(): EngineStatusMap {
  return {
    claude: { status: 'missing' },
    codex: { status: 'missing' },
    opencode: { status: 'missing' },
  }
}

async function handleDeviceEngineRoutes(ctx: DeviceRouteContext): Promise<boolean> {
  const { req, res, pathname, method, router, workspaceInfo, zeroHubControl } = ctx

  const deviceEnginesMatch = /^\/api\/devices\/([^/]+)\/engines$/.exec(pathname)
  if (deviceEnginesMatch !== null) {
    if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const deviceId = decodeURIComponent(deviceEnginesMatch[1] as string)
    const summary = router.getSummary(deviceId)
    if (summary === undefined) {
      throw new WebHttpError(404, 'NOT_FOUND', `device ${deviceId} not found`)
    }
    const policy = zeroHubControl?.getDeviceEnginePolicy?.(deviceId) ?? DEFAULT_ENGINE_INSTALL_POLICY
    const restFeatures = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
    let payload = deviceEnginesResponseSchema.parse({
      policy,
      engines: summary.engines ?? fallbackEngineStatusMap(),
    })
    if (!hasEnginesV2(restFeatures)) {
      payload = projectDeviceEnginesResponseWithoutSystemEngines(payload)
    }
    if (!hasAgentConfigV3(restFeatures)) {
      payload = projectDeviceEnginesResponseWithoutAuth(payload)
    }
    sendJson(req, res, 200, payload)
    return true
  }

  const enginePolicyMatch = /^\/api\/devices\/([^/]+)\/engines\/policy$/.exec(pathname)
  if (enginePolicyMatch !== null) {
    if (method !== 'PUT') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    if (workspaceInfo !== undefined && !workspaceInfo.canWrite) {
      throw new WebHttpError(
        403,
        'UNAUTHORIZED',
        '当前会话为非管理角色（untrusted），无权修改设备引擎安装策略',
      )
    }
    const deviceId = decodeURIComponent(enginePolicyMatch[1] as string)
    if (router.getSummary(deviceId) === undefined) {
      throw new WebHttpError(404, 'NOT_FOUND', `device ${deviceId} not found`)
    }
    const body = parsePayload(enginePolicyUpdateRequestSchema, await readJsonBody(req))
    const result =
      zeroHubControl?.setDeviceEnginePolicy !== undefined
        ? await zeroHubControl.setDeviceEnginePolicy(deviceId, body.policy)
        : { policy: body.policy }
    sendJson(req, res, 200, enginePolicyUpdateResponseSchema.parse(result))
    return true
  }

  const engineEnsureMatch = /^\/api\/devices\/([^/]+)\/engines\/([^/]+)\/ensure$/.exec(pathname)
  if (engineEnsureMatch !== null) {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    if (workspaceInfo !== undefined && !workspaceInfo.canWrite) {
      throw new WebHttpError(
        403,
        'UNAUTHORIZED',
        '当前会话为非管理角色（untrusted），无权触发设备引擎安装或同步',
      )
    }
    const deviceId = decodeURIComponent(engineEnsureMatch[1] as string)
    const engine = decodeURIComponent(engineEnsureMatch[2] as string)
    if (!(ENGINE_NAMES as readonly string[]).includes(engine)) {
      throw new WebHttpError(404, 'NOT_FOUND', `unknown engine ${engine}`)
    }
    parsePayload(engineEnsureRequestSchema, (await readJsonBody(req)) ?? {})
    const engineName = engine as EngineName
    if (engineName === 'agy' && !router.hasEnginesV2(deviceId)) {
      throw new WebHttpError(501, 'UNSUPPORTED_BY_DEVICE', 'device does not support agy engine')
    }
    const target = zeroHubControl?.getAgentConfig?.().config.engineVersions?.[engineName]
    const version = target?.version ?? ENGINE_LOCK[engineName]['linux-x64'].version
    await router.request(deviceId, 'engines.ensure', { engine: engineName, version })
    sendJson(req, res, 200, engineEnsureResponseSchema.parse({ engine: engineName, version }))
    return true
  }

  const engineUpdateMatch = /^\/api\/devices\/([^/]+)\/engines\/([^/]+)\/update$/.exec(pathname)
  if (engineUpdateMatch !== null) {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    if (workspaceInfo !== undefined && !workspaceInfo.canWrite) {
      throw new WebHttpError(
        403,
        'UNAUTHORIZED',
        '当前会话为非管理角色（untrusted），无权触发设备引擎更新',
      )
    }
    const deviceId = decodeURIComponent(engineUpdateMatch[1] as string)
    const engine = decodeURIComponent(engineUpdateMatch[2] as string)
    if (!(ENGINE_NAMES as readonly string[]).includes(engine)) {
      throw new WebHttpError(404, 'NOT_FOUND', `unknown engine ${engine}`)
    }
    parsePayload(engineSystemUpdateRequestSchema, (await readJsonBody(req)) ?? {})
    const engineName = engine as EngineName
    if (engineName === 'agy' && !router.hasEnginesV2(deviceId)) {
      throw new WebHttpError(501, 'UNSUPPORTED_BY_DEVICE', 'device does not support agy engine')
    }
    await router.request(deviceId, 'engines.updateSystem', { engine: engineName })
    sendJson(
      req,
      res,
      200,
      engineSystemUpdateResponseSchema.parse({ engine: engineName, accepted: true }),
    )
    return true
  }

  const engineProbeAuthMatch = /^\/api\/devices\/([^/]+)\/engines\/probe-auth$/.exec(pathname)
  if (engineProbeAuthMatch !== null) {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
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
    const deviceId = decodeURIComponent(engineLoginStartMatch[1] as string)
    const engine = decodeURIComponent(engineLoginStartMatch[2] as string)
    if (!(ENGINE_NAMES as readonly string[]).includes(engine)) {
      throw new WebHttpError(404, 'NOT_FOUND', `unknown engine ${engine}`)
    }
    const body = parsePayload(deviceEngineLoginStartRequestSchema, (await readJsonBody(req)) ?? {})
    const resBody = await router.request(deviceId, 'engines.loginStart', {
      engine: engine as EngineName,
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
    const deviceId = decodeURIComponent(engineLoginSubmitMatch[1] as string)
    const sessionId = decodeURIComponent(engineLoginSubmitMatch[2] as string)
    const body = parsePayload(deviceEngineLoginSubmitRequestSchema, (await readJsonBody(req)) ?? {})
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
    const deviceId = decodeURIComponent(engineLoginCancelMatch[1] as string)
    const sessionId = decodeURIComponent(engineLoginCancelMatch[2] as string)
    await router.request(deviceId, 'engines.loginCancel', { sessionId })
    sendJson(req, res, 200, deviceEngineLoginCancelResponseSchema.parse({ ok: true }))
    return true
  }

  const engineLoginPollMatch = /^\/api\/devices\/([^/]+)\/engines\/login\/([^/]+)$/.exec(pathname)
  if (engineLoginPollMatch !== null) {
    if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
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
}
