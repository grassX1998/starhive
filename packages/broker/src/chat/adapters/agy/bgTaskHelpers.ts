import { open } from 'node:fs/promises'

import type { ChatToolDetail } from '@starhive/protocol'

import { resolveAgyBrainDir } from '../../shared/planEnv.js'
import type { ToolState } from '../shared/acp/acpProtocol.js'
import { isRecord, stringField } from '../shared/parse.js'
import {
  evaluateChildTranscriptTerminal,
  readChildTranscriptTailAsync,
  resolveSafeAgyFileAsync,
} from './subagentDisk.js'

export type AgyBgTaskCategory =
  | 'oneshot_timer'
  | 'cron'
  | 'daemon'
  | 'bg_command'
  | 'workflow'
  | 'swarm'

export interface AgyBgTaskRecord {
  toolId: string
  name: string
  summary: string
  kind?: string
  detail?: ChatToolDetail
  input?: string
  bgTaskId?: string
  swarmName?: string
  category: AgyBgTaskCategory
  expectedFireAt?: number
  startedAt: number
  seenTurnFinish?: boolean
}

export const AGY_BG_OUTPUT_RE =
  /running in the background|running as a background task|command is still running|backgrounded|已转入后台运行/i
const AGY_BG_TASK_ID_RE =
  /(?:TaskId|task_id|taskId|task\s+id)["']?\s*[:=]\s*["']?([A-Za-z0-9_.:/-]{2,160})/i
const AGY_BG_TASK_ID_VALUE_RE = /^[A-Za-z0-9_.:/-]{2,160}$/
const AGY_TERMINAL_STATUS_RE =
  /^(?:completed|exited|finished|terminated|stopped|cancelled|canceled|failed)$/i
const AGY_TERMINAL_DURATION_RE = /\bDuration:\s*\d+/i

export const BG_TASK_TERMINAL_STATUS_RE =
  /\b(?:exited|completed|finished|terminated|stopped|cancelled|canceled|failed)\b/i
export const BG_TASK_STILL_RUNNING_RE = /\b(?:running|in_progress|active|pending)\b/i
export const BG_TASK_NOT_FOUND_RE =
  /\b(?:not\s+found|no\s+such\s+task|unknown\s+task|already\s+(?:finished|completed|exited|stopped|cancelled|canceled))\b/i
const BG_TASK_EMPTY_LIST_RE =
  /\b(?:no\s+(?:running|active|background)\s+tasks?|0\s+running\s+tasks?)\b|^\s*\[\s*\]\s*$/i
const BG_TASK_LIST_TRUNCATED_RE = /\btruncated\b|\bmore\s+tasks?\b|\.\.\./i
const BG_TASK_LIST_ID_GLOBAL_RE =
  /(?:TaskId|task_id|taskId|task\s+id)["']?\s*[:=]\s*["']?([A-Za-z0-9_.:/-]{2,160})/gi
const BG_TASK_CONV_ID_GLOBAL_RE = /\b([0-9a-f-]{16,64}\/task-\d+)\b/gi

/** 提取 agy 后台原语（run_command / run_workflow / schedule）返回的后台 TaskId（兼容 `<convId>/task-<N>`）。 */
export function extractAgyBgTaskId(rawOutput: unknown, output: string | undefined): string | undefined {
  if (isRecord(rawOutput)) {
    const direct =
      stringField(rawOutput.taskId) ??
      stringField(rawOutput.task_id) ??
      stringField(rawOutput.TaskId) ??
      stringField(rawOutput.id)
    if (direct !== undefined && AGY_BG_TASK_ID_VALUE_RE.test(direct)) return direct
  }
  if (output !== undefined && output.length > 0) {
    const match = AGY_BG_TASK_ID_RE.exec(output)
    if (match?.[1] !== undefined) return match[1]
  }
  return undefined
}

/** 负向终态门控：命中明确完成/退出特征时，禁止将 ACP `completed` 误判为刚转入后台。 */
export function hasExplicitAgyTerminalEvidence(
  rawOutput: unknown,
  output: string | undefined,
): boolean {
  const rec = isRecord(rawOutput) ? rawOutput : undefined
  if (rec !== undefined) {
    if (typeof rec.exit_code === 'number' || typeof rec.exitCode === 'number') return true
    if (typeof rec.status === 'string' && AGY_TERMINAL_STATUS_RE.test(rec.status.trim())) return true
  }
  if (
    output !== undefined &&
    output.length > 0 &&
    !AGY_BG_OUTPUT_RE.test(output) &&
    AGY_TERMINAL_DURATION_RE.test(output)
  ) {
    return true
  }
  return false
}

/**
 * 证据驱动判定 ACP `completed` 工具调用是否为仍在后台持续运行的 agy 异步原语：
 * - 命中明确终态证据（`exit_code`/`exitCode`/终态 `status`/无后台标记的 `Duration:`）一律返回 `false`；
 * - `schedule`：仅命中显式后台标记/文案，或（兼容启动即返回 `completed` 的 ACP 变体）带 `CronExpression` + `taskId` + `scheduled` 启动回执；
 * - `run_command` / `run_workflow`：仅命中显式后台标记或后台运行文案；
 * - `swarm(add)`：仅命中显式后台标记、后台文案或 `spawned` 回执。
 */
export function isAgyAsyncBgLaunch(
  state: ToolState,
  rawOutput: unknown,
  output: string | undefined,
): boolean {
  if (hasExplicitAgyTerminalEvidence(rawOutput, output)) return false
  const lower = state.name.toLowerCase()
  const input = state.rawInput
  const rec = isRecord(rawOutput) ? rawOutput : undefined
  const rawBgFlag =
    rec !== undefined &&
    (rec.background === true ||
      rec.is_background === true ||
      rec.running === true ||
      rec.status === 'running')
  const hasBgOutput = output !== undefined && AGY_BG_OUTPUT_RE.test(output)
  const bgTaskId = extractAgyBgTaskId(rawOutput, output)

  if (lower === 'schedule') {
    if (rawBgFlag || hasBgOutput) return true
    const hasCron = (stringField(input.CronExpression) ?? stringField(input.cronExpression)) !== undefined
    return hasCron && bgTaskId !== undefined && output !== undefined && /\bscheduled\b/i.test(output)
  }
  if (lower === 'swarm') {
    const action = (stringField(input.action) ?? '').toLowerCase()
    if (action !== 'add') return false
    return rawBgFlag || hasBgOutput || (output !== undefined && /\bspawned\b/i.test(output))
  }
  if (lower === 'run_workflow' || lower === 'run_command' || state.kind === 'execute') {
    return rawBgFlag || hasBgOutput
  }
  return false
}

/** 分类后台任务并解析一次性定时器预计触发时刻（用于有界自愈，严格区分 daemon/cron）。 */
export function classifyAgyBgTask(
  state: ToolState,
): { category: AgyBgTaskCategory; expectedFireAt?: number } {
  const lower = state.name.toLowerCase()
  const input = state.rawInput
  if (lower === 'schedule') {
    const cron = stringField(input.CronExpression) ?? stringField(input.cronExpression)
    if (cron !== undefined) return { category: 'cron' }
    const durationSec =
      typeof input.DurationSeconds === 'number' && Number.isFinite(input.DurationSeconds) && input.DurationSeconds > 0
        ? input.DurationSeconds
        : typeof input.durationSeconds === 'number' && Number.isFinite(input.durationSeconds) && input.durationSeconds > 0
          ? input.durationSeconds
          : undefined
    if (durationSec !== undefined) {
      return {
        category: 'oneshot_timer',
        expectedFireAt: state.startedAt + Math.round(durationSec * 1000),
      }
    }
    return { category: 'cron' }
  }
  if (lower === 'swarm') return { category: 'swarm' }
  if (lower === 'run_workflow') return { category: 'workflow' }
  if (input.IsDaemon === true || input.isDaemon === true) return { category: 'daemon' }
  return { category: 'bg_command' }
}

/** 判定仍处于 `in_progress` 的顶层工具是否属于合法可跨 turn 存活的后台原语（保护白名单）。 */
export function isAgyPotentialCrossTurnBgTool(state: ToolState): boolean {
  const lower = state.name.toLowerCase()
  if (lower === 'schedule' || lower === 'run_workflow') return true
  if (lower === 'run_command' || state.kind === 'execute') return true
  if (lower === 'swarm') {
    const action = (stringField(state.rawInput.action) ?? '').toLowerCase()
    return action === '' || action === 'add'
  }
  return false
}

/** 解析 `manage_task(list)` 输出中的活跃 TaskId 集合；存在截断或格式不明确时返回 `{ known: false }` 以保底不误清。 */
export function parseActiveBgTaskList(
  rawOutput: unknown,
  output: string | undefined,
): { known: true; activeIds: Set<string> } | { known: false } {
  if (output !== undefined && BG_TASK_LIST_TRUNCATED_RE.test(output)) return { known: false }
  const structuredList = Array.isArray(rawOutput)
    ? rawOutput
    : isRecord(rawOutput) && Array.isArray(rawOutput.tasks) && rawOutput.truncated !== true
      ? rawOutput.tasks
      : undefined
  if (structuredList !== undefined) {
    const activeIds = new Set<string>()
    for (const entry of structuredList) {
      if (!isRecord(entry)) continue
      const id = extractAgyBgTaskId(entry, undefined)
      if (id === undefined) continue
      const st = stringField(entry.status) ?? ''
      if (st.length > 0 && BG_TASK_TERMINAL_STATUS_RE.test(st) && !BG_TASK_STILL_RUNNING_RE.test(st)) {
        continue
      }
      activeIds.add(id)
    }
    return { known: true, activeIds }
  }
  if (output === undefined || output.trim().length === 0) return { known: false }
  if (BG_TASK_EMPTY_LIST_RE.test(output)) return { known: true, activeIds: new Set() }
  const activeIds = new Set<string>()
  let sawAnyId = false
  for (const line of output.split(/\r?\n/)) {
    const lineIds: string[] = []
    for (const match of line.matchAll(BG_TASK_LIST_ID_GLOBAL_RE)) {
      if (match[1] !== undefined) lineIds.push(match[1])
    }
    for (const match of line.matchAll(BG_TASK_CONV_ID_GLOBAL_RE)) {
      if (match[1] !== undefined) lineIds.push(match[1])
    }
    if (lineIds.length === 0) continue
    sawAnyId = true
    const lineIsTerminal =
      BG_TASK_TERMINAL_STATUS_RE.test(line) && !BG_TASK_STILL_RUNNING_RE.test(line)
    if (!lineIsTerminal) {
      for (const id of lineIds) activeIds.add(id)
    }
  }
  return sawAnyId ? { known: true, activeIds } : { known: false }
}

export interface BgTaskControlMatchTarget {
  toolId: string
  name: string
  bgTaskId?: string
  swarmName?: string
  startedAt: number
}

export interface BgTaskSettlementDecision {
  toolId: string
  status: 'succeeded' | 'failed' | 'cancelled'
  output: string
}

/** 解析 `manage_task(kill/status/list)` 与 `swarm(kill)` 对已跟踪后台任务的结算指令。 */
export function resolveControlToolBgSettlements(
  bgTasks: Iterable<BgTaskControlMatchTarget>,
  state: ToolState,
  rawInput: Record<string, unknown>,
  rawOutput: unknown,
  output: string | undefined,
): BgTaskSettlementDecision[] {
  const lower = state.name.toLowerCase()
  const items = [...bgTasks]
  if (items.length === 0) return []

  if (lower === 'manage_task') {
    const action = (stringField(rawInput.Action) ?? stringField(rawInput.action) ?? '').toLowerCase()
    if (action === 'list') {
      const parsed = parseActiveBgTaskList(rawOutput, output)
      if (!parsed.known) return []
      const settlements: BgTaskSettlementDecision[] = []
      for (const item of items) {
        if (item.bgTaskId === undefined || item.startedAt > state.startedAt) continue
        if (!parsed.activeIds.has(item.bgTaskId)) {
          settlements.push({
            toolId: item.toolId,
            status: 'succeeded',
            output: '后台任务已不在活跃任务列表中',
          })
        }
      }
      return settlements
    }
    const taskId = stringField(rawInput.TaskId) ?? stringField(rawInput.taskId)
    if (taskId === undefined) return []
    const target = items.find(item => item.bgTaskId === taskId || item.toolId === taskId)
    if (target === undefined) return []
    if (action === 'kill') {
      return [{ toolId: target.toolId, status: 'cancelled', output: '后台任务已停止' }]
    }
    if (action === 'status' && output !== undefined && !BG_TASK_STILL_RUNNING_RE.test(output)) {
      if (BG_TASK_NOT_FOUND_RE.test(output)) {
        const isMissing = /\b(?:not\s+found|no\s+such\s+task|unknown\s+task|failed)\b/i.test(output)
        return [{ toolId: target.toolId, status: isMissing ? 'failed' : 'succeeded', output }]
      }
      if (BG_TASK_TERMINAL_STATUS_RE.test(output)) {
        return [{ toolId: target.toolId, status: /\bfailed\b/i.test(output) ? 'failed' : 'succeeded', output }]
      }
    }
    return []
  }

  if (lower === 'swarm') {
    const action = (stringField(rawInput.action) ?? '').toLowerCase()
    if (action !== 'kill') return []
    const targetName = stringField(rawInput.name)
    if (targetName === undefined) return []
    return items
      .filter(item => item.name.toLowerCase() === 'swarm' && (targetName === 'all' || item.swarmName === targetName))
      .map(item => ({ toolId: item.toolId, status: 'cancelled' as const, output: '协作代理已终止' }))
  }

  return []
}

export function findLatestActiveWorkflow(
  bgTasks: Iterable<AgyBgTaskRecord>,
  tools: Iterable<[string, ToolState]>,
): { toolId: string; startedAt: number } | undefined {
  let best: { toolId: string; startedAt: number } | undefined
  for (const record of bgTasks) {
    if (record.category !== 'workflow') continue
    if (best === undefined || record.startedAt > best.startedAt) {
      best = { toolId: record.toolId, startedAt: record.startedAt }
    }
  }
  for (const [toolId, state] of tools) {
    if (state.parentId !== undefined || state.name.toLowerCase() !== 'run_workflow') continue
    if (best === undefined || state.startedAt > best.startedAt) {
      best = { toolId, startedAt: state.startedAt }
    }
  }
  return best
}

/** 检查 workflow 名下所有已观测子会话是否全部终态；任一仍在运行或无法确认时返回 undefined。 */
export async function evaluateWorkflowChildrenTerminal(
  children: ReadonlySet<string> | undefined,
  hasActiveChildTools: (childId: string) => boolean,
): Promise<'succeeded' | 'failed' | undefined> {
  if (children === undefined || children.size === 0) return undefined
  let anyFailed = false
  for (const childId of children) {
    if (hasActiveChildTools(childId)) return undefined
    const tailRes = await readChildTranscriptTailAsync(childId)
    if (tailRes.kind !== 'read' || tailRes.tail === undefined) return undefined
    const terminal = evaluateChildTranscriptTerminal(tailRes.tail)
    if (terminal === undefined) return undefined
    if (terminal.status === 'failed') anyFailed = true
  }
  return anyFailed ? 'failed' : 'succeeded'
}

export function buildAgyBgTaskRecord(
  toolId: string,
  state: ToolState,
  presentation: { summary: string; kind?: string; detail?: ChatToolDetail },
  inputText: string | undefined,
  rawOutput: unknown,
  output: string | undefined,
): AgyBgTaskRecord {
  const bgTaskId = extractAgyBgTaskId(rawOutput, output)
  const swarmName = state.name.toLowerCase() === 'swarm' ? stringField(state.rawInput.name) : undefined
  const { category, expectedFireAt } = classifyAgyBgTask(state)
  return {
    toolId,
    name: state.name,
    summary: presentation.summary,
    ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
    ...(presentation.detail !== undefined ? { detail: presentation.detail } : {}),
    ...(inputText !== undefined ? { input: inputText } : {}),
    ...(bgTaskId !== undefined ? { bgTaskId } : {}),
    ...(swarmName !== undefined ? { swarmName } : {}),
    category,
    ...(expectedFireAt !== undefined ? { expectedFireAt } : {}),
    startedAt: state.startedAt,
  }
}

export function extractTopLevelSubagentRoleAndType(
  rawInput: Record<string, unknown>,
  title: string,
  extractFallbackTitle: (text: string | undefined) => string | undefined,
): { role: string; typeName?: string } {
  const role =
    stringField(rawInput.Role) ??
    stringField(rawInput.role) ??
    stringField(rawInput.description) ??
    extractFallbackTitle(stringField(rawInput.Prompt) ?? stringField(rawInput.prompt)) ??
    (title.length > 0 ? title : '子代理任务')
  const typeName =
    stringField(rawInput.TypeName) ??
    stringField(rawInput.typeName) ??
    stringField(rawInput.type_name) ??
    stringField(rawInput.subagent_type)
  return { role, ...(typeName !== undefined ? { typeName } : {}) }
}

/** 解析 `manage_subagents(kill / kill_all)` 参数，返回待结算目标（`'all'` 或指定 childConvId 列表）。 */
export function parseManageSubagentsKillAction(
  rawInput: Record<string, unknown>,
): 'all' | string[] | undefined {
  const action = (stringField(rawInput.Action) ?? stringField(rawInput.action) ?? '').toLowerCase()
  if (action === 'kill_all') return 'all'
  if (action !== 'kill') return undefined
  const rawIds = rawInput.ConversationIds ?? rawInput.conversationIds ?? rawInput.conversation_ids
  if (!Array.isArray(rawIds)) return undefined
  const ids = rawIds
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(item => item.length > 0)
  return ids.length > 0 ? ids : undefined
}

export function formatAgyBgRunningOutput(output: string | undefined): string {
  if (output === undefined || output.trim().length === 0) return '已转入后台运行'
  if (
    output.includes('running in the background') ||
    output.includes('running as a background task') ||
    output.includes('已转入后台运行')
  ) {
    return output
  }
  return `${output}\n已转入后台运行`
}

const ONESHOT_TRANSCRIPT_TAIL_BYTES = 64 * 1024
const WORKFLOW_COMPLETED_MARKER_RE =
  /\b(?:completed|finished|succeeded|done|exited|failed|error|workflow)\b|已完成|执行完成|执行失败/i
const WORKFLOW_FAILED_MARKER_RE = /\b(?:failed|error|exception|crashed)\b|失败/i

/** 只读核查 agy 主会话 transcript 尾部是否已收到后台 workflow 完成唤醒通知。 */
export async function hasAgyWorkflowCompletedInTranscript(
  sessionId: string | undefined,
  bgTaskId: string | undefined,
  startedAt: number,
): Promise<'succeeded' | 'failed' | undefined> {
  if (sessionId === undefined || bgTaskId === undefined || bgTaskId.length === 0) return undefined
  const brainDir = resolveAgyBrainDir(sessionId)
  if (brainDir === undefined) return undefined
  const file = await resolveSafeAgyFileAsync(brainDir, [
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  ])
  if (file === undefined || file.size === 0 || file.mtimeMs < startedAt - 5_000) return undefined
  let handle
  try {
    handle = await open(file.path, 'r')
    const len = Math.min(file.size, ONESHOT_TRANSCRIPT_TAIL_BYTES)
    const buf = Buffer.allocUnsafe(len)
    const { bytesRead } = await handle.read(buf, 0, len, file.size - len)
    const tail = buf.subarray(0, bytesRead).toString('utf8')
    const lines = tail.split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim() ?? ''
      if (!line.includes(bgTaskId)) continue
      if (AGY_BG_OUTPUT_RE.test(line)) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (!isRecord(parsed)) continue
      const type = typeof parsed.type === 'string' ? parsed.type.toUpperCase() : ''
      if (type === 'PLANNER_RESPONSE') continue
      const text =
        stringField(parsed.content) ?? stringField(parsed.message) ?? stringField(parsed.output) ?? line
      if (!WORKFLOW_COMPLETED_MARKER_RE.test(text)) continue
      return WORKFLOW_FAILED_MARKER_RE.test(text) ? 'failed' : 'succeeded'
    }
    return undefined
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/** 只读核查 agy 会话 transcript 尾部是否已出现超期一次性定时器的触发记录（保守兜底，异常返回 false）。 */
export async function hasAgyOneshotTimerFiredInTranscript(
  sessionId: string | undefined,
  startedAt: number,
  expectedFireAt: number,
): Promise<boolean> {
  const brainDir = resolveAgyBrainDir(sessionId)
  if (brainDir === undefined || sessionId === undefined) return false
  const file = await resolveSafeAgyFileAsync(brainDir, [
    '.system_generated',
    'logs',
    'transcript_full.jsonl',
  ])
  if (file === undefined || file.size === 0 || file.mtimeMs < Math.max(startedAt, expectedFireAt - 5_000)) {
    return false
  }
  let handle
  try {
    handle = await open(file.path, 'r')
    const len = Math.min(file.size, ONESHOT_TRANSCRIPT_TAIL_BYTES)
    const buf = Buffer.allocUnsafe(len)
    const { bytesRead } = await handle.read(buf, 0, len, file.size - len)
    const tail = buf.subarray(0, bytesRead).toString('utf8')
    const senderPrefix = `${sessionId}/task-`
    return (
      tail.includes(senderPrefix) ||
      (tail.includes('SYSTEM_MESSAGE') && AGY_TERMINAL_DURATION_RE.test(tail))
    )
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => undefined)
  }
}
