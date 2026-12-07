import { z } from 'zod'

import {
  filePathSchema,
  nonEmptyStringSchema,
  opaqueIdSchema,
  timestampSchema,
} from './common.js'
import { MAX_CHAT_TEXT_CHARS } from './constants.js'
import {
  chatEngineSchema,
  chatIdSchema,
  chatModeSchema,
  chatSummarySchema,
  chatTodoItemSchema,
  chatTurnStateSchema,
  linkedSubtaskRefSchema,
  parentTaskLinkSchema,
  subtaskRelationSchema,
  taskRefSchema,
  validateChatEngineMode,
  type ChatSummary,
  type LinkedSubtaskRef,
  type ParentTaskLink,
  type SubtaskRelation,
  type TaskRef,
} from './chatSchemas/primitives.js'
import { taskArchiveResponseSchema, taskCreateWorktreeSchema, type TaskArchiveResponse } from './task.js'
import {
  chatTaskWorkspaceSchema,
  taskCreateWorkspaceModeSchema,
} from './taskWorkspacePrimitives.js'

export {
  linkedSubtaskRefSchema,
  parentTaskLinkSchema,
  subtaskRelationSchema,
  taskRefSchema,
  type LinkedSubtaskRef,
  type ParentTaskLink,
  type SubtaskRelation,
  type TaskRef,
}

/** 去中心化 Subtask 最大嵌套深度（1 表示仅顶层 Task 可派发 Subtask，防递归雪崩）。 */
export const MAX_SUBTASK_DEPTH = 1

/** 单个父 Task 最多关联的 Subtask 条数。 */
export const MAX_SUBTASKS_PER_TASK = 32

/** 判断一个 ChatSummary 是否为跨项目托管的严格只读 Subtask。 */
export function isSubtaskSummary(
  summary: Pick<ChatSummary, 'kind' | 'parentTask'> | undefined,
): boolean {
  return summary?.kind === 'task' && summary.parentTask !== undefined
}

/** 未协商 subtasks.v1 的对端剥离 ChatSummary 上的 parentTask / subtasks 扩展字段。 */
export function projectChatSummaryWithoutSubtasks(summary: ChatSummary): ChatSummary {
  if (summary.parentTask === undefined && summary.subtasks === undefined) return summary
  const { parentTask: _parentTask, subtasks: _subtasks, ...rest } = summary
  return rest
}

/** 无中心防环与限深校验：目标节点/项目不得命中祖先链，且 depth 不得超限。 */
export function validateSubtaskAncestry(options: {
  parent: TaskRef
  ancestors: readonly TaskRef[]
  depth: number
  targetNodeId: string
  targetProjectPath: string
  maxDepth?: number
}): { ok: true } | { ok: false; reason: string } {
  const maxDepth = options.maxDepth ?? MAX_SUBTASK_DEPTH
  if (!Number.isInteger(options.depth) || options.depth < 1 || options.depth > maxDepth) {
    return {
      ok: false,
      reason: `Subtask 嵌套深度 ${options.depth} 超出上限（最多 ${maxDepth} 层），禁止递归创建`,
    }
  }
  const chain: readonly TaskRef[] = [...options.ancestors, options.parent]
  for (const node of chain) {
    if (node.nodeId === options.targetNodeId && node.projectPath === options.targetProjectPath) {
      return {
        ok: false,
        reason: `目标项目 ${options.targetProjectPath} 已位于祖先任务链中，禁止循环派发 Subtask`,
      }
    }
  }
  return { ok: true }
}

/** 集群项目发现条目（与分布式节点目录解耦）。 */
export const clusterProjectSchema = z
  .object({
    nodeId: opaqueIdSchema,
    hostname: nonEmptyStringSchema.max(256),
    online: z.boolean(),
    path: filePathSchema,
    name: nonEmptyStringSchema.max(256),
    repoId: nonEmptyStringSchema.max(256).optional(),
    description: z.string().max(500).optional(),
  })
  .strict()

export type ClusterProject = z.infer<typeof clusterProjectSchema>

/** subtask.create：在目标项目所在节点创建严格只读 Subtask（幂等 + 防环）。 */
export const subtaskCreateBodyObjectSchema = z
  .object({
    linkId: opaqueIdSchema,
    idempotencyKey: nonEmptyStringSchema.max(160),
    projectPath: filePathSchema,
    engine: chatEngineSchema,
    mode: chatModeSchema.optional(),
    baseRef: nonEmptyStringSchema.optional(),
    branch: nonEmptyStringSchema.optional(),
    fetchRemote: z.boolean().optional(),
    workspaceMode: taskCreateWorkspaceModeSchema.optional(),
    readonly: z.boolean().optional(),
    allowSharedInplace: z.boolean().optional(),
    title: nonEmptyStringSchema.max(200),
    goal: z.string().min(1).max(2000),
    prompt: z.string().min(1).max(MAX_CHAT_TEXT_CHARS),
    relation: subtaskRelationSchema.optional(),
    parent: taskRefSchema,
    ancestors: z.array(taskRefSchema).max(8),
    depth: z.number().int().min(1).max(8),
    parentTitle: z.string().max(200).optional(),
  })
  .strict()

export const subtaskCreateBodySchema = subtaskCreateBodyObjectSchema.superRefine(
  validateChatEngineMode,
)

export type SubtaskCreateBody = z.infer<typeof subtaskCreateBodySchema>

export const subtaskCreateResponseSchema = z
  .object({
    linkId: opaqueIdSchema,
    chatId: chatIdSchema,
    worktree: taskCreateWorktreeSchema.optional(),
    workspace: chatTaskWorkspaceSchema.optional(),
    title: z.string().max(200).optional(),
    reused: z.boolean(),
  })
  .strict()

export type SubtaskCreateResponse = z.infer<typeof subtaskCreateResponseSchema>

/** subtask.dispatch 在子任务运行中时允许的投递策略。 */
export const SUBTASK_DISPATCH_DELIVERIES = ['queue', 'steer', 'interrupt'] as const

export const subtaskDispatchDeliverySchema = z.enum(SUBTASK_DISPATCH_DELIVERIES)

export type SubtaskDispatchDelivery = z.infer<typeof subtaskDispatchDeliverySchema>

/** subtask.dispatch：父 Task 向严格只读 Subtask 转发纠偏/追加指令（支持运行中投递）。 */
export const subtaskDispatchBodySchema = z
  .object({
    chatId: chatIdSchema,
    parentNodeId: opaqueIdSchema,
    parentChatId: chatIdSchema,
    instruction: z.string().min(1).max(MAX_CHAT_TEXT_CHARS),
    delivery: subtaskDispatchDeliverySchema.optional(),
  })
  .strict()

export type SubtaskDispatchBody = z.infer<typeof subtaskDispatchBodySchema>

export const subtaskDispatchResponseSchema = z
  .object({
    dispatched: z.literal(true),
    delivery: subtaskDispatchDeliverySchema.optional(),
    queued: z.boolean().optional(),
  })
  .strict()

export type SubtaskDispatchResponse = z.infer<typeof subtaskDispatchResponseSchema>

/** subtask.interrupt：父 Task 停止/中断运行中的严格只读 Subtask。 */
export const subtaskInterruptBodySchema = z
  .object({
    chatId: chatIdSchema,
    parentNodeId: opaqueIdSchema,
    parentChatId: chatIdSchema,
  })
  .strict()

export type SubtaskInterruptBody = z.infer<typeof subtaskInterruptBodySchema>

export const subtaskInterruptResponseSchema = z
  .object({
    interrupted: z.boolean(),
    wasRunning: z.boolean(),
    turnState: chatTurnStateSchema,
  })
  .strict()

export type SubtaskInterruptResponse = z.infer<typeof subtaskInterruptResponseSchema>

/** subtask.archive：父 Task 归档并回收归属 Subtask（默认校验合并门禁，force=true 强制停止并放弃未合并改动）。 */
export const subtaskArchiveBodySchema = z
  .object({
    chatId: chatIdSchema,
    parentNodeId: opaqueIdSchema,
    parentChatId: chatIdSchema,
    force: z.boolean().optional(),
  })
  .strict()

export type SubtaskArchiveBody = z.infer<typeof subtaskArchiveBodySchema>

export const subtaskArchiveResponseSchema = taskArchiveResponseSchema

export type SubtaskArchiveResponse = TaskArchiveResponse

/** subtask.detail：父 Task 按需拉取 Subtask 摘要详情（防塞爆上下文，强校验来源父任务归属）。 */
export const subtaskDetailBodySchema = z
  .object({
    chatId: chatIdSchema,
    parentNodeId: opaqueIdSchema,
    parentChatId: chatIdSchema,
  })
  .strict()

export type SubtaskDetailBody = z.infer<typeof subtaskDetailBodySchema>

export const subtaskDetailResponseSchema = z
  .object({
    summary: chatSummarySchema,
    lastAssistantText: z.string().max(16_000).optional(),
    planTasks: z.array(chatTodoItemSchema).max(50).optional(),
    changedFiles: z.array(filePathSchema).max(200).optional(),
    failedChecks: z.array(nonEmptyStringSchema.max(200)).max(32).optional(),
    updatedAt: timestampSchema,
  })
  .strict()

export type SubtaskDetailResponse = z.infer<typeof subtaskDetailResponseSchema>

/** 节点间无状态转发请求（供当前单 Hub 模式作 ClusterTransport 适配，不落中心 DB）。 */
export const clusterProjectsResponseSchema = z
  .object({
    projects: z.array(clusterProjectSchema).max(1000),
  })
  .strict()

export type ClusterProjectsResponse = z.infer<typeof clusterProjectsResponseSchema>

export const SUBTASK_NODE_OPS = [
  'subtask.create',
  'subtask.dispatch',
  'subtask.detail',
  'subtask.interrupt',
  'subtask.archive',
] as const

export const subtaskNodeOpSchema = z.enum(SUBTASK_NODE_OPS)

export type SubtaskNodeOp = z.infer<typeof subtaskNodeOpSchema>

export const clusterNodeCallBodySchema = z
  .object({
    targetNodeId: opaqueIdSchema,
    op: subtaskNodeOpSchema,
    body: z.unknown(),
  })
  .strict()

export type ClusterNodeCallBody = z.infer<typeof clusterNodeCallBodySchema>

export const clusterNodeCallResponseSchema = z
  .object({
    result: z.unknown(),
  })
  .strict()

export type ClusterNodeCallResponse = z.infer<typeof clusterNodeCallResponseSchema>

export const SUBTASKS_V1_ONLY_OPS = [
  ...SUBTASK_NODE_OPS,
  'cluster.projects',
  'cluster.nodeCall',
] as const

const SUBTASKS_V1_ONLY_OP_SET: ReadonlySet<string> = new Set(SUBTASKS_V1_ONLY_OPS)

export function isSubtasksV1OnlyOp(op: string): boolean {
  return SUBTASKS_V1_ONLY_OP_SET.has(op)
}
