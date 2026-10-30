import { describe, expect, it } from 'vitest'
import { newDeviceId, newTaskId, newTodoId } from './ids.js'
import {
  TODO_ACTIONS,
  TODO_ACTION_TARGETS,
  TODO_STATUSES,
  canTransitionTodo,
  isTerminalTodoStatus,
  todoDtoSchema,
  todoProposalDtoSchema,
  todoTransitions,
} from './todo.js'

function makeTodo(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: newTodoId(),
    subject: 'conversation:cnv_1',
    title: 'Decide whether to archive the transcript',
    body: 'The conversation has been idle for 30 days.',
    dedupKey: 'archive-idle-conversation:c1',
    proposedAt: '2026-10-29T00:00:00.000Z',
    ...overrides,
  }
}

describe('Todo proposal DTO', () => {
  it('accepts a valid proposed todo', () => {
    expect(todoProposalDtoSchema.safeParse(makeTodo()).success).toBe(true)
  })

  it('requires a todo_-prefixed id', () => {
    expect(todoProposalDtoSchema.safeParse(makeTodo({ id: newDeviceId() })).success).toBe(false)
    expect(todoProposalDtoSchema.safeParse(makeTodo({ id: 'todo_' })).success).toBe(false)
  })

  it('requires every proposal field', () => {
    for (const field of ['id', 'subject', 'title', 'body', 'dedupKey', 'proposedAt']) {
      const todo = makeTodo()
      delete todo[field]
      expect(todoProposalDtoSchema.safeParse(todo).success).toBe(false)
    }
  })

  it('rejects empty text fields', () => {
    expect(todoProposalDtoSchema.safeParse(makeTodo({ subject: '' })).success).toBe(false)
    expect(todoProposalDtoSchema.safeParse(makeTodo({ title: '' })).success).toBe(false)
    expect(todoProposalDtoSchema.safeParse(makeTodo({ body: '' })).success).toBe(false)
    expect(todoProposalDtoSchema.safeParse(makeTodo({ dedupKey: '' })).success).toBe(false)
  })

  it('requires an ISO proposedAt', () => {
    expect(todoProposalDtoSchema.safeParse(makeTodo({ proposedAt: 'yesterday' })).success).toBe(
      false,
    )
  })

  it('rejects unknown keys (strict)', () => {
    expect(todoProposalDtoSchema.safeParse(makeTodo({ status: 'proposed' })).success).toBe(false)
  })
})

function makeFullTodo(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...makeTodo(),
    status: 'proposed',
    subjectKind: 'roadmap',
    dispatchedTaskIds: [],
    ...overrides,
  }
}

describe('Todo decision DTO', () => {
  it('accepts a full proposed todo and every optional decision field', () => {
    expect(todoDtoSchema.safeParse(makeFullTodo()).success).toBe(true)
    expect(
      todoDtoSchema.safeParse(
        makeFullTodo({
          status: 'accepted',
          subjectKind: 'scenario',
          subjectId: 'scn_work',
          decidedAt: '2026-10-29T01:00:00.000Z',
          decidedBy: 'web_user:web',
          promptSupplement: 'Run the review now',
          dispatchedTaskIds: [newTaskId()],
          scenarioId: 'scn_starhive_dev',
          flowRef: 'flow_dev_daily',
          delivered: true,
        }),
      ).success,
    ).toBe(true)
  })

  it('validates the v3 roadmap references and delivered fact', () => {
    expect(todoDtoSchema.safeParse(makeFullTodo({ scenarioId: 'scn_starhive_dev' })).success).toBe(
      true,
    )
    expect(todoDtoSchema.safeParse(makeFullTodo({ scenarioId: 'not-a-scenario' })).success).toBe(
      false,
    )
    expect(todoDtoSchema.safeParse(makeFullTodo({ flowRef: '' })).success).toBe(false)
    expect(todoDtoSchema.safeParse(makeFullTodo({ delivered: true })).success).toBe(true)
    expect(todoDtoSchema.safeParse(makeFullTodo({ delivered: 'yes' })).success).toBe(false)
  })

  it('requires the decision state and the dispatched-task link array', () => {
    for (const field of ['status', 'subjectKind', 'dispatchedTaskIds']) {
      const todo = makeFullTodo()
      delete todo[field]
      expect(todoDtoSchema.safeParse(todo).success).toBe(false)
    }
  })

  it('rejects unknown statuses and subject kinds', () => {
    expect(todoDtoSchema.safeParse(makeFullTodo({ status: 'cancelled' })).success).toBe(false)
    expect(todoDtoSchema.safeParse(makeFullTodo({ subjectKind: 'other' })).success).toBe(false)
  })

  it('only accepts task ids inside dispatchedTaskIds', () => {
    expect(
      todoDtoSchema.safeParse(makeFullTodo({ dispatchedTaskIds: [newTaskId()] })).success,
    ).toBe(true)
    expect(
      todoDtoSchema.safeParse(makeFullTodo({ dispatchedTaskIds: [newTodoId()] })).success,
    ).toBe(false)
  })

  it('documents the INV-2 contract on dispatchedTaskIds', () => {
    expect(todoDtoSchema.shape.dispatchedTaskIds.description).toContain('INV-2')
    expect(todoDtoSchema.shape.dispatchedTaskIds.description).toMatch(/never cancels/)
  })

  it('rejects unknown keys (strict)', () => {
    expect(todoDtoSchema.safeParse(makeFullTodo({ extra: true })).success).toBe(false)
  })
})

describe('Todo decision state machine', () => {
  it('allows every decision from proposed and the deferred restart edge', () => {
    expect(canTransitionTodo('proposed', 'accepted', 'accept')).toBe(true)
    expect(canTransitionTodo('proposed', 'rejected', 'reject')).toBe(true)
    expect(canTransitionTodo('proposed', 'deferred', 'defer')).toBe(true)
    expect(canTransitionTodo('proposed', 'dismissed', 'dismiss')).toBe(true)
    expect(canTransitionTodo('deferred', 'accepted', 'accept')).toBe(true)
    expect(canTransitionTodo('accepted', 'dismissed', 'dismiss')).toBe(true)
  })

  it('keeps terminal decision states irreversible', () => {
    expect(isTerminalTodoStatus('accepted')).toBe(false)
    for (const from of ['rejected', 'dismissed'] as const) {
      expect(isTerminalTodoStatus(from)).toBe(true)
      for (const action of TODO_ACTIONS) {
        for (const to of TODO_STATUSES) {
          expect(canTransitionTodo(from, to, action)).toBe(false)
        }
      }
    }
  })

  it('rejects mismatched action/target pairs and illegal edges', () => {
    expect(canTransitionTodo('proposed', 'accepted', 'reject')).toBe(false)
    expect(canTransitionTodo('proposed', 'rejected', 'accept')).toBe(false)
    expect(canTransitionTodo('deferred', 'rejected', 'reject')).toBe(false)
    expect(canTransitionTodo('deferred', 'deferred', 'defer')).toBe(false)
    expect(canTransitionTodo('deferred', 'dismissed', 'dismiss')).toBe(false)
    expect(canTransitionTodo('accepted', 'rejected', 'reject')).toBe(false)
    expect(canTransitionTodo('accepted', 'accepted', 'accept')).toBe(false)
    expect(canTransitionTodo('accepted', 'deferred', 'defer')).toBe(false)
  })

  it('only exposes proposed→proposed for propose', () => {
    expect(canTransitionTodo('proposed', 'proposed', 'propose')).toBe(true)
    expect(canTransitionTodo('proposed', 'accepted', 'propose')).toBe(false)
    expect(canTransitionTodo('deferred', 'proposed', 'propose')).toBe(false)
  })

  it('agrees with the transition table for every state/action/target triple', () => {
    for (const from of TODO_STATUSES) {
      for (const action of TODO_ACTIONS) {
        for (const to of TODO_STATUSES) {
          const expected =
            !isTerminalTodoStatus(from) &&
            todoTransitions.some(
              (row) => row.from === from && row.to === to && row.action === action,
            )
          expect(canTransitionTodo(from, to, action)).toBe(expected)
        }
      }
    }
  })

  it('maps each decision action to exactly one target status', () => {
    for (const [action, target] of Object.entries(TODO_ACTION_TARGETS)) {
      expect(canTransitionTodo('proposed', target, action as never)).toBe(true)
    }
  })
})
