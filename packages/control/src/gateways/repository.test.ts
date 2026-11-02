import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { newDeviceId } from '@starhive/contracts'
import { StoreDatabase } from '../core/store/database.js'
import {
  ensureMigrationTable,
  runMigrations,
} from '../core/store/migrations.js'
import type { StoreService } from '../core/store/index.js'
import { rawExec, rawRows, useTempStores } from '../core/store/test-helpers.js'
import {
  DEVICES_MIGRATIONS,
  DEVICES_REPOSITORY,
  DEVICES_STATEMENTS,
} from '../devices/repository.js'
import {
  GATEWAYS_MIGRATIONS,
  GATEWAYS_REPOSITORY,
  GATEWAYS_STATEMENTS,
} from './repository.js'

const { tempHome, openStore } = useTempStores()

const INSTANCE = `ci_${'a'.repeat(32)}`
const DIGEST = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)
const TICKET_ID = 'abcd1234'
const SECRET_HASH = 'c'.repeat(64)
const DATETIME = '2026-10-31T00:00:00.000Z'
const LATER = '2026-10-31T00:15:00.000Z'
const DEVICE = newDeviceId()
const ENROLLMENT = 'enr_test_1'

function registerGateways(store: StoreService) {
  return store.registerRepository(GATEWAYS_REPOSITORY, {
    migrations: GATEWAYS_MIGRATIONS,
    statements: GATEWAYS_STATEMENTS,
  })
}

function insertTicket(
  store: StoreService,
  repo: ReturnType<typeof registerGateways>,
  overrides: { expiresAt?: string; purpose?: string } = {},
): void {
  store.withTx(() =>
    repo.run(
      'insert_ticket',
      TICKET_ID,
      SECRET_HASH,
      overrides.purpose ?? 'join',
      INSTANCE,
      'route_main',
      null,
      null,
      null,
      null,
      'web_user',
      DATETIME,
      overrides.expiresAt ?? LATER,
      DATETIME,
      DATETIME,
    ),
  )
}

function consume(
  store: StoreService,
  repo: ReturnType<typeof registerGateways>,
  now = DATETIME,
  secretHash = SECRET_HASH,
): number {
  return Number(
    store.withTx(() =>
      repo.run(
        'consume_ticket',
        'claim_0001',
        now,
        now,
        TICKET_ID,
        secretHash,
        now,
      ),
    ).changes,
  )
}

describe('gateways migrations', () => {
  it('creates the forward-only tables and is a no-op after restart', () => {
    const home = tempHome()
    const first = openStore({ home })
    const repo = registerGateways(first)
    first.withTx(() =>
      repo.run(
        'insert_gateway',
        'gw_local',
        'local-managed',
        'ready',
        INSTANCE,
        'route_main',
        JSON.stringify([]),
        JSON.stringify({ maxConnections: 1 }),
        null,
        null,
        null,
        null,
        DATETIME,
        DATETIME,
      ),
    )
    first.close()

    const second = openStore({ home })
    const reopened = registerGateways(second)
    expect(reopened.get('get_gateway', 'gw_local')?.state).toBe('ready')

    const ledger = rawRows(
      second.dbPath,
      "SELECT id FROM schema_migrations WHERE id LIKE 'gateways/%' ORDER BY id",
    ).map((row) => String(row.id))
    expect(ledger).toEqual([
      'gateways/0001-initial',
      'gateways/0002-terminal-guards',
      'gateways/0003-control-instance',
      'gateways/0004-deployment-facts',
      'gateways/0005-recovery-intent',
    ])
  })

  it('rolls back a failed migration and resumes from the last committed step', () => {
    const home = tempHome()
    mkdirSync(home, { recursive: true })
    const dbPath = path.join(home, 'starhive.db')
    const db = new StoreDatabase(dbPath)
    try {
      ensureMigrationTable(db)
      const [initial] = GATEWAYS_MIGRATIONS
      if (initial === undefined) throw new Error('missing initial migration')
      const failing = [
        initial,
        {
          id: 'gateways/test-failure',
          up(): void {
            throw new Error('boom')
          },
        },
      ]
      expect(() => runMigrations(db, failing)).toThrow(/test-failure/)
      expect(
        db
          .prepare('SELECT id FROM schema_migrations ORDER BY id')
          .all()
          .map((row) => String(row.id)),
      ).toEqual(['gateways/0001-initial'])
      // 0001 committed before the failure; 0002 was rolled back with it.
      expect(() => db.prepare('SELECT 1 FROM gateways LIMIT 1').get()).not.toThrow()
    } finally {
      db.close()
    }

    const store = openStore({ home })
    const repo = registerGateways(store)
    const triggers = rawRows(
      store.dbPath,
      "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
    ).map((row) => String(row.name))
    expect(triggers).toContain('enrollment_tickets_terminal_guard')

    insertTicket(store, repo)
    expect(consume(store, repo)).toBe(1)
  })
})

describe('enrollment ticket single-use', () => {
  it('lets only one of two connections win the same ticket', () => {
    const home = tempHome()
    const first = openStore({ home })
    const firstRepo = registerGateways(first)
    insertTicket(first, firstRepo)

    const second = openStore({ home })
    const secondRepo = registerGateways(second)

    const firstChanges = consume(first, firstRepo)
    const secondChanges = consume(second, secondRepo)

    expect([firstChanges, secondChanges]).toEqual([1, 0])
    expect(
      rawRows(second.dbPath, 'SELECT state FROM enrollment_tickets WHERE ticket_id = ?', TICKET_ID),
    ).toEqual([{ state: 'consumed' }])
  })

  it('rejects a wrong secret hash', () => {
    const store = openStore({ home: tempHome() })
    const repo = registerGateways(store)
    insertTicket(store, repo)

    expect(consume(store, repo, DATETIME, 'd'.repeat(64))).toBe(0)
    expect(consume(store, repo)).toBe(1)
  })

  it('rejects expired and revoked tickets', () => {
    const expiredStore = openStore({ home: tempHome() })
    const expiredRepo = registerGateways(expiredStore)
    insertTicket(expiredStore, expiredRepo, {
      expiresAt: '2026-10-30T23:59:59.000Z',
    })
    expect(consume(expiredStore, expiredRepo)).toBe(0)

    const revokedStore = openStore({ home: tempHome() })
    const revokedRepo = registerGateways(revokedStore)
    insertTicket(revokedStore, revokedRepo)
    revokedStore.withTx(() =>
      revokedRepo.run('revoke_ticket', DATETIME, DATETIME, TICKET_ID),
    )
    expect(consume(revokedStore, revokedRepo)).toBe(0)
    expect(
      rawRows(
        revokedStore.dbPath,
        'SELECT state FROM enrollment_tickets WHERE ticket_id = ?',
        TICKET_ID,
      ),
    ).toEqual([{ state: 'revoked' }])
  })

  it('never returns a terminal ticket to issued', () => {
    const store = openStore({ home: tempHome() })
    const repo = registerGateways(store)
    insertTicket(store, repo)
    expect(consume(store, repo)).toBe(1)

    expect(() =>
      rawExec(store.dbPath, "UPDATE enrollment_tickets SET state = 'issued' WHERE ticket_id = ?", TICKET_ID),
    ).toThrow(/ENROLLMENT_TICKET_TERMINAL/)

    expect(() =>
      store.withTx(() => repo.run('revoke_ticket', DATETIME, DATETIME, TICKET_ID)),
    ).not.toThrow()
    expect(
      rawRows(store.dbPath, 'SELECT state FROM enrollment_tickets WHERE ticket_id = ?', TICKET_ID),
    ).toEqual([{ state: 'consumed' }])
  })
})

describe('enrollment claims slot', () => {
  it('enforces (controlInstanceId, installId) and ticket uniqueness', () => {
    const store = openStore({ home: tempHome() })
    const repo = registerGateways(store)

    const insertClaim = (attemptId: string, installId: string, ticketId: string): void => {
      store.withTx(() =>
        repo.run(
          'insert_claim',
          attemptId,
          installId,
          INSTANCE,
          ticketId,
          DIGEST,
          `${'A'.repeat(122)}==`,
          'challenge123',
          DATETIME,
          LATER,
          DATETIME,
        ),
      )
    }

    insertClaim('attempt0001', 'install0001', 'ticket0001')
    expect(() => insertClaim('attempt0002', 'install0001', 'ticket0002')).toThrow(/UNIQUE/)
    expect(() => insertClaim('attempt0003', 'install0002', 'ticket0001')).toThrow(/UNIQUE/)

    const row = repo.get('get_claim_by_install_slot', INSTANCE, 'install0001')
    expect(row?.attempt_id).toBe('attempt0001')
    expect(row?.claim_state).toBe('pending')
  })
})

describe('identity generations', () => {
  function insertGeneration(
    store: StoreService,
    repo: ReturnType<typeof registerGateways>,
    generation: number,
    serial: string,
    state: string,
  ): void {
    store.withTx(() =>
      repo.run(
        'insert_identity_generation',
        DEVICE,
        generation,
        ENROLLMENT,
        serial,
        DIGEST,
        '2027-01-29T00:00:00.000Z',
        state,
        DATETIME,
        DATETIME,
      ),
    )
  }

  it('uniquely keys (deviceId, generation) and the certificate serial', () => {
    const store = openStore({ home: tempHome() })
    const repo = registerGateways(store)

    insertGeneration(store, repo, 1, 'serial-1', 'pending')
    expect(() => insertGeneration(store, repo, 1, 'serial-2', 'issued')).toThrow(/UNIQUE/)
    expect(() => insertGeneration(store, repo, 2, 'serial-1', 'issued')).toThrow(/UNIQUE/)
    expect(
      Number(repo.get('max_identity_generation', DEVICE)?.generation),
    ).toBe(1)
  })

  it('allows at most one current generation per device', () => {
    const store = openStore({ home: tempHome() })
    const repo = registerGateways(store)

    insertGeneration(store, repo, 1, 'serial-1', 'current')
    expect(() => insertGeneration(store, repo, 2, 'serial-2', 'current')).toThrow(
      /UNIQUE/,
    )
  })
})

describe('OTA operation fields', () => {
  it('keeps requestKey idempotency and stores the new columns', () => {
    const store = openStore({ home: tempHome() })
    const repo = store.registerRepository(DEVICES_REPOSITORY, {
      migrations: DEVICES_MIGRATIONS,
      statements: DEVICES_STATEMENTS,
    })
    const insertOperation = (id: string): void => {
      store.withTx(() =>
        repo.run(
          'insert_operation',
          id,
          DEVICE,
          ENROLLMENT,
          'upgrade',
          'req_1',
          DIGEST,
          'queued',
          'queued',
          DIGEST,
          OTHER,
          null,
          null,
          0,
          JSON.stringify([]),
          DATETIME,
          DATETIME,
        ),
      )
    }

    insertOperation('op_1')
    expect(() => insertOperation('op_2')).toThrow(/UNIQUE/)

    store.withTx(() =>
      repo.run(
        'update_operation_ota',
        3,
        5,
        '11111111-1111-4111-8111-111111111111',
        DIGEST,
        OTHER,
        DIGEST,
        9,
        4,
        'unverified',
        '2026-11-01T00:00:00.000Z',
        0,
        DATETIME,
        'op_1',
      ),
    )
    const row = repo.get('get_operation', 'op_1')
    expect(row?.identity_generation).toBe(3)
    expect(row?.approval_revision).toBe(5)
    expect(row?.target_digest).toBe(OTHER)
    expect(row?.phase_seq).toBe(4)
    expect(row?.cleanup_state).toBe('unverified')
    expect(row?.force).toBe(0)

    store.withTx(() => repo.run('set_operation_cleanup_state', 'confirmed', DATETIME, 'op_1'))
    expect(repo.get('get_operation', 'op_1')?.cleanup_state).toBe('confirmed')
  })
})

describe('legacy table isolation', () => {
  it('leaves the outbox schema and pending rows untouched', async () => {
    const store = openStore({ home: tempHome() })
    const before = rawRows(store.dbPath, 'PRAGMA table_info(outbox)').map((row) =>
      String(row.name),
    )
    const eventId = store.withTx(() =>
      store.outbox.append({ topic: 'legacy.topic', payload: { n: 1 } }),
    )

    registerGateways(store)

    const after = rawRows(store.dbPath, 'PRAGMA table_info(outbox)').map((row) =>
      String(row.name),
    )
    expect(after).toEqual(before)
    expect(
      rawRows(store.dbPath, 'SELECT id, topic, status FROM outbox WHERE id = ?', Number(eventId)),
    ).toEqual([{ id: Number(eventId), topic: 'legacy.topic', status: 'pending' }])
  })
})
