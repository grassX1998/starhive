import type { HostAgentToolCallInfo } from '@starhive/protocol'
import type { ReactNode } from 'react'

import type { ChatToolItem } from '../../state/chat/types'
import { DelegationToolCard, type DelegationTaskTarget } from '../chat/DelegationToolCard'
import { isDelegationToolName } from '../chat/delegationTool'
import { SendMessageCard } from '../chat/SendMessageCard'
import { isSendMessageToolName } from '../chat/sendMessageTool'
import styles from './HostAgentView.module.css'
import type { ActiveToolStatus } from './useHostAgentSession'

function isStandaloneHostTool(name: string): boolean {
  return isDelegationToolName(name) || isSendMessageToolName(name)
}

function toChatToolItemFromRecorded(tc: HostAgentToolCallInfo): ChatToolItem {
  return {
    kind: 'tool',
    id: tc.callId,
    toolId: tc.callId,
    name: tc.name,
    status: tc.isError ? 'failed' : 'succeeded',
    summary: tc.name,
    input: tc.inputJson,
    ...(tc.outputText !== undefined ? { output: tc.outputText } : {}),
  }
}

function toChatToolItemFromLive(tool: ActiveToolStatus): ChatToolItem {
  return {
    kind: 'tool',
    id: tool.callId,
    toolId: tool.callId,
    name: tool.name,
    status: !tool.done ? 'running' : tool.isError ? 'failed' : 'succeeded',
    summary: tool.name,
    ...(tool.inputJson !== undefined ? { input: tool.inputJson } : {}),
    ...(tool.outputText !== undefined ? { output: tool.outputText } : {}),
  }
}

function renderStandaloneCard(
  item: ChatToolItem,
  opts: {
    onOpenFile?: (path: string, line?: number) => void
    onOpenTask?: (target: DelegationTaskTarget) => void
    onOpenProject?: (projectPath: string, nodeId?: string) => void
  },
): ReactNode {
  if (isSendMessageToolName(item.name)) {
    return (
      <SendMessageCard
        key={item.id}
        item={item}
        {...(opts.onOpenFile !== undefined ? { onOpenFile: opts.onOpenFile } : {})}
      />
    )
  }
  return (
    <DelegationToolCard
      key={item.id}
      item={item}
      {...(opts.onOpenFile !== undefined ? { onOpenFile: opts.onOpenFile } : {})}
      {...(opts.onOpenTask !== undefined ? { onOpenTask: opts.onOpenTask } : {})}
      {...(opts.onOpenProject !== undefined ? { onOpenProject: opts.onOpenProject } : {})}
    />
  )
}

/**
 * Host Agent 历史记录中的工具调用分组渲染：
 * - Subtask / 委派类工具（如 delegate_to_project_host / create_task / send_to_task / approve_proposal）
 *   从控制面工具折叠块中拆分出来，渲染为独立卡片；
 * - 其余普通控制面工具保留原有的轻量折叠块展示。
 */
export function HostAgentRecordedTools({
  toolCalls,
  onOpenFile,
  onOpenTask,
  onOpenProject,
}: {
  toolCalls: readonly HostAgentToolCallInfo[]
  onOpenFile?: (path: string, line?: number) => void
  onOpenTask?: (target: DelegationTaskTarget) => void
  onOpenProject?: (projectPath: string, nodeId?: string) => void
}): ReactNode {
  if (toolCalls.length === 0) return null
  const standalone: HostAgentToolCallInfo[] = []
  const regular: HostAgentToolCallInfo[] = []
  for (const tc of toolCalls) {
    if (isStandaloneHostTool(tc.name)) standalone.push(tc)
    else regular.push(tc)
  }
  return (
    <>
      {standalone.length > 0 ? (
        <div className={styles.delegationStack}>
          {standalone.map(tc =>
            renderStandaloneCard(toChatToolItemFromRecorded(tc), {
              ...(onOpenFile !== undefined ? { onOpenFile } : {}),
              ...(onOpenTask !== undefined ? { onOpenTask } : {}),
              ...(onOpenProject !== undefined ? { onOpenProject } : {}),
            }),
          )}
        </div>
      ) : null}
      {regular.length > 0 ? (
        <details className={styles.toolDetails}>
          <summary>已调用 {regular.length} 个控制面工具</summary>
          <div className={styles.toolList} style={{ marginTop: 6 }}>
            {regular.map(tc => (
              <span key={tc.callId} className={styles.toolChip}>
                {tc.isError ? '✕' : '✓'} {tc.name}
              </span>
            ))}
          </div>
        </details>
      ) : null}
    </>
  )
}

/** Host Agent 流式执行中的实时工具调用渲染：委派类独立卡片呈现，其余保留轻量状态条。 */
export function HostAgentLiveTools({
  tools,
  onOpenFile,
  onOpenTask,
  onOpenProject,
}: {
  tools: readonly ActiveToolStatus[]
  onOpenFile?: (path: string, line?: number) => void
  onOpenTask?: (target: DelegationTaskTarget) => void
  onOpenProject?: (projectPath: string, nodeId?: string) => void
}): ReactNode {
  if (tools.length === 0) return null
  const standalone: ActiveToolStatus[] = []
  const regular: ActiveToolStatus[] = []
  for (const tool of tools) {
    if (isStandaloneHostTool(tool.name)) standalone.push(tool)
    else regular.push(tool)
  }
  return (
    <>
      {regular.length > 0 ? (
        <div className={styles.toolList}>
          {regular.map(tool => (
            <span key={tool.callId} className={styles.toolChip}>
              {tool.done ? (tool.isError ? '✕' : '✓') : '…'} {tool.name}
            </span>
          ))}
        </div>
      ) : null}
      {standalone.length > 0 ? (
        <div className={styles.delegationStack}>
          {standalone.map(tool =>
            renderStandaloneCard(toChatToolItemFromLive(tool), {
              ...(onOpenFile !== undefined ? { onOpenFile } : {}),
              ...(onOpenTask !== undefined ? { onOpenTask } : {}),
              ...(onOpenProject !== undefined ? { onOpenProject } : {}),
            }),
          )}
        </div>
      ) : null}
    </>
  )
}
