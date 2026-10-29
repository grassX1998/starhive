import { describe, expect, it } from 'vitest'
import {
  legalTransitions,
  newAttemptId,
  newConversationId,
  newTaskId,
  type AttemptId,
} from '@starhive/contracts'
import { rawExec, rawRows } from '../core/store/test-helpers.js'
import { TaskError } from './errors.js'
import {
  createTask,
  HASH_A,
  makePolicy,
  makeService,
  NOW,
  receiptEvidenceFor,
  receiptInput,
  requestKey,
  taskInState,
} from './test-helpers.js'

function auditActions(dbPath: string): string[] {
  return rawRows(dbPath, 'SELECT action FROM audit_log ORDER BY id').map((row) =>
    String(row.action),
  )
}

function auditDetails(dbPath: string): Array<Record<string, unknown>> {
  return rawRows(dbPath, 'SELECT action, detail FROM audit_log ORDER BY id').map((row) => ({
    action: String(row.action),
    detail:
      row.detail === null || row.detail === undefined
        ? undefined
        : (JSON.parse(String(row.detail)) as Record<string, unknown>),
  }))
}

describe('receipt transition matrix (generated from contracts legalTransitions)', () => {
  it('applies every legal receipt-backed transition', () => {
    const { service } = makeService()
    const rows = legalTransitions
      .map((row) => ({ row, evidence: receiptEvidenceFor(row) }))
      .filter(
        (entry): entry is { row: (typeof legalTransitions)[number]; evidence: NonNullable<ReturnType<typeof receiptEvidenceFor>> } =>
          entry.evidence !== undefined,
      )

    expect(rows.length).toBeGreaterThanOrEqual(6)

    rows.forEach(({ row, evidence }, index) => {
      const from = row.from as 'queued' | 'running' | 'uncertain'
      const view = taskInState(service, from, {
        requestKey: requestKey(`matrix-${index}`, HASH_A),
      })
      const result = service.receiveReceipt(receiptInput(view, evidence))

      expect(result.applied, `${row.from}→${row.to} via ${row.evidence}`).toBe(true)
      expect(result.outcome).toBe('applied')
      expect(result.task?.task.status).toBe(row.to)
      expect(result.task?.task.delivery).toBe('acked')
      expect(result.task?.attempts).toHaveLength(1)
      expect(result.task?.attempt.state).toBe(
        evidence.kind === 'started' ? 'started' : 'finished',
      )
    })
  })

  it('ignores evidence that is not legal from the current state', () => {
    const { service } = makeService()
    const queued = createTask(service).task

    const result = service.receiveReceipt(
      receiptInput(queued, { kind: 'result', outcome: 'succeeded', artifacts: [] }),
    )
    expect(result.applied).toBe(false)
    expect(result.outcome).toBe('illegal')
    expect(result.task?.task.status).toBe('queued')
  })
})

describe('terminal and late evidence', () => {
  it('audits and ignores evidence after a terminal status', () => {
    const { store, service } = makeService()
    const running = taskInState(service, 'running', {
      requestKey: requestKey('late', HASH_A),
    })
    const succeeded = service.receiveReceipt(
      receiptInput(running, { kind: 'result', outcome: 'succeeded', artifacts: [] }),
    )
    const terminal = succeeded.task!
    expect(terminal.task.status).toBe('succeeded')

    const lateResult = service.receiveReceipt(
      receiptInput(terminal, { kind: 'result', outcome: 'failed', artifacts: [] }),
    )
    const lateStarted = service.receiveReceipt(receiptInput(terminal, { kind: 'started' }))

    expect(lateResult.applied).toBe(false)
    expect(lateResult.outcome).toBe('late')
    expect(lateResult.task?.task.status).toBe('succeeded')
    expect(lateStarted.applied).toBe(false)
    expect(auditActions(store.dbPath)).toContain('task.receipt.late')
    expect(service.get(terminal.task.taskId)?.task.status).toBe('succeeded')
  })

  it('is idempotent for a repeated result receipt while preserving one transition', () => {
    const { store, service } = makeService()
    const running = taskInState(service, 'running', {
      requestKey: requestKey('repeat', HASH_A),
    })
    const evidence = {
      kind: 'result' as const,
      outcome: 'succeeded' as const,
      artifacts: [],
    }

    const baseline = auditActions(store.dbPath).filter(
      (action) => action === 'task.receipt.applied',
    ).length
    const first = service.receiveReceipt(receiptInput(running, evidence))
    const second = service.receiveReceipt(receiptInput(running, evidence))

    expect(first.applied).toBe(true)
    expect(second.applied).toBe(false)
    expect(
      auditActions(store.dbPath).filter((action) => action === 'task.receipt.applied'),
    ).toHaveLength(baseline + 1)
  })
})

describe('cancellation races (first evidence wins)', () => {
  it('lets a result that arrives first win, auditing the failed cancellation', () => {
    const { store, service } = makeService()
    const running = taskInState(service, 'running', {
      requestKey: requestKey('race-result', HASH_A),
    })

    const cancel = service.requestCancel(running.task.taskId, running.task.principal)
    expect(cancel).toMatchObject({ accepted: true, cancelRequested: true, status: 'running' })

    const result = service.receiveReceipt(
      receiptInput(running, { kind: 'result', outcome: 'succeeded', artifacts: [] }),
    )

    expect(result.applied).toBe(true)
    expect(result.task?.task.status).toBe('succeeded')
    expect(result.task?.task.cancelRequested).toBe(true)
    const detail = auditDetails(store.dbPath).find(
      (entry) => entry.action === 'task.cancel.failed',
    )
    expect(detail?.detail).toMatchObject({ status: 'succeeded', outcome: 'succeeded' })
  })

  it('lets cancellation evidence win, auditing a result that arrives afterwards', () => {
    const { store, service } = makeService()
    const running = taskInState(service, 'running', {
      requestKey: requestKey('race-cancel', HASH_A),
    })
    service.requestCancel(running.task.taskId, running.task.principal)

    const cancelled = service.receiveReceipt(
      receiptInput(running, { kind: 'stop', source: 'process_exit' }),
    )
    expect(cancelled.applied).toBe(true)
    expect(cancelled.task?.task.status).toBe('cancelled')

    const lateResult = service.receiveReceipt(
      receiptInput(running, { kind: 'result', outcome: 'succeeded', artifacts: [] }),
    )
    expect(lateResult.applied).toBe(false)
    expect(lateResult.outcome).toBe('late')
    expect(lateResult.task?.task.status).toBe('cancelled')
    expect(auditActions(store.dbPath)).toContain('task.receipt.after_cancel')
  })

  it('treats cancel.before_execution from queued as cancellation evidence', () => {
    const { service } = makeService()
    const queued = createTask(service, { requestKey: requestKey('queued-cancel', HASH_A) }).task

    service.requestCancel(queued.task.taskId, queued.task.principal)
    const cancelled = service.receiveReceipt(
      receiptInput(queued, { kind: 'cancel_before_execution' }),
    )

    expect(cancelled.applied).toBe(true)
    expect(cancelled.task?.task.status).toBe('cancelled')
  })
})

describe('fencing: stale attempt / token', () => {
  function installNewerAttempt(dbPath: string, taskId: string): AttemptId {
    const next = newAttemptId()
    const at = new Date(NOW).toISOString()
    rawExec(
      dbPath,
      `INSERT INTO task_attempts (attempt_id, task_id, token, state, created_at, updated_at)
       VALUES (?, ?, 2, 'dispatched', ?, ?)`,
      next,
      taskId,
      at,
      at,
    )
    rawExec(
      dbPath,
      `UPDATE tasks SET attempt_id = ?, attempt_token = 2 WHERE task_id = ?`,
      next,
      taskId,
    )
    return next
  }

  it('rejects a receipt from a superseded attempt without changing status', () => {
    const { store, service } = makeService()
    const running = taskInState(service, 'running', {
      requestKey: requestKey('stale-attempt', HASH_A),
    })
    const staleAttempt = running.attempt
    installNewerAttempt(store.dbPath, running.task.taskId)

    const stale = service.receiveReceipt({
      taskId: running.task.taskId,
      attemptId: staleAttempt.attemptId,
      evidence: { kind: 'result', outcome: 'succeeded', artifacts: [] },
      token: staleAttempt.token,
    })

    expect(stale.applied).toBe(false)
    expect(stale.outcome).toBe('stale_attempt')
    expect(service.get(running.task.taskId)?.task.status).toBe('running')
    expect(auditActions(store.dbPath)).toContain('task.receipt.stale_attempt')
  })

  it('rejects an expired token on the current attempt and accepts the current token', () => {
    const { store, service } = makeService()
    const running = taskInState(service, 'running', {
      requestKey: requestKey('stale-token', HASH_A),
    })
    const newerAttempt = installNewerAttempt(store.dbPath, running.task.taskId)

    const stale = service.receiveReceipt({
      taskId: running.task.taskId,
      attemptId: newerAttempt,
      evidence: { kind: 'result', outcome: 'succeeded', artifacts: [] },
      token: 1,
    })
    expect(stale.applied).toBe(false)
    expect(stale.outcome).toBe('stale_token')
    expect(service.get(running.task.taskId)?.task.status).toBe('running')

    const accepted = service.receiveReceipt({
      taskId: running.task.taskId,
      attemptId: newerAttempt,
      evidence: { kind: 'result', outcome: 'succeeded', artifacts: [] },
      token: 2,
    })
    expect(accepted.applied).toBe(true)
    expect(accepted.task?.task.status).toBe('succeeded')
    expect(accepted.task?.attempts).toHaveLength(2)
  })

  it('accepts the current attempt when the wire receipt carries no token', () => {
    const { service } = makeService()
    const running = taskInState(service, 'running', {
      requestKey: requestKey('no-token', HASH_A),
    })

    const result = service.receiveReceipt(
      receiptInput(running, { kind: 'result', outcome: 'succeeded', artifacts: [] }),
    )
    expect(result.applied).toBe(true)
  })
})

describe('native session back-link', () => {
  it('hands the started native session to the frozen conversation', () => {
    const { service } = makeService()
    const calls: unknown[] = []
    service.setSessionLinker((input) => calls.push(input))
    const conversationId = newConversationId()
    const queued = createTask(service, {
      conversationId,
      requestKey: requestKey('link-session', HASH_A),
    }).task

    const started = service.receiveReceipt(
      receiptInput(queued, { kind: 'started', nativeSessionId: 'ses_native_1' }),
    )

    expect(started.applied).toBe(true)
    expect(calls).toEqual([
      {
        taskId: queued.task.taskId,
        conversationId,
        nativeSessionId: 'ses_native_1',
        deviceId: queued.executionSnapshot.resolvedTarget.deviceId,
      },
    ])
  })

  it('does not link without a frozen conversation or native session', () => {
    const { service } = makeService()
    const calls: unknown[] = []
    service.setSessionLinker((input) => calls.push(input))

    const withConversation = createTask(service, {
      conversationId: newConversationId(),
      requestKey: requestKey('no-native', HASH_A),
    }).task
    service.receiveReceipt(receiptInput(withConversation, { kind: 'started' }))

    const withoutConversation = createTask(service, {
      requestKey: requestKey('no-conversation', HASH_A),
    }).task
    service.receiveReceipt(
      receiptInput(withoutConversation, { kind: 'started', nativeSessionId: 'ses_native_2' }),
    )

    expect(calls).toEqual([])
  })
})

describe('receipt validation', () => {
  it('audits unknown Task receipts without throwing', () => {
    const { store, service } = makeService()

    const result = service.receiveReceipt({
      taskId: newTaskId(),
      attemptId: newAttemptId(),
      evidence: { kind: 'started' },
    })

    expect(result.applied).toBe(false)
    expect(result.outcome).toBe('unknown_task')
    expect(auditActions(store.dbPath)).toContain('task.receipt.unknown')
  })

  it('rejects malformed evidence as invalid_request', () => {
    const { service } = makeService()
    const queued = createTask(service).task

    expect(() =>
      service.receiveReceipt({
        taskId: queued.task.taskId,
        attemptId: queued.attempt.attemptId,
        evidence: { kind: 'nope' } as never,
      }),
    ).toThrow(TaskError)
  })

  it('updates delivery and attempt state on an accepted receipt', () => {
    const { service } = makeService()
    const queued = createTask(service).task
    expect(queued.task.delivery).toBe('pending')

    const started = service.receiveReceipt(receiptInput(queued, { kind: 'started' }))
    expect(started.task?.task.delivery).toBe('acked')
    expect(started.task?.attempt.state).toBe('started')
    expect(started.task?.task.status).toBe('running')
  })
})
