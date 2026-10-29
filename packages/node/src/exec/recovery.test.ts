import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { newAttemptId, newTaskId } from '@starhive/contracts'
import { ExecStore } from './lease-store.js'
import { NodeExecService } from './executor.js'
import { FakeExecCore, MockDshDriver, dispatchEnvelope } from './test-helpers.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe('node-exec crash recovery', () => {
  it('turns a started/running lease into uncertainty and never retries it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'starhive-node-exec-recovery-'))
    const databasePath = join(home, 'exec.db')
    const taskId = newTaskId()
    const attemptId = newAttemptId()

    const before = new ExecStore({ path: databasePath })
    before.createLease({ taskId, attemptId, runtime: 'dsh', mode: 'dsh' })
    before.markRunning(taskId, attemptId)
    before.close()

    const core = new FakeExecCore()
    const driver = new MockDshDriver()
    const service = new NodeExecService({ core, driver, home, databasePath })
    cleanups.push(async () => {
      await service.close()
      rmSync(home, { recursive: true, force: true })
    })

    service.start()

    const receipts = core.receipts(taskId)
    expect(receipts.map((item) => item.payload.evidence.kind)).toEqual([
      'started',
      'uncertainty',
    ])
    expect(receipts[1]?.payload.evidence).toEqual({ kind: 'uncertainty' })
    expect(service.store.getLease(taskId)?.status).toBe('uncertain')
    expect(driver.counters.create).toBe(0)
    expect(driver.counters.prompt).toBe(0)
  })

  it('does not execute a dispatch that arrives for an uncertain task', async () => {
    const home = mkdtempSync(join(tmpdir(), 'starhive-node-exec-recovery-'))
    const databasePath = join(home, 'exec.db')
    const taskId = newTaskId()
    const attemptId = newAttemptId()

    const before = new ExecStore({ path: databasePath })
    before.createLease({ taskId, attemptId, runtime: 'dsh', mode: 'dsh' })
    before.markRunning(taskId, attemptId)
    before.close()

    const core = new FakeExecCore()
    const driver = new MockDshDriver()
    const service = new NodeExecService({ core, driver, home, databasePath })
    cleanups.push(async () => {
      await service.close()
      rmSync(home, { recursive: true, force: true })
    })
    service.start()

    await service.handleDispatch(
      dispatchEnvelope({ taskId, attemptId, prompt: 'must not run' }),
    )

    expect(driver.counters.create).toBe(0)
    expect(core.receipts(taskId).map((item) => item.payload.evidence.kind)).toEqual([
      'started',
      'uncertainty',
    ])
  })
})
