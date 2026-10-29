import { describe, expect, it } from 'vitest'
import { rawRows, useTempStores } from '../core/store/test-helpers.js'
import { TodoService } from './service.js'

const { tempHome, openStore } = useTempStores()
const NOW = Date.parse('2026-02-03T04:05:06.000Z')

function makeService(): { service: TodoService; store: ReturnType<typeof openStore> } {
  const store = openStore({ home: tempHome() })
  return { service: new TodoService({ store, now: () => NOW }), store }
}

describe('todo proposals', () => {
  it('persists a proposal and lists it newest first', () => {
    const { service } = makeService()
    const first = service.propose({
      subject: 'review:run-1',
      title: 'Investigate flake',
      body: 'The review found an intermittent failure.',
      dedupKey: 'review:run-1:finding-1',
    })
    const second = service.propose({
      subject: 'memory:agent-a',
      title: 'Deduplicate memory',
      body: 'Two entries overlap.',
      dedupKey: 'memory:agent-a:overlap',
      proposedAt: '2026-02-04T00:00:00.000Z',
    })

    expect(first.created).toBe(true)
    expect(first.todo.id).toMatch(/^todo_/)
    expect(service.list().map((todo) => todo.id)).toEqual([second.todo.id, first.todo.id])
    expect(service.get(first.todo.id)).toMatchObject({ title: 'Investigate flake' })
  })

  it('is idempotent on dedupKey and audits only the first proposal', () => {
    const { service, store } = makeService()
    const input = {
      subject: 'review:run-1',
      title: 'Investigate flake',
      body: 'Same proposal.',
      dedupKey: 'review:run-1:finding-1',
    }
    const first = service.propose(input)
    const second = service.propose(input)

    expect(second.created).toBe(false)
    expect(second.todo.id).toBe(first.todo.id)
    expect(service.list()).toHaveLength(1)
    expect(
      rawRows(store.dbPath, "SELECT id FROM audit_log WHERE action = 'todo.propose'"),
    ).toHaveLength(1)
  })

  it('rejects malformed proposals before writing', () => {
    const { service } = makeService()
    expect(() =>
      service.propose({
        subject: 'review:run-1',
        title: 'Bad timestamp',
        body: 'x',
        dedupKey: 'k',
        proposedAt: 'not-a-date',
      }),
    ).toThrow(/invalid todo proposal/)
    expect(service.list()).toEqual([])
  })
})
