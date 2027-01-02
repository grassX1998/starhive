import { DEFAULT_HOST_ABORT_GRACE_MS, DEFAULT_HOST_STOP_DRAIN_MS } from '../hostAgent/recovery.js'
import type { Logger } from '../log.js'
import type { LocalControlServer } from '../mesh/controlSocket.js'
import type { LocalProjectsStore } from '../mesh/localProjects.js'
import type { LocalUsageStore } from '../mesh/localUsage.js'
import type { LocalWebService } from '../mesh/localWeb.js'
import type { MtlsPeerPool } from '../mesh/peerPool.js'
import type { PeerServer } from '../mesh/peerServer.js'
import { DeviceRuntime } from '../mesh/peerSession.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import type { BrokerServices } from './clientServices.js'
import type { ClientTimeouts } from './clientTypes.js'
import type { WebConfigController } from './meshHandlers.js'
import type { TmuxProbe } from './tmuxProbe.js'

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
    accountService: s.accountService,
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
  services.accountService?.start()
  services.taskMonitor?.start()
  // 旧 CronScheduler 已退场，全部定时/事件自动化由 UnifiedFlowEngine 统一调度。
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

/** 优雅停止全部 Zero-Hub Broker 子系统并等待会话 exec 进程组完全退出。 */
export async function stopBrokerRuntime(ctx: StopBrokerRuntimeContext): Promise<void> {
  const { services: s, logger } = ctx
  s.systemEngines?.stop()
  s.engineLogin.stopAll()
  s.authProbe?.stop()
  s.accountService?.stop()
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
  ctx.tmuxProbe.clear()
  ctx.runtime.killAllSessionExecs('broker_offline')
  ctx.runtime.closeAllSessionTerminals('broker_offline')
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

  // 等会话内 exec 进程组真正退出（SIGTERM → 宽限 → SIGKILL），避免宿主提前退出留下子进程。
  const execDeadline = Date.now() + ctx.execKillGraceMs + 500
  while (ctx.runtime.totalActiveExecs() > 0 && Date.now() < execDeadline) {
    await new Promise<void>(resolve => setTimeout(resolve, 20))
  }
}
