import { describe, expect, it } from 'vitest'
import { newAgentId, newArtifactId, newAttemptId, newDeviceId, newTaskId } from './ids.js'
import { newCorrelationId, newMessageId } from './identity.js'
import {
  ENVELOPE_TYPES,
  ENVELOPE_VERSION,
  dispatchPayloadSchema,
  envelopeSchema,
  parseEnvelope,
  type EnvelopeRejection,
  type EnvelopeType,
} from './envelope.js'

const validPayloads: Record<EnvelopeType, Record<string, unknown>> = {
  'device.register': {
    deviceId: newDeviceId(),
    publicKey: 'ed25519:public-key',
    capabilities: { os: 'linux', arch: 'x64', runtimes: ['dsh'] },
  },
  'device.heartbeat': {
    deviceId: newDeviceId(),
    status: 'online',
    capacity: { cpu: 8, memoryMb: 16384 },
  },
  'task.dispatch': {
    taskId: newTaskId(),
    attemptId: newAttemptId(),
    kind: 'job',
    runtime: 'dsh',
    dispatchTarget: {
      agentDefId: newAgentId(),
      version: '1.0.0',
      deviceId: newDeviceId(),
    },
    prompt: 'summarize the repository',
    input: { mode: 'session', prompt: 'summarize the repository' },
  },
  'task.cancel': {
    taskId: newTaskId(),
    attemptId: newAttemptId(),
    reason: 'user requested',
  },
  'task.receipt': {
    taskId: newTaskId(),
    attemptId: newAttemptId(),
    evidence: { kind: 'result', outcome: 'succeeded', artifacts: [newArtifactId()] },
  },
  'event.batch': {
    events: [
      {
        streamId: 'sess_example',
        epoch: 1,
        seq: 1,
        type: 'turn/start',
        occurredAt: '2026-10-29T00:00:00.000Z',
        data: {},
      },
      {
        streamId: 'sess_example',
        epoch: 1,
        seq: 2,
        type: 'turn/end',
        occurredAt: '2026-10-29T00:00:01.000Z',
        data: { reason: 'done' },
      },
    ],
    nextCursor: 'cursor:2',
  },
  'sync.reconcile': {
    streams: [{ streamId: 'sess_example', fromSeq: 4 }],
    maxEvents: 100,
  },
  'tty.attach': {
    streamId: 'tty:$0:%0',
    sessionGeneration: 1,
    paneId: '%0',
    mode: 'agent',
  },
  'tty.input': {
    streamId: 'tty:$0:%0',
    generation: 1,
    inputGeneration: 0,
    op: 'key',
    key: 'Enter',
  },
  'tty.control': {
    streamId: 'tty:$0:%0',
    generation: 1,
    action: 'detach',
  },
  'tty.stream': {
    frames: [
      {
        streamId: 'tty:$0:%0',
        generation: 1,
        paneId: '%0',
        seq: 1,
        kind: 'exit',
        reason: 'tmux %exit',
      },
    ],
    cursor: { streamId: 'tty:$0:%0', generation: 1, seq: 1 },
  },
}

function makeEnvelope(
  type: EnvelopeType,
  payload: unknown = validPayloads[type],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    v: ENVELOPE_VERSION,
    type,
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: '2026-10-29T00:00:00.000Z',
    payload,
    ...overrides,
  }
}

function rejection(input: unknown): EnvelopeRejection {
  const result = parseEnvelope(input)
  if (result.ok) throw new Error('expected the envelope to be rejected')
  return result
}

describe('envelope version', () => {
  it('exports ENVELOPE_VERSION = 1', () => {
    expect(ENVELOPE_VERSION).toBe(1)
  })
})

describe('valid envelopes', () => {
  it.each(ENVELOPE_TYPES)('accepts a valid %s envelope', (type) => {
    const parsed = parseEnvelope(makeEnvelope(type))
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.envelope.type).toBe(type)
  })

  it('payload is narrowed by type', () => {
    const parsed = parseEnvelope(makeEnvelope('task.dispatch'))
    expect(parsed.ok).toBe(true)
    if (parsed.ok && parsed.envelope.type === 'task.dispatch') {
      expect(parsed.envelope.payload.taskId.startsWith('tsk_')).toBe(true)
    }
  })

  it('accepts an optional deadline', () => {
    const parsed = parseEnvelope(
      makeEnvelope('device.heartbeat', validPayloads['device.heartbeat'], {
        deadline: '2026-10-29T01:00:00.000Z',
      }),
    )
    expect(parsed.ok).toBe(true)
  })
})

describe('task.dispatch execution input', () => {
  function dispatchPayloadWith(input: unknown): Record<string, unknown> {
    return { ...validPayloads['task.dispatch'], input }
  }

  it('accepts session, command, and message inputs', () => {
    const inputs = [
      { mode: 'session', prompt: 'summarize', sessionId: 'sess_existing' },
      { mode: 'session', prompt: 'start a new session' },
      { mode: 'command', command: '/bin/echo', args: ['hello'], cwd: '/tmp/work' },
      { mode: 'command', command: '/bin/echo' },
      { mode: 'message', body: 'hello peer agent' },
    ]
    for (const input of inputs) {
      expect(dispatchPayloadSchema.safeParse(dispatchPayloadWith(input)).success).toBe(true)
    }
  })

  it('requires the input field', () => {
    const { input: _omitted, ...withoutInput } = dispatchPayloadWith({
      mode: 'session',
      prompt: 'x',
    })
    expect(dispatchPayloadSchema.safeParse(withoutInput).success).toBe(false)
  })

  it('rejects an unknown mode', () => {
    expect(
      dispatchPayloadSchema.safeParse(
        dispatchPayloadWith({ mode: 'shell', command: '/bin/sh' }),
      ).success,
    ).toBe(false)
  })

  it('rejects over-limit session prompt and message body', () => {
    expect(
      dispatchPayloadSchema.safeParse(
        dispatchPayloadWith({ mode: 'session', prompt: 'x'.repeat(64 * 1024 + 1) }),
      ).success,
    ).toBe(false)
    expect(
      dispatchPayloadSchema.safeParse(
        dispatchPayloadWith({ mode: 'message', body: 'x'.repeat(64 * 1024 + 1) }),
      ).success,
    ).toBe(false)
    expect(
      dispatchPayloadSchema.safeParse(
        dispatchPayloadWith({ mode: 'session', prompt: 'x'.repeat(64 * 1024) }),
      ).success,
    ).toBe(true)
    expect(
      dispatchPayloadSchema.safeParse(
        dispatchPayloadWith({ mode: 'message', body: 'x'.repeat(64 * 1024) }),
      ).success,
    ).toBe(true)
  })

  it('rejects unknown keys in every mode (strict)', () => {
    const inputs = [
      { mode: 'session', prompt: 'x', agentPreset: 'p1' },
      { mode: 'command', command: '/bin/echo', shell: true },
      { mode: 'message', body: 'x', recipients: [] },
    ]
    for (const input of inputs) {
      expect(dispatchPayloadSchema.safeParse(dispatchPayloadWith(input)).success).toBe(false)
    }
  })

  it('requires the mode-specific required fields', () => {
    expect(dispatchPayloadSchema.safeParse(dispatchPayloadWith({ mode: 'session' })).success).toBe(false)
    expect(dispatchPayloadSchema.safeParse(dispatchPayloadWith({ mode: 'command' })).success).toBe(false)
    expect(dispatchPayloadSchema.safeParse(dispatchPayloadWith({ mode: 'message' })).success).toBe(false)
  })
})

describe('structured rejections', () => {
  it('rejects a version mismatch with unsupported_version', () => {
    const rejected = rejection(
      makeEnvelope('device.register', validPayloads['device.register'], { v: 2 }),
    )
    expect(rejected).toMatchObject({
      ok: false,
      code: 'unsupported_version',
      expected: 1,
      received: 2,
    })
    expect('issues' in rejected).toBe(false)
  })

  it('rejects a stringified version instead of coercing it', () => {
    const rejected = rejection(
      makeEnvelope('device.register', validPayloads['device.register'], { v: '1' }),
    )
    expect(rejected).toMatchObject({ code: 'unsupported_version', received: '1' })
  })

  it('rejects an unknown type with unknown_type', () => {
    const rejected = rejection(
      makeEnvelope('device.register', validPayloads['device.register'], { type: 'device.teleport' }),
    )
    expect(rejected).toMatchObject({ code: 'unknown_type', received: 'device.teleport' })
    if (rejected.code === 'unknown_type') {
      expect(rejected.supported).toEqual([...ENVELOPE_TYPES])
    }
  })

  it('rejects a non-string type as unknown_type', () => {
    const rejected = rejection(
      makeEnvelope('device.register', validPayloads['device.register'], { type: 7 }),
    )
    expect(rejected).toMatchObject({ code: 'unknown_type', received: 7 })
  })
})

describe('invalid envelopes', () => {
  const baseType: EnvelopeType = 'device.register'
  const basePayload = validPayloads[baseType]

  it('rejects a missing version as invalid_envelope', () => {
    const rejected = rejection(makeEnvelope(baseType, basePayload, { v: undefined }))
    expect(rejected).toMatchObject({ ok: false, code: 'invalid_envelope' })
    if (rejected.code === 'invalid_envelope') {
      expect(rejected.issues.some((issue) => issue.path[0] === 'v')).toBe(true)
    }
  })

  it('rejects a missing type as invalid_envelope', () => {
    const rejected = rejection(makeEnvelope(baseType, basePayload, { type: undefined }))
    expect(rejected).toMatchObject({ code: 'invalid_envelope' })
    if (rejected.code === 'invalid_envelope') {
      expect(rejected.issues.some((issue) => issue.path[0] === 'type')).toBe(true)
    }
  })

  it.each(['messageId', 'correlationId', 'sentAt'])(
    'rejects a missing %s as invalid_envelope',
    (field) => {
      const rejected = rejection(makeEnvelope(baseType, basePayload, { [field]: undefined }))
      expect(rejected).toMatchObject({ code: 'invalid_envelope' })
      if (rejected.code === 'invalid_envelope') {
        expect(rejected.issues.some((issue) => issue.path[0] === field)).toBe(true)
      }
    },
  )

  it('rejects an empty messageId', () => {
    const rejected = rejection(makeEnvelope(baseType, basePayload, { messageId: '' }))
    expect(rejected).toMatchObject({ code: 'invalid_envelope' })
  })

  it('rejects a non-ISO sentAt', () => {
    const rejected = rejection(makeEnvelope(baseType, basePayload, { sentAt: 'yesterday' }))
    expect(rejected).toMatchObject({ code: 'invalid_envelope' })
  })

  it('rejects a non-ISO deadline', () => {
    const rejected = rejection(
      makeEnvelope(baseType, basePayload, { deadline: 'tomorrow' }),
    )
    expect(rejected).toMatchObject({ code: 'invalid_envelope' })
  })

  it('rejects unknown envelope keys (strict)', () => {
    const rejected = rejection(makeEnvelope(baseType, basePayload, { sequence: 3 }))
    expect(rejected).toMatchObject({ code: 'invalid_envelope' })
    if (rejected.code === 'invalid_envelope') {
      expect(
        rejected.issues.some(
          (issue) =>
            issue.code === 'unrecognized_keys' && issue.keys.includes('sequence'),
        ),
      ).toBe(true)
    }
  })

  it('rejects a missing payload as invalid_payload', () => {
    const rejected = rejection(makeEnvelope(baseType, basePayload, { payload: undefined }))
    expect(rejected).toMatchObject({ code: 'invalid_payload', type: baseType })
  })

  it('rejects missing payload fields as invalid_payload', () => {
    const requiredFieldByType: Record<EnvelopeType, string> = {
      'device.register': 'deviceId',
      'device.heartbeat': 'deviceId',
      'task.dispatch': 'taskId',
      'task.cancel': 'taskId',
      'task.receipt': 'evidence',
      'event.batch': 'events',
      'sync.reconcile': 'streams',
      'tty.attach': 'streamId',
      'tty.input': 'streamId',
      'tty.control': 'streamId',
      'tty.stream': 'frames',
    }
    for (const type of ENVELOPE_TYPES) {
      const payload = { ...validPayloads[type] }
      delete payload[requiredFieldByType[type]]
      const rejected = rejection(makeEnvelope(type, payload))
      expect(rejected).toMatchObject({ code: 'invalid_payload', type })
    }
  })

  it('rejects unknown payload keys (strict) for every message type', () => {
    for (const type of ENVELOPE_TYPES) {
      const payload = { ...validPayloads[type], unexpected: true }
      const rejected = rejection(makeEnvelope(type, payload))
      expect(rejected).toMatchObject({ code: 'invalid_payload', type })
    }
  })

  it('envelopeSchema itself is strict about unknown payload keys', () => {
    const result = envelopeSchema.safeParse(
      makeEnvelope('device.heartbeat', { ...validPayloads['device.heartbeat'], extra: true }),
    )
    expect(result.success).toBe(false)
  })
})
