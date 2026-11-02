import { describe, expect, it } from 'vitest'
import { newAgentId, newDeviceId } from './ids.js'
import { newCorrelationId, newMessageId } from './identity.js'
import {
  ENVELOPE_V1_TYPES,
  envelopeSchema,
  envelopeV1Schema,
  type EnvelopeType,
} from './envelope.js'
import {
  DELIVERY_CLASSES,
  ENVELOPE_V2_ADMISSION_FREE_TYPES,
  ENVELOPE_V2_TYPES,
  ENVELOPE_V2_VERSION,
  MESSAGE_DELIVERY,
  MESSAGE_DIRECTION,
  NODE_PLUGIN_NAMES,
  deliveryClass,
  envelopeV2Schema,
  isMessageDirection,
  messageDirection,
  parseEnvelopeV2,
  type EnvelopeV2Rejection,
  type EnvelopeV2Type,
  type MessageDirection,
} from './envelopeV2.js'

const NOW = '2026-10-31T00:00:00.000Z'
const BOOT = '11111111-1111-4111-8111-111111111111'
const EPOCH = '22222222-2222-4222-8222-222222222222'
const DIGEST = 'a'.repeat(64)
const DEVICE = newDeviceId()
const ENROLLMENT = 'enr_test_1'
const STREAM = 'tty:managed:$0:%0'

function metricsPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    deviceId: DEVICE,
    bootId: BOOT,
    seq: 1,
    sampledAt: NOW,
    intervalMs: 5000,
    cpu: { status: 'ok', logicalCpus: 8, usedPercent: 12.5 },
    memory: {
      status: 'ok',
      totalBytes: '16000000000',
      usedBytes: '8000000000',
      usedPercent: 50,
      semantics: 'total-minus-free-including-cache',
    },
    disk: {
      status: 'ok',
      path: '/home/tester',
      totalBytes: '1000',
      usedBytes: '500',
      availableBytes: '500',
      usedPercent: 50,
    },
    ...overrides,
  }
}

const validPayloads: Record<EnvelopeV2Type, Record<string, unknown>> = {
  'device.register': {
    deviceId: DEVICE,
    enrollmentId: ENROLLMENT,
    bootId: BOOT,
    protocolVersion: 2,
    releaseDigest: DIGEST,
    hostname: 'glu-research',
    platform: 'linux',
    arch: 'x64',
    capabilities: { os: 'linux', runtimes: ['dsh'] },
  },
  'device.admission': {
    deviceId: DEVICE,
    enrollmentId: ENROLLMENT,
    approvalRevision: 1,
    phase: 'pending',
    connectionEpoch: EPOCH,
    heartbeatIntervalMs: 30000,
  },
  'device.ready': {
    deviceId: DEVICE,
    connectionEpoch: EPOCH,
    approvalRevision: 1,
    releaseDigest: DIGEST,
    plugins: NODE_PLUGIN_NAMES.map((name) => ({ name, version: '0.1.0' })),
    checksPassed: true,
  },
  'device.heartbeat': {
    deviceId: DEVICE,
    bootId: BOOT,
    phase: 'quarantined',
  },
  'device.metrics': metricsPayload(),
  'device.query': {
    requestId: 'req_1',
    op: 'fs.list',
    path: '/home/tester',
    showHidden: false,
    limit: 50,
  },
  'device.query.result': {
    requestId: 'req_1',
    op: 'fs.list',
    ok: true,
    canonicalPath: '/home/tester',
    parentPath: null,
    entries: [
      {
        name: 'repo',
        canonicalPath: '/home/tester/repo',
        isSymlink: false,
        isGitRepository: true,
      },
    ],
  },
  'agent.command': {
    operationId: 'op_1',
    requestKey: 'rk_1',
    requestHash: DIGEST,
    action: 'create',
    instanceId: 'inst_1',
    agentDefinitionId: newAgentId(),
    definitionRevision: '1',
    workspaceId: 'ws_1',
    canonicalPath: '/home/tester/repo',
    fsIdentity: { dev: '2049', ino: '42' },
    agentKind: 'claude',
    templateVersion: '2.1.308',
    releaseDigest: DIGEST,
  },
  'agent.result': {
    operationId: 'op_1',
    requestKey: 'rk_1',
    status: 'succeeded',
  },
  'task.dispatch': {
    taskId: 'tsk_1',
    attemptId: 'att_1',
    kind: 'job',
    runtime: 'dsh',
    dispatchTarget: {
      agentDefId: newAgentId(),
      version: '1.0.0',
      deviceId: DEVICE,
    },
    prompt: 'summarize the repository',
    input: { mode: 'session', prompt: 'summarize the repository' },
  },
  'task.cancel': {
    taskId: 'tsk_1',
    attemptId: 'att_1',
    reason: 'user requested',
  },
  'task.receipt': {
    taskId: 'tsk_1',
    attemptId: 'att_1',
    evidence: { kind: 'result', outcome: 'succeeded', artifacts: [] },
  },
  'event.batch': {
    events: [
      {
        streamId: 'sess_example',
        epoch: 1,
        seq: 1,
        type: 'turn/start',
        occurredAt: NOW,
        data: {},
      },
    ],
    nextCursor: 'cursor:1',
  },
  'sync.reconcile': {
    streams: [{ streamId: 'sess_example', fromSeq: 4 }],
    maxEvents: 100,
  },
  'tty.attach': {
    streamId: STREAM,
    connectionEpoch: EPOCH,
    target: { socketId: 'managed', sessionId: '$0', paneId: '%0' },
    sessionGeneration: 1,
    mode: 'agent',
  },
  'tty.input': {
    streamId: STREAM,
    connectionEpoch: EPOCH,
    generation: 1,
    inputGeneration: 0,
    op: 'key',
    key: 'Enter',
  },
  'tty.control': {
    streamId: STREAM,
    connectionEpoch: EPOCH,
    generation: 1,
    action: 'detach',
  },
  'tty.stream': {
    frames: [
      {
        streamId: STREAM,
        generation: 1,
        paneId: '%0',
        seq: 1,
        kind: 'exit',
        reason: 'tmux %exit',
      },
    ],
    cursor: { streamId: STREAM, generation: 1, seq: 1 },
  },
  'tty.result': {
    requestMessageId: newMessageId(),
    connectionEpoch: EPOCH,
    streamId: STREAM,
    generation: 1,
    inputGeneration: 0,
    status: 'accepted',
  },
}

const admissionFree = new Set<string>(ENVELOPE_V2_ADMISSION_FREE_TYPES)

function makeEnvelope(
  type: EnvelopeV2Type,
  payload: unknown = validPayloads[type],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    v: ENVELOPE_V2_VERSION,
    type,
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: NOW,
    ...(admissionFree.has(type) ? {} : { admissionRevision: 1 }),
    payload,
    ...overrides,
  }
}

function rejection(input: unknown): EnvelopeV2Rejection {
  const result = parseEnvelopeV2(input)
  if (result.ok) throw new Error('expected the envelope to be rejected')
  return result
}

describe('envelope v2 version boundary', () => {
  it('exports ENVELOPE_V2_VERSION = 2', () => {
    expect(ENVELOPE_V2_VERSION).toBe(2)
  })

  it('keeps the v1 schema for offline reads only', () => {
    expect(envelopeV1Schema).toBe(envelopeSchema)
    expect(ENVELOPE_V1_TYPES).toEqual([
      'device.register',
      'device.heartbeat',
      'task.dispatch',
      'task.cancel',
      'task.receipt',
      'event.batch',
      'sync.reconcile',
      'tty.attach',
      'tty.input',
      'tty.control',
      'tty.stream',
    ])
  })

  it('rejects a v1 envelope on the v2 parser', () => {
    const rejected = rejection(
      makeEnvelope('device.register', validPayloads['device.register'], { v: 1 }),
    )
    expect(rejected).toMatchObject({
      ok: false,
      code: 'unsupported_version',
      expected: 2,
      received: 1,
    })
  })

  it('rejects a stringified version instead of coercing it', () => {
    const rejected = rejection(
      makeEnvelope('device.register', validPayloads['device.register'], { v: '2' }),
    )
    expect(rejected).toMatchObject({ code: 'unsupported_version', received: '2' })
  })

  it('rejects an unknown type', () => {
    const rejected = rejection(
      makeEnvelope('device.register', validPayloads['device.register'], {
        type: 'device.teleport',
      }),
    )
    expect(rejected).toMatchObject({ code: 'unknown_type', received: 'device.teleport' })
    if (rejected.code === 'unknown_type') {
      expect(rejected.supported).toEqual([...ENVELOPE_V2_TYPES])
    }
  })
})

describe('valid v2 envelopes', () => {
  it.each(ENVELOPE_V2_TYPES)('accepts a valid %s envelope', (type) => {
    const parsed = parseEnvelopeV2(makeEnvelope(type))
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.envelope.type).toBe(type)
  })

  it('narrows the payload by type', () => {
    const parsed = parseEnvelopeV2(makeEnvelope('device.register'))
    expect(parsed.ok).toBe(true)
    if (parsed.ok && parsed.envelope.type === 'device.register') {
      expect(parsed.envelope.payload.protocolVersion).toBe(2)
    }
  })

  it('accepts an optional deadline', () => {
    const parsed = parseEnvelopeV2(
      makeEnvelope('device.heartbeat', validPayloads['device.heartbeat'], {
        deadline: '2026-10-31T01:00:00.000Z',
      }),
    )
    expect(parsed.ok).toBe(true)
  })
})

describe('class is not a wire field', () => {
  it('rejects a caller-supplied class even when it matches the mapping', () => {
    const rejected = rejection(
      makeEnvelope('device.register', validPayloads['device.register'], {
        class: 'volatile',
      }),
    )
    expect(rejected).toMatchObject({ code: 'invalid_envelope' })
    if (rejected.code === 'invalid_envelope') {
      expect(
        rejected.issues.some(
          (issue) => issue.code === 'unrecognized_keys' && issue.keys.includes('class'),
        ),
      ).toBe(true)
    }
  })

  it('derives class from type and never from the payload', () => {
    for (const type of ENVELOPE_V2_TYPES) {
      expect(deliveryClass(type)).toBe(MESSAGE_DELIVERY[type])
    }
  })
})

describe('admissionRevision presence', () => {
  const formalTypes = ENVELOPE_V2_TYPES.filter((type) => !admissionFree.has(type))

  it.each(formalTypes)('requires admissionRevision on %s', (type) => {
    const rejected = rejection(
      makeEnvelope(type, validPayloads[type], { admissionRevision: undefined }),
    )
    expect(rejected).toMatchObject({ code: 'invalid_envelope' })
    if (rejected.code === 'invalid_envelope') {
      expect(
        rejected.issues.some((issue) => issue.path[0] === 'admissionRevision'),
      ).toBe(true)
    }
  })

  it.each(ENVELOPE_V2_ADMISSION_FREE_TYPES)('allows %s without admissionRevision', (type) => {
    const parsed = parseEnvelopeV2(
      makeEnvelope(type, validPayloads[type], { admissionRevision: undefined }),
    )
    expect(parsed.ok).toBe(true)
  })

  it('rejects a negative admissionRevision', () => {
    const rejected = rejection(
      makeEnvelope('device.metrics', validPayloads['device.metrics'], {
        admissionRevision: -1,
      }),
    )
    expect(rejected).toMatchObject({ code: 'invalid_envelope' })
  })
})

describe('envelope strictness', () => {
  it('rejects unknown envelope keys', () => {
    const rejected = rejection(
      makeEnvelope('device.heartbeat', validPayloads['device.heartbeat'], { sequence: 3 }),
    )
    expect(rejected).toMatchObject({ code: 'invalid_envelope' })
  })

  it.each(['messageId', 'correlationId', 'sentAt', 'payload'])(
    'rejects a missing %s',
    (field) => {
      const rejected = rejection(
        makeEnvelope('device.heartbeat', validPayloads['device.heartbeat'], {
          [field]: undefined,
        }),
      )
      expect(rejected.ok).toBe(false)
    },
  )

  it('rejects unknown payload keys for every type', () => {
    for (const type of ENVELOPE_V2_TYPES) {
      const rejected = rejection(
        makeEnvelope(type, { ...validPayloads[type], unexpected: true }),
      )
      expect(rejected).toMatchObject({ code: 'invalid_payload', type })
    }
  })

  it('envelopeV2Schema itself rejects unknown payload keys', () => {
    const result = envelopeV2Schema.safeParse(
      makeEnvelope('device.heartbeat', {
        ...validPayloads['device.heartbeat'],
        extra: true,
      }),
    )
    expect(result.success).toBe(false)
  })
})

describe('device.register payload', () => {
  function withRegister(overrides: Record<string, unknown>) {
    return { ...validPayloads['device.register'], ...overrides }
  }

  it('does not carry the removed publicKey field', () => {
    const rejected = rejection(
      makeEnvelope('device.register', withRegister({ publicKey: 'ed25519:key' })),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload', type: 'device.register' })
  })

  it('rejects protocolVersion other than 2', () => {
    const rejected = rejection(
      makeEnvelope('device.register', withRegister({ protocolVersion: 1 })),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload' })
  })

  it('rejects a non-SHA256 releaseDigest and a non-UUID bootId', () => {
    expect(
      parseEnvelopeV2(
        makeEnvelope('device.register', withRegister({ releaseDigest: 'abc' })),
      ).ok,
    ).toBe(false)
    expect(
      parseEnvelopeV2(makeEnvelope('device.register', withRegister({ bootId: 'boot-1' }))).ok,
    ).toBe(false)
  })

  it('rejects a payload above 8KiB', () => {
    const rejected = rejection(
      makeEnvelope(
        'device.register',
        withRegister({ capabilities: { blob: 'x'.repeat(8 * 1024) } }),
      ),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload', type: 'device.register' })
  })

  it('accepts an optional broker schema version and rejects invalid values', () => {
    expect(
      parseEnvelopeV2(makeEnvelope('device.register', withRegister({ stateVersion: 3 }))).ok,
    ).toBe(true)
    expect(
      parseEnvelopeV2(makeEnvelope('device.register', withRegister({ stateVersion: 0 }))).ok,
    ).toBe(true)
    // Absent means "not reported", never a fabricated value.
    expect(parseEnvelopeV2(makeEnvelope('device.register')).ok).toBe(true)
    for (const invalid of [-1, 1.5, '3', null]) {
      expect(
        parseEnvelopeV2(makeEnvelope('device.register', withRegister({ stateVersion: invalid })))
          .ok,
      ).toBe(false)
    }
  })
})

describe('device.heartbeat v2 payload', () => {
  it('rejects the legacy status/capacity fields', () => {
    for (const legacy of [{ status: 'online' }, { capacity: { cpu: 8 } }]) {
      const rejected = rejection(
        makeEnvelope('device.heartbeat', {
          ...validPayloads['device.heartbeat'],
          ...legacy,
        }),
      )
      expect(rejected).toMatchObject({ code: 'invalid_payload' })
    }
  })

  it('rejects an unknown phase', () => {
    const rejected = rejection(
      makeEnvelope('device.heartbeat', {
        ...validPayloads['device.heartbeat'],
        phase: 'online',
      }),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload' })
  })
})

describe('device.ready payload', () => {
  it('requires all five distinct plugin names', () => {
    const duplicate = [
      ...NODE_PLUGIN_NAMES.slice(0, 4).map((name) => ({ name, version: '0.1.0' })),
      { name: 'node-core', version: '0.1.0' },
    ]
    const rejected = rejection(
      makeEnvelope('device.ready', { ...validPayloads['device.ready'], plugins: duplicate }),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload', type: 'device.ready' })
  })

  it('rejects a four-plugin assembly', () => {
    const rejected = rejection(
      makeEnvelope('device.ready', {
        ...validPayloads['device.ready'],
        plugins: NODE_PLUGIN_NAMES.slice(0, 4).map((name) => ({ name, version: '0.1.0' })),
      }),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload' })
  })
})

describe('metrics payload boundaries', () => {
  function withMetrics(overrides: Record<string, unknown>) {
    return metricsPayload(overrides)
  }

  it('accepts the shared valid sample', () => {
    expect(
      parseEnvelopeV2(makeEnvelope('device.metrics', metricsPayload())).ok,
    ).toBe(true)
  })

  it('rejects percentages outside 0..100', () => {
    for (const value of [-0.1, 100.1, 101]) {
      const rejected = rejection(
        makeEnvelope(
          'device.metrics',
          withMetrics({ cpu: { status: 'ok', logicalCpus: 8, usedPercent: value } }),
        ),
      )
      expect(rejected).toMatchObject({ code: 'invalid_payload' })
    }
  })

  it('rejects byte fields that are not non-negative decimal strings', () => {
    for (const value of ['1.5', '-1', '0x10', '12abc', 1000]) {
      const rejected = rejection(
        makeEnvelope(
          'device.metrics',
          withMetrics({
            memory: {
              status: 'ok',
              totalBytes: value,
              usedBytes: '1',
              usedPercent: 50,
              semantics: 'total-minus-free-including-cache',
            },
          }),
        ),
      )
      expect(rejected).toMatchObject({ code: 'invalid_payload' })
    }
  })

  it('rejects cpu status ok with a null percentage', () => {
    const rejected = rejection(
      makeEnvelope(
        'device.metrics',
        withMetrics({ cpu: { status: 'ok', logicalCpus: 8, usedPercent: null } }),
      ),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload' })
  })

  it('accepts warming with a null percentage', () => {
    expect(
      parseEnvelopeV2(
        makeEnvelope(
          'device.metrics',
          withMetrics({ cpu: { status: 'warming', logicalCpus: 8, usedPercent: null } }),
        ),
      ).ok,
    ).toBe(true)
  })

  it('rejects unavailable metrics carrying values', () => {
    const rejected = rejection(
      makeEnvelope(
        'device.metrics',
        withMetrics({
          memory: {
            status: 'unavailable',
            totalBytes: '1',
            usedBytes: '1',
            usedPercent: 50,
            semantics: 'total-minus-free-including-cache',
          },
        }),
      ),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload' })
  })

  it('rejects a sample above 8KiB', () => {
    const rejected = rejection(
      makeEnvelope(
        'device.metrics',
        withMetrics({
          disk: {
            status: 'ok',
            path: '/' + 'a'.repeat(4095),
            totalBytes: '1',
            usedBytes: '1',
            availableBytes: '0',
            usedPercent: 100,
            reasonCode: 'b'.repeat(4096),
          },
        }),
      ),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload', type: 'device.metrics' })
  })
})

describe('device.query payload', () => {
  function withQuery(overrides: Record<string, unknown>) {
    return { ...validPayloads['device.query'], ...overrides }
  }

  it('accepts fs.list limits 1 and 200, rejects 0 and 201', () => {
    for (const limit of [1, 200]) {
      expect(parseEnvelopeV2(makeEnvelope('device.query', withQuery({ limit }))).ok).toBe(true)
    }
    for (const limit of [0, 201, 1.5]) {
      expect(parseEnvelopeV2(makeEnvelope('device.query', withQuery({ limit }))).ok).toBe(false)
    }
  })

  it('rejects a path above 4096 chars or containing NUL/newline', () => {
    for (const path of ['a'.repeat(4097), '/home/\0x', '/home\nx', '/home\rx']) {
      const rejected = rejection(makeEnvelope('device.query', withQuery({ path })))
      expect(rejected).toMatchObject({ code: 'invalid_payload' })
    }
  })

  it('rejects a non-boolean showHidden', () => {
    const rejected = rejection(
      makeEnvelope('device.query', withQuery({ showHidden: 'false' })),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload' })
  })

  it('rejects params from another op on the same request', () => {
    const rejected = rejection(
      makeEnvelope('device.query', withQuery({ workspaceId: 'ws_1' })),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload' })
  })

  it('rejects an unknown op', () => {
    const rejected = rejection(makeEnvelope('device.query', withQuery({ op: 'fs.find' })))
    expect(rejected).toMatchObject({ code: 'invalid_payload' })
  })
})

describe('device.query.result payload', () => {
  it('accepts success and failure for every op', () => {
    const failures = [
      'fs.list',
      'workspace.resolve',
      'agents.list',
      'tools.status',
    ] as const
    for (const op of failures) {
      expect(
        parseEnvelopeV2(
          makeEnvelope('device.query.result', {
            requestId: 'req_1',
            op,
            ok: false,
            error: { code: 'PATH_DENIED', message: 'denied', retryable: false },
          }),
        ).ok,
      ).toBe(true)
    }
  })

  it('rejects an undeclared result type', () => {
    const rejected = rejection(
      makeEnvelope('device.query.result', {
        requestId: 'req_1',
        op: 'fs.list',
        ok: true,
        canonicalPath: '/home/tester',
        parentPath: null,
        entries: [],
        workspaces: [],
      }),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload', type: 'device.query.result' })
  })

  it('rejects a result missing the op-specific fields', () => {
    const rejected = rejection(
      makeEnvelope('device.query.result', {
        requestId: 'req_1',
        op: 'fs.list',
        ok: true,
        canonicalPath: '/home/tester',
        parentPath: null,
      }),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload' })
  })

  it('rejects an error object with raw detail fields', () => {
    const rejected = rejection(
      makeEnvelope('device.query.result', {
        requestId: 'req_1',
        op: 'fs.list',
        ok: false,
        error: {
          code: 'PATH_DENIED',
          message: 'denied',
          retryable: false,
          stderr: 'raw output',
        },
      }),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload' })
  })
})

describe('agent.command payload', () => {
  function withCommand(overrides: Record<string, unknown>) {
    return { ...validPayloads['agent.command'], ...overrides }
  }

  it('accepts both create and terminate', () => {
    expect(parseEnvelopeV2(makeEnvelope('agent.command')).ok).toBe(true)
    expect(
      parseEnvelopeV2(
        makeEnvelope('agent.command', {
          operationId: 'op_2',
          requestKey: 'rk_2',
          requestHash: DIGEST,
          action: 'terminate',
          instanceId: 'inst_1',
          expectedGeneration: 3,
        }),
      ).ok,
    ).toBe(true)
  })

  it('rejects unknown actions and cross-action parameters', () => {
    const rejected = rejection(
      makeEnvelope('agent.command', withCommand({ action: 'restart' })),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload' })
    expect(
      parseEnvelopeV2(
        makeEnvelope('agent.command', withCommand({ expectedGeneration: 1 })),
      ).ok,
    ).toBe(false)
  })

  it('rejects a negative expectedGeneration', () => {
    const rejected = rejection(
      makeEnvelope('agent.command', {
        operationId: 'op_2',
        requestKey: 'rk_2',
        requestHash: DIGEST,
        action: 'terminate',
        instanceId: 'inst_1',
        expectedGeneration: -1,
      }),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload' })
  })

  it('requires an agt_-prefixed agentDefinitionId', () => {
    const rejected = rejection(
      makeEnvelope('agent.command', withCommand({ agentDefinitionId: 'not-an-agent-id' })),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload' })
  })
})

describe('agent.result and tty.result payloads', () => {
  it('rejects unknown agent result statuses', () => {
    const rejected = rejection(
      makeEnvelope('agent.result', {
        operationId: 'op_1',
        requestKey: 'rk_1',
        status: 'done',
      }),
    )
    expect(rejected).toMatchObject({ code: 'invalid_payload' })
  })

  it('rejects unknown tty result statuses and a missing generation', () => {
    expect(
      parseEnvelopeV2(
        makeEnvelope('tty.result', { ...validPayloads['tty.result'], status: 'done' }),
      ).ok,
    ).toBe(false)
    const payload = { ...validPayloads['tty.result'] }
    delete payload.generation
    expect(parseEnvelopeV2(makeEnvelope('tty.result', payload)).ok).toBe(false)
  })
})

describe('delivery class mapping', () => {
  const durable = [
    'agent.command',
    'agent.result',
    'task.dispatch',
    'task.cancel',
    'task.receipt',
    'event.batch',
    'sync.reconcile',
  ]

  it('exports exactly durable and volatile', () => {
    expect(DELIVERY_CLASSES).toEqual(['durable', 'volatile'])
  })

  it.each(durable)('classifies %s as durable', (type) => {
    expect(deliveryClass(type)).toBe('durable')
  })

  it('classifies every device and tty type as volatile', () => {
    for (const type of ENVELOPE_V2_TYPES) {
      if (type.startsWith('device.') || type.startsWith('tty.')) {
        expect(deliveryClass(type)).toBe('volatile')
      }
    }
  })

  it('throws for an unknown type instead of guessing', () => {
    expect(() => deliveryClass('task.teleport')).toThrow(/unknown envelope type/)
  })
})

describe('direction mapping', () => {
  const expected: Record<EnvelopeV2Type, MessageDirection> = {
    'device.register': 'n2c',
    'device.admission': 'c2n',
    'device.ready': 'n2c',
    'device.heartbeat': 'n2c',
    'device.metrics': 'n2c',
    'device.query': 'c2n',
    'device.query.result': 'n2c',
    'agent.command': 'c2n',
    'agent.result': 'n2c',
    'task.dispatch': 'c2n',
    'task.cancel': 'c2n',
    'task.receipt': 'n2c',
    'event.batch': 'n2c',
    'sync.reconcile': 'c2n',
    'tty.attach': 'c2n',
    'tty.input': 'c2n',
    'tty.control': 'c2n',
    'tty.stream': 'n2c',
    'tty.result': 'n2c',
  }

  it('pins every direction', () => {
    expect(MESSAGE_DIRECTION).toEqual(expected)
    for (const type of ENVELOPE_V2_TYPES) {
      expect(messageDirection(type)).toBe(expected[type])
    }
  })

  it('rejects a type travelling in the wrong direction', () => {
    expect(isMessageDirection('device.register', 'n2c')).toBe(true)
    expect(isMessageDirection('device.register', 'c2n')).toBe(false)
    expect(isMessageDirection('agent.command', 'n2c')).toBe(false)
    expect(isMessageDirection('tty.stream', 'c2n')).toBe(false)
  })

  it('rejects an unknown type in the direction check', () => {
    expect(isMessageDirection('device.teleport', 'n2c')).toBe(false)
    expect(() => messageDirection('device.teleport')).toThrow(/unknown envelope type/)
  })
})

describe('v1 type list stays separate', () => {
  it('does not contain v2-only types', () => {
    const v1Set = new Set<string>(ENVELOPE_V1_TYPES as readonly string[])
    for (const type of ['device.admission', 'device.ready', 'device.metrics'] as const) {
      expect(v1Set.has(type)).toBe(false)
    }
  })

  it('v1 schema rejects a v2 envelope', () => {
    expect(envelopeSchema.safeParse(makeEnvelope('device.register')).success).toBe(false)
  })

  it('v1 parser still reads a v1 register envelope', () => {
    const parsed = envelopeSchema.safeParse({
      v: 1,
      type: 'device.register',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: NOW,
      payload: {
        deviceId: DEVICE,
        publicKey: 'ed25519:key',
        capabilities: {},
      },
    } satisfies Record<string, unknown>)
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect((parsed.data as { type: EnvelopeType }).type).toBe('device.register')
    }
  })
})
