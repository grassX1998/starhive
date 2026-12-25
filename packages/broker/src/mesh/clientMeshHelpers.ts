import { join } from 'node:path'

import {
  DEFAULT_PEER_PORT,
  sudoExecRequestSchema,
  type BrokerFeature,
  type DeviceSummary,
  type Metrics,
  type PeerDirectoryDocument,
  type TailnetInfo,
  type WorkspaceDelta,
} from '@starhive/protocol'

import type { AgentConfigManager } from '../agentConfig/index.js'
import type { Logger } from '../log.js'
import {
  BrokerAutoUpdateController,
  BrokerDirectReleaseService,
  WORKSPACE_AUTO_UPDATE_KEY,
  WORKSPACE_RELEASE_PROXY_SECRET,
  WORKSPACE_RELEASE_SOURCE_KEY,
  WORKSPACE_RELEASE_TOKEN_SECRET,
  type PeerAutoUpdateTransport,
} from '../releases/index.js'
import type { BrokerClientOptions } from '../rpc/clientTypes.js'
import type { SudoBridgeDispatcher } from '../sudo/bridge.js'
import type { Updater } from '../updater.js'
import { detectTailnet } from '../tailnet.js'
import {
  BrokerHeadscaleClient,
  BrokerTailnetPolicyService,
  loadTailnetProviderConfig,
} from '../tailnet/index.js'
import {
  WORKSPACE_AGENT_CONFIG_KEY,
  WorkspaceAgentConfigService,
} from '../agentConfig/workspaceSync.js'
import type { SkillSourcePeerTransport } from '../agentConfig/skillSyncRemote.js'
import { readTrustKeys } from '../trust.js'
import { exportMemberBundleFromRuntime } from '../workspace/memberBundle.js'
import { PairSessionRegistry } from '../workspace/pairing.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import type { ControlAction } from './controlSocket.js'
import { LocalWebService } from './localWeb.js'
import type { MtlsPeerPool } from './peerPool.js'
import { createWorkspacePeerPool } from './peerPoolFactory.js'
import { PeerServer } from './peerServer.js'
import type { DeviceRuntime, WebConfigController } from './peerSession.js'
import { createNoopPeerPoolCallbacks } from './subtaskTransport.js'
import {
  publishBrokerSelfPresence,
  rebindBrokerOnTailnetChange,
  TailnetWatcher,
} from './tailnetWatcher.js'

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

export interface BrokerZeroHubServices {
  workspaceAgentConfig: WorkspaceAgentConfigService | null
  directReleases: BrokerDirectReleaseService | null
  autoUpdater: BrokerAutoUpdateController | null
}

/** 按配置创建 Zero-Hub AgentConfig 同步服务、直连 GitHub Releases 服务与自动更新编排器。 */
export function createBrokerZeroHubServices(input: {
  root: string | null
  deviceId: string
  zeroHub: boolean
  workspace: WorkspaceRuntime | null
  agentConfig: AgentConfigManager | null
  getPeerPool?: () => MtlsPeerPool | null
  onAgentConfigApplied?: () => void
  updater: Updater | null
  getSelfSummary: () => DeviceSummary
  getPeerTransport: () => PeerAutoUpdateTransport | null
  isSelfBusyForAutoUpdate?: () => boolean
  meshOptions: BrokerClientOptions['mesh']
  logger: Logger
}): BrokerZeroHubServices {
  const getSkillPeerTransport = (): SkillSourcePeerTransport | null => {
    const pool = input.getPeerPool?.()
    if (pool === null || pool === undefined) return null
    return {
      isOnline: id => pool.isOnline(id),
      hasFeature: (id, feature) => pool.hasFeature(id, feature),
      listOnlinePeerIds: () => pool.listConnectedPeers(),
      getHostname: id => pool.getSummary(id)?.hostname,
      request: (id, op, body, timeoutMs) => pool.request(id, op, body, timeoutMs),
    }
  }
  const workspaceAgentConfig =
    input.workspace !== null
      ? new WorkspaceAgentConfigService({
          workspace: input.workspace,
          agentConfigManager: input.agentConfig,
          getPeerTransport: getSkillPeerTransport,
          ...(input.onAgentConfigApplied !== undefined ? { onApplied: input.onAgentConfigApplied } : {}),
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
          ...(input.meshOptions?.releaseInitialDelayMs !== undefined
            ? { initialDelayMs: input.meshOptions.releaseInitialDelayMs }
            : {}),
          logger: input.logger,
        })
      : null
  const autoUpdater =
    directReleases !== null
      ? new BrokerAutoUpdateController({
          selfDeviceId: input.deviceId,
          getSelfSummary: input.getSelfSummary,
          directReleases,
          updater: input.updater,
          workspace: input.workspace,
          getPeerTransport: input.getPeerTransport,
          ...(input.isSelfBusyForAutoUpdate !== undefined ? { isSelfBusy: input.isSelfBusyForAutoUpdate } : {}),
          logger: input.logger,
        })
      : null
  if (input.workspace !== null && (workspaceAgentConfig !== null || directReleases !== null)) {
    input.workspace.addListeners({
      onStateChanged: delta => {
        if (workspaceAgentConfig !== null) {
          const touched = delta.ns2?.some(
            e => e.data.key === WORKSPACE_AGENT_CONFIG_KEY || e.data.key.startsWith('secret:'),
          )
          if (touched === true) {
            void workspaceAgentConfig.applyLocal().catch(error => {
              input.logger.warn(`workspace agentConfig auto-apply failed: ${String(error)}`)
            })
          }
        }
        if (directReleases !== null) {
          const releaseSourceTouched = delta.ns2?.some(
            e =>
              e.data.key === WORKSPACE_RELEASE_SOURCE_KEY ||
              e.data.key === `secret:${WORKSPACE_RELEASE_TOKEN_SECRET}` ||
              e.data.key === `secret:${WORKSPACE_RELEASE_PROXY_SECRET}`,
          )
          if (releaseSourceTouched === true) {
            directReleases.handleWorkspaceSourceChanged()
          }
          const autoUpdateTouched = delta.ns2?.some(e => e.data.key === WORKSPACE_AUTO_UPDATE_KEY)
          if (autoUpdateTouched === true) {
            directReleases.handleWorkspaceAutoUpdateChanged()
          }
        }
      },
    })
  }
  return { workspaceAgentConfig, directReleases, autoUpdater }
}

export function stopBrokerZeroHubServices(input: {
  workspaceAgentConfig: WorkspaceAgentConfigService | null
  directReleases: BrokerDirectReleaseService | null
  autoUpdater: BrokerAutoUpdateController | null
}): void {
  input.workspaceAgentConfig?.stopAutoSync()
  input.autoUpdater?.close()
  input.directReleases?.stop()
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
    home: input.home,
    ...(provider.control !== undefined ? { controlMetadata: provider.control } : {}),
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
  zeroHub: boolean
  runtime: DeviceRuntime
  workspace: WorkspaceRuntime | null
  workspaceAgentConfig: WorkspaceAgentConfigService | null
  directReleases: BrokerDirectReleaseService | null
  onPeerOnlineForAutoUpdate?: (deviceId: string) => void
  onMetricsUpdated?: (deviceId: string, metrics: Metrics) => void
  meshOptions: BrokerClientOptions['mesh']
  getSelfSummary: () => DeviceSummary
  getTailnetIp: () => string | undefined
  logger: Logger
}): {
  localWebService: LocalWebService | null
  subtaskPeerPool: MtlsPeerPool | null
} {
  if (input.root === null || input.workspace === null) {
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
      runtime: input.runtime,
      workspace: input.workspace,
      workspaceAgentConfig: input.workspaceAgentConfig,
      directReleases: input.directReleases,
      ...(input.onPeerOnlineForAutoUpdate !== undefined ? { onPeerOnlineForAutoUpdate: input.onPeerOnlineForAutoUpdate } : {}),
      ...(input.onMetricsUpdated !== undefined ? { onMetricsUpdated: input.onMetricsUpdated } : {}),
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
    const callbacks = createNoopPeerPoolCallbacks()
    if (input.onMetricsUpdated !== undefined) {
      callbacks.onDeviceChanged = summary => {
        if (summary.status === 'online' && summary.metrics !== undefined) input.onMetricsUpdated!(summary.deviceId, summary.metrics)
      }
    }
    const subtaskPeerPool = createWorkspacePeerPool({
      selfDeviceId: input.deviceId,
      workspace: input.workspace,
      callbacks,
      ...(input.meshOptions?.resolvePeerEndpoint !== undefined
        ? { resolveEndpoint: input.meshOptions.resolvePeerEndpoint }
        : {}),
      logger: input.logger,
    })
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
    getPeerFeatures: peerId =>
      input.getPeerPool()?.getPeerFeatures(peerId) ??
      input.getPeerServer()?.getPeerFeatures(peerId),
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
    sudoDispatcher?: SudoBridgeDispatcher | null
  },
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
  throw new Error(`unsupported control action: ${action}`)
}

const PEER_LISTEN_RETRY_DELAYS_MS = [250, 400, 600, 800, 1_000, 1_000, 1_000, 1_000] as const

function isAddrInUseError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
}

/** Windows 热更新切换瞬间旧进程释放 :8445 可能存在短暂延迟；遇 EADDRINUSE 时短退避重试。 */
async function listenPeerWithRetry(
  server: PeerServer,
  hosts: readonly string[],
  port: number,
  isStopping: () => boolean,
  logger: Logger,
): Promise<{ port: number; bound: string[] }> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await server.listen(hosts, port)
    } catch (error) {
      const delay = PEER_LISTEN_RETRY_DELAYS_MS[attempt]
      if (!isAddrInUseError(error) || delay === undefined || isStopping()) throw error
      logger.warn(`peer server port ${port} in use (attempt ${attempt + 1}); retrying in ${delay}ms`)
      await new Promise<void>(resolve => setTimeout(resolve, delay))
      if (isStopping()) throw error
    }
  }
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
  webController: WebConfigController | null
  localWebService: LocalWebService | null
  getActivePeerPool: () => MtlsPeerPool | null
  buildLocalSummary: () => DeviceSummary
  requestedFeatures: () => BrokerFeature[]
  onPeerServerCreated: (server: PeerServer) => void
  onTailnetWatcherCreated?: (watcher: TailnetWatcher) => void
  onZeroHubReady: () => void
  logger: Logger
}): Promise<void> {
  if (ctx.workspace === null) return
  const detect = (): Promise<TailnetInfo | null> =>
    ctx.tailnetDetector !== undefined
      ? ctx.tailnetDetector()
      : detectTailnet({ env: ctx.toolsEnv, timeoutMs: ctx.tailnetTimeoutMs })
  if (ctx.getLastTailnet() === null) {
    try {
      ctx.setLastTailnet(await detect())
    } catch (error) {
      ctx.logger.warn(`mesh tailnet detection failed: ${(error as Error).message}`)
    }
  }
  const lastTailnet = ctx.getLastTailnet()
  const requestedPort = ctx.meshOptions?.peerPort ?? DEFAULT_PEER_PORT
  const material = ctx.workspace.ensureTlsMaterial(lastTailnet?.ip)
  if (ctx.isStopping()) return

  const tailnetBindIp = lastTailnet?.ip
  const hosts = ctx.meshOptions?.peerHosts
    ? [...ctx.meshOptions.peerHosts]
    : ['127.0.0.1', ...(tailnetBindIp !== undefined && tailnetBindIp !== '127.0.0.1' ? [tailnetBindIp] : [])]

  const pairRegistry = new PairSessionRegistry()
  const server = new PeerServer({
    runtime: ctx.runtime,
    tls: material,
    isRevoked: id => ctx.workspace!.isRevoked(id),
    classifyPeerCert: cert => ctx.workspace!.classifyPeerCert(cert),
    onPeerConnected: peerId => {
      void ctx.workspace!.onPeerConnected(peerId).catch(() => undefined)
    },
    onWorkspaceSync: (peerId, msg) => {
      void ctx.workspace!.handleSyncMessage(peerId, msg).catch(() => undefined)
    },
    pairingHandler: {
      precheckSubmit: remoteIp => pairRegistry.precheckSubmit(remoteIp),
      submit: (rawBody, remoteIp) =>
        pairRegistry.submit({ workspace: ctx.workspace!, rawBody, remoteIp }),
      getStatus: (requestId, pollToken, remoteIp) =>
        pairRegistry.getStatus({
          workspace: ctx.workspace!,
          requestId,
          pollToken,
          remoteIp,
          readTrustKeys: () => readTrustKeys(ctx.workspace!.root),
        }),
    },
    getSummary: ctx.buildLocalSummary,
    supportedFeatures: ctx.requestedFeatures,
    logger: ctx.logger,
  })
  const listenRes = await listenPeerWithRetry(server, hosts, requestedPort, ctx.isStopping, ctx.logger)
  ctx.localWebService?.setPeerPort(listenRes.port, listenRes.bound)
  ctx.onPeerServerCreated(server)

  attachWorkspacePeerTransport({
    workspace: ctx.workspace,
    getPeerServer: () => server,
    getPeerPool: ctx.getActivePeerPool,
  })
  await publishBrokerSelfPresence({
    deviceId: ctx.deviceId,
    workspace: ctx.workspace,
    tailnet: lastTailnet,
    boundHosts: listenRes.bound,
    peerPort: listenRes.port,
    hostname: ctx.hostname,
    os: ctx.os,
    arch: ctx.arch,
    version: ctx.version,
    home: ctx.home,
    webController: ctx.webController,
    requestedFeatures: ctx.requestedFeatures,
    buildLocalSummary: ctx.buildLocalSummary,
  }).catch(error => {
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
  if (ctx.localWebService !== null) {
    await ctx.localWebService.startIfEnabled().catch(error => {
      ctx.logger.warn(`local web autostart failed: ${(error as Error).message}`)
    })
  }
  if (ctx.meshOptions?.peerHosts === undefined && !ctx.isStopping()) {
    const watcher = new TailnetWatcher({
      initialTailnet: lastTailnet,
      detect,
      onTailnetChanged: (next, prev) =>
        rebindBrokerOnTailnetChange({
          next, prev, deviceId: ctx.deviceId, hostname: ctx.hostname, os: ctx.os, arch: ctx.arch,
          version: ctx.version, home: ctx.home, isStopping: ctx.isStopping, workspace: ctx.workspace!,
          peerServer: server, localWebService: ctx.localWebService, webController: ctx.webController,
          getActivePeerPool: ctx.getActivePeerPool, setLastTailnet: ctx.setLastTailnet,
          requestedFeatures: ctx.requestedFeatures, buildLocalSummary: ctx.buildLocalSummary,
          logger: ctx.logger,
        }),
      logger: ctx.logger,
    })
    ctx.onTailnetWatcherCreated?.(watcher)
    watcher.start()
  }
  ctx.logger.info(
    `peer server listening on ${listenRes.bound.join(', ')}:${listenRes.port} (mTLS${ctx.workspace !== null ? ', zero-hub' : ''})`,
  )
  if (ctx.zeroHub) {
    ctx.onZeroHubReady()
  }
}
