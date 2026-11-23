import type { ChatQuestionRequestEvent } from '@starhive/protocol'

import type { Logger } from '../../log.js'
import type { EngineAdapterFactory } from '../contracts.js'
import type { ChatApprovalRequestEvent } from '../log.js'
import {
  HOST_CAP_BLOB,
  HOST_CAP_CATALOG,
  HOST_CAP_INTERACTIONS2,
  HOST_CAP_SESSION_OPS3,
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

/** tool_call.output 超过该字节数时改存 blob，事件里只带 outputRef + 有界预览。 */
export const CHAT_TOOL_OUTPUT_INLINE_BYTES = 64 * 1024

/** blob 化后仍保留在 tool_call.output 里的预览字符数。 */
export const CHAT_TOOL_OUTPUT_PREVIEW_CHARS = 4096
