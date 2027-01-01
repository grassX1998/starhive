import { createHash } from 'node:crypto'

import {
  compareSemverStrict,
  type PairingEndpoint,
  type PairingTailnetBootstrap,
  type UpdateRecord,
  type WebProxyTarget,
} from '@starhive/protocol'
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
import { UPDATE_GUARD_REASON_PREFIXES } from '../updaterGuard.js'
import {
  applyClusterProxyTargetDelete,
  applyClusterProxyTargetUpsert,
  listClusterProxyTargets,
  mergeProxyTargets,
  resolveTargetEndpoint,
} from '../workspace/clusterProxyTargets.js'
import {
  applyDevicePushEndpointDelete,
  applyDevicePushEndpointUpdate,
} from '../workspace/devicePushEndpoint.js'
import { encodePairingToken } from '../workspace/pairing.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { createZeroHubAgentOps } from './zeroHubAgentOps.js'

export interface PairingAdvertiseInfo {
  endpoints: PairingEndpoint[]
  lanEndpoints?: PairingEndpoint[]
  serverPin: string
  webServerPin?: string
}

const TAILNET_PREAUTH_RPC_TIMEOUT_MS = 5_000
const MAX_CLIENT_PREAUTH_TTL_MS = 15 * 60_000

/** 查找集群中具备 `tailnet-admin` 能力的在线节点（优先本机 0 跳，其次任一在线 mTLS Peer）。 */
function findTailnetAdminPeer(router: PeerRouter): string | undefined {
  if (router.selfDeviceId !== undefined && router.hasCap(router.selfDeviceId, 'tailnet-admin')) {
    return router.selfDeviceId
  }
  for (const summary of router.listSummaries()) {
    if (
      summary.status === 'online' &&
      (router.hasCap(summary.deviceId, 'tailnet-admin') ||
        summary.caps?.includes('tailnet-admin') === true)
    ) {
      return summary.deviceId
    }
  }
  return undefined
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
          canWrite: () => workspace.canWrite,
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
  getLocalProxyTargets?: () => readonly WebProxyTarget[]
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

    async createWorkspaceInvite(ttlMs) {
      const issued = workspace.issueInviteCode(ttlMs)
      try {
        const adv = params.getPairingAdvertiseInfo?.()
        const lanEndpoints = adv?.lanEndpoints ?? []
        if (adv === undefined || (adv.endpoints.length === 0 && lanEndpoints.length === 0)) {
          return issued
        }

        let tn: PairingTailnetBootstrap | undefined
        let tailnetBootstrapWarning: string | undefined
        const providerId = findTailnetAdminPeer(router)
        if (providerId !== undefined) {
          try {
            const reqBody =
              ttlMs !== undefined ? { ttlMs: Math.min(ttlMs, MAX_CLIENT_PREAUTH_TTL_MS) } : {}
            const issuedTn = await router.request(
              providerId,
              'tailnet.issueClientPreAuthKey',
              reqBody,
              TAILNET_PREAUTH_RPC_TIMEOUT_MS,
            )
            tn = {
              h: issuedTn.controlHost,
              ip: issuedTn.controlIp,
              p: issuedTn.controlPort,
              pin: issuedTn.controlPin,
              ca: issuedTn.caSha256,
              k: issuedTn.preAuthKey,
            }
          } catch (error) {
            // 无 Tailnet 控制面或签发失败时安全降级，保留局域网/现有配对能力不阻断，且绝不记录敏感凭证。
            const errMsg = error instanceof Error ? error.message : String(error)
            params.logger?.warn(
              `tailnet.issueClientPreAuthKey via ${providerId} failed, degrading to pair-v2 without tn: ${errMsg}`,
            )
            const lower = errMsg.toLowerCase()
            tailnetBootstrapWarning =
              lower.includes('tag:starhive-client') ||
              lower.includes('tagowners') ||
              lower.includes('invalid tag') ||
              lower.includes('acl')
                ? 'Tailnet 引导凭证未签发（当前配对码仅支持局域网）：服务端 ACL 缺少 tag:starhive-client 声明，请检查 Tailnet 策略基线'
                : 'Tailnet 引导凭证未签发（当前配对码仅支持局域网）：控制面签发失败，请检查 Headscale 连接与 ACL 基线配置'
          }
        }

        const includeWebPin =
          adv.webServerPin !== undefined && adv.webServerPin !== adv.serverPin
        const pairingToken = encodePairingToken({
          v: 2,
          workspaceId: issued.workspaceId,
          endpoints: adv.endpoints,
          ...(lanEndpoints.length > 0 ? { lanEndpoints } : {}),
          serverPin: adv.serverPin,
          ...(includeWebPin ? { webServerPin: adv.webServerPin } : {}),
          inviteCode: issued.inviteCode,
          expiresAt: issued.expiresAt,
          ...(tn !== undefined ? { tn } : {}),
        })
        return {
          ...issued,
          pairingToken,
          serverPin: adv.serverPin,
          endpoints: adv.endpoints,
          ...(lanEndpoints.length > 0 ? { lanEndpoints } : {}),
          ...(tailnetBootstrapWarning !== undefined ? { tailnetBootstrapWarning } : {}),
        }
      } catch (error) {
        // 配对地址探测或配对令牌编码异常时安全降级为纯文本邀请码，避免整条邀请码签发返回 500，且绝不记录敏感凭证。
        params.logger?.warn(
          `failed to build workspace pairing token, degrading to plain invite code: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
        return issued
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

    async setDevicePushToken(deviceId, body) {
      const { endpoint, delta } = applyDevicePushEndpointUpdate(workspace.store, deviceId, body)
      await workspace.syncEngine.broadcastLocalDelta(delta)
      const tokenHashPrefix = createHash('sha256').update(body.token, 'utf8').digest('hex').slice(0, 8)
      params.logger?.info(
        `device push token registered: deviceId=${deviceId} kind=${endpoint.kind} tokenSha256=${tokenHashPrefix}`,
      )
      return { ok: true, kind: endpoint.kind, updatedAt: endpoint.updatedAt }
    },

    async deleteDevicePushToken(deviceId) {
      const { delta } = applyDevicePushEndpointDelete(workspace.store, deviceId)
      await workspace.syncEngine.broadcastLocalDelta(delta)
      params.logger?.info(`device push token deleted: deviceId=${deviceId}`)
      return { ok: true }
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
          createDirectUpdate: async (target, version, options): Promise<{ update: UpdateRecord }> => {
            if (!workspace.canWrite) {
              throw new BrokerRequestError(
                'UNAUTHORIZED',
                '当前节点已吊销或未入域，无权触发设备直连热更新',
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
            const allowDowngrade = options?.allowDowngrade === true
            const cmp = compareSemverStrict(resolved.version, summary.version)
            if (cmp === 0) {
              throw new BrokerRequestError(
                'CONFLICT',
                `${UPDATE_GUARD_REASON_PREFIXES.ALREADY_AT_VERSION}: 设备 ${summary.hostname} 当前已运行目标版本 ${resolved.version}`,
              )
            }
            if (cmp === null) {
              throw new BrokerRequestError(
                'BAD_REQUEST',
                `${UPDATE_GUARD_REASON_PREFIXES.DOWNGRADE_REJECTED}: 无法按 SemVer 2.0.0 校验版本变更 ${summary.version} -> ${resolved.version}`,
              )
            }
            if (cmp < 0 && !allowDowngrade) {
              throw new BrokerRequestError(
                'BAD_REQUEST',
                `${UPDATE_GUARD_REASON_PREFIXES.DOWNGRADE_REJECTED}: 默认拒绝将设备 ${summary.hostname} 从 ${summary.version} 降级至 ${resolved.version}（如需回滚请显式传 allowDowngrade: true）`,
              )
            }
            for (const expired of directReleases.reapStaleUpdates()) {
              uiHub.updateStatus(expired)
            }
            directReleases.clearSkippedVersion(target, allowDowngrade ? undefined : resolved.version)
            if (target === workspace.deviceId || target === router.selfDeviceId) {
              directReleases.resetSwitchCircuit()
            }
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
                ...(allowDowngrade ? { allowDowngrade: true } : {}),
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
    setBotDefaultEngine: (botId, defaultEngine) => botRegistry.setDefaultEngine(botId, defaultEngine),
    issueOnboardingSshCredential: input => onboarding.credentialStore.issue(input),
    probeOnboardingNode: target => onboarding.probeRemoteNode(target),
    onboardRemoteNode: req => onboarding.onboardRemoteNode(req),
    discoverOnboardingProjects: req => onboarding.discoverNodeProjects(req),
    incubateOnboardingBots: req => onboarding.incubateScenarioBots(req),
    listProxyConfigTargets: () => ({
      targets: mergeProxyTargets(
        params.getLocalProxyTargets?.() ?? [],
        listClusterProxyTargets(workspace.store),
        router,
      ),
    }),
    async upsertProxyConfigTarget(id, input) {
      const { target, delta } = applyClusterProxyTargetUpsert(workspace.store, id, input)
      await workspace.syncEngine.broadcastLocalDelta(delta)
      const ep = resolveTargetEndpoint(target, router)
      return {
        ...target,
        source: 'cluster',
        resolved: ep.resolved,
        ...(ep.targetUrl !== undefined ? { resolvedTargetUrl: ep.targetUrl } : {}),
        ...(ep.unresolvedReason !== undefined ? { unresolvedReason: ep.unresolvedReason } : {}),
      }
    },
    async deleteProxyConfigTarget(id) {
      const { delta } = applyClusterProxyTargetDelete(workspace.store, id)
      await workspace.syncEngine.broadcastLocalDelta(delta)
      return { ok: true, id }
    },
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
    setDevicePushToken: (deviceId, body) => requireMethod('setDevicePushToken')(deviceId, body),
    deleteDevicePushToken: deviceId => requireMethod('deleteDevicePushToken')(deviceId),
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
    createDirectUpdate: (target, version, options) =>
      requireMethod('createDirectUpdate')(target, version, options),
    listBots: () => requireMethod('listBots')(),
    getBot: botId => requireMethod('getBot')(botId),
    upsertBot: input => requireMethod('upsertBot')(input),
    archiveBot: botId => requireMethod('archiveBot')(botId),
    setBotDefaultEngine: (botId, defaultEngine) =>
      requireMethod('setBotDefaultEngine')(botId, defaultEngine),
    issueOnboardingSshCredential: input => requireMethod('issueOnboardingSshCredential')(input),
    probeOnboardingNode: target => requireMethod('probeOnboardingNode')(target),
    onboardRemoteNode: req => requireMethod('onboardRemoteNode')(req),
    discoverOnboardingProjects: req => requireMethod('discoverOnboardingProjects')(req),
    incubateOnboardingBots: req => requireMethod('incubateOnboardingBots')(req),
    listProxyConfigTargets: () => requireMethod('listProxyConfigTargets')(),
    upsertProxyConfigTarget: (id, input) => requireMethod('upsertProxyConfigTarget')(id, input),
    deleteProxyConfigTarget: id => requireMethod('deleteProxyConfigTarget')(id),
  }
  return delegating
}
