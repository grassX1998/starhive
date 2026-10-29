import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { newAttemptId, newTaskId } from '@starhive/contracts'
import { ExecStore } from './lease-store.js'
import { NodeExecService } from './executor.js'
import { FakeExecCore, MockDshDriver, dispatchEnvelope, waitFor } from './test-helpers.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function runningService(): Promise<{
  home: string
  core: FakeExecCore
  driver: MockDshDriver
  service: NodeExecService
}> {
  const home = mkdtempSync(join(tmpdir(), 'starhive-node-exec-reconcile-'))
  const core = new FakeExecCore()
  const driver = new MockDshDriver()
  const service = new NodeExecService({ core, driver, home, databasePath: join(home, 'exec.db') })
  service.start()
  cleanups.push(async () => {
    await service.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { home, core, driver, service }
}

async function completeDshTask(
  core: FakeExecCore,
  driver: MockDshDriver,
  service: NodeExecService,
): Promise<{ streamId: string; taskId: string }> {
  const taskId = newTaskId()
  const attemptId = newAttemptId()
  await service.handleDispatch(
    dispatchEnvelope({ taskId, attemptId, prompt: 'reconcile source probe' }),
  )
  await waitFor(() => service.store.getTerminalReceipt(taskId) !== undefined, 3_000, 'terminal')
  const streamId = [...driver.sessions.keys()][0]
  if (streamId === undefined) throw new Error('mock driver created no session')
  return { streamId, taskId }
}

describe('node-exec reconcile source', () => {
  it('persists projected events and re-reads a contiguous range', async () => {
    const { core, driver, service } = await runningService()
    const { streamId } = await completeDshTask(core, driver, service)

    const all = service.reconcile({
      streams: [{ streamId, fromSeq: 0 }],
      maxEvents: 100,
    })
    expect(all.events.length).toBeGreaterThan(0)
    expect(all.events.map((event) => event.seq)).toEqual(
      all.events.map((_, index) => index),
    )
    expect(all.gaps).toBeUndefined()
    expect(all.nextCursors).toHaveLength(1)

    const tail = service.reconcile({
      streams: [{ streamId, fromSeq: 2 }],
      maxEvents: 100,
    })
    expect(tail.events[0]?.seq).toBe(2)
    expect(tail.events.length).toBe(all.events.length - 2)
  })

  it('keeps the ledger durable across a store reopen', async () => {
    const { home, core, driver, service } = await runningService()
    const { streamId } = await completeDshTask(core, driver, service)
    const expected = service.reconcile({ streams: [{ streamId, fromSeq: 0 }], maxEvents: 100 })

    const reopened = new ExecStore({ path: join(home, 'exec.db') })
    try {
      const events = reopened.listStreamEvents(streamId, 0, 100)
      expect(events).toEqual(expected.events)
      expect(reopened.getStreamCursor(streamId)?.seq).toBe(expected.nextCursors[0] === undefined
        ? -1
        : expected.events[expected.events.length - 1]?.seq)
    } finally {
      reopened.close()
    }
  })

  it('reports a gap for a stream the ledger never saw', async () => {
    const { service } = await runningService()
    const response = service.reconcile({
      streams: [{ streamId: 'ses_unknown', fromSeq: 4 }],
      maxEvents: 10,
    })
    expect(response.events).toEqual([])
    expect(response.gaps).toEqual([
      { streamId: 'ses_unknown', fromSeq: 4, toSeq: 4, reason: 'stream_unknown' },
    ])
  })
})
