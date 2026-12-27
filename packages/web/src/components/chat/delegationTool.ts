import { NON_SUBAGENT_TOOL_NAMES, type ChatToolDetail } from '@starhive/protocol'

import { DELEGATION_UI } from '../../copy'
import type { ChatToolItem } from '../../state/chat/types'
import { isSendMessageToolName } from './sendMessageTool'

export type DelegationCategory =
  | 'project_host'
  | 'create_subtask'
  | 'create_task'
  | 'steer_task'
  | 'delegate'
  | 'subagent'

/**
 * 显式跨项目 / Host / Task 委派类工具名集合（去掉分隔符、全小写后比对）：
 * - Host Agent 设备级控制面：`delegate_to_project_host`
 * - Host Agent 项目级控制面：`create_task`、`send_to_task`、`approve_proposal`
 * - Starhive Cross-Task MCP：`create_subtask`（含 `mcp__starhive-tasks__create_subtask` 等前缀形态）
 * - 通用 / 扩展委派与派发工具：`dispatch_task`、`dispatch_subtask`、`spawn_task`、`spawn_subtask`、
 *   `steer_task`、`steer_subtask`、`delegate`、`delegate_task`、`delegate_subtask`、
 *   `delegate_to_agent`、`delegate_to_subagent`
 */
const PROJECT_HOST_DELEGATE_NAMES = new Set([
  'delegatetoprojecthost',
  'delegateprojecthost',
  'projecthostdelegate',
])

const CREATE_SUBTASK_NAMES = new Set([
  'createsubtask',
  'spawnsubtask',
  'dispatchsubtask',
])

const CREATE_TASK_NAMES = new Set([
  'createtask',
  'dispatchtask',
  'spawntask',
  'approveproposal',
])

const STEER_TASK_NAMES = new Set([
  'sendtotask',
  'steertask',
  'steersubtask',
])

const GENERIC_DELEGATE_NAMES = new Set([
  'delegate',
  'delegatetask',
  'delegatesubtask',
  'delegatetoagent',
  'delegatetosubagent',
])

const SUBAGENT_DISPATCH_NAMES = new Set([
  'invokesubagent',
  'dispatchagent',
  'spawnagent',
  'runsubagent',
  'subagent',
  'agent',
  'task',
])

/** 只读查询或管理工具：即使名称里含 task/subtask/subagent，也不应被误判为委派类卡片。 */
const NON_DELEGATION_COMPACT_NAMES = new Set([
  'listtasks',
  'gettaskdetail',
  'stoptask',
  'archivetask',
  'mergetasklocal',
  'promotetaskworkspace',
  'answertaskdecision',
  'settaskconfirmationstate',
  'listsubtasks',
  'getsubtaskdetail',
  'stopsubtask',
  'archivesubtask',
  'listprojects',
  'listpendingdecisions',
  'listproposals',
  'getproposal',
  'rejectproposal',
])

function compactName(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function normalizedUnderscoreName(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_]/g, '')
}

/** 提取 MCP / 命名空间前缀后的工具短名（兼容 `__`、`:`、`/` 与 `mcp_<server>_<tool>`）。 */
export function extractDelegationTailName(name: string): string {
  const trimmed = name.trim()
  if (trimmed === '') return ''
  const doubleUnderscore = trimmed.lastIndexOf('__')
  if (doubleUnderscore >= 0) return trimmed.slice(doubleUnderscore + 2)
  const colon = trimmed.lastIndexOf(':')
  if (colon >= 0) return trimmed.slice(colon + 1)
  const slash = trimmed.lastIndexOf('/')
  if (slash >= 0) return trimmed.slice(slash + 1)
  const agyMcpMatch = /^mcp_[^_]+_(.+)$/i.exec(trimmed)
  if (agyMcpMatch?.[1] !== undefined) return agyMcpMatch[1]
  return trimmed
}

function matchCategoryByCompact(compact: string): DelegationCategory | null {
  if (compact === '' || NON_DELEGATION_COMPACT_NAMES.has(compact)) return null
  if (PROJECT_HOST_DELEGATE_NAMES.has(compact)) return 'project_host'
  if (CREATE_SUBTASK_NAMES.has(compact)) return 'create_subtask'
  if (CREATE_TASK_NAMES.has(compact)) return 'create_task'
  if (STEER_TASK_NAMES.has(compact)) return 'steer_task'
  if (GENERIC_DELEGATE_NAMES.has(compact)) return 'delegate'
  if (SUBAGENT_DISPATCH_NAMES.has(compact)) return 'subagent'
  return null
}

/**
 * 识别是否属于「非子代理的 Subtask / 任务委派类工具」（如 `delegate_to_project_host`、
 * `create_subtask`、`create_task`、`dispatch_task`、`send_to_task`、`steer_task`、`approve_proposal` 等）。
 */
export function isExplicitTaskDelegationToolName(name: string): boolean {
  const category = classifyDelegationToolName(name)
  return category !== null && category !== 'subagent'
}

/**
 * 识别是否属于任意 Subtask / 委派 / 子代理派发类工具（支持裸名与各类 MCP/命名空间前缀）。
 * 注：`send_message` / `SendMessage` / `send_to_subtask` 等由 SendMessageCard 专属渲染，此处返回 false。
 */
export function isDelegationToolName(name: string): boolean {
  return classifyDelegationToolName(name) !== null
}

/** 按工具名返回委派语义分类；不属于委派/子代理类工具时返回 null。 */
export function classifyDelegationToolName(name: string): DelegationCategory | null {
  const trimmed = name.trim()
  if (trimmed === '') return null
  if (isSendMessageToolName(trimmed)) return null
  const tail = extractDelegationTailName(trimmed)
  if (
    NON_SUBAGENT_TOOL_NAMES.has(normalizedUnderscoreName(trimmed)) ||
    NON_SUBAGENT_TOOL_NAMES.has(normalizedUnderscoreName(tail))
  ) {
    return null
  }
  const byTail = matchCategoryByCompact(compactName(tail))
  if (byTail !== null) return byTail
  if (tail !== trimmed) {
    return matchCategoryByCompact(compactName(trimmed))
  }
  return null
}

/** 判断一条 ChatToolItem 是否应以独立 Subtask / 委派卡片渲染。 */
export function isDelegationToolItem(
  item: Pick<ChatToolItem, 'name' | 'toolKind' | 'childRef'>,
  v3: boolean,
): boolean {
  if (isSendMessageToolName(item.name)) return false
  if (item.childRef !== undefined) return true
  const tail = extractDelegationTailName(item.name)
  if (
    NON_SUBAGENT_TOOL_NAMES.has(normalizedUnderscoreName(item.name)) ||
    NON_SUBAGENT_TOOL_NAMES.has(normalizedUnderscoreName(tail))
  ) {
    return false
  }
  if (classifyDelegationToolName(item.name) !== null) return true
  if (v3 && (item.toolKind === 'task' || item.toolKind === 'agent')) return true
  return false
}

export function delegationCategoryOf(
  item: Pick<ChatToolItem, 'name' | 'toolKind' | 'childRef'>,
): DelegationCategory {
  return classifyDelegationToolName(item.name) ?? 'subagent'
}

export function delegationBadgeLabel(name: string, category: DelegationCategory): string {
  const compact = compactName(extractDelegationTailName(name))
  if (compact === 'approveproposal') return DELEGATION_UI.badgeApproveProposal
  if (compact === 'steertask' || compact === 'steersubtask') return DELEGATION_UI.badgeSteerTask
  switch (category) {
    case 'project_host':
      return DELEGATION_UI.badgeProjectHost
    case 'create_subtask':
      return DELEGATION_UI.badgeCreateSubtask
    case 'create_task':
      return DELEGATION_UI.badgeCreateTask
    case 'steer_task':
      return DELEGATION_UI.badgeSendTask
    case 'delegate':
      return DELEGATION_UI.badgeDelegate
    case 'subagent':
      return DELEGATION_UI.badgeSubagent
  }
}

export function delegationDeliveryLabel(delivery: string | undefined): string | undefined {
  if (delivery === undefined) return undefined
  switch (delivery.toLowerCase()) {
    case 'queue':
      return DELEGATION_UI.deliveryQueue
    case 'steer':
      return DELEGATION_UI.deliverySteer
    case 'interrupt':
      return DELEGATION_UI.deliveryInterrupt
    default:
      return delivery
  }
}

export interface DelegationPayload {
  /** 任务标题 / 目标 / 子代理角色描述。 */
  title?: string
  /** 目标项目绝对路径（如 projectPath / cwd）。 */
  projectPath?: string
  /** 目标项目展示名（末段目录名或显式 projectName）。 */
  projectName?: string
  /** 关联任务 chatId（优先取返回值，其次取入参）。 */
  targetChatId?: string
  /** 跨项目 Subtask 关联 ID（linkId）。 */
  linkId?: string
  /** 目标节点 ID（nodeId）。 */
  nodeId?: string
  /** 执行引擎（codex / agy / opencode / dsh / omo）。 */
  engine?: string
  /** 目标分支名（branch）。 */
  branch?: string
  /** 投递方式（queue / steer / interrupt）。 */
  delivery?: string
  /** 子代理类型名（如 explorer / coordinator）。 */
  subagentType?: string
  /** 指令 / 提示词正文（instruction / prompt / text / message / userNote）。 */
  instruction?: string
  /** 返回结果是否看起来是 Markdown/自然语言文本而非纯 JSON。 */
  outputIsJson: boolean
  /** 格式化后的原始入参（用于展开查看）。 */
  prettyInput?: string
  /** 格式化后的返回结果（用于展开查看）。 */
  prettyOutput?: string
}

function parseJsonObject(raw: string | undefined): Record<string, unknown> | null {
  if (raw === undefined) return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    return null
  }
  return null
}

function readStringProp(
  record: Record<string, unknown> | null,
  keys: readonly string[],
): string | undefined {
  if (record === null) return undefined
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

function readNestedStringProp(
  record: Record<string, unknown> | null,
  nestedKeys: readonly string[],
  keys: readonly string[],
): string | undefined {
  if (record === null) return undefined
  const direct = readStringProp(record, keys)
  if (direct !== undefined) return direct
  for (const nestedKey of nestedKeys) {
    const child = record[nestedKey]
    if (child !== null && typeof child === 'object' && !Array.isArray(child)) {
      const hit = readStringProp(child as Record<string, unknown>, keys)
      if (hit !== undefined) return hit
    }
  }
  return undefined
}

function projectNameFromPath(path: string): string {
  const cleaned = path.replace(/[\\/]+$/, '')
  if (cleaned === '') return path
  const parts = cleaned.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

function extractChatIdFromText(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const match =
    /"(?:taskChatId|targetChatId|subtaskChatId|chatId)"\s*:\s*"([A-Za-z0-9_-]{4,64})"/i.exec(raw)
  return match?.[1]
}

export function formatPrettyJsonOrRaw(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return raw
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2)
  } catch {
    return raw
  }
}

/** 缩短长 ID 以便卡片头紧凑显示，完整值放在 title。 */
export function formatCompactId(id: string): string {
  const trimmed = id.trim()
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
    return `${trimmed.slice(0, 8)}…`
  }
  if (trimmed.length > 22 && /^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return `${trimmed.slice(0, 10)}…${trimmed.slice(-4)}`
  }
  return trimmed
}

/** 从工具入参、输出与协议 detail 中提取委派卡片所需的全部结构化字段。 */
export function parseDelegationPayload(
  rawInput: string | undefined,
  rawOutput: string | undefined,
  detail?: ChatToolDetail,
): DelegationPayload {
  const inputObj = parseJsonObject(rawInput)
  const outputObj = parseJsonObject(rawOutput)

  const detailDesc =
    detail !== undefined && 'description' in detail && detail.description.trim() !== ''
      ? detail.description.trim()
      : undefined
  const detailSubagentType =
    detail !== undefined && 'subagentType' in detail && detail.subagentType?.trim()
      ? detail.subagentType.trim()
      : undefined

  const title =
    readNestedStringProp(inputObj, ['task', 'subtask'], [
      'title',
      'Title',
      'goal',
      'Goal',
      'Role',
      'role',
      'description',
      'Description',
      'summary',
      'Summary',
      'name',
      'proposalId',
    ]) ??
    readNestedStringProp(outputObj, ['task', 'subtask', 'link', 'proposal'], [
      'title',
      'goal',
      'summary',
    ]) ??
    detailDesc

  const projectPath =
    readNestedStringProp(inputObj, ['target', 'task'], [
      'projectPath',
      'project_path',
      'targetProjectPath',
      'cwd',
    ]) ??
    readNestedStringProp(outputObj, ['target', 'task', 'subtask', 'link'], [
      'projectPath',
      'targetProjectPath',
      'cwd',
    ])

  const explicitProjectName =
    readNestedStringProp(inputObj, ['target'], ['projectName', 'project_name']) ??
    readNestedStringProp(outputObj, ['target', 'link'], ['projectName', 'targetProjectName'])
  const projectName =
    explicitProjectName ?? (projectPath !== undefined ? projectNameFromPath(projectPath) : undefined)

  const targetChatId =
    readNestedStringProp(outputObj, ['task', 'subtask', 'link', 'result'], [
      'taskChatId',
      'targetChatId',
      'subtaskChatId',
      'chatId',
    ]) ??
    readNestedStringProp(inputObj, ['target', 'task'], [
      'chatId',
      'taskChatId',
      'targetChatId',
      'taskId',
      'task_id',
    ]) ??
    extractChatIdFromText(rawOutput)

  const linkId =
    readNestedStringProp(outputObj, ['link', 'subtask'], ['linkId', 'id']) ??
    readStringProp(inputObj, ['linkId', 'link_id'])
  // 只有看起来像 linkId 或明确字段名才是 linkId（避免把通用 output.id 当 linkId）
  const resolvedLinkId =
    readNestedStringProp(outputObj, ['link', 'subtask'], ['linkId']) ??
    readStringProp(inputObj, ['linkId', 'link_id']) ??
    (linkId !== undefined && /^sub_/i.test(linkId) ? linkId : undefined)

  const nodeId =
    readNestedStringProp(outputObj, ['target', 'link'], ['nodeId', 'targetNodeId', 'deviceId']) ??
    readStringProp(inputObj, ['nodeId', 'node_id', 'targetNodeId', 'deviceId'])

  const engine =
    readNestedStringProp(outputObj, ['task', 'subtask'], ['engine']) ??
    readStringProp(inputObj, ['engine', 'Engine'])

  const branch =
    readNestedStringProp(outputObj, ['task', 'subtask', 'worktree'], ['branch', 'branchName']) ??
    readStringProp(inputObj, ['branch', 'branchName', 'baseRef'])

  const delivery = readStringProp(inputObj, ['delivery', 'Delivery'])

  const subagentType =
    detailSubagentType ??
    readStringProp(inputObj, ['TypeName', 'subagent_type', 'subagentType', 'agent', 'agentType'])

  const instruction =
    readStringProp(inputObj, [
      'instruction',
      'Instruction',
      'prompt',
      'Prompt',
      'text',
      'Text',
      'message',
      'Message',
      'userNote',
      'task',
    ]) ??
    (inputObj === null && rawInput !== undefined && rawInput.trim() !== ''
      ? rawInput.trim()
      : undefined)

  const prettyInput =
    rawInput !== undefined && rawInput.trim() !== '' ? formatPrettyJsonOrRaw(rawInput) : undefined
  const prettyOutput =
    rawOutput !== undefined && rawOutput.trim() !== '' ? formatPrettyJsonOrRaw(rawOutput) : undefined

  return {
    ...(title !== undefined ? { title } : {}),
    ...(projectPath !== undefined ? { projectPath } : {}),
    ...(projectName !== undefined ? { projectName } : {}),
    ...(targetChatId !== undefined ? { targetChatId } : {}),
    ...(resolvedLinkId !== undefined ? { linkId: resolvedLinkId } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
    ...(engine !== undefined ? { engine } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(delivery !== undefined ? { delivery } : {}),
    ...(subagentType !== undefined ? { subagentType } : {}),
    ...(instruction !== undefined ? { instruction } : {}),
    outputIsJson: outputObj !== null,
    ...(prettyInput !== undefined ? { prettyInput } : {}),
    ...(prettyOutput !== undefined ? { prettyOutput } : {}),
  }
}
