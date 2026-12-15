import type { HostAgentTaskDigest } from '@starhive/protocol'
import type { ReactNode } from 'react'

import type { ChatToolItem } from '../../state/chat/types'
import { DelegationToolCard, type DelegationTaskTarget } from '../chat/DelegationToolCard'
import { isDelegationToolName, parseDelegationPayload } from '../chat/delegationTool'
import { SendMessageCard } from '../chat/SendMessageCard'
import { isSendMessageToolName } from '../chat/sendMessageTool'
import styles from './HostAgentView.module.css'
import type { NormalizedHostTool } from './HostToolWorkBlock'

export function isStandaloneHostToolName(name: string): boolean {
  return isDelegationToolName(name) || isSendMessageToolName(name)
}

function tryParseObj(raw: string | undefined): Record<string, unknown> | null {
  if (!raw || raw.trim().length === 0) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

/** 提取某条回复中已成功归档回收的任务 chatId，用于在状态板尚未刷新或旧历史消息回放时即时隐藏残留回复 chip。 */
export function extractArchivedTaskIds(tools: readonly NormalizedHostTool[]): ReadonlySet<string> {
  const archived = new Set<string>()
  for (const tool of tools) {
    if (tool.status !== 'succeeded') continue
    if (tool.name !== 'archive_task' && tool.name !== 'merge_task_local') continue
    const input = tryParseObj(tool.inputJson)
    const chatId = typeof input?.chatId === 'string' ? input.chatId.trim() : ''
    if (!chatId) continue
    const output = tryParseObj(tool.outputText)
    if (tool.name === 'archive_task') {
      if (output === null || output.ok !== false) archived.add(chatId)
    } else if (output?.archived === true) {
      archived.add(chatId)
    }
  }
  return archived
}

/** 将 Host Agent 工具列表拆分为需要独立卡片渲染的委派/消息工具与可折叠聚合的常规控制面工具。 */
export function partitionHostTools(tools: readonly NormalizedHostTool[]): {
  delegationTools: NormalizedHostTool[]
  regularTools: NormalizedHostTool[]
} {
  const delegationTools: NormalizedHostTool[] = []
  const regularTools: NormalizedHostTool[] = []
  for (const tool of tools) {
    if (isStandaloneHostToolName(tool.name)) delegationTools.push(tool)
    else regularTools.push(tool)
  }
  return { delegationTools, regularTools }
}

function toChatToolItem(tool: NormalizedHostTool): ChatToolItem {
  return {
    kind: 'tool',
    id: tool.callId,
    toolId: tool.callId,
    name: tool.name,
    status: tool.status,
    summary: tool.name,
    ...(tool.inputJson !== undefined ? { input: tool.inputJson } : {}),
    ...(tool.outputText !== undefined ? { output: tool.outputText } : {}),
    ...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {}),
  }
}

/** 独立渲染 Host Agent 的 Subtask / 委派 / 发消息类工具卡片，不与思考过程及普通工具聚合。 */
export function HostAgentDelegationCards({
  tools,
  activeTasksById,
  hasLiveBoard,
  onOpenFile,
  onOpenTask,
  onOpenProject,
}: {
  tools: readonly NormalizedHostTool[]
  activeTasksById?: ReadonlyMap<string, HostAgentTaskDigest>
  hasLiveBoard?: boolean
  onOpenFile?: (path: string, line?: number) => void
  onOpenTask?: (target: DelegationTaskTarget) => void
  onOpenProject?: (projectPath: string, nodeId?: string) => void
}): ReactNode {
  if (tools.length === 0) return null
  return (
    <div className={styles.delegationStack}>
      {tools.map(tool => {
        const item = toChatToolItem(tool)
        if (isSendMessageToolName(item.name)) {
          return (
            <SendMessageCard
              key={item.id}
              item={item}
              {...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {})}
              {...(onOpenFile !== undefined ? { onOpenFile } : {})}
            />
          )
        }
        const parsedTargetId = parseDelegationPayload(item.input, item.output, item.detail).targetChatId
        const liveTask = parsedTargetId !== undefined ? activeTasksById?.get(parsedTargetId) : undefined
        const taskArchived =
          hasLiveBoard === true &&
          parsedTargetId !== undefined &&
          liveTask === undefined &&
          item.status === 'succeeded'
        return (
          <DelegationToolCard
            key={item.id}
            item={item}
            {...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {})}
            {...(liveTask !== undefined ? { liveTask } : {})}
            {...(taskArchived ? { taskArchived: true } : {})}
            {...(onOpenFile !== undefined ? { onOpenFile } : {})}
            {...(onOpenTask !== undefined ? { onOpenTask } : {})}
            {...(onOpenProject !== undefined ? { onOpenProject } : {})}
          />
        )
      })}
    </div>
  )
}
