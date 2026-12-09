import type {
  HostAgentReplyContext,
  HostAgentStateBoard,
  HostAgentTaskRef,
  HostAgentToolCallInfo,
  TaskConfirmationCategory,
} from '@starhive/protocol'

import type { TaskConfirmationStore } from './confirmationStore.js'
import type { HostControlEvent } from './eventBus.js'
import type { HostTaskBridge } from './taskBridge.js'
import type { HostTurnOrigin } from './types.js'

/**
 * 事件 Turn 结束后、Host 未显式调用 set_task_confirmation_state 时的兜底待确认类别。
 * `task.completed` 采用显式登记制（Opt-in）：子任务阶段性完成不再自动挂「待验收」，
 * 仅当 Host 判断确需用户介入时主动登记；其余高信号异常事件保留自动兜底。
 */
function confirmationCategoryForEvent(
  source: HostControlEvent['source'],
): TaskConfirmationCategory | null {
  switch (source) {
    case 'task.decision_needed':
      return 'decision_needed'
    case 'task.pr_merged':
      return 'recycle_confirm'
    case 'task.delivery_paused':
      return 'pr_merge'
    case 'task.ci_failed':
    case 'task.error':
      return 'ci_or_error'
    default:
      return null
  }
}

/**
 * 轮次正常结束后更新待确认状态机：
 * - 为显式登记的待确认项绑定最新汇报消息 seq；
 * - 用户引用回复对应的任务若未被重新标为待确认，将 replied 推进为 resolved；
 * - 后台事件 Turn 兜底挂起前检查目标任务是否处于非阻塞运行态或本轮刚被唤醒，避免误报。
 */
export async function reconcileTurnConfirmations(input: {
  confirmations: TaskConfirmationStore
  taskBridge: HostTaskBridge
  origin: HostTurnOrigin
  replyTo?: HostAgentReplyContext
  triggerEvents?: readonly HostControlEvent[]
  touchedConfirmations: ReadonlyMap<string, 'awaiting_confirmation' | 'resolved'>
  archivedChats: ReadonlySet<string>
  wokenChats: ReadonlySet<string>
  reportSeq: number
  nowIso: string
}): Promise<void> {
  const {
    confirmations,
    taskBridge,
    origin,
    replyTo,
    triggerEvents,
    touchedConfirmations,
    archivedChats,
    wokenChats,
    reportSeq,
    nowIso,
  } = input

  for (const [cid, st] of touchedConfirmations.entries()) {
    if (st === 'awaiting_confirmation') {
      confirmations.attachReportSeq(cid, reportSeq, nowIso)
    }
  }
  if (origin === 'user' && replyTo?.taskRef !== undefined) {
    const targetCid = replyTo.taskRef.chatId
    if (touchedConfirmations.get(targetCid) !== 'awaiting_confirmation') {
      confirmations.resolveIfReplied(targetCid, nowIso)
    }
  }
  if (origin !== 'event' || triggerEvents === undefined) return

  const runningCache = new Map<string, boolean>()
  const isRunningOrWoken = async (chatId: string): Promise<boolean> => {
    if (wokenChats.has(chatId)) return true
    const cached = runningCache.get(chatId)
    if (cached !== undefined) return cached
    const active = await taskBridge.isTaskActivelyRunning(chatId)
    runningCache.set(chatId, active)
    return active
  }

  for (const ev of triggerEvents) {
    if (ev.chatId === undefined || ev.projectPath === undefined) continue
    if (archivedChats.has(ev.chatId)) continue
    const touched = touchedConfirmations.get(ev.chatId)
    if (touched === 'resolved') continue
    if (touched === 'awaiting_confirmation') {
      confirmations.attachReportSeq(ev.chatId, reportSeq, nowIso)
      continue
    }
    const category = confirmationCategoryForEvent(ev.source)
    if (category === null) continue
    // 目标任务已处于活跃运行态或本轮刚被唤醒时，跳过非阻塞类事件的自动兜底挂起（仍保留 Host 显式登记）
    if (category !== 'decision_needed' && (await isRunningOrWoken(ev.chatId))) {
      continue
    }
    confirmations.upsertPending(
      {
        taskRef: {
          chatId: ev.chatId,
          title: ev.taskTitle ?? ev.chatId,
          projectPath: ev.projectPath,
          ...(ev.branch !== undefined ? { branch: ev.branch } : {}),
          ...(ev.deviceId !== undefined ? { deviceId: ev.deviceId } : {}),
          ...(ev.deviceHostname !== undefined ? { deviceHostname: ev.deviceHostname } : {}),
        },
        category,
        summary: ev.summary,
        reportSeq,
      },
      nowIso,
    )
  }
}

export function extractArchivedChatIdsFromToolCalls(
  toolCalls: readonly HostAgentToolCallInfo[],
): Set<string> {
  const archived = new Set<string>()
  for (const call of toolCalls) {
    if (call.isError) continue
    if (call.name !== 'archive_task' && call.name !== 'merge_task_local') continue
    let chatId: string | undefined
    try {
      const parsed = JSON.parse(call.inputJson) as Record<string, unknown>
      if (typeof parsed.chatId === 'string' && parsed.chatId.trim().length > 0) {
        chatId = parsed.chatId.trim()
      }
    } catch {
      continue
    }
    if (chatId === undefined) continue
    let out: Record<string, unknown> | null = null
    if (call.outputText !== undefined) {
      try {
        const parsedOut: unknown = JSON.parse(call.outputText)
        if (parsedOut !== null && typeof parsedOut === 'object' && !Array.isArray(parsedOut)) {
          out = parsedOut as Record<string, unknown>
        }
      } catch {
        // 忽略非 JSON 返回
      }
    }
    if (call.name === 'archive_task') {
      if (out === null || out.ok !== false) archived.add(chatId)
    } else if (out?.archived === true) {
      archived.add(chatId)
    }
  }
  return archived
}

export function extractChatIdsFromToolCalls(toolCalls: readonly HostAgentToolCallInfo[]): string[] {
  const ids: string[] = []
  for (const call of toolCalls) {
    try {
      const parsed = JSON.parse(call.inputJson) as Record<string, unknown>
      if (typeof parsed.chatId === 'string' && parsed.chatId.trim().length > 0) {
        ids.push(parsed.chatId.trim())
      }
    } catch {
      // 忽略非 JSON 入参
    }
    if (call.outputText !== undefined && !call.isError) {
      try {
        const out = JSON.parse(call.outputText) as Record<string, unknown>
        if (typeof out.chatId === 'string' && out.chatId.trim().length > 0) {
          ids.push(out.chatId.trim())
        }
        if (typeof out.taskChatId === 'string' && out.taskChatId.trim().length > 0) {
          ids.push(out.taskChatId.trim())
        }
      } catch {
        // 忽略非 JSON 返回
      }
    }
  }
  return ids
}

/** 确定性提取本轮活跃关联 Task 列表（排除本轮归档及已归档/关闭的历史任务），供正常收尾与中途报错复用。 */
export async function collectTurnRelatedTasks(input: {
  board?: HostAgentStateBoard
  taskBridge: HostTaskBridge
  resolveTrackedTaskRef?: (chatId: string) => HostAgentTaskRef | null
  archivedChats: ReadonlySet<string>
  toolCalls: readonly HostAgentToolCallInfo[]
  extraToolCalls?: readonly HostAgentToolCallInfo[]
  replyTo?: HostAgentReplyContext
  triggerEvents?: readonly HostControlEvent[]
  touchedConfirmations: ReadonlyMap<string, 'awaiting_confirmation' | 'resolved'>
}): Promise<HostAgentTaskRef[]> {
  const effectiveArchivedChats = new Set<string>([
    ...input.archivedChats,
    ...extractArchivedChatIdsFromToolCalls(input.toolCalls),
    ...(input.extraToolCalls !== undefined ? extractArchivedChatIdsFromToolCalls(input.extraToolCalls) : []),
  ])
  const activeBoardById = new Map((input.board?.activeTasks ?? []).map(t => [t.chatId, t]))
  const relatedById = new Map<string, HostAgentTaskRef>()
  const tryAddRelated = async (cid: string, fallbackRef?: HostAgentTaskRef): Promise<void> => {
    if (effectiveArchivedChats.has(cid) || relatedById.has(cid)) return
    const digest = activeBoardById.get(cid)
    if (digest !== undefined) {
      relatedById.set(cid, {
        chatId: digest.chatId,
        title: digest.title,
        projectPath: digest.projectPath,
        ...(digest.branch !== undefined ? { branch: digest.branch } : {}),
        ...(digest.deviceId !== undefined ? { deviceId: digest.deviceId } : {}),
        ...(digest.deviceHostname !== undefined ? { deviceHostname: digest.deviceHostname } : {}),
      })
      return
    }
    const ref =
      (await input.taskBridge.resolveTaskRef(cid, { activeOnly: true })) ??
      input.resolveTrackedTaskRef?.(cid) ??
      null
    if (ref !== null) relatedById.set(cid, fallbackRef ?? ref)
  }
  if (input.replyTo?.taskRef !== undefined) {
    await tryAddRelated(input.replyTo.taskRef.chatId, input.replyTo.taskRef)
  }
  for (const ev of input.triggerEvents ?? []) {
    if (ev.chatId !== undefined && ev.projectPath !== undefined) {
      await tryAddRelated(ev.chatId, {
        chatId: ev.chatId,
        title: ev.taskTitle ?? ev.chatId,
        projectPath: ev.projectPath,
        ...(ev.branch !== undefined ? { branch: ev.branch } : {}),
        ...(ev.deviceId !== undefined ? { deviceId: ev.deviceId } : {}),
        ...(ev.deviceHostname !== undefined ? { deviceHostname: ev.deviceHostname } : {}),
      })
    }
  }
  const candidateIds = new Set<string>([
    ...extractChatIdsFromToolCalls(input.toolCalls),
    ...(input.extraToolCalls !== undefined ? extractChatIdsFromToolCalls(input.extraToolCalls) : []),
    ...input.touchedConfirmations.keys(),
  ])
  for (const cid of candidateIds) {
    await tryAddRelated(cid)
  }
  return [...relatedById.values()].slice(0, 16)
}
