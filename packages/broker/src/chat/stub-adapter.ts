import type {
  ChatApprovalDecision,
  ChatCatalogMcp,
  ChatEngine,
  ChatMessage,
  ChatMode,
  ChatQueueItem,
  ChatRevertState,
  ChatRewindFilesResponse,
} from '@starhive/protocol'

import { AsyncQueue } from './async-queue.js'
import type {
  AdapterApprovalProposal,
  AdapterCatalog,
  AdapterEvent,
  AdapterQuestionAnswer,
  EngineAdapter,
  EngineStartOptions,
  QueueEditRequest,
  SendPayload,
  SetModelRequest,
} from './contracts.js'

interface StubTurn {
  id: string
  text: string
  nativeRef: string
  approved: boolean
}

/**
 * W2 的确定性 stub 引擎：真实三引擎 adapter 在 W3 实现。
 *
 * 行为脚本（按 send 文本决定）：
 * 1. 每轮先流式输出 `收到：<text>`（分块 text_delta）与一条 reasoning_delta；
 * 2. 发一个工具调用（running）与文件 diff；
 * 3. 请求一次审批（once/session/reject），等 `answer` 后补 tool_call 结果、
 *    assistant_message 与 turn_finished；
 * 4. 文本含 `exit` 时在流式输出后直接发 `exited`；
 * 5. chat.v3 第二批：文本含 `question` 时发问题卡；含 `edit` 时发编辑提案；
 *    command / shell / delivery 输入走确定性短路径，供 host/manager 端到端测试。
 *
 * 中断会把当前审批记为 approval_cancelled 并结束本轮（interrupted）。
 */
export class StubEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private mode: ChatMode = 'default'
  private resumeId: string | undefined
  private turnCounter = 0
  private msgCounter = 0
  private lastMessageUuid: string | undefined
  private revertVersion = 0
  private stagedRevert: ChatRevertState = { staged: false, version: 0 }
  private mcpServers: ChatCatalogMcp[] = [
    { name: 'stub-mcp', state: 'connected', tools: 2 },
  ]
  private turn: StubTurn | null = null
  private closed = false
  private lastProposal: AdapterApprovalProposal | null = null
  private queueItems: ChatQueueItem[] = []

  /** 测试断言用：适配器收到的第二批/第三批操作。 */
  readonly received: {
    setModel: SetModelRequest[]
    queueEdit: QueueEditRequest[]
    answers: Array<{ nativeRef: string; response: AdapterQuestionAnswer }>
    send: SendPayload[]
    fork: Array<{
      nativeSession: string
      userUuid?: string
      prevUuid?: string
      messageId?: string
      familyDir?: string
    }>
    rewindFiles: Array<{ userUuid: string }>
    revert: Array<{ op: 'stage' | 'clear' | 'commit'; messageId?: string }>
    compact: number
  } = {
    setModel: [],
    queueEdit: [],
    answers: [],
    send: [],
    fork: [],
    rewindFiles: [],
    revert: [],
    compact: 0,
  }

  constructor(engine: ChatEngine) {
    this.engine = engine
  }

  async start(options: EngineStartOptions): Promise<void> {
    this.mode = options.mode
    this.resumeId = options.resumeId ?? `stub-${options.chatId}`
    this.queue.push({ type: 'engine_session', resumeId: this.resumeId })
  }

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  /** 测试辅助：向事件流注入一条 adapter 事件。 */
  emit(event: AdapterEvent): void {
    this.queue.push(event)
  }

  prepareUserAnchor(payload: SendPayload) {
    const nativeSession = this.resumeId ?? ''
    if (this.engine === 'claude') {
      const userUuid = payload.clientMessageId ?? `stub-u-${++this.msgCounter}`
      const prevUuid = this.lastMessageUuid
      this.lastMessageUuid = userUuid
      return {
        nativeSession,
        claude: {
          userUuid,
          ...(prevUuid !== undefined ? { prevUuid } : {}),
        },
      }
    }
    if (this.engine === 'opencode') {
      const messageId = `stub-oc-${++this.msgCounter}`
      return {
        nativeSession,
        opencode: { messageId },
      }
    }
    return undefined
  }

  async send(payload: SendPayload): Promise<void> {
    if (this.closed) throw new Error('stub adapter is closed')
    if (this.turn !== null && payload.delivery === undefined) {
      throw new Error('stub adapter already has an active turn')
    }
    this.received.send.push(payload)

    const text = payload.text
    const attachments = payload.attachments ?? []

    if (payload.command !== undefined) {
      const id = `turn-${++this.turnCounter}`
      this.queue.push({ type: 'turn_started', turnId: id })
      this.queue.push({
        type: 'assistant_message',
        text: `执行命令 /${payload.command.name}${payload.command.args !== undefined ? ` ${payload.command.args}` : ''}`,
      })
      this.queue.push({ type: 'turn_finished', turnId: id, state: 'completed' })
      return
    }
    if (payload.shell !== undefined) {
      const id = `turn-${++this.turnCounter}`
      this.queue.push({ type: 'turn_started', turnId: id })
      this.queue.push({ type: 'assistant_message', text: `执行 shell：${payload.shell.command}` })
      this.queue.push({ type: 'turn_finished', turnId: id, state: 'completed' })
      return
    }
    if (payload.delivery !== undefined) {
      // 排队/插话：发一条排队项，供 host 维护 snapshot.queue 与 queueEdit 测试。
      const clientMessageId = payload.clientMessageId ?? `q-${++this.turnCounter}`
      const item: ChatQueueItem = {
        clientMessageId,
        preview: text.slice(0, 500),
        delivery: payload.delivery,
        state: 'queued',
        version: 1,
        actions:
          this.engine === 'opencode' ? ['cancel', 'steer', 'replace'] : ['cancel', 'steer'],
      }
      this.queueItems = this.turn !== null ? [...this.queueItems, item] : [item]
      this.queue.push({ type: 'queue', items: this.queueItems })
      return
    }

    const id = `turn-${++this.turnCounter}`
    const nativeRef = `native-${id}`
    this.queue.push({ type: 'turn_started', turnId: id })

    if (/(^|\s)plan(\s|$)/i.test(text)) {
      this.queue.push({
        type: 'approval',
        nativeRef,
        kind: 'plan',
        tool: 'ExitPlanMode',
        summary: '审阅实现计划',
        target: '.claude/plans/stub-plan.md',
        choices: ['once', 'reject'],
        plan: {
          text: '# 实现计划\n\n1. 编写模块\n2. 补充单测\n',
          path: '.claude/plans/stub-plan.md',
          editable: true,
        },
      })
      this.turn = { id, text, nativeRef, approved: false }
      return
    }

    if (/(^|\s)question(\s|$)/i.test(text)) {
      this.queue.push({
        type: 'question',
        nativeRef,
        ownerRef: `owner-${this.engine}`,
        questions: [
          {
            key: 'q1',
            header: '选择',
            question: '请选择',
            multiSelect: false,
            allowOther: false,
            required: true,
            options: [
              { value: 'a', label: 'A' },
              { value: 'b', label: 'B' },
            ],
          },
          {
            key: 'q2',
            header: '补充',
            question: '补充说明（可选）',
            multiSelect: false,
            allowOther: true,
            required: false,
            options: [],
          },
        ],
      })
      this.turn = { id, text, nativeRef, approved: false }
      return
    }
    if (/(^|\s)edit(\s|$)/i.test(text)) {
      const proposal: AdapterApprovalProposal = {
        path: 'stub-edit.txt',
        tool: 'Edit',
        added: 1,
        removed: 0,
        patch: '+new line\n',
        preview: '+new line',
        baseState: 'absent',
        editable: true,
      }
      this.lastProposal = proposal
      this.queue.push({
        type: 'approval',
        nativeRef,
        kind: 'edit',
        tool: 'Edit',
        summary: '修改文件 stub-edit.txt',
        target: proposal.path,
        choices: ['once', 'reject'],
        proposal,
      })
      this.turn = { id, text, nativeRef, approved: false }
      return
    }

    this.queue.push({ type: 'reasoning_delta', text: `模式 ${this.mode}：分析请求。` })
    const reply = `收到：${text}`
    for (const chunk of chunkText(reply)) {
      this.queue.push({ type: 'text_delta', text: chunk })
    }
    if (attachments.length > 0) {
      this.queue.push({
        type: 'tool_call',
        id: `attach-${id}`,
        name: 'read_files',
        status: 'succeeded',
        summary: `读取 ${attachments.length} 个附件`,
        input: attachments.map(item => item.path).join('\n'),
      })
    }

    if (/(^|\s)exit(\s|$)/i.test(text)) {
      this.queue.push({ type: 'exited', code: 0 })
      return
    }

    this.queue.push({
      type: 'tool_call',
      id: `tool-${id}`,
      name: 'bash',
      status: 'running',
      summary: `运行命令 echo ${text}`,
      input: JSON.stringify({ command: `echo ${text}` }),
    })
    this.queue.push({
      type: 'file_diff',
      path: 'stub-output.txt',
      added: 2,
      removed: 0,
      patch: '+hello\n+world\n',
    })
    this.queue.push({
      type: 'approval',
      nativeRef,
      kind: 'command',
      tool: 'bash',
      summary: `运行命令 echo ${text}`,
      command: `pnpm run stub-${text}`,
      choices: ['once', 'session', 'reject'],
    })
    this.turn = { id, text, nativeRef, approved: false }
  }

  async interrupt(): Promise<void> {
    const turn = this.turn
    if (turn === null) return
    this.queue.push({ type: 'approval_cancelled', nativeRef: turn.nativeRef })
    this.queue.push({ type: 'question_cancelled', nativeRef: turn.nativeRef })
    this.queue.push({
      type: 'turn_finished',
      turnId: turn.id,
      state: 'interrupted',
      reason: 'user_interrupt',
    })
    this.turn = null
  }

  async setMode(mode: ChatMode): Promise<void> {
    this.mode = mode
  }

  /**
   * stub 的 catalog：覆盖 denylist 与终端专属命令过滤、状态类与第二批能力。
   * 真实引擎 adapter 由各自车道实现同名可选方法。
   */
  async catalog(): Promise<AdapterCatalog> {
    return {
      features: [
        'usage',
        'todo',
        'compaction',
        'toolOutput',
        'reasoningEnd',
        'subagents',
        'mcpStatus',
        'skills',
        'question',
        'proposalReview',
        'proposalEdit',
        'planReview',
        'queue',
        'queueCancel',
        'steer',
        'interrupt',
        'setModel',
        'commands',
        'shell',
        'mentions',
        'fork',
        'rewindFiles',
        'revert',
        'compact',
        'export',
        'mcpControl',
        'childHistory',
      ],
      commands: [
        { name: 'help', description: '显示可用命令', source: 'builtin' },
        { name: 'review', description: '评审当前改动', source: 'builtin' },
        { name: 'login', description: '登录账号', source: 'builtin' },
        { name: 'vim', description: '打开终端编辑器', source: 'client' },
      ],
      agents: [],
      skills: [],
      mcp: [...this.mcpServers],
    }
  }

  async answer(
    nativeRef: string,
    decision: ChatApprovalDecision,
    extra?: { editedText?: string; message?: string },
  ): Promise<void> {
    const turn = this.turn
    if (turn === null || turn.nativeRef !== nativeRef) {
      throw new Error(`stub adapter has no pending approval ${nativeRef}`)
    }
    this.turn = null
    this.lastMessageUuid = `stub-a-${++this.msgCounter}`
    const rejected = decision === 'reject'
    this.queue.push({
      type: 'tool_call',
      id: `tool-${turn.id}`,
      name: 'bash',
      status: rejected ? 'failed' : 'succeeded',
      summary: rejected ? '已拒绝命令' : `命令完成：echo ${turn.text}`,
      output: rejected ? undefined : (extra?.editedText ?? turn.text),
    })
    this.queue.push({
      type: 'assistant_message',
      text: rejected
        ? `已拒绝该操作。${extra?.message ?? ''}`.trim()
        : `已完成：${extra?.editedText ?? turn.text}`,
    })
    this.queue.push({
      type: 'turn_finished',
      turnId: turn.id,
      state: rejected ? 'failed' : 'completed',
      ...(rejected ? { reason: 'rejected' as const } : {}),
    })
    if (!rejected) {
      const pending = this.queueItems.filter(item => item.state === 'queued')
      for (const next of pending) {
        this.queue.push({
          type: 'user_message_delivered',
          clientMessageId: next.clientMessageId,
        })
        this.queueItems = this.queueItems.map(item =>
          item.clientMessageId === next.clientMessageId
            ? { ...item, state: 'delivered', version: item.version + 1, actions: [] }
            : item,
        )
        this.queue.push({ type: 'queue', items: this.queueItems })
        const nextTurnId = `turn-${++this.turnCounter}`
        this.queue.push({ type: 'turn_started', turnId: nextTurnId })
        this.queue.push({ type: 'assistant_message', text: `已完成排队：${next.preview}` })
        this.queue.push({ type: 'turn_finished', turnId: nextTurnId, state: 'completed' })
      }
    }
  }

  async answerQuestion(nativeRef: string, response: AdapterQuestionAnswer): Promise<void> {
    this.received.answers.push({ nativeRef, response })
    this.turn = null
    this.lastMessageUuid = `stub-a-${++this.msgCounter}`
    this.queue.push({
      type: 'assistant_message',
      text:
        response.status === 'answered'
          ? `已回答问题：${Object.values(response.answers ?? {}).flat().join(', ')}`
          : '已取消问题',
    })
  }

  async setModel(req: SetModelRequest): Promise<void> {
    this.received.setModel.push(req)
  }

  async queueEdit(req: QueueEditRequest): Promise<void> {
    this.received.queueEdit.push(req)
    this.queueItems = this.queueItems.map(item => {
      if (item.clientMessageId !== req.clientMessageId) return item
      if (req.op === 'cancel') return { ...item, state: 'cancelled', version: item.version + 1 }
      if (req.op === 'steer') return { ...item, delivery: 'steer', version: item.version + 1 }
      return {
        ...item,
        preview: (req.text ?? item.preview).slice(0, 500),
        version: item.version + 1,
      }
    })
    this.queue.push({ type: 'queue', items: this.queueItems })
  }

  /** 底稿变化后重新提案：返回同一提案（新 requestId/proposalId 由 host 分配）。 */
  async repropose(): Promise<AdapterApprovalProposal | null> {
    return this.lastProposal
  }

  async fork(req: {
    nativeSession: string
    userUuid?: string
    prevUuid?: string
    messageId?: string
    familyDir?: string
  }): Promise<{
    resumeId: string
    forkFrom?: { resumeId: string; prevUuid?: string; messageId?: string }
  }> {
    this.received.fork.push(req)
    const resumeId = `${req.nativeSession}-fork-${this.received.fork.length}`
    return {
      resumeId,
      forkFrom: {
        resumeId: req.nativeSession,
        ...(req.prevUuid !== undefined ? { prevUuid: req.prevUuid } : {}),
        ...(req.messageId !== undefined ? { messageId: req.messageId } : {}),
      },
    }
  }

  async rewindFiles(req: { userUuid: string }): Promise<ChatRewindFilesResponse> {
    this.received.rewindFiles.push(req)
    return {
      status: 'ok',
      filesChanged: ['stub-output.txt'],
    }
  }

  async revert(req: { op: 'stage' | 'clear' | 'commit'; messageId?: string }): Promise<ChatRevertState> {
    this.received.revert.push(req)
    if (req.op === 'stage') {
      this.revertVersion += 1
      this.stagedRevert = {
        staged: true,
        version: this.revertVersion,
        ...(req.messageId !== undefined ? { messageId: req.messageId } : {}),
        files: ['stub-output.txt'],
      }
      return this.stagedRevert
    }
    this.stagedRevert = {
      staged: false,
      version: this.revertVersion,
    }
    return this.stagedRevert
  }

  async compact(): Promise<void> {
    this.received.compact += 1
    this.queue.push({ type: 'compaction', phase: 'started', trigger: 'manual', preTokens: 1200 })
    this.queue.push({ type: 'compaction', phase: 'completed', trigger: 'manual', preTokens: 1200 })
  }

  async mcp(req: {
    op: 'status' | 'toggle' | 'reconnect'
    name?: string
    enabled?: boolean
  }): Promise<ChatCatalogMcp[]> {
    if (req.op === 'toggle' && req.name !== undefined) {
      this.mcpServers = this.mcpServers.map(server =>
        server.name === req.name
          ? { ...server, state: req.enabled === false ? 'disabled' : 'connected' }
          : server,
      )
    } else if (req.op === 'reconnect' && req.name !== undefined) {
      this.mcpServers = this.mcpServers.map(server =>
        server.name === req.name ? { ...server, state: 'connected' } : server,
      )
    }
    return [...this.mcpServers]
  }

  async childHistory(req: {
    childRef: string
    cursor?: string
  }): Promise<{ messages: ChatMessage[]; nextCursor?: string }> {
    return {
      messages: [
        {
          id: `${req.childRef}-m1`,
          role: 'user',
          text: `子会话 ${req.childRef} 任务`,
          at: new Date().toISOString(),
        },
        {
          id: `${req.childRef}-m2`,
          role: 'assistant',
          text: `子会话 ${req.childRef} 完成`,
          at: new Date().toISOString(),
        },
      ],
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.turn = null
    this.queue.close()
  }
}

/** 让 stub 的流式输出可预测：按固定 3 字符切块。 */
function chunkText(text: string): string[] {
  const chunks: string[] = []
  for (let index = 0; index < text.length; index += 3) {
    chunks.push(text.slice(index, index + 3))
  }
  return chunks.length > 0 ? chunks : ['​']
}

export function createStubAdapter(engine: ChatEngine): EngineAdapter {
  return new StubEngineAdapter(engine)
}
