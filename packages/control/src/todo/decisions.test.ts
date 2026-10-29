import { describe, expect, it, vi } from 'vitest'
import {
  taskIdSchema,
  type TaskId,
  type TodoDecisionAction,
} from '@starhive/contracts'
import type { SubmitInput, TaskView } from '../tasks/index.js'
import { rawExec, rawRows, useTempStores } from '../core/store/test-helpers.js'
import { TodoError } from './errors.js'
import { TodoService, type TodoTaskDispatcher } from './service.js'

const { tempHome, openStore } = useTempStores()
const NOW = Date.parse('2026-02-03T04:05:06.000Z')
const WEB = { kind: 'web_user', userId: 'web' } as const

interface Harness {
  service: TodoService
  store: ReturnType<typeof openStore>
  submit: ReturnType<typeof vi.fn>
  calls: SubmitInput[]
}

function makeService(withTasks = true): Harness {
  const store = openStore({ home: tempHome() })
  const calls: SubmitInput[] = []
  const submit = vi.fn((input: SubmitInput) => {
    calls.push(input)
    const taskId = taskIdSchema.parse(`tsk_dispatched_${calls.length}`) as TaskId
    return {
      created: true,
      task: { task: { taskId } } as unknown as TaskView,
    }
  })
  const tasks = { submit } as unknown as TodoTaskDispatcher
  const service = new TodoService({
    store,
    ...(withTasks ? { tasks } : {}),
    now: () => NOW,
  })
  return { service, store, submit, calls }
}

function propose(harness: Harness, overrides: Record<string, unknown> = {}) {
  return harness.service.propose({
    subject: 'scenario:scn_work',
    title: 'Review the repo',
    body: 'Fallback body prompt',
    dedupKey: `key-${Math.random()}`,
    ...overrides,
  })
}

function acceptedTodo(harness: Harness, promptSupplement?: string) {
  const todo = propose(harness).todo
  return harness.service.decide(todo.id, 'accept', WEB, promptSupplement)
}

describe('todo decisions', () => {
  it('accepts a proposal and records the decision audit', () => {
    const harness = makeService()
    const todo = propose(harness).todo
    const decided = harness.service.decide(todo.id, 'accept', WEB, 'run it now')

    expect(decided.status).toBe('accepted')
    expect(decided.decidedAt).toBe(new Date(NOW).toISOString())
    expect(decided.decidedBy).toBe('web_user:web')
    expect(decided.promptSupplement).toBe('run it now')
    expect(harness.service.get(todo.id)?.status).toBe('accepted')
    expect(
      rawRows(harness.store.dbPath, "SELECT action FROM audit_log WHERE action = 'todo.decide'"),
    ).toHaveLength(1)
  })

  it('decides every proposed → decision edge', () => {
    for (const [action, expected] of [
      ['accept', 'accepted'],
      ['reject', 'rejected'],
      ['defer', 'deferred'],
      ['dismiss', 'dismissed'],
    ] as const) {
      const harness = makeService()
      const todo = propose(harness).todo
      expect(harness.service.decide(todo.id, action, WEB).status).toBe(expected)
    }
  })

  it('allows a deferred todo to be accepted later', () => {
    const harness = makeService()
    const todo = propose(harness).todo
    harness.service.decide(todo.id, 'defer', WEB)
    const accepted = harness.service.decide(todo.id, 'accept', WEB)
    expect(accepted.status).toBe('accepted')
  })

  it('keeps rejected/dismissed decisions irreversible, while accepted can still be dismissed', () => {
    const actions: TodoDecisionAction[] = ['accept', 'reject', 'defer', 'dismiss']
    for (const first of ['reject', 'dismiss'] as const) {
      const harness = makeService()
      const todo = propose(harness).todo
      harness.service.decide(todo.id, first, WEB)
      for (const action of actions) {
        expect(() => harness.service.decide(todo.id, action, WEB)).toThrow(TodoError)
      }
    }

    const harness = makeService()
    const accepted = acceptedTodo(harness)
    for (const action of ['accept', 'reject', 'defer'] as const) {
      expect(() => harness.service.decide(accepted.id, action, WEB)).toThrow(TodoError)
    }
    expect(harness.service.decide(accepted.id, 'dismiss', WEB).status).toBe('dismissed')
  })

  it('rejects illegal deferred and unknown edges', () => {
    const harness = makeService()
    const todo = propose(harness).todo
    harness.service.decide(todo.id, 'defer', WEB)
    expect(() => harness.service.decide(todo.id, 'reject', WEB)).toThrow(TodoError)
    expect(() =>
      harness.service.decide(todo.id, 'propose' as unknown as TodoDecisionAction, WEB),
    ).toThrow(TodoError)
    expect(() => harness.service.decide('todo_missing', 'accept', WEB)).toThrow(TodoError)
  })
})

describe('todo dispatch', () => {
  it('requires an accepted todo', () => {
    const harness = makeService()
    const todo = propose(harness).todo
    expect(() =>
      harness.service.dispatchTodo(
        todo.id,
        { agentDefId: 'agt_target' as never, version: 'v1', deviceId: 'dev_node' as never },
        WEB,
      ),
    ).toThrow(TodoError)
    expect(harness.submit).not.toHaveBeenCalled()
  })

  it('submits a direct Task and links the Task id back', () => {
    const harness = makeService()
    const todo = acceptedTodo(harness, 'run the review')
    const result = harness.service.dispatchTodo(
      todo.id,
      { agentDefId: 'agt_target' as never, version: 'v1', deviceId: 'dev_node' as never },
      WEB,
    )

    expect(harness.submit).toHaveBeenCalledTimes(1)
    const input = harness.calls[0]
    expect(input?.entry).toBe('direct')
    expect(input?.principal).toEqual(WEB)
    expect(input?.prompt).toBe('run the review')
    expect(input?.dispatchTarget).toEqual({
      agentDefId: 'agt_target',
      version: 'v1',
      deviceId: 'dev_node',
    })
    expect(result.todo.dispatchedTaskIds).toEqual([result.task.task.taskId])
    expect(harness.service.get(todo.id)?.dispatchedTaskIds).toEqual([
      result.task.task.taskId,
    ])
    expect(
      rawRows(harness.store.dbPath, "SELECT action FROM audit_log WHERE action = 'todo.dispatch'"),
    ).toHaveLength(1)
  })

  it('supports one Todo → many Tasks with distinct request keys', () => {
    const harness = makeService()
    const todo = acceptedTodo(harness)
    const first = harness.service.dispatchTodo(
      todo.id,
      { agentDefId: 'agt_target' as never, version: 'v1', deviceId: 'dev_node' as never },
      WEB,
    )
    const second = harness.service.dispatchTodo(
      todo.id,
      {
        agentDefId: 'agt_other' as never,
        version: 'v2',
        deviceId: 'dev_node' as never,
        runtime: 'tty',
        prompt: 'second attempt',
      },
      WEB,
    )

    expect(harness.submit).toHaveBeenCalledTimes(2)
    expect(harness.calls[0]?.requestKey.key).not.toBe(harness.calls[1]?.requestKey.key)
    expect(second.todo.dispatchedTaskIds).toEqual([
      first.task.task.taskId,
      second.task.task.taskId,
    ])
  })

  it('falls back to promptSupplement, then body, when prompt is omitted', () => {
    const harness = makeService()
    const withSupplement = acceptedTodo(harness, 'supplement prompt')
    harness.service.dispatchTodo(
      withSupplement.id,
      { agentDefId: 'agt_target' as never, version: 'v1', deviceId: 'dev_node' as never },
      WEB,
    )
    expect(harness.calls[0]?.prompt).toBe('supplement prompt')

    const withoutSupplement = acceptedTodo(harness)
    harness.service.dispatchTodo(
      withoutSupplement.id,
      { agentDefId: 'agt_target' as never, version: 'v1', deviceId: 'dev_node' as never },
      WEB,
    )
    expect(harness.calls[1]?.prompt).toBe('Fallback body prompt')
  })

  it('dismiss never touches already dispatched Tasks (INV-2)', () => {
    const harness = makeService()
    const todo = acceptedTodo(harness)
    harness.service.dispatchTodo(
      todo.id,
      { agentDefId: 'agt_target' as never, version: 'v1', deviceId: 'dev_node' as never },
      WEB,
    )
    const callsBeforeDismiss = harness.submit.mock.calls.length

    const dismissed = harness.service.decide(todo.id, 'dismiss', WEB)

    expect(dismissed.status).toBe('dismissed')
    expect(harness.submit.mock.calls.length).toBe(callsBeforeDismiss)
    expect(dismissed.dispatchedTaskIds).toHaveLength(1)
    expect(() =>
      harness.service.dispatchTodo(
        todo.id,
        { agentDefId: 'agt_target' as never, version: 'v1', deviceId: 'dev_node' as never },
        WEB,
      ),
    ).toThrow(TodoError)
  })

  it('fails dispatch when the tasks port is not wired', () => {
    const harness = makeService(false)
    const todo = acceptedTodo(harness)
    expect(() =>
      harness.service.dispatchTodo(
        todo.id,
        { agentDefId: 'agt_target' as never, version: 'v1', deviceId: 'dev_node' as never },
        WEB,
      ),
    ).toThrow(/tasks service/)
  })
})

describe('todo subject grouping', () => {
  it('infers the subject kind from a known prefix and accepts an explicit one', () => {
    const harness = makeService()
    expect(propose(harness, { subject: 'scenario:scn_work' }).todo.subject).toBe(
      'scenario:scn_work',
    )
    const todo = propose(harness, {
      subject: 'arbitrary',
      subjectKind: 'device',
      subjectId: 'dev_nas',
    })
    expect(harness.service.get(todo.todo.id)?.subjectKind).toBe('device')
    expect(harness.service.get(todo.todo.id)?.subjectId).toBe('dev_nas')
  })

  it('filters the list by subject kind and status', () => {
    const harness = makeService()
    const scenario = propose(harness, { subject: 'scenario:scn_work' }).todo
    propose(harness, { subject: 'roadmap:q4' })
    propose(harness, { subject: 'unknown-subject' })
    harness.service.decide(scenario.id, 'accept', WEB)

    expect(
      harness.service.list({ subjectKind: 'scenario' }).map((todo) => todo.id),
    ).toEqual([scenario.id])
    expect(harness.service.list({ subjectKind: 'roadmap' })).toHaveLength(1)
    expect(harness.service.list({ subjectKind: 'system' })).toHaveLength(1)
    expect(harness.service.list({ status: 'accepted' }).map((todo) => todo.id)).toEqual([
      scenario.id,
    ])
    expect(harness.service.list()).toHaveLength(3)
  })
})

describe('todo migration compatibility', () => {
  it('notifies decision observers only after the transaction commits', () => {
    const harness = makeService()
    const seen: Array<{ todoId: string; action: TodoDecisionAction; observedFromDb: string }> = []
    const unsubscribe = harness.service.onDecision((todo, action) => {
      seen.push({
        todoId: todo.id,
        action,
        observedFromDb: harness.service.get(todo.id)?.status ?? 'missing',
      })
    })

    const todo = propose(harness).todo
    harness.service.decide(todo.id, 'accept', WEB)
    expect(seen).toEqual([{ todoId: todo.id, action: 'accept', observedFromDb: 'accepted' }])

    unsubscribe()
    harness.service.decide(todo.id, 'dismiss', WEB)
    expect(seen).toHaveLength(1)
  })

  it('defaults pre-M2 rows to proposed/system with no dispatched tasks', () => {
    const harness = makeService()
    // A legacy M1 insert writes only the proposal columns; 0002 must fill the
    // decision defaults without a backfill pass.
    rawExec(
      harness.store.dbPath,
      `INSERT INTO todo (id, subject, title, body, dedup_key, proposed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      'todo_legacy1',
      'review:run-1',
      'Legacy proposal',
      'body',
      'legacy-key',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    )

    const row = harness.service.get('todo_legacy1')
    expect(row?.status).toBe('proposed')
    expect(row?.subjectKind).toBe('system')
    expect(row?.dispatchedTaskIds).toEqual([])
  })
})
