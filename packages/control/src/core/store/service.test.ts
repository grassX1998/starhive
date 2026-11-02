import { describe, expect, it } from 'vitest'
import * as plugin from './index.js'
import type { MigrationExecutor } from './migrations.js'
import { StoreService } from './service.js'
import { rawRows, useTempStores } from './test-helpers.js'

const { tempHome, openStore } = useTempStores()

describe('core-store Cordis plugin surface', () => {
  it('exposes the loader contract used by every starhive package', () => {
    expect(plugin.name).toBe('starhive-core-store')
    expect(plugin.inject).toEqual([])
    expect(typeof plugin.apply).toBe('function')
    expect(plugin.apply.length).toBeLessThanOrEqual(2)
  })

  it('validates config with Schemastery and defaults orphanPolicy', () => {
    expect(plugin.Config({}).orphanPolicy).toBe('discard')
    expect(plugin.Config({ orphanPolicy: 'adopt' }).orphanPolicy).toBe('adopt')
    expect(() => plugin.Config({ orphanPolicy: 'nope' as never })).toThrow()
  })
})

describe('migrations', () => {
  it('applies the built-in schema once and is idempotent across reopen', () => {
    const home = tempHome()
    const first = openStore({ home })
    expect(
      rawRows(first.dbPath, 'SELECT id FROM schema_migrations').map((row) => String(row.id)),
    ).toEqual([
      'core/0001-initial',
      'core/0002-outbox-priority',
      'core/0003-outbox-legacy-unverified',
      'core/0004-clock-guard',
      'core/0005-outbox-next-attempt',
      'core/0006-clock-guard-fence',
    ])
    first.close()

    const second = openStore({ home })
    const rows = rawRows(second.dbPath, 'SELECT id FROM schema_migrations')
    expect(rows).toHaveLength(6)
    expect(rows.map((row) => row.id)).toEqual([
      'core/0001-initial',
      'core/0002-outbox-priority',
      'core/0003-outbox-legacy-unverified',
      'core/0004-clock-guard',
      'core/0005-outbox-next-attempt',
      'core/0006-clock-guard-fence',
    ])
    // Tables exist and are empty on a fresh database.
    expect(rawRows(second.dbPath, 'SELECT COUNT(*) AS n FROM outbox')[0]?.n).toBe(0)
    expect(rawRows(second.dbPath, 'SELECT COUNT(*) AS n FROM audit_log')[0]?.n).toBe(0)
  })

  it('applies repository migrations once, even when re-registered after reopen', () => {
    const home = tempHome()
    const definition = {
      migrations: [
        {
          id: 'demo/0001-notes',
          up({ exec }: MigrationExecutor) {
            exec('CREATE TABLE demo_notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL) STRICT')
          },
        },
      ],
      statements: {
        insert: 'INSERT INTO demo_notes (body) VALUES (?)',
        count: 'SELECT COUNT(*) AS n FROM demo_notes',
      },
    }

    const first = openStore({ home })
    const handle = first.registerRepository('demo', definition)
    handle.run('insert', 'hello')
    expect(handle.get('count')?.n).toBe(1)
    expect(rawRows(first.dbPath, 'SELECT id FROM schema_migrations')).toHaveLength(7)
    first.close()

    const second = openStore({ home })
    const again = second.registerRepository('demo', definition)
    expect(again.get('count')?.n).toBe(1)
    expect(rawRows(second.dbPath, 'SELECT id FROM schema_migrations')).toHaveLength(7)
  })

  it('rolls back a failing migration completely (no table, no ledger row)', () => {
    const store = openStore({ home: tempHome() })

    expect(() =>
      store.registerRepository('broken', {
        migrations: [
          {
            id: 'broken/0001',
            up({ exec }: MigrationExecutor) {
              exec('CREATE TABLE half_applied (id INTEGER PRIMARY KEY) STRICT')
              throw new Error('boom')
            },
          },
        ],
        statements: { ping: 'SELECT 1 AS v' },
      }),
    ).toThrow(/migration "broken\/0001" failed: boom/)

    const tables = rawRows(
      store.dbPath,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'half_applied'",
    )
    expect(tables).toHaveLength(0)
    expect(
      rawRows(store.dbPath, 'SELECT id FROM schema_migrations').map((row) => row.id),
    ).not.toContain('broken/0001')
    // A failed registration must not leave a usable handle behind.
    expect(() => store.repo('broken')).toThrow(/not registered/)
  })
})

describe('transaction atomicity (business + outbox + audit)', () => {
  function demoStore(home: string): StoreService {
    const store = openStore({ home })
    store.registerRepository('demo', {
      statements: {
        insert_item: 'INSERT INTO example_items (value, created_at) VALUES (?, ?)',
        insert_fixed:
          'INSERT INTO example_items (id, value, created_at) VALUES (?, ?, ?)',
      },
    })
    return store
  }

  const itemCount = (dbPath: string): unknown =>
    rawRows(dbPath, 'SELECT COUNT(*) AS n FROM example_items')[0]?.n
  const outboxCount = (dbPath: string): unknown =>
    rawRows(dbPath, 'SELECT COUNT(*) AS n FROM outbox')[0]?.n
  const auditCount = (dbPath: string): unknown =>
    rawRows(dbPath, 'SELECT COUNT(*) AS n FROM audit_log')[0]?.n

  it('rolls back all three streams when the third write throws', () => {
    const store = demoStore(tempHome())
    const repo = store.repo('demo')

    expect(() =>
      store.withTx(() => {
        repo.run('insert_fixed', 1, 'business-row', '2026-01-01T00:00:00.000Z')
        store.outbox.append({ topic: 'task.dispatch', payload: { taskId: 't1' } })
        // Third write: duplicate primary key → constraint error.
        repo.run('insert_fixed', 1, 'second-row', '2026-01-01T00:00:00.000Z')
      }),
    ).toThrow()

    expect(itemCount(store.dbPath)).toBe(0)
    expect(outboxCount(store.dbPath)).toBe(0)
    expect(auditCount(store.dbPath)).toBe(0)
  })

  it('commits all three streams together on success', () => {
    const store = demoStore(tempHome())
    const repo = store.repo('demo')

    const ids = store.withTx(() => {
      repo.run('insert_item', 'business-row', '2026-01-01T00:00:00.000Z')
      const outboxId = store.outbox.append({
        topic: 'audit.changed',
        payload: { subject: 'example:1' },
      })
      const auditId = store.audit('tester', 'example.create', 'example:1', {
        value: 'business-row',
      })
      return { outboxId, auditId }
    })

    expect(ids.outboxId).toBeGreaterThan(0)
    expect(ids.auditId).toBeGreaterThan(0)
    expect(itemCount(store.dbPath)).toBe(1)
    expect(outboxCount(store.dbPath)).toBe(1)
    expect(auditCount(store.dbPath)).toBe(1)
  })

  it('refuses outbox/audit appends outside a transaction and nested withTx', () => {
    const store = demoStore(tempHome())
    expect(() => store.outbox.append({ topic: 't', payload: {} })).toThrow(
      /must be called inside withTx\(\)/,
    )
    expect(() => store.audit('a', 'b', 'c')).toThrow(/must be called inside withTx\(\)/)
    expect(() => store.withTx(() => store.withTx(() => 1))).toThrow(
      /nested transactions/,
    )
  })
})

describe('audit readback (projection surface)', () => {
  it('returns newest-first rows filtered by subject/action and parses detail', () => {
    const store = openStore({ home: tempHome() })
    store.withTx(() => {
      store.audit('control:todo', 'todo.propose', 'todo:todo_a', { n: 1 })
      store.audit('control:todo', 'todo.decide', 'todo:todo_a', { n: 2 })
      store.audit('control:scenarios', 'scenario.upsert', 'scenario:scn_work', { n: 3 })
    })

    const all = store.listAudit()
    expect(all.map((row) => row.action)).toEqual([
      'scenario.upsert',
      'todo.decide',
      'todo.propose',
    ])
    expect(all[1]?.detail).toEqual({ n: 2 })

    const todoRows = store.listAudit({ subject: 'todo:todo_a' })
    expect(todoRows).toHaveLength(2)
    expect(todoRows.map((row) => row.action)).toEqual(['todo.decide', 'todo.propose'])

    const decisions = store.listAudit({ subject: 'todo:todo_a', action: 'todo.decide' })
    expect(decisions).toHaveLength(1)
    expect(decisions[0]?.detail).toEqual({ n: 2 })

    expect(store.listAudit({ limit: 1 })).toHaveLength(1)
  })

  it('rejects an out-of-range limit', () => {
    const store = openStore({ home: tempHome() })
    expect(() => store.listAudit({ limit: 0 })).toThrow(/audit limit/)
    expect(() => store.listAudit({ limit: 501 })).toThrow(/audit limit/)
  })
})

describe('repository handles are restricted', () => {
  it('narrows statement names and rejects unregistered SQL at runtime', () => {
    const store = openStore({ home: tempHome() })
    const handle = store.registerRepository('demo', {
      statements: {
        ping: 'SELECT 1 AS v',
      },
    })

    expect(handle.all('ping')).toEqual([{ v: 1 }])

    // Type-level: only registered statement names are accepted.
    // @ts-expect-error — "missing" is not a registered statement
    expect(() => handle.run('missing')).toThrow(
      /statement "missing" is not registered for repository "demo"/,
    )

    // Runtime-level: a widened handle from repo() is still checked.
    const widened = store.repo('demo')
    expect(() => widened.all('missing')).toThrow(/not registered/)
    expect(() => store.repo('unknown')).toThrow(/repository "unknown" is not registered/)
    expect(() =>
      store.registerRepository('demo', { statements: { ping: 'SELECT 1' } }),
    ).toThrow(/already registered/)
  })

  it('does not expose the raw database or statement preparation', () => {
    const store = openStore({ home: tempHome() })
    const handle = store.registerRepository('demo', { statements: { ping: 'SELECT 1 AS v' } })

    expect(handle).not.toHaveProperty('prepare')
    expect(handle).not.toHaveProperty('exec')
    expect(handle).not.toHaveProperty('close')
    expect(store).not.toHaveProperty('prepare')
    expect(store).not.toHaveProperty('db')
    expect('DatabaseSync' in plugin).toBe(false)
  })
})
