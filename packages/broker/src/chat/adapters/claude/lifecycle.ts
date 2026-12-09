import type { ChildProcessWithoutNullStreams } from 'node:child_process'

import type { AdapterEvent, EngineStartOptions } from '../../contracts.js'
import { errorMessage, isRecord, nonNegativeInt, stringArray } from '../shared/parse.js'
import { appendTail } from '../shared/process.js'
import type { ClaudeApprovalManager } from './approvals.js'
import type { ClaudeCatalogStore } from './catalog.js'
import type { ClaudeControlChannel } from './control.js'
import {
  handleClaudeCommandLifecycle,
  handleClaudeResultFrame,
  type ClaudeSessionOpsHost,
} from './sessionOps.js'
import type { ClaudeStreamTracker } from './stream.js'
import type { ClaudeSubagentTracker } from './subagents.js'
import { STDERR_LIMIT } from './types.js'

export interface ClaudeSpawnContext {
  options: EngineStartOptions
  env: NodeJS.ProcessEnv
  mcpServers: Record<string, unknown> | undefined
}

export interface ClaudeLifecycleHost {
  readonly catalogStore: ClaudeCatalogStore
  readonly subagents: ClaudeSubagentTracker
  readonly stream: ClaudeStreamTracker
  readonly approvals: ClaudeApprovalManager
  readonly control: ClaudeControlChannel
  readonly sessionHost: ClaudeSessionOpsHost

  isClosing(): boolean
  isExitedSent(): boolean
  getReceivedInit(): boolean
  setReceivedInit(value: boolean): void
  getResumeFallbackUsed(): boolean
  setResumeFallbackUsed(value: boolean): void
  getStartupResumeError(): boolean
  setStartupResumeError(value: boolean): void
  getResumeId(): string | undefined
  setResumeId(value: string | undefined): void
  setSessionId(value: string | undefined): void
  getStderrText(): string
  appendStderrText(chunk: string, limit: number): void
  resetStderrText(): void
  isCurrentChild(child: ChildProcessWithoutNullStreams): boolean
  getSpawnContext(): ClaudeSpawnContext | null
  setSpawnContext(ctx: ClaudeSpawnContext): void
  takeInterruptRequested(): boolean
  clearInterruptTimer(): void
  spawnChild(
    options: EngineStartOptions,
    env: NodeJS.ProcessEnv,
    mcpServers: Record<string, unknown> | undefined,
  ): void
  finishExit(code: number | null): void
  noteSession(value: unknown): void
  maybeStartEngineTurn(): void
  enqueueResultFrame(run: () => Promise<void>): void
  runAfterResults(run: () => void): void
  getCompactionActive(): boolean
  setCompactionActive(value: boolean): void
  getCompactionTrigger(): 'auto' | 'manual'
  setCompactionTrigger(value: 'auto' | 'manual'): void
  getManualCompactionPending(): boolean
  setManualCompactionPending(value: boolean): void
  emit(event: AdapterEvent): void
  redact(text: string): string
}

/** 绑定 Claude 子进程的 stdout/stderr/error/close 监听并将事件路由至生命周期处理器。 */
export function attachClaudeChild(
  host: ClaudeLifecycleHost,
  child: ChildProcessWithoutNullStreams,
): void {
  let buffer = ''
  child.stdin.on('error', () => undefined)
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line.length > 0) handleClaudeStdoutLine(host, line)
      index = buffer.indexOf('\n')
    }
  })

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    host.appendStderrText(appendTail('', chunk, STDERR_LIMIT), STDERR_LIMIT)
  })

  child.once('error', error => {
    if (!host.isCurrentChild(child)) return
    host.clearInterruptTimer()
    host.emit({ type: 'error', kind: 'engine', message: host.redact(error.message) })
    host.finishExit(null)
  })

  child.once('close', (code, signal) => {
    if (!host.isCurrentChild(child)) return
    handleClaudeChildClose(host, code, signal)
  })
}

/** 处理 Claude 子进程 close 事件：必要时触发无效 resumeId 自动降级新建，否则发出错误并结束。 */
export function handleClaudeChildClose(
  host: ClaudeLifecycleHost,
  code: number | null,
  signal: NodeJS.Signals | null,
): void {
  host.clearInterruptTimer()
  const interrupted = host.takeInterruptRequested()
  const detail = host.getStderrText().trim()
  const spawnContext = host.getSpawnContext()
  if (
    !host.isClosing() &&
    !interrupted &&
    !host.isExitedSent() &&
    code !== 0 &&
    !host.getReceivedInit() &&
    !host.getResumeFallbackUsed() &&
    host.getResumeId() !== undefined &&
    spawnContext !== null &&
    spawnContext.options.forkFrom === undefined &&
    (host.getStartupResumeError() || /No conversation found with session ID/i.test(detail))
  ) {
    host.setResumeFallbackUsed(true)
    host.setStartupResumeError(false)
    host.setResumeId(undefined)
    host.setSessionId(undefined)
    host.resetStderrText()
    host.control.resolveAllWaiters()
    const { options: prevOptions, env, mcpServers } = spawnContext
    const freshOptions: EngineStartOptions = { ...prevOptions }
    delete freshOptions.resumeId
    host.setSpawnContext({ options: freshOptions, env, mcpServers })
    host.stream.resetUsageBaseline(false)
    host.emit({ type: 'anchor_generation', reason: 'rebuild' })
    host.spawnChild(freshOptions, env, mcpServers)
    return
  }
  if (!host.isClosing() && !interrupted && !host.isExitedSent() && code !== 0) {
    const fallback =
      code !== null ? `引擎异常退出（代码 ${code}）` : `引擎异常退出（信号 ${signal ?? 'unknown'}）`
    host.emit({
      type: 'error',
      kind: 'engine',
      message: host.redact(detail.length > 0 ? detail : fallback),
    })
  }
  host.finishExit(code)
}

/** 解析并分发 Claude stream-json stdout 单行帧。 */
export function handleClaudeStdoutLine(host: ClaudeLifecycleHost, line: string): void {
  let frame: unknown
  try {
    frame = JSON.parse(line)
  } catch {
    return
  }
  if (!isRecord(frame)) return
  host.noteSession(frame['session_id'])

  switch (frame['type']) {
    case 'system':
      handleClaudeSystemFrame(host, frame)
      return
    case 'sdk_status':
      handleClaudeStatusFrame(host, frame['status'], frame['metadata'])
      return
    case 'compact_progress':
      handleClaudeCompactProgress(host, frame['event'])
      return
    case 'command_lifecycle':
      host.runAfterResults(() => handleClaudeCommandLifecycle(host.sessionHost, frame))
      return
    case 'stream_event':
      host.runAfterResults(() => host.stream.handleStreamEvent(frame['event']))
      return
    case 'assistant':
      host.runAfterResults(() => host.stream.handleAssistant(frame))
      return
    case 'user':
      host.runAfterResults(() => host.stream.handleToolResults(frame))
      return
    case 'result':
      host.enqueueResultFrame(async () => {
        try {
          await handleClaudeResultFrame(host.sessionHost, frame)
        } catch (error) {
          host.emit({ type: 'error', kind: 'internal', message: host.redact(errorMessage(error)) })
        }
      })
      return
    case 'control_request':
      host.approvals.handleControlRequest(frame)
      return
    case 'control_response':
      host.control.handleResponse(frame['response'])
      return
    case 'control_cancel_request': {
      const requestId = frame['request_id']
      if (typeof requestId === 'string') host.approvals.cancel(requestId)
      return
    }
    default:
      return
  }
}

function handleClaudeSystemFrame(host: ClaudeLifecycleHost, frame: Record<string, unknown>): void {
  switch (frame['subtype']) {
    case 'init':
      host.noteSession(frame['session_id'])
      handleClaudeSystemInit(host, frame)
      return
    case 'commands_changed': {
      const commands = frame['commands']
      if (Array.isArray(commands)) host.catalogStore.setRichCommands(commands)
      host.catalogStore.emitCatalog()
      return
    }
    case 'session_title_changed':
      host.control.noteNativeTitle(frame['title'])
      return
    case 'compact_boundary':
      handleClaudeCompactBoundary(host, frame)
      return
    case 'status':
      handleClaudeStatusFrame(host, frame['status'], frame['metadata'])
      if (frame['status'] === 'requesting' && stringArray(frame['user_message_uuids']).length === 0) {
        host.maybeStartEngineTurn()
      }
      return
    case 'task_started':
      host.subagents.handleTaskStarted(frame)
      return
    case 'task_progress':
      host.subagents.handleTaskProgress(frame)
      return
    case 'task_updated':
      host.subagents.handleTaskUpdated(frame)
      return
    case 'task_notification':
      host.subagents.handleTaskNotification(frame)
      return
    case 'background_tasks_changed':
      host.subagents.handleBackgroundTasksChanged(frame['tasks'])
      return
    default:
      host.noteSession(frame['session_id'])
  }
}

function handleClaudeSystemInit(host: ClaudeLifecycleHost, frame: Record<string, unknown>): void {
  host.setReceivedInit(true)
  host.catalogStore.setTerminalCommands(frame['terminal_slash_commands'])
  const slashCommands = stringArray(frame['slash_commands'])
  if (slashCommands.length > 0) host.catalogStore.mergeCommandNames(slashCommands)
  host.catalogStore.applyModel(frame['model'])
  const capabilities = stringArray(frame['capabilities'])
  host.catalogStore.queueCancelSupported = capabilities.includes('interrupt_cancel_queued_v1')
  const skills = stringArray(frame['skills'])
  if (skills.length > 0) host.catalogStore.setSkillNames(skills)
  host.catalogStore.mergeAgentNames(stringArray(frame['agents']))
  host.catalogStore.emitCatalog()
}

function handleClaudeStatusFrame(
  host: ClaudeLifecycleHost,
  status: unknown,
  metadata: unknown,
): void {
  if (status === 'compacting') {
    startClaudeCompaction(host)
    return
  }
  if (status === null && isRecord(metadata) && metadata['compactResult'] === 'failed') {
    host.setCompactionActive(false)
    host.emit({ type: 'compaction', phase: 'failed', trigger: host.getCompactionTrigger() })
  }
}

function handleClaudeCompactProgress(host: ClaudeLifecycleHost, event: unknown): void {
  if (!isRecord(event)) return
  if (event['type'] === 'compact_start') startClaudeCompaction(host)
}

function startClaudeCompaction(host: ClaudeLifecycleHost): void {
  if (host.getCompactionActive()) return
  host.setCompactionActive(true)
  const trigger = host.getManualCompactionPending() ? 'manual' : 'auto'
  host.setCompactionTrigger(trigger)
  host.setManualCompactionPending(false)
  host.emit({ type: 'compaction', phase: 'started', trigger })
}

function handleClaudeCompactBoundary(
  host: ClaudeLifecycleHost,
  frame: Record<string, unknown>,
): void {
  const metadata = isRecord(frame['compact_metadata']) ? frame['compact_metadata'] : {}
  const trigger = metadata['trigger'] === 'manual' ? 'manual' : 'auto'
  const preTokens = nonNegativeInt(metadata['pre_tokens'])
  host.setCompactionActive(false)
  host.setCompactionTrigger(trigger)
  host.emit({
    type: 'compaction',
    phase: 'completed',
    trigger,
    ...(preTokens !== undefined ? { preTokens } : {}),
  })
}
