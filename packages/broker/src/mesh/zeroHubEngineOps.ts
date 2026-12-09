import {
  ENGINE_LOCK,
  ENGINE_NAMES,
  MANAGED_ENGINES,
  type AgentConfig,
  type AgentConfigSystemEngineUpdateItem,
  type AgentConfigSystemEngineUpdateRequest,
  type AgentConfigSystemEngineUpdateResponse,
  type EngineAutoUpdateItem,
  type EngineAutoUpdateRunRequest,
  type EngineAutoUpdateRunResponse,
  type EngineAutoUpdateStatusResponse,
  type EngineName,
  type EngineVersionCheckItem,
  type EngineVersionTargetMap,
  type EngineVersionsCheckResponse,
  type EngineVersionsPutRequest,
  type EngineVersionsPutResponse,
} from '@starhive/protocol'
import type { PeerRouter } from '@starhive/web-server'

import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import { BrokerRequestError } from '../shared/errors.js'

const ENGINE_CHECK_TIMEOUT_MS = 8_000

const NPM_ENGINE_PACKAGES: Record<(typeof MANAGED_ENGINES)[number], string> = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  opencode: 'opencode-ai',
}

export interface CreateZeroHubEngineOpsParams {
  agentConfig: WorkspaceAgentConfigService
  router: PeerRouter
}

async function fetchNpmLatestVersion(pkgName: string): Promise<string> {
  const encoded = encodeURIComponent(pkgName).replace(/^%40/, '@')
  const response = await fetch(`https://registry.npmjs.org/${encoded}/latest`, {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(ENGINE_CHECK_TIMEOUT_MS),
  })
  if (!response.ok) {
    throw new Error(`npm registry HTTP ${response.status}`)
  }
  const data = (await response.json()) as { version?: unknown }
  if (typeof data.version !== 'string' || data.version.trim().length === 0) {
    throw new Error('npm registry response missing version')
  }
  return data.version.trim()
}

function isEngineAutoUpdateEnabled(config: AgentConfig, engine: EngineName): boolean {
  const auto = config.engineAutoUpdate
  if (auto === undefined || !auto.enabled) return false
  const perEngine = auto.byEngine?.[engine]
  if (perEngine === undefined) return true
  return perEngine.enabled
}

/**
 * Zero-Hub 引擎版本管理与批量/自动更新控制器。
 */
export function createZeroHubEngineOps(params: CreateZeroHubEngineOpsParams) {
  const { agentConfig, router } = params

  let autoUpdateRunning = false
  let lastCheckedAt: string | undefined
  let lastAutoUpdateItems: EngineAutoUpdateItem[] | undefined

  async function updateSystemEngineAll(
    body: AgentConfigSystemEngineUpdateRequest,
  ): Promise<AgentConfigSystemEngineUpdateResponse> {
    const dispatched: string[] = []
    const results: AgentConfigSystemEngineUpdateItem[] = []
    for (const summary of router.listSummaries()) {
      if (summary.status !== 'online') {
        results.push({
          deviceId: summary.deviceId,
          hostname: summary.hostname,
          status: 'skipped',
          reason: '设备当前离线',
        })
        continue
      }
      if (body.engine === 'agy' && !router.hasEnginesV2(summary.deviceId)) {
        results.push({
          deviceId: summary.deviceId,
          hostname: summary.hostname,
          status: 'skipped',
          reason: '设备版本不支持 agy 引擎',
        })
        continue
      }
      try {
        await router.request(summary.deviceId, 'engines.updateSystem', { engine: body.engine })
        dispatched.push(summary.deviceId)
        results.push({
          deviceId: summary.deviceId,
          hostname: summary.hostname,
          status: 'accepted',
        })
      } catch (error) {
        results.push({
          deviceId: summary.deviceId,
          hostname: summary.hostname,
          status: 'failed',
          reason: (error instanceof Error ? error.message : String(error)).slice(0, 500),
        })
      }
    }
    return { engine: body.engine, dispatched, results }
  }

  async function checkEngineUpdates(): Promise<EngineVersionsCheckResponse> {
    const config = agentConfig.getConfig()
    const engines: EngineVersionCheckItem[] = await Promise.all(
      ENGINE_NAMES.map(async engine => {
        const lockedVersion = ENGINE_LOCK[engine]['linux-x64'].version
        const configuredVersion = config.engineVersions?.[engine]?.version ?? lockedVersion
        if (engine === 'agy') {
          return { engine, lockedVersion, configuredVersion }
        }
        try {
          const latestVersion = await fetchNpmLatestVersion(NPM_ENGINE_PACKAGES[engine])
          return { engine, lockedVersion, configuredVersion, latestVersion }
        } catch (error) {
          return {
            engine,
            lockedVersion,
            configuredVersion,
            error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
          }
        }
      }),
    )
    return { checkedAt: new Date().toISOString(), engines }
  }

  async function updateEngineVersions(
    body: EngineVersionsPutRequest,
  ): Promise<EngineVersionsPutResponse> {
    const current = agentConfig.getConfig()
    const nextVersions: EngineVersionTargetMap = { ...(current.engineVersions ?? {}) }
    const updatedEngines: EngineName[] = []
    for (const engine of ENGINE_NAMES) {
      const value = body.targets[engine]
      if (value === undefined) continue
      updatedEngines.push(engine)
      if (value === null) {
        delete nextVersions[engine]
      } else {
        const locked = ENGINE_LOCK[engine]
        nextVersions[engine] = {
          version: value,
          entries: value === locked['linux-x64'].version ? { ...locked } : {},
        }
      }
    }
    const { engineVersions: _oldVersions, ...restConfig } = current
    const nextConfig: AgentConfig =
      Object.keys(nextVersions).length > 0
        ? { ...restConfig, engineVersions: nextVersions }
        : restConfig
    const putRes = await agentConfig.put({ rev: current.rev, config: nextConfig })
    if (!putRes.ok) {
      throw new BrokerRequestError('CONFLICT', `配置版本冲突（当前 rev=${putRes.rev}），请刷新后重试`)
    }

    const dispatched: EngineVersionsPutResponse['dispatched'] = []
    if (body.applyOnline === true && updatedEngines.length > 0) {
      for (const summary of router.listSummaries()) {
        if (summary.status !== 'online') continue
        for (const engine of updatedEngines) {
          if (engine === 'agy' && !router.hasEnginesV2(summary.deviceId)) continue
          const version = nextVersions[engine]?.version ?? ENGINE_LOCK[engine]['linux-x64'].version
          try {
            await router.request(summary.deviceId, 'engines.ensure', { engine, version })
            dispatched.push({ deviceId: summary.deviceId, engine, version })
          } catch {
            // 单台设备派发失败不阻断其余设备
          }
        }
      }
    }

    return {
      rev: putRes.rev,
      updatedAt: putRes.updatedAt,
      ...(Object.keys(nextVersions).length > 0 ? { engineVersions: nextVersions } : {}),
      dispatched,
    }
  }

  function getEngineAutoUpdateStatus(): EngineAutoUpdateStatusResponse {
    const config = agentConfig.getConfig()
    const items: EngineAutoUpdateItem[] =
      lastAutoUpdateItems ??
      ENGINE_NAMES.map(engine => ({
        engine,
        effectiveEnabled: isEngineAutoUpdateEnabled(config, engine),
        status: 'idle' as const,
      }))
    return {
      running: autoUpdateRunning,
      ...(lastCheckedAt !== undefined ? { lastCheckedAt } : {}),
      items,
    }
  }

  async function runEngineAutoUpdate(
    body: EngineAutoUpdateRunRequest = {},
  ): Promise<EngineAutoUpdateRunResponse> {
    if (autoUpdateRunning) {
      throw new BrokerRequestError('CONFLICT', '引擎自动更新正在执行中，请稍后再试')
    }
    autoUpdateRunning = true
    try {
      const checkedAt = new Date().toISOString()
      const config = agentConfig.getConfig()
      const checkRes = await checkEngineUpdates()
      const targetEngines: readonly EngineName[] =
        body.engine !== undefined ? [body.engine] : ENGINE_NAMES
      const items: EngineAutoUpdateItem[] = []
      const targetsToUpdate: Partial<Record<EngineName, string>> = {}

      for (const engine of targetEngines) {
        const effectiveEnabled = isEngineAutoUpdateEnabled(config, engine)
        const info = checkRes.engines.find(item => item.engine === engine)
        if (info === undefined) continue
        if (body.engine === undefined && !effectiveEnabled) {
          items.push({
            engine,
            effectiveEnabled,
            status: 'skipped',
            reason: '未开启自动更新',
            updatedAt: checkedAt,
          })
          continue
        }
        if (info.error !== undefined) {
          items.push({
            engine,
            effectiveEnabled,
            status: 'failed',
            fromVersion: info.configuredVersion,
            reason: info.error,
            updatedAt: checkedAt,
          })
          continue
        }
        if (info.latestVersion === undefined || info.latestVersion === info.configuredVersion) {
          items.push({
            engine,
            effectiveEnabled,
            status: 'up-to-date',
            fromVersion: info.configuredVersion,
            toVersion: info.configuredVersion,
            updatedAt: checkedAt,
          })
          continue
        }
        targetsToUpdate[engine] = info.latestVersion
        items.push({
          engine,
          effectiveEnabled,
          status: 'updated',
          fromVersion: info.configuredVersion,
          toVersion: info.latestVersion,
          updatedAt: checkedAt,
        })
      }

      if (Object.keys(targetsToUpdate).length > 0) {
        const updated = await updateEngineVersions({ targets: targetsToUpdate, applyOnline: true })
        for (const item of items) {
          if (item.status === 'updated') {
            item.dispatchedDevices = updated.dispatched.filter(d => d.engine === item.engine).length
          }
        }
      }

      lastCheckedAt = checkedAt
      lastAutoUpdateItems = items
      return { checkedAt, items }
    } finally {
      autoUpdateRunning = false
    }
  }

  return {
    updateSystemEngineAll,
    checkEngineUpdates,
    updateEngineVersions,
    getEngineAutoUpdateStatus,
    runEngineAutoUpdate,
  }
}
