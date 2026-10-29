import { describe, expect, it } from 'vitest'
import { rawRows } from '../core/store/test-helpers.js'
import { StoreService } from '../core/store/index.js'
import { makePolicy, makeService, makeTransport, NOW, receiptInput, requestKey, tempHome } from './test-helpers.js'
import { TaskService } from './service.js'
import type { SubmitInput } from './types.js'

function auditActions(store: StoreService): string[] {
  return rawRows(store.dbPath, 'SELECT action FROM audit_log ORDER BY id').map((row) =>
    String(row.action),
  )
}

function outboxCount(store: StoreService): number {
  return rawRows(store.dbPath, 'SELECT COUNT(*) AS n FROM outbox')[0]?.n as number
}

describe('restart recovery', () => {
  it('keeps the Task row, status and attempt across a store reopen', () => {
    const home = tempHome()
    const firstStore = new StoreService({ home })
    const { service: first } = makeService({ store: firstStore })
    const created = first.submit({
      entry: 'direct',
      principal: { kind: 'web_user', userId: 'user-1' },
      kind: 'job',
      runtime: 'dsh',
      dispatchTarget: {
        agentDefId: 'agt_definition1',
        version: 'v1',
        deviceId: 'dev_testnode',
      },
      prompt: 'survive restart',
      requestKey: requestKey('restart', undefined, 'scope-1'),
    } as unknown as SubmitInput)
    const started = first.receiveReceipt(
      receiptInput(created.task, { kind: 'started' }),
    ).task!
    expect(started.task.status).toBe('running')
    firstStore.close()

    const secondStore = new StoreService({ home })
    try {
      const { service: second } = makeService({ store: secondStore })
      const recovered = second.get(started.task.taskId)

      expect(recovered).toBeDefined()
      expect(recovered?.task.status).toBe('running')
      expect(recovered?.task.requestKey.key).toBe('restart')
      expect(recovered?.task.prompt).toBe('survive restart')
      expect(recovered?.attempt.attemptId).toBe(started.attempt.attemptId)
      expect(recovered?.attempt.token).toBe(started.attempt.token)
      expect(recovered?.attempts).toHaveLength(1)
      expect(recovered?.executionSnapshot.inputSnapshotHash).toMatch(/^[0-9a-f]{64}$/)
    } finally {
      secondStore.close()
    }
  })

  it('does not double-apply a duplicate receipt after restart', () => {
    const home = tempHome()
    const firstStore = new StoreService({ home })
    const { service: first } = makeService({ store: firstStore })
    const running = first.submit({
      entry: 'direct',
      principal: { kind: 'web_user', userId: 'user-1' },
      kind: 'job',
      runtime: 'dsh',
      dispatchTarget: {
        agentDefId: 'agt_definition1',
        version: 'v1',
        deviceId: 'dev_testnode',
      },
      prompt: 'duplicate receipt',
      requestKey: requestKey('dup-receipt', undefined, 'scope-1'),
    } as unknown as SubmitInput).task
    first.receiveReceipt(receiptInput(running, { kind: 'started' }))
    firstStore.close()

    const secondStore = new StoreService({ home })
    try {
      const { policy } = makePolicy()
      const transport = makeTransport()
      const second = new TaskService({ store: secondStore, policy, transport, now: () => NOW })
      const recovered = second.get(running.task.taskId)!
      const evidence = {
        kind: 'result' as const,
        outcome: 'succeeded' as const,
        artifacts: [],
      }

      const baseline = auditActions(secondStore).filter(
        (action) => action === 'task.receipt.applied',
      ).length
      const applied = second.receiveReceipt(receiptInput(recovered, evidence))
      const duplicate = second.receiveReceipt(receiptInput(recovered, evidence))

      expect(applied.applied).toBe(true)
      expect(duplicate.applied).toBe(false)
      expect(second.get(running.task.taskId)?.task.status).toBe('succeeded')
      expect(
        auditActions(secondStore).filter((action) => action === 'task.receipt.applied'),
      ).toHaveLength(baseline + 1)
      expect(
        rawRows(secondStore.dbPath, 'SELECT status FROM tasks WHERE task_id = ?', running.task.taskId)[0]
          ?.status,
      ).toBe('succeeded')
    } finally {
      secondStore.close()
    }
  })

  it('replays a duplicate submit after restart without re-dispatching', () => {
    const home = tempHome()
    const firstStore = new StoreService({ home })
    const { service: first } = makeService({ store: firstStore })
    const input = {
      entry: 'direct',
      principal: { kind: 'web_user', userId: 'user-1' },
      kind: 'job',
      runtime: 'dsh',
      dispatchTarget: {
        agentDefId: 'agt_definition1',
        version: 'v1',
        deviceId: 'dev_testnode',
      },
      prompt: 'replay me',
      requestKey: requestKey('replay-restart', undefined, 'scope-1'),
    } as unknown as SubmitInput
    const original = first.submit(input)
    const before = outboxCount(firstStore)
    firstStore.close()

    const secondStore = new StoreService({ home })
    try {
      const { service: second } = makeService({ store: secondStore })
      const replay = second.submit(input)

      expect(replay.created).toBe(false)
      expect(replay.task.task.taskId).toBe(original.task.task.taskId)
      expect(outboxCount(secondStore)).toBe(before)
    } finally {
      secondStore.close()
    }
  })
})
