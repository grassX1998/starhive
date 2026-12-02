import {
  MAX_CHAT_TEXT_CHARS,
  type ChatToolDetail,
  type ChatToolStatus,
} from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import { isRecord, safeJson, truncate } from '../shared/parse.js'
import { SUMMARY_LIMIT } from './helpers.js'
import { countDiff, toolStatus } from './protocol.js'

export interface MappedCodexItem {
  events: AdapterEvent[]
  finalAssistantText?: string
  compaction?: 'started' | 'completed'
}

export interface MapCodexItemOptions {
  durationMs?: number
}

const VALID_CHILD_REF_RE = /^[A-Za-z0-9._:-]{1,128}$/

function nonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined
}

function intField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined
}

function pickDurationMs(
  nativeDuration: unknown,
  fallbackDurationMs: number | undefined,
  completed: boolean,
): number | undefined {
  if (!completed) return undefined
  const native = nonNegInt(nativeDuration)
  if (native !== undefined) return native
  return fallbackDurationMs !== undefined && Number.isFinite(fallbackDurationMs) && fallbackDurationMs >= 0
    ? Math.floor(fallbackDurationMs)
    : undefined
}

/** 将 Codex `item/started` 与 `item/completed` 通知归一化为 AdapterEvent 列表。 */
export function mapCodexItem(
  params: Record<string, unknown>,
  completed: boolean,
  options: MapCodexItemOptions = {},
): MappedCodexItem {
  const item = isRecord(params.item) ? params.item : null
  if (item === null || typeof item.type !== 'string' || typeof item.id !== 'string') {
    return { events: [] }
  }
  switch (item.type) {
    case 'agentMessage':
      if (completed && typeof item.text === 'string' && item.text.length > 0) {
        return { events: [], finalAssistantText: item.text }
      }
      return { events: [] }
    case 'commandExecution':
      return { events: [mapCommandItem(item, completed, options.durationMs)] }
    case 'fileChange':
      return { events: mapFileChangeItem(item, completed, options.durationMs) }
    case 'webSearch':
      return { events: [mapWebSearchItem(item, completed, options.durationMs)] }
    case 'mcpToolCall':
      return { events: [mapMcpToolItem(item, completed, options.durationMs)] }
    case 'dynamicToolCall':
      return { events: [mapDynamicToolItem(item, completed, options.durationMs)] }
    case 'collabAgentToolCall':
      return { events: [mapCollabToolItem(item, completed, options.durationMs)] }
    case 'plan':
      return { events: mapPlanItem(item, completed) }
    case 'contextCompaction':
      return { events: [], compaction: completed ? 'completed' : 'started' }
    default:
      return { events: [] }
  }
}

function mapCommandItem(
  item: Record<string, unknown>,
  completed: boolean,
  fallbackDurationMs?: number,
): AdapterEvent {
  const command = typeof item.command === 'string' ? item.command.trim() : ''
  const cwd = typeof item.cwd === 'string' && item.cwd.trim().length > 0 ? item.cwd.trim() : undefined
  const exitCode = completed ? intField(item.exitCode) : undefined
  const output =
    completed && typeof item.aggregatedOutput === 'string' && item.aggregatedOutput.length > 0
      ? item.aggregatedOutput
      : undefined
  const input = JSON.stringify({ command, ...(cwd !== undefined ? { cwd } : {}) })
  const durationMs = pickDurationMs(item.durationMs, fallbackDurationMs, completed)
  const detail: ChatToolDetail | undefined =
    command.length > 0
      ? {
          command: truncate(command, MAX_CHAT_TEXT_CHARS),
          ...(cwd !== undefined ? { cwd: truncate(cwd, 4096) } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
        }
      : undefined
  return {
    type: 'tool_call',
    id: item.id as string,
    name: 'exec_command',
    status: toolStatus(item.status, completed),
    summary: command.length > 0 ? `运行命令 ${truncate(command, SUMMARY_LIMIT)}` : '运行命令',
    kind: 'shell',
    ...(detail !== undefined ? { detail } : {}),
    input,
    ...(output !== undefined ? { output } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}

function mapFileChangeItem(
  item: Record<string, unknown>,
  completed: boolean,
  fallbackDurationMs?: number,
): AdapterEvent[] {
  const changes = Array.isArray(item.changes) ? item.changes.filter(isRecord) : []
  const paths = changes
    .map(change => (typeof change.path === 'string' ? change.path.trim() : ''))
    .filter(path => path.length > 0)
  const summary =
    paths.length === 0
      ? '修改文件'
      : paths.length === 1
        ? `修改文件 ${truncate(paths[0] as string, SUMMARY_LIMIT)}`
        : `修改 ${paths.length} 个文件`
  const durationMs = pickDurationMs(item.durationMs, fallbackDurationMs, completed)

  const diffEvents: AdapterEvent[] = []
  let singleAdded: number | undefined
  let singleRemoved: number | undefined
  if (completed) {
    for (const change of changes) {
      const path = typeof change.path === 'string' ? change.path.trim() : ''
      const diff = typeof change.diff === 'string' ? change.diff : ''
      if (path.length === 0 || diff.length === 0) continue
      const counts = countDiff(diff)
      if (paths.length === 1) {
        singleAdded = counts.added
        singleRemoved = counts.removed
      }
      diffEvents.push({
        type: 'file_diff',
        path,
        added: counts.added,
        removed: counts.removed,
        patch: diff,
      })
    }
  }

  const detail: ChatToolDetail | undefined =
    paths.length === 1
      ? {
          path: truncate(paths[0] as string, 4096),
          ...(singleAdded !== undefined ? { added: singleAdded } : {}),
          ...(singleRemoved !== undefined ? { removed: singleRemoved } : {}),
        }
      : undefined

  const events: AdapterEvent[] = [
    {
      type: 'tool_call',
      id: item.id as string,
      name: 'apply_patch',
      status: toolStatus(item.status, completed),
      summary,
      kind: 'edit',
      ...(detail !== undefined ? { detail } : {}),
      ...(paths.length > 0 ? { input: JSON.stringify({ paths }) } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    },
  ]
  events.push(...diffEvents)
  return events
}

function mapWebSearchItem(
  item: Record<string, unknown>,
  completed: boolean,
  fallbackDurationMs?: number,
): AdapterEvent {
  const query = typeof item.query === 'string' ? item.query.trim() : ''
  const action = isRecord(item.action) ? item.action : null
  const actionType = action !== null && typeof action.type === 'string' ? action.type : undefined
  const url =
    action !== null && typeof action.url === 'string' && action.url.trim().length > 0
      ? action.url.trim()
      : undefined
  const pattern =
    action !== null && typeof action.pattern === 'string' && action.pattern.trim().length > 0
      ? action.pattern.trim()
      : undefined

  let summary: string
  if (actionType === 'openPage' && url !== undefined) {
    summary = `访问网页 ${truncate(url, SUMMARY_LIMIT)}`
  } else if (actionType === 'findInPage' && pattern !== undefined) {
    summary = `页内查找 ${truncate(pattern, SUMMARY_LIMIT)}`
  } else if (query.length > 0) {
    summary = `网页搜索 ${truncate(query, SUMMARY_LIMIT)}`
  } else if (url !== undefined) {
    summary = `访问网页 ${truncate(url, SUMMARY_LIMIT)}`
  } else {
    summary = '网页搜索'
  }

  const detail: ChatToolDetail | undefined =
    url !== undefined ? { url: truncate(url, 4096) } : undefined
  const input = safeJson({
    ...(query.length > 0 ? { query } : {}),
    ...(action !== null ? { action } : {}),
  })
  const output =
    completed && Array.isArray(item.results) && item.results.length > 0
      ? truncate(safeJson(item.results), 8_000)
      : undefined
  const durationMs = pickDurationMs(item.durationMs, fallbackDurationMs, completed)

  return {
    type: 'tool_call',
    id: item.id as string,
    name: 'web_search',
    status: completed ? 'succeeded' : 'running',
    summary,
    kind: 'web',
    ...(detail !== undefined ? { detail } : {}),
    ...(input.length > 2 ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}

function mapMcpToolItem(
  item: Record<string, unknown>,
  completed: boolean,
  fallbackDurationMs?: number,
): AdapterEvent {
  const server = typeof item.server === 'string' ? item.server : 'mcp'
  const tool = typeof item.tool === 'string' ? item.tool : 'tool'
  const name = truncate(`${server}/${tool}`, 128)
  const error =
    isRecord(item.error) && typeof item.error.message === 'string' ? item.error.message : undefined
  const result = completed && item.result !== undefined ? safeJson(item.result) : undefined
  const durationMs = pickDurationMs(item.durationMs, fallbackDurationMs, completed)
  return {
    type: 'tool_call',
    id: item.id as string,
    name,
    status: toolStatus(item.status, completed),
    summary: `调用工具 ${name}`,
    ...(item.arguments !== undefined ? { input: safeJson(item.arguments) } : {}),
    ...(error !== undefined
      ? { output: error }
      : result !== undefined
        ? { output: truncate(result, 4000) }
        : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}

function mapDynamicToolItem(
  item: Record<string, unknown>,
  completed: boolean,
  fallbackDurationMs?: number,
): AdapterEvent {
  const tool = typeof item.tool === 'string' ? item.tool : 'tool'
  const name = truncate(tool, 128)
  const success = item.success
  const status: ChatToolStatus = completed
    ? success === false
      ? 'failed'
      : 'succeeded'
    : 'running'
  const durationMs = pickDurationMs(item.durationMs, fallbackDurationMs, completed)
  return {
    type: 'tool_call',
    id: item.id as string,
    name,
    status,
    summary: `调用工具 ${name}`,
    ...(item.arguments !== undefined ? { input: safeJson(item.arguments) } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}

function hasRunningCollabAgent(item: Record<string, unknown>): boolean {
  const states = isRecord(item.agentsStates) ? item.agentsStates : null
  if (states === null) return false
  for (const rawState of Object.values(states)) {
    const agentStatus =
      isRecord(rawState) && typeof rawState.status === 'string' ? rawState.status : ''
    if (
      agentStatus === 'running' ||
      agentStatus === 'pendingInit' ||
      agentStatus === 'in_progress'
    ) {
      return true
    }
  }
  return false
}

function mapCollabToolItem(
  item: Record<string, unknown>,
  completed: boolean,
  fallbackDurationMs?: number,
): AdapterEvent {
  const tool = typeof item.tool === 'string' && item.tool.length > 0 ? item.tool : 'agent'
  const prompt = typeof item.prompt === 'string' ? item.prompt.trim() : ''
  const model = typeof item.model === 'string' && item.model.trim().length > 0 ? item.model.trim() : undefined
  const receivers = Array.isArray(item.receiverThreadIds)
    ? item.receiverThreadIds.filter(
        (id): id is string => typeof id === 'string' && VALID_CHILD_REF_RE.test(id),
      )
    : []
  const childRef = receivers[0]
  const description = prompt.length > 0 ? truncate(prompt, SUMMARY_LIMIT) : `协调子代理（${tool}）`
  const detail: ChatToolDetail = {
    description: truncate(description, MAX_CHAT_TEXT_CHARS),
    subagentType: truncate(model ?? tool, 128),
  }
  const inputObj: Record<string, unknown> = {
    tool,
    ...(prompt.length > 0 ? { prompt } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(receivers.length > 0 ? { receiverThreadIds: receivers } : {}),
  }
  const rawStatus = toolStatus(item.status, completed)
  // spawnAgent 等异步拉起子代理的工具在 item/completed 时子线程可能仍在运行：保持 running 直到子线程结束。
  const stillRunning = completed && rawStatus === 'succeeded' && hasRunningCollabAgent(item)
  const status: ChatToolStatus = stillRunning ? 'running' : rawStatus
  const durationMs = stillRunning
    ? undefined
    : pickDurationMs(item.durationMs, fallbackDurationMs, completed)

  return {
    type: 'tool_call',
    id: item.id as string,
    name: truncate(`collab/${tool}`, 128),
    status,
    summary: prompt.length > 0 ? `子代理：${truncate(prompt, SUMMARY_LIMIT)}` : `协调子代理（${tool}）`,
    kind: 'task',
    detail,
    input: safeJson(inputObj),
    ...(childRef !== undefined ? { childRef } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}

function mapPlanItem(item: Record<string, unknown>, completed: boolean): AdapterEvent[] {
  if (!completed) return []
  const text = typeof item.text === 'string' ? item.text.trim() : ''
  if (text.length === 0) return []
  // 复用 host 的 maybeMirrorInlinePlanTool('update_plan')：自动落盘到 $STARHIVE_PLAN_DIR/plan.md 并驱动侧栏 PLAN 面板。
  return [
    {
      type: 'tool_call',
      id: item.id as string,
      name: 'update_plan',
      status: 'succeeded',
      summary: '更新执行计划',
      input: JSON.stringify({ plan: text }),
    },
  ]
}
