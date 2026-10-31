import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { rawExec, rawRows, useTempStores } from './test-helpers.js'

const { tempHome, openStore } = useTempStores()

const sha256 = (value: string | Buffer): string =>
  createHash('sha256').update(value).digest('hex')
const intentCount = (dbPath: string): unknown =>
  rawRows(dbPath, 'SELECT COUNT(*) AS n FROM intent')[0]?.n
const registryRows = (dbPath: string): Array<Record<string, unknown>> =>
  rawRows(dbPath, 'SELECT rel_path, hash, size FROM file_registry ORDER BY rel_path')

describe('file publish protocol', () => {
  it('writes intent, fsyncs a temp file, registers hash/size, renames, then clears intent', async () => {
    const home = tempHome()
    const store = openStore({ home })
    const relPath = 'memory/notes/a.txt'
    const dest = path.join(home, relPath)

    const published = await store.publishFile(relPath, (tmpPath) => {
      // Step 1 committed: intent exists, registration does not yet.
      expect(intentCount(store.dbPath)).toBe(1)
      expect(registryRows(store.dbPath)).toHaveLength(0)
      // Step 2: the handler writes only the temp file.
      expect(path.basename(tmpPath)).toMatch(/^a\.txt\..+\.tmp$/)
      writeFileSync(tmpPath, 'hello world')
      expect(existsSync(dest)).toBe(false)
    })

    expect(readFileSync(dest, 'utf8')).toBe('hello world')
    expect(published.hash).toBe(sha256('hello world'))
    expect(published.size).toBe(11)

    // Steps 3 and 5: registration committed, intent cleared, temp gone.
    expect(registryRows(store.dbPath)).toEqual([
      { rel_path: relPath, hash: sha256('hello world'), size: 11 },
    ])
    expect(intentCount(store.dbPath)).toBe(0)
    expect(readdirSync(path.dirname(dest))).toEqual(['a.txt'])

    // A second publish replaces the file and the registry row atomically.
    await store.publishFile(relPath, (tmpPath) => writeFileSync(tmpPath, 'replacement'))
    expect(readFileSync(dest, 'utf8')).toBe('replacement')
    expect(registryRows(store.dbPath)).toEqual([
      { rel_path: relPath, hash: sha256('replacement'), size: 11 },
    ])
  })

  it('rejects paths that escape STARHIVE_HOME', async () => {
    const home = tempHome()
    const store = openStore({ home })

    await expect(
      store.publishFile('../escape.txt', (tmpPath) => writeFileSync(tmpPath, 'nope')),
    ).rejects.toThrow(/escapes STARHIVE_HOME/)
    await expect(
      store.publishFile('/tmp/absolute.txt', () => undefined),
    ).rejects.toThrow(/must be relative/)
    expect(existsSync(path.join(home, '..', 'escape.txt'))).toBe(false)
    expect(intentCount(store.dbPath)).toBe(0)
  })

  it('recovers a pending intent (crash after temp write, before registration) by discarding', () => {
    const home = tempHome()
    const store = openStore({ home })
    const dest = path.join(home, 'memory', 'crash.txt')
    const tmp = `${dest}.crashed.tmp`
    mkdirSync(path.dirname(dest), { recursive: true })
    writeFileSync(tmp, 'unregistered')
    rawExec(
      store.dbPath,
      `INSERT INTO intent (id, rel_path, tmp_path, state, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', ?, ?)`,
      'intent-crashed',
      'memory/crash.txt',
      tmp,
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    )

    const report = store.recoverIntents()

    expect(report).toEqual({ discarded: 1, adopted: 0, completed: 0, unresolved: [] })
    expect(existsSync(tmp)).toBe(false)
    expect(existsSync(dest)).toBe(false)
    expect(intentCount(store.dbPath)).toBe(0)
    expect(registryRows(store.dbPath)).toHaveLength(0)
  })

  it('can adopt a pending intent instead of discarding it', () => {
    const home = tempHome()
    const store = openStore({ home })
    const dest = path.join(home, 'memory', 'adopted.txt')
    const tmp = `${dest}.crashed.tmp`
    mkdirSync(path.dirname(dest), { recursive: true })
    writeFileSync(tmp, 'complete temp content')
    rawExec(
      store.dbPath,
      `INSERT INTO intent (id, rel_path, tmp_path, state, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', ?, ?)`,
      'intent-adopt',
      'memory/adopted.txt',
      tmp,
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    )

    const report = store.recoverIntents('adopt')

    expect(report).toEqual({ discarded: 0, adopted: 1, completed: 0, unresolved: [] })
    expect(readFileSync(dest, 'utf8')).toBe('complete temp content')
    expect(existsSync(tmp)).toBe(false)
    expect(registryRows(store.dbPath)).toEqual([
      {
        rel_path: 'memory/adopted.txt',
        hash: sha256('complete temp content'),
        size: 'complete temp content'.length,
      },
    ])
    expect(intentCount(store.dbPath)).toBe(0)
  })

  it('completes a registered intent whose rename never happened', () => {
    const home = tempHome()
    const store = openStore({ home })
    const content = 'registered before crash'
    const dest = path.join(home, 'memory', 'registered.txt')
    const tmp = `${dest}.crashed.tmp`
    mkdirSync(path.dirname(dest), { recursive: true })
    writeFileSync(tmp, content)
    rawExec(
      store.dbPath,
      `INSERT INTO intent (id, rel_path, tmp_path, state, created_at, updated_at)
       VALUES (?, ?, ?, 'registered', ?, ?)`,
      'intent-registered',
      'memory/registered.txt',
      tmp,
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    )
    rawExec(
      store.dbPath,
      `INSERT INTO file_registry (rel_path, hash, size, registered_at)
       VALUES (?, ?, ?, ?)`,
      'memory/registered.txt',
      sha256(content),
      Buffer.byteLength(content),
      '2026-01-01T00:00:00.000Z',
    )

    const report = store.recoverIntents()

    expect(report).toEqual({ discarded: 0, adopted: 0, completed: 1, unresolved: [] })
    expect(readFileSync(dest, 'utf8')).toBe(content)
    expect(existsSync(tmp)).toBe(false)
    expect(intentCount(store.dbPath)).toBe(0)
  })

  it('leaves an unresolvable registered intent in place', () => {
    const home = tempHome()
    const store = openStore({ home })
    rawExec(
      store.dbPath,
      `INSERT INTO intent (id, rel_path, tmp_path, state, created_at, updated_at)
       VALUES (?, ?, ?, 'registered', ?, ?)`,
      'intent-lost',
      'memory/lost.txt',
      path.join(home, 'memory', 'lost.txt.crashed.tmp'),
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    )
    rawExec(
      store.dbPath,
      `INSERT INTO file_registry (rel_path, hash, size, registered_at)
       VALUES (?, ?, ?, ?)`,
      'memory/lost.txt',
      sha256('expected'),
      8,
      '2026-01-01T00:00:00.000Z',
    )

    const report = store.recoverIntents()

    expect(report.unresolved).toEqual(['intent-lost'])
    expect(report.completed).toBe(0)
    expect(intentCount(store.dbPath)).toBe(1)
  })
})

describe('backup', () => {
  it('produces a snapshot that can be opened read-only with all committed rows', () => {
    const home = tempHome()
    const store = openStore({ home })
    store.registerRepository('demo', {
      statements: {
        insert_item: 'INSERT INTO example_items (value, created_at) VALUES (?, ?)',
      },
    })
    store.withTx(() => {
      store.repo('demo').run('insert_item', 'backed-up', '2026-01-01T00:00:00.000Z')
      store.outbox.append({ topic: 'task.dispatch', payload: { taskId: 't1' } })
      store.audit('tester', 'example.create', 'example:1', { ok: true })
    })

    const dest = path.join(home, 'backups', 'snapshot.db')
    expect(store.backup(dest)).toBe(dest)
    expect(() => store.backup(dest)).toThrow(/already exists/)

    const snapshot = new DatabaseSync(dest, { readOnly: true })
    try {
      expect(Number(snapshot.prepare('SELECT COUNT(*) AS n FROM example_items').get()?.n)).toBe(1)
      expect(Number(snapshot.prepare('SELECT COUNT(*) AS n FROM outbox').get()?.n)).toBe(1)
      expect(Number(snapshot.prepare('SELECT COUNT(*) AS n FROM audit_log').get()?.n)).toBe(1)
      expect(
        Number(snapshot.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()?.n),
      ).toBe(3)
    } finally {
      snapshot.close()
    }
  })
})
