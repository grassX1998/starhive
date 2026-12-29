import { sudoExecRequestSchema, type DeviceSummary } from '@starhive/protocol'

import type { SudoBridgeDispatcher } from '../sudo/bridge.js'
import { exportMemberBundleFromRuntime } from '../workspace/memberBundle.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import {
  sanitizeControlPeerDevice,
  type ControlAction,
  type ControlPeerDevicesResponse,
} from './controlSocket.js'
import type { LocalWebService } from './localWeb.js'
import type { WebConfigController } from './peerSession.js'

export interface BrokerControlDispatchContext {
  deviceId: string
  zeroHub: boolean
  peerPort: number
  activePeers: number
  directoryEpoch: number
  hasCert: boolean
  hasTailnetAdmin: boolean
  workspace: WorkspaceRuntime | null
  webController: WebConfigController | null
  localWebService: LocalWebService | null
  sudoDispatcher?: SudoBridgeDispatcher | null
  /** 仅读取本机内存态设备摘要集合（零网络 I/O），供 `peer.devices` 使用。 */
  listDeviceSummaries?: () => readonly DeviceSummary[]
}

/** 处理本机 Unix Domain Socket / Named Pipe（control.sock）CLI 热控制命令。 */
export async function dispatchBrokerControlAction(
  action: ControlAction,
  params: Record<string, unknown>,
  ctx: BrokerControlDispatchContext,
): Promise<unknown> {
  if (action.startsWith('sudo.')) {
    const dispatcher = ctx.sudoDispatcher
    if (dispatcher === null || dispatcher === undefined) {
      throw new Error('sudo service is not initialized on this node')
    }
    const targetNode =
      typeof params.targetNode === 'string' && params.targetNode.trim().length > 0
        ? params.targetNode.trim()
        : undefined
    if (action === 'sudo.status') return dispatcher.getStatus(targetNode)
    if (action === 'sudo.nodes') return { nodes: await dispatcher.listNodes() }
    if (action === 'sudo.audit') {
      const limit = typeof params.limit === 'number' ? params.limit : undefined
      return dispatcher.audit({
        ...(targetNode !== undefined ? { targetNode } : {}),
        ...(limit !== undefined ? { limit } : {}),
        isSubtask: false,
      })
    }
    if (action === 'sudo.exec') {
      const checked = sudoExecRequestSchema.safeParse(params.request)
      if (!checked.success) {
        throw new Error(checked.error.issues[0]?.message ?? 'invalid sudo.exec request')
      }
      return dispatcher.exec(checked.data, {
        ...(targetNode !== undefined ? { targetNode } : {}),
        isSubtask: false,
      })
    }
  }
  if (action === 'peer.status') {
    return {
      deviceId: ctx.deviceId,
      zeroHub: ctx.zeroHub,
      peerPort: ctx.peerPort,
      activePeers: ctx.activePeers,
      directoryEpoch: ctx.directoryEpoch,
      hasCert: ctx.hasCert,
      hasTailnetAdmin: ctx.hasTailnetAdmin,
    }
  }
  if (action === 'peer.devices') {
    const includeOffline = params.includeOffline !== false
    const summaries = ctx.listDeviceSummaries?.() ?? []
    const devices = summaries
      .filter(summary => includeOffline || summary.status === 'online')
      .map(summary => sanitizeControlPeerDevice(summary, ctx.deviceId))
    return {
      generatedAt: new Date().toISOString(),
      selfDeviceId: ctx.deviceId,
      devices,
    } satisfies ControlPeerDevicesResponse
  }
  if (action.startsWith('workspace.')) {
    if (ctx.workspace === null) {
      throw new Error('workspace runtime is not initialized on this node')
    }
    if (action === 'workspace.status') return ctx.workspace.status()
    if (action === 'workspace.members') return { members: ctx.workspace.listMembers() }
    if (action === 'workspace.invite') {
      const ttlMs = typeof params.ttlMs === 'number' ? params.ttlMs : undefined
      return ctx.workspace.issueInviteCode(ttlMs)
    }
    if (action === 'workspace.approve') {
      const deviceId = typeof params.deviceId === 'string' ? params.deviceId : ''
      const signPubKey = typeof params.signPubKey === 'string' ? params.signPubKey : ''
      const boxPubKey = typeof params.boxPubKey === 'string' ? params.boxPubKey : ''
      const role = 'member' as const
      const label = typeof params.label === 'string' && params.label !== '' ? params.label : deviceId
      return ctx.workspace.approveDevice({ deviceId, signPubKey, boxPubKey, role, label })
    }
    if (action === 'workspace.revoke') {
      const deviceId = typeof params.deviceId === 'string' ? params.deviceId : ''
      const reason = typeof params.reason === 'string' ? params.reason : undefined
      if (deviceId === '') throw new Error('workspace.revoke requires deviceId')
      await ctx.workspace.revokeDevice(deviceId, reason)
      return { ok: true, deviceId }
    }
    if (action === 'workspace.exportMember') {
      const deviceId = typeof params.deviceId === 'string' ? params.deviceId.trim() : ''
      const outPath = typeof params.outPath === 'string' ? params.outPath.trim() : ''
      const role = 'member' as const
      const label = typeof params.label === 'string' && params.label !== '' ? params.label : deviceId
      if (deviceId === '' || outPath === '') {
        throw new Error('workspace.exportMember requires deviceId and outPath')
      }
      return exportMemberBundleFromRuntime(ctx.workspace, {
        brokerRoot: ctx.workspace.root,
        deviceId,
        label,
        role,
        outPath,
        ...(params.force === true ? { force: true } : {}),
      })
    }
  }
  if (action.startsWith('web.')) {
    if (ctx.webController === null) {
      return { enabled: false, supported: false }
    }
    if (action === 'web.status') return ctx.webController.getConfig()
    if (action === 'web.enable') {
      return ctx.webController.setConfig({
        enabled: true,
        ...(params.bind === 'loopback' || params.bind === 'tailnet' ? { bind: params.bind } : {}),
        ...(typeof params.port === 'number' ? { port: params.port } : {}),
      })
    }
    if (action === 'web.disable') {
      return ctx.webController.setConfig({ enabled: false })
    }
    if (action === 'web.open') {
      if (ctx.localWebService === null) {
        throw new Error('local web service is not enabled on this node')
      }
      return ctx.localWebService.issueOpenUrl()
    }
    if (action === 'web.desktopAttach') {
      if (ctx.localWebService === null) {
        throw new Error('local web service is not available on this node')
      }
      return ctx.localWebService.attachDesktopLocal()
    }
  }
  throw new Error(`unsupported control action: ${String(action)}`)
}
