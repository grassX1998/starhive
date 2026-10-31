/**
 * @starhive/control — `core-store` Cordis plugin entry.
 *
 * docs/21 §1.1: core-store is the single SQLite writer. It owns migrations,
 * transactions (business + outbox + audit in one commit), per-domain repository
 * handles and the file-publish intent protocol. It carries **no business
 * semantics**; those live in the domains that inject `starhive.store`.
 *
 * Plugin contract mirrors `@starhive/contracts` (named `name` / `inject` /
 * `Config` / `apply`, ESM, ESM peer deps on cordis + schemastery).
 *
 * @module @starhive/control/core/store
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { SERVICE_NAME, StoreService, type StoreOptions } from './service.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-core-store'

/** core-store depends on no other plugin; every other control domain injects it. */
export const inject: string[] = []

/** Config surface; mirrors {@link StoreOptions}. */
export interface Config {
  /** STARHIVE_HOME override (env `STARHIVE_HOME` otherwise). */
  home?: string
  /** Database file path; relative paths resolve against `home`. */
  dbPath?: string
  /** Orphan-intent recovery policy on {@link StoreService.recoverIntents}. */
  orphanPolicy?: 'discard' | 'adopt'
}

/** Schemastery validator for {@link Config}. */
export const Config: Schema<Config> = Schema.object({
  home: Schema.string().required(false).description('STARHIVE_HOME override'),
  dbPath: Schema.string().required(false).description('SQLite database path'),
  orphanPolicy: Schema.union(['discard', 'adopt'] as const)
    .required(false)
    .default('discard')
    .description('recovery policy for unregistered file intents'),
})

/**
 * Plugin entry: open the store, expose it as `starhive.store`, and close the
 * handle when the owning fiber unloads.
 */
export function apply(ctx: Context, config: Config): void {
  const store = new StoreService(config)
  try {
    ctx.provide(SERVICE_NAME, store)
    ctx.effect(() => () => store.close())
  } catch (error) {
    store.close()
    throw error
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.store': StoreService
  }
}

export { SERVICE_NAME, StoreService }
export type { AuditListFilter, AuditRecord, StoreOptions } from './service.js'
export type {
  Migration,
  MigrationExecutor,
} from './migrations.js'
export { BUILTIN_MIGRATIONS } from './migrations.js'
export type {
  RepositoryDefinition,
  RepositoryHandle,
  StatementMap,
} from './repository.js'
export type {
  OutboxBlockedRow,
  OutboxDrainOptions,
  OutboxDrainResult,
  OutboxEvent,
  OutboxEventInput,
} from './outbox.js'
export type { OrphanPolicy, IntentRecoveryReport, PublishedFile } from './files.js'
export type { SqlValue, Row, RunResult } from './database.js'
