import type { ChatQuestionRequestEvent } from '@starhive/protocol'

import type { Logger } from '../../log.js'
import type { EngineAdapterFactory } from '../contracts.js'
import type { ChatApprovalRequestEvent } from '../log.js'
import {
  HOST_CAP_BLOB,
  HOST_CAP_CATALOG,
  HOST_CAP_INTERACTIONS2,
  HOST_CAP_SESSION_OPS3,
  HOST_CAP_STOP_TASK,
  HOST_CAP_V3_EVENTS,
} from '../wire.js'

export interface AgentHostOptions {
  chatId: string
  root: string
  socketPath?: string
  /** 默认 stub；W3 由三个真实引擎替换。 */
  adapterFactory?: EngineAdapterFactory
  logger?: Logger
  random?: () => number
  connectRetryMs?: number
  /** 测试可关闭锁校验（进程内反复启动同一 chat 时）。 */
  checkLock?: boolean
  freshLockMs?: number
  compactBytes?: number
  onClosed?: () => void
}

export interface AgentHostHandle {
  done: Promise<void>
  /** 模拟 host 物理死亡：不写 endedAt、不 expire 未决审批，直接断 socket。 */
  hardStop(): void
  readonly instance: string | null
}

export interface PendingProposal {
  proposalId: string
  path: string
  tool: string
  baseState: 'absent' | 'present'
  baseHash?: string
  editable: boolean
}

export interface PendingApproval {
  request: ChatApprovalRequestEvent
  nativeRef: string
  /** edit 提案的内部状态：客户端只回 proposalId，底稿哈希留在这里。 */
  proposal?: PendingProposal
}

export interface PendingQuestion {
  request: ChatQuestionRequestEvent
  nativeRef: string
}

export const HOST_LOCK_FILE = 'host.lock'
export const HOST_RECOVERY_NOTE = 'host 重启，请求已失效'
export const HOST_EXIT_NOTE = 'host 已退出'
export const PROPOSAL_BASE_CHANGED_NOTE = '文件已变化'
export const CONFIRM_UNKNOWN_NOTE = '结果未知'

/** host 在 hello 里声明的能力；manager 据此决定 catalog 等 op 是否可用。 */
export const HOST_CAPS = [
  HOST_CAP_CATALOG,
  HOST_CAP_BLOB,
  HOST_CAP_V3_EVENTS,
  HOST_CAP_INTERACTIONS2,
  HOST_CAP_SESSION_OPS3,
  HOST_CAP_STOP_TASK,
] as const

/**
 * V5 执行端校验：会改变模型/权限/会话状态的命令必须走类型化 op，不能在对话里直接执行。
 * 与 `CHAT_COMMAND_DENYLIST`（账号/provider 类，broker 端生效）互补。
 */
export const CHAT_TYPED_OP_COMMANDS = new Set([
  'model',
  'models',
  'permissions',
  'permission',
  'clear',
  'mode',
  'login',
  'logout',
])

/** 终端专属命令（不属于对话命令，不进入 catalog）。 */
export const CHAT_TERMINAL_ONLY_COMMANDS = new Set(['terminal-setup', 'vim', 'emacs', 'keybindings'])

/** 普通非 edit tool_call.input 超过该字节数时改存 blob，事件里只带 inputRef。 */
export const CHAT_TOOL_INPUT_INLINE_BYTES = 1024

/** plan 类工具入参内联上限（前端 `extractAgentPlan` 需直接解析正文/文件路径）。 */
export const CHAT_TOOL_PLAN_INLINE_BYTES = 64 * 1024

/** 带 ArtifactMetadata 标记的文档工具入参内联上限（前端按需抽取产物摘要与反馈状态）。 */
export const CHAT_TOOL_ARTIFACT_META_INLINE_BYTES = 4 * 1024

/** tool_call.output 超过该字节数时改存 blob，事件里仅带 outputRef，不再带内联预览。 */
export const CHAT_TOOL_OUTPUT_INLINE_BYTES = 2 * 1024

/** 单个思考块在内存中缓冲的最大字节数（超限截断尾段，防止极端输出撑爆内存）。 */
export const CHAT_REASONING_BUFFER_MAX_BYTES = 2 * 1024 * 1024
