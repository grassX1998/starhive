import { describe, expect, it } from 'vitest'
import {
  newTaskId,
  parseEnvelopeV2,
  type EnvelopeV2OfType,
} from '@starhive/contracts'
import { rawRows } from '../core/store/test-helpers.js'
import { TaskError } from './errors.js'
import {
  createTask,
  HASH_A,
  makeService,
  NOW,
  receiptInput,
  requestKey,
  taskInState,
  type PolicyCall,
} from './test-helpers.js'
import type { TaskPolicy } from './types.js'

function auditActions(dbPath: string): string[] {
  return rawRows(dbPath, 'SELECT action FROM audit_log ORDER BY id').map((row) =>
    String(row.action),
  )
}

function envelopes(dbPath: string): EnvelopeV2OfType<'task.cancel'>[] {
  return rawRows(
    dbPath,
    `SELECT payload FROM outbox WHERE topic = 'transport.envelope.v2' ORDER BY id`,
  )
    .map((row) => {
      const payload = JSON.parse(String(row.payload)) as { envelope: unknown }
      return parseEnvelopeV2(payload.envelope)
    })
    .filter(
      (parsed): parsed is { ok: true; envelope: EnvelopeV2OfType<'task.cancel'> } =>
        parsed.ok && parsed.envelope.type === 'task.cancel',
    )
    .map((parsed) => parsed.envelope)
}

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

describe('requestCancel', () => {
  it('sets cancelRequested, keeps status, and emits a contracts-valid task.cancel', () => {
    const { store, service, transport } = makeService()
    const queued = createTask(service).task

    const result = service.requestCancel(
      queued.task.taskId,
      queued.task.principal,
      'user changed their mind',
    )

    expect(result).toEqual({
      accepted: true,
      cancelRequested: true,
      status: 'queued',
    })
    const fetched = service.get(queued.task.taskId)
    expect(fetched?.task.cancelRequested).toBe(true)
    expect(fetched?.task.status).toBe('queued')
    expect(fetched?.task.delivery).toBe('pending')

    const cancels = envelopes(store.dbPath)
    expect(cancels).toHaveLength(1)
    expect(cancels[0]?.payload).toEqual({
      taskId: queued.task.taskId,
      attemptId: queued.attempt.attemptId,
      reason: 'user changed their mind',
    })
    expect(transport.drains).toHaveLength(2)
    expect(auditActions(store.dbPath)).toContain('task.cancel.requested')
  })

  it('authorizes cancellation as task.cancel with the task initiator as target', () => {
    const calls: PolicyCall[] = []
    const policy: TaskPolicy = {
      authorize(principal, action, scope) {
        calls.push({ principal, action, scope })
        return { allowed: true, action, reason: 'allow' }
      },
    }
    const { service } = makeService({ policy })
    const queued = createTask(service).task

    service.requestCancel(queued.task.taskId, queued.task.principal)

    expect(calls.at(-1)?.action).toBe('task.cancel')
    expect(calls.at(-1)?.scope).toMatchObject({
      targetPrincipal: queued.task.principal,
    })
  })

  it('fails closed when policy denies the cancellation', () => {
    const policy: TaskPolicy = {
      authorize(principal, action, scope) {
        return {
          allowed: action === 'task.submit',
          action,
          reason: action === 'task.cancel' ? 'not the initiator' : 'allow',
          ...(action === 'task.cancel' ? { code: 'POLICY_CANCEL_NOT_INITIATOR' as const } : {}),
        }
      },
    }
    const { store, service } = makeService({ policy })
    const queued = createTask(service).task

    expectTaskError(
      () => service.requestCancel(queued.task.taskId, queued.task.principal),
      'policy_denied',
    )
    expect(service.get(queued.task.taskId)?.task.cancelRequested).toBe(false)
    expect(envelopes(store.dbPath)).toHaveLength(0)
  })

  it('is idempotent: a repeated request does not emit a second cancel envelope', () => {
    const { store, service } = makeService()
    const queued = createTask(service).task

    expect(service.requestCancel(queued.task.taskId, queued.task.principal).accepted).toBe(true)
    expect(service.requestCancel(queued.task.taskId, queued.task.principal).accepted).toBe(true)
    expect(envelopes(store.dbPath)).toHaveLength(1)
  })

  it('refuses a terminal Task and audits the late cancellation', () => {
    const { store, service } = makeService()
    const running = taskInState(service, 'running', {
      requestKey: requestKey('terminal-cancel', HASH_A),
    })
    const succeeded = service.receiveReceipt(
      receiptInput(running, { kind: 'result', outcome: 'succeeded', artifacts: [] }),
    ).task!

    const result = service.requestCancel(succeeded.task.taskId, succeeded.task.principal)

    expect(result).toEqual({
      accepted: false,
      cancelRequested: false,
      status: 'succeeded',
    })
    expect(auditActions(store.dbPath)).toContain('task.cancel.too_late')
    expect(envelopes(store.dbPath)).toHaveLength(0)
  })

  it('throws not_found for an unknown Task', () => {
    const { service } = makeService()
    expectTaskError(
      () => service.requestCancel(newTaskId(), { kind: 'web_user', userId: 'x' }),
      'not_found',
    )
  })
})

describe('manual resolution', () => {
  it('resolves an uncertain Task to each terminal status with audit', () => {
    const { store, service } = makeService()
    const cases = [
      ['succeeded', 'human'],
      ['failed', 'verification'],
      ['cancelled', 'human'],
    ] as const

    cases.forEach(([to, by], index) => {
      const uncertain = taskInState(service, 'uncertain', {
        requestKey: requestKey(`resolve-${index}`, HASH_A),
      })
      const resolved = service.resolve(
        uncertain.task.taskId,
        to,
        by,
        'evidence reviewed by operator',
        uncertain.task.principal,
      )

      expect(resolved.task.status).toBe(to)
      expect(resolved.task.delivery).toBe('acked')
      expect(resolved.attempt.state).toBe('finished')
    })

    expect(
      auditActions(store.dbPath).filter((action) => action === 'task.resolve'),
    ).toHaveLength(3)
  })

  it('rejects resolution of a non-uncertain Task and audits the denial', () => {
    const { store, service } = makeService()
    const running = taskInState(service, 'running', {
      requestKey: requestKey('resolve-running', HASH_A),
    })

    expectTaskError(
      () =>
        service.resolve(
          running.task.taskId,
          'succeeded',
          'human',
          'too early',
          running.task.principal,
        ),
      'invalid_state',
    )
    expect(auditActions(store.dbPath)).toContain('task.resolve.denied')
    expect(service.get(running.task.taskId)?.task.status).toBe('running')
  })

  it('rejects illegal resolution targets and invalid rationale', () => {
    const { service } = makeService()
    const uncertain = taskInState(service, 'uncertain', {
      requestKey: requestKey('resolve-invalid', HASH_A),
    })

    expectTaskError(
      () =>
        service.resolve(
          uncertain.task.taskId,
          'running' as never,
          'human',
          'bad target',
          uncertain.task.principal,
        ),
      'invalid_request',
    )
    expectTaskError(
      () =>
        service.resolve(
          uncertain.task.taskId,
          'succeeded',
          'robot' as never,
          'bad actor',
          uncertain.task.principal,
        ),
      'invalid_request',
    )
    expectTaskError(
      () =>
        service.resolve(
          uncertain.task.taskId,
          'succeeded',
          'human',
          '',
          uncertain.task.principal,
        ),
      'invalid_request',
    )
    expect(service.get(uncertain.task.taskId)?.task.status).toBe('uncertain')
  })

  it('throws not_found for an unknown Task', () => {
    const { service } = makeService()
    expectTaskError(
      () =>
        service.resolve(
          newTaskId(),
          'succeeded',
          'human',
          'x',
          { kind: 'web_user', userId: 'x' },
        ),
      'not_found',
    )
  })
})

describe('stalled marker', () => {
  const PAST = new Date(NOW - 60 * 60 * 1000).toISOString()
  const FUTURE = new Date(NOW + 60 * 60 * 1000).toISOString()

  it('marks a queued Task whose deadline passed without changing status', () => {
    const { store, service } = makeService()
    const expired = createTask(service, {
      deadline: PAST,
      requestKey: requestKey('stalled-1', HASH_A),
    }).task

    const stalled = service.sweepStalled()

    expect(stalled).toEqual([expired.task.taskId])
    const fetched = service.get(expired.task.taskId)
    expect(fetched?.task.stalled).toBe(true)
    expect(fetched?.task.status).toBe('queued')
    expect(fetched?.task.delivery).toBe('pending')
    expect(auditActions(store.dbPath)).toContain('task.stalled')
    expect(service.sweepStalled()).toEqual([])
  })

  it('does not mark future deadlines or Tasks whose receipt proved delivery', () => {
    const { service } = makeService()
    createTask(service, { deadline: FUTURE, requestKey: requestKey('future', HASH_A) })
    const running = taskInState(service, 'running', {
      deadline: PAST,
      requestKey: requestKey('started', HASH_A),
    })

    expect(service.sweepStalled()).toEqual([])
    expect(service.get(running.task.taskId)?.task.stalled).toBe(false)
    expect(service.list({ stalled: true })).toHaveLength(0)
  })

  it('rejects an invalid sweep time', () => {
    const { service } = makeService()
    expectTaskError(() => service.sweepStalled(new Date('nope')), 'invalid_request')
  })
})
