import { describe, expect, it } from 'vitest'
import {
  newAgentId,
  newAttemptId,
  newConversationId,
  newDeviceId,
  newFlowRunId,
  newResourceId,
  newTaskId,
} from './ids.js'
import { newRootInteractionId, requestKeySchema } from './identity.js'
import {
  NATIVE_SESSION_ID_MAX_CHARS,
  TASK_DELIVERIES,
  TASK_KINDS,
  TASK_RUNTIMES,
  TASK_STATUSES,
  TERMINAL_TASK_STATUSES,
  canTransition,
  isTerminalStatus,
  legalTransitions,
  peerPolicySchema,
  principalIdentity,
  principalSchema,
  taskDeliverySchema,
  taskDtoSchema,
} from './task.js'
import type { TaskStatus, TransitionEvidence } from './task.js'

/** Independent hand-written expectation, used to pin the data table. */
const expectedTransitions: Record<TaskStatus, readonly TaskStatus[]> = {
  queued: ['running', 'cancelled'],
  running: ['succeeded', 'failed', 'cancelled', 'uncertain'],
  succeeded: [],
  failed: [],
  cancelled: [],
  uncertain: ['succeeded', 'failed', 'cancelled'],
}

function canonicalEvidence(from: TaskStatus, to: TaskStatus): TransitionEvidence {
  if (from === 'queued' && to === 'running') return { kind: 'receipt.started' }
  if (from === 'queued' && to === 'cancelled') return { kind: 'cancel.before_execution' }
  if (from === 'running' && to === 'succeeded') {
    return { kind: 'receipt.result', outcome: 'succeeded' }
  }
  if (from === 'running' && to === 'failed') {
    return { kind: 'receipt.result', outcome: 'failed' }
  }
  if (from === 'running' && to === 'cancelled') return { kind: 'receipt.stop' }
  if (from === 'running' && to === 'uncertain') return { kind: 'uncertainty' }
  if (from === 'uncertain' && (TERMINAL_TASK_STATUSES as readonly string[]).includes(to)) {
    return { kind: 'resolution', to: to as (typeof TERMINAL_TASK_STATUSES)[number], by: 'human' }
  }
  return { kind: 'uncertainty' }
}

const statusMatrix = TASK_STATUSES.flatMap((from) =>
  TASK_STATUSES.map((to) => [from, to] as const),
)

describe('Task transition table', () => {
  it('is data and contains exactly the expected edges', () => {
    const expectedEdges = Object.entries(expectedTransitions)
      .flatMap(([from, tos]) => tos.map((to) => `${from}->${to}`))
      .sort()
    expect(legalTransitions.map((row) => `${row.from}->${row.to}`).sort()).toEqual(expectedEdges)
  })

  it.each(statusMatrix)('canTransition(%s → %s) matches the table (exhaustive)', (from, to) => {
    expect(canTransition(from, to, canonicalEvidence(from, to))).toBe(
      expectedTransitions[from].includes(to),
    )
  })

  it('exposes terminal statuses that never appear as a source', () => {
    for (const terminal of TERMINAL_TASK_STATUSES) {
      expect(isTerminalStatus(terminal)).toBe(true)
      expect(legalTransitions.some((row) => row.from === terminal)).toBe(false)
    }
    expect(isTerminalStatus('uncertain')).toBe(false)
    expect(isTerminalStatus('queued')).toBe(false)
  })
})

describe('Task transition guards', () => {
  it('queued→running requires a started receipt', () => {
    expect(canTransition('queued', 'running', { kind: 'receipt.started' })).toBe(true)
    expect(canTransition('queued', 'running', { kind: 'receipt.stop' })).toBe(false)
    expect(canTransition('queued', 'running', { kind: 'receipt.result', outcome: 'succeeded' })).toBe(false)
    expect(canTransition('queued', 'running', { kind: 'cancel.before_execution' })).toBe(false)
    expect(canTransition('queued', 'running', { kind: 'uncertainty' })).toBe(false)
  })

  it('queued→cancelled only accepts pre-execution cancellation evidence', () => {
    expect(canTransition('queued', 'cancelled', { kind: 'cancel.before_execution' })).toBe(true)
    expect(canTransition('queued', 'cancelled', { kind: 'receipt.started' })).toBe(false)
    expect(canTransition('queued', 'cancelled', { kind: 'receipt.stop' })).toBe(false)
    expect(canTransition('queued', 'cancelled', { kind: 'uncertainty' })).toBe(false)
  })

  it('running→succeeded/failed requires a matching result outcome', () => {
    expect(canTransition('running', 'succeeded', { kind: 'receipt.result', outcome: 'succeeded' })).toBe(true)
    expect(canTransition('running', 'succeeded', { kind: 'receipt.result', outcome: 'failed' })).toBe(false)
    expect(canTransition('running', 'failed', { kind: 'receipt.result', outcome: 'failed' })).toBe(true)
    expect(canTransition('running', 'failed', { kind: 'receipt.result', outcome: 'succeeded' })).toBe(false)
    expect(canTransition('running', 'succeeded', { kind: 'receipt.stop' })).toBe(false)
  })

  it('running→cancelled requires stop evidence, not a result receipt', () => {
    expect(canTransition('running', 'cancelled', { kind: 'receipt.stop' })).toBe(true)
    expect(canTransition('running', 'cancelled', { kind: 'receipt.result', outcome: 'succeeded' })).toBe(false)
    expect(canTransition('running', 'cancelled', { kind: 'cancel.before_execution' })).toBe(false)
  })

  it('only running can become uncertain, and only from uncertainty evidence', () => {
    expect(canTransition('running', 'uncertain', { kind: 'uncertainty' })).toBe(true)
    expect(canTransition('queued', 'uncertain', { kind: 'uncertainty' })).toBe(false)
    expect(canTransition('running', 'uncertain', { kind: 'receipt.stop' })).toBe(false)
    expect(canTransition('running', 'uncertain', { kind: 'resolution', to: 'failed', by: 'human' })).toBe(false)
  })

  it('uncertain→terminal requires a matching resolution only', () => {
    for (const terminal of TERMINAL_TASK_STATUSES) {
      expect(canTransition('uncertain', terminal, { kind: 'resolution', to: terminal, by: 'human' })).toBe(true)
      expect(canTransition('uncertain', terminal, { kind: 'resolution', to: terminal, by: 'verification' })).toBe(true)
      expect(canTransition('uncertain', terminal, { kind: 'receipt.result', outcome: terminal === 'failed' ? 'failed' : 'succeeded' })).toBe(false)
      expect(canTransition('uncertain', terminal, { kind: 'uncertainty' })).toBe(false)
      expect(canTransition('uncertain', terminal, { kind: 'receipt.stop' })).toBe(false)
    }
    expect(canTransition('uncertain', 'succeeded', { kind: 'resolution', to: 'failed', by: 'human' })).toBe(false)
    expect(canTransition('uncertain', 'failed', { kind: 'resolution', to: 'succeeded', by: 'human' })).toBe(false)
  })

  it('resolution must come from a human or a verification process', () => {
    const invalidSource = {
      kind: 'resolution',
      to: 'succeeded',
      by: 'timeout',
    } as unknown as TransitionEvidence
    expect(canTransition('uncertain', 'succeeded', invalidSource)).toBe(false)
  })

  it('never transitions out of a terminal status (irreversible)', () => {
    const evidenceVariants: TransitionEvidence[] = [
      { kind: 'receipt.started' },
      { kind: 'receipt.result', outcome: 'succeeded' },
      { kind: 'receipt.result', outcome: 'failed' },
      { kind: 'receipt.stop' },
      { kind: 'cancel.before_execution' },
      { kind: 'uncertainty' },
      { kind: 'resolution', to: 'succeeded', by: 'human' },
      { kind: 'resolution', to: 'failed', by: 'verification' },
      { kind: 'resolution', to: 'cancelled', by: 'human' },
    ]
    for (const terminal of TERMINAL_TASK_STATUSES) {
      for (const to of TASK_STATUSES) {
        for (const evidence of evidenceVariants) {
          expect(canTransition(terminal, to, evidence)).toBe(false)
        }
      }
    }
  })

  it('rejects same-state transitions and non-table edges with every evidence kind', () => {
    const evidenceVariants: TransitionEvidence[] = [
      { kind: 'receipt.started' },
      { kind: 'receipt.result', outcome: 'succeeded' },
      { kind: 'receipt.stop' },
      { kind: 'cancel.before_execution' },
      { kind: 'uncertainty' },
      { kind: 'resolution', to: 'cancelled', by: 'human' },
    ]
    for (const status of TASK_STATUSES) {
      for (const evidence of evidenceVariants) {
        expect(canTransition(status, status, evidence)).toBe(false)
      }
    }
    // queued cannot fail directly; uncertain cannot return to running.
    expect(canTransition('queued', 'failed', { kind: 'receipt.result', outcome: 'failed' })).toBe(false)
    expect(canTransition('queued', 'succeeded', { kind: 'receipt.result', outcome: 'succeeded' })).toBe(false)
    expect(canTransition('uncertain', 'running', { kind: 'receipt.started' })).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

function makeTaskDto(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    taskId: newTaskId(),
    kind: 'job',
    runtime: 'dsh',
    status: 'queued',
    delivery: 'pending',
    cancelRequested: false,
    stalled: false,
    requestKey: requestKeySchema.parse({
      key: 'request-1',
      requestHash: 'b'.repeat(64),
      callerScope: 'web_user:u1',
    }),
    rootInteractionId: newRootInteractionId(),
    dispatchTarget: {
      agentDefId: newAgentId(),
      version: '1.0.0',
      deviceId: newDeviceId(),
    },
    principal: { kind: 'web_user', userId: 'u1' },
    prompt: 'summarize the repo',
    createdAt: '2026-10-29T00:00:00.000Z',
    updatedAt: '2026-10-29T00:00:00.000Z',
    ...overrides,
  }
}

const validRequestKey = requestKeySchema.parse({
  key: 'request-1',
  requestHash: 'b'.repeat(64),
  callerScope: 'web_user:u1',
})

describe('Task DTO', () => {
  it('accepts a valid job task', () => {
    expect(taskDtoSchema.safeParse(makeTaskDto()).success).toBe(true)
  })

  it('accepts a message task with a reply relation and attempt id', () => {
    const task = makeTaskDto({
      kind: 'message',
      runtime: 'dsh',
      attemptId: newAttemptId(),
      replyToTaskId: newTaskId(),
      peerPolicy: {
        deliverableConversations: [newConversationId()],
        wakeableTargets: [newAgentId()],
        requestableActions: { actions: ['read_file'], resourceIds: [newResourceId()] },
        replyableData: { classes: ['summary', 'artifact_refs'], maxBytes: 8192 },
      },
    })
    expect(taskDtoSchema.safeParse(task).success).toBe(true)
  })

  it.each([
    ['status', 'done'],
    ['delivery', 'done'],
    ['kind', 'command'],
    ['runtime', 'external_cli'],
  ])('rejects an unknown %s value', (field, value) => {
    expect(taskDtoSchema.safeParse(makeTaskDto({ [field]: value })).success).toBe(false)
  })

  it('accepts every declared status/delivery/kind/runtime value', () => {
    for (const status of TASK_STATUSES) {
      expect(taskDtoSchema.safeParse(makeTaskDto({ status })).success).toBe(true)
    }
    for (const delivery of TASK_DELIVERIES) {
      expect(taskDtoSchema.safeParse(makeTaskDto({ delivery })).success).toBe(true)
    }
    for (const kind of TASK_KINDS) {
      expect(taskDtoSchema.safeParse(makeTaskDto({ kind })).success).toBe(true)
    }
    for (const runtime of TASK_RUNTIMES) {
      expect(taskDtoSchema.safeParse(makeTaskDto({ runtime })).success).toBe(true)
    }
  })

  it('rejects unknown keys on the DTO (strict)', () => {
    expect(taskDtoSchema.safeParse(makeTaskDto({ extra: true })).success).toBe(false)
  })

  it('rejects unknown keys inside dispatchTarget (strict)', () => {
    const task = makeTaskDto()
    task.dispatchTarget = {
      ...(task.dispatchTarget as Record<string, unknown>),
      deviceName: 'ivo-wsl',
    }
    expect(taskDtoSchema.safeParse(task).success).toBe(false)
  })

  it('requires a valid prefixed taskId and deviceId', () => {
    expect(taskDtoSchema.safeParse(makeTaskDto({ taskId: 'dev_abc' })).success).toBe(false)
    expect(taskDtoSchema.safeParse(makeTaskDto({ taskId: 'tsk_' })).success).toBe(false)
    expect(
      taskDtoSchema.safeParse(
        makeTaskDto({
          dispatchTarget: {
            agentDefId: 'dev_abc',
            version: '1.0.0',
            deviceId: newDeviceId(),
          },
        }),
      ).success,
    ).toBe(false)
  })

  it('replyToTaskId must be a task-prefixed id and is optional', () => {
    expect(taskDtoSchema.safeParse(makeTaskDto()).success).toBe(true)
    expect(taskDtoSchema.safeParse(makeTaskDto({ replyToTaskId: newDeviceId() })).success).toBe(false)
    expect(taskDtoSchema.safeParse(makeTaskDto({ replyToTaskId: newTaskId() })).success).toBe(true)
  })

  it('attemptId is optional but cannot be empty', () => {
    expect(taskDtoSchema.safeParse(makeTaskDto({ attemptId: '' })).success).toBe(false)
    expect(taskDtoSchema.safeParse(makeTaskDto({ attemptId: newAttemptId() })).success).toBe(true)
  })

  it('requires the requestKey semantic fields', () => {
    expect(taskDtoSchema.safeParse(makeTaskDto({ requestKey: { key: 'k' } })).success).toBe(false)
    expect(taskDtoSchema.safeParse(makeTaskDto({ requestKey: validRequestKey })).success).toBe(true)
  })

  it('enforces the 64 KiB prompt limit', () => {
    expect(taskDtoSchema.safeParse(makeTaskDto({ prompt: 'x' })).success).toBe(true)
    expect(taskDtoSchema.safeParse(makeTaskDto({ prompt: 'x'.repeat(64 * 1024) })).success).toBe(true)
    expect(taskDtoSchema.safeParse(makeTaskDto({ prompt: 'x'.repeat(64 * 1024 + 1) })).success).toBe(false)
  })

  it('requires ISO 8601 timestamps', () => {
    expect(taskDtoSchema.safeParse(makeTaskDto({ createdAt: 'yesterday' })).success).toBe(false)
    expect(taskDtoSchema.safeParse(makeTaskDto({ updatedAt: '2026-10-29T00:00:00+08:00' })).success).toBe(false)
  })
})

describe('principal union', () => {
  const validPrincipals = [
    { kind: 'web_user', userId: 'u1' },
    { kind: 'mainagent_session', conversationId: newConversationId() },
    { kind: 'mainagent_session', nativeSessionId: 'session-00000000-0000-4000-8000-000000000000' },
    { kind: 'agent', agentId: newAgentId() },
    { kind: 'flow_run', flowRunId: newFlowRunId(), stepAttemptId: 'step-1' },
  ]

  it.each(validPrincipals)('accepts %s principals', (principal) => {
    expect(principalSchema.safeParse(principal).success).toBe(true)
  })

  it('rejects unknown principal kinds', () => {
    expect(principalSchema.safeParse({ kind: 'system', userId: 'u1' }).success).toBe(false)
  })

  it('rejects missing identity fields per variant', () => {
    expect(principalSchema.safeParse({ kind: 'web_user' }).success).toBe(false)
    expect(principalSchema.safeParse({ kind: 'mainagent_session' }).success).toBe(false)
    expect(principalSchema.safeParse({ kind: 'agent' }).success).toBe(false)
    expect(principalSchema.safeParse({ kind: 'flow_run' }).success).toBe(false)
  })

  it('rejects unknown keys per variant (strict)', () => {
    expect(principalSchema.safeParse({ kind: 'agent', agentId: newAgentId(), role: 'expert' }).success).toBe(false)
  })

  it('requires properly prefixed ids', () => {
    expect(principalSchema.safeParse({ kind: 'agent', agentId: newTaskId() }).success).toBe(false)
    expect(principalSchema.safeParse({ kind: 'mainagent_session', conversationId: newAgentId() }).success).toBe(false)
    expect(principalSchema.safeParse({ kind: 'flow_run', flowRunId: newTaskId() }).success).toBe(false)
  })

  it('requires exactly one mainagent identity branch', () => {
    const conversationId = newConversationId()
    expect(
      principalSchema.safeParse({
        kind: 'mainagent_session',
        conversationId,
        nativeSessionId: 'session-both',
      }).success,
    ).toBe(false)
    expect(
      principalSchema.safeParse({ kind: 'mainagent_session', nativeSessionId: '' }).success,
    ).toBe(false)
    expect(
      principalSchema.safeParse({
        kind: 'mainagent_session',
        nativeSessionId: 'x'.repeat(NATIVE_SESSION_ID_MAX_CHARS + 1),
      }).success,
    ).toBe(false)
    // Host-minted ids are not prefix-checked: only the bounds above apply.
    expect(
      principalSchema.safeParse({ kind: 'mainagent_session', nativeSessionId: 'native-1' })
        .success,
    ).toBe(true)
  })

  it('derives distinct identities for platform and native mainagent sessions', () => {
    const conversationId = newConversationId()
    expect(
      principalIdentity({ kind: 'mainagent_session', conversationId }),
    ).toBe(`mainagent_session:${conversationId}`)
    expect(
      principalIdentity({ kind: 'mainagent_session', nativeSessionId: 'session-abc' }),
    ).toBe('mainagent:native:session-abc')
  })
})

describe('peerPolicy four segments', () => {
  const validPolicy = {
    deliverableConversations: [newConversationId()],
    wakeableTargets: [newAgentId()],
    requestableActions: { actions: ['send_message'], resourceIds: [newResourceId()] },
    replyableData: { classes: ['summary'], maxBytes: 4096 },
  }

  it('accepts all four segments', () => {
    expect(peerPolicySchema.safeParse(validPolicy).success).toBe(true)
  })

  it.each([
    'deliverableConversations',
    'wakeableTargets',
    'requestableActions',
    'replyableData',
  ])('requires the %s segment', (segment) => {
    const policy: Record<string, unknown> = { ...validPolicy }
    delete policy[segment]
    expect(peerPolicySchema.safeParse(policy).success).toBe(false)
  })

  it('rejects unknown keys at every level (strict)', () => {
    expect(peerPolicySchema.safeParse({ ...validPolicy, canCall: true }).success).toBe(false)
    expect(
      peerPolicySchema.safeParse({
        ...validPolicy,
        requestableActions: { ...validPolicy.requestableActions, tools: ['bash'] },
      }).success,
    ).toBe(false)
    expect(
      peerPolicySchema.safeParse({
        ...validPolicy,
        replyableData: { ...validPolicy.replyableData, maxBytes: -1 },
      }).success,
    ).toBe(false)
  })

  it('validates reply data classes and non-negative integer maxBytes', () => {
    expect(
      peerPolicySchema.safeParse({
        ...validPolicy,
        replyableData: { classes: ['unknown_class'], maxBytes: 0 },
      }).success,
    ).toBe(false)
    expect(
      peerPolicySchema.safeParse({
        ...validPolicy,
        replyableData: { classes: [], maxBytes: 1.5 },
      }).success,
    ).toBe(false)
  })
})
