import {
  projectDisplayName,
  type EventTurnAutonomyMode,
  type HostAgentScope,
  type TaskCreateWorkspaceMode,
  type TaskIntent,
} from '@starhive/protocol'

import { readChatMeta } from '../chat/log.js'
import type { ScmManager } from '../scm/manager.js'
import { fenceUntrustedContent, sanitizeUntrustedText } from '../shared/untrustedFence.js'
import type { HostControlEvent } from './eventBus.js'
import type { HostRemoteCoordinator } from './remoteCoordinator.js'
import { canAccessHostTask } from './botUiWorkspaceAuth.js'
import { matchesScope, taskProjectOf } from './taskBridgeHelpers.js'
import type { HostEventAutonomyBridge } from './toolsShared.js'
import type { HostTurnOrigin, PeerEffectiveRole } from './types.js'

/** 后台事件链 L0 自动派发/追加深度硬上限（深度 0 的事件可派发深度 1，深度 ≥ 1 禁止再派发）。 */
export const MAX_EVENT_AUTO_CHAIN_DEPTH = 1
/** 单轮 event Turn 最多允许执行的 L0 自动动作数。 */
export const MAX_EVENT_AUTO_ACTIONS_PER_TURN = 2
/** 单个 Bot 每小时滑动窗口内最多允许执行的 L0 自动动作数。 */
export const MAX_EVENT_AUTO_ACTIONS_PER_BOT_HOUR = 5
export const EVENT_AUTO_BUDGET_WINDOW_MS = 60 * 60 * 1000

const L0_ALLOWED_TOOL_NAMES = new Set(['create_task', 'send_to_task'])
const L0_ALLOWED_TASK_INTENTS = new Set<TaskIntent>(['explore', 'plan'])

/**
 * 从一批触发事件中汇总去重后的污点来源：
 * - 透传各事件上的 `taintSources`；
 * - 强制将 `task.ci_failed` 视为 tainted（CI 失败仍由现有 autoFixCi 闭环处理，Bot 不在后台另派任务）。
 */
export function collectEventBatchTaintSources(
  events: readonly HostControlEvent[] | undefined,
): string[] {
  if (events === undefined || events.length === 0) return []
  const out: string[] = []
  const push = (src: string): void => {
    const trimmed = src.trim()
    if (trimmed.length > 0 && !out.includes(trimmed)) out.push(trimmed)
  }
  for (const ev of events) {
    if (ev.source === 'task.ci_failed') push('ci_failed')
    if (ev.taintSources !== undefined) {
      for (const src of ev.taintSources) push(src)
    }
  }
  return out
}

/** 从一批触发事件中提取最大的事件链自动派发深度（缺省 0）。 */
export function resolveEventBatchAutoChainDepth(
  events: readonly HostControlEvent[] | undefined,
): number {
  if (events === undefined || events.length === 0) return 0
  let maxDepth = 0
  for (const ev of events) {
    if (typeof ev.autoChainDepth === 'number' && Number.isFinite(ev.autoChainDepth)) {
      if (ev.autoChainDepth > maxDepth) maxDepth = Math.trunc(ev.autoChainDepth)
    }
  }
  return maxDepth
}

function shouldFenceEventSummary(ev: HostControlEvent): boolean {
  if ((ev.taintSources?.length ?? 0) > 0) return true
  if (ev.source === 'task.ci_failed') return true
  if (ev.deviceId !== undefined) return true
  return (
    ev.source === 'task.error' ||
    ev.source === 'task.decision_needed' ||
    ev.source === 'task.delivery_paused' ||
    ev.source === 'bot.delegation_completed'
  )
}

function eventFenceSource(ev: HostControlEvent): string {
  if (ev.source === 'task.ci_failed') return 'ci_log'
  if (ev.deviceId !== undefined) return 'remote_output'
  if ((ev.taintSources?.length ?? 0) > 0) return 'external_text'
  return 'external_text'
}

/**
 * 为 event Turn 构造经过清洗与外部内容围栏隔离的事件摘要，防止 PR 评论、CI 日志、远端输出等夹带 Prompt Injection 劫持控制面。
 */
export function formatEventBatchForPrompt(
  events: readonly HostControlEvent[],
  options: { nonce?: string } = {},
): { text: string; taintSources: string[]; hasFencedExternalContent: boolean } {
  const taintSources = collectEventBatchTaintSources(events)
  let hasFencedExternalContent = false
  let noticeAttached = false

  const lines = events.map((ev, index) => {
    const prefix = events.length > 1 ? `${index + 1}. ` : ''
    const projTag = ev.projectPath !== undefined ? `[${projectDisplayName(ev.projectPath)}] ` : ''
    const devTag =
      ev.deviceId !== undefined ? `[远端:${ev.deviceHostname ?? ev.deviceId}] ` : ''
    const taintTag =
      ev.source === 'task.ci_failed' || (ev.taintSources?.length ?? 0) > 0
        ? '[TAINTED] '
        : ''
    if (shouldFenceEventSummary(ev)) {
      hasFencedExternalContent = true
      const fenced = fenceUntrustedContent(ev.summary, {
        source: eventFenceSource(ev),
        label: ev.chatId !== undefined ? `${ev.source}:${ev.chatId}` : ev.source,
        maxChars: 2000,
        stripMarkdownInjectionVectors: true,
        includeNotice: !noticeAttached,
        ...(options.nonce !== undefined ? { nonce: options.nonce } : {}),
      })
      noticeAttached = true
      return `${prefix}[${ev.source}] ${taintTag}${devTag}${projTag}\n${fenced}`
    }
    const cleanSummary = sanitizeUntrustedText(ev.summary, {
      maxChars: 2000,
      stripMarkdownInjectionVectors: true,
    })
    return `${prefix}[${ev.source}] ${devTag}${projTag}${cleanSummary}`
  })

  return {
    text: lines.join('\n'),
    taintSources,
    hasFencedExternalContent,
  }
}

/**
 * 按 Bot 维护 1 小时滑动窗口内的 L0 自动动作计数（纯内存，支持注入时钟用于单测）。
 */
export class EventAutonomyBudgetTracker {
  private readonly timestampsByBot = new Map<string, number[]>()

  constructor(private readonly now: () => number = () => Date.now()) {}

  countInWindow(botId: string): number {
    const nowMs = this.now()
    const list = this.timestampsByBot.get(botId)
    if (list === undefined) return 0
    const active = list.filter(ts => nowMs - ts < EVENT_AUTO_BUDGET_WINDOW_MS)
    if (active.length === 0) {
      this.timestampsByBot.delete(botId)
      return 0
    }
    if (active.length !== list.length) {
      this.timestampsByBot.set(botId, active)
    }
    return active.length
  }

  record(botId: string): void {
    const nowMs = this.now()
    const list = this.timestampsByBot.get(botId) ?? []
    const active = list.filter(ts => nowMs - ts < EVENT_AUTO_BUDGET_WINDOW_MS)
    active.push(nowMs)
    this.timestampsByBot.set(botId, active)
  }
}

export interface EventTurnL0NodeTarget {
  isLocal: boolean
  role: PeerEffectiveRole
  deviceId?: string
}

export interface EventTurnL0CreateTaskCheck {
  taskIntent?: TaskIntent
  workspaceMode?: TaskCreateWorkspaceMode
  autoMergeLocal?: boolean
  hasDeliveryOverride?: boolean
}

export interface EventTurnL0SendToTaskCheck {
  exists: boolean
  isOwnedBySelfBot: boolean
  taskIntent?: TaskIntent
  workspaceMode?: string
  readonly?: boolean
  isTainted?: boolean
  requestedTaskIntent?: TaskIntent
  authorizeMissionStart?: boolean
}

export interface EventTurnL0AuthInput {
  origin: HostTurnOrigin
  toolName: string
  taintSources?: readonly string[]
  autoChainDepth?: number
  /** Bot 级配置（缺省为 l0）。 */
  botAutonomy?: EventTurnAutonomyMode
  /** 项目级配置（缺省为 l0）。 */
  projectAutonomy?: EventTurnAutonomyMode
  targetNode: EventTurnL0NodeTarget
  turnUsed: number
  botHourlyUsed: number
  createTask?: EventTurnL0CreateTaskCheck
  sendToTask?: EventTurnL0SendToTaskCheck
}

export type EventTurnL0AuthDecision =
  | { allowed: true; autoHandled: boolean }
  | { allowed: false; code: string; reason: string }

/**
 * 后台唤醒轮（event Turn）L0 只读自主处理单一集中鉴权判定函数：
 * 1. `origin === 'user'` 直接放行（`autoHandled: false`）；
 * 2. 仅允许白名单工具 `create_task`（explore/plan 只读 inplace）与 `send_to_task`（本 Bot 名下只读任务）；
 * 3. 任何外部污点（含 CI 失败）、超深度（≥1）、Bot/项目级关闭（`off`）、非 trusted 节点（含 untrusted 硬拦截）或超预算（单轮 >2 / 每小时 >5）均硬拦截并提示降级为「待你拍板」。
 *
 * 后续若基于任务级委托授权扩展「已登记领地的 untrusted 节点 L0 只读核查」，仅需在此单一函数中演进节点鉴权分支。
 */
export function evaluateEventTurnL0Action(
  input: EventTurnL0AuthInput,
): EventTurnL0AuthDecision {
  if (input.origin !== 'event') {
    return { allowed: true, autoHandled: false }
  }

  if (!L0_ALLOWED_TOOL_NAMES.has(input.toolName)) {
    return {
      allowed: false,
      code: 'tool_not_in_l0_whitelist',
      reason: `权限拒绝：后台事件 Turn 不允许自动调用 "${input.toolName}"，请放入「待你拍板」等待用户确认`,
    }
  }

  if (input.taintSources !== undefined && input.taintSources.length > 0) {
    return {
      allowed: false,
      code: 'tainted_event_turn',
      reason: `安全拦截：当前后台事件 Turn 包含外部不可信/CI 失败污点来源（${input.taintSources.join(', ')}），禁止 L0 自动派发或追加任务，请放入「待你拍板」由用户确认`,
    }
  }

  const effectiveBotMode: EventTurnAutonomyMode = input.botAutonomy ?? 'l0'
  if (effectiveBotMode === 'off') {
    return {
      allowed: false,
      code: 'bot_autonomy_off',
      reason: '策略拦截：当前 Bot 已关闭后台事件自动处理（eventAutonomy=off），请将建议操作放入「待你拍板」',
    }
  }

  const effectiveProjectMode: EventTurnAutonomyMode = input.projectAutonomy ?? 'l0'
  if (effectiveProjectMode === 'off') {
    return {
      allowed: false,
      code: 'project_autonomy_off',
      reason: '策略拦截：目标项目已关闭后台事件自动处理（eventAutonomy=off），请将建议操作放入「待你拍板」',
    }
  }

  const depth = input.autoChainDepth ?? 0
  if (depth >= MAX_EVENT_AUTO_CHAIN_DEPTH) {
    return {
      allowed: false,
      code: 'auto_chain_depth_exceeded',
      reason: `防循环拦截：当前后台事件链自动派发深度已达上限（${depth}/${MAX_EVENT_AUTO_CHAIN_DEPTH}），禁止继续自动派发或追加，请放入「待你拍板」`,
    }
  }

  if (input.turnUsed >= MAX_EVENT_AUTO_ACTIONS_PER_TURN) {
    return {
      allowed: false,
      code: 'turn_budget_exceeded',
      reason: `预算拦截：本轮后台事件 Turn 已达 L0 自动动作上限（${input.turnUsed}/${MAX_EVENT_AUTO_ACTIONS_PER_TURN}），剩余建议请放入「待你拍板」`,
    }
  }

  if (input.botHourlyUsed >= MAX_EVENT_AUTO_ACTIONS_PER_BOT_HOUR) {
    return {
      allowed: false,
      code: 'bot_hourly_budget_exceeded',
      reason: `预算拦截：当前 Bot 过去 1 小时内已达 L0 自动动作上限（${input.botHourlyUsed}/${MAX_EVENT_AUTO_ACTIONS_PER_BOT_HOUR}），剩余建议请放入「待你拍板」`,
    }
  }

  // 节点角色硬拦截：仅允许本机或 root/trusted 节点；untrusted/revoked/unknown 统一硬拦截（便于后续任务级委托授权扩展）。
  if (!input.targetNode.isLocal && input.targetNode.role !== 'root' && input.targetNode.role !== 'trusted') {
    return {
      allowed: false,
      code: 'untrusted_node_denied',
      reason: `安全拦截：后台事件 Turn L0 仅允许调度本机或 trusted 节点，目标节点 ${input.targetNode.deviceId ?? 'unknown'}（角色：${input.targetNode.role}）禁止后台自动派发/追加，请放入「待你拍板」`,
    }
  }

  if (input.toolName === 'create_task') {
    const check = input.createTask
    if (check === undefined || check.taskIntent === undefined || !L0_ALLOWED_TASK_INTENTS.has(check.taskIntent)) {
      return {
        allowed: false,
        code: 'create_task_non_readonly_intent',
        reason: `权限拒绝：后台事件 Turn 仅允许自动派发只读 taskIntent=explore/plan 任务（当前：${check?.taskIntent ?? 'execute'}），写代码或运维任务请放入「待你拍板」`,
      }
    }
    if (check.workspaceMode !== undefined && check.workspaceMode !== 'inplace' && check.workspaceMode !== 'auto') {
      return {
        allowed: false,
        code: 'create_task_non_inplace_workspace',
        reason: `权限拒绝：后台事件 Turn L0 只读任务仅允许 inplace 工作区（当前请求：${check.workspaceMode}），请放入「待你拍板」`,
      }
    }
    if (check.autoMergeLocal === true || check.hasDeliveryOverride === true) {
      return {
        allowed: false,
        code: 'create_task_delivery_options_denied',
        reason: '权限拒绝：后台事件 Turn L0 只读任务禁止携带 autoMergeLocal 或 deliveryOverride，请放入「待你拍板」',
      }
    }
    return { allowed: true, autoHandled: true }
  }

  if (input.toolName === 'send_to_task') {
    const check = input.sendToTask
    if (check === undefined || !check.exists) {
      return {
        allowed: false,
        code: 'send_to_task_not_found',
        reason: '权限拒绝：后台事件 Turn 无法核验目标任务状态，禁止自动追加指令，请放入「待你拍板」',
      }
    }
    if (!check.isOwnedBySelfBot) {
      return {
        allowed: false,
        code: 'send_to_task_not_owned',
        reason: '权限拒绝：后台事件 Turn 仅允许向本 Bot 名下的只读任务追加问题，禁止操作他人任务，请放入「待你拍板」',
      }
    }
    if (check.isTainted === true) {
      return {
        allowed: false,
        code: 'send_to_task_tainted_target',
        reason: '安全拦截：目标任务携带外部污点，禁止在后台事件 Turn 自动追加指令，请放入「待你拍板」',
      }
    }
    const isReadonlyIntent =
      check.taskIntent !== undefined && L0_ALLOWED_TASK_INTENTS.has(check.taskIntent)
    const isInplace = check.workspaceMode === undefined || check.workspaceMode === 'inplace'
    if (!isReadonlyIntent || !isInplace || check.readonly === false) {
      return {
        allowed: false,
        code: 'send_to_task_not_readonly',
        reason: `权限拒绝：后台事件 Turn 仅允许向只读 explore/plan（inplace）任务追加问题，禁止向 ${check.taskIntent ?? 'execute'} 任务自动发送指令，请放入「待你拍板」`,
      }
    }
    if (check.authorizeMissionStart === true) {
      return {
        allowed: false,
        code: 'send_to_task_mission_auth_denied',
        reason: '权限拒绝：authorizeMissionStart 仅允许在 user Turn 签发，禁止在后台 event Turn 使用',
      }
    }
    if (check.requestedTaskIntent !== undefined && !L0_ALLOWED_TASK_INTENTS.has(check.requestedTaskIntent)) {
      return {
        allowed: false,
        code: 'send_to_task_intent_escalation_denied',
        reason: `权限拒绝：后台事件 Turn 禁止将任务切换为 ${check.requestedTaskIntent}，请放入「待你拍板」`,
      }
    }
    return { allowed: true, autoHandled: true }
  }

  return {
    allowed: false,
    code: 'unknown_denied',
    reason: '权限拒绝：后台事件 Turn 不允许执行该操作，请放入「待你拍板」',
  }
}

/** 构造挂接在 `HostToolsBackend.eventAutonomy` 上的运行时上下文桥（节点角色、配置、归属与每小时预算）。 */
export function createHostEventAutonomyBridge(deps: {
  brokerRoot: string
  deviceWorkspacePath: string
  listManagedProjects: () => string[]
  selfBotId: string
  getBotAutonomy?: () => EventTurnAutonomyMode
  getScm?: () => ScmManager | null | undefined
  remote?: HostRemoteCoordinator
  budgetTracker: EventAutonomyBudgetTracker
}): HostEventAutonomyBridge {
  const isRemoteDevice = (deviceId?: string): deviceId is string =>
    deviceId !== undefined &&
    deviceId.length > 0 &&
    deps.remote !== undefined &&
    deviceId !== deps.remote.selfDeviceId

  return {
    getBotAutonomy: () => deps.getBotAutonomy?.() ?? 'l0',
    getProjectAutonomy: async (projectPath, deviceId) => {
      if (isRemoteDevice(deviceId)) return 'l0'
      const scm = deps.getScm?.()
      if (scm === null || scm === undefined) return 'l0'
      const res = await scm.projectGet(projectPath).catch(() => null)
      return res?.config.eventAutonomy ?? 'l0'
    },
    resolveTargetNode: deviceId => {
      if (deviceId === undefined || deviceId.length === 0) {
        return { isLocal: true, role: 'root' }
      }
      if (deps.remote !== undefined && deviceId === deps.remote.selfDeviceId) {
        return { isLocal: true, role: deps.remote.cluster.selfRole, deviceId }
      }
      const role: PeerEffectiveRole =
        deps.remote !== undefined ? deps.remote.cluster.getPeerRole(deviceId) : 'unknown'
      return { isLocal: false, role, deviceId }
    },
    inspectTaskForEventSend: async (chatId, scope, deviceId) => {
      if (isRemoteDevice(deviceId)) {
        const detail = await deps.remote!.cluster.getRemoteTaskDetail(deviceId, chatId).catch(() => null)
        if (detail === null) return { exists: false, isOwnedBySelfBot: false }
        const orch = detail.orchestrator as { botId?: unknown } | undefined
        const ownerBotId = typeof orch?.botId === 'string' ? orch.botId : undefined
        const ws = detail.workspace as { mode?: unknown; readonly?: unknown } | undefined
        const taintSources = Array.isArray(detail.taintSources) ? detail.taintSources : []
        const trustTier = typeof detail.trustTier === 'string' ? detail.trustTier : undefined
        const isTainted = trustTier === 'T1' || trustTier === 'T2' || taintSources.length > 0
        return {
          exists: true,
          isOwnedBySelfBot: ownerBotId !== undefined && ownerBotId === deps.selfBotId,
          ...(typeof detail.projectPath === 'string' ? { projectPath: detail.projectPath } : {}),
          ...(typeof detail.taskIntent === 'string' ? { taskIntent: detail.taskIntent as TaskIntent } : {}),
          ...(typeof ws?.mode === 'string' ? { workspaceMode: ws.mode } : {}),
          ...(typeof ws?.readonly === 'boolean' ? { readonly: ws.readonly } : {}),
          ...(isTainted ? { isTainted: true } : {}),
        }
      }
      const meta = await readChatMeta(deps.brokerRoot, chatId).catch(() => null)
      if (meta === null || meta.archived === true || meta.closedAt !== undefined) {
        return { exists: false, isOwnedBySelfBot: false }
      }
      if (
        !canAccessHostTask({
          brokerRoot: deps.brokerRoot,
          deviceWorkspacePath: deps.deviceWorkspacePath,
          listManagedProjects: deps.listManagedProjects,
          selfBotId: deps.selfBotId,
          meta,
          scope,
        })
      ) {
        return { exists: false, isOwnedBySelfBot: false }
      }
      const isTainted =
        meta.trustTier === 'T1' ||
        meta.trustTier === 'T2' ||
        (meta.taintSources !== undefined && meta.taintSources.length > 0)
      const wsMode = meta.workspace?.mode ?? (meta.worktree !== undefined ? 'worktree' : 'inplace')
      return {
        exists: true,
        isOwnedBySelfBot: meta.orchestrator?.botId !== undefined && meta.orchestrator.botId === deps.selfBotId,
        projectPath: taskProjectOf(meta),
        ...(meta.taskIntent !== undefined ? { taskIntent: meta.taskIntent } : {}),
        workspaceMode: wsMode,
        ...(meta.workspace?.readonly !== undefined ? { readonly: meta.workspace.readonly } : {}),
        ...(isTainted ? { isTainted: true } : {}),
      }
    },
    getHourlyUsedCount: () => deps.budgetTracker.countInWindow(deps.selfBotId),
    recordAutoAction: () => deps.budgetTracker.record(deps.selfBotId),
  }
}

export async function authorizeEventCreateTask(args: {
  ctx: { origin: HostTurnOrigin; taintSources?: readonly string[]; autoChainDepth?: number }
  eventAutonomy?: HostEventAutonomyBridge
  turnUsed: number
  deviceId?: string
  projectPath: string
  taskIntent?: TaskIntent
  workspaceMode?: TaskCreateWorkspaceMode
  autoMergeLocal?: boolean
  hasDeliveryOverride?: boolean
}): Promise<EventTurnL0AuthDecision> {
  if (args.ctx.origin !== 'event') return { allowed: true, autoHandled: false }
  const bridge = args.eventAutonomy
  const targetNode =
    bridge !== undefined
      ? bridge.resolveTargetNode(args.deviceId)
      : args.deviceId !== undefined
        ? { isLocal: false, role: 'unknown' as const, deviceId: args.deviceId }
        : { isLocal: true, role: 'root' as const }
  const projectAutonomy =
    bridge !== undefined ? await bridge.getProjectAutonomy(args.projectPath, args.deviceId) : 'l0'
  return evaluateEventTurnL0Action({
    origin: args.ctx.origin,
    toolName: 'create_task',
    ...(args.ctx.taintSources !== undefined ? { taintSources: args.ctx.taintSources } : {}),
    ...(args.ctx.autoChainDepth !== undefined ? { autoChainDepth: args.ctx.autoChainDepth } : {}),
    botAutonomy: bridge?.getBotAutonomy() ?? 'l0',
    projectAutonomy,
    targetNode,
    turnUsed: args.turnUsed,
    botHourlyUsed: bridge?.getHourlyUsedCount() ?? 0,
    createTask: {
      ...(args.taskIntent !== undefined ? { taskIntent: args.taskIntent } : {}),
      ...(args.workspaceMode !== undefined ? { workspaceMode: args.workspaceMode } : {}),
      ...(args.autoMergeLocal === true ? { autoMergeLocal: true } : {}),
      ...(args.hasDeliveryOverride === true ? { hasDeliveryOverride: true } : {}),
    },
  })
}

export async function authorizeEventSendToTask(args: {
  ctx: { origin: HostTurnOrigin; taintSources?: readonly string[]; autoChainDepth?: number }
  eventAutonomy?: HostEventAutonomyBridge
  turnUsed: number
  scope: HostAgentScope
  chatId: string
  deviceId?: string
  requestedTaskIntent?: TaskIntent
  authorizeMissionStart?: boolean
}): Promise<EventTurnL0AuthDecision> {
  if (args.ctx.origin !== 'event') return { allowed: true, autoHandled: false }
  const bridge = args.eventAutonomy
  const targetNode =
    bridge !== undefined
      ? bridge.resolveTargetNode(args.deviceId)
      : args.deviceId !== undefined
        ? { isLocal: false, role: 'unknown' as const, deviceId: args.deviceId }
        : { isLocal: true, role: 'root' as const }
  const inspected =
    bridge !== undefined
      ? await bridge.inspectTaskForEventSend(args.chatId, args.scope, args.deviceId)
      : { exists: false, isOwnedBySelfBot: false }
  const projectAutonomy =
    bridge !== undefined && inspected.projectPath !== undefined
      ? await bridge.getProjectAutonomy(inspected.projectPath, args.deviceId)
      : 'l0'
  return evaluateEventTurnL0Action({
    origin: args.ctx.origin,
    toolName: 'send_to_task',
    ...(args.ctx.taintSources !== undefined ? { taintSources: args.ctx.taintSources } : {}),
    ...(args.ctx.autoChainDepth !== undefined ? { autoChainDepth: args.ctx.autoChainDepth } : {}),
    botAutonomy: bridge?.getBotAutonomy() ?? 'l0',
    projectAutonomy,
    targetNode,
    turnUsed: args.turnUsed,
    botHourlyUsed: bridge?.getHourlyUsedCount() ?? 0,
    sendToTask: {
      exists: inspected.exists,
      isOwnedBySelfBot: inspected.isOwnedBySelfBot,
      ...(inspected.taskIntent !== undefined ? { taskIntent: inspected.taskIntent } : {}),
      ...(inspected.workspaceMode !== undefined ? { workspaceMode: inspected.workspaceMode } : {}),
      ...(inspected.readonly !== undefined ? { readonly: inspected.readonly } : {}),
      ...(inspected.isTainted === true ? { isTainted: true } : {}),
      ...(args.requestedTaskIntent !== undefined ? { requestedTaskIntent: args.requestedTaskIntent } : {}),
      ...(args.authorizeMissionStart === true ? { authorizeMissionStart: true } : {}),
    },
  })
}
