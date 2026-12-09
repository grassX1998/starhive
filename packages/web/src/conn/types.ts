import {
  BROKER_FEATURES,
  formatFeatureHeader,
  type AgentConfigAppliedError,
  type ChatStreamEvent,
  type ChatSummary,
  type DeviceSummary,
  type EngineStatusMap,
  type ErrorCode,
  type ExecExitReason,
  type ExecStream,
  type GitRemoteEntry,
  type GitRemoteInfoResponse,
  type GitPushResponse,
  type Project,
  type ProjectScmConfig,
  type ProtocolError,
  type ScmAccountPutBody,
  type ScmAccountSummary,
  type ScmAccountTestResponse,
  type ScmPrCreateBody,
  type ScmPrCreateResponse,
  type ScmProjectGetResponse,
  type ScmProvider,
  type ScmProxyMode,
  type TaskPrInfo,
  type TaskRemoteStatus,
  type TermClosedReason,
  type UiEvtBody,
  type UiReqBody,
  type UiReqOp,
  type UiResBody,
  type UpdateRecord,
} from '@starhive/protocol'

export type ConnectionState = 'idle' | 'connecting' | 'open' | 'reconnecting'
export type TabStatus = 'connecting' | 'ok' | 'reconnecting' | 'offline' | 'slow' | 'gone' | 'error'

/**
 * `/ws/ui?features=` 的常量（B2）。
 *
 * 浏览器 WebSocket 不能自定义头，用查询参数 opt-in；未带时 gateway 投影成旧形状。
 */
export const UI_FEATURES = formatFeatureHeader(BROKER_FEATURES)

export type FsEntry = UiResBody<'fs.list'>['entries'][number]
export type FsStat = UiResBody<'fs.stat'>
export type GitChange = UiResBody<'git.status'>['changes'][number]
export type GitStatusResult = UiResBody<'git.status'>
export type GitBranch = UiResBody<'git.branches'>['branches'][number]
export type GitWorktreeInfo = UiResBody<'git.worktreeList'>['worktrees'][number]
export type GitWorktreeCreateResult = UiResBody<'git.worktreeCreate'>
export type GitDiffBranchResult = UiResBody<'git.diffBranch'>
export type GitMergeCheckResult = UiResBody<'git.mergeCheck'>
export type TaskCreateResult = UiResBody<'task.create'>
export type TaskArchiveResult = UiResBody<'task.archive'>
export type TaskSetupProgress = UiEvtBody<'task.setupProgress'>
export type FileChangeKind = UiEvtBody<'fs.changed'>['kind']
export type {
  GitPushResponse,
  GitRemoteEntry,
  GitRemoteInfoResponse,
  ProjectScmConfig,
  ScmAccountPutBody,
  ScmAccountSummary,
  ScmAccountTestResponse,
  ScmPrCreateBody,
  ScmPrCreateResponse,
  ScmProjectGetResponse,
  ScmProvider,
  ScmProxyMode,
  TaskPrInfo,
  TaskRemoteStatus,
}

export interface SocketLike {
  readyState: number
  onopen: ((event: Event) => void) | null
  onmessage: ((event: MessageEvent) => void) | null
  onclose: ((event: CloseEvent) => void) | null
  onerror: ((event: Event) => void) | null
  send(data: string | Uint8Array): void
  close(code?: number, reason?: string): void
}

export type SocketFactory = (url: string) => SocketLike

export interface TerminalRegistration {
  key: string
  deviceId: string
  session: string
  cols: number
  rows: number
}

export type ConnectionEvent =
  | { type: 'state'; state: ConnectionState }
  | { type: 'devices'; devices: DeviceSummary[] }
  | { type: 'device'; device: DeviceSummary }
  /** 项目列表全量快照（多窗口同步；§8.12）。 */
  | { type: 'projects'; projects: Project[] }
  /** 设备被移除（gateway 推送时使用；REST 成功后由 App 本地派发同一路径）。 */
  | { type: 'device-removed'; deviceId: string }
  | { type: 'updates'; updates: UpdateRecord[] }
  | { type: 'update'; update: UpdateRecord }
  | {
      type: 'terminal'
      key: string
      status: TabStatus
      channel?: number | null
      reason?: TermClosedReason
      error?: ProtocolError
    }
  | { type: 'terminal-data'; key: string; data: Uint8Array }
  | {
      type: 'fs-changed'
      deviceId: string
      watchId: string
      path: string
      kind: FileChangeKind
    }
  | { type: 'fs-watch-failed'; deviceId: string; path: string; error: ProtocolError }
  | {
      type: 'exec-output'
      deviceId: string
      execId: string
      stream: ExecStream
      data: string
      truncated?: boolean
    }
  | {
      type: 'exec-exit'
      deviceId: string
      execId: string
      code: number | null
      signal: string | null
      reason: ExecExitReason
    }
  /** 订阅回执（屏障）：summary 与 replayTo 用于界面状态。 */
  | {
      type: 'chat-subscribed'
      deviceId: string
      chatId: string
      subscriptionId: string
      summary: ChatSummary
      replayTo: number
    }
  /** 已按 seq 排好序、去重的对话事件。 */
  | { type: 'chat-event'; deviceId: string; chatId: string; seq: number; event: ChatStreamEvent }
  /** 回放完成、订阅进入直播；界面据此恢复审批按钮（对账完成）。 */
  | { type: 'chat-live'; deviceId: string; chatId: string }
  | { type: 'chat-subscribe-failed'; deviceId: string; chatId: string; error: ProtocolError }
  /** 对话列表变化（新建、关闭、模式或标题改变）：重新拉取 chat.list。 */
  | { type: 'chats-changed'; deviceId: string }
  /** Agent 配置 rev 变化（其它窗口保存后提示本窗口重新载入）。 */
  | { type: 'agent-config-changed'; rev: number }
  /** 单台设备的 Agent 配置应用进度。 */
  | {
      type: 'agent-config-device-status'
      deviceId: string
      appliedRev?: number
      pendingRev?: number
      error?: AgentConfigAppliedError
    }
  /** 设备引擎安装状态更新（与 DeviceSummary.engines 同源）。 */
  | { type: 'engines-status'; deviceId: string; engines: EngineStatusMap }
  /** 任务型会话 Worktree 创建阶段推送（tasks.v1）。 */
  | ({ type: 'task-setup-progress' } & UiEvtBody<'task.setupProgress'>)
  /** 任务型会话远端 PR/MR 与 CI 状态推送（scm.v1）。 */
  | { type: 'task-remote-status'; deviceId: string; chatId: string; status: TaskRemoteStatus }
  /** Host Agent 流式事件与状态板推送（hostAgent.v1）。 */
  | ({ type: 'host-agent-event' } & UiEvtBody<'hostAgent.event'>)
  /** Scenario Bot 流式事件与状态板推送（bot.v1）。 */
  | ({ type: 'bot-event' } & UiEvtBody<'bot.event'>)
  /** Scenario Bot 注册表与标签同步推送（bot.v1）。 */
  | ({ type: 'bots-changed' } & UiEvtBody<'bots.changed'>)

export class ConnectionError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'ConnectionError'
    this.code = code
  }
}

export interface UiConnectionOptions {
  url: string
  createSocket: SocketFactory
  reconnectBaseMs?: number
  reconnectMaxMs?: number
  /** 断线后一次重连尝试未成功建立连接即关闭时触发（用于探测会话是否 401 失效）。 */
  onReconnectFailed?: () => void
}

export type UiRequestFn = <T extends UiReqOp>(op: T, body: UiReqBody<T>) => Promise<UiResBody<T>>

export interface ConnChannelHost {
  isOpen: () => boolean
  connGen: () => number
  request: UiRequestFn
  emit: (event: ConnectionEvent) => void
}
