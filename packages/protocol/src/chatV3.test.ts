import { describe, expect, it } from 'vitest'

import {
  BROKER_FEATURES,
  CHAT_ENVELOPE_RESERVE,
  CHAT_FRAME_BUDGET_BYTES,
  CHAT_COMMAND_DENYLIST,
  MAX_APPROVAL_REQUEST_BYTES,
  MAX_CHAT_APPROVAL_EDITED_BYTES,
  MAX_CHAT_BLOB_BYTES,
  MAX_CHAT_BLOB_CHUNK_BYTES,
  MAX_CHAT_BLOBS_BYTES_PER_CHAT,
  MAX_CHAT_INTERACTION_EVENT_BYTES,
  MAX_CHAT_SNAPSHOT_DRAFT_BYTES,
  MAX_CHAT_SNAPSHOT_PART_BYTES,
  MAX_PENDING_APPROVALS,
  MAX_TEXT_FRAME_BYTES,
  buildChatEventFrame,
  buildChatSnapshotEvent,
  brokerOps,
  chatAnswerBodySchema,
  chatApproveAnyBodySchema,
  chatApproveV3BodySchema,
  chatBlobGetBodySchema,
  chatCatalogResponseSchema,
  chatChildHistoryBodySchema,
  chatDiffBodySchema,
  chatStreamEventSchema,
  chatForkBodySchema,
  chatInteractionEventFitsBytes,
  chatMcpBodySchema,
  chatQueueEditBodySchema,
  chatRenameBodySchema,
  chatRevertBodySchema,
  chatRewindFilesBodySchema,
  chatSendAnyBodySchema,
  chatSendV3BodySchema,
  chatSetModelBodySchema,
  encodedJsonBytes,
  isChatApproveV3Body,
  isChatCommandDenied,
  isChatSendV3Body,
  negotiateFeatures,
  parseFeatureHeader,
  projectChatFrameToV2,
  projectChatSummaryToV2,
  ERROR_CODES,
  uiChatAnswerBodySchema,
  uiChatApproveBodySchema,
  uiChatArchiveBodySchema,
  uiChatCatalogBodySchema,
  uiChatChildHistoryBodySchema,
  uiChatCompactBodySchema,
  uiChatDiffBodySchema,
  uiChatExportBodySchema,
  uiChatForkBodySchema,
  uiChatMcpBodySchema,
  uiChatQueueEditBodySchema,
  uiChatRenameBodySchema,
  uiChatRevertBodySchema,
  uiChatRewindFilesBodySchema,
  uiChatSendBodySchema,
  uiChatSetModelBodySchema,
  uiOps,
  type ChatStreamEvent,
  type ChatApprovalRequestEvent,
  type ChatApprovalRequestEventV3,
  type ChatSnapshotEventV3,
  type ChatMessage,
  type ChatQuestionRequestEvent,
} from './index.js'
import { chatEventSchema as legacyV2ChatEventSchema } from './__fixtures__/v2ce78432/chat.js'

const CHAT_ID = 'abcdef012345'
const AT = '2026-11-21T00:00:00.000Z'
const REQUEST_ID = 'abcdefgh-1'

function parseEvent(value: unknown): ChatStreamEvent {
  return chatStreamEventSchema.parse(value)
}

function ordinaryApproval(overrides: Record<string, unknown> = {}): ChatStreamEvent {
  return parseEvent({
    type: 'approval_req',
    requestId: REQUEST_ID,
    kind: 'command',
    tool: 'Bash',
    summary: '运行测试',
    choices: ['once', 'session', 'reject'],
    ...overrides,
  })
}

function editApproval(): ChatStreamEvent {
  return parseEvent({
    type: 'approval_req',
    requestId: REQUEST_ID,
    kind: 'edit',
    tool: 'Edit',
    summary: '修改文件',
    choices: ['once', 'reject'],
    proposal: {
      proposalId: 'p1',
      path: '/repo/a.ts',
      added: 2,
      removed: 1,
      preview: '@@ -1 +1 @@',
      baseState: 'present',
      editable: true,
    },
  })
}

function planApproval(): ChatStreamEvent {
  return parseEvent({
    type: 'approval_req',
    requestId: REQUEST_ID,
    kind: 'plan',
    tool: 'ExitPlanMode',
    summary: '计划已就绪',
    choices: ['once', 'reject'],
    plan: { text: '## 计划', editable: true },
  })
}

function questionRequest(): ChatStreamEvent {
  return parseEvent({
    type: 'question_req',
    requestId: REQUEST_ID,
    ownerRef: 'owner-1',
    questions: [
      {
        key: 'scope',
        question: '覆盖哪些页面？',
        multiSelect: true,
        allowOther: false,
        required: true,
        options: [{ value: 'login', label: '登录页' }],
      },
    ],
  })
}

function fullApproval(index: number): ChatStreamEvent {
  let commandLength = 3900
  for (;;) {
    const event = {
      type: 'approval_req',
      requestId: `abcdefgh-${index}`,
      kind: 'command',
      tool: 'Bash',
      summary: 'x'.repeat(500),
      target: `/tmp/${'a'.repeat(3490)}`,
      command: 'x'.repeat(commandLength),
      choices: ['once', 'reject'],
    }
    if (encodedJsonBytes(event) <= MAX_APPROVAL_REQUEST_BYTES) {
      return parseEvent(event)
    }
    commandLength -= 100
    if (commandLength <= 0) throw new Error('cannot build a full approval request')
  }
}

describe('chat.v3 feature negotiation', () => {
  it('declares chat.v3 and agentConfig.v2 independently', () => {
    expect(BROKER_FEATURES).toContain('chat.v3')
    expect(BROKER_FEATURES).toContain('agentConfig.v2')
    expect(parseFeatureHeader('chat.v2,chat.v3,agentConfig.v2,unknown')).toEqual([
      'chat.v2',
      'chat.v3',
      'agentConfig.v2',
    ])
    expect(negotiateFeatures(['chat.v3'], BROKER_FEATURES)).toEqual(['chat.v3'])
  })

  it('keeps the command denylist immutable and normalizes leading slash/case', () => {
    expect(CHAT_COMMAND_DENYLIST).toContain('login')
    expect(isChatCommandDenied('/LOGIN')).toBe(true)
    expect(isChatCommandDenied('Login')).toBe(true)
    expect(isChatCommandDenied('model')).toBe(false)
  })
})

describe('chat.v3 event schemas', () => {
  it('accepts the new status events and strips nothing on the v3 path', () => {
    const events = [
      { type: 'reasoning_end', blockId: 'b1', durationMs: 12 },
      { type: 'tool_output', id: 't1', cursor: 5, text: 'out' },
      { type: 'todo', items: [{ text: '写测试', status: 'pending' }] },
      { type: 'usage', turn: { inputTokens: 1 }, costUsd: 0.1, model: 'group/main' },
      { type: 'compaction', phase: 'started', trigger: 'auto', preTokens: 100 },
      { type: 'catalog_changed' },
      { type: 'revert_state', staged: true, version: 1, files: ['/repo/a.ts'] },
      { type: 'notice', level: 'warn', code: 'revert_files_unsupported', message: '不是 git 仓库' },
      { type: 'model_changed', model: 'group/main', effort: 'high' },
      {
        type: 'queue',
        items: [
          {
            clientMessageId: 'c1',
            preview: '下一条',
            delivery: 'queue',
            state: 'queued',
            version: 0,
            actions: ['cancel'],
          },
        ],
      },
    ]
    for (const event of events) expect(() => parseEvent(event)).not.toThrow()
  })

  it('accepts correlated message/tool_call fields and validates detail by kind', () => {
    const message = parseEvent({
      type: 'message',
      message: {
        role: 'user',
        text: 'hi',
        at: AT,
        id: 'm1',
        clientMessageId: 'client-1',
        actions: ['fork', 'revert'],
      },
    })
    expect(message.type).toBe('message')

    const tool = parseEvent({
      type: 'tool_call',
      id: 't1',
      name: 'Bash',
      status: 'succeeded',
      summary: '运行命令',
      kind: 'shell',
      detail: { command: 'pnpm test', cwd: '/repo', exitCode: 0 },
      durationMs: 120,
      outputRef: { blobId: 'b1', bytes: 10, sha256: 'a'.repeat(64), mime: 'text/plain' },
    })
    expect(tool.type).toBe('tool_call')

    expect(() =>
      parseEvent({
        type: 'tool_call',
        id: 't2',
        name: 'Bash',
        status: 'succeeded',
        summary: '错误 detail',
        kind: 'read',
        detail: { command: 'pnpm test' },
      }),
    ).toThrow()
    expect(() =>
      parseEvent({
        type: 'tool_call',
        id: 't3',
        name: 'Bash',
        status: 'succeeded',
        summary: '其他 kind 不允许 detail',
        kind: 'other',
        detail: { path: '/repo/a.ts' },
      }),
    ).toThrow()
  })

  it('validates approval/edit/plan and 8 KiB interaction budget', () => {
    expect(ordinaryApproval().type).toBe('approval_req')
    expect(editApproval().type).toBe('approval_req')
    expect(planApproval().type).toBe('approval_req')
    const edit = editApproval()
    const ordinary = ordinaryApproval()
    if (edit.type !== 'approval_req' || ordinary.type !== 'approval_req') {
      throw new Error('expected approval_req')
    }
    expect(() => parseEvent({ ...edit, proposal: undefined })).toThrow()
    expect(() => parseEvent({ ...ordinary, proposal: (edit as ChatApprovalRequestEventV3).proposal })).toThrow()

    const oversized = {
      type: 'question_req',
      requestId: REQUEST_ID,
      ownerRef: 'owner-1',
      questions: [
        {
          key: 'k1',
          question: 'q',
          multiSelect: false,
          allowOther: false,
          required: true,
          options: Array.from({ length: 4 }, () => ({
            value: 'v'.repeat(4000),
            label: 'L',
          })),
        },
      ],
    }
    // 整事件超 8 KiB：联合校验与构建器都必须拒绝，而不是产出超限事件。
    expect(chatInteractionEventFitsBytes(oversized as unknown as ChatStreamEvent)).toBe(false)
    expect(chatStreamEventSchema.safeParse(oversized).success).toBe(false)
  })
})

describe('chat.v3 → v2 projection', () => {
  const cases: { name: string; event: ChatStreamEvent; gap: boolean }[] = [
    { name: 'reasoning_end', event: parseEvent({ type: 'reasoning_end', blockId: 'b', durationMs: 1 }), gap: true },
    { name: 'tool_output', event: parseEvent({ type: 'tool_output', id: 't', cursor: 0, text: 'x' }), gap: true },
    { name: 'todo', event: parseEvent({ type: 'todo', items: [] }), gap: true },
    { name: 'usage', event: parseEvent({ type: 'usage' }), gap: true },
    { name: 'compaction', event: parseEvent({ type: 'compaction', phase: 'completed', trigger: 'auto' }), gap: true },
    { name: 'catalog_changed', event: parseEvent({ type: 'catalog_changed' }), gap: true },
    { name: 'revert_state', event: parseEvent({ type: 'revert_state', staged: false, version: 0 }), gap: true },
    { name: 'notice', event: parseEvent({ type: 'notice', level: 'info', code: 'c', message: 'm' }), gap: true },
    { name: 'model_changed', event: parseEvent({ type: 'model_changed', model: 'm' }), gap: true },
    {
      name: 'queue',
      event: parseEvent({
        type: 'queue',
        items: [
          {
            clientMessageId: 'c',
            preview: 'p',
            delivery: 'queue',
            state: 'queued',
            version: 0,
            actions: [],
          },
        ],
      }),
      gap: true,
    },
    { name: 'question_req', event: questionRequest(), gap: true },
    {
      name: 'question_res',
      event: parseEvent({ type: 'question_res', requestId: REQUEST_ID, status: 'answered', by: 'user' }),
      gap: true,
    },
    { name: 'edit approval', event: editApproval(), gap: true },
    { name: 'plan approval', event: planApproval(), gap: true },
    {
      name: 'edit approval result',
      event: parseEvent({
        type: 'approval_res',
        requestId: REQUEST_ID,
        status: 'decided',
        decision: 'once',
        by: 'user',
        requestKind: 'edit',
      }),
      gap: true,
    },
    {
      name: 'plan approval result',
      event: parseEvent({
        type: 'approval_res',
        requestId: REQUEST_ID,
        status: 'expired',
        by: 'host',
        requestKind: 'plan',
      }),
      gap: true,
    },
  ]

  it('projects every unsupported event to exactly one same-seq gap and keeps subscriptionId', () => {
    for (const { name, event, gap } of cases) {
      const projected = projectChatFrameToV2({ seq: 9, event, subscriptionId: 'sub-1' })
      expect(projected.seq).toBe(9)
      expect(projected.subscriptionId).toBe('sub-1')
      if (gap) {
        expect(projected.event).toMatchObject({
          type: 'gap',
          fromSeq: 9,
          toSeq: 9,
          reason: 'unsupported_event',
        })
      }
      // 旧 v2 解析器副本必须能接受投影结果。
      expect(legacyV2ChatEventSchema.safeParse(projected.event).success, name).toBe(true)
    }
  })

  it('strips v3 fields from message/tool_call/reasoning/ordinary approval and result', () => {
    const message = parseEvent({
      type: 'message',
      message: { role: 'user', text: 'hi', at: AT, id: 'm1', clientMessageId: 'c1', actions: ['fork'] },
    })
    const projectedMessage = projectChatFrameToV2({ seq: 1, event: message })
    expect(projectedMessage.event).toEqual({ type: 'message', message: { role: 'user', text: 'hi', at: AT } })
    expect(legacyV2ChatEventSchema.safeParse(projectedMessage.event).success).toBe(true)

    const tool = parseEvent({
      type: 'tool_call',
      id: 't1',
      name: 'Bash',
      status: 'succeeded',
      summary: 's',
      kind: 'shell',
      detail: { command: 'ls' },
      durationMs: 1,
    })
    expect(projectChatFrameToV2({ seq: 2, event: tool }).event).toEqual({
      type: 'tool_call',
      id: 't1',
      name: 'Bash',
      status: 'succeeded',
      summary: 's',
    })

    const reasoning = parseEvent({ type: 'reasoning_delta', text: '想', blockId: 'b1' })
    expect(projectChatFrameToV2({ seq: 3, event: reasoning }).event).toEqual({
      type: 'reasoning_delta',
      text: '想',
    })

    const approval = ordinaryApproval({ reason: '因为', defaultToNo: true })
    expect(projectChatFrameToV2({ seq: 4, event: approval }).event).not.toHaveProperty('reason')
    expect(projectChatFrameToV2({ seq: 4, event: approval }).event).not.toHaveProperty('defaultToNo')

    const result = parseEvent({
      type: 'approval_res',
      requestId: REQUEST_ID,
      status: 'decided',
      decision: 'once',
      by: 'user',
      requestKind: 'command',
    })
    expect(projectChatFrameToV2({ seq: 5, event: result }).event).toEqual({
      type: 'approval_res',
      requestId: REQUEST_ID,
      status: 'decided',
      decision: 'once',
      by: 'user',
    })
    expect(legacyV2ChatEventSchema.safeParse(projectChatFrameToV2({ seq: 5, event: result }).event).success).toBe(
      true,
    )
  })

  it('projects a valid snapshot and keeps it parseable by the old v2 parser', () => {
    const snapshot = parseEvent({
      type: 'snapshot',
      baseSeq: 7,
      messages: [
        { role: 'assistant', text: 'hi', at: AT, id: 'm1', clientMessageId: 'c1', actions: ['fork'] },
      ],
      pending: [ordinaryApproval({ reason: 'r' }), editApproval()],
      turnState: 'idle',
      mode: 'default',
      truncated: false,
      todo: { items: [{ text: 't', status: 'pending' }] },
      usage: { costUsd: 1 },
      queue: { items: [] },
      model: { model: 'group/main' },
      revert: { staged: true, version: 1 },
      questions: [questionRequest()],
    })
    const projected = projectChatFrameToV2({ seq: 7, event: snapshot })
    const event = projected.event
    expect(event.type).toBe('snapshot')
    if (event.type !== 'snapshot') throw new Error('expected snapshot')
    expect(event.messages).toEqual([{ role: 'assistant', text: 'hi', at: AT }])
    expect(event.pending).toHaveLength(1)
    expect(event.pending[0]).not.toHaveProperty('reason')
    expect(event).not.toHaveProperty('todo')
    expect(event).not.toHaveProperty('usage')
    expect(event).not.toHaveProperty('queue')
    expect(event).not.toHaveProperty('model')
    expect(event).not.toHaveProperty('revert')
    expect(event).not.toHaveProperty('questions')
    expect(legacyV2ChatEventSchema.safeParse(event).success).toBe(true)
  })

  it('does not mutate the input frame', () => {
    const message = parseEvent({
      type: 'message',
      message: { role: 'user', text: 'hi', at: AT, id: 'm1', actions: ['fork'] },
    })
    projectChatFrameToV2({ seq: 1, event: message })
    expect(message.type).toBe('message')
    if (message.type === 'message') {
      expect(message.message.id).toBe('m1')
      expect(message.message.actions).toEqual(['fork'])
    }
  })
})

describe('chat.v3 frame budget', () => {
  it('keeps 32 full pending + high-escape draft + multibyte messages within 1 MiB', () => {
    const pending = Array.from({ length: MAX_PENDING_APPROVALS }, (_, index) => fullApproval(index))
    for (const approval of pending) {
      const bytes = encodedJsonBytes(approval)
      expect(bytes).toBeLessThanOrEqual(MAX_APPROVAL_REQUEST_BYTES)
      expect(bytes).toBeGreaterThan(7000)
    }
    const messages: ChatMessage[] = Array.from({ length: 40 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      text: '多字节文本'.repeat(800),
      at: AT,
    }))
    const result = buildChatSnapshotEvent({
      chatId: CHAT_ID,
      baseSeq: 10,
      messages,
      pending: pending as ChatApprovalRequestEvent[],
      turnState: 'running',
      mode: 'default',
      draft: { turnId: 'turn-1', text: '\u0000'.repeat(20000), truncated: false },
      todo: { items: Array.from({ length: 200 }, (_, index) => ({ text: `任务 ${index}`, status: 'pending' as const })) },
      queue: {
        items: Array.from({ length: 64 }, (_, index) => ({
          clientMessageId: `c${index}`,
          preview: 'x'.repeat(500),
          delivery: 'queue' as const,
          state: 'queued' as const,
          version: 0,
          actions: ['cancel' as const],
        })),
      },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const frameBytes = encodedJsonBytes({ t: 'evt', op: 'chat.event', body: result.frame })
    expect(frameBytes).toBeLessThanOrEqual(MAX_TEXT_FRAME_BYTES)
    expect(frameBytes).toBeLessThanOrEqual(CHAT_FRAME_BUDGET_BYTES)
    const event = result.frame.event as ChatSnapshotEventV3
    expect(event.type).toBe('snapshot')
    expect(event.pending).toHaveLength(MAX_PENDING_APPROVALS)
    expect(event.pending.map(request => request.requestId)).toEqual(
      pending.map(request => (request as { requestId: string }).requestId),
    )
    expect(event.draft?.truncated).toBe(true)
    expect(encodedJsonBytes(event.draft)).toBeLessThanOrEqual(MAX_CHAT_SNAPSHOT_DRAFT_BYTES)
    expect(encodedJsonBytes(event.todo)).toBeLessThanOrEqual(MAX_CHAT_SNAPSHOT_PART_BYTES)
    expect(encodedJsonBytes(event.queue)).toBeLessThanOrEqual(MAX_CHAT_SNAPSHOT_PART_BYTES)
    expect(event.truncated).toBe(true)
  })

  it('refuses to build an oversized approval_req frame instead of emitting it', () => {
    const maxValid = fullApproval(0)
    expect(chatInteractionEventFitsBytes(maxValid)).toBe(true)
    const oversized = {
      ...maxValid,
      target: `/${'a'.repeat(4000)}`,
    }
    expect(chatInteractionEventFitsBytes(oversized as unknown as ChatStreamEvent)).toBe(false)
    const result = buildChatEventFrame({ chatId: CHAT_ID, seq: 1, event: oversized as unknown as ChatStreamEvent })
    expect(result.ok).toBe(false)
  })

  it('builds an ordinary chat.event frame within budget', () => {
    const result = buildChatEventFrame({
      chatId: CHAT_ID,
      seq: 3,
      event: parseEvent({ type: 'text_delta', text: 'hello' }),
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.frame.seq).toBe(3)
  })
})

describe('chat.v3 catalog / blob / reserved schemas', () => {
  it('parses a catalog response with bounded item shapes', () => {
    const catalog = chatCatalogResponseSchema.parse({
      configRev: 4,
      features: ['queue', 'revert'],
      commands: [{ name: 'compact', description: '压缩', source: 'client' }],
      models: [{ id: 'group/main', label: 'main', efforts: ['low', 'high'], thinking: true }],
      current: { model: 'group/main', effort: 'high' },
      agents: [{ name: 'review', mode: 'plan' }],
      skills: [{ name: 'changelog', source: 'global' }],
      mcp: [{ name: 'github', state: 'connected', tools: 14 }],
    })
    expect(catalog.configRev).toBe(4)
    expect(() => chatCatalogResponseSchema.parse({ ...catalog, current: { model: '' } })).toThrow()
  })

  it('bounds blobGet offset/length and rejects browser-supplied clientProto', () => {
    expect(
      chatBlobGetBodySchema.safeParse({ chatId: CHAT_ID, blobId: 'b1', offset: 0, length: 1 }).success,
    ).toBe(true)
    expect(
      chatBlobGetBodySchema.safeParse({ chatId: CHAT_ID, blobId: 'b1', offset: -1, length: 1 }).success,
    ).toBe(false)
    expect(
      chatBlobGetBodySchema.safeParse({
        chatId: CHAT_ID,
        blobId: 'b1',
        offset: 0,
        length: MAX_CHAT_BLOB_CHUNK_BYTES + 1,
      }).success,
    ).toBe(false)
    expect(uiChatCatalogBodySchema.safeParse({ deviceId: 'd1', chatId: CHAT_ID }).success).toBe(true)
    expect(
      uiChatCatalogBodySchema.safeParse({ deviceId: 'd1', chatId: CHAT_ID, clientProto: 3 }).success,
    ).toBe(false)
  })

  it('keeps the public blob constants at the V3 values', () => {
    expect(MAX_CHAT_BLOB_BYTES).toBe(32 * 1024 * 1024)
    expect(MAX_CHAT_BLOBS_BYTES_PER_CHAT).toBe(512 * 1024 * 1024)
    expect(MAX_CHAT_INTERACTION_EVENT_BYTES).toBe(8 * 1024)
    expect(CHAT_ENVELOPE_RESERVE).toBe(8 * 1024)
  })

  it('defines the reserved second/third batch shapes without wiring them', () => {
    expect(
      chatSendV3BodySchema.safeParse({
        chatId: CHAT_ID,
        clientMessageId: 'c1',
        input: { kind: 'prompt', text: 'hi', mentions: [{ path: '/repo/a.ts' }] },
        delivery: 'queue',
      }).success,
    ).toBe(true)
    expect(
      chatSendV3BodySchema.safeParse({
        chatId: CHAT_ID,
        clientMessageId: 'c1',
        input: { kind: 'shell', command: 'ls' },
      }).success,
    ).toBe(true)
    expect(
      chatSendV3BodySchema.safeParse({
        chatId: CHAT_ID,
        clientMessageId: 'c1',
        input: { kind: 'prompt', text: 'hi' },
        text: 'legacy',
      }).success,
    ).toBe(false)

    expect(
      chatApproveV3BodySchema.safeParse({
        chatId: CHAT_ID,
        requestId: REQUEST_ID,
        decision: 'reject',
        message: '换一种做法',
      }).success,
    ).toBe(true)
    expect(
      chatApproveV3BodySchema.safeParse({
        chatId: CHAT_ID,
        requestId: REQUEST_ID,
        decision: 'once',
        edited: { proposalId: 'p1', text: 'x'.repeat(MAX_CHAT_APPROVAL_EDITED_BYTES) },
      }).success,
    ).toBe(false)

    expect(
      chatAnswerBodySchema.safeParse({ chatId: CHAT_ID, requestId: REQUEST_ID, answers: { k: ['v'] } })
        .success,
    ).toBe(true)
    expect(
      chatAnswerBodySchema.safeParse({
        chatId: CHAT_ID,
        requestId: REQUEST_ID,
        answers: {},
        cancel: true,
      }).success,
    ).toBe(false)

    expect(
      chatQueueEditBodySchema.safeParse({
        chatId: CHAT_ID,
        clientMessageId: 'c1',
        version: 1,
        op: 'replace',
      }).success,
    ).toBe(false)
    expect(
      chatQueueEditBodySchema.safeParse({
        chatId: CHAT_ID,
        clientMessageId: 'c1',
        version: 1,
        op: 'cancel',
        text: 'x',
      }).success,
    ).toBe(false)

    expect(chatSetModelBodySchema.safeParse({ chatId: CHAT_ID, model: 'group/main' }).success).toBe(true)
    expect(
      chatForkBodySchema.safeParse({ chatId: CHAT_ID, opId: 'o1', messageId: 'm1', files: true }).success,
    ).toBe(true)
    expect(
      chatRewindFilesBodySchema.safeParse({ chatId: CHAT_ID, opId: 'o1', messageId: 'm1' }).success,
    ).toBe(true)
    expect(
      chatRevertBodySchema.safeParse({ chatId: CHAT_ID, opId: 'o1', op: 'stage', messageId: 'm1' }).success,
    ).toBe(true)
    expect(chatRenameBodySchema.safeParse({ chatId: CHAT_ID, title: '新标题' }).success).toBe(true)
    expect(chatDiffBodySchema.safeParse({ chatId: CHAT_ID, scope: 'turn' }).success).toBe(true)
    expect(
      chatChildHistoryBodySchema.safeParse({ chatId: CHAT_ID, childRef: 'c1' }).success,
    ).toBe(true)
    expect(chatMcpBodySchema.safeParse({ chatId: CHAT_ID, op: 'status' }).success).toBe(true)
    expect(chatMcpBodySchema.safeParse({ chatId: CHAT_ID, op: 'toggle', name: 'github' }).success).toBe(
      false,
    )
  })
})

describe('chat.v3 第二批：上行 op 与快照 pending', () => {
  it('accepts v2 and v3 chat.send shapes and rejects mixing them', () => {
    const v2 = { chatId: CHAT_ID, text: 'hi' }
    const v3 = {
      chatId: CHAT_ID,
      clientMessageId: 'c1',
      input: { kind: 'prompt', text: 'hi', mentions: [{ path: '/repo/a.ts' }] },
      delivery: 'queue',
      revertVersion: 1,
    }
    expect(chatSendAnyBodySchema.safeParse(v2).success).toBe(true)
    expect(chatSendAnyBodySchema.safeParse(v3).success).toBe(true)
    expect(isChatSendV3Body(v2)).toBe(false)
    expect(isChatSendV3Body(v3)).toBe(true)
    expect(
      chatSendAnyBodySchema.safeParse({
        chatId: CHAT_ID,
        text: 'hi',
        clientMessageId: 'c1',
        input: { kind: 'prompt', text: 'hi' },
      }).success,
    ).toBe(false)
    // brokerOps / uiOps 已接线到联合；浏览器不得自带 clientProto。
    expect(brokerOps['chat.send'].body.safeParse(v3).success).toBe(true)
    expect(
      uiChatSendBodySchema.safeParse({ deviceId: 'd1', ...v3 }).success,
    ).toBe(true)
    expect(
      uiChatSendBodySchema.safeParse({ deviceId: 'd1', ...v3, clientProto: 3 }).success,
    ).toBe(false)
  })

  it('accepts v3 chat.approve fields, bounds edited.text, and distinguishes v3 shape', () => {
    const v2 = { chatId: CHAT_ID, requestId: REQUEST_ID, decision: 'reject' }
    const v3 = {
      chatId: CHAT_ID,
      requestId: REQUEST_ID,
      decision: 'once',
      proposalId: 'p1',
      message: '接受这次修改',
      nextMode: 'acceptEdits',
      edited: { proposalId: 'p1', text: 'new content' },
    }
    expect(isChatApproveV3Body(v2)).toBe(false)
    expect(isChatApproveV3Body(v3)).toBe(true)
    expect(chatApproveAnyBodySchema.safeParse(v2).success).toBe(true)
    expect(chatApproveAnyBodySchema.safeParse(v3).success).toBe(true)
    expect(brokerOps['chat.approve'].body.safeParse(v3).success).toBe(true)
    expect(
      uiChatApproveBodySchema.safeParse({ deviceId: 'd1', ...v3 }).success,
    ).toBe(true)
    expect(
      uiChatApproveBodySchema.safeParse({ deviceId: 'd1', ...v3, clientProto: 3 }).success,
    ).toBe(false)
    // edited.text 编码后 ≤ 256 KiB；超一个字节即拒绝。
    expect(
      chatApproveV3BodySchema.safeParse({
        chatId: CHAT_ID,
        requestId: REQUEST_ID,
        decision: 'once',
        edited: { proposalId: 'p1', text: 'x'.repeat(MAX_CHAT_APPROVAL_EDITED_BYTES) },
      }).success,
    ).toBe(false)
  })

  it('registers the second-batch ops on both broker and UI tables', () => {
    for (const op of ['chat.answer', 'chat.setModel', 'chat.queueEdit'] as const) {
      expect(brokerOps[op].direction).toBe('gateway->broker')
      expect(uiOps[op].direction).toBe('browser->gateway')
    }
    expect(
      uiChatAnswerBodySchema.safeParse({
        deviceId: 'd1',
        chatId: CHAT_ID,
        requestId: REQUEST_ID,
        answers: { k: ['v'] },
      }).success,
    ).toBe(true)
    expect(
      uiChatAnswerBodySchema.safeParse({
        deviceId: 'd1',
        chatId: CHAT_ID,
        requestId: REQUEST_ID,
        answers: { k: ['v'] },
        cancel: true,
      }).success,
    ).toBe(false)
    expect(
      uiChatSetModelBodySchema.safeParse({ deviceId: 'd1', chatId: CHAT_ID, model: 'group/main' })
        .success,
    ).toBe(true)
    expect(
      uiChatQueueEditBodySchema.safeParse({
        deviceId: 'd1',
        chatId: CHAT_ID,
        clientMessageId: 'c1',
        version: 1,
        op: 'replace',
        text: '新内容',
      }).success,
    ).toBe(true)
  })

  function fullQuestion(): ChatStreamEvent {
    let questionLength = 3000
    for (;;) {
      const event = {
        type: 'question_req',
        requestId: 'abcdefgh-9',
        ownerRef: 'owner-1',
        questions: [
          {
            key: 'k',
            question: 'q'.repeat(questionLength),
            multiSelect: false,
            allowOther: false,
            required: true,
            options: [{ value: 'v'.repeat(1000), label: 'l'.repeat(1000) }],
          },
        ],
      }
      if (encodedJsonBytes(event) <= MAX_CHAT_INTERACTION_EVENT_BYTES) return parseEvent(event)
      questionLength -= 100
      if (questionLength <= 0) throw new Error('cannot build a full question')
    }
  }

  function fullEditApproval(): ChatStreamEvent {
    let previewLength = 6000
    for (;;) {
      const event = {
        type: 'approval_req',
        requestId: 'abcdefgh-8',
        kind: 'edit',
        tool: 'Edit',
        summary: '修改文件',
        choices: ['once', 'reject'],
        proposal: {
          proposalId: 'p1',
          path: '/repo/a.ts',
          added: 2,
          removed: 1,
          preview: 'x'.repeat(previewLength),
          baseState: 'present',
          editable: true,
        },
      }
      if (encodedJsonBytes(event) <= MAX_APPROVAL_REQUEST_BYTES) return parseEvent(event)
      previewLength -= 100
      if (previewLength <= 0) throw new Error('cannot build a full edit approval')
    }
  }

  it('builds a snapshot with 32 full pending (incl. edit) + question within budget and projects to v2', () => {
    const pending = [
      ...Array.from({ length: MAX_PENDING_APPROVALS - 1 }, (_, index) => fullApproval(index)),
      fullEditApproval(),
    ]
    const question = fullQuestion()
    const result = buildChatSnapshotEvent({
      chatId: CHAT_ID,
      baseSeq: 20,
      messages: Array.from({ length: 20 }, (_, index) => ({
        role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
        text: '多字节文本'.repeat(500),
        at: AT,
      })),
      pending: pending as ChatApprovalRequestEvent[],
      turnState: 'running',
      mode: 'default',
      draft: { turnId: 'turn-1', text: '\u0000'.repeat(20000), truncated: false },
      questions: [question as ChatQuestionRequestEvent],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(encodedJsonBytes({ t: 'evt', op: 'chat.event', body: result.frame })).toBeLessThanOrEqual(
      CHAT_FRAME_BUDGET_BYTES,
    )
    const event = result.frame.event as ChatSnapshotEventV3
    expect(event.pending).toHaveLength(MAX_PENDING_APPROVALS)
    expect(event.pending.at(-1)?.kind).toBe('edit')
    expect(event.questions).toHaveLength(1)
    expect(event.draft?.truncated).toBe(true)

    const projected = projectChatFrameToV2({ seq: 20, event })
    expect(projected.event.type).toBe('snapshot')
    if (projected.event.type !== 'snapshot') return
    expect(projected.event.pending).toHaveLength(MAX_PENDING_APPROVALS - 1)
    expect(projected.event.pending.some(request => request.kind === 'edit')).toBe(false)
    expect(projected.event).not.toHaveProperty('questions')
    expect(legacyV2ChatEventSchema.safeParse(projected.event).success).toBe(true)
  })

  it('rejects a question_req in snapshot when it is structurally invalid', () => {
    const result = buildChatSnapshotEvent({
      chatId: CHAT_ID,
      baseSeq: 1,
      messages: [],
      pending: [],
      turnState: 'idle',
      mode: 'default',
      questions: [
        {
          type: 'question_req',
          requestId: REQUEST_ID,
          ownerRef: 'owner-1',
          questions: [
            {
              key: 'k',
              question: '',
              multiSelect: false,
              allowOther: false,
              required: true,
              options: [],
            },
          ],
        },
      ],
    })
    expect(result.ok).toBe(false)
  })
})

describe('chat.v3 第三批：会话操作、MCP、导出、diff 与子会话历史', () => {
  it('registers all third-batch ops on brokerOps and uiOps and strips clientProto on UI', () => {
    const ops = [
      'chat.fork',
      'chat.rewindFiles',
      'chat.revert',
      'chat.compact',
      'chat.rename',
      'chat.archive',
      'chat.mcp',
      'chat.export',
      'chat.diff',
      'chat.childHistory',
      'chat.stopTask',
      'chat.approvalBatchGet',
      'chat.approveBatch',
      'chat.approvalPolicyGet',
      'chat.approvalPolicySet',
    ] as const
    for (const op of ops) {
      expect(brokerOps[op].direction).toBe('gateway->broker')
      expect(uiOps[op].direction).toBe('browser->gateway')
    }
    expect(ERROR_CODES).toContain('REVERT_STAGED')

    expect(
      uiChatForkBodySchema.safeParse({
        deviceId: 'd1',
        chatId: CHAT_ID,
        opId: 'o1',
        messageId: 'm1',
        files: true,
      }).success,
    ).toBe(true)
    expect(
      uiChatForkBodySchema.safeParse({
        deviceId: 'd1',
        chatId: CHAT_ID,
        opId: 'o1',
        messageId: 'm1',
        clientProto: 3,
      }).success,
    ).toBe(false)
    expect(
      uiChatRewindFilesBodySchema.safeParse({
        deviceId: 'd1',
        chatId: CHAT_ID,
        opId: 'o1',
        messageId: 'm1',
      }).success,
    ).toBe(true)
    expect(
      uiChatRevertBodySchema.safeParse({
        deviceId: 'd1',
        chatId: CHAT_ID,
        opId: 'o1',
        op: 'stage',
        messageId: 'm1',
      }).success,
    ).toBe(true)
    expect(uiChatCompactBodySchema.safeParse({ deviceId: 'd1', chatId: CHAT_ID }).success).toBe(true)
    expect(
      uiChatRenameBodySchema.safeParse({ deviceId: 'd1', chatId: CHAT_ID, title: '新标题' }).success,
    ).toBe(true)
    expect(
      uiChatArchiveBodySchema.safeParse({ deviceId: 'd1', chatId: CHAT_ID, archived: true }).success,
    ).toBe(true)
    expect(
      uiChatMcpBodySchema.safeParse({
        deviceId: 'd1',
        chatId: CHAT_ID,
        op: 'toggle',
        name: 'github',
        enabled: false,
      }).success,
    ).toBe(true)
    expect(
      uiChatMcpBodySchema.safeParse({
        deviceId: 'd1',
        chatId: CHAT_ID,
        op: 'toggle',
        name: 'github',
      }).success,
    ).toBe(false)
    expect(
      uiChatExportBodySchema.safeParse({ deviceId: 'd1', chatId: CHAT_ID, format: 'markdown' })
        .success,
    ).toBe(true)
    expect(
      uiChatDiffBodySchema.safeParse({ deviceId: 'd1', chatId: CHAT_ID, scope: 'turn', messageId: 'm1' })
        .success,
    ).toBe(true)
    expect(
      uiChatChildHistoryBodySchema.safeParse({
        deviceId: 'd1',
        chatId: CHAT_ID,
        childRef: 'sub-1',
        cursor: 'c1',
      }).success,
    ).toBe(true)
  })

  it('projects ChatSummary.archived away for v2 connections', () => {
    const base = {
      chatId: CHAT_ID,
      engine: 'claude' as const,
      cwd: '/repo',
      mode: 'default',
      turnState: 'idle' as const,
      pendingApprovals: 0,
      createdAt: AT,
      updatedAt: AT,
      lastSeq: 1,
    }
    expect(projectChatSummaryToV2(base)).toBe(base)
    const archived = { ...base, archived: true }
    expect(projectChatSummaryToV2(archived)).toEqual(base)
    expect(projectChatSummaryToV2(archived)).not.toHaveProperty('archived')
  })
})
