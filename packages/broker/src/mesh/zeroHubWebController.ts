import {
  DEFAULT_ENGINE_INSTALL_POLICY,
  engineInstallPolicySchema,
  type EngineInstallPolicy,
  type PairingEndpoint,
  type RenameDeviceResponse,
  type UpdateRecord,
} from '@starhive/protocol'
import type { MeshUiHub, PeerRouter, ZeroHubWebController } from '@starhive/web-server'

import type { BrokerDirectReleaseService } from '../releases/directReleaseService.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import { encodePairingToken } from '../workspace/pairing.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { createZeroHubAgentOps } from './zeroHubAgentOps.js'

export interface PairingAdvertiseInfo {
  endpoints: PairingEndpoint[]
  serverPin: string
  webServerPin?: string
}

export interface CreateZeroHubWebControllerParams {
  workspace: WorkspaceRuntime
  agentConfig: WorkspaceAgentConfigService | null
  directReleases: BrokerDirectReleaseService | null
  router: PeerRouter
  uiHub: MeshUiHub
  getPairingAdvertiseInfo?: () => PairingAdvertiseInfo | undefined
}

/**
 * 组装注入到 `@starhive/web-server` 的 `ZeroHubWebController`：
 * 统一封装 Workspace 成员/角色/审批、NS2 AgentConfig 与直连 GitHub Release 热更新。
 */
export function createZeroHubWebController(
  params: CreateZeroHubWebControllerParams,
): ZeroHubWebController {
  const { workspace, agentConfig, directReleases, router, uiHub } = params
  const agentOps =
    agentConfig !== null ? createZeroHubAgentOps({ workspace, agentConfig, router }) : null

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
        role: body.role,
        ...(pending.data.deviceKind !== undefined ? { deviceKind: pending.data.deviceKind } : {}),
        label: body.label ?? pending.data.hostname,
      })
      return {
        approved: true,
        deviceId: pending.data.deviceId,
        role: body.role,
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

    async renameDevice(deviceId, name): Promise<RenameDeviceResponse> {
      if (!workspace.isTrusted) {
        throw new BrokerRequestError(
          'UNAUTHORIZED',
          '当前节点为非管理角色（untrusted），无权重命名工作区设备',
        )
      }
      const existing = router.getSummary(deviceId)
      if (existing === undefined) {
        throw new BrokerRequestError('NOT_FOUND', `未找到目标设备：${deviceId}`)
      }
      const snap = workspace.store.getSnapshot()
      const presence = snap.ns4[deviceId]?.data
      const member = snap.ns1.members[deviceId]?.data
      const systemHostname = presence?.hostname ?? member?.label ?? existing.hostname
      const normalized = name === null ? null : name.trim()
      const customName = normalized === null || normalized.length === 0 ? null : normalized
      const prevMap = workspace.getConfig<Record<string, string>>('device.names') ?? {}
      const nextMap: Record<string, string> = { ...prevMap }
      if (customName === null) {
        delete nextMap[deviceId]
      } else {
        nextMap[deviceId] = customName
      }
      await workspace.putConfig('device.names', nextMap)
      const updated = router.getSummary(deviceId) ?? {
        ...existing,
        hostname: customName ?? systemHostname,
      }
      return {
        device: updated,
        systemHostname,
        customName,
      }
    },

    getDeviceEnginePolicy(deviceId): EngineInstallPolicy {
      const map = workspace.getConfig<Record<string, unknown>>('engine.policies')
      const parsed = engineInstallPolicySchema.safeParse(map?.[deviceId])
      return parsed.success ? parsed.data : DEFAULT_ENGINE_INSTALL_POLICY
    },

    async setDeviceEnginePolicy(deviceId, policy) {
      if (!workspace.isTrusted) {
        throw new BrokerRequestError(
          'UNAUTHORIZED',
          '当前节点为非管理角色（untrusted），无权修改设备引擎安装策略',
        )
      }
      if (router.getSummary(deviceId) === undefined) {
        throw new BrokerRequestError('NOT_FOUND', `未找到目标设备：${deviceId}`)
      }
      const prevMap = workspace.getConfig<Record<string, EngineInstallPolicy>>('engine.policies') ?? {}
      await workspace.putConfig('engine.policies', { ...prevMap, [deviceId]: policy })
      return { policy }
    },

    ...(agentConfig !== null && agentOps !== null
      ? {
          getAgentConfig: () => agentConfig.getResponse(),
          putAgentConfig: body => agentConfig.put(body),
          putAgentConfigSecret: (secretId, value) => agentConfig.setSecret(secretId, value),
          deleteAgentConfigSecret: secretId => agentConfig.deleteSecret(secretId),
          uploadAgentConfigSkillFile: (skillId, body) =>
            agentConfig.uploadSkillFile(skillId, body),
          syncAgentConfigSkillSource: sourceId => agentConfig.syncSkillSource(sourceId),
          syncAgentConfigProviderModels: body => agentOps.syncAgentConfigProviderModels(body),
          scanAgentConfigImport: deviceId => agentOps.scanAgentConfigImport(deviceId),
          applyAgentConfigImport: body => agentOps.applyAgentConfigImport(body),
          updateSystemEngineAll: body => agentOps.updateSystemEngineAll(body),
          checkEngineUpdates: () => agentOps.checkEngineUpdates(),
          updateEngineVersions: body => agentOps.updateEngineVersions(body),
          getEngineAutoUpdateStatus: () => agentOps.getEngineAutoUpdateStatus(),
          runEngineAutoUpdate: body => agentOps.runEngineAutoUpdate(body),
        }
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
  }
}
