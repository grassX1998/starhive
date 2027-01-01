import {
  isHighPriorityTaskConfirmation,
  type HostAgentLastAssistantReply,
  type HostAgentTaskConfirmation,
} from '@starhive/protocol'

import {
  isAutoFixingCi,
  resolveAttentionChatTarget,
  waitingKindLabel,
  type InboxChatApprovalPreview,
  type UnifiedAttentionItem,
} from '../components/sidebar/taskQueue'
import { KIND_LABEL } from '../copy'
import type { DesktopAttentionNotificationPayload } from '../lib/clientBridge'

export const BASE_TITLE = 'Starhive'
export const ATTENTION_NOTIFICATION_COALESCE_MS = 3_000
export const DEFAULT_NOTIFIED_CONFIRM_STORAGE_KEY = 'starhive:attention-notified-confirm-keys:v1'
const MAX_PERSISTED_CONFIRM_KEYS = 200

export type AttentionNotificationCategory =
  | 'task_confirmation'
  | 'decision'
  | 'mission_attention'
  | 'chat:ci_failed'
  | 'join_request'
  | 'plan_approval'

const CATEGORY_MERGED_LABEL: Record<AttentionNotificationCategory, string> = {
  task_confirmation: '待确认事项',
  decision: '待审批',
  mission_attention: 'Mission 待决策/异常',
  'chat:ci_failed': 'CI 失败',
  join_request: '新设备入域申请',
  plan_approval: '高危方案待审',
}

export function formatAttentionDocumentTitle(count: number): string {
  return count > 0 ? `(${count}) ${BASE_TITLE}` : BASE_TITLE
}

export function taskConfirmationNotificationId(
  botId: string,
  confirmation: Pick<HostAgentTaskConfirmation, 'taskRef' | 'reportSeq' | 'createdAt'>,
): string {
  return `confirm:${botId}:${confirmation.taskRef.chatId}:${confirmation.reportSeq ?? confirmation.createdAt}`
}

export function botReplyNotificationId(botId: string, seq: number): string {
  return `reply:${botId}:${seq}`
}

export function buildBotReplyNotification(
  botId: string,
  botLabel: string,
  reply: HostAgentLastAssistantReply,
): DesktopAttentionNotificationPayload | null {
  const normalized = reply.preview.replace(/\s+/g, ' ').trim()
  if (reply.seq <= 0 || normalized.length === 0) return null
  const body = normalized.length <= 160 ? normalized : `${normalized.slice(0, 159)}…`
  return {
    id: botReplyNotificationId(botId, reply.seq),
    title: `${reply.origin === 'event' ? '任务汇报' : '新回复'} · ${botLabel}`,
    body,
    channel: 'replies',
    target: {
      kind: 'bot',
      botId,
      reportSeq: reply.seq,
    },
  }
}

function formatTaskConfirmationBody(confirmation: HostAgentTaskConfirmation): string {
  const summary = confirmation.summary.trim()
  const taskTitle = confirmation.taskRef.title.trim()
  const combined =
    summary.length > 0 && taskTitle.length > 0 && !summary.startsWith(taskTitle)
      ? `${taskTitle}：${summary}`
      : summary || taskTitle || '有新的任务汇报待确认'
  return combined.length <= 160 ? combined : `${combined.slice(0, 159)}…`
}

export function buildTaskConfirmationNotification(
  botId: string,
  botLabel: string,
  confirmation: HostAgentTaskConfirmation,
): DesktopAttentionNotificationPayload | null {
  if (confirmation.state !== 'pending') return null
  if (!isHighPriorityTaskConfirmation(confirmation)) return null
  return {
    id: taskConfirmationNotificationId(botId, confirmation),
    title: `待确认 · ${botLabel}`,
    body: formatTaskConfirmationBody(confirmation),
    channel: 'confirmations',
    target: {
      kind: 'bot',
      botId,
      ...(confirmation.reportSeq !== undefined ? { reportSeq: confirmation.reportSeq } : {}),
      confirmationId: confirmation.id,
      chatId: confirmation.taskRef.chatId,
    },
  }
}

export interface ActiveTaskConfirmationNotification {
  id: string
  botId: string
  confirmation: HostAgentTaskConfirmation
  payload: DesktopAttentionNotificationPayload
}

export function collectHighPriorityTaskConfirmationNotifications(params: {
  confirmationsByBotId?: Readonly<Record<string, readonly HostAgentTaskConfirmation[]>>
  botLabelsById?: Readonly<Record<string, string>>
  offlineBotIds?: ReadonlySet<string>
}): ActiveTaskConfirmationNotification[] {
  const { confirmationsByBotId, botLabelsById, offlineBotIds } = params
  if (confirmationsByBotId === undefined) return []
  const result: ActiveTaskConfirmationNotification[] = []
  const seen = new Set<string>()
  for (const [botId, list] of Object.entries(confirmationsByBotId)) {
    if (offlineBotIds?.has(botId) === true) continue
    const botLabel = botLabelsById?.[botId] ?? botId
    for (const confirmation of list) {
      const payload = buildTaskConfirmationNotification(botId, botLabel, confirmation)
      if (payload === null || seen.has(payload.id)) continue
      seen.add(payload.id)
      result.push({ id: payload.id, botId, confirmation, payload })
    }
  }
  return result
}

export function notificationCategoryOf(
  entry: UnifiedAttentionItem,
): AttentionNotificationCategory | null {
  if (entry.kind === 'chat') {
    if (entry.item.attentionKind === 'waiting') return 'decision'
    if (entry.item.attentionKind === 'mission_attention') return 'mission_attention'
    if (entry.item.attentionKind === 'ci_failed' && !isAutoFixingCi(entry.item.chat)) {
      return 'chat:ci_failed'
    }
    return null
  }
  if (entry.kind === 'host_attention') {
    return entry.attention.pendingDecisionsCount > 0 ? 'decision' : null
  }
  if (entry.kind === 'join_request') return 'join_request'
  if (entry.severity === 'high' || entry.severity === 'critical') {
    return 'plan_approval'
  }
  return null
}

export function mergeCategoryNotifications(
  category: AttentionNotificationCategory,
  payloads: readonly DesktopAttentionNotificationPayload[],
): DesktopAttentionNotificationPayload {
  const first = payloads[0]!
  if (payloads.length === 1) return first
  return {
    id: `${category}:batch:${payloads.length}:${first.id}`,
    title: `${CATEGORY_MERGED_LABEL[category]}（新增 ${payloads.length} 项）`,
    body: `${first.title} 等 ${payloads.length} 项待处理`,
    ...(first.channel !== undefined ? { channel: first.channel } : {}),
    ...(first.target !== undefined ? { target: first.target } : {}),
  }
}

/** 仅针对 waiting / mission_attention / 非自动修复中的 ci_failed / 高危 plan_approval / 入域审批生成桌面原生通知负载。 */
export function buildAttentionNotification(
  entry: UnifiedAttentionItem,
  approvalPreviewsByChat?: Readonly<Record<string, InboxChatApprovalPreview>>,
): DesktopAttentionNotificationPayload | null {
  if (entry.kind === 'chat') {
    const { item } = entry
    if (item.attentionKind === 'ci_failed' && isAutoFixingCi(item.chat)) return null
    if (
      item.attentionKind !== 'waiting' &&
      item.attentionKind !== 'mission_attention' &&
      item.attentionKind !== 'ci_failed'
    ) {
      return null
    }
    const title = item.chat.title ?? KIND_LABEL[item.chat.engine]
    const { chatId: targetChatId } = resolveAttentionChatTarget(item)
    const preview =
      item.attentionKind === 'waiting'
        ? approvalPreviewsByChat?.[`${item.device.deviceId}\u0000${targetChatId}`]
        : undefined
    return {
      id: entry.id,
      title:
        item.attentionKind === 'waiting'
          ? `${waitingKindLabel(preview?.kind)} · ${title}`
          : item.attentionKind === 'mission_attention'
            ? `Mission 待决策/异常 · ${title}`
            : `CI 失败 · ${title}`,
      body: `${item.projectName}${item.chat.worktree ? ` (${item.chat.worktree.branch})` : ''}`,
      channel: 'decisions',
      target: { kind: 'chat', projectKey: item.projectKey, chatId: targetChatId },
    }
  }
  if (entry.kind === 'host_attention') {
    const { attention } = entry
    if (attention.pendingDecisionsCount <= 0) return null
    return {
      id: entry.id,
      title: `待确认 · ${attention.label}`,
      body: `${attention.pendingDecisionsCount} 项待拍板`,
      channel: 'decisions',
      target:
        attention.sourceKind === 'bot'
          ? { kind: 'bot', botId: attention.targetId }
          : {
              kind: 'host',
              deviceId: attention.targetId,
              ...(attention.projectKey !== undefined ? { projectKey: attention.projectKey } : {}),
            },
    }
  }
  if (entry.kind === 'join_request') {
    const { request } = entry
    return {
      id: entry.id,
      title: `新设备入域申请 · ${request.hostname}`,
      body: `请核对 SAS 验证码 ${request.sasCode}（${request.os}/${request.arch}）`,
      channel: 'decisions',
      target: { kind: 'workspace-settings' },
    }
  }
  if (entry.severity !== 'high' && entry.severity !== 'critical') {
    return null
  }
  const { item } = entry
  const title = item.chat.title ?? KIND_LABEL[item.chat.engine]
  const category = item.chat.findingMeta?.category
  return {
    id: entry.id,
    title: `高危方案待审 · ${title}`,
    body: `${item.projectName}${category !== undefined ? ` · ${category}` : ''}（请点进 Plan Task 详情审阅）`,
    channel: 'decisions',
    target: { kind: 'chat', projectKey: item.projectKey, chatId: item.chat.chatId },
  }
}

/**
 * 按 `lastVisitedId` 定位下一条待处理项：
 * - 若上次访问的条目仍在列表内，顺延到其后一项（尽量跳过当前已激活项）；
 * - 若首次触发或上次访问项已解决，优先跳转当前未激活的最高优条目，避免解决榜首后跳项。
 */
export function pickNextAttentionItem(
  items: readonly UnifiedAttentionItem[],
  lastVisitedId: string | null,
  activeId?: string | null,
): UnifiedAttentionItem | undefined {
  if (items.length === 0) return undefined
  if (items.length === 1) {
    if (activeId != null && items[0]!.id === activeId) return undefined
    return items[0]
  }
  if (lastVisitedId !== null) {
    const lastIdx = items.findIndex(item => item.id === lastVisitedId)
    if (lastIdx >= 0) {
      for (let offset = 1; offset <= items.length; offset += 1) {
        const candidate = items[(lastIdx + offset) % items.length]!
        if (activeId == null || candidate.id !== activeId) return candidate
      }
      return items[(lastIdx + 1) % items.length]
    }
  }
  if (activeId != null) {
    const firstInactive = items.find(item => item.id !== activeId)
    if (firstInactive !== undefined) return firstInactive
  }
  return items[0]
}

export function readPersistedNotifiedConfirmKeys(
  storageKey = DEFAULT_NOTIFIED_CONFIRM_STORAGE_KEY,
): Set<string> {
  if (typeof window === 'undefined') return new Set()
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) return new Set()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    const keys = parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
    return new Set(keys.slice(-MAX_PERSISTED_CONFIRM_KEYS))
  } catch {
    return new Set()
  }
}

export function writePersistedNotifiedConfirmKeys(
  keys: ReadonlySet<string>,
  storageKey = DEFAULT_NOTIFIED_CONFIRM_STORAGE_KEY,
): void {
  if (typeof window === 'undefined') return
  try {
    const list = Array.from(keys).slice(-MAX_PERSISTED_CONFIRM_KEYS)
    window.localStorage.setItem(storageKey, JSON.stringify(list))
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}
