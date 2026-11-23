import type { ChatToolStatus } from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import { SUMMARY_LIMIT, countDiff, isRecord, safeJson, toolStatus, truncate } from './helpers.js'

export interface MappedCodexItem {
  events: AdapterEvent[]
  finalAssistantText?: string
}

/** 将 Codex `item/started` 与 `item/completed` 通知归一化为 AdapterEvent 列表。 */
export function mapCodexItem(params: Record<string, unknown>, completed: boolean): MappedCodexItem {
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
      return { events: [mapCommandItem(item, completed)] }
    case 'fileChange':
      return { events: mapFileChangeItem(item, completed) }
    case 'mcpToolCall':
      return { events: [mapMcpToolItem(item, completed)] }
    case 'dynamicToolCall':
      return { events: [mapDynamicToolItem(item, completed)] }
    case 'collabAgentToolCall':
      return { events: [mapCollabToolItem(item, completed)] }
    default:
      return { events: [] }
  }
}

function mapCommandItem(item: Record<string, unknown>, completed: boolean): AdapterEvent {
  const command = typeof item.command === 'string' ? item.command : ''
  const cwd = typeof item.cwd === 'string' ? item.cwd : undefined
  const output =
    completed && typeof item.aggregatedOutput === 'string' && item.aggregatedOutput.length > 0
      ? item.aggregatedOutput
      : undefined
  const input = JSON.stringify({ command, ...(cwd !== undefined ? { cwd } : {}) })
  return {
    type: 'tool_call',
    id: item.id as string,
    name: 'exec_command',
    status: toolStatus(item.status, completed),
    summary: command.length > 0 ? `运行命令 ${truncate(command, SUMMARY_LIMIT)}` : '运行命令',
    input,
    ...(output !== undefined ? { output } : {}),
  }
}

function mapFileChangeItem(item: Record<string, unknown>, completed: boolean): AdapterEvent[] {
  const changes = Array.isArray(item.changes) ? item.changes.filter(isRecord) : []
  const paths = changes
    .map(change => (typeof change.path === 'string' ? change.path : ''))
    .filter(path => path.length > 0)
  const summary =
    paths.length === 0
      ? '修改文件'
      : paths.length === 1
        ? `修改文件 ${truncate(paths[0] as string, SUMMARY_LIMIT)}`
        : `修改 ${paths.length} 个文件`
  const events: AdapterEvent[] = [
    {
      type: 'tool_call',
      id: item.id as string,
      name: 'apply_patch',
      status: toolStatus(item.status, completed),
      summary,
      ...(paths.length > 0 ? { input: JSON.stringify({ paths }) } : {}),
    },
  ]
  if (!completed) return events
  for (const change of changes) {
    const path = typeof change.path === 'string' ? change.path : ''
    const diff = typeof change.diff === 'string' ? change.diff : ''
    if (path.length === 0 || diff.length === 0) continue
    const counts = countDiff(diff)
    events.push({
      type: 'file_diff',
      path,
      added: counts.added,
      removed: counts.removed,
      patch: diff,
    })
  }
  return events
}

function mapMcpToolItem(item: Record<string, unknown>, completed: boolean): AdapterEvent {
  const server = typeof item.server === 'string' ? item.server : 'mcp'
  const tool = typeof item.tool === 'string' ? item.tool : 'tool'
  const name = truncate(`${server}/${tool}`, 128)
  const error =
    isRecord(item.error) && typeof item.error.message === 'string' ? item.error.message : undefined
  const result = completed && item.result !== undefined ? safeJson(item.result) : undefined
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
  }
}

function mapDynamicToolItem(item: Record<string, unknown>, completed: boolean): AdapterEvent {
  const tool = typeof item.tool === 'string' ? item.tool : 'tool'
  const name = truncate(tool, 128)
  const success = item.success
  const status: ChatToolStatus = completed
    ? success === false
      ? 'failed'
      : 'succeeded'
    : 'running'
  return {
    type: 'tool_call',
    id: item.id as string,
    name,
    status,
    summary: `调用工具 ${name}`,
    ...(item.arguments !== undefined ? { input: safeJson(item.arguments) } : {}),
  }
}

function mapCollabToolItem(item: Record<string, unknown>, completed: boolean): AdapterEvent {
  const tool = typeof item.tool === 'string' ? item.tool : 'agent'
  return {
    type: 'tool_call',
    id: item.id as string,
    name: truncate(`collab/${tool}`, 128),
    status: toolStatus(item.status, completed),
    summary: `协调子代理（${tool}）`,
  }
}
