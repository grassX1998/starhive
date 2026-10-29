/**
 * `TodoService` — M1 proposal persistence (docs/21 §1.1, §3).
 *
 * `propose()` is idempotent on `dedupKey`; the second proposal with the same
 * key returns the original row (and does not duplicate the audit trail).
 * `list()` is read-only. The decision state machine is M2 scope.
 *
 * @module @starhive/control/todo/service
 */
import {
  newTodoId,
  todoProposalDtoSchema,
  type TodoProposalDto,
} from '@starhive/contracts'
import type { RepositoryHandle, Row, StoreService } from '../core/store/index.js'
import {
  TODO_MIGRATIONS,
  TODO_REPOSITORY,
  TODO_STATEMENTS,
} from './repository.js'

type TodoRepository = RepositoryHandle<typeof TODO_STATEMENTS>

export interface TodoServiceOptions {
  readonly store: StoreService
  /** Milliseconds clock; injectable for deterministic rows/tests. */
  readonly now?: () => number
}

export interface ProposeTodoInput {
  readonly subject: string
  readonly title: string
  readonly body: string
  /** Caller-owned dedupe key (e.g. `review:<runId>:<findingId>`). */
  readonly dedupKey: string
  /** Proposal timestamp; defaults to the service clock. */
  readonly proposedAt?: string
}

export interface ProposeTodoResult {
  readonly todo: TodoProposalDto
  readonly created: boolean
}

function str(row: Row, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') {
    throw new Error(`todo row has a non-string "${key}"`)
  }
  return value
}

export class TodoService {
  readonly store: StoreService

  readonly #repo: TodoRepository
  readonly #now: () => number

  constructor(options: TodoServiceOptions) {
    this.store = options.store
    this.#now = options.now ?? Date.now
    this.#repo = options.store.registerRepository(TODO_REPOSITORY, {
      migrations: TODO_MIGRATIONS,
      statements: TODO_STATEMENTS,
    })
  }

  /** Persist one proposal, idempotently by `dedupKey`. */
  propose(input: ProposeTodoInput): ProposeTodoResult {
    const proposedAt = input.proposedAt ?? new Date(this.#now()).toISOString()
    const dto = todoProposalDtoSchema.safeParse({
      id: newTodoId(),
      subject: input.subject,
      title: input.title,
      body: input.body,
      dedupKey: input.dedupKey,
      proposedAt,
    })
    if (!dto.success) {
      const message = dto.error.issues
        .map((issue) => `${issue.path.join('.') || '<todo>'}: ${issue.message}`)
        .join('; ')
      throw new Error(`invalid todo proposal: ${message}`)
    }

    const createdAt = new Date(this.#now()).toISOString()
    return this.store.withTx(() => {
      const existing = this.#repo.get('get_by_dedup_key', dto.data.dedupKey)
      if (existing !== undefined) {
        return { todo: this.#view(existing), created: false }
      }

      this.#repo.run(
        'insert_todo',
        dto.data.id,
        dto.data.subject,
        dto.data.title,
        dto.data.body,
        dto.data.dedupKey,
        dto.data.proposedAt,
        createdAt,
      )
      this.store.audit('control:todo', 'todo.propose', `todo:${dto.data.id}`, {
        subject: dto.data.subject,
        dedupKey: dto.data.dedupKey,
        proposedAt: dto.data.proposedAt,
      })
      return { todo: dto.data, created: true }
    })
  }

  /** All proposals, newest first. */
  list(): TodoProposalDto[] {
    return this.#repo.all('list_todos').map((row) => this.#view(row))
  }

  get(todoId: string): TodoProposalDto | undefined {
    const row = this.#repo.get('get_todo', todoId)
    return row === undefined ? undefined : this.#view(row)
  }

  #view(row: Row): TodoProposalDto {
    return todoProposalDtoSchema.parse({
      id: str(row, 'id'),
      subject: str(row, 'subject'),
      title: str(row, 'title'),
      body: str(row, 'body'),
      dedupKey: str(row, 'dedup_key'),
      proposedAt: str(row, 'proposed_at'),
    })
  }
}
