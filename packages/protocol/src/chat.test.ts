import { describe, expect, it } from 'vitest'

import {
  CHAT_ENGINES,
  CHAT_MODES,
  HOST_PROTO,
  MAX_CHAT_DELTA_CHARS,
  chatEventBodySchema,
  chatEventSchema,
  chatIdSchema,
  chatSummarySchema,
  hostHelloSchema,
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
  mode: 'ask',
  title: '修复断线审批恢复',
  turnState: 'running',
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
    body: { engine: 'claude', cwd: '/home/user/project', mode: 'ask' },
    response: { chatId },
    invalid: { engine: 'gemini', cwd: '/home/user/project', mode: 'ask' },
  },
  {
    op: 'chat.list',
    body: {},
    response: { chats: [summary] },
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
    body: { chatId, requestId: 'req-1', decision: 'once' },
    response: {},
    invalid: { chatId, requestId: 'req-1', decision: 'always' },
  },
  {
    op: 'chat.setMode',
    body: { chatId, mode: 'autoEdit' },
    response: {},
    invalid: { chatId, mode: 'acceptEdits' },
  },
  {
    op: 'chat.subscribe',
    body: { chatId, fromSeq: 0 },
    response: {},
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
  {
    type: 'approval_req',
    requestId: 'req-1',
    summary: '运行测试命令',
    tool: 'Bash',
    target: 'pnpm test',
  },
  { type: 'approval_res', requestId: 'req-1', decision: 'session', by: 'host' },
  { type: 'turn_state', state: 'interrupted', reason: '用户停止' },
  { type: 'gap', fromSeq: 10, toSeq: 13, reason: 'OpenCode 事件流断线' },
  { type: 'snapshot', baseSeq: 100, messages: [{ role: 'user', text: '你好', at }] },
  { type: 'message', message: { role: 'assistant', text: '完成', at } },
  { type: 'error', message: '凭据缺失，请先登录 Claude' },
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

  it('引擎与模式枚举', () => {
    expect(CHAT_ENGINES).toEqual(['claude', 'codex', 'opencode'])
    expect(CHAT_MODES).toEqual(['ask', 'autoEdit', 'readOnly'])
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

  it('增量文本有长度上限', () => {
    expect(
      chatEventSchema.safeParse({ type: 'text_delta', text: 'x'.repeat(MAX_CHAT_DELTA_CHARS) }).success,
    ).toBe(true)
    expect(
      chatEventSchema.safeParse({ type: 'text_delta', text: 'x'.repeat(MAX_CHAT_DELTA_CHARS + 1) })
        .success,
    ).toBe(false)
  })

  it('chat.list 的对话摘要结构', () => {
    expect(chatSummarySchema.safeParse(summary).success).toBe(true)
    expect(chatSummarySchema.safeParse({ ...summary, lastSeq: -1 }).success).toBe(false)
    expect(chatSummarySchema.safeParse({ ...summary, chatId: 'BAD' }).success).toBe(false)
  })
})
