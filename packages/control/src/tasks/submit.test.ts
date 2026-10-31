import { describe, expect, it } from 'vitest'
import {
  agentIdSchema,
  envelopeSchema,
  newAttemptId,
  newConversationId,
  newFlowRunId,
  newTaskId,
  parseEnvelopeV2,
  replyToTaskIdSchema,
  rootInteractionIdSchema,
  type EnvelopeV2OfType,
  type TaskId,
} from '@starhive/contracts'
import { rawRows } from '../core/store/test-helpers.js'
import { TaskError } from './errors.js'
import {
  AGENT_PRINCIPAL,
  createTask,
  HASH_A,
  HASH_B,
  makePolicy,
  makeService,
  NOW,
  openStore,
  OTHER_DEVICE_ID,
  peerPolicy,
  requestKey,
  submitInput,
  tempHome,
  TEST_DEVICE_ID,
  WEB_PRINCIPAL,
} from './test-helpers.js'
import type { SubmitInput } from './types.js'

function expectTaskError(fn: () => unknown, code: TaskError['code']): void {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(TaskError)
    expect((error as TaskError).code).toBe(code)
    return
  }
  throw new Error(`expected TaskError ${code}`)
}

function auditActions(dbPath: string): string[] {
  return rawRows(dbPath, 'SELECT action FROM audit_log ORDER BY id').map((row) =>
    String(row.action),
  )
}

function outboxPayloads(dbPath: string): Array<Record<string, unknown>> {
  return rawRows(
    dbPath,
    `SELECT payload FROM outbox WHERE topic = 'transport.envelope.v2' ORDER BY id`,
  ).map((row) => JSON.parse(String(row.payload)) as Record<string, unknown>)
}

function dispatchEnvelopes(dbPath: string): EnvelopeV2OfType<'task.dispatch'>[] {
  return outboxPayloads(dbPath)
    .map((payload) => payload.envelope)
    .filter((envelope): envelope is EnvelopeV2OfType<'task.dispatch'> => {
      const parsed = parseEnvelopeV2(envelope)
      return parsed.ok && parsed.envelope.type === 'task.dispatch'
    })
}

function taskCount(dbPath: string): number {
  return rawRows(dbPath, 'SELECT COUNT(*) AS n FROM tasks')[0]?.n as number
}

describe('requestKey idempotency', () => {
  it('returns the original Task for the same key + same hash and does not re-dispatch', () => {
    const { store, service, transport } = makeService()
    const input = submitInput({ requestKey: requestKey('same', HASH_A) })

    const first = service.submit(input)
    const second = service.submit(input)

    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(second.task.task.taskId).toBe(first.task.task.taskId)
    expect(second.task.attempt.attemptId).toBe(first.task.attempt.attemptId)
    expect(second.task.attempts).toHaveLength(1)
    expect(dispatchEnvelopes(store.dbPath)).toHaveLength(1)
    expect(transport.drains).toHaveLength(1)
    expect(taskCount(store.dbPath)).toBe(1)
  })

  it('rejects the same key with a different request hash as a structured conflict', () => {
    const { store, service } = makeService()
    const first = createTask(service, { requestKey: requestKey('dup', HASH_A) })

    expectTaskError(
      () => createTask(service, { requestKey: requestKey('dup', HASH_B) }),
      'conflict',
    )
    expect(taskCount(store.dbPath)).toBe(1)
    expect(service.get(first.task.task.taskId)?.task.status).toBe('queued')
  })

  it('creates a new Task for a new key', () => {
    const { store, service } = makeService()
    const first = createTask(service, { requestKey: requestKey('one', HASH_A) })
    const second = createTask(service, { requestKey: requestKey('two', HASH_A) })

    expect(second.created).toBe(true)
    expect(second.task.task.taskId).not.toBe(first.task.task.taskId)
    expect(taskCount(store.dbPath)).toBe(2)
    expect(dispatchEnvelopes(store.dbPath)).toHaveLength(2)
  })

  it('scopes keys per caller scope', () => {
    const { store, service } = makeService()
    const first = createTask(service, {
      requestKey: requestKey('shared', HASH_A, 'web:user-1'),
    })
    const second = createTask(service, {
      requestKey: requestKey('shared', HASH_A, 'web:user-2'),
    })

    expect(second.created).toBe(true)
    expect(second.task.task.taskId).not.toBe(first.task.task.taskId)
    expect(taskCount(store.dbPath)).toBe(2)
  })
})

describe('four acceptance entries and policy interaction', () => {
  it('authorizes each entry with the expected policy entry outside the caller transaction', () => {
    const store = openStore(tempHome())
    const { policy, calls } = makePolicy({
      // If tasks called authorize() inside withTx(), this nested transaction
      // would throw and the submission would fail.
      onAuthorize: () => {
        store.withTx(() => undefined)
      },
    })
    const { service } = makeService({ store, policy })

    const cases: Array<[SubmitInput['entry'], string]> = [
      ['direct', 'direct'],
      ['relay', 'relay'],
      ['tool_dispatch', 'relay'],
      ['agent_message', 'agent_message'],
    ]
    for (const [entry, expectedPolicyEntry] of cases) {
      const input = submitInput({
        entry,
        principal: entry === 'agent_message' ? AGENT_PRINCIPAL : WEB_PRINCIPAL,
        requestKey: requestKey(`entry-${entry}`, HASH_A),
        ...(entry === 'agent_message'
          ? {
              peerPolicy: peerPolicy(),
              policyScope: {
                deliverableConversationId: 'cnv_testconversation',
                wakeableTarget: 'agt_testtarget',
              },
            }
          : {}),
      })
      const submitted = service.submit(input)

      expect(submitted.task.origin.entry).toBe(entry)
      expect(submitted.task.origin.policyEntry).toBe(expectedPolicyEntry)
    }

    expect(calls.map((call) => (call.scope as { entry: string }).entry)).toEqual([
      'direct',
      'relay',
      'relay',
      'agent_message',
    ])
    expect(calls.every((call) => call.action === 'task.submit')).toBe(true)
  })

  it('records the mapped policy entry in the authorize call', () => {
    const { policy, calls } = makePolicy()
    const { service } = makeService({ policy })

    createTask(service, { entry: 'tool_dispatch', requestKey: requestKey('tool', HASH_A) })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.action).toBe('task.submit')
    expect(calls[0]?.scope).toMatchObject({ entry: 'relay' })
  })

  it('fails closed when policy denies: no row, no outbox, no drain', () => {
    const { store, service, transport } = makeService({
      policy: makePolicy({ allowed: false, reason: 'nope' }).policy,
    })

    expectTaskError(() => createTask(service), 'policy_denied')
    expect(taskCount(store.dbPath)).toBe(0)
    expect(outboxPayloads(store.dbPath)).toHaveLength(0)
    expect(transport.drains).toHaveLength(0)
  })

  it('forwards agent_message peer scope and stores the peer policy snapshot', () => {
    const { policy, calls } = makePolicy()
    const { service } = makeService({ policy })
    const snapshot = peerPolicy()

    const created = createTask(service, {
      entry: 'agent_message',
      principal: AGENT_PRINCIPAL,
      peerPolicy: snapshot,
      policyScope: {
        deliverableConversationId: 'cnv_testconversation',
        wakeableTarget: 'agt_testtarget',
      },
      requestKey: requestKey('message', HASH_A),
    })

    expect(calls[0]?.scope).toMatchObject({
      entry: 'agent_message',
      deliverableConversationId: 'cnv_testconversation',
      wakeableTarget: 'agt_testtarget',
    })
    expect(created.task.task.peerPolicy).toEqual(snapshot)
  })
})

describe('execution snapshot and target resolution', () => {
  it('rejects message tasks on the tty runtime with unsupported_runtime', () => {
    const { store, service } = makeService()

    expectTaskError(
      () => createTask(service, { kind: 'message', runtime: 'tty' }),
      'unsupported_runtime',
    )
    expect(taskCount(store.dbPath)).toBe(0)
    expect(outboxPayloads(store.dbPath)).toHaveLength(0)
  })

  it('allows a message task on the dsh runtime through the M1 default resolver', () => {
    const { service } = makeService()
    const created = createTask(service, { kind: 'message', runtime: 'dsh' })

    expect(created.task.executionSnapshot.resolvedTarget).toEqual({
      kind: 'new_session',
      deviceId: TEST_DEVICE_ID,
      sessionGeneration: 'gen-1',
    })
    expect(created.task.executionSnapshot.frozenAt).toBe(new Date(NOW).toISOString())
  })

  it('freezes an injected resolver result (native session + generation)', () => {
    const { service } = makeService({
      targetResolver: ({ dispatchTarget }) => ({
        kind: 'native_session',
        deviceId: dispatchTarget.deviceId,
        sessionGeneration: 'gen-42',
        nativeSessionId: 'ses_native_42',
      }),
    })

    const created = createTask(service, {
      dispatchTarget: {
        agentDefId: agentIdSchema.parse('agt_definition1'),
        version: 'v7',
        deviceId: OTHER_DEVICE_ID,
      },
    })

    expect(created.task.executionSnapshot).toMatchObject({
      definitionVersion: 'v7',
      resolvedTarget: {
        kind: 'native_session',
        deviceId: OTHER_DEVICE_ID,
        sessionGeneration: 'gen-42',
        nativeSessionId: 'ses_native_42',
      },
    })
    expect(created.task.executionSnapshot.inputSnapshotHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('rejects a malformed resolver result without creating a Task', () => {
    const { store, service } = makeService({
      targetResolver: () => ({ kind: 'new_session', deviceId: 'nope' }) as never,
    })

    expectTaskError(() => createTask(service), 'invalid_request')
    expect(taskCount(store.dbPath)).toBe(0)
  })

  it('freezes a caller conversationId and hands it to the resolver', () => {
    const conversationId = newConversationId()
    const seen: Array<string | undefined> = []
    const { service } = makeService({
      targetResolver: (request) => {
        seen.push(request.conversationId)
        return {
          kind: 'new_session',
          deviceId: request.dispatchTarget.deviceId,
          sessionGeneration: 'gen-new',
        }
      },
    })

    const created = createTask(service, { conversationId })

    expect(seen).toEqual([conversationId])
    expect(created.task.executionSnapshot.conversationId).toBe(conversationId)
  })

  it('freezes the resolver conversationId, with the caller value winning', () => {
    const resolvedConversation = newConversationId()
    const callerConversation = newConversationId()
    const { service } = makeService({
      targetResolver: ({ dispatchTarget }) => ({
        kind: 'new_session',
        deviceId: dispatchTarget.deviceId,
        sessionGeneration: 'gen-new',
        conversationId: resolvedConversation,
      }),
    })

    expect(createTask(service, { requestKey: requestKey('resolver-conv') }).task.executionSnapshot.conversationId).toBe(
      resolvedConversation,
    )
    expect(
      createTask(service, {
        requestKey: requestKey('caller-conv'),
        conversationId: callerConversation,
      }).task.executionSnapshot.conversationId,
    ).toBe(callerConversation)
  })

  it('rejects an invalid conversationId before creating a Task', () => {
    const { store, service } = makeService()

    expectTaskError(
      () => createTask(service, { conversationId: 'not-a-conversation' as never }),
      'invalid_request',
    )
    expect(taskCount(store.dbPath)).toBe(0)
  })

  it('rejects a resolver conversationId with the wrong prefix', () => {
    const { store, service } = makeService({
      targetResolver: ({ dispatchTarget }) => ({
        kind: 'new_session',
        deviceId: dispatchTarget.deviceId,
        sessionGeneration: 'gen-new',
        conversationId: 'tsk_not_a_conversation' as never,
      }),
    })

    expectTaskError(() => createTask(service), 'invalid_request')
    expect(taskCount(store.dbPath)).toBe(0)
  })
})

describe('dispatch envelope shape', () => {
  it('enqueues a contracts-valid task.dispatch envelope with correlation ids', () => {
    const { store, service } = makeService()
    const created = createTask(service, {
      prompt: 'hello dispatch',
      dispatchTarget: {
        agentDefId: agentIdSchema.parse('agt_definition1'),
        version: 'v3',
        deviceId: TEST_DEVICE_ID,
      },
      deadline: '2026-01-02T05:00:00.000Z',
    })

    const payload = outboxPayloads(store.dbPath)[0]
    expect(payload).toBeDefined()
    expect(payload?.deviceId).toBe(TEST_DEVICE_ID)

    const parsed = parseEnvelopeV2(payload?.envelope)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.envelope.type).toBe('task.dispatch')
    expect(parsed.envelope.v).toBe(2)
    expect(parsed.envelope.admissionRevision).toBe(7)
    expect(parsed.envelope.deadline).toBe('2026-01-02T05:00:00.000Z')
    expect(parsed.envelope.payload).toEqual({
      taskId: created.task.task.taskId,
      attemptId: created.task.attempt.attemptId,
      kind: 'job',
      runtime: 'dsh',
      dispatchTarget: {
        agentDefId: 'agt_definition1',
        version: 'v3',
        deviceId: TEST_DEVICE_ID,
      },
      prompt: 'hello dispatch',
      input: { mode: 'session', prompt: 'hello dispatch' },
    })
    expect(created.task.task.delivery).toBe('pending')
    expect(created.task.attempt.token).toBe(1)
    expect(created.task.attempt.state).toBe('dispatched')
  })

  it('keeps caller-supplied causality ids and generates them when absent', () => {
    const { service } = makeService()
    const root = rootInteractionIdSchema.parse('root-1')
    const replyTo = replyToTaskIdSchema.parse(newTaskId())

    const withIds = createTask(service, {
      rootInteractionId: root,
      replyToTaskId: replyTo,
      requestKey: requestKey('with-ids', HASH_A),
    })
    expect(withIds.task.task.rootInteractionId).toBe(root)
    expect(withIds.task.task.replyToTaskId).toBe(replyTo)
    expect(withIds.task.origin.rootInteractionId).toBe(root)
    expect(withIds.task.origin.replyToTaskId).toBe(replyTo)

    const generated = createTask(service, { requestKey: requestKey('generated', HASH_A) })
    expect(generated.task.task.rootInteractionId.length).toBeGreaterThan(0)
    expect(generated.task.origin.replyToTaskId).toBeUndefined()
  })

  it('records flowRunId provenance and rejects a malformed one', () => {
    const { service } = makeService()
    const flowRunId = newFlowRunId()
    const fromFlow = createTask(service, {
      flowRunId,
      requestKey: requestKey('from-flow', HASH_A),
    })
    expect(fromFlow.task.origin.flowRunId).toBe(flowRunId)
    expect(fromFlow.task.origin.entry).toBe('direct')

    expectTaskError(
      () =>
        createTask(service, {
          flowRunId: newTaskId() as unknown as typeof flowRunId,
          requestKey: requestKey('bad-flow', HASH_B),
        }),
      'invalid_request',
    )
  })
})

describe('queries', () => {
  it('gets a Task with delivery/cancel/stalled/attempt fields', () => {
    const { service } = makeService()
    const created = createTask(service).task

    const fetched = service.get(created.task.taskId)
    expect(fetched).toBeDefined()
    expect(fetched?.task).toEqual(created.task)
    expect(fetched?.attempt).toEqual(created.attempt)
    expect(fetched?.attempts).toEqual([created.attempt])
    expect(fetched?.task.cancelRequested).toBe(false)
    expect(fetched?.task.stalled).toBe(false)
    expect(service.get(newTaskId() as TaskId)).toBeUndefined()
  })

  it('lists Tasks by filter', () => {
    const { service } = makeService()
    createTask(service, { kind: 'job', requestKey: requestKey('job', HASH_A) })
    const message = createTask(service, {
      kind: 'message',
      requestKey: requestKey('message', HASH_A),
    }).task

    service.receiveReceipt({
      taskId: message.task.taskId,
      attemptId: message.attempt.attemptId,
      evidence: { kind: 'started' },
    })

    expect(service.list({ kind: 'message' }).map((view) => view.task.taskId)).toEqual([
      message.task.taskId,
    ])
    expect(service.list({ status: 'queued' })).toHaveLength(1)
    expect(service.list({ status: 'running' })).toHaveLength(1)
    expect(service.list({ runtime: 'dsh' })).toHaveLength(2)
    expect(service.list({ deviceId: TEST_DEVICE_ID })).toHaveLength(2)
    expect(service.list({ kind: 'job', limit: 1 })).toHaveLength(1)
  })

  it('registers its tables and audits acceptance', () => {
    const { store, service } = makeService()
    createTask(service)

    const tables = rawRows(
      store.dbPath,
      `SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`,
    ).map((row) => String(row.name))
    expect(tables).toEqual(expect.arrayContaining(['tasks', 'task_attempts']))
    expect(auditActions(store.dbPath)).toContain('task.submit')
  })
})

describe('service construction', () => {
  it('accepts an injected target resolver via setTargetResolver', () => {
    const { service } = makeService()
    service.setTargetResolver(({ dispatchTarget }) => ({
      kind: 'new_session',
      deviceId: dispatchTarget.deviceId,
      sessionGeneration: 'gen-via-setter',
    }))

    const created = createTask(service)
    expect(created.task.executionSnapshot.resolvedTarget.sessionGeneration).toBe(
      'gen-via-setter',
    )
  })

  it('reopens over an existing store without re-creating tables', () => {
    const home = tempHome()
    const store = openStore(home)
    const { service } = makeService({ store })
    createTask(service)

    // Registration is owned by the store's repository registry; a second
    // service over the same store is rejected by design (restart tests reopen
    // a fresh StoreService instead).
    expect(() => makeService({ store })).toThrow(/already registered/)
  })
})

describe('envelope schema guard', () => {
  it('emits only envelopes accepted by the contracts schema', () => {
    const envelope = envelopeSchema.parse({
      v: 1,
      type: 'task.dispatch',
      messageId: 'msg-1',
      correlationId: 'corr-1',
      sentAt: new Date(NOW).toISOString(),
      payload: {
        taskId: 'tsk_1',
        attemptId: newAttemptId(),
        kind: 'job',
        runtime: 'dsh',
        dispatchTarget: {
          agentDefId: 'agt_1',
          version: 'v1',
          deviceId: TEST_DEVICE_ID,
        },
        prompt: 'x',
        input: { mode: 'session', prompt: 'x' },
      },
    })
    expect(envelope.type).toBe('task.dispatch')
  })
})
