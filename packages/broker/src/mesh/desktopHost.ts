import { existsSync, readFileSync, rmSync } from 'node:fs'
import { arch as osArch, hostname as osHostname, platform as osPlatform } from 'node:os'

import {
  WORKSPACE_BOTS_REGISTRY_KEY,
  workspaceSnapshotSchema,
  type ClientMode,
  type DesktopPairingState,
  type DesktopStatusResponse,
  type DeviceSummary,
  type PeerDirectoryEntry,
  type WorkspaceSnapshot,
} from '@starhive/protocol'
import {
  LocalWebAuth,
  MeshUiHub,
  createMeshWebServer,
  type DesktopPairingController,
  type MeshWebServer,
  type ZeroHubWebController,
} from '@starhive/web-server'

import { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import { WorkspaceBotRegistryService } from '../bot/registry.js'
import { silentLogger, type Logger } from '../log.js'
import { atomicWriteFileSync } from '../shared/atomicFs.js'
import { BrokerRequestError } from '../shared/errors.js'
import { addTrustKey } from '../trust.js'
import { generateDeviceIdentity, type DeviceIdentity } from '../workspace/crypto.js'
import { MEMBER_BUNDLE_VERSION, type WorkspaceMemberBundle } from '../workspace/memberBundle.js'
import {
  PairClientError,
  pollPairStatusFromPeer,
  probeEndpointReachability,
  submitPairRequestToPeer,
} from '../workspace/pairClient.js'
import { collectPairingEndpoints, decodePairingToken } from '../workspace/pairing.js'
import { WorkspaceRuntime, workspaceSnapshotPath } from '../workspace/runtime.js'
import { ClientOnlyPeerRouter } from './clientOnlyRouter.js'
import type { MtlsPeerPool } from './peerPool.js'
import { createWorkspacePeerPool } from './peerPoolFactory.js'
import {
  createDelegatingZeroHubWebController,
  createZeroHubEngineRuntime,
  createZeroHubWebController,
  type ZeroHubEngineRuntime,
} from './zeroHubWebController.js'

const DEFAULT_PAIR_POLL_INTERVAL_MS = 2_500

function isValidDeviceIdentity(value: unknown): value is DeviceIdentity {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Partial<DeviceIdentity>
  return (
    typeof v.deviceId === 'string' &&
    v.deviceId.trim().length > 0 &&
    typeof v.sign?.pubKey === 'string' &&
    v.sign.pubKey.length > 0 &&
    typeof v.sign?.privKey === 'string' &&
    v.sign.privKey.length > 0 &&
    typeof v.box?.pubKey === 'string' &&
    v.box.pubKey.length > 0 &&
    typeof v.box?.privKey === 'string' &&
    v.box.privKey.length > 0
  )
}

export interface DesktopHostOptions {
  /** 桌面客户端数据根目录（仅存公开 snapshot.json 与信任公钥，绝不明文落盘私钥）。 */
  root: string
  /** Web SPA 静态产物目录。 */
  webDir: string
  /** 当前应用版本号。 */
  version: string
  /** 由 Electron 主进程经私有 IPC 交付的内存级免密密钥（≥ 16 非空白字符）。 */
  desktopSecret: string
  /** 若已配对，由主进程经 safeStorage 解密后内存注入的永久设备身份。 */
  initialIdentity?: DeviceIdentity
  /** 配对或导入成员包产生新身份时，回调主进程用 OS 钥匙串加密落盘。 */
  onPersistIdentity?: (identity: DeviceIdentity) => Promise<void> | void
  /** 本客户端被工作区吊销时回调主进程（用于清理钥匙串与提示用户）。 */
  onSelfRevoked?: (reason: string) => void
  /** 可选：探测本机是否运行着常驻 starhive-broker（模式 A）。 */
  isLocalBrokerAvailable?: () => boolean
  /** 可选：触发挂载本机常驻 broker（模式 A）。 */
  onAttachLocalBroker?: (brokerRoot?: string) => Promise<void>
  /** 测试可注入自定义端点解析器与轮询间隔。 */
  resolvePeerEndpoint?: (entry: PeerDirectoryEntry) => { host: string; port: number } | null
  pairPollIntervalMs?: number
  hostname?: string
  os?: string
  arch?: string
  logger?: Logger
}

export interface DesktopHostHandle {
  readonly port: number
  readonly origin: string
  getMode(): ClientMode
  getWorkspaceRuntime(): WorkspaceRuntime | null
  close(): Promise<void>
}

interface ActivePairAttempt {
  cancelled: boolean
  timer: NodeJS.Timeout | null
}

/**
 * Electron 桌面壳内置 Client-Only Mesh Host：
 * - 通过 `ELECTRON_RUN_AS_NODE=1` 运行，零 `tmux` / `node-pty` 原生扩展依赖；
 * - 未配对态仅挂载 `/api/desktop/*` 配对向导，审批通过后无缝热激活 `MtlsPeerPool`；
 * - 全部 HTTP/WS 访问仅绑定 `127.0.0.1:0` 且受主进程内存级 `starhive_desktop_session` 保护。
 */
export async function createDesktopHost(options: DesktopHostOptions): Promise<DesktopHostHandle> {
  const logger = options.logger ?? silentLogger
  const startedAt = new Date().toISOString()
  const pollIntervalMs = Math.max(100, options.pairPollIntervalMs ?? DEFAULT_PAIR_POLL_INTERVAL_MS)
  const router = new ClientOnlyPeerRouter()
  const uiHub = new MeshUiHub({
    router,
    resolveBot: id => (workspace !== null ? new WorkspaceBotRegistryService(workspace).getBot(id) : undefined),
    listBots: () =>
      workspace !== null
        ? new WorkspaceBotRegistryService(workspace).listBots({ includeArchived: false })
        : [],
    setBotDefaultEngine: async (botId, defaultEngine) => {
      if (workspace === null) {
        throw new BrokerRequestError('CONFLICT', 'workspace not paired')
      }
      return new WorkspaceBotRegistryService(workspace).setDefaultEngine(botId, defaultEngine)
    },
    logger,
  })

  let workspace: WorkspaceRuntime | null = null
  let pool: MtlsPeerPool | null = null
  let activeEngineRuntime: ZeroHubEngineRuntime | null = null
  let activeZeroHubController: ZeroHubWebController | undefined
  let clientMode: ClientMode = 'unpaired'
  let pairingState: DesktopPairingState = { phase: 'idle' }
  let activeAttempt: ActivePairAttempt | null = null
  let pairSeq = 0
  let closing = false

  const teardownMesh = (): void => {
    activeEngineRuntime?.close()
    activeEngineRuntime = null
    activeZeroHubController = undefined
    router.detachPool()
    if (pool !== null) {
      pool.close()
      pool = null
    }
    if (workspace !== null) {
      workspace.close()
      workspace = null
    }
  }

  const handleSelfRevoked = (reason: string): void => {
    if (clientMode === 'unpaired' && workspace === null) return
    logger.warn(`desktop client device was revoked (${reason}); switching to unpaired`)
    teardownMesh()
    try {
      rmSync(workspaceSnapshotPath(options.root), { force: true })
    } catch {
      // ignore cleanup error
    }
    clientMode = 'unpaired'
    pairingState = { phase: 'failed', message: '当前客户端已被工作区吊销，请重新配对' }
    options.onSelfRevoked?.(reason)
  }

  const callbacks = {
    onDeviceChanged: (summary: DeviceSummary) => uiHub.deviceStatus(summary),
    onPeerDisconnected: (deviceId: string, gen: number) => {
      router.clearPeerExecs(deviceId)
      uiHub.peerDisconnected(deviceId, gen)
    },
    onExecOutput: (deviceId: string, body: Parameters<MeshUiHub['execOutput']>[1]) =>
      uiHub.execOutput(deviceId, body),
    onExecExit: (deviceId: string, body: Parameters<MeshUiHub['execExit']>[1]) => {
      router.markExecExited(deviceId, body.execId)
      uiHub.execExit(deviceId, body)
    },
    onFsChanged: (deviceId: string, body: Parameters<MeshUiHub['fsChanged']>[1]) =>
      uiHub.fsChanged(deviceId, body),
    onChatEvent: (deviceId: string, body: Parameters<MeshUiHub['chatEvent']>[1]) =>
      uiHub.chatEvent(deviceId, body),
    onTaskSetupProgress: (deviceId: string, body: Parameters<MeshUiHub['taskSetupProgress']>[1]) =>
      uiHub.taskSetupProgress(deviceId, body),
    onTaskRemoteStatus: (deviceId: string, body: Parameters<MeshUiHub['taskRemoteStatus']>[1]) =>
      uiHub.taskRemoteStatus(deviceId, body),
    onBotEvent: (deviceId: string, body: Parameters<MeshUiHub['botEvent']>[1]) =>
      uiHub.botEvent(deviceId, body),
    onEnginesStatus: (
      deviceId: string,
      body: { engines: Parameters<MeshUiHub['enginesStatus']>[1] },
    ) => uiHub.enginesStatus(deviceId, body.engines),
    onAgentConfigApplied: (
      deviceId: string,
      body: import('@starhive/protocol').BrokerEvtBody<'agentConfig.applied'>,
    ) =>
      uiHub.agentConfigDeviceStatus(
        body.ok
          ? { deviceId, appliedRev: body.rev }
          : { deviceId, pendingRev: body.rev, error: body.error },
      ),
    onProjectsChanged: (
      deviceId: string,
      body: { projects: readonly { path: string; addedAt: string }[] },
    ) => {
      router.updateCachedPeerProjects(deviceId, body.projects)
      void router.listProjects().then(all => uiHub.projectsChanged(all)).catch(() => undefined)
    },
    onTerminalData: (deviceId: string, channel: number, payload: Uint8Array, gen: number) =>
      uiHub.terminalData(deviceId, channel, payload, gen),
    onTermClosed: (
      deviceId: string,
      channel: number,
      reason: Parameters<MeshUiHub['termClosed']>[2],
      gen: number,
    ) => uiHub.termClosed(deviceId, channel, reason, gen),
  }

  const activateWorkspace = (rt: WorkspaceRuntime): void => {
    teardownMesh()
    workspace = rt
    // 桌面端私钥仅驻留内存，绝不写盘 tls/device.key。
    rt.ensureTlsMaterial(undefined, undefined, { persistKey: false })
    const nextPool = createWorkspacePeerPool({
      selfDeviceId: rt.deviceId,
      workspace: rt,
      callbacks,
      ...(options.resolvePeerEndpoint !== undefined
        ? { resolveEndpoint: options.resolvePeerEndpoint }
        : {}),
      logger,
    })
    rt.attachTransport({
      listOnlinePeers: () => nextPool.listConnectedPeers(),
      send: (peerId, msg) => {
        nextPool.sendWorkspaceSync(peerId, msg)
      },
      disconnectPeer: peerId => {
        nextPool.disconnectPeer(peerId)
      },
      getPeerFeatures: peerId => nextPool.getPeerFeatures(peerId),
    })
    const botRegistry = new WorkspaceBotRegistryService(rt)
    rt.addListeners({
      onDirectoryChanged: doc => {
        nextPool.syncDirectory(doc)
        for (const summary of router.listSummaries()) {
          uiHub.deviceStatus(summary)
        }
      },
      onStateChanged: delta => {
        if (delta.ns2?.some(entry => entry.data.key === WORKSPACE_BOTS_REGISTRY_KEY) === true) {
          uiHub.botsChanged({ bots: botRegistry.listBots({ includeArchived: false }) })
        }
      },
      onDeviceRevoked: deviceId => {
        if (deviceId === rt.deviceId) {
          handleSelfRevoked('workspace_ns1_revoked')
        }
      },
    })
    pool = nextPool
    router.attachPool(nextPool, rt.deviceId)
    const desktopAgentConfig = new WorkspaceAgentConfigService({
      workspace: rt,
      agentConfigManager: null,
      getPeerTransport: () => ({
        isOnline: id => nextPool.isOnline(id),
        hasFeature: (id, feature) => nextPool.hasFeature(id, feature),
        listOnlinePeerIds: () => nextPool.listConnectedPeers(),
        getHostname: id => nextPool.getSummary(id)?.hostname,
        request: (id, op, body, timeoutMs) => nextPool.request(id, op, body, timeoutMs),
      }),
      logger,
    })
    activeEngineRuntime = createZeroHubEngineRuntime({
      workspace: rt,
      router,
      agentConfig: desktopAgentConfig,
      directReleases: null,
      uiHub,
      autoStartAutoUpdater: false,
      logger,
    })
    activeZeroHubController = createZeroHubWebController({
      workspace: rt,
      agentConfig: desktopAgentConfig,
      directReleases: null,
      router,
      uiHub,
      engineRuntime: activeEngineRuntime,
      logger,
    })
    nextPool.setActive(true)
    rt.startBackgroundSync()
    clientMode = 'paired'
    uiHub.botsChanged({ bots: botRegistry.listBots({ includeArchived: false }) })
  }

  if (options.initialIdentity !== undefined) {
    const loaded = WorkspaceRuntime.load({
      root: options.root,
      identity: options.initialIdentity,
      logger,
    })
    if (loaded !== null && !loaded.isRevoked(loaded.deviceId)) {
      activateWorkspace(loaded)
    }
  }

  const cancelActiveAttempt = (): void => {
    if (activeAttempt !== null) {
      activeAttempt.cancelled = true
      if (activeAttempt.timer !== null) clearTimeout(activeAttempt.timer)
      activeAttempt = null
    }
  }

  const buildDesktopStatus = (): DesktopStatusResponse => ({
    mode: clientMode,
    localBrokerAvailable: options.isLocalBrokerAvailable?.() ?? false,
    pairing: pairingState,
  })

  const completePairing = async (input: {
    identity: DeviceIdentity
    snapshot: WorkspaceSnapshot
    trustKeys: readonly string[]
  }): Promise<void> => {
    const snapPath = workspaceSnapshotPath(options.root)
    const previousSnapshot = existsSync(snapPath) ? readFileSync(snapPath) : null
    const restoreSnapshot = (): void => {
      try {
        if (previousSnapshot !== null) atomicWriteFileSync(snapPath, previousSnapshot, 0o600)
        else rmSync(snapPath, { force: true })
      } catch {
        // ignore rollback cleanup error
      }
    }

    // 1. 先验证并导入快照（未通过校验前绝不落盘钥匙串与 preferredMode: 'paired'）
    let rt: WorkspaceRuntime
    try {
      rt = WorkspaceRuntime.importSnapshot({
        root: options.root,
        identity: input.identity,
        snapshot: input.snapshot,
        // 私钥由 Electron 主进程 safeStorage 加密保存，禁止明文落盘 identity.json。
        persistIdentity: false,
        logger,
      })
    } catch (error) {
      restoreSnapshot()
      throw error
    }

    try {
      if (!rt.isMember(rt.deviceId) || rt.isRevoked(rt.deviceId)) {
        throw new Error('imported workspace snapshot does not contain an active membership for this device')
      }
      for (const pem of input.trustKeys) {
        if (pem.trim() !== '') await addTrustKey(options.root, pem)
      }
      // 2. 快照与成员校验通过后再持久化钥匙串与 preferredMode: 'paired'
      await options.onPersistIdentity?.(input.identity)
      activateWorkspace(rt)
      const role = rt.role === 'root' ? 'root' : 'member'
      pairingState = {
        phase: 'approved',
        workspaceId: rt.workspaceId,
        deviceId: rt.deviceId,
        role,
      }
    } catch (error) {
      rt.close()
      if (workspace === null) restoreSnapshot()
      throw error
    }
  }

  const desktopPairing: DesktopPairingController = {
    getStatus: () => buildDesktopStatus(),

    async startPairing(req): Promise<DesktopStatusResponse> {
      const seq = ++pairSeq
      cancelActiveAttempt()
      const token = decodePairingToken(req.pairingToken)
      // 预检至少一个端点可达，若未连上 Tailnet 给出明确提示。
      let anyReachable = false
      for (const ep of collectPairingEndpoints(token)) {
        const probe = await probeEndpointReachability(ep, 3_000)
        if (seq !== pairSeq || closing) return buildDesktopStatus()
        if (probe.reachable) {
          anyReachable = true
          break
        }
      }
      if (!anyReachable) {
        pairingState = {
          phase: 'failed',
          message: '无法连接到配对节点，请确认已加入 Starhive 私有网络（Tailnet）后重试',
        }
        return buildDesktopStatus()
      }

      const identity = generateDeviceIdentity()
      const submitRes = await submitPairRequestToPeer({
        token,
        identity,
        hostname: req.label?.trim() || options.hostname || osHostname(),
        os: options.os ?? osPlatform(),
        arch: options.arch ?? osArch(),
        deviceKind: 'client',
      })
      if (seq !== pairSeq || closing) return buildDesktopStatus()

      pairingState = {
        phase: 'pending',
        requestId: submitRes.requestId,
        sasCode: submitRes.sasCode,
        workspaceId: token.workspaceId,
        expiresAt: submitRes.expiresAt,
      }

      const expiresAtMs = Date.parse(submitRes.expiresAt)
      const attempt: ActivePairAttempt = { cancelled: false, timer: null }
      activeAttempt = attempt

      const schedulePoll = (delayMs = pollIntervalMs): void => {
        if (attempt.cancelled || closing || seq !== pairSeq) return
        attempt.timer = setTimeout(() => {
          void (async () => {
            if (attempt.cancelled || closing || seq !== pairSeq) return
            if (Number.isFinite(expiresAtMs) && Date.now() >= expiresAtMs) {
              activeAttempt = null
              pairingState = {
                phase: 'failed',
                message: '入域配对申请已过期，请重新获取配对码',
              }
              return
            }
            let status: Awaited<ReturnType<typeof pollPairStatusFromPeer>>
            try {
              status = await pollPairStatusFromPeer({
                token,
                requestId: submitRes.requestId,
                pollToken: submitRes.pollToken,
              })
            } catch (error) {
              if (attempt.cancelled || closing || seq !== pairSeq) return
              if (
                error instanceof PairClientError &&
                (error.code === 'PIN_MISMATCH' || error.status === 401 || error.status === 404)
              ) {
                activeAttempt = null
                pairingState = {
                  phase: 'failed',
                  message:
                    error.code === 'PIN_MISMATCH'
                      ? '配对安全校验失败：对端证书指纹不匹配，已中止配对'
                      : `配对会话已失效（${error.code}），请重新获取配对码`,
                }
                return
              }
              const nextDelay =
                error instanceof PairClientError && error.status === 429
                  ? Math.min(pollIntervalMs * 2, 10_000)
                  : pollIntervalMs
              logger.warn(`desktop pairing poll error: ${String(error)}`)
              schedulePoll(nextDelay)
              return
            }

            if (attempt.cancelled || closing || seq !== pairSeq) return
            if (status.status === 'pending') {
              schedulePoll()
              return
            }
            if (status.status === 'approved') {
              activeAttempt = null
              try {
                await completePairing({
                  identity,
                  snapshot: status.snapshot,
                  trustKeys: status.trustKeys,
                })
              } catch (error) {
                if (attempt.cancelled || closing || seq !== pairSeq) return
                const reason = error instanceof Error ? error.message : String(error)
                logger.warn(`desktop pairing completion failed: ${reason}`)
                pairingState = {
                  phase: 'failed',
                  message: `配对审批已通过，但本地激活失败：${reason}`,
                }
              }
              return
            }
            activeAttempt = null
            pairingState = {
              phase: 'failed',
              message:
                status.status === 'rejected'
                  ? `入域申请已被拒绝${status.reason ? `：${status.reason}` : ''}`
                  : '入域配对申请已过期，请重新获取配对码',
            }
          })()
        }, delayMs)
        attempt.timer.unref()
      }
      schedulePoll()

      return buildDesktopStatus()
    },

    async cancelPairing(): Promise<DesktopStatusResponse> {
      pairSeq += 1
      cancelActiveAttempt()
      pairingState = { phase: 'idle' }
      return buildDesktopStatus()
    },

    async importBundle(req): Promise<DesktopStatusResponse> {
      pairSeq += 1
      cancelActiveAttempt()
      let raw: Partial<WorkspaceMemberBundle>
      try {
        raw = JSON.parse(req.bundleJson) as Partial<WorkspaceMemberBundle>
      } catch {
        throw new BrokerRequestError('BAD_REQUEST', 'invalid workspace member bundle JSON')
      }
      if (
        raw === null ||
        typeof raw !== 'object' ||
        raw.version !== MEMBER_BUNDLE_VERSION ||
        !isValidDeviceIdentity(raw.identity) ||
        raw.snapshot === undefined
      ) {
        throw new BrokerRequestError('BAD_REQUEST', 'invalid workspace member bundle structure')
      }
      const parsedSnap = workspaceSnapshotSchema.safeParse(raw.snapshot)
      if (!parsedSnap.success) {
        throw new BrokerRequestError('BAD_REQUEST', 'invalid workspace snapshot in member bundle')
      }
      const snapshot = parsedSnap.data
      const member = snapshot.ns1.members[raw.identity.deviceId]
      if (
        member === undefined ||
        snapshot.ns1.revoked[raw.identity.deviceId] !== undefined ||
        member.data.signPubKey !== raw.identity.sign.pubKey
      ) {
        throw new BrokerRequestError(
          'BAD_REQUEST',
          'member bundle identity is revoked or does not match workspace snapshot',
        )
      }
      const trustKeys = Array.isArray(raw.trustKeys)
        ? raw.trustKeys.filter((k): k is string => typeof k === 'string')
        : []
      await completePairing({ identity: raw.identity, snapshot, trustKeys })
      return buildDesktopStatus()
    },

    ...(options.onAttachLocalBroker !== undefined
      ? {
          attachLocalBroker: async req => {
            pairSeq += 1
            cancelActiveAttempt()
            await options.onAttachLocalBroker!(req.brokerRoot)
            clientMode = 'attached'
            pairingState = { phase: 'idle' }
            return buildDesktopStatus()
          },
        }
      : {}),
  }

  // 纯客户端 DesktopHost 严禁暴露口令登录入口，所有 HTTP/WS 仅接受主进程内存级 desktopSecret。
  const auth = new LocalWebAuth({
    getVerifier: () => undefined,
    desktopSecret: options.desktopSecret,
    getDesktopRole: () => {
      const r = workspace?.role
      return r === 'root' ? 'root' : 'member'
    },
  })

  const server: MeshWebServer = createMeshWebServer({
    webDir: options.webDir,
    version: options.version,
    startedAt,
    auth,
    router,
    uiHub,
    getClientMode: () => clientMode,
    desktopPairing,
    getWorkspaceInfo: () => {
      if (workspace === null) return undefined
      const role = workspace.role
      if (role !== 'root' && role !== 'member') return undefined
      return {
        workspaceId: workspace.workspaceId,
        deviceId: workspace.deviceId,
        role,
        canWrite: workspace.canWrite,
      }
    },
    zeroHubControl: createDelegatingZeroHubWebController(() => activeZeroHubController),
    logger,
  })

  const listenRes = await server.listen(['127.0.0.1'], 0)
  const origin = `http://127.0.0.1:${listenRes.port}`

  return {
    get port() {
      return listenRes.port
    },
    get origin() {
      return origin
    },
    getMode: () => clientMode,
    getWorkspaceRuntime: () => workspace,
    async close(): Promise<void> {
      closing = true
      pairSeq += 1
      cancelActiveAttempt()
      await server.close()
      uiHub.close()
      teardownMesh()
    },
  }
}
