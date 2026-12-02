import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  agentConfigConflictResponseSchema,
  agentConfigGetResponseSchema,
  agentConfigImportApplyRequestSchema,
  agentConfigImportApplyResponseSchema,
  agentConfigImportScanRequestSchema,
  agentConfigImportScanResponseSchema,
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
  agentConfigSyncProviderModelsRequestSchema,
  agentConfigSyncProviderModelsResponseSchema,
  agentConfigSystemEngineUpdateRequestSchema,
  agentConfigSystemEngineUpdateResponseSchema,
  engineAutoUpdateRunRequestSchema,
  engineAutoUpdateRunResponseSchema,
  engineAutoUpdateStatusResponseSchema,
  engineVersionsCheckResponseSchema,
  engineVersionsPutRequestSchema,
  engineVersionsPutResponseSchema,
  FEATURE_HEADER,
  MAX_AGENT_SKILL_FILE_BASE64_CHARS,
  parseFeatureHeader,
  preserveAgentConfigV3OnLegacyPut,
  preserveAgentConfigV4OnLegacyPut,
  preserveAgentConfigV5OnLegacyPut,
  preserveSystemEnginesOnLegacyPut,
  projectAgentConfigWithoutModels,
  projectAgentConfigWithoutSystemEngines,
  projectAgentConfigWithoutV3,
  projectAgentConfigWithoutV4,
  projectAgentConfigWithoutV5,
  pruneSystemEngineDevices,
} from '@starhive/protocol'

import type { AgentConfigService } from '../../agentConfigService.js'
import type { Auth } from '../../auth.js'
import type { EngineAutoUpdater } from '../../engineAutoUpdater.js'
import type { EngineService } from '../../engineService.js'
import type { Store } from '../../store.js'
import {
  assertDto,
  decodeParam,
  ensureMethod,
  headerValue,
  parsePayload,
  readJsonBody,
  requireAdmin,
  restHasAgentConfigV3,
  restHasAgentConfigV4,
  restHasAgentConfigV5,
  restHasEnginesV2,
  sendJson,
} from '../helpers.js'

/**
 * Skill 附件上传的专属请求体预算：只放宽这一条路由，不改全站 1 MiB 默认上限。
 * 5 MiB 原始字节经 base64 约 6.99M 字符，再留出 JSON 字段开销。
 */
const MAX_AGENT_SKILL_FILE_BODY_BYTES = MAX_AGENT_SKILL_FILE_BASE64_CHARS + 256 * 1024

export interface AgentConfigRouteDeps {
  auth: Auth
  store: Store
  agentConfig: AgentConfigService
  engines: EngineService
  engineAutoUpdater?: EngineAutoUpdater
}

/**
 * 处理 `/api/agent-config*` 路由；命中返回 `true`。
 */
export async function handleAgentConfigRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  deps: AgentConfigRouteDeps,
): Promise<boolean> {
  if (pathname === '/api/agent-config') {
    ensureMethod(method, ['GET', 'PUT'])
    requireAdmin(req, deps.auth)
    const supportsModelCatalog = parseFeatureHeader(headerValue(req, FEATURE_HEADER)).includes(
      'agentConfig.v2',
    )
    const supportsSystemEngines = restHasEnginesV2(req)
    const supportsAgentConfigV3 = restHasAgentConfigV3(req)
    const supportsAgentConfigV4 = restHasAgentConfigV4(req)
    const supportsAgentConfigV5 = restHasAgentConfigV5(req)
    if (method === 'GET') {
      const full = deps.agentConfig.getResponse()
      let config = supportsModelCatalog ? full.config : projectAgentConfigWithoutModels(full.config)
      if (!supportsSystemEngines) config = projectAgentConfigWithoutSystemEngines(config)
      if (!supportsAgentConfigV3) config = projectAgentConfigWithoutV3(config)
      if (!supportsAgentConfigV4) config = projectAgentConfigWithoutV4(config)
      if (!supportsAgentConfigV5) config = projectAgentConfigWithoutV5(config)
      const payload = config === full.config ? full : { ...full, config }
      assertDto(agentConfigGetResponseSchema, payload)
      sendJson(res, 200, payload)
      return true
    }
    const body = parsePayload(agentConfigPutRequestSchema, await readJsonBody(req))
    if (!supportsModelCatalog) {
      const existing = deps.agentConfig.getConfig()
      if (existing.model.models !== undefined) {
        body.config = {
          ...body.config,
          model: { ...body.config.model, models: existing.model.models },
        }
      }
    }
    const knownDeviceIds = deps.store.listDevices().map(row => row.id)
    if (!supportsSystemEngines) {
      body.config = preserveSystemEnginesOnLegacyPut(
        body.config,
        deps.agentConfig.getConfig(),
        knownDeviceIds,
      )
    } else if (body.config.systemEngines !== undefined) {
      body.config = {
        ...body.config,
        systemEngines: pruneSystemEngineDevices(body.config.systemEngines, knownDeviceIds),
      }
    }
    if (!supportsAgentConfigV3) {
      body.config = preserveAgentConfigV3OnLegacyPut(body.config, deps.agentConfig.getConfig())
    }
    if (!supportsAgentConfigV4) {
      body.config = preserveAgentConfigV4OnLegacyPut(body.config, deps.agentConfig.getConfig())
    }
    if (!supportsAgentConfigV5) {
      body.config = preserveAgentConfigV5OnLegacyPut(body.config, deps.agentConfig.getConfig())
    }
    const result = deps.agentConfig.put(body)
    if (!result.ok) {
      const payload = { error: 'CONFLICT' as const, rev: result.rev }
      assertDto(agentConfigConflictResponseSchema, payload)
      sendJson(res, 409, payload)
      return true
    }
    const payload = { rev: result.rev, updatedAt: result.updatedAt }
    assertDto(agentConfigPutResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const agentSecretMatch = /^\/api\/agent-config\/secrets\/([^/]+)$/.exec(pathname)
  if (agentSecretMatch !== null) {
    ensureMethod(method, ['PUT', 'DELETE'])
    requireAdmin(req, deps.auth)
    const secretId = decodeParam(agentSecretMatch[1] as string)
    if (method === 'PUT') {
      const body = parsePayload(agentConfigSecretPutRequestSchema, await readJsonBody(req))
      const payload = deps.agentConfig.setSecret(secretId, body.value)
      assertDto(agentConfigSecretPutResponseSchema, payload)
      sendJson(res, 200, payload)
      return true
    }
    const payload = deps.agentConfig.deleteSecret(secretId)
    assertDto(agentConfigSecretDeleteResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const skillFileMatch = /^\/api\/agent-config\/skills\/([^/]+)\/files$/.exec(pathname)
  if (skillFileMatch !== null) {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const skillId = decodeParam(skillFileMatch[1] as string)
    const body = parsePayload(
      agentConfigSkillFileUploadRequestSchema,
      await readJsonBody(req, MAX_AGENT_SKILL_FILE_BODY_BYTES),
    )
    const payload = deps.agentConfig.uploadSkillFile(skillId, body)
    assertDto(agentConfigSkillFileUploadResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const skillSourceSyncMatch = /^\/api\/agent-config\/skill-sources\/([^/]+)\/sync$/.exec(pathname)
  if (skillSourceSyncMatch !== null) {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const sourceId = decodeParam(skillSourceSyncMatch[1] as string)
    const payload = await deps.agentConfig.syncSkillSource(sourceId)
    assertDto(agentConfigSkillSourceSyncResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  if (pathname === '/api/agent-config/model-test') {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const raw = await readJsonBody(req)
    const body = parsePayload(agentConfigModelTestRequestSchema, raw ?? {})
    const payload = await deps.agentConfig.modelTest(body)
    assertDto(agentConfigModelTestResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  if (pathname === '/api/agent-config/providers/sync-models') {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const raw = await readJsonBody(req)
    const body = parsePayload(agentConfigSyncProviderModelsRequestSchema, raw ?? {})
    const payload = await deps.agentConfig.syncProviderModels(body)
    assertDto(agentConfigSyncProviderModelsResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  if (pathname === '/api/agent-config/import/scan') {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const body = parsePayload(agentConfigImportScanRequestSchema, await readJsonBody(req))
    const scan = await deps.agentConfig.importScan(body.deviceId)
    assertDto(agentConfigImportScanResponseSchema, scan)
    sendJson(res, 200, scan)
    return true
  }

  if (pathname === '/api/agent-config/import/apply') {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const body = parsePayload(agentConfigImportApplyRequestSchema, await readJsonBody(req))
    const result = deps.agentConfig.importApply(body)
    if (!result.ok) {
      const payload = { error: 'CONFLICT' as const, rev: result.rev }
      assertDto(agentConfigConflictResponseSchema, payload)
      sendJson(res, 409, payload)
      return true
    }
    const payload = { ok: true as const }
    assertDto(agentConfigImportApplyResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  if (pathname === '/api/agent-config/engines/check-updates') {
    ensureMethod(method, ['GET'])
    requireAdmin(req, deps.auth)
    const payload = await deps.agentConfig.checkEngineUpdates()
    assertDto(engineVersionsCheckResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  if (pathname === '/api/agent-config/engines/versions') {
    ensureMethod(method, ['PUT'])
    requireAdmin(req, deps.auth)
    const body = parsePayload(engineVersionsPutRequestSchema, await readJsonBody(req))
    const payload = await deps.agentConfig.updateEngineVersions(body)
    assertDto(engineVersionsPutResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  if (pathname === '/api/agent-config/engines/system-update') {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const raw = await readJsonBody(req)
    const body = parsePayload(agentConfigSystemEngineUpdateRequestSchema, raw ?? { engine: 'agy' })
    const payload = await deps.engines.updateSystemAllOnline(body.engine)
    assertDto(agentConfigSystemEngineUpdateResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  if (pathname === '/api/agent-config/engines/auto-update') {
    ensureMethod(method, ['GET'])
    requireAdmin(req, deps.auth)
    const payload = deps.engineAutoUpdater?.getStatus() ?? { running: false, items: [] }
    assertDto(engineAutoUpdateStatusResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  if (pathname === '/api/agent-config/engines/auto-update/run') {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const raw = await readJsonBody(req)
    const body = parsePayload(engineAutoUpdateRunRequestSchema, raw ?? {})
    const payload =
      deps.engineAutoUpdater !== undefined
        ? await deps.engineAutoUpdater.runNow(body.engine)
        : { checkedAt: new Date().toISOString(), items: [] }
    assertDto(engineAutoUpdateRunResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  return false
}
