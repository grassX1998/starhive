import {
  isExplicitBgToolCall,
  isInteractiveQuestionToolName,
  isSubagentToolCall,
  isTaskOwnedByBot,
  projectDisplayName,
  type BotTaskOwnershipFilter,
  type BrokerEvtBody,
  type ChatSummaryChangeTracker,
  type HostAgentScope,
} from '@starhive/protocol'

import { readChatMeta } from '../chat/log.js'
import { DEVICE_HOST_SCOPE, normalizeProjectPath } from './storeHelpers.js'

const DECISION_LABELS: Record<string, string> = {
  once: '允许本次',
  session: '本会话信任',
  reject: '已拒绝',
}

const QUESTION_STATUS_LABELS: Record<string, string> = {
  answered: '已回答',
  cancelled: '已跳过',
  expired: '已过期',
}

export interface SubtaskDecisionSyncResult {
  scope: HostAgentScope
  projectPath: string
  chatId: string
  requestId?: string
  resolvedSummary?: string
  /** 用户在子任务原会话内主动发消息或处理了审批/提问，表示已亲自介入处理。 */
  userHandledInSubtask?: boolean
  /** 子任务重新进入 running（新一轮执行开始），上一轮遗留的「待验收」/「PR 待确认」应失效。 */
  turnStarted?: boolean
}

/**
 * 捕获子任务会话中的实时交互结果（审批批复 / 提问作答 / 用户直接介入 / 状态变更），
 * 让单机 Host Agent 0 延迟感知（不消耗 LLM token），并自动消解待确认状态。
 */
async function inspectSubtaskSyncEvent(
  brokerRoot: string,
  body: BrokerEvtBody<'chat.event'>,
  isIgnoredChat?: (chatId: string) => boolean,
  summaryTracker?: ChatSummaryChangeTracker,
  botOwnership?: BotTaskOwnershipFilter,
): Promise<SubtaskDecisionSyncResult | null> {
  if (body.subscriptionId !== undefined) return null
  if (isIgnoredChat?.(body.chatId) === true) return null

  const ev = body.event
  const isDecisionRes =
    ev.type === 'approval_res' ||
    ev.type === 'question_res' ||
    ev.type === 'workspace_promotion_res' ||
    ev.type === 'workspace_promoted'
  const isUserDirectMsg = ev.type === 'message' && ev.message.role === 'user'
  let isBgTaskChange = false
  if (summaryTracker !== undefined) {
    const tracked = summaryTracker.observe(body.chatId, ev)
    if (ev.type === 'tool_call') isBgTaskChange = tracked
  } else if (
    ev.type === 'tool_call' &&
    ev.parentId === undefined &&
    !isInteractiveQuestionToolName(ev.name) &&
    (isSubagentToolCall(ev) || isExplicitBgToolCall(ev))
  ) {
    isBgTaskChange = true
  }
  const isBoardAffecting =
    isDecisionRes ||
    isUserDirectMsg ||
    isBgTaskChange ||
    ev.type === 'approval_req' ||
    ev.type === 'question_req' ||
    ev.type === 'workspace_promotion_req' ||
    ev.type === 'turn_state'
  if (!isBoardAffecting) return null

  const meta = await readChatMeta(brokerRoot, body.chatId).catch(() => null)
  if (meta === null || meta.archived === true || meta.parentTask !== undefined) return null
  if (botOwnership !== undefined && !isTaskOwnedByBot(meta.orchestrator, botOwnership)) return null
  const projectPath = normalizeProjectPath(meta.projectPath ?? meta.cwd)

  if (isUserDirectMsg) {
    return {
      scope: DEVICE_HOST_SCOPE,
      projectPath,
      chatId: meta.chatId,
      userHandledInSubtask: true,
    }
  }

  if (!isDecisionRes) {
    return {
      scope: DEVICE_HOST_SCOPE,
      projectPath,
      chatId: meta.chatId,
      ...(ev.type === 'turn_state' && ev.state === 'running' ? { turnStarted: true } : {}),
    }
  }

  const title = meta.title ?? meta.chatId
  const projTag = `[${projectDisplayName(projectPath)}] `
  if (ev.type === 'approval_res') {
    const label =
      ev.decision !== undefined
        ? (DECISION_LABELS[ev.decision] ?? ev.decision)
        : ev.status === 'expired'
          ? '已过期'
          : ev.status
    const notePart = ev.note && ev.note.trim().length > 0 ? `（${ev.note.trim().slice(0, 120)}）` : ''
    return {
      scope: DEVICE_HOST_SCOPE,
      projectPath,
      chatId: meta.chatId,
      requestId: ev.requestId,
      userHandledInSubtask: true,
      resolvedSummary: `${projTag}任务「${title}」(${meta.chatId}) 审批已处理：${label}${notePart}`,
    }
  }

  if (ev.type === 'workspace_promoted') {
    const branchPart = ev.branch !== undefined ? `（分支 ${ev.branch}）` : ''
    return {
      scope: DEVICE_HOST_SCOPE,
      projectPath,
      chatId: meta.chatId,
      ...(ev.requestId !== undefined ? { requestId: ev.requestId } : {}),
      userHandledInSubtask: true,
      resolvedSummary: `${projTag}任务「${title}」(${meta.chatId}) 工作区晋升已确认：已切换至 ${ev.toMode}${branchPart}`,
    }
  }

  if (ev.type === 'workspace_promotion_res') {
    const actionLabel = ev.action === 'reject' ? '驳回修改' : '关闭'
    const notePart =
      ev.note && ev.note.trim().length > 0 ? `（${ev.note.trim().slice(0, 160)}）` : ''
    return {
      scope: DEVICE_HOST_SCOPE,
      projectPath,
      chatId: meta.chatId,
      requestId: ev.requestId,
      userHandledInSubtask: true,
      resolvedSummary: `${projTag}任务「${title}」(${meta.chatId}) 晋升申请已${actionLabel}${notePart}`,
    }
  }

  const qLabel = QUESTION_STATUS_LABELS[ev.status] ?? ev.status
  const ansPart =
    ev.summary && ev.summary.trim().length > 0 ? `（${ev.summary.trim().slice(0, 160)}）` : ''
  return {
    scope: DEVICE_HOST_SCOPE,
    projectPath,
    chatId: meta.chatId,
    requestId: ev.requestId,
    userHandledInSubtask: true,
    resolvedSummary: `${projTag}任务「${title}」(${meta.chatId}) 提问已处理：${qLabel}${ansPart}`,
  }
}

export async function syncSubtaskEventToHosts(
  brokerRoot: string,
  body: BrokerEvtBody<'chat.event'>,
  deps: {
    isIgnoredChat?: (chatId: string) => boolean
    summaryTracker?: ChatSummaryChangeTracker
    botOwnership?: BotTaskOwnershipFilter
    isManagedProject: (projectPath: string) => boolean
    recordResolution: (info: {
      projectPath: string
      chatId: string
      requestId?: string
      summary: string
    }) => void
    resolveConfirmation?: (chatId: string) => void
    /** 子任务新一轮执行开始时清除遗留「待验收 / PR 待确认」，不影响 decision_needed / ci_or_error。 */
    clearStaleReview?: (chatId: string) => void
    broadcastState: () => Promise<void>
  },
): Promise<void> {
  const sync = await inspectSubtaskSyncEvent(
    brokerRoot,
    body,
    deps.isIgnoredChat,
    deps.summaryTracker,
    deps.botOwnership,
  )
  if (sync === null || !deps.isManagedProject(sync.projectPath)) return
  if (sync.userHandledInSubtask) {
    deps.resolveConfirmation?.(sync.chatId)
  } else if (sync.turnStarted) {
    deps.clearStaleReview?.(sync.chatId)
  }
  if (sync.resolvedSummary !== undefined) {
    deps.recordResolution({
      projectPath: sync.projectPath,
      chatId: sync.chatId,
      ...(sync.requestId !== undefined ? { requestId: sync.requestId } : {}),
      summary: sync.resolvedSummary,
    })
  }
  await deps.broadcastState()
}
