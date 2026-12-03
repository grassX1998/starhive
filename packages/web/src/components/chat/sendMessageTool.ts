import { SEND_MESSAGE_UI } from '../../copy'
import type { ChatToolItem } from '../../state/chat/types'

/**
 * 精确或 MCP 末段匹配的 agent 发消息类工具名集合（去掉分隔符、全小写后比对）：
 * - AGY：`send_message`
 * - Claude Code：`SendMessage`
 * - OpenCode：`task_message` / `taskmessage`
 * - Starhive Cross-Task MCP：`send_to_subtask`（含 `mcp__starhive-tasks__send_to_subtask` 等前缀形态）
 * - 扩展多 Agent 协作工具：`send_agent_message` / `send_peer_message` / `send_subagent_message`
 */
const COMPACT_SEND_MESSAGE_NAMES = new Set([
  'sendmessage',
  'sendtosubtask',
  'taskmessage',
  'sendagentmessage',
  'sendpeermessage',
  'sendsubagentmessage',
  'messageagent',
])

const COLLAB_SEND_NAMES = new Set([
  'collab/sendinput',
  'collab/send_input',
  'collab/sendmessage',
  'collab/send_message',
])

function compactName(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** 提取 MCP / 命名空间前缀后的工具短名（如 `mcp__starhive-tasks__send_to_subtask` → `send_to_subtask`）。 */
function tailSegment(name: string): string {
  const trimmed = name.trim()
  if (trimmed === '') return ''
  const doubleUnderscore = trimmed.lastIndexOf('__')
  if (doubleUnderscore >= 0) return trimmed.slice(doubleUnderscore + 2)
  const colon = trimmed.lastIndexOf(':')
  if (colon >= 0) return trimmed.slice(colon + 1)
  const slash = trimmed.lastIndexOf('/')
  if (slash >= 0) return trimmed.slice(slash + 1)
  // 兼容 agy 对 MCP 工具的命名：`mcp_<server>_<tool>`（如 `mcp_starhive-tasks_send_to_subtask`）
  const agyMcpMatch = /^mcp_[^_]+_(.+)$/i.exec(trimmed)
  if (agyMcpMatch?.[1] !== undefined) return agyMcpMatch[1]
  return trimmed
}

/** 判断工具名是否属于 agent 间发送消息相关工具。 */
export function isSendMessageToolName(name: string): boolean {
  const trimmed = name.trim()
  if (trimmed === '') return false
  const lowered = trimmed.toLowerCase()
  if (COLLAB_SEND_NAMES.has(lowered)) return true
  if (COMPACT_SEND_MESSAGE_NAMES.has(compactName(trimmed))) return true
  const tail = tailSegment(trimmed)
  if (tail !== trimmed && COMPACT_SEND_MESSAGE_NAMES.has(compactName(tail))) return true
  return false
}

export function isSubtaskMessageTool(name: string): boolean {
  return compactName(tailSegment(name)) === 'sendtosubtask'
}

export interface SendMessagePayload {
  /** 接收者标识（如 worker-1、conversationId、linkId、chatId 等）。 */
  recipient?: string
  /** 简短主题或摘要（如 Claude SendMessage 的 summary 字段）。 */
  summary?: string
  /** 消息正文。 */
  body?: string
  /** 投递方式（如 send_to_subtask 的 queue / steer / interrupt）。 */
  delivery?: string
  /** 特殊消息类型（如 broadcast / shutdown_request）。 */
  messageType?: string
}

function readStringProp(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (Array.isArray(value)) {
      const parts = value
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
        .map(entry => entry.trim())
      if (parts.length > 0) return parts.join(', ')
    }
  }
  return undefined
}

function parseRawObject(raw: string | undefined): Record<string, unknown> | null {
  if (raw === undefined) return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    return null
  }
  return null
}

/** 从 sendmessage 工具的入参 JSON（或纯文本）提取接收者、摘要、正文、投递策略等结构化字段。 */
export function parseSendMessageInput(rawInput: string | undefined): SendMessagePayload {
  if (rawInput === undefined || rawInput.trim() === '') return {}
  const record = parseRawObject(rawInput)
  if (record === null) {
    return { body: rawInput.trim() }
  }

  const recipient = readStringProp(record, [
    'Recipient',
    'recipient',
    'to',
    'To',
    'target',
    'Target',
    'agent',
    'agentName',
    'agent_name',
    'teammate',
    'sessionID',
    'sessionId',
    'childSessionID',
    'childSessionId',
    'taskID',
    'taskId',
    'task_id',
    'chatId',
    'linkId',
    'receiverThreadIds',
  ])

  const summary = readStringProp(record, ['summary', 'Summary', 'subject', 'Subject', 'title', 'Title'])
  const delivery = readStringProp(record, ['delivery', 'Delivery'])

  let messageType = readStringProp(record, ['type', 'Type'])
  let body = readStringProp(record, [
    'Message',
    'message',
    'instruction',
    'Instruction',
    'content',
    'Content',
    'prompt',
    'Prompt',
    'text',
    'Text',
    'body',
    'Body',
  ])

  // 兼容结构化消息对象（如 Claude Agent Teams 的 { message: { type: 'shutdown_request', reason: '...' } }）
  if (body === undefined) {
    const rawMsg = record['message'] ?? record['Message']
    if (rawMsg !== null && typeof rawMsg === 'object' && !Array.isArray(rawMsg)) {
      const nested = rawMsg as Record<string, unknown>
      messageType = messageType ?? readStringProp(nested, ['type', 'Type'])
      body =
        readStringProp(nested, ['content', 'reason', 'message', 'text', 'feedback']) ??
        JSON.stringify(nested, null, 2)
    }
  }

  if (messageType !== undefined && messageType.toLowerCase() === 'message') {
    messageType = undefined
  }

  return {
    ...(recipient !== undefined ? { recipient } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(delivery !== undefined ? { delivery } : {}),
    ...(messageType !== undefined ? { messageType } : {}),
  }
}

export function parseSendMessageTool(
  item: Pick<ChatToolItem, 'name' | 'summary' | 'input'>,
  loadedInput?: string,
): SendMessagePayload {
  return parseSendMessageInput(loadedInput ?? item.input)
}

/** 格式化接收者显示文本：长 UUID/opaque ID 保留可读缩写，完整值放到 title。 */
export function formatSendMessageRecipient(recipient: string): string {
  const trimmed = recipient.trim()
  if (trimmed === '*') return '全部成员'
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
    return `${trimmed.slice(0, 8)}…`
  }
  if (trimmed.length > 28 && /^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return `${trimmed.slice(0, 12)}…${trimmed.slice(-4)}`
  }
  return trimmed
}

export function sendMessageBadgeLabel(name: string, payload: SendMessagePayload): string {
  const type = payload.messageType?.toLowerCase()
  if (type === 'broadcast' || payload.recipient?.trim() === '*') {
    return SEND_MESSAGE_UI.badgeBroadcast
  }
  if (type === 'shutdown_request') return SEND_MESSAGE_UI.badgeShutdown
  if (isSubtaskMessageTool(name)) return SEND_MESSAGE_UI.badgeSubtask
  return SEND_MESSAGE_UI.badge
}

export function sendMessageDeliveryLabel(delivery: string | undefined): string | undefined {
  if (delivery === undefined) return undefined
  switch (delivery.toLowerCase()) {
    case 'queue':
      return SEND_MESSAGE_UI.deliveryQueue
    case 'steer':
      return SEND_MESSAGE_UI.deliverySteer
    case 'interrupt':
      return SEND_MESSAGE_UI.deliveryInterrupt
    default:
      return delivery
  }
}
