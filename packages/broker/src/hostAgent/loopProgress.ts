import { createHash } from 'node:crypto'

export interface StepToolCallSummary {
  toolName: string
  input: Record<string, unknown>
  isPureReadOnly: boolean
  outputHash: string
  outputChars: number
  isError: boolean
  isEmpty: boolean
}

export function hashToolOutput(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

function asNonEmptyString(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined
  const trimmed = val.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function asFiniteNonNegativeInt(val: unknown): number | undefined {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return undefined
  return Math.floor(val)
}

/**
 * 提取受支持纯只读工具的实体键（用于判定新实体巡检进展与单实体累计字符护栏）。
 * `search_history` 及全部写工具返回 undefined（不参与进展放宽）。
 */
export function extractReadOnlyEntityKey(
  toolName: string,
  input: Record<string, unknown>,
): string | undefined {
  switch (toolName) {
    case 'get_task_detail':
    case 'get_task_diff': {
      const chatId = asNonEmptyString(input.chatId)
      if (chatId === undefined) return undefined
      const deviceId = asNonEmptyString(input.deviceId) ?? 'local'
      return `${deviceId}:${chatId}`
    }
    case 'memory_read':
      return asNonEmptyString(input.uri)
    case 'bot_ui_read':
      return asNonEmptyString(input.path)
    case 'get_mission':
      return asNonEmptyString(input.chatId)
    case 'get_flow': {
      const flowId = asNonEmptyString(input.flowId)
      if (flowId === undefined) return undefined
      const botId = asNonEmptyString(input.botId) ?? 'self'
      return `${botId}:${flowId}`
    }
    case 'list_flow_runs': {
      const botId = asNonEmptyString(input.botId) ?? 'self'
      const flowId = asNonEmptyString(input.flowId) ?? '*'
      return `${botId}:${flowId}`
    }
    case 'get_state_snapshot': {
      const section = asNonEmptyString(input.section)
      if (section === undefined) return undefined
      const deviceId = asNonEmptyString(input.deviceId) ?? 'local'
      const projectPath = asNonEmptyString(input.projectPath) ?? '*'
      return `${section}:${deviceId}:${projectPath}`
    }
    case 'read_history':
      return 'history'
    default:
      return undefined
  }
}

export interface ProgressTrackerState {
  seenOutputHashes: Set<string>
  seenEntities: Set<string>
  taskDetailMaxOffset: Map<string, number>
  readHistoryMaxEndSeq?: number
}

export function createProgressTrackerState(): ProgressTrackerState {
  return {
    seenOutputHashes: new Set<string>(),
    seenEntities: new Set<string>(),
    taskDetailMaxOffset: new Map<string, number>(),
  }
}

/**
 * 判定单工具步是否为有效只读进展步，并更新已见实体/分页水位/输出哈希集合：
 * - 全部调用须为纯只读、无错、非空且输出哈希新颖；
 * - 每条调用须满足：严格递增分页/区间（get_task_detail textOffset 严格递增、read_history endSeq 严格向前推进）
 *   或访问未读新实体键。
 */
export function evaluateAndTrackStepProgress(
  state: ProgressTrackerState,
  stepCalls: readonly StepToolCallSummary[] | undefined,
  anyIntercepted: boolean,
  allErrored: boolean,
): boolean {
  if (anyIntercepted || allErrored || stepCalls === undefined || stepCalls.length === 0) {
    return false
  }

  let isProgress = true
  const batchHashes = new Set<string>()
  const batchTaskOffsets = new Map<string, Set<number>>()
  const batchTaskMaxOffset = new Map<string, number>()
  const batchNewEntities = new Set<string>()
  let batchHistoryMaxEndSeq = state.readHistoryMaxEndSeq

  for (const call of stepCalls) {
    if (!call.isPureReadOnly || call.isError || call.isEmpty) {
      isProgress = false
      break
    }
    if (state.seenOutputHashes.has(call.outputHash) || batchHashes.has(call.outputHash)) {
      isProgress = false
      break
    }
    batchHashes.add(call.outputHash)

    const entityKey = extractReadOnlyEntityKey(call.toolName, call.input)
    if (entityKey === undefined) {
      isProgress = false
      break
    }
    const scopedEntity = `${call.toolName}::${entityKey}`

    if (call.toolName === 'get_task_detail') {
      const prevMax = state.taskDetailMaxOffset.get(entityKey)
      const offset = asFiniteNonNegativeInt(call.input.textOffset)
      const isUnseenEntity = !state.seenEntities.has(scopedEntity) && !batchNewEntities.has(scopedEntity)
      if (isUnseenEntity) {
        batchNewEntities.add(scopedEntity)
        if (offset !== undefined) {
          batchTaskMaxOffset.set(entityKey, Math.max(batchTaskMaxOffset.get(entityKey) ?? -1, offset))
          const set = batchTaskOffsets.get(entityKey) ?? new Set<number>()
          set.add(offset)
          batchTaskOffsets.set(entityKey, set)
        } else {
          batchTaskMaxOffset.set(entityKey, Math.max(batchTaskMaxOffset.get(entityKey) ?? -1, -1))
        }
      } else if (offset !== undefined) {
        const baseline = prevMax ?? -1
        const seenInBatch = batchTaskOffsets.get(entityKey)
        if (offset <= baseline || (seenInBatch !== undefined && seenInBatch.has(offset))) {
          isProgress = false
          break
        }
        const set = seenInBatch ?? new Set<number>()
        set.add(offset)
        batchTaskOffsets.set(entityKey, set)
        batchTaskMaxOffset.set(entityKey, Math.max(batchTaskMaxOffset.get(entityKey) ?? baseline, offset))
      } else {
        isProgress = false
        break
      }
    } else if (call.toolName === 'read_history') {
      const startSeq = asFiniteNonNegativeInt(call.input.startSeq)
      const endSeq = asFiniteNonNegativeInt(call.input.endSeq)
      if (startSeq === undefined || endSeq === undefined || endSeq < startSeq) {
        isProgress = false
        break
      }
      if (batchHistoryMaxEndSeq !== undefined && endSeq <= batchHistoryMaxEndSeq) {
        isProgress = false
        break
      }
      batchHistoryMaxEndSeq = endSeq
      batchNewEntities.add(scopedEntity)
    } else {
      if (state.seenEntities.has(scopedEntity) || batchNewEntities.has(scopedEntity)) {
        isProgress = false
        break
      }
      batchNewEntities.add(scopedEntity)
    }
  }

  // 无论是否判定为进展步，均记录已观测到的非错非空输出哈希与实体，避免后续重复内容被误判为新进展
  for (const call of stepCalls) {
    if (!call.isError && !call.isEmpty) {
      state.seenOutputHashes.add(call.outputHash)
      const entityKey = extractReadOnlyEntityKey(call.toolName, call.input)
      if (entityKey !== undefined) {
        state.seenEntities.add(`${call.toolName}::${entityKey}`)
        if (call.toolName === 'get_task_detail') {
          const offset = asFiniteNonNegativeInt(call.input.textOffset)
          const prev = state.taskDetailMaxOffset.get(entityKey) ?? -1
          state.taskDetailMaxOffset.set(entityKey, offset !== undefined ? Math.max(prev, offset) : prev)
        } else if (call.toolName === 'read_history') {
          const endSeq = asFiniteNonNegativeInt(call.input.endSeq)
          if (endSeq !== undefined) {
            state.readHistoryMaxEndSeq =
              state.readHistoryMaxEndSeq !== undefined
                ? Math.max(state.readHistoryMaxEndSeq, endSeq)
                : endSeq
          }
        }
      }
    }
  }

  if (isProgress) {
    for (const [k, v] of batchTaskMaxOffset.entries()) {
      const prev = state.taskDetailMaxOffset.get(k) ?? -1
      state.taskDetailMaxOffset.set(k, Math.max(prev, v))
    }
    if (batchHistoryMaxEndSeq !== undefined) {
      state.readHistoryMaxEndSeq = batchHistoryMaxEndSeq
    }
  }

  return isProgress
}

export function buildSameToolSoftReminder(
  toolName: string,
  steps: number,
  breakThreshold: number,
): string {
  if (toolName === 'get_task_detail') {
    return `[系统提醒：你已连续 ${steps} 步仅调用工具 "get_task_detail"（累计 ${breakThreshold} 步将触发收敛收尾）。如需继续阅读超长正文，请根据 lastAssistantTextMeta.totalChars / nextParallelOffsets 在下一步同一步并行发起最多 4 个不同 textOffset 的调用；若已获取关键信息，请直接汇总答复。]`
  }
  return `[系统提醒：你已连续 ${steps} 步仅调用工具 "${toolName}"（累计 ${breakThreshold} 步将触发收敛收尾），请评估是否可改用其他工具、在同一步并行批量查询，或基于已有结果直接汇总答复。]`
}
