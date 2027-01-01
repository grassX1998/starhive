import { join } from 'node:path'

import type {
  BrokerEvtBody,
  TaskRemoteStatus,
  TaskTriggerAction,
  TaskTriggerEvent,
  TaskTriggerRecord,
} from '@starhive/protocol'

import { loadChatState, readChatMeta } from '../chat/log.js'
import { countRunningTasks } from '../chat/storage/state-reducer.js'
import type { SubtaskTriggerBackend } from '../chat/subtaskTriggers.js'
import type { Logger } from '../log.js'
import type { HostControlEvent } from './eventBus.js'
import { DEVICE_HOST_SCOPE } from './storeHelpers.js'
import type { HostToolsBackend, HostTriggerToolsBridge } from './toolsShared.js'
import {
  TaskTriggerEngine,
  type TaskTriggerDirectActionMeta,
  type TaskTriggerDirectActionResult,
} from './triggerEngine.js'
import { renderPromoteTaskTexts } from './triggerHelpers.js'
import { TaskTriggerStore } from './triggerStore.js'

export type { HostTriggerToolsBridge }

export function createSubtaskTriggerBackendFromHost(
  getHost: () => {
    readonly triggers: TaskTriggerEngine
    readonly remote: {
      readonly tracker: {
        track(input: {
          deviceId: string
          chatId: string
          projectPath: string
          title: string
          relation: 'owner' | 'watched'
        }): unknown
        untrack(deviceId: string, chatId: string): boolean
      }
    }
  } | null,
  getNodeVersion: (nodeId?: string) => string | null,
): SubtaskTriggerBackend | null {
  const host = getHost()
  if (host === null) return null
  return {
    upsertTrigger: (input, ctx) => host.triggers.upsertTrigger(input, ctx),
    listTriggers: filter => host.triggers.store.list(filter),
    countRuns: filter => host.triggers.store.countRuns(filter),
    cancelTriggers: input => host.triggers.cancelTriggers(input),
    getNodeVersion,
    trackRemoteTask: input => {
      host.remote.tracker.track({ ...input, relation: 'watched' })
    },
    untrackRemoteTask: (deviceId, chatId) => {
      host.remote.tracker.untrack(deviceId, chatId)
    },
  }
}

export function createTriggerToolsBridge(engine: TaskTriggerEngine): HostTriggerToolsBridge {
  return {
    upsertTrigger: (input, ctx) => engine.upsertTrigger(input, ctx),
    listTriggers: filter => ({
      triggers: engine.store.list(filter),
      recentRuns: engine.store.listRecentRuns(Math.min(20, filter?.limit ?? 20)),
    }),
    cancelTriggers: input => engine.cancelTriggers(input),
  }
}

export function mapControlEventToTriggerEvent(
  source: HostControlEvent['source'],
): TaskTriggerEvent | null {
  switch (source) {
    case 'task.completed':
      return 'completed'
    case 'task.pr_merged':
      return 'pr_merged'
    case 'task.ci_failed':
      return 'ci_failed'
    case 'task.error':
      return 'error'
    case 'task.decision_needed':
      return 'decision_needed'
    case 'task.delivery_paused':
      return 'delivery_paused'
    default:
      return null
  }
}

export function notifyTriggersFromControlEvent(
  engine: TaskTriggerEngine,
  event: HostControlEvent,
): void {
  if (event.chatId === undefined) return
  const mapped = mapControlEventToTriggerEvent(event.source)
  if (mapped === null) return
  void engine
    .onTaskSignal({
      ...(event.deviceId !== undefined ? { deviceId: event.deviceId } : {}),
      chatId: event.chatId,
      event: mapped,
      at: event.at,
    })
    .catch(() => undefined)
}

/**
 * 将本地 `chat.event` 映射为设备级 `TaskTriggerEvent`（统一执行有效空闲门控与 interrupted 纠偏）：
 * - `error` / `turn_state(interrupted)` -> `'error'`（不再将中断误判为 `'completed'`）；
 * - `question_req` / `approval_req` -> `'decision_needed'`；
 * - `turn_state(idle)` / 终态 `tool_call` -> 仅当主 Turn 为 `idle` 且无活跃后台任务/待决策时发 `'completed'`。
 */
export async function resolveLocalTriggerEventFromChatEvent(input: {
  brokerRoot: string
  body: BrokerEvtBody<'chat.event'>
  isHostAlive?: (chatId: string) => boolean
}): Promise<TaskTriggerEvent | null> {
  const ev = input.body.event
  if (ev.type === 'error' || (ev.type === 'turn_state' && ev.state === 'interrupted')) return 'error'
  if (
    ev.type === 'question_req' ||
    ev.type === 'approval_req' ||
    ev.type === 'workspace_promotion_req'
  ) {
    return 'decision_needed'
  }
  const isIdle = ev.type === 'turn_state' && ev.state === 'idle'
  const isTerminalTool =
    ev.type === 'tool_call' &&
    (ev.status === 'succeeded' || ev.status === 'failed' || ev.status === 'cancelled')
  if (!isIdle && !isTerminalTool) return null
  const meta = await readChatMeta(input.brokerRoot, input.body.chatId).catch(() => null)
  if (meta === null) return isIdle ? 'completed' : null
  const loaded = await loadChatState(input.brokerRoot, meta).catch(() => null)
  if (loaded === null) return isIdle ? 'completed' : null
  const state = loaded.state
  if (state.turnState !== 'idle') return null
  if (state.questions.size > 0 || state.pending.size > 0 || state.promotions.size > 0) return null
  const hostAlive = input.isHostAlive?.(input.body.chatId) ?? true
  if (hostAlive && meta.closedAt === undefined) {
    const bg = countRunningTasks(state.runningTools, state.turnState)
    if (bg.runningSubagents > 0 || bg.runningBgTasks > 0) return null
  }
  return 'completed'
}

export function notifyTriggersFromRemoteStatus(
  engine: TaskTriggerEngine,
  chatId: string,
  status: TaskRemoteStatus,
  deviceId?: string,
): void {
  if (status.ci?.state === 'passed') {
    void engine
      .onTaskSignal({
        ...(deviceId !== undefined ? { deviceId } : {}),
        chatId,
        event: 'ci_passed',
      })
      .catch(() => undefined)
  }
  if (status.pr?.state === 'merged') {
    void engine
      .onTaskSignal({
        ...(deviceId !== undefined ? { deviceId } : {}),
        chatId,
        event: 'pr_merged',
      })
      .catch(() => undefined)
  }
}

async function waitForTaskIdle(
  backend: HostToolsBackend,
  chatId: string,
  deviceId?: string,
  maxWaitMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + maxWaitMs
  while (Date.now() < deadline) {
    try {
      const detail = await backend.getTaskDetail(chatId, DEVICE_HOST_SCOPE, deviceId)
      if (detail.turnState !== 'running') return
    } catch {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 400))
  }
}

const PROMOTE_BUSY_RETRY_DELAY_SECONDS = 30

function isChatBusyError(error: unknown): boolean {
  if (error !== null && typeof error === 'object') {
    const code = (error as { code?: unknown }).code
    if (code === 'CHAT_BUSY') return true
  }
  const msg = error instanceof Error ? error.message : String(error)
  return msg.includes('CHAT_BUSY') || msg.includes('任务正在执行')
}

export function isIsolatedWorkspaceMode(detail: Record<string, unknown>): boolean {
  const mode =
    typeof detail.workspaceMode === 'string'
      ? detail.workspaceMode
      : detail.workspace !== null && typeof detail.workspace === 'object'
        ? (detail.workspace as { mode?: unknown }).mode
        : undefined
  return mode === 'worktree' || mode === 'copy'
}

function isDetailNonGit(detail: Record<string, unknown>): boolean {
  const vcsKind =
    typeof detail.vcsKind === 'string'
      ? detail.vcsKind
      : detail.workspace !== null && typeof detail.workspace === 'object'
        ? (detail.workspace as { vcsKind?: unknown }).vcsKind
        : undefined
  return vcsKind === 'non-git'
}

async function executePromoteTaskAction(
  backend: HostToolsBackend,
  action: Extract<TaskTriggerAction, { kind: 'promote_task' }>,
  meta?: TaskTriggerDirectActionMeta,
): Promise<TaskTriggerDirectActionResult> {
  if (meta?.createdOrigin !== 'user') {
    throw new Error('权限拒绝：promote_task 触发器仅允许在 user Turn 创建后执行')
  }
  if (backend.promoteTaskWorkspace === undefined) {
    throw new Error('当前 Host 后端未启用 promoteTaskWorkspace 能力')
  }
  const { chatId, deviceId } = action.target
  let detail: Record<string, unknown>
  try {
    detail = await backend.getTaskDetail(chatId, DEVICE_HOST_SCOPE, deviceId)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`目标任务 ${chatId} 不存在或无法读取，取消自动晋升：${msg}`, { cause: err })
  }
  if (detail.archived === true || detail.closedAt !== undefined) {
    throw new Error(`目标任务 ${chatId} 已归档或已关闭，无法自动晋升`)
  }

  const { handoffNotes, message } = renderPromoteTaskTexts(
    action,
    meta.snapshots,
    meta.nodeVersionPrefix,
  )

  if (isIsolatedWorkspaceMode(detail)) {
    if (message !== undefined && message.trim().length > 0) {
      await backend.sendToTask({
        ...(deviceId !== undefined ? { deviceId } : {}),
        chatId,
        scope: DEVICE_HOST_SCOPE,
        text: message,
        delivery: 'queue',
        ...(action.notifyOn !== undefined ? { notifyOn: action.notifyOn } : {}),
        origin: 'user',
      })
    }
    const summary =
      message !== undefined && message.trim().length > 0
        ? `目标任务 ${chatId} 已在隔离工作区中，跳过重复晋升并已补发开工指令`
        : `目标任务 ${chatId} 已在隔离工作区中，跳过重复晋升`
    return {
      affectedChatId: chatId,
      summary,
      notifyBot: {
        summary: `上游已合入，${summary}`,
        instruction: `${summary}。请简短告知用户任务已在隔离工作区中开工，无需二次确认。`,
        severity: 'low',
      },
    }
  }

  let res: Awaited<ReturnType<NonNullable<HostToolsBackend['promoteTaskWorkspace']>>>
  const effectiveFetchRemote = isDetailNonGit(detail) ? false : action.fetchRemote
  try {
    res = await backend.promoteTaskWorkspace({
      ...(deviceId !== undefined ? { deviceId } : {}),
      chatId,
      scope: DEVICE_HOST_SCOPE,
      ...(action.targetMode !== undefined ? { targetMode: action.targetMode } : {}),
      ...(action.baseRef !== undefined ? { baseRef: action.baseRef } : {}),
      ...(action.branch !== undefined ? { branch: action.branch } : {}),
      fetchRemote: effectiveFetchRemote,
      ...(action.deliveryOverride !== undefined ? { deliveryOverride: action.deliveryOverride } : {}),
      ...(action.notifyOn !== undefined ? { notifyOn: action.notifyOn } : {}),
      ...(action.carryUncommitted !== undefined ? { carryUncommitted: action.carryUncommitted } : {}),
      ...(handoffNotes !== undefined ? { handoffNotes } : {}),
      ...(message !== undefined ? { message } : {}),
      origin: 'user',
    })
  } catch (err) {
    if (isChatBusyError(err)) {
      return {
        affectedChatId: chatId,
        retryAfterSeconds: PROMOTE_BUSY_RETRY_DELAY_SECONDS,
        summary: `目标任务 ${chatId} 正忙（CHAT_BUSY），${PROMOTE_BUSY_RETRY_DELAY_SECONDS}s 后退避重试晋升`,
      }
    }
    throw err
  }

  if (!res.promoted) {
    const blocked = res.blocked
    const detailText =
      blocked.message ??
      (blocked.reason === 'dirty_workspace'
        ? `工作区存在 ${blocked.dirtyFiles} 个未提交改动（dirty_workspace）`
        : `阻断原因：${blocked.reason}`)
    throw new Error(`工作区晋升被阻断（${blocked.reason}）：${detailText}`)
  }

  const branchTag = res.worktree?.branch ? `（分支 ${res.worktree.branch}）` : ''
  const summary = `已自动晋升任务 ${chatId} 至隔离工作区${branchTag}${message ? '并已下发开工指令' : ''}`
  return {
    affectedChatId: chatId,
    summary,
    notifyBot: {
      summary: `上游已合入，任务 ${chatId} 已自动晋升并开工${branchTag}`,
      instruction: `上游已合入，任务 ${chatId} 已自动晋升至隔离工作区${branchTag}并开工。请用 1~2 句简洁告知用户当前进展，仅告知无需请求二次确认。`,
      severity: 'low',
    },
  }
}

async function executeApplyCopyAction(
  backend: HostToolsBackend,
  action: Extract<TaskTriggerAction, { kind: 'apply_copy' }>,
): Promise<TaskTriggerDirectActionResult> {
  if (backend.applyTaskCopy === undefined) {
    throw new Error('当前 Host 后端未启用 applyTaskCopy 能力')
  }
  const { chatId, deviceId } = action.target
  const res = await backend.applyTaskCopy({
    ...(deviceId !== undefined ? { deviceId } : {}),
    chatId,
    scope: DEVICE_HOST_SCOPE,
    autoApply: true,
    ...(action.paths !== undefined && action.paths.length > 0 ? { paths: action.paths } : {}),
    ...(action.autoArchive !== undefined ? { autoArchive: action.autoArchive } : {}),
    origin: 'event',
  })
  if (!res.applied) {
    const reason =
      res.message ??
      (res.blockedReason === 'conflicts'
        ? `存在 ${res.conflicts.length} 处冲突`
        : res.blockedReason ?? '副本回写被阻断')
    throw new Error(`副本回写失败：${reason}`)
  }
  return {
    affectedChatId: chatId,
    summary: `已回写任务 ${chatId} 的副本改动至主目录（写入 ${res.written.length} / 删除 ${res.deleted.length}）`,
  }
}

export async function executeDirectTriggerAction(
  backend: HostToolsBackend,
  action: Exclude<TaskTriggerAction, { kind: 'wake_bot' | 'wake_orchestrator' }>,
  renderedText: string,
  meta?: TaskTriggerDirectActionMeta,
  onWakeMission?: (missionChatId: string, stageId: string, reason?: string) => Promise<void>,
): Promise<TaskTriggerDirectActionResult> {
  if (action.kind === 'wake_mission') {
    if (onWakeMission !== undefined) {
      await onWakeMission(action.missionChatId, action.stageId, action.reason)
    }
    return {
      affectedChatId: action.missionChatId,
      summary: `已 0-Token 唤醒 Mission ${action.missionChatId} 阶段 ${action.stageId}`,
    }
  }
  if (action.kind === 'promote_task') {
    return executePromoteTaskAction(backend, action, meta)
  }
  if (action.kind === 'apply_copy') {
    return executeApplyCopyAction(backend, action)
  }
  if (action.kind === 'send_to_task') {
    await backend.sendToTask({
      ...(action.target.deviceId !== undefined ? { deviceId: action.target.deviceId } : {}),
      chatId: action.target.chatId,
      scope: DEVICE_HOST_SCOPE,
      text: renderedText,
      delivery: action.delivery,
    })
    return {
      affectedChatId: action.target.chatId,
      summary: `已向任务 ${action.target.chatId} 发送联动指令`,
    }
  }
  if (action.kind === 'create_task') {
    const created = await backend.createTask({
      ...(action.deviceId !== undefined ? { deviceId: action.deviceId } : {}),
      projectPath: action.projectPath,
      title: action.title,
      prompt: renderedText,
      ...(action.baseRef !== undefined ? { baseRef: action.baseRef } : {}),
      ...(action.branch !== undefined ? { branch: action.branch } : {}),
      ...(action.engine !== undefined ? { engine: action.engine } : {}),
      ...(action.model !== undefined ? { model: action.model } : {}),
      ...(action.workspaceMode !== undefined ? { workspaceMode: action.workspaceMode } : {}),
      ...(action.taskIntent !== undefined ? { taskIntent: action.taskIntent } : {}),
      ...(action.notifyOn !== undefined ? { notifyOn: action.notifyOn } : {}),
      ...(action.deliveryOverride !== undefined ? { deliveryOverride: action.deliveryOverride } : {}),
      ...(action.recyclePolicy !== undefined ? { recyclePolicy: action.recyclePolicy } : {}),
      ...(meta !== undefined ? { idempotencyKey: `trigger:${meta.triggerId}` } : {}),
    })
    if (action.ideaId !== undefined) {
      const link = {
        chatId: created.chatId,
        ...(created.deviceId !== undefined ? { deviceId: created.deviceId } : {}),
      }
      await (
        backend.ideas?.markPromoted(action.ideaId, link) ??
        backend.markIdeaPromoted?.(action.ideaId, link)
      )?.catch(() => undefined)
    }
    const branchTag = created.branch ? `（分支 ${created.branch}）` : ''
    const summary = `已自动创建下游任务 ${created.chatId}（${action.title}）${branchTag}`
    return {
      affectedChatId: created.chatId,
      summary,
      notifyBot: {
        summary: `上游条件已满足，${summary}`,
        instruction: `上游条件已满足，${summary}并已开工。请用 1~2 句简洁告知用户当前进展，仅告知无需请求二次确认。`,
        severity: 'low',
      },
    }
  }
  if (action.kind === 'stop_task') {
    await backend.stopTask(action.target.chatId, DEVICE_HOST_SCOPE, action.target.deviceId)
    return {
      affectedChatId: action.target.chatId,
      summary: `已停止任务 ${action.target.chatId}`,
    }
  }
  if (action.kind === 'restart_task') {
    const detail = await backend
      .getTaskDetail(action.target.chatId, DEVICE_HOST_SCOPE, action.target.deviceId)
      .catch(() => null)
    if (detail !== null && detail.turnState === 'running') {
      await backend.stopTask(action.target.chatId, DEVICE_HOST_SCOPE, action.target.deviceId)
      await waitForTaskIdle(backend, action.target.chatId, action.target.deviceId)
    }
    await backend.sendToTask({
      ...(action.target.deviceId !== undefined ? { deviceId: action.target.deviceId } : {}),
      chatId: action.target.chatId,
      scope: DEVICE_HOST_SCOPE,
      text: renderedText,
      delivery: action.delivery,
    })
    return {
      affectedChatId: action.target.chatId,
      summary: `已重启/恢复任务 ${action.target.chatId}`,
    }
  }
  // archive_task (强制 force: false)
  const res = await backend.archiveTask(
    action.target.chatId,
    DEVICE_HOST_SCOPE,
    false,
    'event',
    action.target.deviceId,
  )
  if (!res.ok) {
    throw new Error(`安全归档失败：${res.reason ?? '任务尚未合并或存在未提交改动'}`)
  }
  return {
    affectedChatId: action.target.chatId,
    summary: `已安全归档任务 ${action.target.chatId}`,
  }
}

export interface NodeVersionSource {
  selfDeviceId: string
  getSelfSummary?: () => { version?: string } | undefined
  getPeerPool?: () => { listSummaries(): ReadonlyArray<{ deviceId: string; version?: string }> } | null
}

export function resolveNodeVersionFromRemote(
  remote: NodeVersionSource | undefined,
  nodeId?: string,
): string | null {
  if (remote === undefined) return null
  if (nodeId === undefined || nodeId === remote.selfDeviceId) {
    return remote.getSelfSummary?.()?.version ?? null
  }
  const peer = remote
    .getPeerPool?.()
    ?.listSummaries()
    .find(item => item.deviceId === nodeId)
  return peer?.version ?? null
}

export function notifyTriggerArchived(
  engine: TaskTriggerEngine,
  chatId: string,
  deviceId?: string,
): void {
  void engine
    .onTaskSignal({
      ...(deviceId !== undefined ? { deviceId } : {}),
      chatId,
      event: 'archived',
    })
    .catch(() => undefined)
}

export function notifyTriggerCopyApplied(
  engine: TaskTriggerEngine,
  chatId: string,
  deviceId?: string,
): void {
  void engine
    .onTaskSignal({
      ...(deviceId !== undefined ? { deviceId } : {}),
      chatId,
      event: 'copy_applied',
    })
    .catch(() => undefined)
}

export function createTriggerEngineForManager(input: {
  brokerRoot: string
  stateDir?: string
  getBackend: () => HostToolsBackend
  getNodeVersion?: (nodeId?: string) => string | null
  onRemoteTargetReferenced?: (target: {
    deviceId: string
    chatId: string
    projectPath?: string
    title?: string
  }) => void
  onRemoteTargetReleased?: (target: { deviceId: string; chatId: string }) => void
  publishWakeControlEvent: (event: HostControlEvent) => void
  onWakeMission?: (missionChatId: string, stageId: string, reason?: string) => Promise<void>
  onChanged?: (triggers: TaskTriggerRecord[]) => void
  now: () => Date
  logger: Logger
}): TaskTriggerEngine {
  const storeDir =
    input.stateDir !== undefined
      ? join(input.stateDir, 'triggers')
      : join(input.brokerRoot, 'state', 'host-agents', 'device')
  const store = new TaskTriggerStore(storeDir)
  return new TaskTriggerEngine({
    store,
    getTaskDetail: (chatId, deviceId) =>
      input.getBackend().getTaskDetail(chatId, DEVICE_HOST_SCOPE, deviceId),
    executeDirectAction: (action, renderedText, meta) =>
      executeDirectTriggerAction(input.getBackend(), action, renderedText, meta, input.onWakeMission),
    ...(input.getNodeVersion !== undefined ? { getNodeVersion: input.getNodeVersion } : {}),
    ...(input.onRemoteTargetReferenced !== undefined
      ? { onRemoteTargetReferenced: input.onRemoteTargetReferenced }
      : {}),
    ...(input.onRemoteTargetReleased !== undefined
      ? { onRemoteTargetReleased: input.onRemoteTargetReleased }
      : {}),
    ...(input.onChanged !== undefined ? { onChanged: input.onChanged } : {}),
    publishWakeEvent: wake => {
      input.publishWakeControlEvent({
        scope: DEVICE_HOST_SCOPE,
        source: 'trigger.fired',
        summary: `${wake.summary}\n${wake.instruction}`,
        dedupeKey: `trigger:${wake.triggerId}`,
        ...(wake.chatId !== undefined ? { chatId: wake.chatId } : {}),
        ...(wake.deviceId !== undefined ? { deviceId: wake.deviceId } : {}),
        triggerChainId: wake.chainId,
        triggerDepth: wake.chainDepth,
        ...(wake.taintSources !== undefined && wake.taintSources.length > 0
          ? { taintSources: [...wake.taintSources] }
          : {}),
        ...(wake.autoChainDepth !== undefined && wake.autoChainDepth > 0
          ? { autoChainDepth: wake.autoChainDepth }
          : {}),
        at: input.now().toISOString(),
      })
    },
    now: input.now,
    logger: input.logger,
  })
}
