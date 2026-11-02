import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BrokerProcess,
  inspectOwnedProcess,
  readBootId,
  scanOwnedProcess,
} from './broker-process.js'
import { readProcessStartTime } from './launch-state.js'
import { buildReleaseFixture } from './test-helpers/ota-fixtures.js'

const cleanup: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

function startFixtureBroker(): {
  broker: BrokerProcess
  releaseDir: string
  nonce: string
  pid: number
  startTime: number | undefined
  bootId: string | undefined
} | undefined {
  const root = mkdtempSync(join(tmpdir(), 'starhive-broker-own-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const fixture = buildReleaseFixture({ rootDir: join(root, 'release') })
  const nonce = 'a'.repeat(32)
  const broker = new BrokerProcess({
    command: join(fixture.rootDir, 'runtime/launcher/run.sh'),
    env: {
      ...process.env,
      STARHIVE_FAKE_READY_PATH: join(root, 'broker-ready'),
      STARHIVE_BROKER_NONCE: nonce,
    },
    stopTimeoutMs: 1_000,
  })
  cleanup.push(() => broker.stop({ force: true, timeoutMs: 500 }).then(() => undefined))
  return {
    broker,
    releaseDir: fixture.rootDir,
    nonce,
    pid: 0,
    startTime: undefined,
    bootId: undefined,
  }
}

describe('BrokerProcess ownership', () => {
  it('proves, adopts and stops a real broker by nonce/PID/starttime/boot id', async () => {
    const setup = startFixtureBroker()
    expect(setup).toBeDefined()
    const { broker, releaseDir, nonce } = setup!
    const started = await broker.start()
    expect(started.ok).toBe(true)
    if (!started.ok) return
    const startTime = readProcessStartTime(started.pid)
    const bootId = readBootId()
    const facts = {
      pid: started.pid,
      nonce,
      releaseDir,
      ...(startTime === undefined ? {} : { startTime }),
      ...(bootId === undefined ? {} : { bootId }),
    }

    // The kernel publishes /proc/<pid>/environ slightly after 'spawn'.
    await new Promise((resolve) => setTimeout(resolve, 25))
    const inspected = await broker.inspectOwned(facts)
    expect(inspected).toMatchObject({
      status: 'owned',
      pid: started.pid,
    })
    const scan = await broker.scanOwned({
      nonce,
      releaseDir,
      ...(bootId === undefined ? {} : { bootId }),
    })
    expect(scan).toMatchObject({ status: 'owned', pid: started.pid })

    // Any mismatched identity fact is a positive "gone", never a kill order.
    expect(
      await broker.inspectOwned({ ...facts, nonce: 'b'.repeat(32) }),
    ).toEqual({ status: 'gone', reason: 'nonce_mismatch' })
    expect(
      await broker.inspectOwned({
        ...facts,
        startTime: (startTime ?? 0) + 1,
      }),
    ).toEqual({ status: 'gone', reason: 'pid_reused' })
    expect(
      await broker.inspectOwned({
        ...facts,
        bootId: '00000000-0000-0000-0000-000000000000',
      }),
    ).toEqual({ status: 'gone', reason: 'boot_changed' })

    const stopped = await broker.stopOwned(facts, { timeoutMs: 1_000 })
    expect(stopped.status).toBe('stopped')
    expect(await broker.inspectOwned(facts)).toEqual({ status: 'gone', reason: 'exited' })
  })

  it('never kills an unrelated process that happens to reuse the PID', async () => {
    const broker = new BrokerProcess({ command: '/bin/sleep', args: ['30'] })
    cleanup.push(() => broker.stop({ force: true, timeoutMs: 500 }).then(() => undefined))
    const started = await broker.start()
    expect(started.ok).toBe(true)
    if (!started.ok) return

    const stopped = await broker.stopOwned(
      {
        pid: started.pid,
        nonce: 'c'.repeat(32),
        releaseDir: '/nonexistent-release',
      },
      { timeoutMs: 1_000 },
    )
    // No nonce match: ownership cannot be established, so the live sleep
    // process must not be signalled and the caller keeps its gate closed.
    expect(stopped.status).toBe('unknown')
    expect(broker.running).toBe(true)
  })

  it('reports unknown instead of guessing when /proc cannot be read', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-fake-proc-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const pid = 4242
    mkdirSync(join(root, String(pid)), { recursive: true })
    // Field 22 = starttime; field 3 starts at index 0 after `)`.
    const rest = ['S', ...Array.from({ length: 20 }, () => '0')].join(' ')
    writeFileSync(join(root, String(pid), 'stat'), `${pid} (broker) ${rest}`)

    const result = await inspectOwnedProcess(
      { pid, nonce: 'd'.repeat(32), releaseDir: '/rel' },
      root,
    )
    expect(result.status).toBe('unknown')
  })

  it('reports unknown instead of none when a live candidate is unreadable', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-fake-proc-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const pid = 5151
    mkdirSync(join(root, String(pid)), { recursive: true })
    // The process exists (stat is readable) but its command line cannot be
    // ruled out: this must never collapse into "nobody is running".
    const rest = ['S', ...Array.from({ length: 20 }, () => '0')].join(' ')
    writeFileSync(join(root, String(pid), 'stat'), `${pid} (maybe-broker) ${rest}`)

    const result = await scanOwnedProcess(
      { nonce: 'e'.repeat(32), releaseDir: '/nonexistent-release' },
      root,
    )
    expect(result.status).toBe('unknown')
    expect(result.status === 'unknown' && result.reason).toContain('release ownership unreadable')
  })

  it('reports none only when every candidate is readable and no nonce matches', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-fake-proc-'))
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const pid = 6262
    mkdirSync(join(root, String(pid)), { recursive: true })
    const rest = ['S', ...Array.from({ length: 20 }, () => '0')].join(' ')
    writeFileSync(join(root, String(pid), 'stat'), `${pid} (unrelated) ${rest}`)
    writeFileSync(join(root, String(pid), 'cmdline'), 'sleep\0--unrelated\0')

    const result = await scanOwnedProcess(
      { nonce: 'f'.repeat(32), releaseDir: '/nonexistent-release' },
      root,
    )
    expect(result).toEqual({ status: 'none' })
  })
})

describe('BrokerProcess', () => {
  it('reports spawn failure without throwing', async () => {
    const broker = new BrokerProcess({ command: '/definitely/not/a/starhive-launcher' })
    const result = await broker.start()
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.error.length > 0).toBe(true)
    expect(broker.running).toBe(false)
  })

  it('starts and stops a real child process', async () => {
    const broker = new BrokerProcess({
      command: '/bin/sleep',
      args: ['30'],
      stopTimeoutMs: 1_000,
    })
    const started = await broker.start()
    expect(started.ok).toBe(true)
    expect(broker.running).toBe(true)
    expect(broker.pid).toBeTypeOf('number')

    await broker.stop()
    expect(broker.running).toBe(false)
    expect(broker.lastExit).toBeDefined()
  })

  it('refuses a second concurrent start', async () => {
    const broker = new BrokerProcess({ command: '/bin/sleep', args: ['30'] })
    expect((await broker.start()).ok).toBe(true)
    expect(await broker.start()).toEqual({ ok: false, error: 'broker already started' })
    await broker.stop()
  })
})
