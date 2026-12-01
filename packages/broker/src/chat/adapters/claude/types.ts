import type { ChildProcessWithoutNullStreams, SpawnOptions } from 'node:child_process'

import type {
  ChatCatalogFeature,
  ChatEngine,
  ChatQuestion,
  ChatSendDelivery,
} from '@starhive/protocol'

export const ENGINE: ChatEngine = 'claude'

/** 等待 interrupt 生效的时间；超时后补发 SIGINT。 */
export const INTERRUPT_TIMEOUT_MS = 2_000
/** close 时等待优雅退出的时间，随后 SIGTERM / SIGKILL。 */
export const CLOSE_TIMEOUT_MS = 1_500
/** stderr 只保留尾部，避免无限增长。 */
export const STDERR_LIMIT = 8_192
/** 轮末取上下文用量；失败/超时只降级为单轮用量，不阻塞结束本轮。 */
export const CONTEXT_USAGE_TIMEOUT_MS = 1_500
/** set_model / cancel_async_message 等控制请求的等待上限。 */
export const CONTROL_REQUEST_TIMEOUT_MS = 10_000
/** 子代理 task_progress 刷新父卡摘要的最小间隔。 */
export const SUBAGENT_PROGRESS_THROTTLE_MS = 1_000
/**
 * background_tasks_changed 里缺失的后台子代理：等这么久仍没收到 task_notification
 * 才按已结束收尾（实测通知先于列表变化到达，留余量避免抢在通知前把卡片判失败）。
 */
export const SUBAGENT_RECONCILE_DELAY_MS = 1_500
/** close 时为结束后台子代理发出 interrupt 后等待其响应的上限。 */
export const CLOSE_INTERRUPT_TIMEOUT_MS = 1_000
/** childHistory 每页条数（与 OpenCode 一致，数字偏移游标）。 */
export const CHILD_HISTORY_PAGE_SIZE = 50
/**
 * Claude 子代理 childRef：`<sessionId>:<agentId>`。agentId 实测（2.1.330）为 `a` + 16 位
 * 十六进制；两段都只含 `[0-9a-f-]`，拼进转录文件路径时不会越界。
 */
export const CLAUDE_CHILD_REF_RE = /^([0-9a-f-]{36}):(a[0-9a-f]{16})$/

/**
 * 本适配器实际支持的能力。第二批增加交互确认、模型、命令、提及与排队；
 * `queueCancel` 依 `init.capabilities` 动态追加，不能静态声明。
 */
export const CLAUDE_CATALOG_FEATURES: ChatCatalogFeature[] = [
  'usage',
  'todo',
  'compaction',
  'reasoningEnd',
  'subagents',
  'mcpStatus',
  'skills',
  'question',
  'proposalReview',
  'proposalEdit',
  'planReview',
  'setModel',
  'commands',
  'mentions',
  'queue',
  'interrupt',
  'fork',
  'rewindFiles',
  'compact',
  'mcpControl',
  'childHistory',
  'export',
  'stopTask',
]

export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcessWithoutNullStreams

export interface ClaudeAdapterOptions {
  /** 子进程继承的基础环境；默认 `process.env`（测试注入用）。 */
  env?: NodeJS.ProcessEnv
  /** 测试注入的 spawn；默认 node:child_process.spawn。 */
  spawn?: SpawnLike
  /** 轮末 `get_context_usage` 超时；超时只降级为单轮用量（测试注入用）。 */
  contextUsageTimeoutMs?: number
}

export interface ActiveTurn {
  id: string
  /** 该轮对应的 user 帧 uuid（排队项才有；用于 command_lifecycle 关联）。 */
  commandUuid?: string
}

export interface PendingApproval {
  requestId: string
  tool: string
  input: Record<string, unknown>
  suggestions: unknown[]
  toolUseID: string | undefined
  /** CLI 明确要求本次不提供「本对话都允许」（会写出比本次更宽的持久规则）。 */
  suppressAlwaysAllow: boolean
}

export interface PendingQuestion {
  requestId: string
  input: Record<string, unknown>
  toolUseID: string | undefined
  questions: ChatQuestion[]
  /** ChatQuestion.key（≤128 字符）→ Claude 原生问题文本。 */
  questionEntries: Array<{ key: string; text: string }>
}

/** 待发送队列项的本适配器记录；状态只跟随 `command_lifecycle` 变化。 */
export interface CommandRecord {
  uuid: string
  clientMessageId: string
  preview: string
  delivery: ChatSendDelivery
  state: 'queued' | 'delivered' | 'cancelled' | 'failed'
  turnId?: string
  /** 该 command 的轮次是否已结束（result 或 lifecycle 终态），避免重复发 turn_finished。 */
  finished: boolean
}

export interface ControlWaiter {
  resolve(response: Record<string, unknown> | undefined): void
  timer: NodeJS.Timeout
}

/** 解析后的命令条目；构建 catalog 时再决定 source。 */
export interface CommandEntry {
  name: string
  description?: string
  argumentHint?: string
  builtin?: boolean
}

export interface ThinkingBlock {
  id: string
  startedAt: number
}

/**
 * 一次工具调用对应的受跟踪任务（子代理 `local_agent` 与后台命令/监控等 `local_bash` 等）。
 */
export interface SubagentRecord {
  toolUseId: string
  agentId?: string
  childRef?: string
  taskType: string
  isAgent: boolean
  background: boolean
  done: boolean
  name: string
  input: Record<string, unknown>
  parentId?: string
  startedAt: number
  /** 曾出现在 background_tasks_changed 列表里（之后缺失才参与对账）。 */
  seenInTasks: boolean
  /** task_updated.patch.status 的最后取值。 */
  lastStatus?: string
  outputFile?: string
  lastProgressAt: number
  reconcileTimer?: NodeJS.Timeout
}
