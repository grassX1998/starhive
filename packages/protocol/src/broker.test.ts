import { describe, expect, it } from 'vitest'

import {
  ENGINE_LOCK,
  FEATURE_HEADER,
  brokerUpdateBodySchema,
  formatFeatureHeader,
  helloResponseSchema,
  negotiateFeatures,
  parseBrokerFrame,
  parseBrokerResponse,
  parseFeatureHeader,
  type BrokerEvtOp,
  type BrokerReqOp,
} from './index.js'

const connGen = 7
const createdAt = '2026-11-15T03:00:00.000Z'

const metrics = {
  cpuLoad: { load1: 0.1, load5: 0.2, load15: 0.3 },
  mem: { totalBytes: 1024, usedBytes: 512 },
  disk: { totalBytes: 2048, usedBytes: 1024 },
  uptimeSec: 3600,
}

const session = {
  name: 'main',
  kind: 'shell',
  cwd: '/home/dev',
  createdAt,
  pid: 4242,
  attachedClients: 1,
}

const engines = {
  codex: { status: 'missing' },
}

const effectiveConfig = {
  rev: 3,
  updatedAt: createdAt,
  deviceId: 'dev-1',
  engines: {
    agy: { enabled: true, authMode: 'subscription' as const },
    codex: { enabled: true, authMode: 'provider' as const, providerId: 'magpie', defaultModel: 'main' },
    dsh: { enabled: true, authMode: 'provider' as const, providerId: 'magpie' },
  },
  providers: [
    {
      id: 'magpie',
      name: 'magpie',
      baseUrl: 'http://192.0.2.23:3425',
      keySecret: { secretId: 'magpie-key' },
    },
  ],
  instructions: { text: '全局指令' },
  skills: [],
  mcp: [],
}

const importScan = {
  scanId: 'scan-1',
  skills: [],
  mcp: [],
  agents: [],
  plugins: [],
  hooks: [],
}

interface ReqCase {
  op: BrokerReqOp
  body: unknown
  response: unknown
  invalid: unknown
}

const brokerReqCases: ReqCase[] = [
  {
    op: 'hello',
    body: {
      protocol: 1,
      version: '0.1.0-abc12345',
      hostname: 'devbox',
      os: 'linux',
      arch: 'x64',
      update: { updateId: 'u1', phase: 'committed', result: 'succeeded' },
    },
    response: {
      connGen,
      config: { rev: 3, params: { heartbeatIntervalMs: 5000 } },
    },
    invalid: {
      protocol: '1',
      version: '0.1.0-abc12345',
      hostname: 'devbox',
      os: 'linux',
      arch: 'x64',
    },
  },
  {
    op: 'heartbeat',
    body: { metrics, engines },
    response: {},
    invalid: { metrics: { ...metrics, uptimeSec: 'long' } },
  },
  {
    op: 'exec.start',
    body: {
      execId: 'e1',
      cmd: 'echo hi',
      cwd: '/tmp',
      timeoutMs: 1000,
      env: { A: '1' },
    },
    response: { execId: 'e1' },
    invalid: { execId: 'e1', cmd: 'echo hi', timeoutMs: 0 },
  },
  {
    op: 'exec.kill',
    body: { execId: 'e1' },
    response: {},
    invalid: { execId: 5 },
  },
  {
    op: 'session.list',
    body: {},
    response: { sessions: [session] },
    invalid: { sessions: [] },
  },
  {
    op: 'session.create',
    body: { kind: 'shell', cwd: '/home/dev', name: 'main' },
    response: { session },
    invalid: { kind: 'bash', cwd: '/home/dev' },
  },
  {
    op: 'session.kill',
    body: { name: 'main' },
    response: {},
    invalid: { name: '' },
  },
  {
    op: 'term.open',
    body: { channel: 1, session: 'main', cols: 80, rows: 24 },
    response: {},
    invalid: { channel: -1, session: 'main', cols: 80, rows: 24 },
  },
  {
    op: 'term.resize',
    body: { channel: 1, cols: 100, rows: 40 },
    response: {},
    invalid: { channel: 1, cols: 100, rows: 0 },
  },
  {
    op: 'term.close',
    body: { channel: 1 },
    response: {},
    invalid: { channel: 4294967296 },
  },
  {
    op: 'broker.update',
    body: { updateId: 'u1', version: '0.2.0-def67890' },
    response: {},
    invalid: { updateId: 'u1' },
  },
  {
    op: 'config.update',
    body: {
      rev: 4,
      params: { heartbeatIntervalMs: 5000, onlineTimeoutMs: 15000, maxWsBufferedBytes: 4194304 },
    },
    response: {},
    invalid: { rev: -1, params: {} },
  },
  {
    op: 'engines.ensure',
    body: { engine: 'codex', version: '0.162.1' },
    response: {},
    invalid: {
      engine: 'codex',
      version: '0.162.1',
      lock: ENGINE_LOCK.codex['linux-x64'],
    },
  },
  {
    op: 'engines.updateSystem',
    body: { engine: 'agy' },
    response: {},
    invalid: { engine: '../invalid' },
  },
  {
    op: 'agentConfig.scan',
    body: {},
    response: importScan,
    invalid: { deviceId: 'dev-1' },
  },
  {
    op: 'agentConfig.apply',
    body: {
      deliveryId: 'delivery-1',
      config: effectiveConfig,
      secrets: { 'magpie-key': 'secret-value' },
    },
    response: {},
    invalid: { config: effectiveConfig, secrets: { 'magpie-key': 1 } },
  },
  {
    op: 'agentConfig.blobGet',
    body: { sha256: 'a'.repeat(64), offset: 0, length: 1024 },
    response: { data: 'aGk=', eof: true, totalSize: 2 },
    invalid: { sha256: 'a'.repeat(64), offset: 0, length: 0 },
  },
  {
    op: 'agentConfig.scanBlobGet',
    body: { scanId: 'scan-1', sha256: 'a'.repeat(64), offset: 0, length: 1024 },
    response: { data: '', eof: true, totalSize: 0 },
    invalid: { scanId: 'scan-1', sha256: 'BAD', offset: 0, length: 1 },
  },
  {
    op: 'agentConfig.modelTest',
    body: {},
    response: { ok: true, latencyMs: 12 },
    invalid: { deviceId: 'dev-1' },
  },
]

interface EvtCase {
  op: BrokerEvtOp
  body: unknown
  invalid: unknown
}

const brokerEvtCases: EvtCase[] = [
  {
    op: 'exec.output',
    body: { execId: 'e1', stream: 'stdout', data: 'hi\n', truncated: false },
    invalid: { execId: 'e1', stream: 'stdin', data: 'hi\n' },
  },
  {
    op: 'exec.exit',
    body: { execId: 'e1', code: 0, signal: null, reason: 'exited' },
    invalid: { execId: 'e1', code: '0', signal: null, reason: 'exited' },
  },
  {
    op: 'term.closed',
    body: { channel: 3, reason: 'broker_offline' },
    invalid: { channel: 3, reason: 'done' },
  },
  {
    op: 'update.progress',
    body: { updateId: 'u1', phase: 'draining', detail: 'waiting for exec' },
    invalid: { updateId: 'u1', phase: 'download' },
  },
  {
    op: 'update.failed',
    body: { updateId: 'u1', phase: 'verifying', detail: 'sha256 mismatch' },
    invalid: { updateId: 'u1', detail: 'missing phase' },
  },
  {
    op: 'config.applied',
    body: { rev: 4 },
    invalid: { rev: '4' },
  },
  {
    op: 'engines.status',
    body: { engines },
    invalid: {
      engines: { codex: { status: 'bad' } },
    },
  },
  {
    op: 'agentConfig.applied',
    body: { deliveryId: 'delivery-1', rev: 3, ok: true },
    invalid: { deliveryId: 'delivery-1', rev: 3 },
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

const errorResFrame = (id: string | number, error: unknown): unknown => ({
  t: 'res',
  id,
  ok: false,
  error,
})

describe.each(brokerReqCases)('broker req $op', testCase => {
  it('接受合法请求帧', () => {
    const result = parseBrokerFrame(JSON.stringify(reqFrame(testCase.op, testCase.body)))
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.frame).toEqual(reqFrame(testCase.op, testCase.body))
    }
  })

  it('拒绝类型错误的 body', () => {
    const result = parseBrokerFrame(JSON.stringify(reqFrame(testCase.op, testCase.invalid)))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('BAD_REQUEST')
    }
  })

  it('拒绝 body 多余字段（strict）', () => {
    const body = { ...(testCase.body as Record<string, unknown>), __extra: true }
    const result = parseBrokerFrame(JSON.stringify(reqFrame(testCase.op, body)))
    expect(result.ok).toBe(false)
  })

  it('接受合法响应帧并可按 op 校验', () => {
    const text = JSON.stringify(resFrame(9, testCase.response))
    const envelope = parseBrokerFrame(text)
    expect(envelope.ok).toBe(true)
    const typed = parseBrokerResponse(testCase.op, text)
    expect(typed.ok).toBe(true)
    if (typed.ok && typed.frame.ok) {
      expect(typed.frame.body).toEqual(testCase.response)
    }
  })

  it('解析 res 帧时不校验 body，交给 op 校验器', () => {
    const envelope = parseBrokerFrame(JSON.stringify(resFrame(9, { garbage: true })))
    expect(envelope.ok).toBe(true)
    const typed = parseBrokerResponse(testCase.op, JSON.stringify(resFrame(9, { garbage: true })))
    expect(typed.ok).toBe(false)
  })

  it('前向兼容：非空响应体自动剥离未知字段', () => {
    const base = testCase.response as Record<string, unknown>
    if (Object.keys(base).length === 0) return
    const typed = parseBrokerResponse(
      testCase.op,
      JSON.stringify(resFrame(9, { ...base, __futureField: 'v99' })),
    )
    expect(typed.ok).toBe(true)
    if (typed.ok && typed.frame.ok) {
      expect(typed.frame.body).toEqual(testCase.response)
    }
  })
})

describe.each(brokerEvtCases)('broker evt $op', testCase => {
  it('接受合法事件帧', () => {
    const result = parseBrokerFrame(JSON.stringify(evtFrame(testCase.op, testCase.body)))
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.frame).toEqual(evtFrame(testCase.op, testCase.body))
    }
  })

  it('拒绝类型错误的 body', () => {
    const result = parseBrokerFrame(JSON.stringify(evtFrame(testCase.op, testCase.invalid)))
    expect(result.ok).toBe(false)
  })

  it('前向兼容：忽略并剥离事件 body 未知字段（strip）', () => {
    const body = { ...(testCase.body as Record<string, unknown>), __extra: true }
    const result = parseBrokerFrame(JSON.stringify(evtFrame(testCase.op, body)))
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.frame).toEqual(evtFrame(testCase.op, testCase.body))
    }
  })
})

describe('broker 帧信封', () => {
  it('拒绝未知 op', () => {
    const result = parseBrokerFrame(JSON.stringify(reqFrame('nope', {})))
    expect(result.ok).toBe(false)
  })

  it('拒绝 kind 与 op 不匹配的帧', () => {
    expect(parseBrokerFrame(JSON.stringify(evtFrame('hello', brokerReqCases[0]!.body))).ok).toBe(false)
    expect(
      parseBrokerFrame(JSON.stringify(reqFrame('exec.output', brokerEvtCases[0]!.body))).ok,
    ).toBe(false)
  })

  it('拒绝非 JSON', () => {
    expect(parseBrokerFrame('{').ok).toBe(false)
    expect(parseBrokerFrame('"hello"').ok).toBe(false)
    expect(parseBrokerFrame('null').ok).toBe(false)
  })

  it('拒绝信封多余字段', () => {
    const extra = { ...(evtFrame('config.applied', { rev: 1 }) as object), id: 1 }
    expect(parseBrokerFrame(JSON.stringify(extra)).ok).toBe(false)
  })

  it('拒绝缺失 body 或非法 id', () => {
    expect(parseBrokerFrame(JSON.stringify({ t: 'req', id: 1, op: 'session.list' })).ok).toBe(false)
    expect(parseBrokerFrame(JSON.stringify(reqFrame('session.list', {}, null as never))).ok).toBe(
      false,
    )
    expect(parseBrokerFrame(JSON.stringify(reqFrame('session.list', {}, 1.5))).ok).toBe(false)
  })

  it('接受 ok:false 响应帧并保留错误码', () => {
    const result = parseBrokerFrame(
      JSON.stringify(errorResFrame(3, { code: 'NOT_FOUND', message: 'gone' })),
    )
    expect(result.ok).toBe(true)
    if (result.ok && result.frame.t === 'res' && !result.frame.ok) {
      expect(result.frame.error).toEqual({ code: 'NOT_FOUND', message: 'gone' })
    }
    const typed = parseBrokerResponse('exec.kill', JSON.stringify(errorResFrame(3, {
      code: 'NOT_FOUND',
      message: 'gone',
    })))
    expect(typed.ok).toBe(true)
  })

  it('broker.update body 保持 {updateId, version}（旧 broker 是 strict，不能加字段）', () => {
    expect(
      brokerUpdateBodySchema.safeParse({ updateId: 'u1', version: '0.2.0-def67890' }).success,
    ).toBe(true)
    expect(
      brokerUpdateBodySchema.safeParse({
        updateId: 'u1',
        version: '0.2.0-def67890',
        platform: 'linux-x64',
      }).success,
    ).toBe(false)
  })

  it('拒绝未知错误码与缺字段的响应帧', () => {
    expect(
      parseBrokerFrame(JSON.stringify(errorResFrame(3, { code: 'NOPE', message: 'x' }))).ok,
    ).toBe(false)
    expect(parseBrokerFrame(JSON.stringify(errorResFrame(3, { code: 'NOT_FOUND' }))).ok).toBe(false)
    expect(
      parseBrokerFrame(JSON.stringify({ t: 'res', id: 1, ok: false, body: {} })).ok,
    ).toBe(false)
    expect(
      parseBrokerFrame(
        JSON.stringify({ t: 'res', id: 1, ok: true, body: {}, error: { code: 'INTERNAL', message: 'x' } }),
      ).ok,
    ).toBe(false)
  })
})

describe('hello 回执保持旧形状 + 升级头协商', () => {
  it('hello 回执不再带 features；旧 schema 形状不变', () => {
    const base = { connGen: 7, config: { rev: 1, params: {} } }
    expect(helloResponseSchema.safeParse(base).success).toBe(true)
    expect(helloResponseSchema.safeParse({ ...base, features: ['chat.v2'] }).success).toBe(false)
    expect(helloResponseSchema.safeParse({ ...base, extra: true }).success).toBe(false)
  })

  it('feature 头解析/生成/交集', () => {
    expect(FEATURE_HEADER).toBe('x-starhive-features')
    expect(parseFeatureHeader('chat.v2, agentConfig.v1,unknown')).toEqual([
      'chat.v2',
      'agentConfig.v1',
    ])
    expect(parseFeatureHeader(undefined)).toEqual([])
    expect(formatFeatureHeader([' chat.v2 ', 'chat.v2', 'engines.v1'])).toBe(
      'chat.v2,engines.v1',
    )
    expect(negotiateFeatures(['engines.v1', 'unknown'], ['chat.v2', 'engines.v1'])).toEqual([
      'engines.v1',
    ])
  })

  it('parseBrokerFrame 对未知 req/evt op 保留 unknownOp 元信息，畸形帧不附带 unknownOp', () => {
    const reqRes = parseBrokerFrame(
      JSON.stringify({ t: 'req', id: 'req-42', op: 'future.unknownOp', body: {} }),
    )
    expect(reqRes.ok).toBe(false)
    if (!reqRes.ok) {
      expect(reqRes.unknownOp).toEqual({ t: 'req', op: 'future.unknownOp', id: 'req-42' })
    }

    const evtRes = parseBrokerFrame(
      JSON.stringify({ t: 'evt', op: 'future.unknownEvt', body: { hello: 1 } }),
    )
    expect(evtRes.ok).toBe(false)
    if (!evtRes.ok) {
      expect(evtRes.unknownOp).toEqual({ t: 'evt', op: 'future.unknownEvt' })
    }

    const badJson = parseBrokerFrame('{not-json')
    expect(badJson.ok).toBe(false)
    if (!badJson.ok) expect(badJson.unknownOp).toBeUndefined()

    const badEnvelope = parseBrokerFrame(JSON.stringify({ t: 'req', op: 'projects.list', body: {} }))
    expect(badEnvelope.ok).toBe(false)
    if (!badEnvelope.ok) expect(badEnvelope.unknownOp).toBeUndefined()
  })
})
