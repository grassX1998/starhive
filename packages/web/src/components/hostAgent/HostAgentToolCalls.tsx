import type { ReactNode } from 'react'

import type { ChatToolItem } from '../../state/chat/types'
import { DelegationToolCard, type DelegationTaskTarget } from '../chat/DelegationToolCard'
import { isDelegationToolName } from '../chat/delegationTool'
import { SendMessageCard } from '../chat/SendMessageCard'
import { isSendMessageToolName } from '../chat/sendMessageTool'
import styles from './HostAgentView.module.css'
import type { NormalizedHostTool } from './HostToolWorkBlock'

export function isStandaloneHostToolName(name: string): boolean {
  return isDelegationToolName(name) || isSendMessageToolName(name)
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
  onOpenFile,
  onOpenTask,
  onOpenProject,
}: {
  tools: readonly NormalizedHostTool[]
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
        return (
          <DelegationToolCard
            key={item.id}
            item={item}
            {...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {})}
            {...(onOpenFile !== undefined ? { onOpenFile } : {})}
            {...(onOpenTask !== undefined ? { onOpenTask } : {})}
            {...(onOpenProject !== undefined ? { onOpenProject } : {})}
          />
        )
      })}
    </div>
  )
}
