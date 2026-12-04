import type { BrokerEvtBody, HostAgentScope } from '@starhive/protocol'

import { readChatMeta } from '../chat/log.js'
import { normalizeProjectPath } from './store.js'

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
  resolvedSummary?: string
}

/**
 * 捕获子任务会话中的实时交互结果（审批批复 / 提问作答 / 状态变更），
 * 让上层 Project Host Agent 与 Device Host Agent 0 延迟感知（不消耗 LLM token）。
 */
export async function inspectSubtaskSyncEvent(
  brokerRoot: string,
  body: BrokerEvtBody<'chat.event'>,
  isIgnoredChat?: (chatId: string) => boolean,
): Promise<SubtaskDecisionSyncResult | null> {
  if (body.subscriptionId !== undefined) return null
  if (isIgnoredChat?.(body.chatId) === true) return null

  const ev = body.event
  const isDecisionRes = ev.type === 'approval_res' || ev.type === 'question_res'
  const isBoardAffecting =
    isDecisionRes ||
    ev.type === 'approval_req' ||
    ev.type === 'question_req' ||
    ev.type === 'turn_state'
  if (!isBoardAffecting) return null

  const meta = await readChatMeta(brokerRoot, body.chatId).catch(() => null)
  if (meta === null || meta.archived === true) return null
  const scope: HostAgentScope = {
    kind: 'project',
    projectPath: normalizeProjectPath(meta.projectPath ?? meta.cwd),
  }

  if (!isDecisionRes) return { scope }

  const title = meta.title ?? meta.chatId
  if (ev.type === 'approval_res') {
    const label =
      ev.decision !== undefined
        ? (DECISION_LABELS[ev.decision] ?? ev.decision)
        : ev.status === 'expired'
          ? '已过期'
          : ev.status
    const notePart = ev.note && ev.note.trim().length > 0 ? `（${ev.note.trim().slice(0, 120)}）` : ''
    return {
      scope,
      resolvedSummary: `任务「${title}」(${meta.chatId}) 审批已处理：${label}${notePart}`,
    }
  }

  const qLabel = QUESTION_STATUS_LABELS[ev.status] ?? ev.status
  const ansPart =
    ev.summary && ev.summary.trim().length > 0 ? `（${ev.summary.trim().slice(0, 160)}）` : ''
  return {
    scope,
    resolvedSummary: `任务「${title}」(${meta.chatId}) 提问已处理：${qLabel}${ansPart}`,
  }
}

export async function syncSubtaskEventToHosts(
  brokerRoot: string,
  body: BrokerEvtBody<'chat.event'>,
  deps: {
    isIgnoredChat?: (chatId: string) => boolean
    isManagedScope: (scope: HostAgentScope) => boolean
    recordResolution: (scope: HostAgentScope, summary: string) => void
    broadcastState: (scope: HostAgentScope) => Promise<void>
  },
): Promise<void> {
  const sync = await inspectSubtaskSyncEvent(brokerRoot, body, deps.isIgnoredChat)
  if (sync === null || !deps.isManagedScope(sync.scope)) return
  if (sync.resolvedSummary !== undefined) {
    deps.recordResolution(sync.scope, sync.resolvedSummary)
  }
  await deps.broadcastState(sync.scope)
}
