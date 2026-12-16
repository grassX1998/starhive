import {
  TASK_TRIGGER_STATUSES,
  taskTriggerActionSchema,
  taskTriggerConditionSchema,
  type HostAgentTaskDigest,
  type TaskTriggerAction,
  type TaskTriggerCondition,
  type TaskTriggerRecord,
  type TaskTriggerRunRecord,
  type TaskTriggerStatus,
  type TaskTriggerTaskMeta,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import type { ChatToolItem } from '../../state/chat/types'
import { DelegationToolCard, type DelegationTaskTarget } from '../chat/DelegationToolCard'
import { isDelegationToolName, parseDelegationPayload } from '../chat/delegationTool'
import { SendMessageCard } from '../chat/SendMessageCard'
import { isSendMessageToolName } from '../chat/sendMessageTool'
import styles from './HostAgentView.module.css'
import type { NormalizedHostTool } from './HostToolWorkBlock'
import { TaskTriggerCard, type TaskTriggerCardSnapshot } from './TaskTriggerCard'
import { buildLatestTriggerRunMap } from './taskTriggerFormat'

export interface HostAgentTriggerContext {
  readonly triggers: readonly TaskTriggerRecord[]
  readonly recentRuns?: readonly TaskTriggerRunRecord[]
  readonly taskTitles?: Readonly<Record<string, string>>
  readonly taskMeta?: Readonly<Record<string, TaskTriggerTaskMeta>>
  readonly disabled?: boolean
  readonly onCancelTrigger?: (triggerId: string) => Promise<boolean>
  readonly onOpenTask?: (chatId: string, deviceId?: string) => void
}

export function isTaskTriggerToolName(name: string): boolean {
  const trimmed = name.trim()
  if (trimmed === 'upsert_task_trigger') return true
  const tail = trimmed.split(/[__:/]/).pop()
  return tail === 'upsert_task_trigger'
}

export function isStandaloneHostToolName(name: string): boolean {
  return isDelegationToolName(name) || isSendMessageToolName(name) || isTaskTriggerToolName(name)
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

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function parseTriggerStatus(value: unknown): TaskTriggerStatus | undefined {
  return typeof value === 'string' && (TASK_TRIGGER_STATUSES as readonly string[]).includes(value)
    ? (value as TaskTriggerStatus)
    : undefined
}

function parseConditionFallback(raw: unknown): { condition?: TaskTriggerCondition; summary?: string } {
  const parsed = taskTriggerConditionSchema.safeParse(raw)
  if (parsed.success) return { condition: parsed.data }
  if (raw === null || typeof raw !== 'object') return {}
  const obj = raw as Record<string, unknown>
  if (obj.kind === 'timer') {
    const at = asNonEmptyString(obj.at)
    if (at !== undefined) {
      const normalized = taskTriggerConditionSchema.safeParse({
        kind: 'timer',
        fireAt: at,
        ...(typeof obj.misfirePolicy === 'string' ? { misfirePolicy: obj.misfirePolicy } : {}),
        ...(typeof obj.graceSeconds === 'number' ? { graceSeconds: obj.graceSeconds } : {}),
      })
      if (normalized.success) return { condition: normalized.data }
    }
    if (typeof obj.delayMinutes === 'number' && Number.isFinite(obj.delayMinutes)) {
      return { summary: `定时触发（${obj.delayMinutes} 分钟后）` }
    }
    if (typeof obj.delaySeconds === 'number' && Number.isFinite(obj.delaySeconds)) {
      return { summary: `定时触发（${obj.delaySeconds} 秒后）` }
    }
    return { summary: '定时触发' }
  }
  return {}
}

function parseActionFallback(raw: unknown): TaskTriggerAction | undefined {
  const parsed = taskTriggerActionSchema.safeParse(raw)
  return parsed.success ? parsed.data : undefined
}

/** 从 `upsert_task_trigger` 工具调用的输入与输出中提取 triggerId 及静态快照回落。 */
export function parseUpsertTriggerTool(tool: NormalizedHostTool): {
  triggerId: string
  snapshot: TaskTriggerCardSnapshot
} {
  const input = tryParseObj(tool.inputJson)
  const output = tryParseObj(tool.outputText)
  const outputTrigger =
    output?.trigger !== null && typeof output?.trigger === 'object' && !Array.isArray(output?.trigger)
      ? (output.trigger as Record<string, unknown>)
      : null

  const triggerId =
    asNonEmptyString(outputTrigger?.id) ??
    asNonEmptyString(input?.triggerId) ??
    tool.callId

  const name = asNonEmptyString(outputTrigger?.name) ?? asNonEmptyString(input?.name)
  const status: TaskTriggerStatus =
    tool.status === 'failed'
      ? 'failed'
      : tool.status === 'running'
        ? 'pending'
        : (parseTriggerStatus(outputTrigger?.status) ?? 'pending')

  const whenFromOutput = parseConditionFallback(outputTrigger?.when)
  const whenFromInput = whenFromOutput.condition !== undefined ? whenFromOutput : parseConditionFallback(input?.when)
  const when = whenFromInput.condition
  const then = parseActionFallback(outputTrigger?.then) ?? parseActionFallback(input?.then)

  const summary =
    tool.status === 'failed'
      ? (asNonEmptyString(tool.outputText) ?? '触发器创建失败')
      : (whenFromInput.summary ?? (when === undefined || then === undefined ? `联动触发器 ${triggerId}` : undefined))

  const expiresAt = asNonEmptyString(outputTrigger?.expiresAt)
  const createdAt = asNonEmptyString(outputTrigger?.createdAt)

  return {
    triggerId,
    snapshot: {
      id: triggerId,
      ...(name !== undefined ? { name } : {}),
      status,
      ...(when !== undefined ? { when } : {}),
      ...(then !== undefined ? { then } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
    },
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

/** 独立渲染 Host Agent 的 Subtask / 委派 / 发消息 / 联动触发器类工具卡片，不与思考过程及普通工具聚合。 */
export function HostAgentDelegationCards({
  tools,
  activeTasksById,
  hasLiveBoard,
  triggerContext,
  isEventOrigin,
  onOpenFile,
  onOpenTask,
  onOpenProject,
  onStopTask,
}: {
  tools: readonly NormalizedHostTool[]
  activeTasksById?: ReadonlyMap<string, HostAgentTaskDigest>
  hasLiveBoard?: boolean
  triggerContext?: HostAgentTriggerContext
  isEventOrigin?: boolean
  onOpenFile?: (path: string, line?: number) => void
  onOpenTask?: (target: DelegationTaskTarget) => void
  onOpenProject?: (projectPath: string, nodeId?: string) => void
  onStopTask?: (target: DelegationTaskTarget) => Promise<void> | void
}): ReactNode {
  if (tools.length === 0) return null
  const triggerById =
    triggerContext !== undefined && triggerContext.triggers.length > 0
      ? new Map(triggerContext.triggers.map(item => [item.id, item]))
      : null
  const latestRunByTriggerId = buildLatestTriggerRunMap(triggerContext?.recentRuns)
  return (
    <div className={styles.delegationStack}>
      {tools.map(tool => {
        const item = toChatToolItem(tool)
        if (isTaskTriggerToolName(item.name)) {
          const parsed = parseUpsertTriggerTool(tool)
          const liveTrigger = triggerById?.get(parsed.triggerId)
          const latestRun = latestRunByTriggerId.get(parsed.triggerId)
          return (
            <TaskTriggerCard
              key={item.id}
              variant="inline"
              {...(liveTrigger !== undefined ? { trigger: liveTrigger } : { snapshot: parsed.snapshot })}
              {...(latestRun !== undefined ? { recentRun: latestRun } : {})}
              {...(triggerContext?.taskTitles !== undefined ? { taskTitles: triggerContext.taskTitles } : {})}
              {...(triggerContext?.taskMeta !== undefined ? { taskMeta: triggerContext.taskMeta } : {})}
              disabled={triggerContext?.disabled ?? false}
              {...(triggerContext?.onCancelTrigger !== undefined ? { onCancel: triggerContext.onCancelTrigger } : {})}
              {...(triggerContext?.onOpenTask !== undefined ? { onOpenTask: triggerContext.onOpenTask } : {})}
            />
          )
        }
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
        const autoHandled =
          tool.autoHandled === true ||
          (isEventOrigin === true &&
            item.status !== 'failed' &&
            (item.name === 'create_task' || item.name === 'send_to_task'))
        return (
          <DelegationToolCard
            key={item.id}
            item={item}
            {...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {})}
            {...(liveTask !== undefined ? { liveTask } : {})}
            {...(taskArchived ? { taskArchived: true } : {})}
            {...(autoHandled ? { autoHandled: true } : {})}
            {...(onOpenFile !== undefined ? { onOpenFile } : {})}
            {...(onOpenTask !== undefined ? { onOpenTask } : {})}
            {...(onOpenProject !== undefined ? { onOpenProject } : {})}
            {...(onStopTask !== undefined ? { onStopTask } : {})}
          />
        )
      })}
    </div>
  )
}
