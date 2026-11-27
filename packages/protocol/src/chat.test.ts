import { describe, expect, it } from 'vitest'

import {
  CHAT_ENGINES,
  CHAT_ENGINE_MODES,
  HOST_PROTO,
  MAX_APPROVAL_REQUEST_BYTES,
  MAX_CHAT_DELTA_CHARS,
  MAX_CHAT_IMAGES_PER_MESSAGE,
  MAX_PENDING_APPROVALS,
  chatApprovalRequestEventSchema,
  chatAttachmentSchema,
  chatSendBodySchema,
  downgradeChatEventImages,
  uiChatSendBodySchema,
  chatApprovalResponseEventSchema,
  chatCreateBodySchema,
  chatEventBodySchema,
  chatEventSchema,
  chatIdSchema,
  chatListResponseSchema,
  chatModeSchemaFor,
  chatSnapshotEventSchema,
  chatSubscribeResponseSchema,
  chatSummarySchema,
  defaultChatModeFor,
  encodedJsonBytes,
  hostHelloSchema,
  isChatModeFor,
  parseBrokerFrame,
  parseBrokerResponse,
  parseUiFrame,
  parseUiResponse,
  type BrokerReqOp,
  type UiReqOp,
} from './index.js'

const chatId = 'a1b2c3d4e5f6'
const at = '2026-11-20T03:00:00.000Z'

const summary = {
  chatId,
  engine: 'claude',
  cwd: '/home/user/project',
  mode: 'bypassPermissions',
  title: '修复断线审批恢复',
  turnState: 'running',
  pendingApprovals: 1,
  engineVersion: '2.1.330',
  createdAt: at,
  updatedAt: at,
  lastSeq: 42,
}

interface ReqCase {
  op: BrokerReqOp
  body: unknown
  response: unknown
  invalid: unknown
}

const chatReqCases: ReqCase[] = [
  {
    op: 'chat.create',
    body: { engine: 'claude', cwd: '/home/user/project', mode: 'plan' },
    response: { chatId },
    invalid: { engine: 'gemini', cwd: '/home/user/project' },
  },
  {
    op: 'chat.list',
    body: {},
    response: { chats: [summary], nextCursor: 'cursor-2' },
    invalid: { chats: [] },
  },
  {
    op: 'chat.send',
    body: {
      chatId,
      text: '看看这个函数',
      attachments: [
        { kind: 'selection', path: 'src/a.ts', startLine: 1, endLine: 4, text: 'const a = 1' },
        { kind: 'file', path: 'README.md' },
      ],
    },
    response: {},
    invalid: {
      chatId,
      text: 'hi',
      attachments: [{ kind: 'folder', path: 'src' }],
    },
  },
  {
    op: 'chat.interrupt',
    body: { chatId },
    response: {},
    invalid: { chatId: 'SHORT' },
  },
  {
    op: 'chat.approve',
    body: { chatId, requestId: 'abcd1234-7', decision: 'once' },
    response: {},
    invalid: { chatId, requestId: 'abcd1234-7', decision: 'always' },
  },
  {
    op: 'chat.setMode',
    body: { chatId, mode: 'acceptEdits' },
    response: {},
    invalid: { chatId, mode: '' },
  },
  {
    op: 'chat.subscribe',
    body: { chatId, fromSeq: 0, subscriptionId: 'sub-1' },
    response: { subscriptionId: 'sub-1', summary, replayTo: 42 },
    invalid: { chatId, fromSeq: -1 },
  },
  {
    op: 'chat.unsubscribe',
    body: { chatId },
    response: {},
    invalid: { chatId: 42 },
  },
  {
    op: 'chat.close',
    body: { chatId },
    response: {},
    invalid: { chatId: `${chatId}a` },
  },
]

const reqFrame = (op: string, body: unknown, id: string | number = 1): unknown => ({ t: 'req', id, op, body })
const evtFrame = (op: string, body: unknown): unknown => ({ t: 'evt', op, body })
const resFrame = (id: string | number, body: unknown): unknown => ({ t: 'res', id, ok: true, body })
const withDevice = (body: unknown): Record<string, unknown> => ({
  deviceId: 'dev-1',
  ...(body as Record<string, unknown>),
})

const approvalRequest = {
  type: 'approval_req',
  requestId: 'abcd1234-7',
  kind: 'command',
  tool: 'Bash',
  summary: '运行测试命令',
  target: 'pnpm test',
  command: 'pnpm test',
  choices: ['once', 'session', 'reject'],
}

const chatEvents = [
  { type: 'text_delta', text: '你好' },
  { type: 'reasoning_delta', text: '先读取文件' },
  {
    type: 'tool_call',
    id: 'tool-1',
    name: 'Read',
    status: 'succeeded',
    summary: '查看文件 src/a.ts',
    input: '{"path":"src/a.ts"}',
    output: 'const a = 1',
  },
  { type: 'file_diff', path: 'src/a.ts', added: 14, removed: 4, patch: '@@ -1 +1 @@' },
  approvalRequest,
  { type: 'approval_res', requestId: 'abcd1234-7', status: 'decided', decision: 'session', by: 'host' },
  { type: 'turn_state', state: 'interrupted', reason: 'user_interrupt', turnId: 'turn-1' },
  { type: 'mode_changed', mode: 'acceptEdits' },
  { type: 'gap', fromSeq: 10, toSeq: 13, reason: 'OpenCode 事件流断线' },
  {
    type: 'snapshot',
    baseSeq: 100,
    messages: [{ role: 'user', text: '你好', at }],
    pending: [approvalRequest],
    turnState: 'running',
    mode: 'bypassPermissions',
    truncated: false,
    draft: { turnId: 'turn-1', text: '进行中', truncated: false },
  },
  { type: 'message', message: { role: 'assistant', text: '完成', at } },
  { type: 'error', kind: 'auth', message: '凭据缺失，请先登录 Claude' },
]

describe('chatId 与枚举', () => {
  it('chatId 固定 12 字符 [0-9a-z]', () => {
    expect(chatIdSchema.safeParse(chatId).success).toBe(true)
    expect(chatIdSchema.safeParse('0123456789ab').success).toBe(true)
    expect(chatIdSchema.safeParse('A1B2C3D4E5F6').success).toBe(false)
    expect(chatIdSchema.safeParse('a1b2c3d4e5f').success).toBe(false)
    expect(chatIdSchema.safeParse(`${chatId}0`).success).toBe(false)
    expect(chatIdSchema.safeParse('a1b2c3d4e5f-').success).toBe(false)
  })

  it('引擎与各引擎原生模式', () => {
    expect(CHAT_ENGINES).toEqual(['agy', 'claude', 'codex', 'opencode'])
    expect(CHAT_ENGINE_MODES.claude.modes).toEqual([
      'default',
      'acceptEdits',
      'plan',
      'bypassPermissions',
    ])
    expect(CHAT_ENGINE_MODES.codex.modes).toEqual(['read-only', 'auto', 'full-access'])
    expect(CHAT_ENGINE_MODES.opencode.modes).toEqual(['orchestrator', 'build', 'plan'])
    // 用户 11-21 指定：默认模式放宽限制。
    expect(defaultChatModeFor('claude')).toBe('bypassPermissions')
    expect(defaultChatModeFor('codex')).toBe('full-access')
    expect(defaultChatModeFor('opencode')).toBe('build')
  })

  it('isChatModeFor / chatModeSchemaFor 按引擎限制模式', () => {
    expect(isChatModeFor('claude', 'plan')).toBe(true)
    expect(isChatModeFor('claude', 'full-access')).toBe(false)
    expect(isChatModeFor('codex', 'full-access')).toBe(true)
    expect(isChatModeFor('codex', 'build')).toBe(false)
    expect(isChatModeFor('opencode', 'orchestrator')).toBe(true)
    expect(isChatModeFor('opencode', 'build')).toBe(true)
    expect(isChatModeFor('opencode', 'acceptEdits')).toBe(false)

    expect(chatModeSchemaFor('codex').safeParse('read-only').success).toBe(true)
    expect(chatModeSchemaFor('codex').safeParse('plan').success).toBe(false)
  })

  it('host 握手版本固定为 1，lastSeq 非负', () => {
    expect(HOST_PROTO).toBe(1)
    expect(hostHelloSchema.safeParse({ hostProto: HOST_PROTO, chatId, engine: 'claude', lastSeq: 0 }).success).toBe(
      true,
    )
    expect(hostHelloSchema.safeParse({ hostProto: 0, chatId, engine: 'claude', lastSeq: 0 }).success).toBe(
      false,
    )
    expect(hostHelloSchema.safeParse({ hostProto: 1, chatId, engine: 'gemini', lastSeq: 0 }).success).toBe(
      false,
    )
    expect(
      hostHelloSchema.safeParse({ hostProto: 1, chatId, engine: 'claude', lastSeq: -1 }).success,
    ).toBe(false)
  })
})

describe('chat.create 的 engine/mode 匹配', () => {
  it('mode 缺省时取该引擎默认值（schema 允许省略）', () => {
    for (const engine of CHAT_ENGINES) {
      expect(chatCreateBodySchema.safeParse({ engine, cwd: '/tmp' }).success).toBe(true)
      expect(
        chatCreateBodySchema.safeParse({ engine, cwd: '/tmp', mode: defaultChatModeFor(engine) })
          .success,
      ).toBe(true)
    }
  })

  it('engine 与 mode 不匹配时被拒', () => {
    expect(chatCreateBodySchema.safeParse({ engine: 'claude', cwd: '/tmp', mode: 'build' }).success).toBe(
      false,
    )
    expect(
      chatCreateBodySchema.safeParse({ engine: 'codex', cwd: '/tmp', mode: 'acceptEdits' }).success,
    ).toBe(false)
    expect(
      chatCreateBodySchema.safeParse({ engine: 'opencode', cwd: '/tmp', mode: 'full-access' }).success,
    ).toBe(false)
  })

  it('ChatSummary 也校验 engine 与 mode 匹配', () => {
    expect(chatSummarySchema.safeParse(summary).success).toBe(true)
    expect(chatSummarySchema.safeParse({ ...summary, mode: 'build' }).success).toBe(false)
    expect(chatSummarySchema.safeParse({ ...summary, pendingApprovals: -1 }).success).toBe(false)
    expect(
      chatSummarySchema.safeParse({ ...summary, pendingApprovals: undefined }).success,
    ).toBe(false)
    expect(chatSummarySchema.safeParse({ ...summary, engineVersion: '' }).success).toBe(false)
  })
})

describe.each(chatReqCases)('broker req $op', testCase => {
  it('接受合法请求与响应', () => {
    expect(parseBrokerFrame(JSON.stringify(reqFrame(testCase.op, testCase.body))).ok).toBe(true)
    expect(
      parseBrokerResponse(testCase.op, JSON.stringify(resFrame(9, testCase.response))).ok,
    ).toBe(true)
  })

  it('拒绝非法 body 与多余字段', () => {
    expect(parseBrokerFrame(JSON.stringify(reqFrame(testCase.op, testCase.invalid))).ok).toBe(false)
    expect(
      parseBrokerFrame(
        JSON.stringify(reqFrame(testCase.op, { ...(testCase.body as object), __extra: true })),
      ).ok,
    ).toBe(false)
  })
})

describe.each(chatReqCases)('ui req $op', testCase => {
  const uiOp = testCase.op as UiReqOp
  it('UI body 追加 deviceId，响应同构', () => {
    expect(parseUiFrame(JSON.stringify(reqFrame(uiOp, withDevice(testCase.body)))).ok).toBe(true)
    expect(parseUiResponse(uiOp, JSON.stringify(resFrame(9, testCase.response))).ok).toBe(true)
    expect(parseUiFrame(JSON.stringify(reqFrame(uiOp, testCase.body))).ok).toBe(false)
    expect(parseUiFrame(JSON.stringify(reqFrame(uiOp, withDevice(testCase.invalid)))).ok).toBe(false)
  })
})

describe('chat.event 判别联合', () => {
  it('每个分支都能作为 broker/ui 的 chat.event 解析', () => {
    for (const event of chatEvents) {
      expect(chatEventSchema.safeParse(event).success).toBe(true)
      const brokerBody = { chatId, seq: 1, event }
      expect(parseBrokerFrame(JSON.stringify(evtFrame('chat.event', brokerBody))).ok).toBe(true)
      expect(
        parseUiFrame(JSON.stringify(evtFrame('chat.event', withDevice(brokerBody)))).ok,
      ).toBe(true)
    }
  })

  it('回放帧带 subscriptionId，实时帧不带；broker 与 UI body 都接受', () => {
    const replay = { chatId, seq: 1, event: chatEvents[0], subscriptionId: 'sub-1' }
    expect(chatEventBodySchema.safeParse(replay).success).toBe(true)
    expect(parseBrokerFrame(JSON.stringify(evtFrame('chat.event', replay))).ok).toBe(true)
    expect(parseUiFrame(JSON.stringify(evtFrame('chat.event', withDevice(replay)))).ok).toBe(true)

    const live = { chatId, seq: 2, event: chatEvents[0] }
    expect('subscriptionId' in live).toBe(false)
    expect(chatEventBodySchema.safeParse(live).success).toBe(true)
    expect(parseBrokerFrame(JSON.stringify(evtFrame('chat.event', live))).ok).toBe(true)
  })

  it('未知判别值、非法状态与多余字段被拒绝', () => {
    expect(chatEventBodySchema.safeParse({ chatId, seq: 1, event: { type: 'bogus' } }).success).toBe(
      false,
    )
    expect(
      chatEventBodySchema.safeParse({ chatId, seq: 1, event: { type: 'turn_state', state: 'paused' } })
        .success,
    ).toBe(false)
    expect(
      chatEventBodySchema.safeParse({
        chatId,
        seq: 1,
        event: { type: 'tool_call', id: 't', name: 'Read', status: 'queued', summary: 'x' },
      }).success,
    ).toBe(false)
    expect(
      chatEventBodySchema.safeParse({
        chatId,
        seq: 1,
        event: { type: 'text_delta', text: 'x', extra: true },
      }).success,
    ).toBe(false)
    expect(chatEventBodySchema.safeParse({ chatId, seq: -1, event: chatEvents[0] }).success).toBe(false)
    // seq 从 1 开始；0 只用于「尚无事件 / 从头回放」。
    expect(chatEventBodySchema.safeParse({ chatId, seq: 0, event: chatEvents[0] }).success).toBe(false)
  })

  it('error 事件必须带 kind', () => {
    expect(chatEventSchema.safeParse({ type: 'error', kind: 'network', message: '不可达' }).success).toBe(
      true,
    )
    expect(chatEventSchema.safeParse({ type: 'error', kind: 'bogus', message: 'x' }).success).toBe(
      false,
    )
    expect(chatEventSchema.safeParse({ type: 'error', message: '缺少 kind' }).success).toBe(false)
  })

  it('turn_state 的 reason 取固定枚举，turnId 可选', () => {
    expect(
      chatEventSchema.safeParse({ type: 'turn_state', state: 'interrupted', reason: 'rejected' })
        .success,
    ).toBe(true)
    expect(
      chatEventSchema.safeParse({ type: 'turn_state', state: 'interrupted', reason: '用户停止' })
        .success,
    ).toBe(false)
    expect(
      chatEventSchema.safeParse({ type: 'turn_state', state: 'running', turnId: 'turn-1' }).success,
    ).toBe(true)
    expect(chatEventSchema.safeParse({ type: 'turn_state', state: 'running', turnId: 1 }).success).toBe(
      false,
    )
  })

  it('mode_changed 接受合法模式，拒绝空值', () => {
    expect(chatEventSchema.safeParse({ type: 'mode_changed', mode: 'plan' }).success).toBe(true)
    expect(chatEventSchema.safeParse({ type: 'mode_changed', mode: '' }).success).toBe(false)
  })

  it('增量文本有长度上限', () => {
    expect(
      chatEventSchema.safeParse({ type: 'text_delta', text: 'x'.repeat(MAX_CHAT_DELTA_CHARS) }).success,
    ).toBe(true)
    expect(
      chatEventSchema.safeParse({ type: 'text_delta', text: 'x'.repeat(MAX_CHAT_DELTA_CHARS + 1) })
        .success,
    ).toBe(false)
  })
})

describe('审批 schema', () => {
  it('requestId 必须是 <8 位 base36>-<自增>', () => {
    for (const requestId of ['abcd1234-1', '00000000-0', 'zzzz9999-12345']) {
      expect(
        chatApprovalRequestEventSchema.safeParse({ ...approvalRequest, requestId }).success,
      ).toBe(true)
    }
    for (const requestId of ['req-1', 'ABCD1234-1', 'abcd123-1', 'abcd1234-', 'abcd1234-1a']) {
      expect(
        chatApprovalRequestEventSchema.safeParse({ ...approvalRequest, requestId }).success,
      ).toBe(false)
    }
  })

  it('choices 不能为空且不能重复', () => {
    expect(
      chatApprovalRequestEventSchema.safeParse({ ...approvalRequest, choices: [] }).success,
    ).toBe(false)
    expect(
      chatApprovalRequestEventSchema.safeParse({
        ...approvalRequest,
        choices: ['once', 'once'],
      }).success,
    ).toBe(false)
    expect(
      chatApprovalRequestEventSchema.safeParse({ ...approvalRequest, choices: ['once'] }).success,
    ).toBe(true)
  })

  it('summary ≤ 500、command ≤ 4000、kind 固定枚举', () => {
    expect(
      chatApprovalRequestEventSchema.safeParse({
        ...approvalRequest,
        summary: 'x'.repeat(500),
        command: 'y'.repeat(4000),
      }).success,
    ).toBe(true)
    expect(
      chatApprovalRequestEventSchema.safeParse({ ...approvalRequest, summary: 'x'.repeat(501) })
        .success,
    ).toBe(false)
    expect(
      chatApprovalRequestEventSchema.safeParse({ ...approvalRequest, command: 'y'.repeat(4001) })
        .success,
    ).toBe(false)
    expect(
      chatApprovalRequestEventSchema.safeParse({ ...approvalRequest, kind: 'shell' }).success,
    ).toBe(false)
  })

  it('单个 approval_req 编码后不超过 8 KiB', () => {
    expect(
      chatApprovalRequestEventSchema.safeParse({
        ...approvalRequest,
        target: `/tmp/${'d'.repeat(4000)}`,
        command: 'y'.repeat(4000),
        summary: 'x'.repeat(500),
      }).success,
    ).toBe(false)
    expect(
      encodedJsonBytes({ ...approvalRequest, target: '/tmp/x' }),
    ).toBeLessThanOrEqual(MAX_APPROVAL_REQUEST_BYTES)
  })

  it('approval_res 在 decided 时必须带 decision', () => {
    expect(
      chatApprovalResponseEventSchema.safeParse({
        type: 'approval_res',
        requestId: 'abcd1234-1',
        status: 'decided',
        by: 'user',
      }).success,
    ).toBe(false)
    expect(
      chatApprovalResponseEventSchema.safeParse({
        type: 'approval_res',
        requestId: 'abcd1234-1',
        status: 'decided',
        decision: 'once',
        by: 'user',
      }).success,
    ).toBe(true)
    expect(
      chatApprovalResponseEventSchema.safeParse({
        type: 'approval_res',
        requestId: 'abcd1234-1',
        status: 'expired',
        by: 'host',
        note: '引擎重启',
      }).success,
    ).toBe(true)
    expect(
      chatApprovalResponseEventSchema.safeParse({
        type: 'approval_res',
        requestId: 'abcd1234-1',
        status: 'expired',
        decision: 'reject',
        by: 'host',
      }).success,
    ).toBe(false)
  })
})

describe('snapshot 与订阅响应', () => {
  it('pending 在序列化往返后完整保留', () => {
    const snapshot = {
      type: 'snapshot',
      baseSeq: 9,
      messages: [{ role: 'user', text: '你好', at }],
      pending: [approvalRequest],
      turnState: 'running',
      mode: 'bypassPermissions',
      truncated: true,
    }
    const parsed = chatSnapshotEventSchema.parse(snapshot)
    const roundTripped = JSON.parse(JSON.stringify(parsed)) as unknown
    expect(roundTripped).toEqual(snapshot)
    expect(chatEventSchema.safeParse(roundTripped).success).toBe(true)
  })

  it('snapshot 缺少 pending/turnState/mode/truncated 时被拒', () => {
    const base = {
      type: 'snapshot',
      baseSeq: 9,
      messages: [],
      pending: [],
      turnState: 'idle',
      mode: 'plan',
      truncated: false,
    }
    for (const key of ['baseSeq', 'messages', 'pending', 'turnState', 'mode', 'truncated']) {
      const rest = { ...(base as Record<string, unknown>) }
      delete rest[key]
      expect(chatSnapshotEventSchema.safeParse(rest).success).toBe(false)
    }
    expect(chatSnapshotEventSchema.safeParse({ ...base, baseSeq: 0 }).success).toBe(false)
    expect(
      chatSnapshotEventSchema.safeParse({
        ...base,
        messages: new Array(201).fill(base.messages[0]),
      }).success,
    ).toBe(false)
    expect(
      chatSnapshotEventSchema.safeParse({
        ...base,
        pending: new Array(MAX_PENDING_APPROVALS + 1).fill(approvalRequest),
      }).success,
    ).toBe(false)
  })

  it('snapshot.draft 表示进行中的草稿', () => {
    const base = {
      type: 'snapshot',
      baseSeq: 9,
      messages: [],
      pending: [],
      turnState: 'running',
      mode: 'plan',
      truncated: false,
    }
    expect(
      chatSnapshotEventSchema.safeParse({
        ...base,
        draft: { turnId: 'turn-1', text: '半截', truncated: true },
      }).success,
    ).toBe(true)
    expect(
      chatSnapshotEventSchema.safeParse({
        ...base,
        draft: { text: '缺少 turnId', truncated: false },
      }).success,
    ).toBe(false)
  })

  it('chat.list 单页最多 200 条，nextCursor 分页', () => {
    expect(
      chatListResponseSchema.safeParse({
        chats: new Array(200).fill(summary),
        nextCursor: 'next',
      }).success,
    ).toBe(true)
    expect(
      chatListResponseSchema.safeParse({ chats: new Array(201).fill(summary) }).success,
    ).toBe(false)
    expect(chatListResponseSchema.safeParse({ chats: [] }).success).toBe(true)
  })

  it('ChatSummary 可带 closedAt；turn_state 支持 user_close', () => {
    expect(
      chatSummarySchema.safeParse({ ...summary, closedAt: at }).success,
    ).toBe(true)
    expect(
      chatEventSchema.safeParse({ type: 'turn_state', state: 'interrupted', reason: 'user_close' })
        .success,
    ).toBe(true)
  })

  it('chat.subscribe 响应含 subscriptionId、summary 与 replayTo', () => {
    expect(
      chatSubscribeResponseSchema.safeParse({ subscriptionId: 'sub-1', summary, replayTo: 42 })
        .success,
    ).toBe(true)
    expect(chatSubscribeResponseSchema.safeParse({ summary, replayTo: 42 }).success).toBe(false)
    expect(
      chatSubscribeResponseSchema.safeParse({ subscriptionId: 'sub-1', summary, replayTo: -1 })
        .success,
    ).toBe(false)
  })
})

describe('图片附件（chat.images.v1）', () => {
  const image = { kind: 'image', path: '/home/user/.cache/starhive/chat-images/a.png', mimeType: 'image/png' }

  it('chat.send 接受图片附件，且纯图片消息允许空文本', () => {
    expect(chatSendBodySchema.safeParse({ chatId, text: '看图', attachments: [image] }).success).toBe(true)
    expect(chatSendBodySchema.safeParse({ chatId, text: '', attachments: [image] }).success).toBe(true)
    expect(
      chatSendBodySchema.safeParse({ chatId, text: '', attachments: [{ ...image, path: '~/a.png' }] })
        .success,
    ).toBe(true)
    expect(
      uiChatSendBodySchema.safeParse({ deviceId: 'dev-1', chatId, text: '', attachments: [image] }).success,
    ).toBe(true)
  })

  it('无图片时文本仍不得为空；图片数量有上限', () => {
    expect(chatSendBodySchema.safeParse({ chatId, text: '' }).success).toBe(false)
    expect(
      chatSendBodySchema.safeParse({ chatId, text: '', attachments: [{ kind: 'file', path: 'a.ts' }] })
        .success,
    ).toBe(false)
    expect(
      uiChatSendBodySchema.safeParse({ deviceId: 'dev-1', chatId, text: '' }).success,
    ).toBe(false)
    const many = Array.from({ length: MAX_CHAT_IMAGES_PER_MESSAGE + 1 }, () => image)
    expect(chatSendBodySchema.safeParse({ chatId, text: 'x', attachments: many }).success).toBe(false)
  })

  it('图片附件必须带 mimeType 与绝对路径，且不得带行号/文本；非图片不得带 mimeType', () => {
    const { mimeType: _omit, ...noMime } = image
    expect(chatAttachmentSchema.safeParse(noMime).success).toBe(false)
    expect(chatAttachmentSchema.safeParse({ ...image, path: 'rel/a.png' }).success).toBe(false)
    expect(chatAttachmentSchema.safeParse({ ...image, mimeType: 'image/svg+xml' }).success).toBe(false)
    expect(chatAttachmentSchema.safeParse({ ...image, startLine: 1 }).success).toBe(false)
    expect(chatAttachmentSchema.safeParse({ ...image, text: 'x' }).success).toBe(false)
    expect(
      chatAttachmentSchema.safeParse({ kind: 'file', path: 'a.png', mimeType: 'image/png' }).success,
    ).toBe(false)
  })

  it('downgradeChatEventImages 把 message/snapshot 里的图片降级为 file，其余原样返回', () => {
    const message = { role: 'user', text: '', at, attachments: [image, { kind: 'file', path: 'a.ts' }] } as const
    const event = chatEventSchema.parse({ type: 'message', message })
    const downgraded = downgradeChatEventImages(event)
    expect(downgraded).toEqual({
      type: 'message',
      message: { ...message, attachments: [{ kind: 'file', path: image.path }, { kind: 'file', path: 'a.ts' }] },
    })
    // 降级结果不含任何新字段/新枚举，旧 schema（只认 file/selection）可解析。
    expect(JSON.stringify(downgraded)).not.toContain('"kind":"image"')
    expect(JSON.stringify(downgraded)).not.toContain('mimeType')

    const snapshot = chatEventSchema.parse({
      type: 'snapshot',
      baseSeq: 3,
      messages: [message],
      pending: [],
      turnState: 'idle',
      mode: 'bypassPermissions',
      truncated: false,
    })
    const downgradedSnapshot = downgradeChatEventImages(snapshot)
    expect(downgradedSnapshot.type === 'snapshot' && downgradedSnapshot.messages[0]?.attachments).toEqual([
      { kind: 'file', path: image.path },
      { kind: 'file', path: 'a.ts' },
    ])

    const plain = chatEventSchema.parse({ type: 'message', message: { role: 'user', text: 'hi', at } })
    expect(downgradeChatEventImages(plain)).toBe(plain)
  })
})
