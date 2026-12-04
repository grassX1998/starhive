import type { ChatCatalogResponse, ChatEngine, ChatSummary } from '@starhive/protocol'

import { KIND_LABEL } from '../../copy'
import { extractAgentPlan } from '../../state/chat/agentPlan'
import type { AgentRuntimeSnapshot, SubagentActivityStats } from '../../state/chat/types'
import { chatTitle, type ChatItem, type ChatState, type ChatToolItem } from '../../state/chatStore'
import { isExplicitBackgroundTool, isSubagentTool } from './BackgroundTasksBar'
import { EFFORT_LABEL, GROUPED_EFFORT_LABEL, groupModelCatalog } from './composerUtils'
import { summarizeSubagentChildren } from './toolKind'

const QUESTION_TOOL_NAMES = new Set([
  'ask_question',
  'askuserquestion',
  'request_user_input',
])

export interface BuildAgentRuntimeSnapshotParams {
  deviceId: string
  chatId: string
  engine: ChatEngine
  summary: ChatSummary
  state: ChatState
  catalog: ChatCatalogResponse | null
  v3Ready: boolean
  synced: boolean
  connectionOpen: boolean
  deviceOnline: boolean
  readOnly?: boolean
  stoppingToolIds?: ReadonlySet<string>
}

/**
 * 从会话状态与 catalog 构建右侧「Agent 状态」面板所需的运行时快照。
 * 由项目工作区 ChatSession 与设备总控右侧任务预览共用，保证两端状态统计与计划进度完全同源。
 */
export function buildAgentRuntimeSnapshot({
  deviceId,
  chatId,
  engine,
  summary,
  state,
  catalog,
  v3Ready,
  synced,
  connectionOpen,
  deviceOnline,
  readOnly = false,
  stoppingToolIds,
}: BuildAgentRuntimeSnapshotParams): AgentRuntimeSnapshot {
  const subagents: ChatToolItem[] = []
  const bgTasks: ChatToolItem[] = []
  const childrenByParent = new Map<string, ChatToolItem[]>()
  let runningSubagents = 0
  let runningBgTasks = 0

  for (const item of state.items) {
    if (item.kind !== 'tool') continue
    if (item.parentId !== undefined) {
      const list = childrenByParent.get(item.parentId)
      if (list === undefined) childrenByParent.set(item.parentId, [item])
      else list.push(item)
      continue
    }
    if (QUESTION_TOOL_NAMES.has(item.name.toLowerCase())) {
      continue
    }
    const isRunning = item.status === 'running' || item.status === 'started'
    if (isSubagentTool(item, v3Ready)) {
      subagents.push(item)
      if (isRunning) runningSubagents += 1
    } else if (isExplicitBackgroundTool(item) || (isRunning && state.turnState !== 'running')) {
      bgTasks.push(item)
      if (isRunning) runningBgTasks += 1
    }
  }

  const subagentStats: Record<string, SubagentActivityStats> = {}
  for (const [parentId, children] of childrenByParent) {
    subagentStats[parentId] = summarizeSubagentChildren(children)
  }

  const models = catalog?.models ?? []
  const { byModelId } = groupModelCatalog(models)
  const activeModelId = state.model?.model ?? catalog?.current.model
  const modelMeta =
    activeModelId === undefined ? undefined : models.find(m => m.id === activeModelId)
  const grouped = activeModelId === undefined ? undefined : byModelId.get(activeModelId)
  const modelLabel = grouped?.group.label ?? modelMeta?.label ?? activeModelId
  const effortRaw = grouped?.effort ?? state.model?.effort ?? state.model?.variant
  const effortLabel =
    effortRaw === undefined
      ? undefined
      : grouped?.effort !== undefined
        ? (GROUPED_EFFORT_LABEL[effortRaw] ?? effortRaw)
        : (EFFORT_LABEL[effortRaw] ?? effortRaw)
  const title = summary.title ?? chatTitle(state) ?? KIND_LABEL[engine]
  const pendingApprovals = state.approvals.filter(a => a.status === 'pending')
  const pendingQuestionsCount = (state.questions ?? []).filter(q => q.status === 'pending').length
  const contextLimit = modelMeta?.contextWindow
  const tailOnly = state.historyBeforeSeq !== undefined
  const effectiveRunningSubagents =
    synced && !tailOnly
      ? runningSubagents
      : Math.max(runningSubagents, summary.runningSubagents ?? 0)
  const effectiveRunningBgTasks =
    synced && !tailOnly
      ? runningBgTasks
      : Math.max(runningBgTasks, summary.runningBgTasks ?? 0)
  const { latestPlan, artifacts: planArtifacts } = extractAgentPlan(state.items, {
    turnState: state.turnState,
  })

  return {
    deviceId,
    chatId,
    engine,
    title,
    turnState: state.turnState,
    mode: state.mode ?? summary.mode,
    ...(modelLabel === undefined ? {} : { modelLabel }),
    ...(effortLabel === undefined ? {} : { effortLabel }),
    ...(state.usage === undefined ? {} : { usage: state.usage }),
    ...(contextLimit === undefined ? {} : { contextLimit }),
    pendingApprovals,
    pendingQuestionsCount,
    ...(state.todo === undefined ? {} : { todo: state.todo }),
    ...(state.plan === undefined ? {} : { planState: state.plan }),
    ...(latestPlan === undefined ? {} : { latestPlan }),
    ...(planArtifacts.length === 0 ? {} : { planArtifacts }),
    subagents,
    ...(Object.keys(subagentStats).length === 0 ? {} : { subagentStats }),
    bgTasks,
    runningSubagents: effectiveRunningSubagents,
    runningBgTasks: effectiveRunningBgTasks,
    canStopTask:
      v3Ready &&
      (catalog?.features.includes('stopTask') ?? false) &&
      !readOnly &&
      connectionOpen &&
      deviceOnline &&
      synced,
    ...(stoppingToolIds === undefined || stoppingToolIds.size === 0
      ? {}
      : { stoppingToolIds: [...stoppingToolIds] }),
  }
}

/**
 * 提取主 Agent 当前正在运行的顶层活跃工具（不含子 Agent 与用户提问工具），
 * 供设备总控任务预览快速展示当前阶段与一键定位到消息流卡片。
 */
export function extractActivePrimaryTools(
  items: readonly ChatItem[],
  v3Ready: boolean,
): ChatToolItem[] {
  const active: ChatToolItem[] = []
  for (const item of items) {
    if (item.kind !== 'tool') continue
    if (item.parentId !== undefined) continue
    if (item.status !== 'running' && item.status !== 'started') continue
    if (QUESTION_TOOL_NAMES.has(item.name.toLowerCase())) continue
    if (isSubagentTool(item, v3Ready)) continue
    active.push(item)
  }
  return active
}
