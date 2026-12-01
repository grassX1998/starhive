import { randomUUID } from 'node:crypto'

import {
  ChatSummaryChangeTracker,
  downgradeChatEventImages,
  hasChatLazyV1,
  hasEnginesV2,
  hasMeshV1,
  hasScmV1,
  hasTasksV1,
  projectChatEventWithoutLazy,
  projectEnginesForNegotiated,
  type BrokerEvtBody,
  type BrokerEvtOp,
  type BrokerFeature,
  type BrokerRequestFrame,
  type EngineStatusMap,
  type NodeWebConfig,
  type PeerProjectItem,
} from '@starhive/protocol'

import type { AgentConfigManager } from '../agentConfig/index.js'
import type { ChatManager } from '../chat/manager.js'
import type { EngineLoginManager, EngineManager } from '../engines/index.js'
import type { SystemEngineProbe } from '../engines/system.js'
import { createExecManager, type ExecManager } from '../exec.js'
import { createFsManager, type FsManager } from '../fs.js'
import type { GitManager } from '../git/runner.js'
import type { Logger } from '../log.js'
import { resolveSessionCwd, type ClientTimeouts } from '../rpc/clientTypes.js'
import {
  BrokerRequestError,
  dispatchBrokerRequest,
  projectChatEventBodyToV2,
} from '../rpc/router.js'
import type { DeliveryAutopilot } from '../scm/deliveryAutopilot.js'
import type { ScmManager } from '../scm/manager.js'
import type { TaskMonitor } from '../scm/taskMonitor.js'
import type { BrokerTailnetPolicyService } from '../tailnet/index.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { createTerminalManager, type TerminalManager } from '../terminal.js'
import type { TmuxManager } from '../tmux.js'
import { UpdateInProgressError, UpdateInvalidError, type Updater } from '../updater.js'
import type { LocalProjectsStore } from './localProjects.js'
import type { LocalUsageStore } from './localUsage.js'

export interface WebConfigController {
  getConfig(): { config: NodeWebConfig; urls: string[] }
  setConfig(patch: Partial<NodeWebConfig>): Promise<{ config: NodeWebConfig; urls: string[] }>
}

export interface PeerSessionSink {
  sendEvent<Op extends BrokerEvtOp>(op: Op, body: BrokerEvtBody<Op>): boolean
  sendBinary(frame: Uint8Array): void
  bufferedAmount(): number
}

export interface PeerSessionOptions {
  peerDeviceId: string
  negotiated: readonly BrokerFeature[]
  sink: PeerSessionSink
  /** 可选：配置更新回调（通常只有控制面/主会话触发）。 */
  onConfigUpdate?: (rev: number, params: { heartbeatIntervalMs?: number; onlineTimeoutMs?: number; maxWsBufferedBytes?: number }) => void
}

export interface DeviceRuntimeDeps {
  deviceId: string
  home: string
  toolsEnv: NodeJS.ProcessEnv
  timeouts: ClientTimeouts
  logger: Logger
  chatSupported: boolean
  tmux: TmuxManager
  git: GitManager
  chat: ChatManager | null
  scm: ScmManager | null
  taskMonitor: TaskMonitor | null
  deliveryAutopilot?: DeliveryAutopilot | null
  engines: EngineManager | null
  systemEngines: SystemEngineProbe | null
  engineLogin?: EngineLoginManager | null
  agentConfig: AgentConfigManager | null
  updater: Updater | null
  projects: LocalProjectsStore | null
  localUsage: LocalUsageStore | null
  webController?: WebConfigController | null
  tailnetPolicy?: BrokerTailnetPolicyService | null
  workspace?: WorkspaceRuntime | null
}

/**
 * 连接级隔离会话（PeerSession）：
 * 每个入站 mTLS Peer、本地 Web 进程内直连、或过渡期旧 Hub 连接各自拥有独立的
 * TerminalManager、ExecManager、FsManager 与 chat 订阅映射。
 * 断开任一 Peer 连接仅清理该会话资源，绝不误杀其他 Peer 的终端/exec/watch。
 */
export class PeerSession {
  readonly sessionId: string
  readonly peerDeviceId: string
  readonly negotiated: readonly BrokerFeature[]
  readonly terminal: TerminalManager
  readonly exec: ExecManager
  readonly fs: FsManager

  private readonly featureSet: ReadonlySet<BrokerFeature>
  private readonly sink: PeerSessionSink
  private readonly runtime: DeviceRuntime
  private readonly onConfigUpdate?: PeerSessionOptions['onConfigUpdate']
  private readonly chatIds = new Set<string>()
  private readonly chatSubscriptionIds = new Map<string, Set<string>>()
  private closed = false

  constructor(runtime: DeviceRuntime, options: PeerSessionOptions) {
    this.sessionId = randomUUID()
    this.runtime = runtime
    this.peerDeviceId = options.peerDeviceId
    this.negotiated = [...options.negotiated]
    this.featureSet = new Set(options.negotiated)
    this.sink = options.sink
    this.onConfigUpdate = options.onConfigUpdate

    this.exec = createExecManager({
      send: {
        output: body => this.sink.sendEvent('exec.output', body),
        exit: body => this.sink.sendEvent('exec.exit', body),
      },
      maxOutputBytes: runtime.deps.timeouts.maxExecOutputBytes,
      killGraceMs: runtime.deps.timeouts.execKillGraceMs,
      defaultTimeoutMs: runtime.deps.timeouts.execDefaultTimeoutMs,
      logger: runtime.deps.logger,
    })

    this.terminal = createTerminalManager({
      tmux: runtime.deps.tmux,
      sink: {
        sendBinary: frame => this.sink.sendBinary(frame),
        sendClosed: body => this.sink.sendEvent('term.closed', body),
        bufferedAmount: () => this.sink.bufferedAmount(),
      },
      maxBufferedBytes: runtime.deps.timeouts.maxWsBufferedBytes,
      pollIntervalMs: runtime.deps.timeouts.ptyBackpressurePollMs,
      logger: runtime.deps.logger,
    })

    this.fs = createFsManager({
      home: runtime.deps.home,
      send: body => this.sink.sendEvent('fs.changed', body),
      logger: runtime.deps.logger,
    })
  }

  get isClosed(): boolean {
    return this.closed
  }

  hasFeature(feature: BrokerFeature): boolean {
    return this.featureSet.has(feature)
  }

  get chatCapable(): boolean {
    return this.runtime.deps.chat !== null && this.hasFeature('chat.v2')
  }

  writeTerminal(channelId: number, payload: Uint8Array): boolean {
    if (this.closed) return false
    return this.terminal.write(channelId, payload)
  }

  ownsChat(chatId: string): boolean {
    return this.chatIds.has(chatId)
  }

  ownsSubscriptionId(subscriptionId: string): boolean {
    for (const ids of this.chatSubscriptionIds.values()) {
      if (ids.has(subscriptionId)) return true
    }
    return false
  }

  sendEvent<Op extends BrokerEvtOp>(op: Op, body: BrokerEvtBody<Op>): boolean {
    if (this.closed) return false
    return this.sink.sendEvent(op, body)
  }

  async dispatch(frame: BrokerRequestFrame): Promise<unknown> {
    if (this.closed) {
      throw new BrokerRequestError('BROKER_DISCONNECTED', 'peer session is closed')
    }

    // mesh.v1 专属 RPC：本地项目、本地用量查询、本地 Web 开关、Tailnet 能力化策略管理。
    if (
      frame.op === 'projects.list' ||
      frame.op === 'projects.add' ||
      frame.op === 'projects.remove' ||
      frame.op === 'usage.query' ||
      frame.op === 'node.webConfig.get' ||
      frame.op === 'node.webConfig.set' ||
      frame.op === 'tailnet.policy.get' ||
      frame.op === 'tailnet.policy.validate' ||
      frame.op === 'tailnet.policy.publish' ||
      frame.op === 'tailnet.policy.rollback' ||
      frame.op === 'tailnet.policy.simulate' ||
      frame.op === 'broker.directUpdate'
    ) {
      if (!hasMeshV1(this.negotiated)) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires mesh.v1`)
      }
      return this.dispatchMeshOp(frame)
    }

    const result = await dispatchBrokerRequest(frame, {
      home: this.runtime.deps.home,
      toolsEnv: this.runtime.deps.toolsEnv,
      logger: this.runtime.deps.logger,
      negotiated: this.negotiated,
      chatCapable: this.chatCapable,
      exec: this.exec,
      tmux: this.runtime.deps.tmux,
      terminal: this.terminal,
      fs: this.fs,
      git: this.runtime.deps.git,
      updater: this.runtime.deps.updater,
      chat: this.runtime.deps.chat,
      scm: this.runtime.deps.scm,
      taskMonitor: this.runtime.deps.taskMonitor,
      ...(this.runtime.deps.deliveryAutopilot !== undefined
        ? { deliveryAutopilot: this.runtime.deps.deliveryAutopilot }
        : {}),
      systemEngines: this.runtime.deps.systemEngines,
      ...(this.runtime.deps.engineLogin !== undefined
        ? { engineLogin: this.runtime.deps.engineLogin }
        : {}),
      hasFeature: feature => this.hasFeature(feature),
      requireFeature: feature => {
        if (!this.hasFeature(feature)) {
          throw new BrokerRequestError(
            'BAD_REQUEST',
            `op requires negotiated feature ${feature}`,
          )
        }
      },
      requireEngines: () => {
        if (this.runtime.deps.engines === null) {
          throw new BrokerRequestError('INTERNAL', 'engine management requires a broker root')
        }
        return this.runtime.deps.engines
      },
      requireAgentConfig: () => {
        if (this.runtime.deps.agentConfig === null) {
          throw new BrokerRequestError('INTERNAL', 'agent config requires a broker root')
        }
        return this.runtime.deps.agentConfig
      },
      resolveCwd: cwd => resolveSessionCwd(cwd, this.runtime.deps.home),
      applyConfigUpdate: (rev, params) => {
        if (params.maxWsBufferedBytes !== undefined) {
          this.terminal.setMaxBufferedBytes(params.maxWsBufferedBytes)
        }
        this.onConfigUpdate?.(rev, params)
        this.sink.sendEvent('config.applied', { rev })
      },
      sendEvent: (op, body) => this.sink.sendEvent(op, body),
    })

    if (frame.op === 'chat.subscribe') {
      const chatId = frame.body.chatId
      const subId = (result as { subscriptionId?: string }).subscriptionId
      this.chatIds.add(chatId)
      if (subId !== undefined) {
        let ids = this.chatSubscriptionIds.get(chatId)
        if (ids === undefined) {
          ids = new Set()
          this.chatSubscriptionIds.set(chatId, ids)
        }
        ids.add(subId)
      }
    } else if (frame.op === 'chat.unsubscribe') {
      const chatId = frame.body.chatId
      this.chatIds.delete(chatId)
      this.chatSubscriptionIds.delete(chatId)
    }

    return result
  }

  private async dispatchMeshOp(frame: BrokerRequestFrame): Promise<unknown> {
    switch (frame.op) {
      case 'projects.list': {
        const projects = this.runtime.deps.projects?.list() ?? []
        return { projects }
      }
      case 'projects.add': {
        if (this.runtime.deps.projects === null) {
          throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'local projects store unavailable')
        }
        const { project } = this.runtime.deps.projects.add(frame.body.path)
        return { project }
      }
      case 'projects.remove': {
        if (this.runtime.deps.projects === null) {
          throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'local projects store unavailable')
        }
        this.runtime.deps.projects.remove(frame.body.path)
        return {}
      }
      case 'usage.query': {
        const records =
          this.runtime.deps.localUsage === null
            ? []
            : await this.runtime.deps.localUsage.query(frame.body.sinceMs)
        return { records }
      }
      case 'node.webConfig.get': {
        const ctrl = this.runtime.deps.webController
        if (ctrl === null || ctrl === undefined) {
          throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'local web controller unavailable')
        }
        return ctrl.getConfig()
      }
      case 'node.webConfig.set': {
        const ctrl = this.runtime.deps.webController
        if (ctrl === null || ctrl === undefined) {
          throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'local web controller unavailable')
        }
        return ctrl.setConfig(frame.body)
      }
      case 'tailnet.policy.get': {
        const svc = this.runtime.deps.tailnetPolicy
        if (svc === null || svc === undefined) {
          throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'tailnet-admin capability unavailable on this node')
        }
        return svc.getState()
      }
      case 'tailnet.policy.validate': {
        const svc = this.runtime.deps.tailnetPolicy
        if (svc === null || svc === undefined) {
          throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'tailnet-admin capability unavailable on this node')
        }
        return svc.validate(frame.body.model)
      }
      case 'tailnet.policy.publish': {
        const svc = this.runtime.deps.tailnetPolicy
        if (svc === null || svc === undefined) {
          throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'tailnet-admin capability unavailable on this node')
        }
        return svc.publish(frame.body, this.peerDeviceId)
      }
      case 'tailnet.policy.rollback': {
        const svc = this.runtime.deps.tailnetPolicy
        if (svc === null || svc === undefined) {
          throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'tailnet-admin capability unavailable on this node')
        }
        return svc.rollback(frame.body, this.peerDeviceId)
      }
      case 'tailnet.policy.simulate': {
        const svc = this.runtime.deps.tailnetPolicy
        if (svc === null || svc === undefined) {
          throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'tailnet-admin capability unavailable on this node')
        }
        return svc.simulate(frame.body)
      }
      case 'broker.directUpdate': {
        const ws = this.runtime.deps.workspace
        if (ws !== null && ws !== undefined && !ws.isTrustedRole(this.peerDeviceId)) {
          throw new BrokerRequestError(
            'UNAUTHORIZED',
            `设备 ${this.peerDeviceId} 非管理角色，无权触发节点直连更新`,
          )
        }
        if (this.runtime.deps.updater === null) {
          throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'broker updater is unavailable')
        }
        try {
          this.runtime.deps.updater.startDirect(frame.body)
        } catch (error) {
          if (error instanceof UpdateInProgressError) {
            throw new BrokerRequestError('CONFLICT', error.message)
          }
          if (error instanceof UpdateInvalidError) {
            throw new BrokerRequestError('BAD_REQUEST', error.message)
          }
          throw error
        }
        return {}
      }
      default:
        throw new BrokerRequestError('BAD_REQUEST', `unsupported mesh op: ${frame.op}`)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.runtime.unregisterSession(this)
    this.chatIds.clear()
    this.chatSubscriptionIds.clear()
    this.exec.killAll('broker_offline')
    this.terminal.closeAll('broker_offline')
    await this.fs.reset().catch(() => {
      // 忽略清理异常。
    })
  }
}

/**
 * 设备级单例运行时（DeviceRuntime）：
 * 管理跨 Peer 会话共享的能力模块，并负责将设备级事件扇出给各个活跃 PeerSession。
 */
export class DeviceRuntime {
  readonly deps: DeviceRuntimeDeps
  private readonly sessions = new Set<PeerSession>()
  private readonly summaryTracker = new ChatSummaryChangeTracker()

  constructor(deps: DeviceRuntimeDeps) {
    this.deps = deps
  }

  setWebController(controller: WebConfigController | null): void {
    this.deps.webController = controller
  }

  setTailnetPolicy(service: BrokerTailnetPolicyService | null): void {
    this.deps.tailnetPolicy = service
  }

  createSession(options: PeerSessionOptions): PeerSession {
    const session = new PeerSession(this, options)
    this.sessions.add(session)
    return session
  }

  unregisterSession(session: PeerSession): void {
    this.sessions.delete(session)
  }

  getActiveSessions(): readonly PeerSession[] {
    return [...this.sessions]
  }

  /**
   * 扇出 chat.event：
   * - 定向回放帧只发给拥有该 subscriptionId 的会话；
   * - 实时帧发给订阅该 chatId 的会话；若该实时事件会影响 ChatSummary（turn_state / 审批 / 问题卡 /
   *   模式 / 子 Agent 与后台任务），也同步发给其余 chat.v2 会话，以驱动远端 MeshUiHub 实时刷新侧栏状态。
   */
  fanoutChatEvent(body: BrokerEvtBody<'chat.event'>): boolean {
    const summaryChanged =
      body.subscriptionId === undefined
        ? this.summaryTracker.observe(body.chatId, body.event)
        : false
    let delivered = false
    for (const session of this.sessions) {
      if (session.isClosed || !session.hasFeature('chat.v2')) continue
      if (body.subscriptionId !== undefined) {
        if (!session.ownsSubscriptionId(body.subscriptionId)) continue
      } else if (!summaryChanged && !session.ownsChat(body.chatId)) {
        continue
      }
      let projected = session.hasFeature('chat.v3') ? body : projectChatEventBodyToV2(body)
      if (session.hasFeature('chat.v3') && !hasChatLazyV1(session.negotiated)) {
        projected = {
          ...projected,
          event: projectChatEventWithoutLazy(projected.seq, projected.event),
        }
      }
      const finalBody = session.hasFeature('chat.images.v1')
        ? projected
        : { ...projected, event: downgradeChatEventImages(projected.event) }
      if (session.sendEvent('chat.event', finalBody)) delivered = true
    }
    return delivered
  }

  fanoutTaskSetupProgress(body: BrokerEvtBody<'task.setupProgress'>): boolean {
    let delivered = false
    for (const session of this.sessions) {
      if (session.isClosed || !hasTasksV1(session.negotiated)) continue
      if (session.sendEvent('task.setupProgress', body)) delivered = true
    }
    return delivered
  }

  fanoutTaskRemoteStatus(body: BrokerEvtBody<'task.remoteStatus'>): boolean {
    let delivered = false
    for (const session of this.sessions) {
      if (session.isClosed || !hasScmV1(session.negotiated)) continue
      if (session.sendEvent('task.remoteStatus', body)) delivered = true
    }
    return delivered
  }

  fanoutEnginesStatus(engines: EngineStatusMap): void {
    for (const session of this.sessions) {
      if (session.isClosed || !session.hasFeature('engines.v1')) continue
      session.sendEvent('engines.status', {
        engines: projectEnginesForNegotiated(session.negotiated, engines),
      })
    }
  }

  fanoutProjectsChanged(projects: PeerProjectItem[]): void {
    for (const session of this.sessions) {
      if (session.isClosed || !hasMeshV1(session.negotiated)) continue
      session.sendEvent('projects.changed', { projects })
    }
  }

  fanoutUpdateProgress(body: BrokerEvtBody<'update.progress'>): boolean {
    let delivered = false
    for (const session of this.sessions) {
      if (session.isClosed || !hasMeshV1(session.negotiated)) continue
      if (session.sendEvent('update.progress', body)) delivered = true
    }
    return delivered
  }

  fanoutUpdateFailed(body: BrokerEvtBody<'update.failed'>): boolean {
    let delivered = false
    for (const session of this.sessions) {
      if (session.isClosed || !hasMeshV1(session.negotiated)) continue
      if (session.sendEvent('update.failed', body)) delivered = true
    }
    return delivered
  }

  /** 是否存在任意协商了某特性的活跃会话（供 ChatManager 等设备级能力门控）。 */
  anySessionHas(predicate: (features: readonly BrokerFeature[]) => boolean): boolean {
    for (const session of this.sessions) {
      if (!session.isClosed && predicate(session.negotiated)) return true
    }
    return false
  }

  /** 聚合全部活跃会话的 exec 计数，供 Updater drain 使用。 */
  totalActiveExecs(): number {
    let total = 0
    for (const session of this.sessions) total += session.exec.activeCount()
    return total
  }

  killAllSessionExecs(reason: 'broker_offline' | 'killed' | 'timeout' | 'exited' | 'error'): void {
    for (const session of this.sessions) session.exec.killAll(reason)
  }

  closeAllSessionTerminals(
    reason: 'broker_offline' | 'broker_updating' | 'client_closed' | 'slow_consumer' | 'session_gone' | 'error',
    options?: { notify?: boolean },
  ): void {
    for (const session of this.sessions) session.terminal.closeAll(reason, options)
  }

  /** 检查是否有任意活跃会话支持 engines.v2。 */
  hasAnyEnginesV2(): boolean {
    return this.anySessionHas(hasEnginesV2)
  }

  async closeAllSessions(): Promise<void> {
    await Promise.all([...this.sessions].map(session => session.close()))
  }
}
