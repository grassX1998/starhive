import type {
  PreparedStatement,
  Row,
  RunResult,
  SqlValue,
  StoreDatabase,
  TransactionManager,
} from './database.js'
import { runMigrations, type Migration } from './migrations.js'

/** SQL text keyed by a domain-chosen statement name. */
export type StatementMap = Record<string, string>

export interface RepositoryDefinition<S extends StatementMap = StatementMap> {
  /** Optional schema owned by this repository, applied at registration time. */
  readonly migrations?: readonly Migration[]
  /** Every statement the domain is allowed to execute, pre-prepared on registration. */
  readonly statements: S
}

/**
 * Restricted per-domain handle.
 *
 * Only statements declared at registration exist on it; there is no `exec`,
 * `prepare` or raw database accessor. The generic `S` narrows `statement` to
 * the registered names at compile time; the runtime map check backs it up for
 * callers that received a widened handle from {@link StoreService.repo}.
 */
export interface RepositoryHandle<S extends StatementMap = StatementMap> {
  readonly name: string
  run<K extends keyof S & string>(statement: K, ...params: SqlValue[]): RunResult
  get<K extends keyof S & string>(statement: K, ...params: SqlValue[]): Row | undefined
  all<K extends keyof S & string>(statement: K, ...params: SqlValue[]): Row[]
}

class SqlRepositoryHandle implements RepositoryHandle {
  readonly name: string
  readonly #prepared: ReadonlyMap<string, PreparedStatement>

  constructor(name: string, prepared: ReadonlyMap<string, PreparedStatement>) {
    this.name = name
    this.#prepared = prepared
  }

  run(statement: string, ...params: SqlValue[]): RunResult {
    return this.#statement(statement).run(...params)
  }

  get(statement: string, ...params: SqlValue[]): Row | undefined {
    return this.#statement(statement).get(...params) as Row | undefined
  }

  all(statement: string, ...params: SqlValue[]): Row[] {
    return this.#statement(statement).all(...params) as Row[]
  }

  #statement(name: string): PreparedStatement {
    const statement = this.#prepared.get(name)
    if (statement === undefined) {
      throw new Error(
        `statement "${name}" is not registered for repository "${this.name}"`,
      )
    }
    return statement
  }
}

/** Registry enforcing "one repository name, one statement namespace". */
export class RepositoryRegistry {
  readonly #db: StoreDatabase
  readonly #tx: TransactionManager
  readonly #repos = new Map<string, RepositoryHandle>()

  constructor(db: StoreDatabase, tx: TransactionManager) {
    this.#db = db
    this.#tx = tx
  }

  register<S extends StatementMap>(
    name: string,
    definition: RepositoryDefinition<S>,
  ): RepositoryHandle<S> {
    if (name.length === 0) throw new Error('repository name must not be empty')
    if (this.#repos.has(name)) {
      throw new Error(`repository "${name}" is already registered`)
    }
    if (this.#tx.active) {
      throw new Error('registerRepository() must run outside a transaction')
    }

    if (definition.migrations !== undefined && definition.migrations.length > 0) {
      runMigrations(this.#db, definition.migrations)
    }

    const prepared = new Map<string, PreparedStatement>()
    for (const [statementName, sql] of Object.entries(definition.statements)) {
      if (statementName.length === 0) throw new Error(`repository "${name}" has an empty statement name`)
      if (typeof sql !== 'string' || sql.length === 0) {
        throw new Error(`statement "${statementName}" in repository "${name}" must be non-empty SQL`)
      }
      prepared.set(statementName, this.#db.prepare(sql))
    }

    const handle = new SqlRepositoryHandle(name, prepared)
    this.#repos.set(name, handle)
    return handle as RepositoryHandle<S>
  }

  get(name: string): RepositoryHandle {
    const handle = this.#repos.get(name)
    if (handle === undefined) {
      throw new Error(`repository "${name}" is not registered`)
    }
    return handle
  }

  has(name: string): boolean {
    return this.#repos.has(name)
  }
}
