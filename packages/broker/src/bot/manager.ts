import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  hostBotIdForDevice, isTargetAllowedForBot, scenarioFlowUpsertInputSchema,
  type BotDefinition, type BotRpcAction, type BrokerEvtBody, type EngineName,
  type HostAgentRemoteTaskCreateResponse, type HostAgentStreamEvent, type HostAgentSummary,
  type TaskIntent, type TaskRecyclePolicy, type TaskRemoteStatus, type TaskTriggerOrigin,
} from '@starhive/protocol'

import { patchChatMeta, readChatMeta } from '../chat/log.js'
import type { TaskStalledNotice } from '../chat/managerParts/types.js'
import type { ScenarioFlowEngine } from '../flow/engine.js'
import type { ScenarioFlowStore } from '../flow/store.js'
import type { HostAgentDrainOptions, HostAgentManager } from '../hostAgent/manager.js'
import type { HostRemotePeerPool } from '../hostAgent/remoteCluster.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE, hostDirNameForId } from '../hostAgent/storeHelpers.js'
import type { HostTaskBridge } from '../hostAgent/taskBridge.js'
import { findHostedBotIdsWithPendingRecycles } from '../hostAgent/taskAutoRecycle.js'
import type { HostBotCollaborationBridge } from '../hostAgent/toolsShared.js'
import { notifyTriggersFromRemoteStatus } from '../hostAgent/triggerWiring.js'
import { HierarchicalMemoryStore } from '../memory/index.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { BotTelemetryRpcHandler } from '../telemetry/botTelemetryRpc.js'
import type { TelemetryClusterAggregator } from '../telemetry/clusterAggregator.js'
import {
  createBotCollaborationBridge,
  handleIncomingBotDelegation,
  handleIncomingBotDelegationCallback,
  type BotDelegationCallerPeer,
  type BotDelegationDeps,
} from './delegation.js'
import type { BotIdeaRpcHandler } from './ideaRpc.js'
import type { WorkspaceBotRegistryService } from './registry.js'
import type { BotUiRpcHandler } from './uiRpc.js'
import type { BotUiWatcher } from './uiWatcher.js'
import { safeBotDirName } from './uiWorkspace.js'

export interface BotInstanceMeta {
  botId: string
  lastSeq: number
  lastInteractionAt: number
  updatedAt: number
}

export interface BotDispatchTaskInput {
  botId: string
  targetDeviceId: string
  projectPath: string
  title: string
  prompt: string
  engine?: EngineName
  model?: string
  branch?: string
  baseRef?: string
  workspaceMode?: 'auto' | 'worktree' | 'inplace' | 'copy'
  allowSharedInplace?: boolean
  idempotencyKey?: string
  flowRunId?: string
  deliveryOverride?: import('@starhive/protocol').TaskDeliveryOverride
  triggerOrigin?: TaskTriggerOrigin
  /** 巡检类 Flow 任务完成后交由 TaskAutoRecycler 自动安全回收。 */
  autoRecycleWorktree?: boolean; cronActionMode?: 'plan' | 'report_only' | 'task'; taskIntent?: TaskIntent; recyclePolicy?: TaskRecyclePolicy
}

export interface BotManagerDeps {
  brokerRoot: string
  selfDeviceId: string
  hostname: string
  registry: WorkspaceBotRegistryService
  getLocalTaskBridge: () => HostTaskBridge | null
  getPeerPool: () => HostRemotePeerPool | null
  /** 本机单机内置 Host Bot 复用的 HostAgentManager。 */
  getDeviceHostAgent?: () => HostAgentManager | null
  /** 为承载在本节点的 `starhive` / `scenario` Bot 创建隔离的 HostAgentManager 实例。 */
  createBotHostAgent?: (
    bot: BotDefinition,
    stateDir: string,
    publishBotEvent: (event: HostAgentStreamEvent) => boolean,
  ) => HostAgentManager
  /** 广播托管 Bot 的实时事件（同时推送给本地 UI Hub 与已连接管理端 Peer）。 */
  publishBotEvent?: (botId: string, event: HostAgentStreamEvent) => boolean
  flowStore?: ScenarioFlowStore
  flowEngine?: ScenarioFlowEngine
  uiRpc?: BotUiRpcHandler
  uiWatcher?: BotUiWatcher
  ideaRpc?: BotIdeaRpcHandler
  now?: () => Date
}

/**
 * 单宿主节点上的独立 Bot 本地持久化存储（`<brokerRoot>/state/bots/<botDir>/`）。
 */
export class BotInstanceStore {
  private readonly baseDir: string

  constructor(brokerRoot: string) {
    this.baseDir = join(brokerRoot, 'state', 'bots')
  }

  dirFor(botId: string): string {
    return join(this.baseDir, safeBotDirName(botId))
  }

  ensureMeta(botId: string, nowMs = Date.now()): BotInstanceMeta {
    const dir = this.dirFor(botId)
    const metaPath = join(dir, 'meta.json')
    if (existsSync(metaPath)) {
      try {
        const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<BotInstanceMeta>
        if (typeof parsed.botId === 'string' && typeof parsed.lastSeq === 'number') {
          return {
            botId: parsed.botId,
            lastSeq: parsed.lastSeq,
            lastInteractionAt: parsed.lastInteractionAt ?? nowMs,
            updatedAt: parsed.updatedAt ?? nowMs,
          }
        }
      } catch {
        // fallback to recreate
      }
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const initial: BotInstanceMeta = {
      botId,
      lastSeq: 0,
      lastInteractionAt: nowMs,
      updatedAt: nowMs,
    }
    atomicWriteJsonSync(metaPath, initial)
    return initial
  }

  touchInteraction(botId: string, nowMs = Date.now()): BotInstanceMeta {
    const current = this.ensureMeta(botId, nowMs)
    const next: BotInstanceMeta = {
      ...current,
      lastSeq: current.lastSeq + 1,
      lastInteractionAt: nowMs,
      updatedAt: nowMs,
    }
    atomicWriteJsonSync(join(this.dirFor(botId), 'meta.json'), next)
    return next
  }
}

const INPLACE_CONFLICT_RE = /INPLACE_LOCKED:([^:]+):(.+)$/

/**
 * 多实例统一 Bot 管理器（承载本节点作为宿主的全部 `starhive` / `scenario` / `host` Bot）：
 * - 每个 Broker 仅加载并运行 `bot.hostDeviceId === selfDeviceId` 的活跃 Bot；
 * - 统一执行领地范围预检（`isTargetInBotScope`），并向本机或远端 Peer 透传 `callerBotId` / `callerBotName`；
 * - 发生重叠领地 `inplace` 写锁冲突时，自动解析占用方 Task 的 `orchestrator.botName` 便于排障与协作提示。
 */
export class BotManager {
  readonly store: BotInstanceStore
  readonly memoryStore: HierarchicalMemoryStore
  private readonly now: () => Date
  private readonly runtimes = new Map<string, HostAgentManager>()
  private flowStore: ScenarioFlowStore | undefined
  private flowEngine: ScenarioFlowEngine | undefined
  private flowPollers: Array<{ stop: () => void }> = []
  private uiRpc: BotUiRpcHandler | undefined
  private uiWatcher: BotUiWatcher | undefined
  private ideaRpc: BotIdeaRpcHandler | undefined
  private telemetryRpc: BotTelemetryRpcHandler | undefined
  private telemetryAggregator: TelemetryClusterAggregator | undefined
  private drainingReason: 'broker_updating' | 'broker_restarting' | null = null

  constructor(private readonly deps: BotManagerDeps) {
    this.store = new BotInstanceStore(deps.brokerRoot)
    this.now = deps.now ?? (() => new Date())
    this.memoryStore = new HierarchicalMemoryStore(deps.brokerRoot, { now: this.now })
    this.flowStore = deps.flowStore
    this.flowEngine = deps.flowEngine
    this.uiRpc = deps.uiRpc
    this.uiWatcher = deps.uiWatcher
    this.ideaRpc = deps.ideaRpc
  }

  attachFlowRuntime(
    flowStore: ScenarioFlowStore,
    flowEngine: ScenarioFlowEngine,
    pollers: Array<{ stop: () => void }> = [],
  ): void {
    this.flowStore = flowStore
    this.flowEngine = flowEngine
    this.flowPollers = pollers
  }

  attachUiRuntime(uiRpc: BotUiRpcHandler, uiWatcher?: BotUiWatcher): void {
    this.uiRpc = uiRpc
    this.uiWatcher = uiWatcher
  }

  attachIdeaRuntime(ideaRpc: BotIdeaRpcHandler): void {
    this.ideaRpc = ideaRpc
  }

  attachTelemetryRuntime(telemetryRpc: BotTelemetryRpcHandler, telemetryAggregator?: TelemetryClusterAggregator): void {
    this.telemetryRpc = telemetryRpc
    this.telemetryAggregator = telemetryAggregator
  }

  private delegationDeps(): BotDelegationDeps {
    return {
      brokerRoot: this.deps.brokerRoot,
      selfDeviceId: this.deps.selfDeviceId,
      registry: this.deps.registry,
      getPeerPool: this.deps.getPeerPool,
      getOrCreateRuntime: id => this.getOrCreateRuntime(id),
      touchInteraction: (id, nowMs) => this.store.touchInteraction(id, nowMs),
      now: this.now,
    }
  }

  /** 构建供 Host Agent 与 Scenario Bot 共用的集群 Bot 查询与跨 Bot 需求转发桥接。 */
  getCollaborationBridge(): HostBotCollaborationBridge {
    return createBotCollaborationBridge(this.delegationDeps())
  }

  /** 获取或懒创建指定 Bot 的隔离 HostAgentManager 运行时。 */
  getOrCreateRuntime(botId: string): HostAgentManager {
    const bot = this.requireHostedBot(botId)
    if (bot.id === hostBotIdForDevice(this.deps.selfDeviceId)) {
      const deviceHost = this.deps.getDeviceHostAgent?.() ?? null
      if (deviceHost === null) {
        throw new BrokerRequestError('INTERNAL', 'local hostAgent runtime is not ready')
      }
      return deviceHost
    }
    const existing = this.runtimes.get(bot.id)
    if (existing !== undefined) return existing
    if (this.deps.createBotHostAgent === undefined) {
      throw new BrokerRequestError('INTERNAL', `bot runtime factory is not configured for ${bot.id}`)
    }
    const stateDir = this.store.dirFor(bot.id)
    const runtime = this.deps.createBotHostAgent(bot, stateDir, event => {
      const normalized =
        event.type === 'summary_updated'
          ? { ...event, summary: { ...event.summary, hostId: bot.id, title: bot.name } }
          : event
      return this.deps.publishBotEvent?.(bot.id, normalized) ?? false
    })
    // 若本地分层记忆尚为空但 NS2 有迁移记忆快照（v1/v2），自动预热到 state/memory/bots/<botId>/
    const snap = this.deps.registry.readMemorySnapshot(bot.id)
    if (snap !== undefined) {
      this.memoryStore.importBotMemorySnapshot(bot.id, snap)
    }
    this.runtimes.set(bot.id, runtime)
    if (this.drainingReason !== null) runtime.beginDrain?.(this.drainingReason)
    else runtime.start?.()
    return runtime
  }

  /** 卸载并停止指定 Bot 的缓存运行时（Bot 被归档或迁移出本机时调用）。 */
  evictRuntime(botId: string): void {
    const rt = this.runtimes.get(botId)
    if (rt === undefined) return
    this.runtimes.delete(botId)
    rt.stop()
  }

  /** 按 NS2 最新注册表对账，清理已归档或已迁移出本机的 Bot 运行时。 */
  reconcileRuntimes(): void {
    const activeIds = new Set(this.listHostedBots().map(b => b.id))
    for (const botId of [...this.runtimes.keys()]) {
      if (!activeIds.has(botId)) this.evictRuntime(botId)
    }
  }

  /** 将已活跃与存在持久化远端追踪表的托管 Bot 挂载到 PeerPool，确保重启后远端回调精准回流。 */
  attachRemotePool(): void {
    this.telemetryAggregator?.attachPeerPool()
    for (const rt of this.runtimes.values()) rt.attachRemotePool()
    if (this.deps.createBotHostAgent === undefined) return
    const selfHostBotId = hostBotIdForDevice(this.deps.selfDeviceId)
    for (const bot of this.listHostedBots()) {
      if (bot.id === selfHostBotId) continue
      if (!existsSync(join(this.store.dirFor(bot.id), 'tracked-remote-tasks.json'))) continue
      try {
        this.getOrCreateRuntime(bot.id).attachRemotePool()
      } catch {
        // 单个 Bot 初始化失败时跳过，不阻塞其余 Bot 挂载
      }
    }
  }

  /** 解析本地任务事件的目标运行时：归属本机活跃 Scenario/Starhive Bot 时路由至该 Bot，否则兜底设备级 Host Agent。 */
  private async resolveLocalEventContext(chatId: string): Promise<{ target: HostAgentManager | null; projectPath: string | undefined }> {
    const meta = await readChatMeta(this.deps.brokerRoot, chatId).catch(() => null)
    const botId = meta?.orchestrator?.botId?.trim()
    if (botId !== undefined && botId.length > 0 && botId !== hostBotIdForDevice(this.deps.selfDeviceId)) {
      const bot = this.deps.registry.getBot(botId)
      if (bot !== undefined && bot.archived !== true && bot.hostDeviceId === this.deps.selfDeviceId) {
        try { return { target: this.getOrCreateRuntime(bot.id), projectPath: meta?.projectPath } } catch { /* fallback */ }
      }
    }
    return { target: this.deps.getDeviceHostAgent?.() ?? null, projectPath: meta?.projectPath }
  }

  /** 路由本地 Task 实时流事件到发起方 Bot（或兜底设备级 Host Agent）。 */
  async onChatEvent(body: BrokerEvtBody<'chat.event'>): Promise<void> {
    if (body.subscriptionId !== undefined) return
    const evType = body.event.type
    if (evType === 'text_delta' || evType === 'reasoning_delta' || evType === 'usage' || evType === 'tool_output') return
    const { target, projectPath } = await this.resolveLocalEventContext(body.chatId)
    target?.onChatEvent(body)
    const isTurnDone = evType === 'turn_state' && (body.event.state === 'idle' || body.event.state === 'interrupted')
    if (isTurnDone && projectPath !== undefined && this.uiWatcher !== undefined) {
      const uiBotId = this.uiWatcher.resolveBotIdByWorkspacePath(projectPath)
      if (uiBotId !== null) void this.uiWatcher.reconcileBotWorkspace(uiBotId).catch(() => undefined)
    }
    const deviceHost = this.deps.getDeviceHostAgent?.() ?? null
    if (deviceHost !== null && target !== deviceHost) {
      const mapped =
        evType === 'error' ? ('error' as const)
          : evType === 'question_req' || evType === 'approval_req' ? ('decision_needed' as const)
            : isTurnDone ? ('completed' as const) : null
      if (mapped !== null) void deviceHost.triggers.onTaskSignal({ chatId: body.chatId, event: mapped }).catch(() => undefined)
    }
  }

  /** 路由本地 Task PR/CI/Delivery 远端状态变化到发起方 Bot（或兜底设备级 Host Agent）。 */
  async onTaskRemoteStatus(chatId: string, status: TaskRemoteStatus): Promise<void> {
    const { target } = await this.resolveLocalEventContext(chatId)
    target?.onTaskRemoteStatus(chatId, status)
    const deviceHost = this.deps.getDeviceHostAgent?.() ?? null
    if (deviceHost !== null && target !== deviceHost) {
      notifyTriggersFromRemoteStatus(deviceHost.triggers, chatId, status)
      if (status.delivery?.phase === 'paused') {
        void deviceHost.triggers.onTaskSignal({ chatId, event: 'delivery_paused' }).catch(() => undefined)
      } else if (status.pr?.state === 'open' && status.ci?.state === 'failed') {
        void deviceHost.triggers.onTaskSignal({ chatId, event: 'ci_failed' }).catch(() => undefined)
      }
    }
  }
  async onTaskArchived(chatId: string): Promise<void> { const { target: t } = await this.resolveLocalEventContext(chatId); t?.onTaskArchived(chatId); const d = this.deps.getDeviceHostAgent?.() ?? null; if (d !== null && t !== d) d.onTaskArchived(chatId) }
  async onTaskStalled(notice: TaskStalledNotice): Promise<void> { const { target: t } = await this.resolveLocalEventContext(notice.chatId); t?.onTaskStalled(notice) }
  async onTaskCopyApplied(chatId: string): Promise<void> { const { target: t } = await this.resolveLocalEventContext(chatId); t?.onTaskCopyApplied(chatId); const d = this.deps.getDeviceHostAgent?.() ?? null; if (d !== null && t !== d) d.onTaskCopyApplied(chatId) }
  getTaskAutoRecycleAt(chatId: string): string | undefined { for (const rt of this.runtimes.values()) { const at = rt.getTaskAutoRecycleAt(chatId); if (at !== undefined) return at }; return this.deps.getDeviceHostAgent?.()?.getTaskAutoRecycleAt(chatId) }
  async onTaskRecyclePolicyChanged(chatId: string, policy: TaskRecyclePolicy): Promise<void> { const { target: t } = await this.resolveLocalEventContext(chatId); t?.onTaskRecyclePolicyChanged(chatId, policy); const d = this.deps.getDeviceHostAgent?.() ?? null; if (d !== null && t !== d) d.onTaskRecyclePolicyChanged(chatId, policy) }

  /** 执行发往指定托管 Bot 的控制面 RPC（复刻并隔离 HostAgentManager 全套能力）。 */
  async dispatchBotRpc(
    botId: string,
    action: BotRpcAction,
    payload: Record<string, unknown> = {},
    callerPeer?: BotDelegationCallerPeer,
  ): Promise<unknown> {
    const bot = this.requireHostedBot(botId)
    if (action.startsWith('ui.')) {
      if (this.uiRpc === undefined) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'Bot UI workspace service is not initialized')
      }
      return this.uiRpc.dispatch(bot, action, payload)
    }
    if (action.startsWith('ideas.')) {
      if (this.ideaRpc === undefined) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'Bot Idea service is not initialized')
      }
      return this.ideaRpc.dispatch(bot, action, payload)
    }
    if (action.startsWith('telemetry.')) {
      if (this.telemetryRpc === undefined) throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'Bot Telemetry service is not initialized')
      return this.telemetryRpc.dispatch(bot, action, payload)
    }
    if (action.startsWith('flow.')) {
      return this.dispatchFlowRpc(bot, action, payload)
    }
    if (action === 'delegate') {
      return handleIncomingBotDelegation(this.delegationDeps(), bot, payload, undefined, callerPeer)
    }
    if (action === 'delegationCallback') {
      return handleIncomingBotDelegationCallback(this.delegationDeps(), bot, payload, callerPeer)
    }
    const runtime = this.getOrCreateRuntime(bot.id)
    const body = { scope: DEVICE_HOST_SCOPE, ...payload }
    const rawResult = await runtime.dispatch(`hostAgent.${action}`, body)
    if (action === 'send') {
      this.store.touchInteraction(bot.id, this.now().getTime())
    }
    if (action === 'configure' && typeof payload.memory === 'string' && this.deps.registry.canWrite()) {
      const bundle = this.memoryStore.exportBotMemoryBundleV2(bot.id)
      await this.deps.registry.writeMemorySnapshot(bot.id, bundle).catch(() => undefined)
    }
    return this.normalizeBotRpcResult(bot, rawResult)
  }

  /** 将隔离 HostAgentManager 返回的 `device:self` 标识归一化为当前 Bot 的 `bot.id` / `bot.name`。 */
  private normalizeBotRpcResult(bot: BotDefinition, result: unknown): unknown {
    if (result === null || typeof result !== 'object' || Array.isArray(result)) return result
    const record = result as Record<string, unknown>
    let patched: Record<string, unknown> | null = null
    if (typeof record.hostId === 'string' && record.hostId !== bot.id) {
      patched = { ...record, hostId: bot.id }
    }
    const rawSummary = record.summary
    if (
      rawSummary !== null &&
      typeof rawSummary === 'object' &&
      !Array.isArray(rawSummary) &&
      typeof (rawSummary as Record<string, unknown>).hostId === 'string'
    ) {
      const summary = rawSummary as Record<string, unknown>
      if (summary.hostId !== bot.id || summary.title !== bot.name) {
        patched = {
          ...(patched ?? record),
          summary: { ...summary, hostId: bot.id, title: bot.name },
        }
      }
    }
    return patched ?? result
  }

  private async dispatchFlowRpc(
    bot: BotDefinition,
    action: BotRpcAction,
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    if (this.flowStore === undefined || this.flowEngine === undefined) {
      throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'ScenarioFlow runtime is not initialized')
    }
    if (action === 'flow.list') return { flows: this.flowStore.listFlows(bot.id), recentRuns: this.flowStore.listRecentRuns(bot.id, 30) }
    if (action === 'flow.get') { const f = this.flowStore.getFlow(bot.id, String(payload.flowId ?? '')); if (f === undefined) throw new BrokerRequestError('NOT_FOUND', `未找到 Flow "${String(payload.flowId ?? '')}"`); return { flow: f } }
    if (action === 'flow.runs') {
      const flowId = typeof payload.flowId === 'string' ? payload.flowId : undefined
      const limit = typeof payload.limit === 'number' ? Math.min(100, Math.max(1, payload.limit)) : 30
      return { runs: this.flowStore.listRecentRuns(bot.id, limit, flowId) }
    }
    if (action === 'flow.upsert') return { flow: await this.flowStore.upsertFlow(bot.id, scenarioFlowUpsertInputSchema.parse(payload.flow ?? payload)) }
    if (action === 'flow.toggle') return { flow: await this.flowStore.toggleFlow(bot.id, String(payload.flowId ?? ''), Boolean(payload.enabled)) }
    if (action === 'flow.delete') return { deleted: await this.flowStore.deleteFlow(bot.id, String(payload.flowId ?? '')) }
    if (action === 'flow.runNow') {
      const started = this.flowEngine.startFlowNow(bot.id, String(payload.flowId ?? ''), { forceNotify: true })
      return { run: started.run, accepted: started.accepted }
    }
    throw new BrokerRequestError('BAD_REQUEST', `unsupported flow action: ${action}`)
  }

  /** 汇总当前节点托管的全部活跃 Bot 摘要（供侧栏 IM 倒序排序与未读/徽标展示）。 */
  async listHostedSummaries(): Promise<Record<string, HostAgentSummary>> {
    const summaries: Record<string, HostAgentSummary> = {}
    for (const bot of this.listHostedBots()) {
      try {
        const runtime = this.getOrCreateRuntime(bot.id)
        const agents = await runtime.listAgents()
        const first = agents.agents[0]
        if (first !== undefined) {
          summaries[bot.id] = {
            ...first,
            hostId: bot.id,
            title: bot.name,
          }
        }
      } catch {
        // 单个 Bot 运行时暂不可用时跳过，不阻塞其余 Bot 摘要
      }
    }
    return summaries
  }

  /** 扫描并自动恢复存在断点/待执行队列或待自动回收任务的托管 Bot；供 Broker 启动就绪后调用。 */
  start(): void {
    if (this.deps.createBotHostAgent === undefined) return
    const selfHostBotId = hostBotIdForDevice(this.deps.selfDeviceId)
    const hostedNonHostIds = new Set<string>()
    for (const bot of this.listHostedBots()) {
      if (bot.id === selfHostBotId) continue
      hostedNonHostIds.add(bot.id)
      if (!existsSync(join(this.store.dirFor(bot.id), 'agent', hostDirNameForId(DEVICE_HOST_ID), 'recovery.json'))) continue
      try { this.getOrCreateRuntime(bot.id) } catch { /* 单个 Bot 恢复失败不阻塞其余 Bot */ }
    }
    if (hostedNonHostIds.size > 0) {
      void findHostedBotIdsWithPendingRecycles(this.deps.brokerRoot, hostedNonHostIds).then(botIds => {
        for (const botId of botIds) { try { this.getOrCreateRuntime(botId) } catch { /* ignore */ } }
      }).catch(() => undefined)
    }
  }
  onAgentConfigApplied(): void { for (const rt of this.runtimes.values()) rt.onAgentConfigApplied?.() }
  isBusy(): boolean { for (const rt of this.runtimes.values()) { if (rt.isBusy?.() === true) return true } return false }
  activeTurnCount(): number { let total = 0; for (const rt of this.runtimes.values()) total += rt.activeTurnCount?.() ?? 0; return total }
  beginDrain(reason: 'broker_updating' | 'broker_restarting' = 'broker_restarting'): void { this.drainingReason = reason; this.flowEngine?.stop(reason); this.telemetryAggregator?.stop(); for (const p of this.flowPollers) p.stop(); for (const rt of this.runtimes.values()) rt.beginDrain?.(reason) }
  async drainAndStop(opts: HostAgentDrainOptions): Promise<void> { this.drainingReason = opts.reason; this.flowEngine?.stop(opts.reason); this.telemetryAggregator?.stop(); for (const p of this.flowPollers) p.stop(); this.uiWatcher?.dispose(); await Promise.all([...this.runtimes.values()].map(rt => rt.drainAndStop?.(opts) ?? Promise.resolve())); this.runtimes.clear() }
  /** 关闭并释放所有托管 Bot 的运行时资源。 */
  dispose(): void { this.flowEngine?.stop(this.drainingReason ?? 'manual'); this.telemetryAggregator?.stop(); for (const p of this.flowPollers) p.stop(); this.uiWatcher?.dispose(); for (const rt of this.runtimes.values()) rt.stop(); this.runtimes.clear() }

  /** 列出当前节点作为宿主承载的所有活跃 Bot。 */
  listHostedBots(): BotDefinition[] { return this.deps.registry.listBots({ includeBuiltinHosts: true, includeArchived: false }).filter(bot => bot.hostDeviceId === this.deps.selfDeviceId) }
  /** 列出全集群所有活跃（未归档）Scenario Bot ID 集合，供任务归属聚合过滤复用。 */
  listActiveScenarioBotIds(): ReadonlySet<string> { return new Set(this.deps.registry.listBots({ includeBuiltinHosts: false, includeArchived: false }).filter(b => b.kind === 'scenario').map(b => b.id)) }

  /** 解析并校验某个 Bot 是否由当前节点托管。 */
  requireHostedBot(botId: string): BotDefinition {
    const bot = this.deps.registry.getBot(botId)
    if (bot === undefined || bot.archived === true) {
      throw new BrokerRequestError('NOT_FOUND', `未找到活跃 Bot "${botId}"`)
    }
    if (bot.hostDeviceId !== this.deps.selfDeviceId) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `Bot "${botId}" 宿主为 "${bot.hostDeviceId}"，并非当前节点 "${this.deps.selfDeviceId}"`,
      )
    }
    return bot
  }

  /** 校验指定目标（设备 + 项目路径）是否在指定 Bot 的受限领地范围内。 */
  assertBotTargetAllowed(botId: string, targetDeviceId: string, projectPath?: string): void {
    const bot = this.deps.registry.getBot(botId)
    if (bot === undefined || bot.archived === true) return
    if (bot.scope?.enforceScope !== true) return
    const tags = this.deps.registry.readTagsRecord()
    if (!isTargetAllowedForBot(bot, { deviceId: targetDeviceId, ...(projectPath !== undefined ? { projectPath } : {}) }, tags)) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `权限拒绝：目标 (${targetDeviceId}${projectPath !== undefined ? `:${projectPath}` : ''}) 不在 Bot "${bot.name}" (${bot.id}) 领地范围内`,
      )
    }
  }

  readBotMemory(botId: string): string {
    this.requireHostedBot(botId)
    const localIdx = this.memoryStore.readIndex({ kind: 'bot', botId })
    if (localIdx.length > 0) return localIdx
    const snap = this.deps.registry.readMemorySnapshot(botId)
    if (snap !== undefined && this.memoryStore.importBotMemorySnapshot(botId, snap)) {
      return this.memoryStore.readIndex({ kind: 'bot', botId })
    }
    return ''
  }

  async writeBotMemory(botId: string, content: string): Promise<string> {
    this.requireHostedBot(botId)
    const trimmed = content.trim()
    if (trimmed.length === 0) {
      this.memoryStore.forgetByMatch({ kind: 'bot', botId }, { slug: 'legacy-notes' })
    } else {
      this.memoryStore.upsertTopic(
        { kind: 'bot', botId },
        {
          slug: 'legacy-notes',
          title: 'Bot 长期记忆',
          summary: 'Bot 专属长期规则与偏好',
          origin: 'explicit',
          confidence: 0.95,
          body: trimmed,
        },
      )
    }
    if (this.deps.registry.canWrite()) {
      const bundle = this.memoryStore.exportBotMemoryBundleV2(botId)
      await this.deps.registry.writeMemorySnapshot(botId, bundle)
    }
    return this.memoryStore.readIndex({ kind: 'bot', botId })
  }

  /**
   * 以指定 Bot 身份在其领地内派发任务（支持本机与跨机受控横向派发），
   * 自动注入 `orchestrator.botId` / `orchestrator.botName`，并在 `inplace` 锁冲突时附带占用方 Bot 信息。
   */
  async dispatchTask(input: BotDispatchTaskInput): Promise<HostAgentRemoteTaskCreateResponse> {
    const bot = this.requireHostedBot(input.botId)
    const tags = this.deps.registry.readTagsRecord()
    if (!isTargetAllowedForBot(bot, { deviceId: input.targetDeviceId, projectPath: input.projectPath }, tags)) {
      throw new BrokerRequestError('UNAUTHORIZED', `目标 (${input.targetDeviceId}:${input.projectPath}) 不在 Bot "${bot.name}" (${bot.id}) 领地范围内`)
    }
    this.store.touchInteraction(bot.id, this.now().getTime())
    const common = {
      projectPath: input.projectPath, title: input.title, prompt: input.prompt,
      ...(input.engine !== undefined ? { engine: input.engine } : {}), ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.branch !== undefined ? { branch: input.branch } : {}), ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
      ...(input.workspaceMode !== undefined ? { workspaceMode: input.workspaceMode } : {}), ...(input.allowSharedInplace === true ? { allowSharedInplace: true } : {}),
      ...(input.deliveryOverride !== undefined ? { deliveryOverride: input.deliveryOverride } : {}),
      ...(input.triggerOrigin !== undefined ? { triggerOrigin: input.triggerOrigin } : {}),
      ...(input.taskIntent !== undefined ? { taskIntent: input.taskIntent } : {}), ...(input.recyclePolicy !== undefined ? { recyclePolicy: input.recyclePolicy } : {}),
    }
    if (input.targetDeviceId === this.deps.selfDeviceId) {
      const bridge = this.deps.getLocalTaskBridge()
      if (bridge === null) throw new BrokerRequestError('INTERNAL', 'local task bridge is not ready')
      try {
        const created = await bridge.createTask(common)
        await patchChatMeta(this.deps.brokerRoot, created.chatId, {
          orchestrator: { deviceId: this.deps.selfDeviceId, hostId: bot.id, botId: bot.id, botName: bot.name, ...(input.flowRunId !== undefined ? { flowRunId: input.flowRunId } : {}), hostname: this.deps.hostname, boundAt: this.now().toISOString() },
          ...(input.autoRecycleWorktree === true ? { cronScout: true, cronActionMode: input.cronActionMode ?? 'plan' } : {}),
        })
        return { chatId: created.chatId, ...(created.branch !== undefined ? { branch: created.branch } : {}), projectPath: input.projectPath, ...(created.workspaceMode !== undefined ? { workspaceMode: created.workspaceMode } : {}) }
      } catch (error) {
        throw await this.enrichLocalInplaceConflictError(error)
      }
    }
    const pool = this.deps.getPeerPool()
    if (pool === null) throw new BrokerRequestError('BROKER_DISCONNECTED', 'peer pool is unavailable for remote dispatch')
    const created = (await pool.request(input.targetDeviceId, 'hostAgent.remote.taskCreate', {
      ...common, ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      callerHostId: bot.id, callerHostname: this.deps.hostname, callerBotId: bot.id, callerBotName: bot.name, ...(input.flowRunId !== undefined ? { flowRunId: input.flowRunId } : {}),
    })) as HostAgentRemoteTaskCreateResponse
    if (this.deps.createBotHostAgent !== undefined || this.runtimes.has(bot.id)) {
      try {
        this.getOrCreateRuntime(bot.id).remote.tracker.track({
          deviceId: input.targetDeviceId,
          chatId: created.chatId,
          projectPath: created.projectPath,
          title: input.title,
          ...(input.engine !== undefined ? { engine: input.engine } : {}),
          relation: 'owner',
        })
      } catch {
        // 运行时不可用时不阻塞派发结果返回
      }
    }
    return created
  }

  private async enrichLocalInplaceConflictError(error: unknown): Promise<unknown> {
    const msg = error instanceof Error ? error.message : String(error)
    const match = INPLACE_CONFLICT_RE.exec(msg)
    if (match === null) return error
    const holderChatId = match[1]?.trim()
    if (holderChatId === undefined || holderChatId.length === 0) return error
    const holderMeta = await readChatMeta(this.deps.brokerRoot, holderChatId).catch(() => null)
    const holderBotName = holderMeta?.orchestrator?.botName
    if (holderBotName === undefined) return error
    return new BrokerRequestError(
      'CONFLICT',
      `${msg}（当前由 Bot「${holderBotName}」占用写锁）`,
    )
  }
}
