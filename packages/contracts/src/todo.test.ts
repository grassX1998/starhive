import { describe, expect, it } from 'vitest'
import { newDeviceId, newTodoId } from './ids.js'
import { todoProposalDtoSchema } from './todo.js'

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
