import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import path from 'node:path'
import type {
  PreparedStatement,
  Row,
  StoreDatabase,
  TransactionManager,
} from './database.js'
import {
  fsyncDir,
  fsyncFile,
  nowIso,
  removeQuietly,
  resolveWithin,
} from './util.js'

export type OrphanPolicy = 'discard' | 'adopt'

export interface PublishedFile {
  readonly relPath: string
  /** Absolute destination path under STARHIVE_HOME. */
  readonly path: string
  /** Lowercase SHA-256 hex of the committed content. */
  readonly hash: string
  readonly size: number
}

export interface IntentRecoveryReport {
  /** Pending intents whose temp file was removed (no registration ever committed). */
  readonly discarded: number
  /** Pending intents adopted under the `adopt` policy. */
  readonly adopted: number
  /** Registered intents completed (file already in place, or temp renamed over). */
  readonly completed: number
  /** Intent ids left in place because neither temp nor destination matched. */
  readonly unresolved: readonly string[]
}

interface FileHash {
  readonly hash: string
  readonly size: number
}

async function hashFile(filePath: string): Promise<FileHash> {
  const digest = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(filePath)) {
    const buffer = chunk as Buffer
    digest.update(buffer)
    size += buffer.length
  }
  return { hash: digest.digest('hex'), size }
}

function hashFileSync(filePath: string): FileHash {
  const content = readFileSync(filePath)
  return {
    hash: createHash('sha256').update(content).digest('hex'),
    size: content.length,
  }
}

/**
 * File-publish protocol from docs/21 §4.1.
 *
 * 1. transaction: write `intent` row (`pending`);
 * 2. write `dest.<intentId>.tmp` and fsync it;
 * 3. transaction: register `(hash, size)` in `file_registry` and flip the
 *    intent to `registered`;
 * 4. atomic `rename(tmp, dest)` (same directory, so it cannot cross devices);
 * 5. transaction: delete the intent row.
 *
 * A crash between 1 and 3 is "intent without registration": recovery discards
 * the temp file (default) or adopts it. A crash between 3 and 5 is "registered
 * but maybe not renamed": recovery compares hashes and completes or reports it.
 */
export class FilePublisher {
  readonly #tx: TransactionManager
  readonly #home: string
  readonly #defaultPolicy: OrphanPolicy
  readonly #insertIntent: PreparedStatement
  readonly #markIntentRegistered: PreparedStatement
  readonly #deleteIntent: PreparedStatement
  readonly #upsertRegistry: PreparedStatement
  readonly #selectRegistry: PreparedStatement
  readonly #selectIntents: PreparedStatement

  constructor(
    db: StoreDatabase,
    tx: TransactionManager,
    home: string,
    defaultPolicy: OrphanPolicy,
  ) {
    this.#tx = tx
    this.#home = home
    this.#defaultPolicy = defaultPolicy
    this.#insertIntent = db.prepare(`
      INSERT INTO intent (id, rel_path, tmp_path, state, created_at, updated_at)
      VALUES (?, ?, ?, 'pending', ?, ?)
    `)
    this.#markIntentRegistered = db.prepare(`
      UPDATE intent SET state = 'registered', updated_at = ? WHERE id = ?
    `)
    this.#deleteIntent = db.prepare('DELETE FROM intent WHERE id = ?')
    this.#upsertRegistry = db.prepare(`
      INSERT INTO file_registry (rel_path, hash, size, registered_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (rel_path) DO UPDATE SET
        hash = excluded.hash,
        size = excluded.size,
        registered_at = excluded.registered_at
    `)
    this.#selectRegistry = db.prepare(
      'SELECT hash, size FROM file_registry WHERE rel_path = ?',
    )
    this.#selectIntents = db.prepare(
      'SELECT id, rel_path, tmp_path, state FROM intent ORDER BY created_at, id',
    )
  }

  /**
   * Publish one file atomically under STARHIVE_HOME.
   *
   * `writeFn` receives the temp path it must create. Must run outside a
   * business transaction: the protocol needs its own intermediate commits.
   */
  async publishFile(
    relPath: string,
    writeFn: (tmpPath: string) => void | Promise<void>,
  ): Promise<PublishedFile> {
    if (this.#tx.active) {
      throw new Error('publishFile() must run outside a transaction')
    }
    const dest = resolveWithin(this.#home, relPath)
    mkdirSync(path.dirname(dest), { recursive: true })

    const intentId = randomUUID()
    const tmpPath = `${dest}.${intentId}.tmp`
    const createdAt = nowIso()
    this.#tx.run(() => {
      this.#insertIntent.run(intentId, relPath, tmpPath, createdAt, createdAt)
    })

    let registered = false
    try {
      await writeFn(tmpPath)
      fsyncFile(tmpPath)
      const { hash, size } = await hashFile(tmpPath)

      const registeredAt = nowIso()
      this.#tx.run(() => {
        this.#upsertRegistry.run(relPath, hash, size, registeredAt)
        this.#markIntentRegistered.run(registeredAt, intentId)
      })
      registered = true

      renameSync(tmpPath, dest)
      fsyncDir(path.dirname(dest))

      this.#tx.run(() => this.#deleteIntent.run(intentId))
      return { relPath, path: dest, hash, size }
    } catch (error) {
      if (!registered) {
        removeQuietly(tmpPath)
        try {
          this.#tx.run(() => this.#deleteIntent.run(intentId))
        } catch {
          // Recovery will handle a leftover intent row.
        }
      }
      // Registered intents are deliberately left for recoverIntents().
      throw error
    }
  }

  /**
   * Startup scan over leftover intent rows. Returns a per-category summary;
   * `unresolved` rows are intentionally not deleted (manual follow-up).
   */
  recoverIntents(policy: OrphanPolicy = this.#defaultPolicy): IntentRecoveryReport {
    if (this.#tx.active) {
      throw new Error('recoverIntents() must run outside a transaction')
    }

    const rows = this.#selectIntents.all() as Row[]
    let discarded = 0
    let adopted = 0
    let completed = 0
    const unresolved: string[] = []

    for (const row of rows) {
      const id = String(row.id)
      const relPath = String(row.rel_path)
      const tmpPath = String(row.tmp_path)
      const state = String(row.state)

      let dest: string
      try {
        dest = resolveWithin(this.#home, relPath)
      } catch {
        unresolved.push(id)
        continue
      }

      if (state === 'pending') {
        if (!existsSync(tmpPath)) {
          this.#deleteIntentTx(id)
          discarded += 1
          continue
        }
        if (policy === 'discard') {
          removeQuietly(tmpPath)
          this.#deleteIntentTx(id)
          discarded += 1
          continue
        }
        try {
          const { hash, size } = hashFileSync(tmpPath)
          const now = nowIso()
          this.#tx.run(() => {
            this.#upsertRegistry.run(relPath, hash, size, now)
            this.#markIntentRegistered.run(now, id)
          })
          mkdirSync(path.dirname(dest), { recursive: true })
          renameSync(tmpPath, dest)
          fsyncDir(path.dirname(dest))
          this.#deleteIntentTx(id)
          adopted += 1
        } catch {
          unresolved.push(id)
        }
        continue
      }

      // state === 'registered': registration committed, rename outcome unknown.
      const registered = this.#selectRegistry.get(relPath) as Row | undefined
      if (registered === undefined) {
        removeQuietly(tmpPath)
        this.#deleteIntentTx(id)
        discarded += 1
        continue
      }
      const expectedHash = String(registered.hash)
      try {
        if (existsSync(dest) && hashFileSync(dest).hash === expectedHash) {
          this.#deleteIntentTx(id)
          completed += 1
          continue
        }
        if (existsSync(tmpPath) && hashFileSync(tmpPath).hash === expectedHash) {
          mkdirSync(path.dirname(dest), { recursive: true })
          renameSync(tmpPath, dest)
          fsyncDir(path.dirname(dest))
          this.#deleteIntentTx(id)
          completed += 1
          continue
        }
      } catch {
        // fall through to unresolved
      }
      unresolved.push(id)
    }

    return { discarded, adopted, completed, unresolved }
  }

  #deleteIntentTx(id: string): void {
    this.#tx.run(() => this.#deleteIntent.run(id))
  }
}
