import type { PairingEndpoint, UpdateRecord } from '@starhive/protocol'
import type { MeshUiHub, PeerRouter, ZeroHubWebController } from '@starhive/web-server'

import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import { BotInstanceStore } from '../bot/manager.js'
import { WorkspaceBotRegistryService } from '../bot/registry.js'
import { StarhiveOnboardingService } from '../bot/starhiveTools.js'
import { ScenarioFlowStore } from '../flow/store.js'
import { ZeroHubEngineAutoUpdater } from '../engines/autoUpdater.js'
import { ZeroHubEngineOrchestrator } from '../engines/orchestrator.js'
import type { EngineRegistryService } from '../engines/registry.js'
import type { Logger } from '../log.js'
import type { BrokerDirectReleaseService } from '../releases/directReleaseService.js'
import { BrokerRequestError } from '../shared/errors.js'
import { encodePairingToken } from '../workspace/pairing.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { createZeroHubAgentOps } from './zeroHubAgentOps.js'

export interface PairingAdvertiseInfo {
  endpoints: PairingEndpoint[]
  serverPin: string
  webServerPin?: string
}

export interface ZeroHubEngineRuntime {
  orchestrator: ZeroHubEngineOrchestrator
  autoUpdater: ZeroHubEngineAutoUpdater | null
  close(): void
}

/** 创建长生命周期的 Zero-Hub 引擎编排器与自动热更新器（供 LocalWebService 持有并在关闭时清理）。 */
export function createZeroHubEngineRuntime(params: {
  workspace: WorkspaceRuntime
  router: PeerRouter
  agentConfig: WorkspaceAgentConfigService | null
  directReleases: BrokerDirectReleaseService | null
  uiHub: MeshUiHub
  autoStartAutoUpdater?: boolean
  registry?: EngineRegistryService
  logger?: Logger
}): ZeroHubEngineRuntime {
  const { workspace, router, agentConfig, directReleases, uiHub } = params
  const orchestrator = new ZeroHubEngineOrchestrator({
    workspace,
    router,
    agentConfig,
    ...(params.registry !== undefined ? { registry: params.registry } : {}),
    getProxyUrl: () => directReleases?.getState().source.proxyUrl,
    ...(params.logger !== undefined ? { logger: params.logger } : {}),
  })
  const autoUpdater =
    agentConfig !== null
      ? new ZeroHubEngineAutoUpdater({
          getConfig: () => agentConfig.getConfig(),
          canWrite: () => workspace.isTrusted,
          checkEngineUpdates: () => orchestrator.checkEngineUpdates(),
          updateEngineVersions: req => orchestrator.updateEngineVersions(req),
          onUpdated: rev => uiHub.agentConfigChanged(rev),
          autoStart: params.autoStartAutoUpdater === true,
          ...(params.logger !== undefined ? { logger: params.logger } : {}),
        })
      : null
  return {
    orchestrator,
    autoUpdater,
    close: () => autoUpdater?.close(),
  }
}

export interface CreateZeroHubWebControllerParams {
  workspace: WorkspaceRuntime
  agentConfig: WorkspaceAgentConfigService | null
  directReleases: BrokerDirectReleaseService | null
  router: PeerRouter
  uiHub: MeshUiHub
  engineRuntime?: ZeroHubEngineRuntime | null
  engineRegistry?: EngineRegistryService
  logger?: Logger
  getPairingAdvertiseInfo?: () => PairingAdvertiseInfo | undefined
}

/**
 * 组装注入到 `@starhive/web-server` 的 `ZeroHubWebController`：
 * 统一封装 Workspace 成员/角色/审批、NS2 AgentConfig、四引擎编排与直连 GitHub Release 热更新。
 */
export function createZeroHubWebController(
  params: CreateZeroHubWebControllerParams,
): ZeroHubWebController {
  const { workspace, agentConfig, directReleases, router, uiHub } = params
  const engineRuntime =
    params.engineRuntime ??
    createZeroHubEngineRuntime({
      workspace,
      router,
      agentConfig,
      directReleases,
      uiHub,
      autoStartAutoUpdater: false,
      ...(params.engineRegistry !== undefined ? { registry: params.engineRegistry } : {}),
      ...(params.logger !== undefined ? { logger: params.logger } : {}),
    })
  const { orchestrator, autoUpdater } = engineRuntime
  const botRegistry = new WorkspaceBotRegistryService(workspace)
  const botInstanceStore = new BotInstanceStore(workspace.root)
  const flowStore = new ScenarioFlowStore({
    brokerRoot: workspace.root,
    getBotStateDir: botId => botInstanceStore.dirFor(botId),
    workspace,
  })
  const onboarding = new StarhiveOnboardingService({
    brokerRoot: workspace.root,
    workspace,
    registry: botRegistry,
    flowStore,
    listOnlineDeviceProjects: async deviceId => {
      const res = (await router.request(deviceId, 'projects.list', {})) as {
        projects?: Array<{ path: string; name?: string }>
      }
      return Array.isArray(res?.projects) ? res.projects : []
    },
  })

  return {
    getWorkspaceStatus() {
      const base = workspace.status()
      const members = workspace.listMembers()
      const pendingRequests = workspace.listPendingJoinRequests().map(req => ({
        requestId: req.data.requestId,
        deviceId: req.data.deviceId,
        hostname: req.data.hostname,
        os: req.data.os,
        arch: req.data.arch,
        ...(req.data.deviceKind !== undefined ? { deviceKind: req.data.deviceKind } : {}),
        sasCode: req.data.sasCode,
        signPubKey: req.data.signPubKey,
        boxPubKey: req.data.boxPubKey,
        createdAt: req.data.createdAt,
        expiresAt: req.data.expiresAt,
      }))
      return {
        workspaceId: base.workspaceId,
        deviceId: base.deviceId,
        role: base.role,
        canWrite: base.canWrite,
        isRoot: workspace.isRoot,
        configEpoch: base.configEpoch,
        memberCount: base.memberCount,
        revokedCount: base.revokedCount,
        pendingJoinCount: pendingRequests.length,
        members,
        pendingRequests,
      }
    },

    createWorkspaceInvite(ttlMs) {
      const issued = workspace.issueInviteCode(ttlMs)
      const adv = params.getPairingAdvertiseInfo?.()
      if (adv === undefined || adv.endpoints.length === 0) return issued
      const pairingToken = encodePairingToken({
        v: 1,
        workspaceId: issued.workspaceId,
        endpoints: adv.endpoints,
        serverPin: adv.serverPin,
        ...(adv.webServerPin !== undefined ? { webServerPin: adv.webServerPin } : {}),
        inviteCode: issued.inviteCode,
        expiresAt: issued.expiresAt,
      })
      return {
        ...issued,
        pairingToken,
        serverPin: adv.serverPin,
        endpoints: adv.endpoints,
      }
    },

    async approveWorkspaceJoin(requestId, body) {
      const pending = workspace.listPendingJoinRequests().find(r => r.data.requestId === requestId)
      if (pending === undefined) {
        throw new BrokerRequestError('NOT_FOUND', `未找到待审批入域申请：${requestId}`)
      }
      await workspace.approveDevice({
        deviceId: pending.data.deviceId,
        signPubKey: pending.data.signPubKey,
        boxPubKey: pending.data.boxPubKey,
        role: 'member',
        ...(pending.data.deviceKind !== undefined ? { deviceKind: pending.data.deviceKind } : {}),
        label: body.label ?? pending.data.hostname,
      })
      return {
        approved: true,
        deviceId: pending.data.deviceId,
        role: 'member',
      }
    },

    async rejectWorkspaceJoin(requestId, reason) {
      await workspace.rejectJoinRequest(requestId, reason)
      return { rejected: true, requestId }
    },

    async revokeWorkspaceMember(deviceId, reason) {
      await workspace.revokeDevice(deviceId, reason)
      return { revoked: true, deviceId }
    },

    async renameDevice(deviceId, name) {
      if (router.getSummary(deviceId) === undefined) {
        throw new BrokerRequestError('NOT_FOUND', `未找到目标设备：${deviceId}`)
      }
      const { systemHostname, customName } = await workspace.setDeviceCustomName(deviceId, name)
      const latest = router.getSummary(deviceId)
      if (latest === undefined) {
        throw new BrokerRequestError('NOT_FOUND', `未找到目标设备：${deviceId}`)
      }
      const updated = {
        ...latest,
        hostname: customName ?? systemHostname,
      }
      uiHub.deviceStatus(updated)
      return {
        device: updated,
        systemHostname,
        customName,
      }
    },

    getDeviceEngines: deviceId => orchestrator.getDeviceEngines(deviceId),
    updateDeviceEnginePolicy: (deviceId, policy) => orchestrator.setDevicePolicy(deviceId, policy),
    ensureDeviceEngine: (deviceId, engine) => orchestrator.ensure(deviceId, engine),
    updateDeviceSystemEngine: (deviceId, engine) => orchestrator.updateSystem(deviceId, engine),
    updateSystemEngineAll: engine => orchestrator.updateSystemAllOnline(engine),
    checkEngineUpdates: () => orchestrator.checkEngineUpdates(),

    ...(agentConfig !== null
      ? (() => {
          const agentOps = createZeroHubAgentOps({ workspace, agentConfig, router })
          return {
            getAgentConfig: () => agentConfig.getResponse(),
            putAgentConfig: async body => {
              const res = await agentConfig.put(body)
              if (res.ok) {
                orchestrator.autoEnsureAllOnline()
                autoUpdater?.onConfigChanged()
              }
              return res
            },
            putAgentConfigSecret: (secretId, value) => agentConfig.setSecret(secretId, value),
            deleteAgentConfigSecret: secretId => agentConfig.deleteSecret(secretId),
            uploadAgentConfigSkillFile: (skillId, body) =>
              agentConfig.uploadSkillFile(skillId, body),
            syncAgentConfigSkillSource: sourceId => agentConfig.syncSkillSource(sourceId),
            syncAgentConfigProviderModels: body => agentOps.syncAgentConfigProviderModels(body),
            scanAgentConfigImport: deviceId => agentOps.scanAgentConfigImport(deviceId),
            applyAgentConfigImport: body => agentOps.applyAgentConfigImport(body),
            updateEngineVersions: body => orchestrator.updateEngineVersions(body),
            ...(autoUpdater !== null
              ? {
                  getEngineAutoUpdateStatus: () => autoUpdater.getStatus(),
                  runEngineAutoUpdate: engine => autoUpdater.runNow(engine),
                }
              : {}),
          }
        })()
      : {}),

    ...(directReleases !== null
      ? {
          getGitHubReleases: () => directReleases.getState(),
          updateReleaseSource: patch => directReleases.updateSource(patch),
          syncGitHubReleases: async req => {
            const res = await directReleases.sync(req)
            for (const summary of router.listSummaries()) {
              uiHub.deviceStatus(summary)
            }
            return res
          },
          setAutoUpdate: (target, enabled) => directReleases.setAutoUpdate(target, enabled),
          listUpdates: query => directReleases.listUpdates(query),
          createDirectUpdate: async (target, version): Promise<{ update: UpdateRecord }> => {
            if (!workspace.isTrusted) {
              throw new BrokerRequestError(
                'UNAUTHORIZED',
                '当前节点为非管理角色（untrusted），无权触发设备直连热更新',
              )
            }
            if (target === 'gateway') {
              throw new BrokerRequestError(
                'BAD_REQUEST',
                'Zero-Hub 模式下不存在中心 Gateway，请直接更新工作区内的各设备节点',
              )
            }
            const summary = router.getSummary(target)
            if (summary === undefined) {
              throw new BrokerRequestError('NOT_FOUND', `未找到目标设备：${target}`)
            }
            if (summary.status !== 'online') {
              throw new BrokerRequestError('BROKER_DISCONNECTED', `设备 ${summary.hostname} 当前离线`)
            }
            const resolved = directReleases.resolveBrokerDirectUpdate(
              version,
              summary.os,
              summary.arch,
            )
            if (resolved === undefined) {
              throw new BrokerRequestError(
                'NOT_FOUND',
                `未找到适用于 ${summary.os}/${summary.arch} 的版本 ${version} 签名制品，请先点击「检查更新」`,
              )
            }
            for (const expired of directReleases.reapStaleUpdates()) {
              uiHub.updateStatus(expired)
            }
            directReleases.clearSkippedVersion(target, resolved.version)
            const record = directReleases.recordUpdate({
              target,
              from: summary.version,
              to: resolved.version,
            })
            uiHub.updateStatus(record)
            try {
              await router.request(target, 'broker.directUpdate', {
                updateId: record.updateId,
                ...resolved,
              })
            } catch (error) {
              const failed = directReleases.updateRecordStatus(
                record.updateId,
                'failed',
                error instanceof Error ? error.message : String(error),
              )
              if (failed !== undefined) uiHub.updateStatus(failed)
              throw error
            }
            return { update: record }
          },
        }
      : {}),
    listBots: () => ({
      bots: botRegistry.listBots({ includeArchived: false }),
    }),
    getBot: botId => botRegistry.getBot(botId),
    upsertBot: input => botRegistry.upsertBot(input),
    archiveBot: botId => botRegistry.archiveBot(botId),
    issueOnboardingSshCredential: input => onboarding.credentialStore.issue(input),
    probeOnboardingNode: target => onboarding.probeRemoteNode(target),
    onboardRemoteNode: req => onboarding.onboardRemoteNode(req),
    discoverOnboardingProjects: req => onboarding.discoverNodeProjects(req),
    incubateOnboardingBots: req => onboarding.incubateScenarioBots(req),
  }
}

/** 为支持运行时配对/解绑热切换的宿主（如 DesktopHost）构建延迟委托控制器。 */
export function createDelegatingZeroHubWebController(
  getController: () => ZeroHubWebController | undefined,
): Required<ZeroHubWebController> {
  const requireCtrl = (): ZeroHubWebController => {
    const ctrl = getController()
    if (ctrl === undefined) throw new BrokerRequestError('CONFLICT', 'workspace not paired')
    return ctrl
  }
  const requireMethod = <K extends keyof ZeroHubWebController>(
    key: K,
  ): NonNullable<ZeroHubWebController[K]> => {
    const ctrl = requireCtrl()
    const fn = ctrl[key]
    if (fn === undefined) {
      throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `controller method ${String(key)} unavailable`)
    }
    return fn as NonNullable<ZeroHubWebController[K]>
  }

  const delegating: Required<ZeroHubWebController> = {
    getWorkspaceStatus: () => requireCtrl().getWorkspaceStatus(),
    createWorkspaceInvite: ttlMs => requireCtrl().createWorkspaceInvite(ttlMs),
    approveWorkspaceJoin: (requestId, body) => requireCtrl().approveWorkspaceJoin(requestId, body),
    rejectWorkspaceJoin: (requestId, reason) => requireCtrl().rejectWorkspaceJoin(requestId, reason),
    revokeWorkspaceMember: (deviceId, reason) => requireCtrl().revokeWorkspaceMember(deviceId, reason),
    renameDevice: (deviceId, name) => requireMethod('renameDevice')(deviceId, name),
    getAgentConfig: () => requireMethod('getAgentConfig')(),
    putAgentConfig: body => requireMethod('putAgentConfig')(body),
    putAgentConfigSecret: (secretId, value) => requireMethod('putAgentConfigSecret')(secretId, value),
    deleteAgentConfigSecret: secretId => requireMethod('deleteAgentConfigSecret')(secretId),
    uploadAgentConfigSkillFile: (skillId, body) => requireMethod('uploadAgentConfigSkillFile')(skillId, body),
    syncAgentConfigSkillSource: sourceId => requireMethod('syncAgentConfigSkillSource')(sourceId),
    syncAgentConfigProviderModels: body => requireMethod('syncAgentConfigProviderModels')(body),
    scanAgentConfigImport: deviceId => requireMethod('scanAgentConfigImport')(deviceId),
    applyAgentConfigImport: body => requireMethod('applyAgentConfigImport')(body),
    getDeviceEngines: deviceId => requireMethod('getDeviceEngines')(deviceId),
    updateDeviceEnginePolicy: (deviceId, policy) =>
      requireMethod('updateDeviceEnginePolicy')(deviceId, policy),
    ensureDeviceEngine: (deviceId, engine) => requireMethod('ensureDeviceEngine')(deviceId, engine),
    updateDeviceSystemEngine: (deviceId, engine) =>
      requireMethod('updateDeviceSystemEngine')(deviceId, engine),
    updateSystemEngineAll: engine => requireMethod('updateSystemEngineAll')(engine),
    checkEngineUpdates: () => requireMethod('checkEngineUpdates')(),
    updateEngineVersions: body => requireMethod('updateEngineVersions')(body),
    getEngineAutoUpdateStatus: () => requireMethod('getEngineAutoUpdateStatus')(),
    runEngineAutoUpdate: engine => requireMethod('runEngineAutoUpdate')(engine),
    getGitHubReleases: () => requireMethod('getGitHubReleases')(),
    updateReleaseSource: patch => requireMethod('updateReleaseSource')(patch),
    syncGitHubReleases: req => requireMethod('syncGitHubReleases')(req),
    setAutoUpdate: (target, enabled) => requireMethod('setAutoUpdate')(target, enabled),
    listUpdates: query => requireMethod('listUpdates')(query),
    createDirectUpdate: (target, version) => requireMethod('createDirectUpdate')(target, version),
    listBots: () => requireMethod('listBots')(),
    getBot: botId => requireMethod('getBot')(botId),
    upsertBot: input => requireMethod('upsertBot')(input),
    archiveBot: botId => requireMethod('archiveBot')(botId),
    issueOnboardingSshCredential: input => requireMethod('issueOnboardingSshCredential')(input),
    probeOnboardingNode: target => requireMethod('probeOnboardingNode')(target),
    onboardRemoteNode: req => requireMethod('onboardRemoteNode')(req),
    discoverOnboardingProjects: req => requireMethod('discoverOnboardingProjects')(req),
    incubateOnboardingBots: req => requireMethod('incubateOnboardingBots')(req),
  }
  return delegating
}
