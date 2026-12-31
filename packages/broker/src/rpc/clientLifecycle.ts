import { join } from 'node:path'

import {
  protocolError,
  type BrokerEvtBody,
  type BrokerEvtOp,
  type BrokerFeature,
  type BrokerReqBody,
  type BrokerRequestFrame,
  type BrokerResBody,
  type DeviceTools,
  type ProtocolError,
  type TailnetInfo,
} from '@starhive/protocol'
import type { WebSocket } from 'ws'

import { DEFAULT_HOST_ABORT_GRACE_MS, DEFAULT_HOST_STOP_DRAIN_MS } from '../hostAgent/recovery.js'
import type { Logger } from '../log.js'
import type { LocalControlServer } from '../mesh/controlSocket.js'
import type { LocalProjectsStore } from '../mesh/localProjects.js'
import type { LocalUsageStore } from '../mesh/localUsage.js'
import type { LocalWebService } from '../mesh/localWeb.js'
import type { MtlsPeerPool } from '../mesh/peerPool.js'
import type { PeerServer } from '../mesh/peerServer.js'
import { DeviceRuntime } from '../mesh/peerSession.js'
import type { PendingUpdateReceipt } from '../update-receipt.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import type { BrokerServices } from './clientServices.js'
import { resolveSessionCwd, type ClientTimeouts, type ConfigParams, type ReadyInfo } from './clientTypes.js'
import { collectBrokerHelloBody, type HeartbeatController } from './helloAndHeartbeat.js'
import { dispatchMeshRequest, isMeshRpcOp, type WebConfigController } from './meshHandlers.js'
import { BrokerRequestError, dispatchBrokerRequest } from './router.js'
import type { TmuxProbe } from './tmuxProbe.js'
import type { BrokerWsTransport } from './wsTransport.js'

/** 用 BrokerServices 与设备配置装配设备级单例 DeviceRuntime。 */
export function createDeviceRuntimeFromServices(input: {
  deviceId: string
  home: string
  brokerRoot?: string | null
  toolsEnv: NodeJS.ProcessEnv
  timeouts: ClientTimeouts
  logger: Logger
  chatSupported: boolean
  services: BrokerServices
  projects: LocalProjectsStore | null
  localUsage: LocalUsageStore | null
  workspace: WorkspaceRuntime | null
  webController: WebConfigController | null
}): DeviceRuntime {
  const s = input.services
  return new DeviceRuntime({
    deviceId: input.deviceId,
    home: input.home,
    ...(input.brokerRoot !== undefined ? { brokerRoot: input.brokerRoot } : {}),
    toolsEnv: input.toolsEnv,
    timeouts: input.timeouts,
    logger: input.logger,
    chatSupported: input.chatSupported,
    tmux: s.tmux,
    git: s.git,
    chat: s.chat,
    hostAgent: s.deviceRuntime,
    botManager: s.botManager,
    missionService: s.missionService,
    scm: s.scm,
    taskMonitor: s.taskMonitor,
    deliveryAutopilot: s.deliveryAutopilot,
    codeReview: s.codeReview,
    engines: s.engines,
    systemEngines: s.systemEngines,
    engineLogin: s.engineLogin,
    agentConfig: s.agentConfig,
    updater: s.updater,
    projects: input.projects,
    localUsage: input.localUsage,
    workspace: input.workspace,
    webController: input.webController,
    sudoService: s.sudo?.sudoService ?? null,
  })
}

/** 分发 Hub WS 收到的单帧请求（mesh.v1 核心 op 或通用 Broker RPC）。 */
export async function dispatchClientRequest(
  frame: BrokerRequestFrame,
  ctx: {
    home: string
    brokerRoot?: string | null
    toolsEnv: NodeJS.ProcessEnv
    logger: Logger
    services: BrokerServices
    negotiated: readonly BrokerFeature[]
    transportNegotiated: readonly BrokerFeature[]
    chatCapable: boolean
    localProjects: LocalProjectsStore | null
    localUsage: LocalUsageStore | null
    webController: WebConfigController | null
    hasFeature: (feature: BrokerFeature) => boolean
    requireFeature: (feature: BrokerFeature) => void
    applyConfigUpdate: (rev: number, params: ConfigParams) => void
    sendEvent: <T extends BrokerEvtOp>(op: T, body: BrokerEvtBody<T>) => boolean
  },
): Promise<unknown> {
  if (isMeshRpcOp(frame.op, false)) {
    return dispatchMeshRequest(frame, {
      negotiated: ctx.transportNegotiated,
      projects: ctx.localProjects,
      localUsage: ctx.localUsage,
      webController: ctx.webController,
    })
  }
  const s = ctx.services
  return dispatchBrokerRequest(frame, {
    home: ctx.home,
    ...(ctx.brokerRoot !== null && ctx.brokerRoot !== undefined
      ? { deniedRoots: [join(ctx.brokerRoot, 'state')] }
      : {}),
    toolsEnv: ctx.toolsEnv,
    logger: ctx.logger,
    negotiated: ctx.negotiated,
    chatCapable: ctx.chatCapable,
    exec: s.exec,
    tmux: s.tmux,
    terminal: s.terminal,
    fs: s.fs,
    git: s.git,
    updater: s.updater,
    chat: s.chat,
    hostAgent: s.deviceRuntime,
    botManager: s.botManager,
    missionService: s.missionService,
    scm: s.scm,
    taskMonitor: s.taskMonitor,
    deliveryAutopilot: s.deliveryAutopilot,
    codeReview: s.codeReview,
    systemEngines: s.systemEngines,
    engineLogin: s.engineLogin,
    hasFeature: ctx.hasFeature,
    requireFeature: ctx.requireFeature,
    requireEngines: () => {
      if (s.engines === null) {
        throw new BrokerRequestError('INTERNAL', 'engine management requires a broker root directory')
      }
      return s.engines
    },
    requireAgentConfig: () => {
      if (s.agentConfig === null) {
        throw new BrokerRequestError('INTERNAL', 'agent config requires a broker root directory')
      }
      return s.agentConfig
    },
    resolveCwd: cwd => resolveSessionCwd(cwd, ctx.home),
    applyConfigUpdate: ctx.applyConfigUpdate,
    sendEvent: ctx.sendEvent,
  })
}

/** 启动全部后台子服务（引擎扫描、鉴权探测、任务监控、Bridge/IPC 与 ChatManager）。 */
export function startBrokerBackgroundServices(
  services: BrokerServices,
  tmuxManaged: boolean,
  tmuxProbe: TmuxProbe,
  logger: Logger,
): void {
  void services.engines?.scan().catch(error => {
    logger.warn(`engine scan failed: ${(error as Error).message}`)
  })
  services.systemEngines?.start()
  services.authProbe?.start()
  services.taskMonitor?.start()
  // 旧 CronScheduler 已退场，全部定时/事件自动化由 UnifiedFlowEngine 统一调度，严禁再启动 services.cron.start() 防止双跑。
  void services.taskBridge?.start().catch(error => {
    logger.warn(`task bridge start failed: ${(error as Error).message}`)
  })
  void services.subtaskIpc?.start().catch(error => {
    logger.warn(`subtask IPC start failed: ${(error as Error).message}`)
  })
  const chatStart =
    services.chat !== null
      ? services.chat.start().catch(error => {
          logger.warn(`chat manager start failed: ${(error as Error).message}`)
        })
      : Promise.resolve()
  void chatStart.finally(() => {
    services.deviceRuntime?.start()
    services.botManager?.start()
    void services.missionRunner?.start().catch(error => {
      logger.warn(`mission runner start failed: ${(error as Error).message}`)
    })
  })
  if (tmuxManaged) void tmuxProbe.probe()
}

export interface StopBrokerRuntimeContext {
  services: BrokerServices
  transport: BrokerWsTransport
  heartbeat: HeartbeatController
  tmuxProbe: TmuxProbe
  workspace: WorkspaceRuntime | null
  localWebService: LocalWebService | null
  subtaskPeerPool: MtlsPeerPool | null
  peerServer: PeerServer | null
  controlServer: LocalControlServer | null
  runtime: DeviceRuntime
  localUsage: LocalUsageStore | null
  execKillGraceMs: number
  logger: Logger
}

/** 优雅停止全部 Broker 子系统并等待 exec 进程组完全退出。 */
export async function stopBrokerRuntime(ctx: StopBrokerRuntimeContext): Promise<void> {
  const { services: s, logger } = ctx
  s.systemEngines?.stop()
  s.engineLogin.stopAll()
  s.authProbe?.stop()
  s.missionRunner?.stop()
  s.botManager?.beginDrain('broker_restarting')
  await Promise.all([
    s.deviceRuntime?.drainAndStop().catch(error => {
      logger.warn(`device runtime drain failed: ${(error as Error).message}`)
    }),
    s.botManager
      ?.drainAndStop({
        timeoutMs: DEFAULT_HOST_STOP_DRAIN_MS,
        abortGraceMs: DEFAULT_HOST_ABORT_GRACE_MS,
        reason: 'broker_restarting',
      })
      .catch(error => {
        logger.warn(`bot manager drain failed: ${(error as Error).message}`)
      }),
  ])
  s.taskMonitor?.stop()
  await s.taskBridge?.stop().catch(error => {
    logger.warn(`task bridge stop failed: ${(error as Error).message}`)
  })
  await s.sudo?.sudoBridge.close().catch(error => {
    logger.warn(`sudo bridge close failed: ${(error as Error).message}`)
  })
  ctx.transport.clearReconnectTimer()
  ctx.heartbeat.clear()
  ctx.tmuxProbe.clear()
  s.exec.killAll('broker_offline')
  s.terminal.closeAll('broker_offline')
  ctx.transport.rejectPending('BROKER_DISCONNECTED', 'broker stopped')
  ctx.workspace?.close()
  await ctx.localWebService?.close().catch(() => undefined)
  ctx.subtaskPeerPool?.close()
  await ctx.peerServer?.close().catch(() => undefined)
  await ctx.controlServer?.close().catch(() => undefined)
  await ctx.runtime.closeAllSessions().catch(() => undefined)
  await ctx.localUsage?.flush().catch(() => undefined)
  // 只断开 broker↔host 的 socket/回放；tmux 里的 agent-host 不随 broker 重启退出。
  await s.subtaskIpc?.stop().catch(error => {
    logger.warn(`subtask IPC stop failed: ${(error as Error).message}`)
  })
  await s.chat?.stop().catch(error => {
    logger.warn(`chat manager stop failed: ${(error as Error).message}`)
  })
  await s.usage?.stop().catch(error => {
    logger.warn(`usage reporter stop failed: ${(error as Error).message}`)
  })
  await s.fs.reset()

  // 等 exec 进程组真正退出（SIGTERM → 宽限 → SIGKILL），避免宿主提前退出留下子进程。
  const execDeadline = Date.now() + ctx.execKillGraceMs + 500
  while (s.exec.activeCount() > 0 && Date.now() < execDeadline) {
    await new Promise<void>(resolve => setTimeout(resolve, 20))
  }
  await ctx.transport.closeGracefully()
}

export interface HelloHandshakeContext {
  ws: WebSocket
  transport: BrokerWsTransport
  heartbeat: HeartbeatController
  services: BrokerServices
  version: string
  hostname: string
  os: string
  arch: string
  home: string
  toolsEnv: NodeJS.ProcessEnv
  timeouts: ClientTimeouts
  toolsDetector?: () => Promise<DeviceTools>
  tailnetDetector?: () => Promise<TailnetInfo | null>
  probeTerminalReady?: () => Promise<boolean | undefined>
  pendingUpdateReceipt: PendingUpdateReceipt | null
  clearPendingUpdateReceipt: () => PendingUpdateReceipt | null
  peerPort: number
  webController: WebConfigController | null
  onTailnetDetected: (tailnet: TailnetInfo) => void
  onHelloState: (connGen: number, configRev: number, params: ConfigParams) => void
  hasFeature: (feature: BrokerFeature) => boolean
  onUpdateReceiptReported?: (txnId: string) => void
  onReady?: (info: ReadyInfo) => void
  onHandshakeRejected?: (error: ProtocolError) => void
  sendEvent: <T extends BrokerEvtOp>(op: T, body: BrokerEvtBody<T>) => boolean
  logger: Logger
}

/** 采集设备能力并执行 Hub WS `hello` 握手与失败/接受回调。 */
export function runBrokerHelloHandshake(ctx: HelloHandshakeContext): void {
  const { ws, transport, logger } = ctx
  void collectBrokerHelloBody({
    negotiated: transport.negotiatedFeatures,
    version: ctx.version,
    hostname: ctx.hostname,
    os: ctx.os,
    arch: ctx.arch,
    home: ctx.home,
    toolsEnv: ctx.toolsEnv,
    toolsTimeoutMs: ctx.timeouts.toolsTimeoutMs,
    tailnetTimeoutMs: ctx.timeouts.tailnetTimeoutMs,
    ...(ctx.toolsDetector !== undefined ? { toolsDetector: ctx.toolsDetector } : {}),
    ...(ctx.tailnetDetector !== undefined ? { tailnetDetector: ctx.tailnetDetector } : {}),
    ...(ctx.probeTerminalReady !== undefined ? { probeTerminalReady: ctx.probeTerminalReady } : {}),
    engines: ctx.services.engines,
    pendingUpdateReceipt: ctx.pendingUpdateReceipt,
    ...(ctx.peerPort > 0 ? { peerPort: ctx.peerPort } : {}),
    ...(ctx.webController !== null
      ? {
          webEnabled: ctx.webController.getConfig().config.enabled,
          webBind: ctx.webController.getConfig().config.bind,
          webPort: ctx.webController.getConfig().config.port,
        }
      : {}),
    logger,
  })
    .then((body: BrokerReqBody<'hello'>) => {
      if (body.tailnet !== undefined && body.tailnet !== null) {
        ctx.onTailnetDetected(body.tailnet)
      }
      if (!transport.isCurrentSocket(ws) || !transport.connected) return
      void transport
        .request('hello', body)
        .then(response => {
          if (!transport.isCurrentSocket(ws) || !transport.connected) return
          handleHelloAccepted(ctx, response)
        })
        .catch((error: unknown) => {
          if (!transport.isCurrentSocket(ws)) return
          handleHelloRejected(ctx, error)
        })
    })
    .catch((error: unknown) => {
      logger.warn(`failed to build hello: ${(error as Error).message}`)
    })
}

function handleHelloAccepted(ctx: HelloHandshakeContext, response: BrokerResBody<'hello'>): void {
  const { transport, services, logger } = ctx
  ctx.onHelloState(response.connGen, response.config.rev, { ...response.config.params })
  transport.resetReconnectDelay()

  const reported = ctx.clearPendingUpdateReceipt()
  if (reported !== null) {
    try {
      ctx.onUpdateReceiptReported?.(reported.txnId)
    } catch (error) {
      logger.warn(`onUpdateReceiptReported threw: ${(error as Error).message}`)
    }
    logger.info(`update receipt reported: ${reported.txnId}`)
  }

  logger.info(
    `hello accepted: connGen=${response.connGen} configRev=${response.config.rev} version=${ctx.version}`,
  )
  ctx.heartbeat.reschedule()
  ctx.onReady?.({ connGen: response.connGen, configRev: response.config.rev })
  ctx.sendEvent('config.applied', { rev: response.config.rev })
  if (services.engines !== null && ctx.hasFeature('engines.v1')) {
    ctx.sendEvent('engines.status', { engines: services.engines.status() })
  }
  if (services.usage !== null && ctx.hasFeature('usage.v1')) {
    void services.usage
      .backfillOnce()
      .then(() => services.usage?.flush())
      .catch(error => {
        logger.warn(`usage backfill/flush failed: ${(error as Error).message}`)
      })
  }
}

function handleHelloRejected(ctx: HelloHandshakeContext, error: unknown): void {
  const { transport, logger } = ctx
  const code = error instanceof BrokerRequestError ? error.code : null
  if (code === 'PROTOCOL_UNSUPPORTED' || code === 'UNAUTHORIZED') {
    transport.markFatalHandshake(code)
    const message = error instanceof Error ? error.message : String(error)
    logger.error(`hello rejected: ${code}: ${message}`)
    if (ctx.onHandshakeRejected !== undefined) {
      try {
        ctx.onHandshakeRejected(protocolError(code, message))
      } catch (callbackError) {
        logger.warn(`onHandshakeRejected threw: ${(callbackError as Error).message}`)
      }
    }
  } else {
    logger.warn(`hello failed: ${(error as Error).message}`)
  }
  transport.closeSocket(1008, 'hello rejected')
}
