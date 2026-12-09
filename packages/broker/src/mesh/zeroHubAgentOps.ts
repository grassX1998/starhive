import {
  ENGINE_NAMES,
  MANAGED_ENGINES,
  MAX_AGENT_BLOB_CHUNK_BYTES,
  type AgentConfig,
  type AgentConfigImportApplyRequest,
  type AgentConfigImportApplyResponse,
  type AgentConfigImportScanResponse,
  type AgentConfigSyncProviderModelsItem,
  type AgentConfigSyncProviderModelsRequest,
  type AgentConfigSyncProviderModelsResponse,
  type AgentConfigValue,
  type AgentText,
  type EngineUseMap,
  type ImportKeyValue,
  type ImportMcpServer,
  type ImportScan,
  type McpServer,
  type ModelCatalog,
  type ModelEntry,
  type ProviderConfig,
  type Skill,
  type Subagent,
} from '@starhive/protocol'
import type { PeerRouter } from '@starhive/web-server'

import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { createZeroHubEngineOps } from './zeroHubEngineOps.js'

const IMPORT_SCAN_TTL_MS = 10 * 60 * 1000
const MODEL_SYNC_TIMEOUT_MS = 15_000

interface CachedImportScan {
  deviceId: string
  scan: ImportScan
  expiresAtMs: number
  used: boolean
}

export interface CreateZeroHubAgentOpsParams {
  workspace: WorkspaceRuntime
  agentConfig: WorkspaceAgentConfigService
  router: PeerRouter
}

function normalizeModelsEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '')
  return /\/v1$/i.test(trimmed) ? `${trimmed}/models` : `${trimmed}/v1/models`
}

function parseRemoteModels(payload: unknown): ModelEntry[] {
  const list = Array.isArray(payload)
    ? payload
    : payload !== null &&
        typeof payload === 'object' &&
        Array.isArray((payload as { data?: unknown }).data)
      ? ((payload as { data: unknown[] }).data)
      : []
  const seen = new Set<string>()
  const entries: ModelEntry[] = []
  for (const raw of list) {
    if (raw === null || typeof raw !== 'object') continue
    const id = typeof (raw as { id?: unknown }).id === 'string' ? (raw as { id: string }).id.trim() : ''
    if (id.length === 0 || id.length > 200 || seen.has(id)) continue
    seen.add(id)
    const labelRaw =
      (raw as { display_name?: unknown; name?: unknown }).display_name ??
      (raw as { name?: unknown }).name
    const label =
      typeof labelRaw === 'string' && labelRaw.trim().length > 0
        ? labelRaw.trim().slice(0, 200)
        : undefined
    entries.push({
      id,
      ...(label !== undefined && label !== id ? { label } : {}),
    })
    if (entries.length >= 256) break
  }
  return entries
}

async function fetchModelsFromEndpoint(
  baseUrl: string,
  apiKey: string | undefined,
): Promise<ModelEntry[]> {
  const url = normalizeModelsEndpoint(baseUrl)
  const headers: Record<string, string> = { accept: 'application/json' }
  if (apiKey !== undefined && apiKey.length > 0) {
    headers.authorization = `Bearer ${apiKey}`
    headers['x-api-key'] = apiKey
  }
  const response = await fetch(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(MODEL_SYNC_TIMEOUT_MS),
  })
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
  }
  const json: unknown = await response.json()
  return parseRemoteModels(json)
}

function mergeModelsIntoCatalog(
  existing: ModelCatalog | undefined,
  models: ModelEntry[],
): ModelCatalog {
  const next: ModelCatalog = { ...(existing ?? {}) }
  for (const engine of MANAGED_ENGINES) {
    const prevById = new Map((existing?.[engine] ?? []).map(item => [item.id, item]))
    next[engine] = models.map(entry => {
      const prev = prevById.get(entry.id)
      return prev === undefined ? entry : { ...prev, ...entry }
    })
  }
  return next
}

function defaultEngineUseMap(): EngineUseMap {
  return {
    claude: { enabled: true },
    codex: { enabled: true },
    opencode: { enabled: true },
  }
}

function convertImportKvRecord(
  mcpId: string,
  entries: readonly ImportKeyValue[] | undefined,
): Record<string, AgentConfigValue> | undefined {
  if (entries === undefined || entries.length === 0) return undefined
  const out: Record<string, AgentConfigValue> = {}
  for (const item of entries) {
    out[item.key] =
      'literal' in item.value
        ? { literal: item.value.literal }
        : {
            secret: {
              secretId: `mcp_${mcpId}_${item.key}`.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128),
            },
          }
  }
  return out
}

function convertImportMcp(item: ImportMcpServer, onlyDevice: string | undefined): McpServer {
  const base = {
    id: item.id,
    name: item.name,
    engines: defaultEngineUseMap(),
    ...(onlyDevice !== undefined ? { onlyDevice } : {}),
    ...(item.startupTimeoutSec !== undefined ? { startupTimeoutSec: item.startupTimeoutSec } : {}),
    ...(item.toolTimeoutSec !== undefined ? { toolTimeoutSec: item.toolTimeoutSec } : {}),
  }
  if (item.transport.type === 'stdio') {
    const env = convertImportKvRecord(item.id, item.transport.env)
    return {
      ...base,
      transport: {
        type: 'stdio',
        command: item.transport.command,
        ...(item.transport.args !== undefined ? { args: item.transport.args } : {}),
        ...(item.transport.cwd !== undefined ? { cwd: item.transport.cwd } : {}),
        ...(env !== undefined ? { env } : {}),
      },
    }
  }
  const headers = convertImportKvRecord(item.id, item.transport.headers)
  if (item.transport.type === 'http') {
    return {
      ...base,
      transport: {
        type: 'http',
        url: item.transport.url,
        ...(headers !== undefined ? { headers } : {}),
      },
    }
  }
  return {
    ...base,
    transport: {
      type: 'sse',
      url: item.transport.url,
      ...(headers !== undefined ? { headers } : {}),
    },
  }
}

function collectBlobRefsFromText(text: AgentText | undefined, out: Set<string>): void {
  if (text !== undefined && typeof text === 'object' && 'blob' in text) {
    out.add(text.blob)
  }
}

/**
 * Zero-Hub AgentConfig 扩展操作集合（Provider 模型同步、配置导入向导 + 委托引擎版本操作）。
 */
export function createZeroHubAgentOps(params: CreateZeroHubAgentOpsParams) {
  const { workspace, agentConfig, router } = params
  const engineOps = createZeroHubEngineOps({ agentConfig, router })
  const scanCache = new Map<string, CachedImportScan>()

  function pruneExpiredScans(nowMs: number): void {
    for (const [id, entry] of scanCache) {
      if (entry.expiresAtMs <= nowMs) scanCache.delete(id)
    }
  }

  async function pullScanBlob(deviceId: string, scanId: string, sha256: string): Promise<void> {
    if (workspace.store.blobs.has(sha256)) return
    const chunks: Buffer[] = []
    let offset = 0
    for (;;) {
      const res = await router.request(deviceId, 'agentConfig.scanBlobGet', {
        scanId,
        sha256,
        offset,
        length: MAX_AGENT_BLOB_CHUNK_BYTES,
      })
      const buf = Buffer.from(res.data, 'base64')
      chunks.push(buf)
      offset += buf.byteLength
      if (res.eof || buf.byteLength === 0) break
    }
    workspace.store.blobs.putVerified(sha256, Buffer.concat(chunks))
  }

  async function syncAgentConfigProviderModels(
    body: AgentConfigSyncProviderModelsRequest,
  ): Promise<AgentConfigSyncProviderModelsResponse> {
    const persist = body.persist === true
    const current = agentConfig.getConfig()
    const providers = current.providers ?? []

    if (body.baseUrl !== undefined && !persist) {
      const id = body.providerId ?? 'preview'
      const secret = body.secretId !== undefined ? workspace.store.readSecret(body.secretId) : undefined
      try {
        const models = await fetchModelsFromEndpoint(body.baseUrl, secret)
        return {
          changed: false,
          results: [{ providerId: id, ok: true, count: models.length, models }],
        }
      } catch (error) {
        return {
          changed: false,
          results: [
            {
              providerId: id,
              ok: false,
              count: 0,
              error: error instanceof Error ? error.message : String(error),
            },
          ],
        }
      }
    }

    const targets: ProviderConfig[] =
      body.providerId !== undefined
        ? providers.filter(item => item.id === body.providerId)
        : providers
    if (body.providerId !== undefined && targets.length === 0) {
      throw new BrokerRequestError('NOT_FOUND', `未找到 Provider：${body.providerId}`)
    }

    const results: AgentConfigSyncProviderModelsItem[] = []
    const syncedById = new Map<string, ModelEntry[]>()

    for (const provider of targets) {
      const baseUrl =
        body.providerId === provider.id && body.baseUrl !== undefined
          ? body.baseUrl
          : (provider.openaiBaseUrl ?? provider.baseUrl)
      const secretId =
        body.providerId === provider.id && body.secretId !== undefined
          ? body.secretId
          : provider.keySecret.secretId
      const secret = workspace.store.readSecret(secretId)
      try {
        const models = await fetchModelsFromEndpoint(baseUrl, secret)
        syncedById.set(provider.id, models)
        results.push({ providerId: provider.id, ok: true, count: models.length, models })
      } catch (error) {
        results.push({
          providerId: provider.id,
          ok: false,
          count: 0,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    if (!persist || syncedById.size === 0) {
      return { changed: false, results }
    }

    const nextProviders = providers.map(provider => {
      const models = syncedById.get(provider.id)
      if (models === undefined) return provider
      return {
        ...provider,
        models: mergeModelsIntoCatalog(provider.models, models),
      }
    })
    const putRes = await agentConfig.put({
      rev: current.rev,
      config: { ...current, providers: nextProviders },
    })
    if (!putRes.ok) {
      throw new BrokerRequestError('CONFLICT', `配置版本冲突（当前 rev=${putRes.rev}），请刷新后重试`)
    }
    return {
      rev: putRes.rev,
      updatedAt: putRes.updatedAt,
      changed: true,
      results,
    }
  }

  async function scanAgentConfigImport(deviceId: string): Promise<AgentConfigImportScanResponse> {
    if (router.getSummary(deviceId) === undefined) {
      throw new BrokerRequestError('NOT_FOUND', `未找到目标设备：${deviceId}`)
    }
    if (!router.isOnline(deviceId)) {
      throw new BrokerRequestError('BROKER_DISCONNECTED', `设备 ${deviceId} 当前离线，无法扫描配置`)
    }
    const nowMs = Date.now()
    pruneExpiredScans(nowMs)
    const scan = await router.request(deviceId, 'agentConfig.scan', {}, 30_000)
    scanCache.set(scan.scanId, {
      deviceId,
      scan,
      expiresAtMs: nowMs + IMPORT_SCAN_TTL_MS,
      used: false,
    })
    return scan
  }

  async function applyAgentConfigImport(
    body: AgentConfigImportApplyRequest,
  ): Promise<AgentConfigImportApplyResponse> {
    const nowMs = Date.now()
    pruneExpiredScans(nowMs)
    const cached = scanCache.get(body.scanId)
    if (cached === undefined) {
      throw new BrokerRequestError('NOT_FOUND', '导入扫描会话不存在或已过期，请重新扫描')
    }
    if (cached.used) {
      throw new BrokerRequestError('CONFLICT', '该扫描结果已导入过，请重新扫描')
    }

    const current = agentConfig.getConfig()
    if (current.rev !== body.expectedRev) {
      throw new BrokerRequestError('CONFLICT', `配置版本已变更（当前 rev=${current.rev}），请刷新后重试`)
    }

    const { scan, deviceId } = cached
    const scopeDeviceId = body.scope === 'global' ? undefined : body.scope.deviceId
    const onlyDevice = scopeDeviceId

    const blobRefs = new Set<string>()
    if (body.selection.instructions && scan.instructions !== undefined) {
      collectBlobRefsFromText(scan.instructions.text, blobRefs)
      for (const engine of ENGINE_NAMES) {
        collectBlobRefsFromText(scan.instructions.byEngine?.[engine]?.append, blobRefs)
      }
    }
    const selectedSkillMap = new Map((body.selection.skills ?? []).map(item => [item.id, item]))
    for (const skill of scan.skills) {
      if (!selectedSkillMap.has(skill.id)) continue
      collectBlobRefsFromText(skill.body, blobRefs)
      for (const file of skill.files) blobRefs.add(file.sha256)
    }
    const selectedAgentMap = new Map((body.selection.agents ?? []).map(item => [item.id, item]))
    for (const agent of scan.agents) {
      if (!selectedAgentMap.has(agent.id)) continue
      collectBlobRefsFromText(agent.prompt, blobRefs)
    }
    for (const sha256 of blobRefs) {
      await pullScanBlob(deviceId, scan.scanId, sha256)
    }

    let next: AgentConfig = {
      ...current,
      skills: [...current.skills],
      mcp: [...current.mcp],
      agents: [...current.agents],
      deviceOverrides: { ...current.deviceOverrides },
    }

    if (body.selection.model && scan.model !== undefined) {
      const modelPatch = {
        ...(scan.model.name !== undefined ? { name: scan.model.name } : {}),
        ...(scan.model.baseUrl !== undefined ? { baseUrl: scan.model.baseUrl } : {}),
        ...(scan.model.defaultModels !== undefined
          ? { defaultModels: { ...next.model.defaultModels, ...scan.model.defaultModels } }
          : {}),
      }
      if (scopeDeviceId === undefined) {
        next = { ...next, model: { ...next.model, ...modelPatch } }
      } else {
        const deviceMap = { ...(next.deviceOverrides[scopeDeviceId] ?? {}) }
        deviceMap.model = {
          mode: 'custom',
          fields: { ...(deviceMap.model?.fields ?? {}), ...modelPatch },
        }
        next.deviceOverrides[scopeDeviceId] = deviceMap
      }
    }

    if (body.selection.instructions && scan.instructions !== undefined) {
      if (scopeDeviceId === undefined) {
        next = { ...next, instructions: scan.instructions }
      } else {
        const deviceMap = { ...(next.deviceOverrides[scopeDeviceId] ?? {}) }
        deviceMap.instructions = {
          mode: 'custom',
          fields: { ...(deviceMap.instructions?.fields ?? {}), text: scan.instructions.text },
        }
        next.deviceOverrides[scopeDeviceId] = deviceMap
      }
    }

    for (const sel of body.selection.skills ?? []) {
      const found = scan.skills.find(item => item.id === sel.id)
      if (found === undefined) continue
      const imported: Skill = {
        id: found.id,
        name: found.name,
        description: found.description,
        body: found.body,
        files: found.files,
        engines: defaultEngineUseMap(),
        ...(onlyDevice !== undefined ? { onlyDevice } : {}),
      }
      const idx = next.skills.findIndex(item => item.id === imported.id)
      if (idx === -1) next.skills.push(imported)
      else if (sel.overwrite) next.skills[idx] = imported
    }

    for (const sel of body.selection.mcp ?? []) {
      const found = scan.mcp.find(item => item.id === sel.id)
      if (found === undefined) continue
      const imported = convertImportMcp(found, onlyDevice)
      const idx = next.mcp.findIndex(item => item.id === imported.id)
      if (idx === -1) next.mcp.push(imported)
      else if (sel.overwrite) next.mcp[idx] = imported
    }

    for (const sel of body.selection.agents ?? []) {
      const found = scan.agents.find(item => item.id === sel.id)
      if (found === undefined) continue
      const imported: Subagent = {
        id: found.id,
        name: found.name,
        description: found.description,
        prompt: found.prompt,
        ...(found.model !== undefined ? { model: found.model } : {}),
        ...(found.modelByEngine !== undefined ? { modelByEngine: found.modelByEngine } : {}),
        tools: found.tools,
        engines: defaultEngineUseMap(),
        ...(onlyDevice !== undefined ? { onlyDevice } : {}),
      }
      const idx = next.agents.findIndex(item => item.id === imported.id)
      if (idx === -1) next.agents.push(imported)
      else if (sel.overwrite) next.agents[idx] = imported
    }

    const putRes = await agentConfig.put({ rev: body.expectedRev, config: next })
    if (!putRes.ok) {
      throw new BrokerRequestError('CONFLICT', `配置版本冲突（当前 rev=${putRes.rev}），请刷新后重试`)
    }
    cached.used = true
    return { ok: true }
  }

  return {
    syncAgentConfigProviderModels,
    scanAgentConfigImport,
    applyAgentConfigImport,
    ...engineOps,
  }
}
