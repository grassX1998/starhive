import { describe, expect, expectTypeOf, it } from 'vitest'

import {
  isUiOpFrom,
  parseUiFrame,
  parseUiResponse,
  type DesktopAttentionNotificationPayload,
  type DesktopNotificationTarget,
  type DesktopUpdateState,
  type GatewayInfoResponse,
  type GatewayTailnetInfo,
  type GatewayTlsInfo,
  type GatewayWorkspaceInfo,
  type GitWorktreeInfo,
  type UiEvtOp,
  type UiReqBody,
  type UiReqOp,
} from './index.js'

const createdAt = '2026-11-15T03:00:00.000Z'
const finishedAt = '2026-11-15T03:05:00.000Z'

const metrics = {
  cpuLoad: { load1: 0.1, load5: 0.2, load15: 0.3 },
  mem: { totalBytes: 1024, usedBytes: 512 },
  disk: { totalBytes: 2048, usedBytes: 1024 },
  uptimeSec: 3600,
}

const device = {
  deviceId: 'dev-1',
  hostname: 'devbox',
  os: 'linux',
  arch: 'x64',
  version: '0.1.0-abc12345',
  protocol: 1,
  status: 'online',
  lastSeenAt: createdAt,
  metrics,
  configRev: 3,
  update: { updateId: 'u1', phase: 'committed', result: 'succeeded' },
}

const engines = {
  codex: { status: 'missing' },
  dsh: { status: 'failed', error: '下载超时' },
}

const chatSummary = {
  chatId: 'a1b2c3d4e5f6',
  engine: 'agy',
  cwd: '/home/user/project',
  mode: 'bypassPermissions',
  turnState: 'idle',
  pendingApprovals: 0,
  createdAt,
  updatedAt: createdAt,
  lastSeq: 6,
}

const update = {
  updateId: 'u1',
  target: 'dev-1',
  from: '0.1.0-abc12345',
  to: '0.2.0-def67890',
  status: 'succeeded',
  createdAt,
  finishedAt,
  detail: 'ok',
}

interface ReqCase {
  op: UiReqOp
  body: unknown
  response: unknown
  invalid: unknown
}

const uiReqCases: ReqCase[] = [
  {
    op: 'devices.subscribe',
    body: { deviceIds: ['dev-1'] },
    response: { devices: [device] },
    invalid: { deviceIds: 'dev-1' },
  },
  {
    op: 'resume',
    body: {
      deviceIds: ['dev-1'],
      updateIds: ['u1'],
      terminals: [{ deviceId: 'dev-1', session: 'main', cols: 80, rows: 24 }],
    },
    response: {
      devices: [device],
      updates: [update],
      terminals: [{ deviceId: 'dev-1', session: 'main', channel: 2 }],
    },
    invalid: {
      terminals: [{ deviceId: 'dev-1', session: 'main', cols: 80 }],
    },
  },
  {
    op: 'term.open',
    body: { deviceId: 'dev-1', session: 'main', cols: 80, rows: 24 },
    response: { channel: 2 },
    invalid: { deviceId: 'dev-1', session: 'main', cols: 0, rows: 24 },
  },
  {
    op: 'term.resize',
    body: { channel: 2, cols: 100, rows: 40 },
    response: {},
    invalid: { channel: -1, cols: 100, rows: 40 },
  },
  {
    op: 'term.close',
    body: { channel: 2 },
    response: {},
    invalid: { channel: '2' },
  },
]

interface EvtCase {
  op: UiEvtOp
  body: unknown
  invalid: unknown
}

const uiEvtCases: EvtCase[] = [
  {
    op: 'device.status',
    body: { device },
    invalid: { device: { ...device, status: 'sleeping' } },
  },
  {
    op: 'device.removed',
    body: { deviceId: 'dev-1' },
    invalid: { deviceId: '' },
  },
  {
    op: 'exec.output',
    body: { deviceId: 'dev-1', execId: 'e1', stream: 'stdout', data: 'hi\n', truncated: false },
    invalid: { deviceId: 'dev-1', execId: 'e1', stream: 'stdin', data: 'hi\n' },
  },
  {
    op: 'exec.exit',
    body: { deviceId: 'dev-1', execId: 'e1', code: 0, signal: null, reason: 'exited' },
    invalid: { deviceId: 'dev-1', execId: 'e1', code: 0, signal: null, reason: 'done' },
  },
  {
    op: 'term.closed',
    body: { channel: 2, reason: 'slow_consumer' },
    invalid: { channel: 2, reason: 'user_closed' },
  },
  {
    op: 'update.status',
    body: { update },
    invalid: { update: { ...update, status: 'bogus' } },
  },
  {
    op: 'projects',
    body: {
      projects: [{ deviceId: 'dev-1', path: '/home/dev/repo', addedAt: createdAt }],
    },
    invalid: { projects: [{ deviceId: 'dev-1', path: '/repo', addedAt: 'yesterday' }] },
  },
  {
    op: 'chats.changed',
    body: { deviceId: 'dev-1' },
    invalid: { deviceId: '' },
  },
  {
    op: 'engines.status',
    body: { deviceId: 'dev-1', engines },
    invalid: { deviceId: 'dev-1', engines: { codex: { status: 'bad' } } },
  },
  {
    op: 'agentConfig.changed',
    body: { rev: 4 },
    invalid: { rev: -1 },
  },
  {
    op: 'agentConfig.deviceStatus',
    body: { deviceId: 'dev-1', appliedRev: 4, pendingRev: 5 },
    invalid: {
      deviceId: 'dev-1',
      error: { kind: 'auth', message: '' },
    },
  },
]

const reqFrame = (op: string, body: unknown, id: string | number = 1): unknown => ({
  t: 'req',
  id,
  op,
  body,
})

const evtFrame = (op: string, body: unknown): unknown => ({ t: 'evt', op, body })

const resFrame = (id: string | number, body: unknown): unknown => ({
  t: 'res',
  id,
  ok: true,
  body,
})

describe.each(uiReqCases)('ui req $op', testCase => {
  it('接受合法请求帧', () => {
    const result = parseUiFrame(JSON.stringify(reqFrame(testCase.op, testCase.body)))
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.frame).toEqual(reqFrame(testCase.op, testCase.body))
    }
  })

  it('拒绝类型错误的 body', () => {
    const result = parseUiFrame(JSON.stringify(reqFrame(testCase.op, testCase.invalid)))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('BAD_REQUEST')
    }
  })

  it('拒绝 body 多余字段（strict）', () => {
    const body = { ...(testCase.body as Record<string, unknown>), __extra: true }
    expect(parseUiFrame(JSON.stringify(reqFrame(testCase.op, body))).ok).toBe(false)
  })

  it('接受合法响应帧并可按 op 校验', () => {
    const text = JSON.stringify(resFrame(9, testCase.response))
    expect(parseUiFrame(text).ok).toBe(true)
    const typed = parseUiResponse(testCase.op, text)
    expect(typed.ok).toBe(true)
    if (typed.ok && typed.frame.ok) {
      expect(typed.frame.body).toEqual(testCase.response)
    }
  })

  it('拒绝不匹配 op 的响应 body', () => {
    const typed = parseUiResponse(
      testCase.op,
      JSON.stringify(resFrame(9, { garbage: true })),
    )
    expect(typed.ok).toBe(false)
  })

  it('前向兼容：非空响应体自动剥离未知字段', () => {
    const base = testCase.response as Record<string, unknown>
    if (Object.keys(base).length === 0) return
    const typed = parseUiResponse(
      testCase.op,
      JSON.stringify(resFrame(9, { ...base, __futureField: 'v99' })),
    )
    expect(typed.ok).toBe(true)
    if (typed.ok && typed.frame.ok) {
      expect(typed.frame.body).toEqual(testCase.response)
    }
  })
})

describe.each(uiEvtCases)('ui evt $op', testCase => {
  it('接受合法事件帧', () => {
    const result = parseUiFrame(JSON.stringify(evtFrame(testCase.op, testCase.body)))
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.frame).toEqual(evtFrame(testCase.op, testCase.body))
    }
  })

  it('拒绝类型错误的 body', () => {
    expect(parseUiFrame(JSON.stringify(evtFrame(testCase.op, testCase.invalid))).ok).toBe(false)
  })

  it('前向兼容：忽略并剥离事件 body 未知字段（strip）', () => {
    const body = { ...(testCase.body as Record<string, unknown>), __extra: true }
    const result = parseUiFrame(JSON.stringify(evtFrame(testCase.op, body)))
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.frame).toEqual(evtFrame(testCase.op, testCase.body))
    }
  })
})

describe('ui 帧信封', () => {
  it('拒绝未知 op 与 kind 不匹配', () => {
    expect(parseUiFrame(JSON.stringify(reqFrame('nope', {}))).ok).toBe(false)
    expect(parseUiFrame(JSON.stringify(evtFrame('resume', uiReqCases[1]!.body))).ok).toBe(false)
    expect(parseUiFrame(JSON.stringify(reqFrame('update.status', uiEvtCases[4]!.body))).ok).toBe(
      false,
    )
  })

  it('拒绝非 JSON 与信封多余字段', () => {
    expect(parseUiFrame('not json').ok).toBe(false)
    const extra = { ...(evtFrame('term.closed', { channel: 1, reason: 'client_closed' }) as object), id: 1 }
    expect(parseUiFrame(JSON.stringify(extra)).ok).toBe(false)
  })

  it('接受错误响应并在 parseUiResponse 中放行', () => {
    const text = JSON.stringify({
      t: 'res',
      id: 'abc',
      ok: false,
      error: { code: 'BROKER_DISCONNECTED', message: 'offline' },
    })
    expect(parseUiFrame(text).ok).toBe(true)
    expect(parseUiResponse('term.open', text).ok).toBe(true)
  })

  it('withDeviceId / withDeviceIdChat 保留精确请求体类型且统一导出共享契约', () => {
    expectTypeOf<UiReqBody<'fs.watch'>>().toEqualTypeOf<{ deviceId: string; path: string }>()
    expectTypeOf<UiReqBody<'fs.unwatch'>>().toEqualTypeOf<{ deviceId: string; watchId: string }>()
    expectTypeOf<UiReqBody<'chat.subscribe'>>().toEqualTypeOf<{
      deviceId: string
      chatId: string
      fromSeq: number
      subscriptionId?: string | undefined
    }>()
    expectTypeOf<UiReqBody<'git.branchRename'>>().toEqualTypeOf<{
      deviceId: string
      root: string
      oldBranch: string
      newBranch: string
    }>()
    expectTypeOf<Extract<DesktopNotificationTarget, { kind: 'bot' }>>().toMatchTypeOf<{
      kind: 'bot'
      botId: string
      reportSeq?: number
      confirmationId?: string
      chatId?: string
    }>()
    expectTypeOf<DesktopAttentionNotificationPayload['channel']>().toEqualTypeOf<
      'confirmations' | 'decisions' | 'replies' | undefined
    >()
    expectTypeOf<DesktopUpdateState['status']>().toEqualTypeOf<
      'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error'
    >()
    expectTypeOf<GatewayInfoResponse['tls']>().toEqualTypeOf<GatewayTlsInfo | undefined>()
    expectTypeOf<GatewayInfoResponse['tailnet']>().toEqualTypeOf<GatewayTailnetInfo | undefined>()
    expectTypeOf<GatewayInfoResponse['workspace']>().toEqualTypeOf<GatewayWorkspaceInfo | undefined>()
    expectTypeOf<GitWorktreeInfo['path']>().toEqualTypeOf<string>()
  })
})

describe('ui op 方向', () => {
  it('req 只由浏览器发起，evt 只由 gateway 推送', () => {
    expect(isUiOpFrom('resume', 'browser')).toBe(true)
    expect(isUiOpFrom('resume', 'gateway')).toBe(false)
    expect(isUiOpFrom('device.status', 'gateway')).toBe(true)
    expect(isUiOpFrom('device.status', 'browser')).toBe(false)
    expect(isUiOpFrom('chats.changed', 'gateway')).toBe(true)
    expect(isUiOpFrom('engines.status', 'gateway')).toBe(true)
    expect(isUiOpFrom('agentConfig.changed', 'gateway')).toBe(true)
    expect(isUiOpFrom('agentConfig.deviceStatus', 'gateway')).toBe(true)
  })
})

describe('resume 扩展（v2 可选字段）', () => {
  const legacyBody = {
    deviceIds: ['dev-1'],
    terminals: [{ deviceId: 'dev-1', session: 'main', cols: 80, rows: 24 }],
  }
  const legacyResponse = {
    devices: [device],
    updates: [],
    terminals: [{ deviceId: 'dev-1', session: 'main', channel: 2 }],
  }

  it('旧 Web 的 resume 请求/响应继续可用（不含 watches/chats）', () => {
    expect(parseUiFrame(JSON.stringify(reqFrame('resume', legacyBody))).ok).toBe(true)
    expect(parseUiResponse('resume', JSON.stringify(resFrame(9, legacyResponse))).ok).toBe(true)
  })

  it('新 resume 请求可携带 watches 与 chats', () => {
    const body = {
      ...legacyBody,
      watches: [{ deviceId: 'dev-1', path: '/home/user/a.ts' }],
      chats: [{ deviceId: 'dev-1', chatId: 'a1b2c3d4e5f6', fromSeq: 12 }],
    }
    expect(parseUiFrame(JSON.stringify(reqFrame('resume', body))).ok).toBe(true)
    expect(
      parseUiFrame(
        JSON.stringify(reqFrame('resume', { chats: [{ deviceId: 'dev-1', chatId: 'BAD', fromSeq: 0 }] })),
      ).ok,
    ).toBe(false)
    expect(
      parseUiFrame(JSON.stringify(reqFrame('resume', { watches: [{ deviceId: 'dev-1' }] }))).ok,
    ).toBe(false)
  })

  it('新 resume 响应可回传 watch/chat 结果与失败原因', () => {
    const response = {
      ...legacyResponse,
      watches: [{ deviceId: 'dev-1', path: '/home/user/a.ts', watchId: 'w-1' }],
      failedWatches: [
        {
          deviceId: 'dev-1',
          path: '/home/user/b.ts',
          error: { code: 'NOT_FOUND', message: 'gone' },
        },
      ],
      chats: [
        {
          deviceId: 'dev-1',
          chatId: 'a1b2c3d4e5f6',
          subscriptionId: 'sub-1',
          summary: chatSummary,
          replayTo: 6,
        },
      ],
      failedChats: [
        {
          deviceId: 'dev-1',
          chatId: 'a1b2c3d4e5f7',
          error: { code: 'BROKER_DISCONNECTED', message: 'offline' },
        },
      ],
    }
    const parsed = parseUiResponse('resume', JSON.stringify(resFrame(9, response)))
    expect(parsed.ok).toBe(true)
    if (parsed.ok && parsed.frame.ok) {
      expect(parsed.frame.body).toEqual(response)
    }
  })
})
