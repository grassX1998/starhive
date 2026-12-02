import { join } from 'node:path'

import {
  DEFAULT_PEER_PORT,
  type BrokerFeature,
  type DeviceSummary,
  type PeerDirectoryDocument,
  type TailnetInfo,
  type WorkspaceDelta,
} from '@starhive/protocol'

import type { AgentConfigManager } from '../agentConfig/index.js'
import type { Logger } from '../log.js'
import { BrokerDirectReleaseService } from '../releases/directReleaseService.js'
import type { BrokerClientOptions } from '../rpc/clientTypes.js'
import { detectTailnet } from '../tailnet.js'
import {
  BrokerHeadscaleClient,
  BrokerTailnetPolicyService,
  loadTailnetProviderConfig,
} from '../tailnet/index.js'
import {
  WORKSPACE_AGENT_CONFIG_KEY,
  WorkspaceAgentConfigService,
} from '../workspace/agentConfigService.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import type { MeshCertManager } from './certManager.js'
import type { ControlAction } from './controlSocket.js'
import type { LocalProjectsStore } from './localProjects.js'
import { LocalWebService } from './localWeb.js'
import { MtlsPeerPool } from './peerPool.js'
import { PeerServer } from './peerServer.js'
import type { DeviceRuntime, WebConfigController } from './peerSession.js'
import { createNoopPeerPoolCallbacks } from './subtaskTransport.js'

/** 按配置加载或注入 Zero-Hub WorkspaceRuntime。 */
export function resolveBrokerWorkspaceRuntime(input: {
  root: string | null
  meshOptions: BrokerClientOptions['mesh']
  logger: Logger
  onDirectoryChanged: (doc: PeerDirectoryDocument) => void
  onDeviceRevoked: (deviceId: string) => void
  onStateChanged?: (delta: WorkspaceDelta, sourcePeerId: string | null) => void
}): WorkspaceRuntime | null {
  if (input.meshOptions?.workspace !== undefined) {
    const ws = input.meshOptions.workspace
    ws?.addListeners({
      onDirectoryChanged: input.onDirectoryChanged,
      onDeviceRevoked: input.onDeviceRevoked,
      ...(input.onStateChanged !== undefined ? { onStateChanged: input.onStateChanged } : {}),
    })
    return ws
  }
  if (input.root === null || !WorkspaceRuntime.exists(input.root)) return null
  return WorkspaceRuntime.load({
    root: input.root,
    logger: input.logger,
    ...(input.meshOptions?.workspaceAntiEntropyMs !== undefined
      ? { antiEntropyMs: input.meshOptions.workspaceAntiEntropyMs }
      : {}),
    onDirectoryChanged: input.onDirectoryChanged,
    onDeviceRevoked: input.onDeviceRevoked,
    ...(input.onStateChanged !== undefined ? { onStateChanged: input.onStateChanged } : {}),
  })
}

/** 按配置创建 Zero-Hub AgentConfig 同步服务与直连 GitHub Releases 自更新服务。 */
export function createBrokerZeroHubServices(input: {
  root: string | null
  zeroHub: boolean
  workspace: WorkspaceRuntime | null
  agentConfig: AgentConfigManager | null
  meshOptions: BrokerClientOptions['mesh']
  logger: Logger
}): {
  workspaceAgentConfig: WorkspaceAgentConfigService | null
  directReleases: BrokerDirectReleaseService | null
} {
  const workspaceAgentConfig =
    input.workspace !== null
      ? new WorkspaceAgentConfigService({
          workspace: input.workspace,
          agentConfigManager: input.agentConfig,
          ...(input.root !== null ? { skillRepoCacheRoot: join(input.root, 'state', 'skill-repos') } : {}),
          logger: input.logger,
        })
      : null
  workspaceAgentConfig?.startAutoSync()
  const directReleases =
    input.root !== null && (input.workspace !== null || input.zeroHub)
      ? new BrokerDirectReleaseService({
          root: input.root,
          workspace: input.workspace,
          ...(input.meshOptions?.releaseFetchImpl !== undefined
            ? { fetchImpl: input.meshOptions.releaseFetchImpl }
            : {}),
          logger: input.logger,
        })
      : null
  if (workspaceAgentConfig !== null && input.workspace !== null) {
    input.workspace.addListeners({
      onStateChanged: delta => {
        const touched = delta.ns2?.some(
          e => e.data.key === WORKSPACE_AGENT_CONFIG_KEY || e.data.key.startsWith('secret:'),
        )
        if (touched === true) {
          void workspaceAgentConfig.applyLocal().catch(error => {
            input.logger.warn(`workspace agentConfig auto-apply failed: ${String(error)}`)
          })
        }
      },
    })
  }
  return { workspaceAgentConfig, directReleases }
}

/** 按配置或自动探测初始化 Broker 侧 `tailnet-admin` 能力服务。 */
export function createBrokerTailnetPolicy(input: {
  root: string | null
  home: string
  deviceId: string
  hostname: string
  meshOptions: BrokerClientOptions['mesh']
  workspace: WorkspaceRuntime | null
  listDevices: () => DeviceSummary[]
  logger: Logger
}): BrokerTailnetPolicyService | null {
  if (input.root === null) return null
  const provider =
    input.meshOptions?.tailnetProvider !== undefined
      ? input.meshOptions.tailnetProvider
      : loadTailnetProviderConfig(input.root, {
          autoDetect: input.meshOptions?.autoDetectTailnetProvider === true,
          home: input.home,
        })
  if (provider === null) return null
  return new BrokerTailnetPolicyService({
    root: input.root,
    selfDeviceId: input.deviceId,
    hostname: input.hostname,
    client: new BrokerHeadscaleClient({
      apiUrl: provider.apiUrl,
      apiKeyFile: provider.apiKeyFile,
      user: provider.user,
      ...(input.meshOptions?.tailnetFetchImpl !== undefined
        ? { fetchImpl: input.meshOptions.tailnetFetchImpl }
        : {}),
      logger: input.logger,
    }),
    listDevices: input.listDevices,
    workspace: input.workspace,
    logger: input.logger,
  })
}

/** 创建本地 Web 服务或独立出站 Peer 连接池（支持双模与纯 Zero-Hub 模式）。 */
export function createBrokerMeshEndpoints(input: {
  root: string | null
  deviceId: string
  version: string
  gatewayUrl: string
  zeroHub: boolean
  ca: string | null
  runtime: DeviceRuntime
  certManager: MeshCertManager | null
  workspace: WorkspaceRuntime | null
  workspaceAgentConfig: WorkspaceAgentConfigService | null
  directReleases: BrokerDirectReleaseService | null
  meshOptions: BrokerClientOptions['mesh']
  getSelfSummary: () => DeviceSummary
  getTailnetIp: () => string | undefined
  logger: Logger
}): {
  localWebService: LocalWebService | null
  subtaskPeerPool: MtlsPeerPool | null
} {
  if (input.root === null || (input.certManager === null && input.workspace === null)) {
    return { localWebService: null, subtaskPeerPool: null }
  }
  if (input.meshOptions?.webSupported === true) {
    const initialWebConfig = {
      ...(input.meshOptions.webEnabled !== undefined ? { enabled: input.meshOptions.webEnabled } : {}),
      ...(input.meshOptions.webBind !== undefined ? { bind: input.meshOptions.webBind } : {}),
      ...(input.meshOptions.webPort !== undefined ? { port: input.meshOptions.webPort } : {}),
    }
    const localWebService = new LocalWebService({
      root: input.root,
      selfDeviceId: input.deviceId,
      version: input.version,
      webDir: input.meshOptions.webDir ?? join(input.root, 'current', 'web'),
      ...(!input.zeroHub && input.gatewayUrl !== '' ? { authorityUrl: input.gatewayUrl } : {}),
      gatewayCa: input.ca,
      runtime: input.runtime,
      certManager: input.certManager,
      workspace: input.workspace,
      workspaceAgentConfig: input.workspaceAgentConfig,
      directReleases: input.directReleases,
      getSelfSummary: input.getSelfSummary,
      getTailnetIp: input.getTailnetIp,
      ...(input.meshOptions.resolvePeerEndpoint !== undefined
        ? { resolvePeerEndpoint: input.meshOptions.resolvePeerEndpoint }
        : {}),
      ...(Object.keys(initialWebConfig).length > 0 ? { initialConfig: initialWebConfig } : {}),
      logger: input.logger,
    })
    return { localWebService, subtaskPeerPool: null }
  }

  if (input.meshOptions?.peerEnabled === true || input.zeroHub) {
    const baseCallbacks = createNoopPeerPoolCallbacks()
    const subtaskPeerPool = new MtlsPeerPool({
      selfDeviceId: input.deviceId,
      getTls: () => input.workspace?.tlsMaterial ?? input.certManager?.tlsMaterial ?? null,
      isRevoked: id =>
        (input.workspace?.isRevoked(id) ?? false) || (input.certManager?.isRevoked(id) ?? false),
      ...(input.workspace !== null
        ? {
            verifyServerCert: (expectedDeviceId, cert) =>
              input.workspace!.verifyPeerCert(cert, expectedDeviceId) !== undefined,
          }
        : {}),
      callbacks: {
        ...baseCallbacks,
        ...(input.workspace !== null
          ? {
              onPeerConnected: peerId => {
                void input.workspace!.onPeerConnected(peerId).catch(() => undefined)
              },
              onWorkspaceSync: (peerId, msg) => {
                void input.workspace!.handleSyncMessage(peerId, msg).catch(() => undefined)
              },
            }
          : {}),
      },
      ...(input.meshOptions?.resolvePeerEndpoint !== undefined
        ? { resolveEndpoint: input.meshOptions.resolvePeerEndpoint }
        : {}),
      logger: input.logger,
    })
    const initialDir =
      input.workspace !== null
        ? input.workspace.toPeerDirectoryDocument()
        : (input.certManager?.currentDirectory ?? null)
    if (initialDir !== null) {
      subtaskPeerPool.syncDirectory(initialDir)
    }
    return { localWebService: null, subtaskPeerPool }
  }

  return { localWebService: null, subtaskPeerPool: null }
}

/** 将 WorkspaceSyncEngine 绑定至入站 PeerServer 与出站 PeerPool 联合传输层。 */
export function attachWorkspacePeerTransport(input: {
  workspace: WorkspaceRuntime
  getPeerServer: () => PeerServer | null
  getPeerPool: () => MtlsPeerPool | null
}): void {
  input.workspace.attachTransport({
    listOnlinePeers: () => {
      const set = new Set<string>(input.getPeerServer()?.listConnectedPeers() ?? [])
      for (const id of input.getPeerPool()?.listConnectedPeers() ?? []) set.add(id)
      return [...set]
    },
    send: (peerId, message) => {
      const sentOut = input.getPeerPool()?.sendWorkspaceSync(peerId, message) ?? false
      if (!sentOut) {
        input.getPeerServer()?.sendWorkspaceSync(peerId, message)
      }
    },
    disconnectPeer: peerId => {
      input.getPeerServer()?.kickDevice(peerId)
      input.getPeerPool()?.disconnectPeer(peerId)
    },
  })
}

/** 处理本机 Unix Domain Socket（control.sock）CLI 热控制命令。 */
export async function dispatchBrokerControlAction(
  action: ControlAction,
  params: Record<string, unknown>,
  ctx: {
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
  },
): Promise<unknown> {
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
      const role = params.role === 'trusted' ? 'trusted' : 'untrusted'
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
  }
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
  throw new Error(`unsupported control action: ${action}`)
}

/** 启动并装配 mTLS PeerServer、Zero-Hub Workspace 同步、证书后台任务与本地 Web。 */
export async function bootstrapBrokerPeerServer(ctx: {
  deviceId: string
  hostname: string
  os: string
  arch: string
  version: string
  home: string
  toolsEnv: NodeJS.ProcessEnv
  tailnetTimeoutMs: number
  zeroHub: boolean
  isStopping: () => boolean
  meshOptions: BrokerClientOptions['mesh']
  tailnetDetector?: () => Promise<TailnetInfo | null>
  getLastTailnet: () => TailnetInfo | null
  setLastTailnet: (info: TailnetInfo | null) => void
  runtime: DeviceRuntime
  workspace: WorkspaceRuntime | null
  workspaceAgentConfig: WorkspaceAgentConfigService | null
  certManager: MeshCertManager | null
  webController: WebConfigController | null
  localWebService: LocalWebService | null
  localProjects: LocalProjectsStore | null
  getActivePeerPool: () => MtlsPeerPool | null
  buildLocalSummary: () => DeviceSummary
  requestedFeatures: () => BrokerFeature[]
  onPeerServerCreated: (server: PeerServer) => void
  onZeroHubReady: () => void
  logger: Logger
}): Promise<void> {
  if (ctx.getLastTailnet() === null) {
    try {
      const detected =
        ctx.tailnetDetector !== undefined
          ? await ctx.tailnetDetector()
          : await detectTailnet({
              env: ctx.toolsEnv,
              timeoutMs: ctx.tailnetTimeoutMs,
            })
      ctx.setLastTailnet(detected)
    } catch (error) {
      ctx.logger.warn(`mesh tailnet detection failed: ${(error as Error).message}`)
    }
  }
  const lastTailnet = ctx.getLastTailnet()
  const requestedPort = ctx.meshOptions?.peerPort ?? DEFAULT_PEER_PORT
  const web = ctx.webController?.getConfig().config
  const material =
    ctx.workspace !== null
      ? ctx.workspace.ensureTlsMaterial(lastTailnet?.ip)
      : await ctx.certManager!.ensureCert({
          ...(lastTailnet !== null
            ? { tailnetIp: lastTailnet.ip, tailnetName: lastTailnet.name }
            : {}),
          peerPort: requestedPort,
          ...(web !== undefined
            ? {
                webEnabled: web.enabled,
                webBind: web.bind,
                ...(web.port > 0 ? { webPort: web.port } : {}),
              }
            : {}),
        })
  if (material === null || ctx.isStopping()) return

  const directoryTailnetIp = ctx.certManager?.currentDirectory?.devices.find(
    d => d.deviceId === ctx.deviceId,
  )?.tailnetIp
  const tailnetBindIp = lastTailnet?.ip ?? directoryTailnetIp
  const hosts = ctx.meshOptions?.peerHosts
    ? [...ctx.meshOptions.peerHosts]
    : ['127.0.0.1', ...(tailnetBindIp !== undefined && tailnetBindIp !== '127.0.0.1' ? [tailnetBindIp] : [])]

  const server = new PeerServer({
    runtime: ctx.runtime,
    tls: material,
    isRevoked: id =>
      (ctx.workspace?.isRevoked(id) ?? false) || (ctx.certManager?.isRevoked(id) ?? false),
    ...(ctx.workspace !== null
      ? {
          verifyPeerCert: cert => ctx.workspace!.verifyPeerCert(cert)?.deviceId,
          onPeerConnected: peerId => {
            void ctx.workspace!.onPeerConnected(peerId).catch(() => undefined)
          },
          onWorkspaceSync: (peerId, msg) => {
            void ctx.workspace!.handleSyncMessage(peerId, msg).catch(() => undefined)
          },
        }
      : {}),
    getSummary: ctx.buildLocalSummary,
    supportedFeatures: ctx.requestedFeatures,
    logger: ctx.logger,
  })
  const listenRes = await server.listen(hosts, requestedPort)
  ctx.onPeerServerCreated(server)

  if (ctx.workspace !== null) {
    attachWorkspacePeerTransport({
      workspace: ctx.workspace,
      getPeerServer: () => server,
      getPeerPool: ctx.getActivePeerPool,
    })
    const summary = ctx.buildLocalSummary()
    await ctx.workspace
      .updateSelfPresence({
        ...(lastTailnet !== null
          ? { tailnetIp: lastTailnet.ip, tailnetName: lastTailnet.name }
          : {}),
        lanIps: listenRes.bound,
        peerPort: listenRes.port,
        hostname: ctx.hostname,
        os: ctx.os,
        arch: ctx.arch,
        version: ctx.version,
        home: ctx.home,
        webEnabled: web?.enabled ?? false,
        ...(web?.bind !== undefined ? { webBind: web.bind } : {}),
        ...(web !== undefined && web.port > 0 ? { webPort: web.port } : {}),
        features: ctx.requestedFeatures(),
        caps: summary.caps ?? ['fs', 'git'],
      })
      .catch(error => {
        ctx.logger.warn(`workspace initial presence update failed: ${(error as Error).message}`)
      })
    ctx.getActivePeerPool()?.syncDirectory(ctx.workspace.toPeerDirectoryDocument())
    ctx.getActivePeerPool()?.setActive(true)
    ctx.workspace.startBackgroundSync()
    if (ctx.workspaceAgentConfig !== null) {
      void ctx.workspaceAgentConfig.applyLocal().catch(error => {
        ctx.logger.warn(`workspace initial agentConfig apply failed: ${String(error)}`)
      })
    }
  }

  if (ctx.certManager !== null) {
    ctx.certManager.startBackgroundTasks()
    void ctx.certManager.syncDirectory().catch(error => {
      ctx.logger.debug(`initial directory sync skipped: ${String(error)}`)
    })
    if (ctx.localProjects !== null && !ctx.localProjects.existedOnDisk) {
      void ctx.certManager
        .fetchHubProjects()
        .then(items => {
          if (items.length > 0) ctx.localProjects?.mergeFromRemote(items)
          ctx.localProjects?.markMigrated()
        })
        .catch(error => {
          ctx.logger.debug(`initial project migration skipped: ${String(error)}`)
        })
    }
  }
  if (ctx.localWebService !== null) {
    await ctx.localWebService.startIfEnabled().catch(error => {
      ctx.logger.warn(`local web autostart failed: ${(error as Error).message}`)
    })
  }
  ctx.logger.info(
    `peer server listening on ${listenRes.bound.join(', ')}:${listenRes.port} (mTLS${ctx.workspace !== null ? ', zero-hub' : ''})`,
  )
  if (ctx.zeroHub) {
    ctx.onZeroHubReady()
  }
}
