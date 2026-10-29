import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  parseEnvelope,
  receiptPayloadSchema,
  receiptEvidenceSchema,
  newAttemptId,
} from '@starhive/contracts'
import { NodeExecService, decodeEventCursor } from './executor.js'
import {
  FakeExecCore,
  MockDshDriver,
  cancelPayload,
  dispatchEnvelope,
  waitFor,
  type ExecInput,
} from './test-helpers.js'

interface Harness {
  core: FakeExecCore
  driver: MockDshDriver
  service: NodeExecService
  home: string
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function makeHarness(options: {
  driver?: MockDshDriver
  eventPageSize?: number
  killTimeoutMs?: number
  confirmTimeoutMs?: number
} = {}): Harness {
  const home = mkdtempSync(join(tmpdir(), 'starhive-node-exec-'))
  const core = new FakeExecCore()
  const driver = options.driver ?? new MockDshDriver()
  const service = new NodeExecService({
    core,
    driver,
    home,
    ...(options.eventPageSize === undefined ? {} : { eventPageSize: options.eventPageSize }),
    killTimeoutMs: options.killTimeoutMs ?? 100,
    confirmTimeoutMs: options.confirmTimeoutMs ?? 2_000,
  })
  service.start()
  cleanups.push(async () => {
    await service.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { core, driver, service, home }
}

function receiptKinds(core: FakeExecCore, taskId: string): string[] {
  return core.receipts(taskId).map((envelope) => envelope.payload.evidence.kind)
}

describe('node-exec dispatch (dsh)', () => {
  it('sends started then result and projects contiguous event batches', async () => {
    const harness = makeHarness({ eventPageSize: 2 })
    const envelope = dispatchEnvelope({ prompt: 'summarise the repo' })

    await harness.core.emit('task.dispatch', envelope.payload)

    const receipts = harness.core.receipts(envelope.payload.taskId)
    expect(receipts.map((item) => item.payload.evidence.kind)).toEqual(['started', 'result'])
    expect(receipts[1]?.payload.evidence).toEqual({
      kind: 'result',
      outcome: 'succeeded',
      artifacts: [],
    })
    expect(receipts[0]?.payload.evidence).toEqual({
      kind: 'started',
      nativeSessionId: 'mock-session-1',
    })
    expect(receipts[0]?.payload).toMatchObject({
      taskId: envelope.payload.taskId,
      attemptId: envelope.payload.attemptId,
    })

    const lease = harness.service.store.getLease(envelope.payload.taskId)
    expect(lease?.status).toBe('succeeded')
    expect(lease?.resultSummary?.outcome).toBe('succeeded')
    expect(lease?.resultSummary?.turn).toBe(1)
    expect(lease?.resultSummary?.reason).toBe('completed')

    const batches = harness.core.batches()
    expect(batches).toHaveLength(2)
    const seqs = batches.map((batch) => batch.payload.events.map((event) => event.seq))
    expect(seqs).toEqual([
      [0, 1],
      [2, 3],
    ])
    const cursors = batches.map((batch) => {
      const cursor = batch.payload.nextCursor
      expect(cursor).toBeDefined()
      return decodeEventCursor(String(cursor))
    })
    expect(cursors).toEqual([
      { streamId: 'mock-session-1', seq: 1 },
      { streamId: 'mock-session-1', seq: 3 },
    ])
    expect(harness.service.store.getStreamCursor('mock-session-1')?.seq).toBe(3)
  })

  it('lets contracts validate every outbound receipt and event batch', async () => {
    const harness = makeHarness()
    const envelope = dispatchEnvelope()
    await harness.core.emit('task.dispatch', envelope.payload)

    for (const outbound of harness.core.sent) {
      const parsed = parseEnvelope(JSON.parse(JSON.stringify(outbound)))
      expect(parsed.ok, JSON.stringify(parsed)).toBe(true)
      if (outbound.type === 'task.receipt') {
        expect(receiptPayloadSchema.safeParse(outbound.payload).success).toBe(true)
        expect(receiptEvidenceSchema.safeParse(outbound.payload.evidence).success).toBe(true)
      }
    }
  })

  it('does not execute a duplicate dispatch while running and emits one terminal receipt', async () => {
    const driver = new MockDshDriver({ promptMode: 'pending' })
    const harness = makeHarness({ driver })
    const envelope = dispatchEnvelope()

    const first = harness.core.emit('task.dispatch', envelope.payload)
    await waitFor(() => driver.counters.prompt === 1, 2_000, 'first prompt')

    await harness.core.emit('task.dispatch', envelope.payload)
    expect(driver.counters.create).toBe(1)
    expect(receiptKinds(harness.core, envelope.payload.taskId)).toEqual(['started'])

    const sessionId = [...driver.sessions.keys()][0]
    expect(sessionId).toBeDefined()
    driver.release(String(sessionId))
    await first

    expect(receiptKinds(harness.core, envelope.payload.taskId)).toEqual(['started', 'result'])
    const resultMessageId = harness.core
      .receipts(envelope.payload.taskId)
      .find((item) => item.payload.evidence.kind === 'result')?.messageId

    // A terminal replay reuses the same receipt identity (node-core outbox dedupe).
    await harness.core.emit('task.dispatch', envelope.payload)
    expect(receiptKinds(harness.core, envelope.payload.taskId)).toEqual(['started', 'result'])
    expect(
      harness.core
        .receipts(envelope.payload.taskId)
        .find((item) => item.payload.evidence.kind === 'result')?.messageId,
    ).toBe(resultMessageId)
    expect(harness.service.store.listReceipts(envelope.payload.taskId)).toHaveLength(2)
    expect(driver.counters.create).toBe(1)
    expect(driver.counters.prompt).toBe(1)
  })
})

describe('node-exec cancel', () => {
  it('persists revocation before execution and blocks a late dispatch', async () => {
    const harness = makeHarness()
    const envelope = dispatchEnvelope()

    await harness.core.emit(
      'task.cancel',
      cancelPayload(envelope.payload.taskId, envelope.payload.attemptId),
    )
    expect(receiptKinds(harness.core, envelope.payload.taskId)).toEqual(['cancel_before_execution'])

    const late = dispatchEnvelope({ taskId: envelope.payload.taskId })
    await harness.core.emit('task.dispatch', late.payload)
    const otherAttempt = dispatchEnvelope({
      taskId: envelope.payload.taskId,
      attemptId: newAttemptId(),
    })
    await harness.core.emit('task.dispatch', otherAttempt.payload)

    expect(harness.driver.counters.create).toBe(0)
    expect(harness.driver.counters.prompt).toBe(0)
    expect(receiptKinds(harness.core, envelope.payload.taskId)).toEqual(['cancel_before_execution'])
    expect(harness.service.store.getLease(envelope.payload.taskId)?.status).toBe('cancelled')
  })

  it('stops a running dsh turn only with turn/end.reason=aborted', async () => {
    const driver = new MockDshDriver({ promptMode: 'pending', cancelObservation: 'aborted' })
    const harness = makeHarness({ driver })
    const envelope = dispatchEnvelope()

    const dispatch = harness.core.emit('task.dispatch', envelope.payload)
    await waitFor(() => driver.counters.prompt === 1, 2_000, 'prompt started')
    await harness.core.emit(
      'task.cancel',
      cancelPayload(envelope.payload.taskId, envelope.payload.attemptId, 'operator cancel'),
    )
    await dispatch

    const receipts = harness.core.receipts(envelope.payload.taskId)
    expect(receipts.map((item) => item.payload.evidence.kind)).toEqual(['started', 'stop'])
    expect(receipts[1]?.payload.evidence).toEqual({
      kind: 'stop',
      source: 'llm_turn_aborted',
    })
    expect(harness.service.store.getLease(envelope.payload.taskId)?.status).toBe('cancelled')
    expect(driver.counters.dispose).toBe(1)
  })

  it('reports uncertainty when no stop evidence can be observed', async () => {
    const driver = new MockDshDriver({
      promptMode: 'pending',
      cancelObservation: 'other',
      cancelSettlesPrompt: false,
    })
    const harness = makeHarness({ driver })
    const envelope = dispatchEnvelope()

    void harness.core.emit('task.dispatch', envelope.payload)
    await waitFor(() => driver.counters.prompt === 1, 2_000, 'prompt started')
    await harness.core.emit(
      'task.cancel',
      cancelPayload(envelope.payload.taskId, envelope.payload.attemptId),
    )

    expect(receiptKinds(harness.core, envelope.payload.taskId)).toEqual([
      'started',
      'uncertainty',
    ])
    expect(harness.service.store.getLease(envelope.payload.taskId)?.status).toBe('uncertain')
  })

  it('ignores a stale attempt cancel', async () => {
    const driver = new MockDshDriver({ promptMode: 'pending' })
    const harness = makeHarness({ driver })
    const envelope = dispatchEnvelope()

    void harness.core.emit('task.dispatch', envelope.payload)
    await waitFor(() => driver.counters.prompt === 1, 2_000, 'prompt started')
    await harness.core.emit(
      'task.cancel',
      cancelPayload(envelope.payload.taskId, newAttemptId()),
    )

    expect(driver.counters.cancel).toBe(0)
    expect(receiptKinds(harness.core, envelope.payload.taskId)).toEqual(['started'])
    const sessionId = [...driver.sessions.keys()][0]
    driver.release(String(sessionId))
  })
})

describe('node-exec command execution', () => {
  it('runs a command carried by the wire dispatch input (no explicit input arg)', async () => {
    const harness = makeHarness()
    const envelope = dispatchEnvelope({
      input: {
        mode: 'command',
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
      },
    })

    await harness.core.emit('task.dispatch', envelope.payload)

    const receipts = harness.core.receipts(envelope.payload.taskId)
    expect(receipts.map((item) => item.payload.evidence.kind)).toEqual(['started', 'result'])
    expect(receipts[1]?.payload.evidence).toMatchObject({
      kind: 'result',
      outcome: 'succeeded',
    })
    const lease = harness.service.store.getLease(envelope.payload.taskId)
    expect(lease?.mode).toBe('command')
    expect(lease?.status).toBe('succeeded')
    expect(lease?.resultSummary?.exitCode).toBe(0)
  })

  function commandInput(script: string, cwd?: string): ExecInput {
    return {
      command: process.execPath,
      args: ['-e', script],
      ...(cwd === undefined ? {} : { cwd }),
    }
  }

  it('maps exit code 0 to a succeeded result and creates the attempt workdir', async () => {
    const harness = makeHarness()
    const envelope = dispatchEnvelope()
    await harness.service.handleDispatch(envelope, commandInput('process.exit(0)'))

    const receipts = harness.core.receipts(envelope.payload.taskId)
    expect(receipts.map((item) => item.payload.evidence.kind)).toEqual(['started', 'result'])
    expect(receipts[1]?.payload.evidence).toMatchObject({ kind: 'result', outcome: 'succeeded' })

    const lease = harness.service.store.getLease(envelope.payload.taskId)
    expect(lease?.mode).toBe('command')
    expect(lease?.status).toBe('succeeded')
    expect(lease?.resultSummary?.exitCode).toBe(0)
    expect(lease?.resultSummary?.workDir).toBe(
      join(harness.home, 'work', envelope.payload.taskId, envelope.payload.attemptId),
    )
  })

  it('maps a non-zero exit code to failed', async () => {
    const harness = makeHarness()
    const envelope = dispatchEnvelope()
    await harness.service.handleDispatch(envelope, commandInput('process.exit(7)'))

    const receipts = harness.core.receipts(envelope.payload.taskId)
    expect(receipts[1]?.payload.evidence).toMatchObject({ kind: 'result', outcome: 'failed' })
    const lease = harness.service.store.getLease(envelope.payload.taskId)
    expect(lease?.status).toBe('failed')
    expect(lease?.resultSummary?.exitCode).toBe(7)
  })

  it('runs in the attempt directory and honours a relative cwd', async () => {
    const harness = makeHarness()
    const envelope = dispatchEnvelope()
    await harness.service.handleDispatch(
      envelope,
      commandInput('process.stdout.write(process.cwd())', 'nested'),
    )

    const expected = join(
      harness.home,
      'work',
      envelope.payload.taskId,
      envelope.payload.attemptId,
      'nested',
    )
    const summary = harness.service.store.getLease(envelope.payload.taskId)?.resultSummary
    expect(summary?.workDir).toBe(expected)
    expect(summary?.stdoutTail).toBe(expected)
  })

  it('reports a spawn failure as a failed result', async () => {
    const harness = makeHarness()
    const envelope = dispatchEnvelope()
    await harness.service.handleDispatch(envelope, {
      command: '/definitely/not-a-starhive-command',
      args: [],
    })

    const receipts = harness.core.receipts(envelope.payload.taskId)
    expect(receipts[1]?.payload.evidence).toMatchObject({ kind: 'result', outcome: 'failed' })
    expect(harness.service.store.getLease(envelope.payload.taskId)?.resultSummary?.error).toContain(
      'ENOENT',
    )
  })

  it('stops a running process only after the supervised exit is confirmed', async () => {
    const harness = makeHarness({ killTimeoutMs: 100, confirmTimeoutMs: 2_000 })
    const envelope = dispatchEnvelope()
    const dispatch = harness.service.handleDispatch(
      envelope,
      commandInput('setInterval(() => {}, 1000)'),
    )
    await waitFor(
      () => harness.core.receipts(envelope.payload.taskId).length === 1,
      2_000,
      'started receipt',
    )
    await harness.service.handleCancel(
      cancelPayload(envelope.payload.taskId, envelope.payload.attemptId),
    )
    await dispatch

    const receipts = harness.core.receipts(envelope.payload.taskId)
    expect(receipts.map((item) => item.payload.evidence.kind)).toEqual(['started', 'stop'])
    expect(receipts[1]?.payload.evidence).toEqual({ kind: 'stop', source: 'process_exit' })
    expect(harness.service.store.getLease(envelope.payload.taskId)?.status).toBe('cancelled')
  })
})
