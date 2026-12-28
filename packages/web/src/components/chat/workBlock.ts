import type { ChatDiffItem, ChatItem, ChatToolItem } from '../../state/chatStore'
import { isExplicitBackgroundTool } from './BackgroundTasksBar'
import { isDelegationToolItem, isExplicitTaskDelegationToolName } from './delegationTool'
import { isSendMessageToolName } from './sendMessageTool'
import { isStepsToolName } from './stepsTool'
import { inferToolKind, protocolToolKind, type ToolCardKind } from './toolKind'

export type ChatReasoningItem = Extract<ChatItem, { kind: 'reasoning' }>

/** 既无文本也不在流式输出中的空助手占位项：既不应渲染孤立时间戳，也不应打断工作块聚合。 */
export function isEmptyAssistantItem(item: ChatItem | undefined): boolean {
  return item !== undefined && item.kind === 'assistant' && !item.draft && item.text.trim() === ''
}

export function toolKindOf(item: ChatToolItem, v3: boolean): ToolCardKind {
  if (isSendMessageToolName(item.name)) return 'message'
  if (isStepsToolName(item.name)) return 'steps'
  if (isExplicitTaskDelegationToolName(item.name)) return 'delegation'
  return (v3 ? protocolToolKind(item.toolKind) : undefined) ?? inferToolKind(item.name, item.summary)
}

/**
 * 判断工具条目是否归入工作区聚合条：
 * - 带子会话入口（childRef）、Subtask/委派类与子代理工具、发送消息工具、显式后台任务、运行中命令、以及正在实时输出流的工具保持独立卡片露出；
 * - 其余命令/读/搜/写改/网页/普通工具全部可聚合。
 */
export function isGroupableTool(
  item: ChatItem | undefined,
  v3: boolean,
  subagents: boolean,
  showToolOutput: boolean,
): item is ChatToolItem {
  if (item === undefined || item.kind !== 'tool') return false
  if (item.childRef !== undefined) return false
  if (isExplicitBackgroundTool(item)) return false
  if (isDelegationToolItem(item, v3)) return false
  const running = item.status === 'running' || item.status === 'started'
  if (running && showToolOutput && item.streamOutput !== undefined && item.streamOutput !== '') {
    return false
  }
  if (subagents && item.parentId !== undefined) return false
  const kind = toolKindOf(item, v3)
  if (kind === 'agent' || kind === 'delegation' || kind === 'message' || kind === 'steps') return false
  if (running && kind === 'shell') return false
  return true
}

export interface WorkBlockRun {
  /** 本段内按时间顺序收集的全部思考轮次。 */
  reasonings: ChatReasoningItem[]
  /** 本段内按时间顺序收集的全部可聚合工具调用。 */
  tools: ChatToolItem[]
  /** 紧跟在写入/修改工具后的配对 file_diff（按 toolId 索引）。 */
  diffsByToolId: Map<string, ChatDiffItem[]>
  /** 本段内需要保持独立展示的工具（运行中命令、显式后台任务、子代理等）。 */
  standaloneTools: ChatToolItem[]
  /** 覆盖的最后一条 item 索引（含）。 */
  end: number
}

/**
 * 扫描从 `start` 开始、直到下一条可见消息/边界项之前的一整段「工作过程」：
 * - 边界项：`user` / `assistant` / `compaction` / `answered` / `notice` / 未配对的 `diff`。
 * - 段内交错的多轮 `reasoning` 与多次工具调用分别收拢，供渲染为「上栏思考汇总 + 下栏工具汇总」。
 * - 只有实际发生聚合（多轮思考 / ≥2 条可聚合工具 / 思考与工具并存）时才返回 WorkBlockRun；
 *   单条思考或单条工具保持原样独立渲染。
 */
export function scanWorkBlockRun(
  items: readonly ChatItem[],
  start: number,
  v3: boolean,
  subagents: boolean,
  showToolOutput: boolean,
  childIds: ReadonlySet<string>,
  parentHasChild: ReadonlySet<string>,
): WorkBlockRun | null {
  const first = items[start]
  if (first === undefined) return null
  const startsWithReasoning = first.kind === 'reasoning'
  const startsWithGroupableTool =
    isGroupableTool(first, v3, subagents, showToolOutput) && !parentHasChild.has(first.toolId)
  if (!startsWithReasoning && !startsWithGroupableTool) return null

  const reasonings: ChatReasoningItem[] = []
  const tools: ChatToolItem[] = []
  const diffsByToolId = new Map<string, ChatDiffItem[]>()
  const standaloneTools: ChatToolItem[] = []
  let lastWriteToolId: string | null = null
  let end = start

  for (let next = start; next < items.length; next += 1) {
    const candidate = items[next]
    if (candidate === undefined) break

    if (isEmptyAssistantItem(candidate)) {
      end = next
      continue
    }

    if (subagents && candidate.kind === 'tool' && childIds.has(candidate.toolId)) {
      end = next
      continue
    }

    if (candidate.kind === 'reasoning') {
      reasonings.push(candidate)
      lastWriteToolId = null
      end = next
      continue
    }

    if (candidate.kind === 'diff') {
      if (lastWriteToolId === null) break
      const list = diffsByToolId.get(lastWriteToolId)
      if (list === undefined) diffsByToolId.set(lastWriteToolId, [candidate])
      else list.push(candidate)
      end = next
      continue
    }

    if (candidate.kind === 'tool') {
      const candidateKind = toolKindOf(candidate, v3)
      if (candidateKind === 'message' || candidateKind === 'steps' || isDelegationToolItem(candidate, v3)) {
        // sendmessage、update_steps 与 Subtask/委派类工具作为自然时序边界独立渲染，既不归入思考/工具折叠块，也不被后置打乱上下文顺序。
        break
      }
      if (
        isGroupableTool(candidate, v3, subagents, showToolOutput) &&
        !parentHasChild.has(candidate.toolId)
      ) {
        tools.push(candidate)
        lastWriteToolId = toolKindOf(candidate, v3) === 'write' ? candidate.toolId : null
        end = next
        continue
      }
      // 运行中实时命令、显式后台任务保持在工作块下方独立可见，但不切碎前后思考与普通工具的聚合。
      standaloneTools.push(candidate)
      lastWriteToolId = null
      end = next
      continue
    }

    // user / assistant / compaction / answered / notice：自然切段。
    break
  }

  const hasAggregation =
    reasonings.length >= 2 || tools.length >= 2 || (reasonings.length >= 1 && tools.length >= 1)
  if (!hasAggregation) return null
  return { reasonings, tools, diffsByToolId, standaloneTools, end }
}
