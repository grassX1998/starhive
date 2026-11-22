import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptions } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, createReadStream, fstatSync, openSync, readSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

import { MAX_CHAT_TEXT_CHARS } from '@starhive/protocol'
import type {
  ChatApprovalDecision,
  ChatApprovalKind,
  ChatAttachment,
  ChatCatalogAgent,
  ChatCatalogCommand,
  ChatCatalogFeature,
  ChatCatalogMcp,
  ChatCatalogSkill,
  ChatEngine,
  ChatMessage,
  ChatMode,
  ChatQuestion,
  ChatQueueItem,
  ChatRewindFilesResponse,
  ChatSendDelivery,
  ChatTodoItem,
  ChatToolDetail,
  ChatToolStatus,
  ChatUsageState,
} from '@starhive/protocol'

import { AsyncQueue } from '../async-queue.js'
import {
  AdapterConfirmError,
  type AdapterApprovalPlan,
  type AdapterApprovalProposal,
  type AdapterCatalog,
  type AdapterEvent,
  type AdapterQuestionAnswer,
  type AnswerExtra,
  type EngineAdapter,
  type EngineStartOptions,
  type EngineRuntime,
  type QueueEditRequest,
  type SendPayload,
  type SetModelRequest,
} from '../contracts.js'

/**
 * W3 Claude Code 引擎适配器。
 *
 * 直接驱动 Claude Code CLI 的双向 `stream-json` stdio 协议（W0 实测）：
 * - 参数：`--print --input-format stream-json --output-format stream-json ...`
 * - 密钥只经环境变量注入，**绝不进 argv / 日志**；
 * - MCP 配置在内存中把 `${VAR}` 展开后经 `initialize` 控制请求的 `mcpServers` 下发，
 *   不使用会泄漏密钥的 `--mcp-config` 命令行参数；
 * - `can_use_tool` 控制请求映射成审批单，`answer` 写回 `control_response`。
 */

const ENGINE: ChatEngine = 'claude'

/** 等待 interrupt 生效的时间；超时后补发 SIGINT。 */
const INTERRUPT_TIMEOUT_MS = 2_000
/** close 时等待优雅退出的时间，随后 SIGTERM / SIGKILL。 */
const CLOSE_TIMEOUT_MS = 1_500
/** stderr 只保留尾部，避免无限增长。 */
const STDERR_LIMIT = 8_192
/** 轮末取上下文用量；失败/超时只降级为单轮用量，不阻塞结束本轮。 */
const CONTEXT_USAGE_TIMEOUT_MS = 1_500
/** tool_call.detail 内文本字段的有界长度（schema 上限更大，这里只保留可展示的部分）。 */
const TOOL_DETAIL_TEXT_LIMIT = 4_000
/** set_model / cancel_async_message 等控制请求的等待上限。 */
const CONTROL_REQUEST_TIMEOUT_MS = 10_000
/** 队列项预览长度（协议 chatQueueItemSchema.preview ≤ 500）。 */
const QUEUE_PREVIEW_LIMIT = 500
/** 问题卡与提案正文的有界长度。 */
const QUESTION_TEXT_LIMIT = 4_000
/** 子代理 task_progress 刷新父卡摘要的最小间隔。 */
const SUBAGENT_PROGRESS_THROTTLE_MS = 1_000
/**
 * background_tasks_changed 里缺失的后台子代理：等这么久仍没收到 task_notification
 * 才按已结束收尾（实测通知先于列表变化到达，留余量避免抢在通知前把卡片判失败）。
 */
const SUBAGENT_RECONCILE_DELAY_MS = 1_500
/** close 时为结束后台子代理发出 interrupt 后等待其响应的上限。 */
const CLOSE_INTERRUPT_TIMEOUT_MS = 1_000
/** childHistory 每页条数（与 OpenCode 一致，数字偏移游标）。 */
const CHILD_HISTORY_PAGE_SIZE = 50
/**
 * Claude 子代理 childRef：`<sessionId>:<agentId>`。agentId 实测（2.1.330）为 `a` + 16 位
 * 十六进制；两段都只含 `[0-9a-f-]`，拼进转录文件路径时不会越界。
 */
const CLAUDE_CHILD_REF_RE = /^([0-9a-f-]{36}):(a[0-9a-f]{16})$/

/**
 * 本适配器实际支持的能力。第二批增加交互确认、模型、命令、提及与排队；
 * `queueCancel` 依 `init.capabilities` 动态追加，不能静态声明。
 */
const CLAUDE_CATALOG_FEATURES: ChatCatalogFeature[] = [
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
]

type SpawnLike = (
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

interface ActiveTurn {
  id: string
  /** 该轮对应的 user 帧 uuid（排队项才有；用于 command_lifecycle 关联）。 */
  commandUuid?: string
}

interface PendingApproval {
  requestId: string
  tool: string
  input: Record<string, unknown>
  suggestions: unknown[]
  toolUseID: string | undefined
  /** CLI 明确要求本次不提供「本对话都允许」（会写出比本次更宽的持久规则）。 */
  suppressAlwaysAllow: boolean
}

interface PendingQuestion {
  requestId: string
  input: Record<string, unknown>
  toolUseID: string | undefined
  questions: ChatQuestion[]
  /** 原生以问题文本作 key；重复文本已在拦截时拒绝。 */
  questionTexts: string[]
}

/** 待发送队列项的本适配器记录；状态只跟随 `command_lifecycle` 变化。 */
interface CommandRecord {
  uuid: string
  clientMessageId: string
  preview: string
  delivery: ChatSendDelivery
  state: 'queued' | 'delivered' | 'cancelled' | 'failed'
  turnId?: string
  /** 该 command 的轮次是否已结束（result 或 lifecycle 终态），避免重复发 turn_finished。 */
  finished: boolean
}

interface ApprovalDescription {
  kind: ChatApprovalKind
  summary: string
  target?: string
  command?: string
}

interface ControlWaiter {
  resolve(response: Record<string, unknown> | undefined): void
  timer: NodeJS.Timeout
}

/** 解析后的命令条目；构建 catalog 时再决定 source。 */
interface CommandEntry {
  name: string
  description?: string
  argumentHint?: string
  builtin?: boolean
}

interface ThinkingBlock {
  id: string
  startedAt: number
}

interface ToolDetail {
  kind?: string
  detail?: ChatToolDetail
}

/** 后台非子代理任务（如 local_bash）完成时最多从 output_file 尾部读取的字节数。 */
const TASK_OUTPUT_TAIL_BYTES = 64 * 1024

/**
 * 一次工具调用对应的受跟踪任务（子代理 `local_agent` 与后台命令/监控等 `local_bash` 等）。
 * 前台任务以 tool_result 为准；后台任务（启动即返回 async_launched / backgroundTaskId，
 * 或通过 is_backgrounded 转入后台）由 task_notification / background_tasks_changed 收尾。
 */
interface SubagentRecord {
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

/** childHistory 解析中的消息（assistant 按 message.id 合并多行）。 */
interface TranscriptEntry {
  id: string
  role: 'user' | 'assistant'
  parts: string[]
  at: string
}

export function createClaudeAdapter(options: ClaudeAdapterOptions = {}): EngineAdapter {
  return new ClaudeEngineAdapter(options)
}

class ClaudeEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine = ENGINE

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly spawnImpl: SpawnLike

  private child: ChildProcessWithoutNullStreams | null = null
  private mode: ChatMode = 'default'
  private sessionId: string | undefined
  private resumeId: string | undefined
  private chatId = ''
  private cwd: string = process.cwd()
  private configDir = ''
  private abortSignal: AbortSignal | undefined
  private closed = false
  private closing = false
  private exitedSent = false

  private turnCounter = 0
  private activeTurn: ActiveTurn | null = null
  private interruptRequested = false
  private interruptTimer: NodeJS.Timeout | null = null

  /** V2：上一条已知消息的原生 uuid（供下一条用户消息作为 prevUuid 分叉锚点）。 */
  private lastMessageUuid: string | undefined
  private preparedUserUuid: string | undefined
  /** V4/V12：本轮写入过的计划文件路径（用于 ExitPlanMode 归属校验）。 */
  private turnWrittenPlanPath: string | undefined

  private stderrText = ''
  private redactValues: string[] = []

  private readonly toolNames = new Map<string, string>()
  private readonly toolInputs = new Map<string, unknown>()
  private readonly toolParents = new Map<string, string>()
  private readonly toolStartedAt = new Map<string, number>()
  private readonly pendingApprovals = new Map<string, PendingApproval>()
  private readonly pendingQuestions = new Map<string, PendingQuestion>()
  private readonly sessionAllowed = new Set<string>()

  /** 子代理：toolUseId → 记录；agentId（= task_id）→ toolUseId。 */
  private readonly subagents = new Map<string, SubagentRecord>()
  private readonly subagentByAgentId = new Map<string, string>()
  /** 最近一次 background_tasks_changed 列出的 task_id。 */
  private backgroundTaskIds = new Set<string>()
  /** 正在处理（含异步取上下文用量）的 result 帧数。 */
  private resultsInFlight = 0

  /** chat.v3 第二批：待发送队列（只记录 delivery 帧，状态以 command_lifecycle 为准）。 */
  private readonly deliveryRecords = new Map<string, CommandRecord>()
  private readonly deliveryOrder: string[] = []
  private queueCancelSupported = false

  /** chat.v3：目录与状态展示的本地缓存。 */
  private readonly commandEntries = new Map<string, CommandEntry>()
  private readonly terminalCommands = new Set<string>()
  private readonly agentEntries = new Map<string, ChatCatalogAgent>()
  private readonly skillSources = new Map<string, ChatCatalogSkill['source']>()
  private skillNames: string[] = []
  private mcpServers: ChatCatalogMcp[] = []
  private currentModel: string | undefined
  private lastCatalogJson = ''
  private mcpStatusRequested = false

  /** chat.v3：思考块（按 content block index 归属）。 */
  private readonly thinkingBlocks = new Map<number, ThinkingBlock>()
  private thinkingCounter = 0

  /** chat.v3：压缩状态。 */
  private compactionActive = false
  private compactionTrigger: 'auto' | 'manual' = 'auto'
  private manualCompactionPending = false

  private readonly controlWaiters = new Map<string, ControlWaiter>()
  private readonly contextUsageTimeoutMs: number
  private resultChain: Promise<void> = Promise.resolve()

  constructor(options: ClaudeAdapterOptions) {
    this.baseEnv = options.env ?? process.env
    this.contextUsageTimeoutMs = options.contextUsageTimeoutMs ?? CONTEXT_USAGE_TIMEOUT_MS
    this.spawnImpl =
      options.spawn ??
      ((command, args, spawnOptions) =>
        spawn(command, [...args], spawnOptions) as ChildProcessWithoutNullStreams)
  }

  async start(options: EngineStartOptions): Promise<void> {
    if (this.child !== null) throw new Error('claude adapter already started')
    this.mode = options.mode
    this.resumeId = options.resumeId
    this.chatId = options.chatId
    this.cwd = options.cwd
    this.configDir = options.runtime.configDir
    this.abortSignal = options.signal
    this.redactValues = collectRedactValues(options.runtime.env)
    if (options.signal.aborted) {
      this.closed = true
      this.queue.close()
      return
    }

    const mcpServers = await this.loadMcpServers(options.runtime)
    const env: NodeJS.ProcessEnv = { ...this.baseEnv }
    // 清除宿主 Claude Code 的嵌套标记，避免子进程误判自己在某个会话里。
    for (const key of Object.keys(env)) {
      if (key === 'CLAUDECODE' || key.startsWith('CLAUDE_CODE_') || key.startsWith('CLAUDE_AGENT_SDK')) {
        delete env[key]
      }
    }
    env.CLAUDE_CONFIG_DIR = options.runtime.configDir
    // V9：开启 SDK 文件检查点以支持 rewind_files。
    env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING = '1'
    Object.assign(env, options.runtime.env)

    const args = buildArgs(options, options.runtime)
    const child = this.spawnImpl(options.runtime.binPath, args, {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    this.attachChild(child)

    options.signal.addEventListener('abort', this.onAbort, { once: true })

    // 先发 initialize：`--await-initialize` 会让 CLI 在收到它之前不开始首轮。
    this.registerControlRequest(
      'initialize',
      this.writeControlRequest({
        subtype: 'initialize',
        ...(mcpServers !== undefined ? { mcpServers } : {}),
      }),
    )
  }

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  /** chat.v3 只读 catalog：返回已从 initialize / system/init / commands_changed / mcp_status 收集的片段。 */
  async catalog(): Promise<AdapterCatalog> {
    return this.buildCatalog()
  }

  /** V2：在发送普通用户消息前预生成 userUuid 并关联上一条消息的 prevUuid。 */
  prepareUserAnchor(payload: SendPayload) {
    const userUuid = payload.clientMessageId ?? randomUUID()
    const prevUuid = this.lastMessageUuid
    this.preparedUserUuid = userUuid
    this.lastMessageUuid = userUuid
    return {
      nativeSession: this.sessionId ?? this.resumeId ?? '',
      claude: {
        userUuid,
        ...(prevUuid !== undefined ? { prevUuid } : {}),
      },
    }
  }

  async send(payload: SendPayload): Promise<void> {
    if (this.closed) throw new Error('claude adapter is closed')
    if (this.child === null) throw new Error('claude adapter is not started')
    if (payload.shell !== undefined) {
      throw new Error('claude adapter does not support shell input')
    }
    if (payload.delivery === 'steer' || payload.delivery === 'next') {
      throw new Error(`claude adapter does not support delivery ${payload.delivery}`)
    }

    const running = this.activeTurn !== null
    // 普通发送（无 delivery）仍要求空闲；排队/立即发送允许运行中提交。
    if (running && payload.delivery === undefined) {
      throw new Error('claude adapter already has an active turn')
    }
    const queued = running && payload.delivery !== undefined

    // 命令与 mention 都展开成普通文本：Claude CLI 原生识别 `/${name}`、`@file#Lx-y`。
    const text = buildSendText(payload)
    if (text.trim().toLowerCase().startsWith('/compact')) this.manualCompactionPending = true

    // 图片以 base64 content block 内联（stream-json 的 user message 即 Anthropic MessageParam）。
    const attachments = payload.attachments ?? []
    const images = await readImageBlocks(attachments)
    if (this.closed) throw new Error('claude adapter is closed')
    if (!queued && this.activeTurn !== null) {
      throw new Error('claude adapter already has an active turn')
    }

    const wasPrepared = this.preparedUserUuid !== undefined
    const uuid = this.preparedUserUuid ?? payload.clientMessageId ?? randomUUID()
    this.preparedUserUuid = undefined
    const composed = composeUserText(text, attachments)
    const content: unknown[] = [...images]
    // API 拒绝空 text block；纯图片消息只发图片。
    if (composed.length > 0) content.push({ type: 'text', text: composed })
    const priority =
      payload.delivery === 'queue' ? 'later' : payload.delivery === 'interrupt' ? 'now' : undefined
    const frame = {
      type: 'user',
      ...(priority !== undefined ? { priority } : {}),
      uuid,
      message: { role: 'user', content },
      parent_tool_use_id: null,
      session_id: this.sessionId ?? '',
    }

    let record: CommandRecord | undefined
    if (queued) {
      record = {
        uuid,
        clientMessageId: payload.clientMessageId ?? uuid,
        preview: previewText(text),
        delivery: payload.delivery as ChatSendDelivery,
        state: 'queued',
        finished: false,
      }
      this.deliveryRecords.set(uuid, record)
      this.deliveryOrder.push(uuid)
      this.emitQueue()
    }
    try {
      this.writeJson(frame)
    } catch (error) {
      if (record !== undefined) {
        this.deliveryRecords.delete(uuid)
        this.removeDeliveryOrder(uuid)
        this.emitQueue()
      }
      throw error
    }
    if (!queued) {
      if (!wasPrepared) {
        const prevUuid = this.lastMessageUuid
        this.lastMessageUuid = uuid
        this.emit({
          type: 'message_anchor',
          role: 'user',
          ...(payload.clientMessageId !== undefined
            ? { clientMessageId: payload.clientMessageId }
            : {}),
          nativeSession: this.sessionId ?? this.resumeId ?? '',
          claude: {
            userUuid: uuid,
            ...(prevUuid !== undefined ? { prevUuid } : {}),
          },
        })
      }
      const turnId = `turn-${++this.turnCounter}`
      this.activeTurn = { id: turnId, commandUuid: uuid }
      this.turnWrittenPlanPath = undefined
      this.interruptRequested = false
      this.emit({ type: 'turn_started', turnId })
    }
  }

  async interrupt(): Promise<void> {
    if (this.closed || this.child === null) return
    const turn = this.activeTurn
    // 空闲时原生 interrupt 会静默杀掉全部后台子代理，而本对话并没有要打断的轮次：不发。
    if (turn === null) return
    this.interruptRequested = true
    this.registerControlRequest('interrupt', this.writeControlRequest({ subtype: 'interrupt' }))
    this.clearInterruptTimer()
    const turnId = turn.id
    this.interruptTimer = setTimeout(() => {
      if (this.activeTurn?.id === turnId) {
        this.killQuietly('SIGINT')
      }
    }, INTERRUPT_TIMEOUT_MS)
    this.interruptTimer.unref?.()
  }

  async setMode(mode: ChatMode): Promise<void> {
    this.mode = mode
    if (this.closed || this.child === null) return
    this.registerControlRequest(
      'set_permission_mode',
      this.writeControlRequest({ subtype: 'set_permission_mode', mode }),
    )
  }

  async answer(nativeRef: string, decision: ChatApprovalDecision, extra?: AnswerExtra): Promise<void> {
    const pending = this.pendingApprovals.get(nativeRef)
    if (pending === undefined) {
      throw new Error(`claude adapter has no pending approval ${nativeRef}`)
    }

    let response: Record<string, unknown>
    let rememberSession = false
    if (decision === 'reject') {
      // 拒绝批注（V4）：传进 deny 的 message，模型能看到修改意见。
      const message =
        extra?.message !== undefined && extra.message.trim().length > 0
          ? extra.message.slice(0, TOOL_DETAIL_TEXT_LIMIT)
          : '用户已拒绝该操作'
      response = { behavior: 'deny', message }
    } else {
      // 编辑后接受（V4/V12）：Edit 只改 new_string，Write 只改 content，ExitPlanMode 只改 plan。
      let updatedInput = pending.input
      if (extra?.editedText !== undefined) {
        if (pending.tool === 'Edit') {
          updatedInput = { ...pending.input, new_string: extra.editedText }
        } else if (pending.tool === 'Write') {
          updatedInput = { ...pending.input, content: extra.editedText }
        } else if (pending.tool === 'ExitPlanMode') {
          updatedInput = { ...pending.input, plan: extra.editedText }
        }
      }
      response = { behavior: 'allow', updatedInput }
      if (decision === 'session' && !pending.suppressAlwaysAllow) {
        // 只回传 session 作用域建议；localSettings/projectSettings/userSettings/cliArg
        // 会把「本对话」的允许写成跨对话的持久规则。
        const sessionSuggestions = pending.suggestions.filter(
          suggestion => isObject(suggestion) && suggestion['destination'] === 'session',
        )
        if (sessionSuggestions.length > 0) {
          response.updatedPermissions = sessionSuggestions
        } else {
          // CLI 没给 session 作用域建议时，adapter 自己记住同一操作，后续请求直接放行。
          rememberSession = true
        }
      }
    }
    if (pending.toolUseID !== undefined) response.toolUseID = pending.toolUseID

    // 送达口径（README V4）：stdin 写入回调成功才算送达；回调报错说明确定未发出，
    // 此时恢复原生 pending，让用户重试。写入成功后才消费 pending、记 session 规则。
    try {
      await this.writeControlResponseAwait(nativeRef, response)
    } catch (error) {
      // 进程已退出/已关闭时 pending 由 finishExit/close 口径处理，不再恢复。
      if (this.child !== null && !this.closed && !this.exitedSent) {
        this.pendingApprovals.set(nativeRef, pending)
      }
      throw new AdapterConfirmError(
        'not-sent',
        `审批回传未发出：${errorMessage(error)}`,
      )
    }
    this.pendingApprovals.delete(nativeRef)
    if (rememberSession) this.sessionAllowed.add(approvalKey(pending.tool, pending.input))
  }

  /** V4：回答 AskUserQuestion；原生以问题文本为 key，多选以 `", "` 拼接。 */
  async answerQuestion(nativeRef: string, response: AdapterQuestionAnswer): Promise<void> {
    const pending = this.pendingQuestions.get(nativeRef)
    if (pending === undefined) {
      throw new Error(`claude adapter has no pending question ${nativeRef}`)
    }

    let native: Record<string, unknown>
    if (response.status === 'cancelled') {
      native = { behavior: 'deny', message: '用户已取消该问题' }
    } else {
      const answers: Record<string, string> = {}
      for (const text of pending.questionTexts) {
        const values = response.answers?.[text]
        if (values === undefined || values.length === 0) continue
        answers[text] = values.join(', ')
      }
      native = {
        behavior: 'allow',
        updatedInput: { questions: pending.input['questions'], answers },
      }
    }
    if (pending.toolUseID !== undefined) native.toolUseID = pending.toolUseID

    try {
      await this.writeControlResponseAwait(nativeRef, native)
    } catch (error) {
      if (this.child !== null && !this.closed && !this.exitedSent) {
        this.pendingQuestions.set(nativeRef, pending)
      }
      throw new AdapterConfirmError('not-sent', `问题回答未发出：${errorMessage(error)}`)
    }
    this.pendingQuestions.delete(nativeRef)
  }

  /** V6：运行中/空闲均可用 `set_model`，失败时不改 current。 */
  async setModel(req: SetModelRequest): Promise<void> {
    if (this.closed || this.child === null) throw new Error('claude adapter is not started')
    const requestId = this.writeControlRequest({ subtype: 'set_model', model: req.model })
    this.controlRequests.set(requestId, 'set_model')
    const payload = await this.awaitControlResponse(requestId, CONTROL_REQUEST_TIMEOUT_MS)
    if (payload === undefined) throw new Error(`切换模型失败：${req.model}`)
    const model =
      typeof payload['model'] === 'string' && payload['model'].length > 0
        ? payload['model']
        : req.model
    if (model !== this.currentModel) {
      this.currentModel = model.slice(0, 200)
      // model_changed 由 host 在 opSetModel 成功后写；这里只刷新 catalog.current。
      this.emitCatalog()
    }
  }

  /** V5：取消排队项。只公布 cancel；steer/replace 不由本适配器支持。 */
  async queueEdit(req: QueueEditRequest): Promise<void> {
    if (req.op !== 'cancel') {
      throw new Error(`claude adapter does not support queueEdit ${req.op}`)
    }
    if (!this.queueCancelSupported || this.closed || this.child === null) {
      throw new Error('claude adapter does not support queue cancel')
    }
    const record = this.findDeliveryByClientMessageId(req.clientMessageId)
    if (record === undefined || record.state !== 'queued') {
      throw new Error(`claude adapter has no queued message ${req.clientMessageId}`)
    }
    const requestId = this.writeControlRequest({
      subtype: 'cancel_async_message',
      message_uuid: record.uuid,
    })
    this.controlRequests.set(requestId, 'cancel_async_message')
    const payload = await this.awaitControlResponse(requestId, CONTROL_REQUEST_TIMEOUT_MS)
    if (payload === undefined || payload['cancelled'] !== true) {
      throw new Error(`取消排队项失败：${req.clientMessageId}`)
    }
  }

  /** V4/V12：底稿变化后按当前磁盘内容重新计算提案；旧 Edit 匹配不到即返回 null。 */
  async repropose(nativeRef: string): Promise<AdapterApprovalProposal | null> {
    const pending = this.pendingApprovals.get(nativeRef)
    if (pending === undefined) return null
    if (pending.tool !== 'Edit' && pending.tool !== 'Write') return null
    return this.buildApprovalProposal(pending.tool, pending.input, true)
  }

  /** V9：分叉 Claude 会话（返回 `--resume <sid> --fork-session --resume-session-at <prevUuid>` 所需参数）。 */
  async fork(req: {
    nativeSession: string
    userUuid?: string
    prevUuid?: string
  }): Promise<{
    resumeId: string
    forkFrom?: { resumeId: string; prevUuid?: string }
  }> {
    if (req.prevUuid === undefined || req.prevUuid.length === 0) {
      throw new Error('claude fork requires prevUuid')
    }
    return {
      resumeId: req.nativeSession,
      forkFrom: {
        resumeId: req.nativeSession,
        prevUuid: req.prevUuid,
      },
    }
  }

  /** V9：先 dry-run 再执行 rewind_files，如实返回回退结果与部分失败文件列表。 */
  async rewindFiles(req: { userUuid: string }): Promise<ChatRewindFilesResponse> {
    if (this.closed || this.child === null) throw new Error('claude adapter is not started')
    const dryId = this.writeControlRequest({
      subtype: 'rewind_files',
      user_message_id: req.userUuid,
      dry_run: true,
    })
    this.controlRequests.set(dryId, 'rewind_files')
    const dryPayload = await this.awaitControlResponse(dryId, CONTROL_REQUEST_TIMEOUT_MS)
    if (dryPayload === undefined) {
      return { status: 'failed', error: '文件检查点预检失败' }
    }
    if (dryPayload['canRewind'] === false) {
      const errText =
        typeof dryPayload['error'] === 'string' && dryPayload['error'].length > 0
          ? dryPayload['error']
          : '无法回退到该消息的文件检查点'
      return { status: 'failed', error: this.redact(errText) }
    }
    const filesChanged = stringArray(dryPayload['filesChanged']).slice(0, 1024)
    if (filesChanged.length === 0) {
      return { status: 'skipped', filesChanged: [] }
    }

    const execId = this.writeControlRequest({
      subtype: 'rewind_files',
      user_message_id: req.userUuid,
      dry_run: false,
    })
    this.controlRequests.set(execId, 'rewind_files')
    const execPayload = await this.awaitControlResponse(execId, CONTROL_REQUEST_TIMEOUT_MS)
    if (execPayload === undefined || execPayload['canRewind'] === false) {
      const errText =
        execPayload !== undefined && typeof execPayload['error'] === 'string'
          ? execPayload['error']
          : '文件回退执行失败'
      return {
        status: 'failed',
        filesChanged,
        error: this.redact(errText),
      }
    }
    const failed = stringArray(execPayload['failed']).slice(0, 1024)
    if (failed.length > 0) {
      return {
        status: 'partial',
        filesChanged,
        failed,
        ...(typeof execPayload['error'] === 'string'
          ? { error: this.redact(execPayload['error']) }
          : {}),
      }
    }
    return {
      status: 'ok',
      filesChanged,
    }
  }

  /** V9：主动触发上下文压缩（等价于发送 `/compact`）。 */
  async compact(): Promise<void> {
    await this.send({ text: '', command: { name: 'compact' } })
  }

  /** V6/V9：会话内 MCP 状态查询、临时启停与重连。 */
  async mcp(req: {
    op: 'status' | 'toggle' | 'reconnect'
    name?: string
    enabled?: boolean
  }): Promise<ChatCatalogMcp[]> {
    if (this.closed || this.child === null) throw new Error('claude adapter is not started')
    if (req.op === 'toggle' && req.name !== undefined && req.enabled !== undefined) {
      const toggleId = this.writeControlRequest({
        subtype: 'mcp_toggle',
        serverName: req.name,
        name: req.name,
        enabled: req.enabled,
      })
      this.controlRequests.set(toggleId, 'mcp_toggle')
      const payload = await this.awaitControlResponse(toggleId, CONTROL_REQUEST_TIMEOUT_MS)
      if (payload !== undefined && !this.applyMcpStatus(payload)) {
        this.mcpServers = this.mcpServers.map(item =>
          item.name === req.name
            ? { ...item, state: req.enabled ? 'connected' : 'disabled' }
            : item,
        )
      }
    } else if (req.op === 'reconnect' && req.name !== undefined) {
      const reconnectId = this.writeControlRequest({
        subtype: 'mcp_reconnect',
        serverName: req.name,
        name: req.name,
      })
      this.controlRequests.set(reconnectId, 'mcp_reconnect')
      const payload = await this.awaitControlResponse(reconnectId, CONTROL_REQUEST_TIMEOUT_MS)
      if (payload !== undefined && !this.applyMcpStatus(payload)) {
        this.mcpServers = this.mcpServers.map(item =>
          item.name === req.name ? { ...item, state: 'connected' } : item,
        )
      }
    }

    const statusId = this.writeControlRequest({ subtype: 'mcp_status' })
    this.controlRequests.set(statusId, 'mcp_status')
    const statusPayload = await this.awaitControlResponse(statusId, CONTROL_REQUEST_TIMEOUT_MS)
    if (statusPayload !== undefined) {
      this.applyMcpStatus(statusPayload)
    }
    this.emitCatalog()
    return [...this.mcpServers]
  }

  /**
   * V8：只读分页读取子代理转录。childRef = `<sessionId>:<agentId>`，文件位于
   * `<configDir>/projects/<cwd-slug>/<sessionId>/subagents/agent-<agentId>.jsonl`
   * （slug 推导有损，按目录枚举定位）。CLI 增量写入，运行中也能读到已完成的部分。
   */
  async childHistory(req: {
    childRef: string
    cursor?: string
  }): Promise<{ messages: ChatMessage[]; nextCursor?: string }> {
    const match = CLAUDE_CHILD_REF_RE.exec(req.childRef)
    if (match === null) throw new Error('无效的子会话引用')
    if (this.configDir.length === 0) throw new Error('claude adapter is not started')
    const [, sessionId, agentId] = match as unknown as [string, string, string]
    const file = await locateSubagentTranscript(this.configDir, sessionId, agentId)
    if (file === undefined) throw new Error('子会话记录不存在')
    const all = await readSubagentTranscript(file)
    const offset =
      req.cursor !== undefined && /^\d+$/.test(req.cursor) ? Number.parseInt(req.cursor, 10) : 0
    const slice = all.slice(offset, offset + CHILD_HISTORY_PAGE_SIZE)
    const nextOffset = offset + slice.length
    return {
      messages: slice,
      ...(nextOffset < all.length ? { nextCursor: String(nextOffset) } : {}),
    }
  }

  async close(): Promise<void> {
    if (this.closed && this.child === null) return
    this.closing = true
    this.closed = true
    this.clearInterruptTimer()
    this.resolveControlWaiters()
    if (this.abortSignal !== undefined) {
      this.abortSignal.removeEventListener('abort', this.onAbort)
      this.abortSignal = undefined
    }
    const child = this.child
    if (child !== null) {
      // 关 stdin 后 CLI 会等后台子代理跑完才退出（只会撞上超时被 SIGTERM）：先 interrupt 结束它们。
      if (
        this.hasRunningBackgroundSubagents() &&
        child.exitCode === null &&
        child.signalCode === null &&
        !child.stdin.destroyed &&
        child.stdin.writable
      ) {
        try {
          const requestId = this.writeControlRequest({ subtype: 'interrupt' })
          this.controlRequests.set(requestId, 'interrupt')
          await this.awaitControlResponse(requestId, CLOSE_INTERRUPT_TIMEOUT_MS)
        } catch {
          // stdin 已不可写：照常关闭。
        }
      }
      if (!child.stdin.destroyed) child.stdin.end()
      if (child.exitCode === null && child.signalCode === null) {
        const exited = await waitForExit(child, CLOSE_TIMEOUT_MS)
        if (!exited) {
          this.killQuietly('SIGTERM')
          const terminated = await waitForExit(child, CLOSE_TIMEOUT_MS)
          if (!terminated) this.killQuietly('SIGKILL')
        }
      }
      this.child = null
    }
    this.failRunningSubagents('对话已关闭，子代理未完成', '对话已关闭，后台任务未完成')
    this.queue.close()
  }

  // -------------------------------------------------------------------------
  // 子进程与协议帧
  // -------------------------------------------------------------------------

  private attachChild(child: ChildProcessWithoutNullStreams): void {
    let buffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line.length > 0) this.handleLine(line)
        index = buffer.indexOf('\n')
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      this.stderrText += chunk
      if (this.stderrText.length > STDERR_LIMIT) {
        this.stderrText = this.stderrText.slice(-STDERR_LIMIT)
      }
    })

    child.once('error', error => {
      this.clearInterruptTimer()
      this.emit({ type: 'error', kind: 'engine', message: this.redact(error.message) })
      this.finishExit(null)
    })

    child.once('close', (code, signal) => {
      this.clearInterruptTimer()
      const interrupted = this.interruptRequested
      this.interruptRequested = false
      if (!this.closing && !interrupted && !this.exitedSent && code !== 0) {
        const detail = this.stderrText.trim()
        const fallback =
          code !== null ? `引擎异常退出（代码 ${code}）` : `引擎异常退出（信号 ${signal ?? 'unknown'}）`
        this.emit({
          type: 'error',
          kind: 'engine',
          message: this.redact(detail.length > 0 ? detail : fallback),
        })
      }
      this.finishExit(code)
    })
  }

  private finishExit(code: number | null): void {
    this.activeTurn = null
    this.pendingApprovals.clear()
    this.pendingQuestions.clear()
    this.deliveryRecords.clear()
    this.deliveryOrder.length = 0
    this.flushThinkingBlocks()
    this.resolveControlWaiters()
    this.failRunningSubagents('引擎已退出，子代理未完成', '引擎已退出，后台任务未完成')
    if (!this.exitedSent) {
      this.exitedSent = true
      this.emit({ type: 'exited', code })
    }
    this.queue.close()
  }

  private handleLine(line: string): void {
    let frame: unknown
    try {
      frame = JSON.parse(line)
    } catch {
      // CLI 的调试输出可能混在 stdout；忽略非 JSON 行。
      return
    }
    if (!isObject(frame)) return
    this.noteSession(frame['session_id'])

    const type = frame['type']
    if (type === 'system') {
      this.handleSystemFrame(frame)
      return
    }
    if (type === 'sdk_status') {
      this.handleStatusFrame(frame['status'], frame['metadata'])
      return
    }
    if (type === 'compact_progress') {
      this.handleCompactProgress(frame['event'])
      return
    }
    if (type === 'command_lifecycle') {
      this.handleCommandLifecycle(frame)
      return
    }
    if (type === 'stream_event') {
      this.handleStreamEvent(frame['event'])
      return
    }
    if (type === 'assistant') {
      this.handleAssistant(frame)
      return
    }
    if (type === 'user') {
      this.handleToolResults(frame)
      return
    }
    if (type === 'result') {
      this.resultsInFlight += 1
      this.resultChain = this.resultChain
        .then(() => this.handleResult(frame))
        .catch(error => {
          this.emit({ type: 'error', kind: 'internal', message: this.redact(errorMessage(error)) })
        })
        .finally(() => {
          this.resultsInFlight -= 1
        })
      return
    }
    if (type === 'control_request') {
      this.handleControlRequest(frame)
      return
    }
    if (type === 'control_response') {
      this.handleControlResponse(frame['response'])
      return
    }
    if (type === 'control_cancel_request') {
      const requestId = frame['request_id']
      if (typeof requestId === 'string') {
        if (this.pendingApprovals.delete(requestId)) {
          this.emit({ type: 'approval_cancelled', nativeRef: requestId })
        } else if (this.pendingQuestions.delete(requestId)) {
          this.emit({ type: 'question_cancelled', nativeRef: requestId })
        }
      }
    }
  }

  /** `system` 帧：init / commands_changed / compact_boundary / status 参与 v3 catalog 与状态。 */
  private handleSystemFrame(frame: Record<string, unknown>): void {
    const subtype = frame['subtype']
    if (subtype === 'init') {
      this.noteSession(frame['session_id'])
      this.handleSystemInit(frame)
      return
    }
    if (subtype === 'commands_changed') {
      this.handleCommandsChanged(frame)
      return
    }
    if (subtype === 'compact_boundary') {
      this.handleCompactBoundary(frame)
      return
    }
    if (subtype === 'status') {
      this.handleStatusFrame(frame['status'], frame['metadata'])
      if (frame['status'] === 'requesting' && stringArray(frame['user_message_uuids']).length === 0) {
        this.maybeStartEngineTurn()
      }
      return
    }
    if (subtype === 'task_started') {
      this.handleTaskStarted(frame)
      return
    }
    if (subtype === 'task_progress') {
      this.handleTaskProgress(frame)
      return
    }
    if (subtype === 'task_updated') {
      this.handleTaskUpdated(frame)
      return
    }
    if (subtype === 'task_notification') {
      this.handleTaskNotification(frame)
      return
    }
    if (subtype === 'background_tasks_changed') {
      this.handleBackgroundTasksChanged(frame['tasks'])
      return
    }
    this.noteSession(frame['session_id'])
  }

  /**
   * 引擎自发轮次：主会话空闲时后台子代理结束，CLI 自己开一轮（`status: requesting` 不带
   * user_message_uuids，结尾 result 带 origin task-notification）。补发 turn_started，让 UI
   * 进入忙碌态；收尾沿用 result → turn_finished。上一轮 result 仍在异步收尾时排在它之后。
   */
  private maybeStartEngineTurn(): void {
    if (this.resultsInFlight > 0) {
      this.resultChain = this.resultChain.then(() => this.startEngineTurn())
      return
    }
    this.startEngineTurn()
  }

  private startEngineTurn(): void {
    if (this.activeTurn !== null || this.closed || this.exitedSent) return
    const turnId = `turn-${++this.turnCounter}`
    this.activeTurn = { id: turnId }
    this.turnWrittenPlanPath = undefined
    this.interruptRequested = false
    this.emit({ type: 'turn_started', turnId })
  }

  // -------------------------------------------------------------------------
  // 子代理与后台任务（local_agent / local_bash 等）
  // -------------------------------------------------------------------------

  /**
   * task_started：登记子代理（local_agent）及非子代理后台任务（local_bash / monitor 等）。
   * 子代理始终补发带 childRef 的 running；其他任务在进入后台（is_backgrounded 或已在
   * background_tasks_changed 列表中）时保持卡片 running，等 task_notification 收尾。
   */
  private handleTaskStarted(frame: Record<string, unknown>): void {
    if (frame['ambient'] === true) return
    const taskType = stringField(frame, 'task_type') ?? 'unknown'
    const isAgent = taskType === 'local_agent'
    const taskId = stringField(frame, 'task_id')
    if (taskId === undefined) return
    // 子代理内部的前台命令由其自身 tool_result 正常收尾，不作为顶层后台任务追踪。
    if (!isAgent && frame['owned_by_subagent'] === true && frame['is_backgrounded'] !== true) return
    const isBackgrounded = frame['is_backgrounded'] === true || this.backgroundTaskIds.has(taskId)
    const rawToolUseId = stringField(frame, 'tool_use_id')
    const toolUseId = rawToolUseId ?? (!isAgent && isBackgrounded ? `bg-${taskId}` : undefined)
    if (toolUseId === undefined) return
    const record = this.ensureSubagent(toolUseId, frame, taskType)
    if (record.done) return
    if (isBackgrounded) record.background = true
    const outputFile = stringField(frame, 'output_file')
    if (outputFile !== undefined) record.outputFile = outputFile
    this.bindSubagent(record, taskId)
    if (record.isAgent || record.background) {
      this.emitSubagentCall(record, 'running')
    }
  }

  private handleTaskProgress(frame: Record<string, unknown>): void {
    const record = this.findSubagent(frame)
    if (record === undefined || record.done) return
    if (!record.isAgent && !record.background) return
    const now = Date.now()
    if (now - record.lastProgressAt < SUBAGENT_PROGRESS_THROTTLE_MS) return
    record.lastProgressAt = now
    const description = stringField(frame, 'description')
    const base = summarizeToolCall(record.name, record.input)
    this.emitSubagentCall(record, 'running', {
      summary: description !== undefined ? truncate(`${base} · ${description}`, 200) : base,
    })
  }

  private handleTaskUpdated(frame: Record<string, unknown>): void {
    const record = this.findSubagent(frame)
    if (record === undefined) return
    const patch = isObject(frame['patch']) ? frame['patch'] : {}
    if (patch['is_backgrounded'] === true && !record.background) {
      record.background = true
      if (!record.done) this.emitSubagentCall(record, 'running')
    }
    const status = stringField(patch, 'status')
    if (status !== undefined) record.lastStatus = status
  }

  /** 后台任务（子代理与后台命令等）的权威结束信号；前台任务以 tool_result 为准，忽略其通知。 */
  private handleTaskNotification(frame: Record<string, unknown>): void {
    const record = this.findSubagent(frame)
    if (record === undefined || record.done || !record.background) return
    const status = frame['status']
    const summary = stringField(frame, 'summary')
    const outputFile = stringField(frame, 'output_file') ?? record.outputFile
    if (outputFile !== undefined) record.outputFile = outputFile
    const usage = isObject(frame['usage']) ? frame['usage'] : {}
    const durationMs = nonNegativeInt(usage['duration_ms']) ?? elapsedMs(record.startedAt)
    const fileTail = !record.isAgent && outputFile !== undefined ? readTaskOutputTail(outputFile) : undefined
    const resolvedOutput =
      fileTail !== undefined && fileTail.length > 0 ? this.redact(fileTail) : summary
    if (status === 'completed') {
      this.finishSubagent(record, 'succeeded', {
        ...(resolvedOutput !== undefined ? { output: resolvedOutput } : {}),
        durationMs,
      })
      return
    }
    const stoppedLabel = record.isAgent ? '子代理已停止' : '后台任务已停止'
    const failedFallback = record.isAgent ? '子代理执行失败' : '后台任务执行失败'
    this.finishSubagent(record, 'failed', {
      output: status === 'stopped' ? stoppedLabel : resolvedOutput ?? failedFallback,
      durationMs,
    })
  }

  /** 对账：登记过的后台任务从列表里消失且迟迟没有通知，按已结束收尾。 */
  private handleBackgroundTasksChanged(value: unknown): void {
    if (!Array.isArray(value)) return
    const ids = new Set<string>()
    for (const task of value) {
      if (!isObject(task)) continue
      const id = stringField(task, 'task_id')
      if (id !== undefined) ids.add(id)
    }
    this.backgroundTaskIds = ids
    for (const record of this.subagents.values()) {
      if (record.done || record.agentId === undefined) continue
      if (ids.has(record.agentId)) {
        record.seenInTasks = true
        if (record.reconcileTimer !== undefined) {
          clearTimeout(record.reconcileTimer)
          record.reconcileTimer = undefined
        }
        continue
      }
      if (!record.background || !record.seenInTasks || record.reconcileTimer !== undefined) continue
      record.reconcileTimer = setTimeout(() => {
        record.reconcileTimer = undefined
        if (record.done || this.closed || this.exitedSent) return
        const fileTail =
          !record.isAgent && record.outputFile !== undefined
            ? readTaskOutputTail(record.outputFile)
            : undefined
        if (record.lastStatus === 'completed') {
          this.finishSubagent(record, 'succeeded', {
            ...(fileTail !== undefined && fileTail.length > 0 ? { output: this.redact(fileTail) } : {}),
            durationMs: elapsedMs(record.startedAt),
          })
        } else {
          const stoppedText = record.isAgent ? '子代理已停止' : '后台任务已停止'
          const missingText = record.isAgent
            ? '后台子代理已结束（未收到完成通知）'
            : '后台任务已结束（未收到完成通知）'
          this.finishSubagent(record, 'failed', {
            output:
              record.lastStatus === 'killed'
                ? stoppedText
                : fileTail !== undefined && fileTail.length > 0
                  ? this.redact(fileTail)
                  : missingText,
            durationMs: elapsedMs(record.startedAt),
          })
        }
      }, SUBAGENT_RECONCILE_DELAY_MS)
      record.reconcileTimer.unref?.()
    }
  }

  private ensureSubagent(
    toolUseId: string,
    frame?: Record<string, unknown>,
    taskType?: string,
  ): SubagentRecord {
    const existing = this.subagents.get(toolUseId)
    if (existing !== undefined) {
      if (taskType !== undefined && existing.taskType === 'unknown') {
        existing.taskType = taskType
        existing.isAgent = taskType === 'local_agent'
      }
      return existing
    }
    const knownName = this.toolNames.get(toolUseId)
    const resolvedType =
      taskType ??
      (knownName === 'Agent' || knownName === 'Task'
        ? 'local_agent'
        : knownName === 'Bash'
          ? 'local_bash'
          : 'unknown')
    const isAgent = resolvedType === 'local_agent' || knownName === 'Agent' || knownName === 'Task'
    const fallbackName = isAgent ? 'Agent' : resolvedType === 'local_bash' ? 'Bash' : resolvedType
    const knownInput = this.toolInputs.get(toolUseId)
    let input: Record<string, unknown>
    if (isObject(knownInput)) {
      input = knownInput
    } else {
      input = {}
      const description = frame !== undefined ? stringField(frame, 'description') : undefined
      const subagentType = frame !== undefined ? stringField(frame, 'subagent_type') : undefined
      if (description !== undefined) {
        if (resolvedType === 'local_bash') input['command'] = description
        else input['description'] = description
      }
      if (subagentType !== undefined) input['subagent_type'] = subagentType
    }
    const parentId = this.toolParents.get(toolUseId)
    const record: SubagentRecord = {
      toolUseId,
      taskType: resolvedType,
      isAgent,
      background: false,
      done: false,
      name: knownName ?? fallbackName,
      input,
      ...(parentId !== undefined ? { parentId } : {}),
      startedAt: this.toolStartedAt.get(toolUseId) ?? Date.now(),
      seenInTasks: false,
      lastProgressAt: 0,
    }
    this.subagents.set(toolUseId, record)
    return record
  }

  private bindSubagent(record: SubagentRecord, agentId: string): void {
    if (record.agentId === undefined) {
      record.agentId = agentId
      this.subagentByAgentId.set(agentId, record.toolUseId)
      // 实测 background_tasks_changed 先于 task_started 到达。
      if (this.backgroundTaskIds.has(agentId)) record.seenInTasks = true
    }
    if (record.isAgent && record.childRef === undefined && this.sessionId !== undefined) {
      const childRef = `${this.sessionId}:${record.agentId}`
      if (CLAUDE_CHILD_REF_RE.test(childRef)) record.childRef = childRef
    }
  }

  private findSubagent(frame: Record<string, unknown>): SubagentRecord | undefined {
    const agentId = stringField(frame, 'task_id')
    const byAgent = agentId !== undefined ? this.subagentByAgentId.get(agentId) : undefined
    if (byAgent !== undefined) return this.subagents.get(byAgent)
    return undefined
  }

  private hasRunningBackgroundSubagents(): boolean {
    for (const record of this.subagents.values()) {
      if (record.background && !record.done) return true
    }
    return false
  }

  private emitSubagentCall(
    record: SubagentRecord,
    status: ChatToolStatus,
    extra: { summary?: string; output?: string; durationMs?: number } = {},
  ): void {
    const described = describeTool(record.name, record.input)
    this.emit({
      type: 'tool_call',
      id: record.toolUseId,
      name: record.name,
      status,
      summary: extra.summary ?? summarizeToolCall(record.name, record.input),
      input: stringifyTruncated(record.input),
      ...(extra.output !== undefined && extra.output.length > 0 ? { output: extra.output } : {}),
      ...(described.kind !== undefined ? { kind: described.kind } : {}),
      ...(described.detail !== undefined ? { detail: described.detail } : {}),
      ...(record.parentId !== undefined ? { parentId: record.parentId } : {}),
      ...(record.childRef !== undefined ? { childRef: record.childRef } : {}),
      ...(extra.durationMs !== undefined ? { durationMs: extra.durationMs } : {}),
    })
  }

  private finishSubagent(
    record: SubagentRecord,
    status: 'succeeded' | 'failed',
    extra: { output?: string; durationMs?: number },
  ): void {
    if (record.done) return
    record.done = true
    if (record.reconcileTimer !== undefined) {
      clearTimeout(record.reconcileTimer)
      record.reconcileTimer = undefined
    }
    this.emitSubagentCall(record, status, extra)
  }

  /** 进程退出 / 关闭：仍在运行的子代理与后台任务不会再有通知，按失败收尾。 */
  private failRunningSubagents(agentMessage: string, taskMessage: string = agentMessage): void {
    for (const record of this.subagents.values()) {
      if (record.done) continue
      if (!record.isAgent && !record.background) continue
      this.finishSubagent(record, 'failed', {
        output: record.isAgent ? agentMessage : taskMessage,
        durationMs: elapsedMs(record.startedAt),
      })
    }
  }

  private noteSession(value: unknown): void {
    if (typeof value !== 'string' || value.length === 0) return
    if (value === this.sessionId) return
    this.sessionId = value
    this.emit({ type: 'engine_session', resumeId: value })
  }

  private handleStreamEvent(event: unknown): void {
    if (!isObject(event)) return
    const eventType = event['type']
    if (eventType === 'content_block_start') {
      this.startThinkingBlock(event)
      return
    }
    if (eventType === 'content_block_stop') {
      this.stopThinkingBlock(event['index'])
      return
    }
    if (eventType === 'message_stop') {
      this.flushThinkingBlocks()
      return
    }
    if (eventType !== 'content_block_delta') return
    const delta = event['delta']
    if (!isObject(delta)) return
    const deltaType = delta['type']
    if (deltaType === 'text_delta') {
      const text = delta['text']
      if (typeof text === 'string' && text.length > 0) this.emit({ type: 'text_delta', text })
      return
    }
    if (deltaType === 'thinking_delta') {
      // 真实帧（2.1.330）正文在 delta.thinking；text 仅兼容旧的假形状/旧版本。
      const thinking = typeof delta['thinking'] === 'string' ? delta['thinking'] : delta['text']
      if (typeof thinking === 'string' && thinking.length > 0) {
        const block = this.ensureThinkingBlock(event['index'])
        this.emit({ type: 'reasoning_delta', text: thinking, blockId: block.id })
      }
      return
    }
    // signature_delta 等只补充块元数据，不产生正文增量。
  }

  private startThinkingBlock(event: Record<string, unknown>): void {
    const block = event['content_block']
    if (!isObject(block) || block['type'] !== 'thinking') return
    const index = blockIndex(event['index'])
    if (index === undefined) return
    if (!this.thinkingBlocks.has(index)) {
      this.thinkingBlocks.set(index, this.newThinkingBlock())
    }
  }

  private ensureThinkingBlock(index: unknown): ThinkingBlock {
    const key = blockIndex(index) ?? -1
    let block = this.thinkingBlocks.get(key)
    if (block === undefined) {
      block = this.newThinkingBlock()
      this.thinkingBlocks.set(key, block)
    }
    return block
  }

  private stopThinkingBlock(index: unknown): void {
    const key = blockIndex(index)
    if (key === undefined) return
    const block = this.thinkingBlocks.get(key)
    if (block === undefined) return
    this.thinkingBlocks.delete(key)
    this.emitThinkingEnd(block)
  }

  private newThinkingBlock(): ThinkingBlock {
    this.thinkingCounter += 1
    return { id: `think-${this.thinkingCounter}`, startedAt: Date.now() }
  }

  private emitThinkingEnd(block: ThinkingBlock): void {
    this.emit({
      type: 'reasoning_end',
      blockId: block.id,
      durationMs: elapsedMs(block.startedAt),
    })
  }

  /** 消息结束/退出时兜底关闭所有未收到 content_block_stop 的思考块。 */
  private flushThinkingBlocks(): void {
    const blocks = [...this.thinkingBlocks.values()]
    this.thinkingBlocks.clear()
    for (const block of blocks) this.emitThinkingEnd(block)
  }

  private handleSystemInit(frame: Record<string, unknown>): void {
    this.setTerminalCommands(frame['terminal_slash_commands'])
    const slashCommands = stringArray(frame['slash_commands'])
    if (slashCommands.length > 0) this.mergeCommandNames(slashCommands)
    this.applyModel(frame['model'])
    const capabilities = stringArray(frame['capabilities'])
    // V5/V12：只有锁定版本声明该能力时才公布 queueCancel。
    this.queueCancelSupported = capabilities.includes('interrupt_cancel_queued_v1')
    const skills = stringArray(frame['skills'])
    if (skills.length > 0) this.setSkillNames(skills)
    this.mergeAgentNames(stringArray(frame['agents']))
    this.emitCatalog()
  }

  private handleCommandsChanged(frame: Record<string, unknown>): void {
    const commands = frame['commands']
    if (Array.isArray(commands)) this.setRichCommands(commands)
    this.emitCatalog()
  }

  private handleStatusFrame(status: unknown, metadata: unknown): void {
    if (status === 'compacting') {
      this.startCompaction()
      return
    }
    if (status === null && isObject(metadata) && metadata['compactResult'] === 'failed') {
      this.compactionActive = false
      this.emit({ type: 'compaction', phase: 'failed', trigger: this.compactionTrigger })
    }
  }

  private handleCompactProgress(event: unknown): void {
    if (!isObject(event)) return
    if (event['type'] === 'compact_start') this.startCompaction()
  }

  private startCompaction(): void {
    if (this.compactionActive) return
    this.compactionActive = true
    this.compactionTrigger = this.manualCompactionPending ? 'manual' : 'auto'
    this.manualCompactionPending = false
    this.emit({ type: 'compaction', phase: 'started', trigger: this.compactionTrigger })
  }

  private handleCompactBoundary(frame: Record<string, unknown>): void {
    const metadata = isObject(frame['compact_metadata']) ? frame['compact_metadata'] : {}
    const trigger = metadata['trigger'] === 'manual' ? 'manual' : 'auto'
    const preTokens = nonNegativeInt(metadata['pre_tokens'])
    this.compactionActive = false
    this.compactionTrigger = trigger
    this.emit({
      type: 'compaction',
      phase: 'completed',
      trigger,
      ...(preTokens !== undefined ? { preTokens } : {}),
    })
  }

  private handleAssistant(frame: Record<string, unknown>): void {
    const frameUuid = stringField(frame, 'uuid')
    if (frameUuid !== undefined) this.lastMessageUuid = frameUuid
    const message = frame['message']
    if (!isObject(message)) return
    if (frameUuid === undefined) {
      const msgId = stringField(message, 'id')
      if (msgId !== undefined) this.lastMessageUuid = msgId
    }
    const content = message['content']
    if (!Array.isArray(content)) return
    const parentId = parentToolUseId(frame)
    for (const block of content) {
      if (!isObject(block) || block['type'] !== 'tool_use') continue
      const id = block['id']
      const name = block['name']
      if (typeof id !== 'string' || typeof name !== 'string') continue
      const input = isObject(block['input']) ? block['input'] : {}
      this.toolNames.set(id, name)
      this.toolInputs.set(id, input)
      this.toolStartedAt.set(id, Date.now())
      if (parentId !== undefined) this.toolParents.set(id, parentId)
      if (name === 'Write' || name === 'Edit') {
        const filePath = stringField(input, 'file_path')
        if (filePath !== undefined && isPlanFileInConfig(filePath, this.configDir)) {
          this.turnWrittenPlanPath = filePath
        }
      }
      const described = describeTool(name, input)
      this.emit({
        type: 'tool_call',
        id,
        name,
        status: 'started',
        summary: summarizeToolCall(name, input),
        input: stringifyTruncated(input),
        ...(described.kind !== undefined ? { kind: described.kind } : {}),
        ...(described.detail !== undefined ? { detail: described.detail } : {}),
        ...(parentId !== undefined ? { parentId } : {}),
      })
      if (name === 'TodoWrite') this.applyTodo(input)
    }
  }

  private handleToolResults(frame: Record<string, unknown>): void {
    const frameUuid = stringField(frame, 'uuid')
    if (frameUuid !== undefined && frame['isReplay'] !== true) {
      this.lastMessageUuid = frameUuid
    }
    const message = frame['message']
    if (!isObject(message)) return
    const content = message['content']
    if (!Array.isArray(content)) return
    const frameParent = parentToolUseId(frame)
    const toolUseResult = isObject(frame['tool_use_result']) ? frame['tool_use_result'] : undefined
    for (const block of content) {
      if (!isObject(block) || block['type'] !== 'tool_result') continue
      const toolUseId = block['tool_use_id']
      if (typeof toolUseId !== 'string') continue
      const name = this.toolNames.get(toolUseId) ?? 'tool'
      const input = this.toolInputs.get(toolUseId)
      const parentId = this.toolParents.get(toolUseId) ?? frameParent
      const startedAt = this.toolStartedAt.get(toolUseId)
      const failed = block['is_error'] === true
      const subagent = this.subagents.get(toolUseId)
      const isAsyncLaunch =
        !failed &&
        ((toolUseResult !== undefined &&
          (toolUseResult['status'] === 'async_launched' ||
            typeof toolUseResult['backgroundTaskId'] === 'string' ||
            toolUseResult['backgrounded'] === true ||
            toolUseResult['isAsync'] === true)) ||
          (subagent !== undefined && subagent.background && !subagent.done))
      if (isAsyncLaunch) {
        // 后台任务（子代理、后台 Bash 等）：tool_result 只表示「已启动/已转后台」，卡片保持 running，等 task_notification 收尾。
        this.handleAsyncLaunched(toolUseId, toolUseResult ?? {})
        continue
      }
      if (subagent !== undefined) {
        subagent.done = true
        if (subagent.reconcileTimer !== undefined) {
          clearTimeout(subagent.reconcileTimer)
          subagent.reconcileTimer = undefined
        }
      }
      const childRef = subagent?.childRef
      const status: ChatToolStatus = failed ? 'failed' : 'succeeded'
      const output = contentToText(block['content'])
      const described =
        input !== undefined && isObject(input) ? describeTool(name, input) : {}
      const durationMs = startedAt !== undefined ? elapsedMs(startedAt) : undefined
      this.emit({
        type: 'tool_call',
        id: toolUseId,
        name,
        status,
        summary:
          input !== undefined && isObject(input)
            ? summarizeToolCall(name, input)
            : summarizeToolResult(name, failed),
        // 完整输出交给 host；超过内联阈值时 host 会存 blob 并只留预览。
        ...(output.length > 0 ? { output } : {}),
        ...(described.kind !== undefined ? { kind: described.kind } : {}),
        ...(described.detail !== undefined ? { detail: described.detail } : {}),
        ...(parentId !== undefined ? { parentId } : {}),
        ...(childRef !== undefined ? { childRef } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      })
      if (!failed) {
        const diff = computeFileDiff(name, input)
        if (diff !== undefined) this.emit({ type: 'file_diff', ...diff })
      }
      this.toolNames.delete(toolUseId)
      this.toolInputs.delete(toolUseId)
      this.toolParents.delete(toolUseId)
      this.toolStartedAt.delete(toolUseId)
    }
  }

  private handleAsyncLaunched(toolUseId: string, result: Record<string, unknown>): void {
    const record = this.ensureSubagent(toolUseId)
    this.toolNames.delete(toolUseId)
    this.toolInputs.delete(toolUseId)
    this.toolParents.delete(toolUseId)
    this.toolStartedAt.delete(toolUseId)
    // 极快结束的后台任务可能已先收到通知：不再退回 running。
    if (record.done) return
    record.background = true
    const taskId =
      stringField(result, 'agentId') ??
      stringField(result, 'backgroundTaskId') ??
      stringField(result, 'taskId')
    if (taskId !== undefined) this.bindSubagent(record, taskId)
    const outputFile = stringField(result, 'outputFile') ?? stringField(result, 'output_file')
    if (outputFile !== undefined) record.outputFile = outputFile
    this.emitSubagentCall(record, 'running')
  }

  private applyTodo(input: Record<string, unknown>): void {
    const todos = input['todos']
    if (!Array.isArray(todos)) return
    const items: ChatTodoItem[] = []
    for (const raw of todos.slice(0, 200)) {
      if (!isObject(raw)) continue
      const text = stringField(raw, 'content') ?? stringField(raw, 'text')
      if (text === undefined) continue
      items.push({
        text: text.slice(0, 4_000),
        status: todoStatus(raw['status']),
      })
    }
    if (items.length > 0) this.emit({ type: 'todo', items })
  }

  private handleControlRequest(frame: Record<string, unknown>): void {
    const requestId = frame['request_id']
    const request = frame['request']
    if (typeof requestId !== 'string' || !isObject(request)) return
    if (request['subtype'] !== 'can_use_tool') return

    const tool = typeof request['tool_name'] === 'string' ? request['tool_name'] : 'unknown'
    const input = isObject(request['input']) ? request['input'] : {}
    const suggestions = Array.isArray(request['permission_suggestions'])
      ? request['permission_suggestions']
      : []
    const toolUseId = typeof request['tool_use_id'] === 'string' ? request['tool_use_id'] : undefined
    // 2.1.330 的 can_use_tool 请求字段：为 true 时连 session 规则都不能写（会写出比本次更宽
    // 的整工具允许规则），因此本次不提供「本对话都允许」。
    const suppressAlwaysAllow = request['suppress_always_allow_rule'] === true
    // TODO(P3)：default_to_no 要求默认焦点落在拒绝；当前 approval_req 协议无法表达默认焦点，
    // 先记录需求，后续协议版本再补。

    if (this.sessionAllowed.has(approvalKey(tool, input))) {
      this.writeControlResponse(requestId, {
        behavior: 'allow',
        updatedInput: input,
        ...(toolUseId !== undefined ? { toolUseID: toolUseId } : {}),
      })
      return
    }

    if (tool === 'AskUserQuestion') {
      this.handleAskUserQuestion(requestId, input, toolUseId)
      return
    }

    const pending: PendingApproval = {
      requestId,
      tool,
      input,
      suggestions,
      toolUseID: toolUseId,
      suppressAlwaysAllow,
    }
    if (tool === 'ExitPlanMode') {
      this.pendingApprovals.set(requestId, pending)
      const plan = this.buildPlanApproval(input)
      if (plan !== null) {
        this.emit({
          type: 'approval',
          nativeRef: requestId,
          kind: 'plan',
          tool,
          summary: '审阅实现计划',
          ...(plan.path !== undefined ? { target: plan.path } : {}),
          choices: ['once', 'reject'],
          plan,
        })
        return
      }
      // V4/V12：input:{} 或计划路径归属不明时，退回普通权限卡。
      this.emitApproval(pending)
      return
    }

    if (tool === 'Edit' || tool === 'Write') {
      // V4：提案需要读底稿并算哈希，异步完成；pending 先登记，取消时不会漏发。
      this.pendingApprovals.set(requestId, pending)
      void this.handleEditApproval(pending).catch(error => {
        this.emit({ type: 'error', kind: 'internal', message: this.redact(errorMessage(error)) })
      })
      return
    }

    this.pendingApprovals.set(requestId, pending)
    this.emitApproval(pending)
  }

  private emitApproval(pending: PendingApproval, proposal?: AdapterApprovalProposal): void {
    const description = describeApproval(pending.tool, pending.input)
    this.emit({
      type: 'approval',
      nativeRef: pending.requestId,
      kind: proposal !== undefined ? 'edit' : description.kind,
      tool: pending.tool,
      summary: description.summary,
      ...(description.target !== undefined ? { target: description.target } : {}),
      ...(description.command !== undefined ? { command: description.command } : {}),
      choices: pending.suppressAlwaysAllow ? ['once', 'reject'] : ['once', 'session', 'reject'],
      ...(proposal !== undefined ? { proposal } : {}),
    })
  }

  private async handleEditApproval(pending: PendingApproval): Promise<void> {
    let proposal: AdapterApprovalProposal | null = null
    try {
      proposal = await this.buildApprovalProposal(pending.tool, pending.input, false)
    } catch {
      proposal = null
    }
    // 等待读盘期间原生请求可能已被取消。
    if (!this.pendingApprovals.has(pending.requestId)) return
    this.emitApproval(pending, proposal ?? undefined)
  }

  /**
   * V4 AskUserQuestion：用问题文本作原生 key；问题文本重复或选项值含 `", "` 时无法
   * 无歧义编码，直接拒绝工具并写 notice。
   */
  private handleAskUserQuestion(
    nativeRef: string,
    input: Record<string, unknown>,
    toolUseId: string | undefined,
  ): void {
    const built = buildClaudeQuestions(input['questions'])
    if ('error' in built) {
      try {
        this.writeControlResponse(nativeRef, {
          behavior: 'deny',
          message: `问题格式无法安全编码：${built.error}`,
          ...(toolUseId !== undefined ? { toolUseID: toolUseId } : {}),
        })
      } catch {
        // 进程已退出：由 exited 路径收尾。
      }
      this.emit({
        type: 'notice',
        level: 'warn',
        code: 'question_unsupported',
        message: `问题格式无法安全编码，已拒绝工具：${built.error}`,
      })
      return
    }
    this.pendingQuestions.set(nativeRef, {
      requestId: nativeRef,
      input,
      toolUseID: toolUseId,
      questions: built.questions,
      questionTexts: built.questionTexts,
    })
    this.emit({
      type: 'question',
      nativeRef,
      ownerRef: this.sessionId ?? this.chatId ?? 'claude-session',
      questions: built.questions,
    })
  }

  /**
   * V4/V12 ExitPlanMode 计划归属校验：
   * - `input.plan` 必须是非空字符串（`input:{}` 时返回 null，退回普通权限卡）；
   * - 若带 `planFilePath`（或 `file_path`），必须位于本对话 `<configDir>/plans/` 下或与本轮写入的计划文件一致。
   */
  private buildPlanApproval(input: Record<string, unknown>): AdapterApprovalPlan | null {
    const text = stringField(input, 'plan')
    if (text === undefined || text.trim().length === 0) return null
    const rawPath = stringField(input, 'planFilePath') ?? stringField(input, 'file_path')
    if (rawPath !== undefined) {
      const underConfigPlans = isPlanFileInConfig(rawPath, this.configDir)
      const matchesTurnWrite =
        this.turnWrittenPlanPath !== undefined &&
        resolveUserPath(rawPath, this.cwd) === resolveUserPath(this.turnWrittenPlanPath, this.cwd)
      if (!underConfigPlans && !matchesTurnWrite) {
        return null
      }
    }
    const path = rawPath ?? this.turnWrittenPlanPath
    return {
      text,
      ...(path !== undefined ? { path } : {}),
      editable: true,
    }
  }

  /** 计算 Edit/Write 提案；`strict` 用于 repropose（Edit 的 old_string 必须仍匹配）。 */
  private async buildApprovalProposal(
    tool: string,
    input: Record<string, unknown>,
    strict: boolean,
  ): Promise<AdapterApprovalProposal | null> {
    if (tool !== 'Edit' && tool !== 'Write') return null
    const rawPath = stringField(input, 'file_path')
    if (rawPath === undefined) return null
    let oldText: string
    let newText: string
    if (tool === 'Edit') {
      if (typeof input['old_string'] !== 'string' || typeof input['new_string'] !== 'string') {
        return null
      }
      oldText = input['old_string']
      newText = input['new_string']
    } else {
      if (typeof input['content'] !== 'string') return null
      newText = input['content']
      oldText = ''
    }

    const resolvedPath = resolveUserPath(rawPath, this.cwd)
    let baseBytes: Buffer | undefined
    try {
      baseBytes = await readFile(resolvedPath)
    } catch (error) {
      if (!(isNodeError(error) && error.code === 'ENOENT')) return null
      baseBytes = undefined
    }
    // Edit 只能作用于已存在的文件；底稿缺失时退回普通审批。
    if (tool === 'Edit' && baseBytes === undefined) return null
    const baseText = baseBytes?.toString('utf8') ?? ''
    if (tool === 'Write') oldText = baseText
    if (strict && tool === 'Edit' && !baseText.includes(oldText)) return null

    const added = countLines(newText)
    const removed = countLines(oldText)
    const patch = buildPatch(rawPath, oldText, newText)
    return {
      path: rawPath,
      tool,
      added,
      removed,
      patch,
      preview: patch.slice(0, TOOL_DETAIL_TEXT_LIMIT),
      baseState: baseBytes !== undefined ? 'present' : 'absent',
      ...(baseBytes !== undefined ? { baseHash: sha256Hex(baseBytes) } : {}),
      // V12：Edit 有原生陈旧写保护；Write 由 host allow 前重比底稿。
      editable: true,
    }
  }

  /** V5：只从 `command_lifecycle{command_uuid}` 推进队列状态与轮次边界。 */
  private handleCommandLifecycle(frame: Record<string, unknown>): void {
    const uuid = frame['command_uuid']
    const state = frame['state']
    if (typeof uuid !== 'string' || typeof state !== 'string') return
    const record = this.deliveryRecords.get(uuid)
    if (record === undefined) return

    if (state === 'queued') {
      if (record.state !== 'queued') {
        record.state = 'queued'
        this.emitQueue()
      }
      return
    }
    if (state === 'started') {
      if (record.state !== 'delivered') {
        record.state = 'delivered'
        this.emitQueue()
      }
      if (record.turnId === undefined) {
        // 立即发送（interrupt）可能与上一轮重叠：上一轮尚未收到 result 时按中断收尾。
        if (this.activeTurn !== null) {
          this.finishTurn(this.activeTurn, 'interrupted', 'user_interrupt')
        }
        const prevUuid = this.lastMessageUuid
        this.lastMessageUuid = uuid
        this.emit({
          type: 'message_anchor',
          role: 'user',
          clientMessageId: record.clientMessageId,
          nativeSession: this.sessionId ?? this.resumeId ?? '',
          claude: {
            userUuid: uuid,
            ...(prevUuid !== undefined ? { prevUuid } : {}),
          },
        })
        const turnId = `turn-${++this.turnCounter}`
        record.turnId = turnId
        this.activeTurn = { id: turnId, commandUuid: uuid }
        this.turnWrittenPlanPath = undefined
        this.interruptRequested = false
        this.emit({ type: 'turn_started', turnId })
      }
      return
    }
    if (state === 'completed') {
      if (record.turnId !== undefined && !record.finished) {
        this.finishTurn({ id: record.turnId, commandUuid: uuid }, 'completed')
      }
      this.deliveryRecords.delete(uuid)
      this.removeDeliveryOrder(uuid)
      this.emitQueue()
      return
    }
    if (state === 'cancelled') {
      if (record.turnId !== undefined && !record.finished) {
        this.finishTurn({ id: record.turnId, commandUuid: uuid }, 'interrupted', 'user_interrupt')
      }
      record.finished = true
      if (record.state !== 'cancelled') {
        record.state = 'cancelled'
        this.emitQueue()
      }
      return
    }
    if (state === 'discarded' || state === 'refused') {
      if (record.turnId !== undefined && !record.finished) {
        this.finishTurn({ id: record.turnId, commandUuid: uuid }, 'failed')
      }
      record.finished = true
      if (record.state !== 'failed') {
        record.state = 'failed'
        this.emitQueue()
      }
    }
  }

  private finishTurn(
    turn: ActiveTurn,
    state: 'completed' | 'interrupted' | 'failed',
    reason?: 'user_interrupt',
  ): void {
    if (this.activeTurn !== null && this.activeTurn.id === turn.id) this.activeTurn = null
    if (turn.commandUuid !== undefined) {
      const record = this.deliveryRecords.get(turn.commandUuid)
      if (record !== undefined) record.finished = true
    }
    this.clearInterruptTimer()
    this.emit({
      type: 'turn_finished',
      turnId: turn.id,
      state,
      ...(reason !== undefined ? { reason } : {}),
    })
  }

  private emitQueue(): void {
    const items: ChatQueueItem[] = []
    for (const uuid of this.deliveryOrder) {
      const record = this.deliveryRecords.get(uuid)
      if (record === undefined) continue
      items.push({
        clientMessageId: record.clientMessageId.slice(0, 128),
        preview: record.preview.slice(0, QUEUE_PREVIEW_LIMIT),
        delivery: record.delivery,
        state: record.state,
        version: 1,
        actions:
          record.state === 'queued' && this.queueCancelSupported ? ['cancel'] : [],
      })
    }
    this.emit({ type: 'queue', items: items.slice(-64) })
  }

  private removeDeliveryOrder(uuid: string): void {
    const index = this.deliveryOrder.indexOf(uuid)
    if (index >= 0) this.deliveryOrder.splice(index, 1)
  }

  private findDeliveryByClientMessageId(clientMessageId: string): CommandRecord | undefined {
    for (const record of this.deliveryRecords.values()) {
      if (record.clientMessageId === clientMessageId) return record
    }
    return undefined
  }

  private handleControlResponse(response: unknown): void {
    if (!isObject(response)) return
    const requestId = response['request_id']
    if (typeof requestId !== 'string') return
    const kind = this.controlRequests.get(requestId)
    this.controlRequests.delete(requestId)
    const waiter = this.controlWaiters.get(requestId)
    if (waiter !== undefined) {
      this.controlWaiters.delete(requestId)
      clearTimeout(waiter.timer)
      waiter.resolve(
        response['subtype'] === 'error'
          ? undefined
          : isObject(response['response'])
            ? response['response']
            : {},
      )
    }
    if (response['subtype'] === 'error') {
      const error = response['error']
      const message = typeof error === 'string' ? error : stringifyTruncated(error)
      if (kind === 'initialize') {
        this.emit({
          type: 'error',
          kind: 'unsupported',
          message: this.redact(message.length > 0 ? message : '引擎不支持 initialize 控制请求'),
        })
      }
      return
    }
    const payload = isObject(response['response']) ? response['response'] : {}
    if (kind === 'initialize') {
      this.applyInitialize(payload)
      return
    }
    if (kind === 'mcp_status') {
      if (this.applyMcpStatus(payload)) this.emitCatalog()
    }
  }

  private applyInitialize(payload: Record<string, unknown>): void {
    const commands = payload['commands']
    if (Array.isArray(commands)) this.setRichCommands(commands)
    const agents = payload['agents']
    if (Array.isArray(agents)) this.mergeAgentObjects(agents)
    this.emitCatalog()
    this.requestMcpStatus()
  }

  private requestMcpStatus(): void {
    if (this.mcpStatusRequested || this.closed || this.child === null) return
    this.mcpStatusRequested = true
    try {
      this.registerControlRequest(
        'mcp_status',
        this.writeControlRequest({ subtype: 'mcp_status' }),
      )
    } catch {
      // 进程已退出：catalog 保持在 initialize 收集到的部分，不影响对话。
    }
  }

  private async fetchContextUsage(): Promise<ChatUsageState['context'] | undefined> {
    if (this.closed || this.exitedSent || this.child === null) return undefined
    let requestId: string
    try {
      requestId = this.writeControlRequest({
        subtype: 'get_context_usage',
        detail: 'summary',
      })
    } catch {
      return undefined
    }
    this.controlRequests.set(requestId, 'get_context_usage')
    const payload = await this.awaitControlResponse(requestId, this.contextUsageTimeoutMs)
    if (payload === undefined) return undefined
    this.applyModel(payload['model'])
    this.enrichSkills(payload['skills'])
    const usedTokens = nonNegativeInt(payload['totalTokens'])
    if (usedTokens === undefined) return undefined
    const limitTokens = positiveInt(payload['maxTokens'])
    return {
      usedTokens,
      ...(limitTokens !== undefined ? { limitTokens } : {}),
    }
  }

  private awaitControlResponse(
    requestId: string,
    timeoutMs: number,
  ): Promise<Record<string, unknown> | undefined> {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.controlWaiters.delete(requestId)
        resolve(undefined)
      }, timeoutMs)
      timer.unref?.()
      this.controlWaiters.set(requestId, { resolve, timer })
    })
  }

  private resolveControlWaiters(): void {
    for (const waiter of this.controlWaiters.values()) {
      clearTimeout(waiter.timer)
      waiter.resolve(undefined)
    }
    this.controlWaiters.clear()
  }

  private async handleResult(frame: Record<string, unknown>): Promise<void> {
    const isError = frame['is_error'] === true
    const rawText = typeof frame['result'] === 'string' ? frame['result'] : undefined
    const interruptedBeforeResult = this.interruptRequested
    if (isError && !interruptedBeforeResult) {
      const text = rawText ?? ''
      this.emit({
        type: 'error',
        kind: classifyError(text),
        message: this.redact(text.length > 0 ? text : '引擎执行失败'),
      })
    }
    if (rawText !== undefined && rawText.length > 0) {
      this.emit({ type: 'assistant_message', text: rawText })
    }
    this.flushThinkingBlocks()

    const turn = this.activeTurn
    const interrupted = this.interruptRequested
    // 轮末取一次上下文用量；失败/超时只降级为单轮用量，不打断本轮结束。
    const context = await this.fetchContextUsage()
    const usage = this.buildUsageState(frame, context)
    if (usage !== undefined) this.emit({ type: 'usage', ...usage })

    this.activeTurn = null
    if (turn?.commandUuid !== undefined) {
      const record = this.deliveryRecords.get(turn.commandUuid)
      if (record !== undefined) record.finished = true
    }
    this.interruptRequested = false
    this.manualCompactionPending = false
    this.clearInterruptTimer()
    if (turn === null) return
    this.emit({
      type: 'turn_finished',
      turnId: turn.id,
      state: interrupted ? 'interrupted' : isError ? 'failed' : 'completed',
      ...(interrupted ? { reason: 'user_interrupt' as const } : {}),
    })
  }

  private buildUsageState(
    frame: Record<string, unknown>,
    context: ChatUsageState['context'] | undefined,
  ): ChatUsageState | undefined {
    const rawUsage = isObject(frame['usage']) ? frame['usage'] : undefined
    let turn: ChatUsageState['turn'] | undefined
    if (rawUsage !== undefined) {
      const inputTokens = nonNegativeInt(rawUsage['input_tokens'])
      const outputTokens = nonNegativeInt(rawUsage['output_tokens'])
      const thinking = thinkingTokens(rawUsage)
      const cacheReadTokens = nonNegativeInt(rawUsage['cache_read_input_tokens'])
      const cacheWrite = cacheWriteTokens(rawUsage)
      turn = {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(thinking !== undefined ? { thinkingTokens: thinking } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
      }
      if (Object.keys(turn).length === 0) turn = undefined
    }
    const total =
      turn === undefined
        ? undefined
        : sumTokens([
            turn.inputTokens,
            turn.outputTokens,
            turn.cacheReadTokens,
            turn.cacheWriteTokens,
          ])
    const costUsd = nonNegativeNumber(frame['total_cost_usd'])
    const state: ChatUsageState = {
      ...(turn !== undefined
        ? { turn: { ...turn, ...(total !== undefined ? { totalTokens: total } : {}) } }
        : {}),
      ...(context !== undefined ? { context } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(this.currentModel !== undefined ? { model: this.currentModel } : {}),
    }
    return Object.keys(state).length > 0 ? state : undefined
  }

  // -------------------------------------------------------------------------
  // chat.v3 目录（V6/V8）
  // -------------------------------------------------------------------------

  private buildCatalog(): AdapterCatalog {
    const skills: ChatCatalogSkill[] = this.skillNames
      .map(name => {
        const command = this.commandEntries.get(name)
        const source = this.skillSources.get(name)
        return {
          name: name.slice(0, 128),
          ...(command?.description !== undefined
            ? { description: command.description.slice(0, 2_000) }
            : {}),
          ...(source !== undefined ? { source } : {}),
        }
      })
      .slice(0, 256)
    const skillNames = new Set(skills.map(skill => skill.name))
    const commands: ChatCatalogCommand[] = []
    for (const entry of this.commandEntries.values()) {
      if (this.terminalCommands.has(entry.name.toLowerCase())) continue
      commands.push({
        name: entry.name.slice(0, 128),
        ...(entry.description !== undefined
          ? { description: entry.description.slice(0, 2_000) }
          : {}),
        ...(entry.argumentHint !== undefined ? { args: entry.argumentHint.slice(0, 2_000) } : {}),
        ...(entry.builtin === true
          ? { source: 'builtin' as const }
          : skillNames.has(entry.name)
            ? { source: 'skill' as const }
            : {}),
      })
    }
    return {
      features: this.queueCancelSupported
        ? [...CLAUDE_CATALOG_FEATURES, 'queueCancel' as const]
        : [...CLAUDE_CATALOG_FEATURES],
      commands: commands.slice(0, 256),
      ...(this.currentModel !== undefined
        ? { current: { model: this.currentModel.slice(0, 200) } }
        : {}),
      agents: [...this.agentEntries.values()].slice(0, 256),
      skills,
      mcp: this.mcpServers.slice(0, 256),
    }
  }

  private emitCatalog(): void {
    const catalog = this.buildCatalog()
    const json = JSON.stringify(catalog)
    if (json === this.lastCatalogJson) return
    this.lastCatalogJson = json
    this.emit({ type: 'catalog', catalog })
  }

  private setTerminalCommands(value: unknown): void {
    const names = stringArray(value)
    if (names.length === 0) return
    this.terminalCommands.clear()
    for (const name of names) this.terminalCommands.add(name.toLowerCase())
  }

  private setRichCommands(commands: unknown[]): void {
    this.commandEntries.clear()
    for (const raw of commands) {
      if (!isObject(raw)) continue
      const name = stringField(raw, 'name')
      if (name === undefined) continue
      this.commandEntries.set(name, {
        name,
        ...(stringField(raw, 'description') !== undefined
          ? { description: stringField(raw, 'description')! }
          : {}),
        ...(stringField(raw, 'argumentHint') !== undefined
          ? { argumentHint: stringField(raw, 'argumentHint')! }
          : {}),
        ...(raw['builtin'] === true ? { builtin: true } : {}),
      })
    }
  }

  private mergeCommandNames(names: string[]): void {
    for (const name of names) {
      if (name.length === 0 || this.commandEntries.has(name)) continue
      this.commandEntries.set(name, { name })
    }
  }

  private setSkillNames(names: string[]): void {
    const next: string[] = []
    const seen = new Set<string>()
    for (const name of names) {
      if (name.length === 0 || seen.has(name)) continue
      seen.add(name)
      next.push(name)
    }
    this.skillNames = next
  }

  private mergeAgentObjects(agents: unknown[]): void {
    for (const raw of agents) {
      if (!isObject(raw)) continue
      const name = stringField(raw, 'name')
      if (name === undefined) continue
      this.agentEntries.set(name, {
        name: name.slice(0, 128),
        ...(stringField(raw, 'description') !== undefined
          ? { description: stringField(raw, 'description')!.slice(0, 2_000) }
          : {}),
      })
    }
  }

  private mergeAgentNames(names: string[]): void {
    for (const name of names) {
      if (name.length === 0 || this.agentEntries.has(name)) continue
      this.agentEntries.set(name, { name: name.slice(0, 128) })
    }
  }

  private applyModel(value: unknown): void {
    if (typeof value !== 'string' || value.length === 0 || value === '*') return
    const model = value.slice(0, 200)
    if (model === this.currentModel) return
    this.currentModel = model
    this.emit({ type: 'model_changed', model })
  }

  private enrichSkills(value: unknown): void {
    if (!isObject(value) || !Array.isArray(value['skillFrontmatter'])) return
    let changed = false
    for (const raw of value['skillFrontmatter']) {
      if (!isObject(raw)) continue
      const name = stringField(raw, 'name')
      if (name === undefined) continue
      const rawSource = stringField(raw, 'source')
      if (rawSource === undefined) continue
      const source: ChatCatalogSkill['source'] = rawSource === 'built-in' ? 'global' : 'device'
      if (this.skillSources.get(name) === source) continue
      this.skillSources.set(name, source)
      changed = true
    }
    if (changed) this.emitCatalog()
  }

  /** 返回 MCP 列表是否变化。needs-auth 不公布：映射为 failed 并说明不支持 OAuth。 */
  private applyMcpStatus(payload: Record<string, unknown>): boolean {
    const rows = payload['mcpServers']
    if (!Array.isArray(rows)) return false
    const next: ChatCatalogMcp[] = []
    for (const raw of rows) {
      if (!isObject(raw)) continue
      const name = stringField(raw, 'name')
      if (name === undefined) continue
      const rawStatus = raw['status']
      const state = mcpState(rawStatus)
      if (state === undefined) continue
      const tools = mcpToolCount(raw)
      const rawError = stringField(raw, 'error')
      const error =
        rawStatus === 'needs-auth'
          ? `不支持 OAuth 认证${rawError !== undefined ? `：${rawError}` : ''}`
          : rawError
      next.push({
        name: name.slice(0, 128),
        state,
        ...(tools !== undefined ? { tools } : {}),
        ...(error !== undefined ? { error: error.slice(0, 4_000) } : {}),
      })
    }
    const json = JSON.stringify(next)
    if (json === JSON.stringify(this.mcpServers)) return false
    this.mcpServers = next
    return true
  }

  // -------------------------------------------------------------------------
  // 写 stdio
  // -------------------------------------------------------------------------

  private readonly controlRequests = new Map<string, string>()

  private registerControlRequest(kind: string, requestId: string): void {
    this.controlRequests.set(requestId, kind)
  }

  private writeControlRequest(request: Record<string, unknown>): string {
    const requestId = randomBytes(8).toString('hex')
    this.writeJson({ type: 'control_request', request_id: requestId, request })
    return requestId
  }

  private writeControlResponse(requestId: string, response: Record<string, unknown>): void {
    this.writeJson(controlResponseFrame(requestId, response))
  }

  /**
   * 等待 stdin 写入回调的控制响应。回调报错即「确定未发出」，由调用方恢复 pending；
   * stdin 已关闭或进程已退出同样按未发出处理。
   */
  private writeControlResponseAwait(
    requestId: string,
    response: Record<string, unknown>,
  ): Promise<void> {
    return this.writeJsonAwait(controlResponseFrame(requestId, response))
  }

  private writeJson(frame: unknown): void {
    const child = this.child
    if (child === null || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error('claude adapter stdin is not writable')
    }
    child.stdin.write(`${JSON.stringify(frame)}\n`)
  }

  private writeJsonAwait(frame: unknown): Promise<void> {
    const child = this.child
    if (this.closed || child === null || child.stdin.destroyed || !child.stdin.writable) {
      return Promise.reject(new Error('claude adapter stdin is not writable'))
    }
    return new Promise<void>((resolve, reject) => {
      child.stdin.write(`${JSON.stringify(frame)}\n`, error => {
        if (error) reject(error)
        else resolve()
      })
    })
  }

  // -------------------------------------------------------------------------
  // 杂项
  // -------------------------------------------------------------------------

  private readonly onAbort = (): void => {
    void this.close()
  }

  private async loadMcpServers(runtime: EngineRuntime): Promise<Record<string, unknown> | undefined> {
    const file = join(runtime.configDir, 'mcp.json')
    let raw: string
    try {
      raw = await readFile(file, 'utf8')
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return undefined
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      this.emit({
        type: 'error',
        kind: 'internal',
        message: `MCP 配置不是合法 JSON：${file}`,
      })
      return undefined
    }
    if (!isObject(parsed) || !isObject(parsed['mcpServers'])) return undefined
    const substituted = substituteEnv(parsed['mcpServers'], runtime.env)
    return isObject(substituted) ? substituted : undefined
  }

  private emit(event: AdapterEvent): void {
    this.queue.push(event)
  }

  private redact(text: string): string {
    let value = text
    for (const secret of this.redactValues) {
      if (secret.length >= 8) value = value.split(secret).join('[REDACTED]')
    }
    return value
  }

  private clearInterruptTimer(): void {
    if (this.interruptTimer !== null) {
      clearTimeout(this.interruptTimer)
      this.interruptTimer = null
    }
  }

  private killQuietly(signal: NodeJS.Signals): void {
    try {
      this.child?.kill(signal)
    } catch {
      // 进程已退出。
    }
  }
}

// ---------------------------------------------------------------------------
// 纯函数辅助
// ---------------------------------------------------------------------------

function controlResponseFrame(
  requestId: string,
  response: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response },
  }
}

/** 把工具名与输入映射成 v3 的 kind / detail（必须符合 chatToolDetailSchema）。 */
function describeTool(name: string, input: Record<string, unknown>): ToolDetail {
  const path = stringField(input, 'file_path') ?? stringField(input, 'notebook_path')
  if (name === 'Bash') {
    const command = stringField(input, 'command')
    if (command === undefined) return { kind: 'shell' }
    const cwd = stringField(input, 'cwd')
    return {
      kind: 'shell',
      detail: {
        command: truncate(command, TOOL_DETAIL_TEXT_LIMIT),
        ...(cwd !== undefined ? { cwd } : {}),
      },
    }
  }
  if (name === 'Read') {
    return path !== undefined ? { kind: 'read', detail: { path } } : { kind: 'read' }
  }
  if (name === 'Write' || name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') {
    const kind = name === 'Write' ? 'write' : 'edit'
    if (path === undefined) return { kind }
    const diff = computeFileDiff(name, input)
    return {
      kind,
      detail: {
        path,
        ...(diff !== undefined ? { added: diff.added, removed: diff.removed } : {}),
      },
    }
  }
  if (name === 'Grep' || name === 'Glob') {
    const pattern = stringField(input, 'pattern')
    return pattern !== undefined
      ? { kind: 'search', detail: { pattern: truncate(pattern, TOOL_DETAIL_TEXT_LIMIT) } }
      : { kind: 'search' }
  }
  if (name === 'WebSearch') {
    const query = stringField(input, 'query')
    return query !== undefined
      ? { kind: 'search', detail: { pattern: truncate(query, TOOL_DETAIL_TEXT_LIMIT) } }
      : { kind: 'search' }
  }
  if (name === 'WebFetch') {
    const url = stringField(input, 'url')
    return url !== undefined
      ? { kind: 'web', detail: { url: url.slice(0, 4_096) } }
      : { kind: 'web' }
  }
  if (name === 'Task' || name === 'Agent') {
    const description = stringField(input, 'description')
    if (description === undefined) return { kind: 'task' }
    const subagentType = stringField(input, 'subagent_type') ?? stringField(input, 'subagentType')
    return {
      kind: 'task',
      detail: {
        description: truncate(description, TOOL_DETAIL_TEXT_LIMIT),
        ...(subagentType !== undefined && subagentType.length <= 128 ? { subagentType } : {}),
      },
    }
  }
  return {}
}

function parentToolUseId(frame: Record<string, unknown>): string | undefined {
  const value = frame['parent_tool_use_id']
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return undefined
  return value
}

function blockIndex(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

function elapsedMs(startedAt: number): number {
  return Math.max(0, Math.round(Date.now() - startedAt))
}

function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.trunc(value)
}

function positiveInt(value: unknown): number | undefined {
  const parsed = nonNegativeInt(value)
  return parsed !== undefined && parsed > 0 ? parsed : undefined
}

function nonNegativeNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return value
}

function sumTokens(values: Array<number | undefined>): number | undefined {
  let total = 0
  let seen = false
  for (const value of values) {
    if (value === undefined) continue
    total += value
    seen = true
  }
  return seen ? total : undefined
}

function thinkingTokens(usage: Record<string, unknown>): number | undefined {
  const details = isObject(usage['output_tokens_details']) ? usage['output_tokens_details'] : undefined
  return (
    (details !== undefined ? nonNegativeInt(details['thinking_tokens']) : undefined) ??
    nonNegativeInt(usage['thinking_tokens'])
  )
}

function cacheWriteTokens(usage: Record<string, unknown>): number | undefined {
  const direct = nonNegativeInt(usage['cache_creation_input_tokens'])
  if (direct !== undefined) return direct
  const creation = isObject(usage['cache_creation']) ? usage['cache_creation'] : undefined
  if (creation === undefined) return undefined
  return sumTokens([
    nonNegativeInt(creation['ephemeral_5m_input_tokens']),
    nonNegativeInt(creation['ephemeral_1h_input_tokens']),
  ])
}

function mcpState(value: unknown): ChatCatalogMcp['state'] | undefined {
  switch (value) {
    case 'connected':
    case 'pending':
    case 'failed':
    case 'disabled':
      return value
    case 'needs-auth':
      // 不做 OAuth：不对外公布 needs-auth，按 failed 展示并在 error 说明。
      return 'failed'
    default:
      return undefined
  }
}

function mcpToolCount(row: Record<string, unknown>): number | undefined {
  const tools = row['tools']
  if (Array.isArray(tools)) return tools.length
  return nonNegativeInt(row['toolCount'])
}

function todoStatus(value: unknown): ChatTodoItem['status'] {
  switch (value) {
    case 'in_progress':
      return 'in_progress'
    case 'completed':
      return 'completed'
    case 'cancelled':
    case 'canceled':
      return 'cancelled'
    default:
      return 'pending'
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : []
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** V5：命令按 `/name args` 发送；mention 以 `@path[#Lx-y]` 追加到文本。 */
function buildSendText(payload: SendPayload): string {
  let text = payload.text
  if (payload.command !== undefined) {
    const args = payload.command.args
    text = `/${payload.command.name}${args !== undefined && args.length > 0 ? ` ${args}` : ''}`
  }
  const mentions = payload.mentions ?? []
  if (mentions.length > 0) {
    const tokens = mentions.map(formatMention).join(' ')
    text = text.length > 0 ? `${text}\n\n${tokens}` : tokens
  }
  return text
}

function formatMention(mention: NonNullable<SendPayload['mentions']>[number]): string {
  if (mention.startLine === undefined) return `@${mention.path}`
  const end =
    mention.endLine !== undefined && mention.endLine !== mention.startLine
      ? `-${mention.endLine}`
      : ''
  return `@${mention.path}#L${mention.startLine}${end}`
}

function previewText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, QUEUE_PREVIEW_LIMIT)
}

function resolveUserPath(path: string, cwd: string): string {
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return isAbsolute(path) ? path : resolve(cwd, path)
}

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

type BuiltQuestions = { questions: ChatQuestion[]; questionTexts: string[] } | { error: string }

/**
 * AskUserQuestion.input.questions → 协议 ChatQuestion。
 * 原生以问题文本为 key，因此文本必须唯一，且任何选项值都不能包含 `", "`（多选拼接分隔符）。
 */
function buildClaudeQuestions(value: unknown): BuiltQuestions {
  if (!Array.isArray(value) || value.length === 0) return { error: '缺少 questions' }
  if (value.length > 4) return { error: '问题数量超过 4 个' }
  const questions: ChatQuestion[] = []
  const questionTexts: string[] = []
  const seen = new Set<string>()
  for (const raw of value) {
    if (!isObject(raw)) return { error: '问题不是对象' }
    const text = raw['question']
    if (typeof text !== 'string' || text.length === 0) return { error: '问题文本为空' }
    if (text.length > QUESTION_TEXT_LIMIT) return { error: '问题文本过长' }
    if (seen.has(text)) return { error: `问题文本重复：${text}` }
    seen.add(text)

    const optionsRaw = raw['options']
    if (optionsRaw !== undefined && !Array.isArray(optionsRaw)) return { error: 'options 不是数组' }
    const options = optionsRaw ?? []
    if (options.length > 8) return { error: '选项数量超过 8 个' }
    const builtOptions: ChatQuestion['options'] = []
    for (const option of options) {
      if (!isObject(option)) return { error: '选项不是对象' }
      const label = option['label']
      if (typeof label !== 'string' || label.length === 0) return { error: '选项缺少 label' }
      if (label.length > QUESTION_TEXT_LIMIT) return { error: '选项 label 过长' }
      if (label.includes(', ')) return { error: `选项值含 ", "：${label}` }
      const description = option['description']
      builtOptions.push({
        value: label,
        label,
        ...(typeof description === 'string' && description.length > 0
          ? { description: description.slice(0, QUESTION_TEXT_LIMIT) }
          : {}),
      })
    }
    const header = raw['header']
    if (builtOptions.length === 0) return { error: '问题缺少选项' }
    questions.push({
      key: text,
      ...(typeof header === 'string' && header.length > 0 ? { header: header.slice(0, 200) } : {}),
      question: text,
      multiSelect: raw['multiSelect'] === true,
      allowOther: false,
      required: true,
      options: builtOptions,
    })
    questionTexts.push(text)
  }
  return { questions, questionTexts }
}

function buildArgs(options: EngineStartOptions, runtime: EngineRuntime): string[] {
  const args = [
    '--print',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-prompt-tool',
    'stdio',
    '--permission-mode',
    options.mode,
    // 允许运行中切到 bypassPermissions；真正生效仍取决于 permission-mode。
    '--allow-dangerously-skip-permissions',
    // MCP 只来自 initialize，忽略其他来源，避免配置叠加。
    '--strict-mcp-config',
    // 等 initialize 应用 mcpServers 后再开始首轮，否则首个 turn 可能没有 MCP 工具。
    '--await-initialize',
  ]
  if (runtime.model !== undefined) args.push('--model', runtime.model)
  if (options.forkFrom !== undefined) {
    args.push('--resume', options.forkFrom.resumeId, '--fork-session')
    if (options.forkFrom.prevUuid !== undefined && options.forkFrom.prevUuid.length > 0) {
      args.push('--resume-session-at', options.forkFrom.prevUuid)
    }
  } else if (options.resumeId !== undefined) {
    args.push('--resume', options.resumeId)
  }
  return args
}

function isPlanFileInConfig(filePath: string, configDir: string): boolean {
  if (configDir.length === 0) return false
  const plansDir = resolve(configDir, 'plans')
  const resolved = isAbsolute(filePath) ? resolve(filePath) : resolve(configDir, filePath)
  return resolved.startsWith(`${plansDir}/`)
}

async function readImageBlocks(attachments: ChatAttachment[]): Promise<unknown[]> {
  const blocks: unknown[] = []
  for (const attachment of attachments) {
    if (attachment.kind !== 'image' || attachment.mimeType === undefined) continue
    const data = await readFile(attachment.path)
    blocks.push({
      type: 'image',
      source: { type: 'base64', media_type: attachment.mimeType, data: data.toString('base64') },
    })
  }
  return blocks
}

function composeUserText(text: string, allAttachments: ChatAttachment[]): string {
  const attachments = allAttachments.filter(attachment => attachment.kind !== 'image')
  if (attachments.length === 0) return text
  const blocks = attachments.map(attachment => {
    const label = attachment.kind === 'selection' ? '选区' : '文件'
    const lines = formatLineRange(attachment)
    const header = `[附加${label}：${attachment.path}${lines}]`
    if (attachment.text === undefined || attachment.text.length === 0) return header
    return `${header}\n\`\`\`\n${attachment.text}\n\`\`\``
  })
  return `${blocks.join('\n\n')}\n\n${text}`
}

function formatLineRange(attachment: ChatAttachment): string {
  const { startLine, endLine } = attachment
  if (startLine === undefined) return ''
  if (endLine !== undefined && endLine !== startLine) return `（第 ${startLine}-${endLine} 行）`
  return `（第 ${startLine} 行）`
}

function summarizeToolCall(name: string, input: Record<string, unknown>): string {
  const path = stringField(input, 'file_path') ?? stringField(input, 'notebook_path')
  if (name === 'Bash') {
    const command = stringField(input, 'command')
    return truncate(command !== undefined ? `运行命令 ${command}` : '运行命令', 200)
  }
  if (name === 'Write') return path !== undefined ? `写入文件 ${path}` : '写入文件'
  if (name === 'Edit' || name === 'MultiEdit') {
    return path !== undefined ? `修改文件 ${path}` : '修改文件'
  }
  if (name === 'Read') return path !== undefined ? `读取文件 ${path}` : '读取文件'
  if (name === 'Grep' || name === 'Glob') {
    const pattern = stringField(input, 'pattern')
    return truncate(pattern !== undefined ? `搜索 ${pattern}` : '搜索文件', 200)
  }
  if (name === 'Task' || name === 'Agent') {
    const description = stringField(input, 'description')
    return truncate(description !== undefined ? `委派子任务 ${description}` : '委派子任务', 200)
  }
  if (name.startsWith('mcp__')) return `调用 MCP 工具 ${name}`
  return `调用工具 ${name}`
}

function summarizeToolResult(name: string, failed: boolean): string {
  if (failed) return `工具 ${name} 执行失败`
  return `工具 ${name} 执行完成`
}

/** 读取后台任务 output_file 尾部（有界 ≤64 KiB），失败或空文件返回 undefined。 */
function readTaskOutputTail(filePath: string): string | undefined {
  if (filePath.length === 0) return undefined
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const size = fstatSync(fd).size
    if (size <= 0) return undefined
    const readLen = Math.min(size, TASK_OUTPUT_TAIL_BYTES)
    const offset = Math.max(0, size - readLen)
    const buf = Buffer.allocUnsafe(readLen)
    const bytes = readSync(fd, buf, 0, readLen, offset)
    if (bytes <= 0) return undefined
    const text = buf.subarray(0, bytes).toString('utf8').trimEnd()
    return text.length > 0 ? text : undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // ignore close error
      }
    }
  }
}

/** 在 `<configDir>/projects/*\/<sessionId>/subagents/` 下找子代理转录；调用方已校验两段 id。 */
async function locateSubagentTranscript(
  configDir: string,
  sessionId: string,
  agentId: string,
): Promise<string | undefined> {
  const projectsDir = join(configDir, 'projects')
  let entries: Array<{ name: string; isDirectory(): boolean }>
  try {
    entries = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = join(projectsDir, entry.name, sessionId, 'subagents', `agent-${agentId}.jsonl`)
    try {
      if ((await stat(candidate)).isFile()) return candidate
    } catch {
      // 不在这个项目目录下。
    }
  }
  return undefined
}

/**
 * 逐行解析子代理转录为纯文本消息：只看 user/assistant 行；user 字符串内容（首条即 prompt）
 * 或文本块成为用户消息，只有 tool_result 的行跳过；assistant 按 message.id 合并多行，
 * 保留文本、tool_use 渲染为一行摘要、丢弃 thinking。
 */
async function readSubagentTranscript(file: string): Promise<ChatMessage[]> {
  const entries: TranscriptEntry[] = []
  const byMessageId = new Map<string, TranscriptEntry>()
  const lines = createInterface({
    input: createReadStream(file, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  })
  for await (const line of lines) {
    // api-request 等大行不含这些标记，先粗筛再 JSON.parse。
    if (!line.includes('"user"') && !line.includes('"assistant"')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!isObject(parsed) || parsed['isMeta'] === true) continue
    const type = parsed['type']
    if (type !== 'user' && type !== 'assistant') continue
    const message = parsed['message']
    if (!isObject(message)) continue
    const at = transcriptTimestamp(parsed['timestamp'])
    const uuid = stringField(parsed, 'uuid')
    const fallbackId = `line-${entries.length}`
    const id = uuid !== undefined && uuid.length <= 128 ? uuid : fallbackId
    if (type === 'user') {
      const text = transcriptUserText(message['content'])
      if (text === undefined) continue
      entries.push({ id, role: 'user', parts: [text], at })
      continue
    }
    const parts = transcriptAssistantParts(message['content'])
    const messageId = stringField(message, 'id')
    const existing = messageId !== undefined ? byMessageId.get(messageId) : undefined
    if (existing !== undefined) {
      existing.parts.push(...parts)
      continue
    }
    const entry: TranscriptEntry = { id, role: 'assistant', parts, at }
    entries.push(entry)
    if (messageId !== undefined) byMessageId.set(messageId, entry)
  }
  const messages: ChatMessage[] = []
  for (const entry of entries) {
    if (entry.parts.length === 0) continue
    messages.push({
      id: entry.id,
      role: entry.role,
      text: entry.parts.join('\n\n').slice(0, MAX_CHAT_TEXT_CHARS),
      at: entry.at,
    })
  }
  return messages
}

function transcriptUserText(content: unknown): string | undefined {
  if (typeof content === 'string') return content.length > 0 ? content : undefined
  if (!Array.isArray(content)) return undefined
  const texts: string[] = []
  for (const block of content) {
    if (isObject(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
      if (block['text'].length > 0) texts.push(block['text'])
    }
  }
  return texts.length > 0 ? texts.join('\n\n') : undefined
}

function transcriptAssistantParts(content: unknown): string[] {
  if (typeof content === 'string') return content.length > 0 ? [content] : []
  if (!Array.isArray(content)) return []
  const parts: string[] = []
  for (const block of content) {
    if (!isObject(block)) continue
    if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text'].length > 0) {
      parts.push(block['text'])
    } else if (block['type'] === 'tool_use' && typeof block['name'] === 'string') {
      const input = isObject(block['input']) ? block['input'] : {}
      parts.push(`[${block['name']}] ${summarizeToolCall(block['name'], input)}`)
    }
  }
  return parts
}

function transcriptTimestamp(value: unknown): string {
  if (typeof value === 'string') {
    const ms = Date.parse(value)
    if (!Number.isNaN(ms)) return new Date(ms).toISOString()
  }
  return new Date().toISOString()
}

function computeFileDiff(
  name: string,
  input: unknown,
): { path: string; added: number; removed: number; patch?: string } | undefined {
  if (!isObject(input)) return undefined
  if (name !== 'Edit' && name !== 'MultiEdit' && name !== 'Write') return undefined
  const path = stringField(input, 'file_path')
  if (path === undefined) return undefined

  let oldText = ''
  let newText = ''
  if (typeof input['old_string'] === 'string' && typeof input['new_string'] === 'string') {
    oldText = input['old_string']
    newText = input['new_string']
  } else if (Array.isArray(input['edits'])) {
    const olds: string[] = []
    const news: string[] = []
    for (const edit of input['edits']) {
      if (!isObject(edit)) continue
      if (typeof edit['old_string'] === 'string') olds.push(edit['old_string'])
      if (typeof edit['new_string'] === 'string') news.push(edit['new_string'])
    }
    oldText = olds.join('\n')
    newText = news.join('\n')
  } else if (typeof input['content'] === 'string') {
    newText = input['content']
  } else {
    return undefined
  }

  const added = countLines(newText)
  const removed = countLines(oldText)
  if (added === 0 && removed === 0) return undefined
  return {
    path,
    added,
    removed,
    patch: truncate(buildPatch(path, oldText, newText), 4_000),
  }
}

function buildPatch(path: string, oldText: string, newText: string): string {
  const lines = [`--- a/${path}`, `+++ b/${path}`, '@@']
  for (const line of splitLines(oldText)) lines.push(`-${line}`)
  for (const line of splitLines(newText)) lines.push(`+${line}`)
  return lines.join('\n')
}

function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function countLines(text: string): number {
  return splitLines(text).length
}

function describeApproval(tool: string, input: Record<string, unknown>): ApprovalDescription {
  if (tool === 'Bash') {
    const command = stringField(input, 'command')
    return {
      kind: 'command',
      summary: truncate(command !== undefined ? `运行命令 ${command}` : '运行命令', 500),
      ...(command !== undefined ? { command: truncate(command, 4_000) } : {}),
    }
  }
  const path = stringField(input, 'file_path') ?? stringField(input, 'notebook_path')
  if (tool === 'Write' || tool === 'Edit' || tool === 'MultiEdit' || tool === 'NotebookEdit') {
    return {
      kind: 'file',
      summary: truncate(path !== undefined ? `修改文件 ${path}` : '修改文件', 500),
      ...(path !== undefined ? { target: path } : {}),
    }
  }
  if (tool.startsWith('mcp__')) {
    return { kind: 'tool', summary: truncate(`调用 MCP 工具 ${tool}`, 500) }
  }
  return { kind: 'tool', summary: truncate(`调用工具 ${tool}`, 500) }
}

function approvalKey(tool: string, input: Record<string, unknown>): string {
  const target =
    stringField(input, 'command') ??
    stringField(input, 'file_path') ??
    stringField(input, 'url') ??
    ''
  return `${tool}\u0000${target}`
}

function classifyError(text: string): 'auth' | 'network' | 'engine' {
  if (
    /(authentication|authorization|unauthorized|forbidden|invalid[ _-]?(api[ _-]?)?(key|token)|api[ _-]?key|401|403|billing|credit|permission denied)/i.test(
      text,
    )
  ) {
    return 'auth'
  }
  if (/(network|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|fetch failed|socket|timed? ?out|DNS)/i.test(text)) {
    return 'network'
  }
  return 'engine'
}

function collectRedactValues(env: Record<string, string>): string[] {
  return Object.values(env)
    .filter(value => typeof value === 'string' && value.length >= 8)
    .sort((a, b) => b.length - a.length)
}

function substituteEnv(value: unknown, env: Record<string, string>): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][0-9A-Za-z_]*)\}/g, (whole, name: string) => {
      const replacement = env[name]
      return replacement !== undefined ? replacement : whole
    })
  }
  if (Array.isArray(value)) return value.map(item => substituteEnv(item, env))
  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, substituteEnv(item, env)]),
    )
  }
  return value
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(block => {
        if (typeof block === 'string') return block
        if (isObject(block) && typeof block['text'] === 'string') return block['text']
        return ''
      })
      .filter(text => text.length > 0)
      .join('\n')
  }
  return isObject(content) ? stringifyFull(content) : ''
}

/** 完整序列化（不截断）；超长时由 host 存 blob。 */
function stringifyFull(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function stringifyTruncated(value: unknown): string {
  let text: string
  try {
    text = JSON.stringify(value, null, 2)
  } catch {
    text = String(value)
  }
  return truncate(text, 4_000)
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}\n…` : text
}

function stringField(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise<boolean>(resolve => {
    const onExit = (): void => {
      clearTimeout(timer)
      resolve(true)
    }
    const timer = setTimeout(() => {
      child.off('close', onExit)
      resolve(false)
    }, timeoutMs)
    child.once('close', onExit)
  })
}
