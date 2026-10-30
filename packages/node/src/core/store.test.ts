import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { makeDispatchEnvelope, makeReceiptEnvelope } from './test-helpers/envelopes.js'
import { NodeStore } from './store.js'

const homes: string[] = []

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-node-store-'))
  homes.push(dir)
  return join(dir, 'node.db')
}

afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('NodeStore migrations and durability', () => {
  it('applies the ordered migration set once and reopens idempotently', () => {
    const path = tempDbPath()
    const first = new NodeStore({ path })
    expect(first.appliedMigrations().map((migration) => migration.version)).toEqual([1, 2, 3])
    first.close()

    const second = new NodeStore({ path })
    expect(second.appliedMigrations().map((migration) => migration.version)).toEqual([1, 2, 3])
    second.close()
  })

  it('keeps inbox rows across a reopen and still dedupes by messageId', () => {
    const path = tempDbPath()
    const envelope = makeDispatchEnvelope()

    const first = new NodeStore({ path })
    expect(first.insertInbox(envelope)).toBe(true)
    expect(first.insertInbox(envelope)).toBe(false)
    first.setInboxStatus(envelope.messageId, 'processed')
    first.close()

    const second = new NodeStore({ path })
    expect(second.hasInbox(envelope.messageId)).toBe(true)
    const row = second.getInbox(envelope.messageId)
    expect(row?.status).toBe('processed')
    expect(row?.envelope.messageId).toBe(envelope.messageId)
    expect(second.insertInbox(envelope)).toBe(false)
    expect(second.inboxCount()).toBe(1)
    second.close()
  })

  it('persists outbox send-side dedupe state', () => {
    const path = tempDbPath()
    const envelope = makeReceiptEnvelope()

    const first = new NodeStore({ path })
    expect(first.insertOutbox(envelope)).toBe(true)
    expect(first.insertOutbox(envelope)).toBe(false)
    expect(first.listUnsentOutbox()).toHaveLength(1)
    first.markOutboxSent(envelope.messageId)
    expect(first.hasUnsentOutbox()).toBe(false)
    first.close()

    const second = new NodeStore({ path })
    expect(second.getOutbox(envelope.messageId)?.deliveredAt).toBeDefined()
    expect(second.insertOutbox(envelope)).toBe(false)
    second.close()
  })

  it('supports :memory: stores for isolated tests', () => {
    const store = new NodeStore({ path: ':memory:' })
    const envelope = makeDispatchEnvelope()
    expect(store.insertInbox(envelope)).toBe(true)
    expect(store.inboxCount()).toBe(1)
    store.close()
  })
})
