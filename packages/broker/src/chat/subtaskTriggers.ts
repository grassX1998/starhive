import {
  DEFAULT_NODE_VERSION_TIMEOUT_SECONDS,
  MAX_SELF_WAKEUPS_PENDING_PER_TASK,
  MAX_SELF_WAKEUPS_TOTAL_PER_TASK,
  MAX_SUBTASK_ALERT_REARMS,
  MIN_NODE_VERSION_TIMEOUT_SECONDS,
  MIN_SELF_WAKEUP_DELAY_SECONDS,
  MAX_SELF_WAKEUP_DELAY_SECONDS,
  TASK_TRIGGER_EVENTS,
  type TaskTriggerCategory,
  type TaskTriggerEvent,
  type TaskTriggerRecord,
  type TaskTriggerRunRecord,
  type TaskTriggerTargetRef,
} from '@starhive/protocol'

import { ChatOpError } from './errors.js'

export const DEFAULT_SUBTASK_TERMINAL_EVENTS: readonly TaskTriggerEvent[] = [
  'pr_merged',
  'archived',
]

export const DEFAULT_SUBTASK_ALERT_EVENTS: readonly TaskTriggerEvent[] = [
  'delivery_paused',
  'ci_failed',
  'error',
  'decision_needed',
]

const TERMINAL_EVENT_SET = new Set<TaskTriggerEvent>(['pr_merged', 'archived'])

export interface SubtaskTriggerBackend {
  upsertTrigger(
    input: {
      name: string
      when:
        | { kind: 'timer'; delaySeconds: number }
        | { kind: 'task_event'; target: TaskTriggerTargetRef; on: TaskTriggerEvent[] }
        | {
            kind: 'node_version'
            nodeId?: string
            baselineVersion?: string
            expectedMinVersion?: string
          }
      then: {
        kind: 'send_to_task'
        target: TaskTriggerTargetRef
        text: string
        delivery: 'queue' | 'steer'
        includeSourceContext: boolean
      }
      expiresInHours?: number
      expiresInSeconds?: number
      onExpire?: 'silent' | 'wake_bot' | 'send_to_task'
      idempotencyKey?: string
      ownerChatId?: string
      category?: TaskTriggerCategory
      subtaskLinkId?: string
    },
    ctx: { origin: 'user' | 'event' },
  ): Promise<{ trigger: TaskTriggerRecord; warning?: string }>
  listTriggers(filter?: {
    status?: TaskTriggerRecord['status'] | 'all'
    ownerChatId?: string
    category?: TaskTriggerCategory
    subtaskLinkId?: string
    limit?: number
  }): TaskTriggerRecord[]
  countRuns(filter: {
    ownerChatId?: string
    category?: TaskTriggerCategory
    outcomes?: readonly TaskTriggerRunRecord['outcome'][]
  }): number
  cancelTriggers(input: {
    triggerId?: string
    chatId?: string
    ownerChatId?: string
    category?: TaskTriggerCategory
    subtaskLinkId?: string
    reason?: string
  }): string[]
  getNodeVersion?: (nodeId?: string) => string | null
  trackRemoteTask?: (input: {
    deviceId: string
    chatId: string
    projectPath: string
    title: string
  }) => void
  untrackRemoteTask?: (deviceId: string, chatId: string) => void
}

function isPendingStatus(status: TaskTriggerRecord['status']): boolean {
  return status === 'pending' || status === 'delayed'
}

export function parseNotifyOnEvents(raw: unknown): {
  terminalEvents: TaskTriggerEvent[]
  alertEvents: TaskTriggerEvent[]
} {
  if (raw === undefined) {
    return {
      terminalEvents: [...DEFAULT_SUBTASK_TERMINAL_EVENTS],
      alertEvents: [...DEFAULT_SUBTASK_ALERT_EVENTS],
    }
  }
  if (!Array.isArray(raw)) {
    throw new ChatOpError('BAD_REQUEST', 'notifyOn 必须为事件名称数组')
  }
  const valid = new Set<string>(TASK_TRIGGER_EVENTS)
  const deduped: TaskTriggerEvent[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !valid.has(item)) {
      throw new ChatOpError(
        'BAD_REQUEST',
        `notifyOn 包含无效事件：${String(item)}（允许：${TASK_TRIGGER_EVENTS.join(', ')}）`,
      )
    }
    const ev = item as TaskTriggerEvent
    if (!deduped.includes(ev)) deduped.push(ev)
  }
  return {
    terminalEvents: deduped.filter(ev => TERMINAL_EVENT_SET.has(ev)),
    alertEvents: deduped.filter(ev => !TERMINAL_EVENT_SET.has(ev)),
  }
}

function buildTerminalPrompt(params: {
  linkId: string
  childChatId: string
  projectPath: string
  nodeId?: string
}): string {
  const nodeTag = params.nodeId !== undefined ? `, nodeId=${params.nodeId}` : ''
  return [
    '[Starhive Subtask 生命周期通知 · 终态]',
    `下属 Subtask（linkId=${params.linkId}, chatId=${params.childChatId}${nodeTag}, project=${params.projectPath}）已到达终态事件：{{source.event}}。`,
    '{{sources.all}}',
    '请核查上述上下文（PR 状态、最新结论与变更文件）：',
    '- 若 PR 已合并（pr_merged），请确认子任务已归档（未归档可调 archive_subtask）并推进发版等待与生产验证（需等待发版或节点重启时，请使用 schedule_self_wakeup 释放会话，禁止 shell sleep 轮询）。',
    '- 若已被归档（archived），请核对交付结果并推进父任务收口。',
  ].join('\n')
}

function buildAlertPrompt(params: {
  linkId: string
  childChatId: string
  projectPath: string
  nodeId?: string
}): string {
  const nodeTag = params.nodeId !== undefined ? `, nodeId=${params.nodeId}` : ''
  return [
    '[Starhive Subtask 生命周期通知 · 需介入/关注]',
    `下属 Subtask（linkId=${params.linkId}, chatId=${params.childChatId}${nodeTag}, project=${params.projectPath}）触发事件：{{source.event}}。`,
    '{{sources.all}}',
    '请调用 get_subtask_detail 查看详情与失败/暂停原因：',
    '- 若可自主纠偏（补充契约、修复指导或恢复托管），请调用 send_to_subtask 下发指令并结束本轮继续等待；',
    '- 若涉及高风险冲突或需用户拍板，请整理选项通过原生问题卡请示用户。',
  ].join('\n')
}

export async function attachSubtaskLifecycleTriggers(
  backend: SubtaskTriggerBackend,
  params: {
    parentChatId: string
    linkId: string
    childChatId: string
    targetNodeId: string
    selfNodeId: string
    projectPath: string
    title: string
    notifyOn?: unknown
  },
): Promise<{ triggerIds: string[]; terminalEvents: TaskTriggerEvent[]; alertEvents: TaskTriggerEvent[] }> {
  const { terminalEvents, alertEvents } = parseNotifyOnEvents(params.notifyOn)
  const isRemote = params.targetNodeId !== params.selfNodeId
  const childTarget: TaskTriggerTargetRef = {
    chatId: params.childChatId,
    ...(isRemote ? { deviceId: params.targetNodeId } : {}),
  }
  const triggerIds: string[] = []

  if (isRemote) {
    backend.trackRemoteTask?.({
      deviceId: params.targetNodeId,
      chatId: params.childChatId,
      projectPath: params.projectPath,
      title: params.title,
    })
  }

  if (terminalEvents.length > 0) {
    const res = await backend.upsertTrigger(
      {
        name: `Subtask终态:${params.title.slice(0, 60)}`,
        when: { kind: 'task_event', target: childTarget, on: terminalEvents },
        then: {
          kind: 'send_to_task',
          target: { chatId: params.parentChatId },
          text: buildTerminalPrompt({
            linkId: params.linkId,
            childChatId: params.childChatId,
            projectPath: params.projectPath,
            ...(isRemote ? { nodeId: params.targetNodeId } : {}),
          }),
          delivery: 'queue',
          includeSourceContext: true,
        },
        onExpire: 'silent',
        idempotencyKey: `subtask-term:${params.parentChatId}:${params.linkId}`,
        ownerChatId: params.parentChatId,
        category: 'subtask_terminal',
        subtaskLinkId: params.linkId,
      },
      { origin: 'user' },
    )
    triggerIds.push(res.trigger.id)
  }

  if (alertEvents.length > 0) {
    const res = await backend.upsertTrigger(
      {
        name: `Subtask告警:${params.title.slice(0, 60)}`,
        when: { kind: 'task_event', target: childTarget, on: alertEvents },
        then: {
          kind: 'send_to_task',
          target: { chatId: params.parentChatId },
          text: buildAlertPrompt({
            linkId: params.linkId,
            childChatId: params.childChatId,
            projectPath: params.projectPath,
            ...(isRemote ? { nodeId: params.targetNodeId } : {}),
          }),
          delivery: 'queue',
          includeSourceContext: true,
        },
        onExpire: 'silent',
        idempotencyKey: `subtask-alert:${params.parentChatId}:${params.linkId}:r0`,
        ownerChatId: params.parentChatId,
        category: 'subtask_alert',
        subtaskLinkId: params.linkId,
      },
      { origin: 'user' },
    )
    triggerIds.push(res.trigger.id)
  }

  return { triggerIds, terminalEvents, alertEvents }
}

/** 父任务调用 send_to_subtask 纠偏后，若原 Alert 触发器已消费且未超重武装上限，则自动补挂。 */
export async function rearmSubtaskAlertTrigger(
  backend: SubtaskTriggerBackend,
  params: {
    parentChatId: string
    linkId: string
    childChatId: string
    targetNodeId: string
    selfNodeId: string
    projectPath: string
    title: string
  },
): Promise<{ rearmed: boolean; triggerId?: string; rearmCount: number }> {
  const existing = backend.listTriggers({
    ownerChatId: params.parentChatId,
    subtaskLinkId: params.linkId,
    category: 'subtask_alert',
  })
  if (existing.some(t => isPendingStatus(t.status))) {
    return { rearmed: false, rearmCount: existing.length }
  }
  // 仅当之前至少挂载过一次 Alert 触发器时才自动重武装（尊重 autoNotifyParent=false）
  if (existing.length === 0) {
    return { rearmed: false, rearmCount: 0 }
  }
  const consumedCount = existing.filter(t => t.status === 'fired' || t.status === 'failed').length
  if (consumedCount >= MAX_SUBTASK_ALERT_REARMS) {
    return { rearmed: false, rearmCount: consumedCount }
  }
  const latestEvents =
    existing[0]?.when.kind === 'task_event' ? existing[0].when.on : [...DEFAULT_SUBTASK_ALERT_EVENTS]
  const isRemote = params.targetNodeId !== params.selfNodeId
  const childTarget: TaskTriggerTargetRef = {
    chatId: params.childChatId,
    ...(isRemote ? { deviceId: params.targetNodeId } : {}),
  }
  const res = await backend.upsertTrigger(
    {
      name: `Subtask告警:${params.title.slice(0, 60)}`,
      when: { kind: 'task_event', target: childTarget, on: [...latestEvents] },
      then: {
        kind: 'send_to_task',
        target: { chatId: params.parentChatId },
        text: buildAlertPrompt({
          linkId: params.linkId,
          childChatId: params.childChatId,
          projectPath: params.projectPath,
          ...(isRemote ? { nodeId: params.targetNodeId } : {}),
        }),
        delivery: 'queue',
        includeSourceContext: true,
      },
      onExpire: 'silent',
      idempotencyKey: `subtask-alert:${params.parentChatId}:${params.linkId}:r${existing.length}`,
      ownerChatId: params.parentChatId,
      category: 'subtask_alert',
      subtaskLinkId: params.linkId,
    },
    { origin: 'user' },
  )
  return { rearmed: true, triggerId: res.trigger.id, rearmCount: consumedCount + 1 }
}

export function cleanupSubtaskTriggers(
  backend: SubtaskTriggerBackend,
  params: {
    parentChatId: string
    linkId: string
    targetNodeId: string
    selfNodeId: string
    childChatId: string
    reason: string
  },
): string[] {
  const cancelled = backend.cancelTriggers({
    ownerChatId: params.parentChatId,
    subtaskLinkId: params.linkId,
    reason: params.reason,
  })
  if (params.targetNodeId !== params.selfNodeId) {
    backend.untrackRemoteTask?.(params.targetNodeId, params.childChatId)
  }
  return cancelled
}

export function cleanupChatTriggersOnClose(
  backend: SubtaskTriggerBackend,
  chatId: string,
  reason = '会话已关闭或归档，自动清理关联触发器',
): string[] {
  return backend.cancelTriggers({ ownerChatId: chatId, reason })
}

export function cleanupSelfWakeupsOnUserActivity(
  backend: SubtaskTriggerBackend,
  chatId: string,
  reason = '用户已介入当前会话，自动取消挂起的自唤醒触发器',
): string[] {
  return backend.cancelTriggers({ ownerChatId: chatId, category: 'self_wakeup', reason })
}

export interface ScheduleSelfWakeupArgs {
  mode?: string
  delaySeconds?: unknown
  nodeId?: unknown
  expectedMinVersion?: unknown
  timeoutSeconds?: unknown
  reason?: unknown
  prompt?: unknown
  idempotencyKey?: unknown
}

function asFiniteInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.trunc(value)
}

function asTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const t = value.trim()
  return t.length > 0 ? t : undefined
}

export function computeSelfWakeupBudget(backend: SubtaskTriggerBackend, chatId: string): {
  maxPending: number
  maxTotal: number
  pendingCount: number
  usedCount: number
  remaining: number
} {
  const all = backend.listTriggers({ ownerChatId: chatId, category: 'self_wakeup' })
  const pendingCount = all.filter(t => isPendingStatus(t.status)).length
  const usedCount = backend.countRuns({
    ownerChatId: chatId,
    category: 'self_wakeup',
    outcomes: ['fired', 'expired'],
  })
  const remaining = Math.max(0, MAX_SELF_WAKEUPS_TOTAL_PER_TASK - usedCount - pendingCount)
  return {
    maxPending: MAX_SELF_WAKEUPS_PENDING_PER_TASK,
    maxTotal: MAX_SELF_WAKEUPS_TOTAL_PER_TASK,
    pendingCount,
    usedCount,
    remaining,
  }
}

export async function handleScheduleSelfWakeup(
  backend: SubtaskTriggerBackend,
  callerChatId: string,
  args: ScheduleSelfWakeupArgs,
): Promise<Record<string, unknown>> {
  const mode = asTrimmed(args.mode) ?? 'timer'
  if (mode !== 'timer' && mode !== 'node_version') {
    throw new ChatOpError('BAD_REQUEST', `无效的自唤醒模式 mode=${mode}（可选 timer / node_version）`)
  }
  const reason = asTrimmed(args.reason)
  if (reason === undefined) {
    throw new ChatOpError('BAD_REQUEST', '缺少必填参数 reason（请说明等待原因）')
  }
  const prompt = asTrimmed(args.prompt)
  if (prompt === undefined) {
    throw new ChatOpError('BAD_REQUEST', '缺少必填参数 prompt（唤醒后交给自己的检查清单或后续步骤）')
  }
  const rawKey = asTrimmed(args.idempotencyKey)
  const scopedKey = rawKey !== undefined ? `self-wakeup:${callerChatId}:${rawKey}` : undefined

  const existingAll = backend.listTriggers({ ownerChatId: callerChatId, category: 'self_wakeup' })
  if (scopedKey !== undefined) {
    const existingPending = existingAll.find(
      t => t.idempotencyKey === scopedKey && isPendingStatus(t.status),
    )
    if (existingPending !== undefined) {
      return {
        reused: true,
        triggerId: existingPending.id,
        mode: existingPending.when.kind,
        status: existingPending.status,
        ...(existingPending.when.kind === 'timer' ? { fireAt: existingPending.when.fireAt } : {}),
        ...(existingPending.expiresAt !== undefined ? { expiresAt: existingPending.expiresAt } : {}),
        budget: computeSelfWakeupBudget(backend, callerChatId),
      }
    }
    const existingTerminal = existingAll.find(
      t => t.idempotencyKey === scopedKey && t.status !== 'cancelled',
    )
    if (existingTerminal !== undefined) {
      throw new ChatOpError(
        'CONFLICT',
        `idempotencyKey="${rawKey}" 已被历史自唤醒（triggerId=${existingTerminal.id}，状态=${existingTerminal.status}）占用，请更换新的 idempotencyKey`,
      )
    }
  }

  const budget = computeSelfWakeupBudget(backend, callerChatId)
  if (budget.pendingCount >= MAX_SELF_WAKEUPS_PENDING_PER_TASK) {
    throw new ChatOpError(
      'BAD_REQUEST',
      `当前会话挂起的自唤醒数量已达上限（${MAX_SELF_WAKEUPS_PENDING_PER_TASK}），请先使用 cancel_self_wakeup 取消旧规则`,
    )
  }
  if (budget.usedCount + budget.pendingCount >= MAX_SELF_WAKEUPS_TOTAL_PER_TASK) {
    throw new ChatOpError(
      'BAD_REQUEST',
      `当前会话自唤醒预算已用尽（累计上限 ${MAX_SELF_WAKEUPS_TOTAL_PER_TASK} 次，已触发 ${budget.usedCount} 次），请立即整理当前状态向用户汇报`,
    )
  }

  const seqNum = budget.usedCount + budget.pendingCount + 1
  if (mode === 'timer') {
    const delaySeconds = asFiniteInt(args.delaySeconds)
    if (
      delaySeconds === undefined ||
      delaySeconds < MIN_SELF_WAKEUP_DELAY_SECONDS ||
      delaySeconds > MAX_SELF_WAKEUP_DELAY_SECONDS
    ) {
      throw new ChatOpError(
        'BAD_REQUEST',
        `timer 模式 delaySeconds 必须在 ${MIN_SELF_WAKEUP_DELAY_SECONDS} ~ ${MAX_SELF_WAKEUP_DELAY_SECONDS} 秒之间`,
      )
    }
    const text = [
      `[Starhive 自唤醒通知 · 定时到期（第 ${seqNum}/${MAX_SELF_WAKEUPS_TOTAL_PER_TASK} 次预算）]`,
      `- 等待原因：${reason.slice(0, 300)}`,
      `- 延迟时长：${delaySeconds}s`,
      '',
      prompt.slice(0, 12_000),
    ].join('\n')
    const { trigger } = await backend.upsertTrigger(
      {
        name: `自唤醒:${reason.slice(0, 60)}`,
        when: { kind: 'timer', delaySeconds },
        then: {
          kind: 'send_to_task',
          target: { chatId: callerChatId },
          text,
          delivery: 'queue',
          includeSourceContext: false,
        },
        onExpire: 'silent',
        ...(scopedKey !== undefined ? { idempotencyKey: scopedKey } : {}),
        ownerChatId: callerChatId,
        category: 'self_wakeup',
      },
      { origin: 'user' },
    )
    return {
      reused: false,
      triggerId: trigger.id,
      mode: 'timer',
      status: trigger.status,
      ...(trigger.when.kind === 'timer' ? { fireAt: trigger.when.fireAt } : {}),
      budget: computeSelfWakeupBudget(backend, callerChatId),
    }
  }

  // mode === 'node_version'
  const nodeId = asTrimmed(args.nodeId)
  const expectedMinVersion = asTrimmed(args.expectedMinVersion)
  const timeoutSeconds = asFiniteInt(args.timeoutSeconds) ?? DEFAULT_NODE_VERSION_TIMEOUT_SECONDS
  if (
    timeoutSeconds < MIN_NODE_VERSION_TIMEOUT_SECONDS ||
    timeoutSeconds > MAX_SELF_WAKEUP_DELAY_SECONDS
  ) {
    throw new ChatOpError(
      'BAD_REQUEST',
      `node_version 模式 timeoutSeconds 必须在 ${MIN_NODE_VERSION_TIMEOUT_SECONDS} ~ ${MAX_SELF_WAKEUP_DELAY_SECONDS} 秒之间`,
    )
  }
  const baselineVersion = backend.getNodeVersion?.(nodeId) ?? null
  if (baselineVersion === null) {
    throw new ChatOpError(
      'BAD_REQUEST',
      `无法读取目标节点（${nodeId ?? '本机'}）当前版本号，请确认节点在线或改用 mode="timer"`,
    )
  }
  const text = [
    `（自唤醒预算：第 ${seqNum}/${MAX_SELF_WAKEUPS_TOTAL_PER_TASK} 次；等待原因：${reason.slice(0, 300)}）`,
    '',
    prompt.slice(0, 12_000),
  ].join('\n')
  const { trigger } = await backend.upsertTrigger(
    {
      name: `版本自唤醒:${reason.slice(0, 60)}`,
      when: {
        kind: 'node_version',
        ...(nodeId !== undefined ? { nodeId } : {}),
        baselineVersion,
        ...(expectedMinVersion !== undefined ? { expectedMinVersion } : {}),
      },
      then: {
        kind: 'send_to_task',
        target: { chatId: callerChatId },
        text,
        delivery: 'queue',
        includeSourceContext: false,
      },
      expiresInSeconds: timeoutSeconds,
      onExpire: 'send_to_task',
      ...(scopedKey !== undefined ? { idempotencyKey: scopedKey } : {}),
      ownerChatId: callerChatId,
      category: 'self_wakeup',
    },
    { origin: 'user' },
  )
  return {
    reused: false,
    triggerId: trigger.id,
    mode: 'node_version',
    status: trigger.status,
    baselineVersion,
    ...(expectedMinVersion !== undefined ? { expectedMinVersion } : {}),
    ...(trigger.expiresAt !== undefined ? { expiresAt: trigger.expiresAt } : {}),
    budget: computeSelfWakeupBudget(backend, callerChatId),
  }
}

export function handleListSelfWakeups(
  backend: SubtaskTriggerBackend,
  callerChatId: string,
): Record<string, unknown> {
  const all = backend.listTriggers({ ownerChatId: callerChatId, category: 'self_wakeup', limit: 20 })
  const pending = all.filter(t => isPendingStatus(t.status))
  const recent = all.filter(t => !isPendingStatus(t.status)).slice(0, 10)
  return {
    pending,
    recent,
    budget: computeSelfWakeupBudget(backend, callerChatId),
  }
}

export function handleCancelSelfWakeup(
  backend: SubtaskTriggerBackend,
  callerChatId: string,
  args: { triggerId?: unknown; reason?: unknown },
): Record<string, unknown> {
  const triggerId = asTrimmed(args.triggerId)
  const reason = asTrimmed(args.reason) ?? '任务主动取消自唤醒'
  const cancelledIds = backend.cancelTriggers({
    ...(triggerId !== undefined ? { triggerId } : {}),
    ownerChatId: callerChatId,
    category: 'self_wakeup',
    reason,
  })
  return {
    cancelledIds,
    budget: computeSelfWakeupBudget(backend, callerChatId),
  }
}
