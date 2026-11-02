/**
 * GW-P2 §1 — non-retreating clock guard.
 *
 * Covers both sides of the 60 s threshold, small-step accumulation, rollback
 * after idle time, process stalls, restart persistence, write/read failure,
 * the 60 s release observation, and first-deployment observation semantics.
 *
 * @module @starhive/control/core/store/clock-guard.test
 */
import { describe, expect, it } from 'vitest'
import {
  ClockGuard,
  ClockUnsafeError,
  type ClockGuardAudit,
  type ClockGuardState,
  type ClockStorePort,
} from './clock-guard.js'
import { rawRows, useTempStores } from './test-helpers.js'

const START_WALL = Date.parse('2026-01-01T00:00:00.000Z')
const NONE = 0

function harness(options: {
  initial?: ClockGuardState
  failLoad?: boolean
  failCommit?: boolean
  releaseWindowMs?: number
} = {}): {
  guard: ClockGuard
  audits: ClockGuardAudit[]
  state: () => ClockGuardState
  advance: (ms: number) => void
  setWall: (ms: number) => void
  monoOffset: () => number
  failCommit: (value: boolean) => void
  failLoad: (value: boolean) => void
} {
  let wall = START_WALL
  let monoNs = 0n
  let stored = options.initial
  let failLoad = options.failLoad === true
  let failCommit = options.failCommit === true
  const audits: ClockGuardAudit[] = []
  const port: ClockStorePort = {
    load: () => {
      if (failLoad) throw new Error('load failed')
      return stored
    },
    commit: (state, audit) => {
      if (failCommit) throw new Error('commit failed')
      stored = state
      if (audit !== undefined) audits.push(audit)
    },
  }
  const guard = new ClockGuard({
    port,
    wall: () => wall,
    monotonicNs: () => monoNs,
    sampleIntervalMs: NONE,
    ...(options.releaseWindowMs === undefined
      ? {}
      : { releaseWindowMs: options.releaseWindowMs }),
  })
  return {
    guard,
    audits,
    state: () => {
      if (stored === undefined) throw new Error('no state committed')
      return stored
    },
    advance: (ms) => {
      wall += ms
      monoNs += BigInt(ms) * 1_000_000n
    },
    setWall: (ms) => {
      wall = ms
    },
    monoOffset: () => Number(monoNs / 1_000_000n),
    failCommit: (value) => {
      failCommit = value
    },
    failLoad: (value) => {
      failLoad = value
    },
  }
}

describe('clock guard thresholds', () => {
  it('accepts a small rollback and refuses once the deviation exceeds 60 s', () => {
    const h = harness()
    h.advance(10_000)
    expect(h.guard.assertSafe('test.small')).toBe(START_WALL + 10_000)

    // 59 s behind the trusted timeline: no pause.
    h.setWall(START_WALL - 49_000)
    expect(() => h.guard.assertSafe('test.small')).not.toThrow()
    expect(h.guard.status().paused).toBe(false)

    // One more second crosses the severe threshold.
    h.setWall(START_WALL - 50_001)
    expect(() => h.guard.assertSafe('test.severe')).toThrow(ClockUnsafeError)
    expect(h.guard.status()).toMatchObject({ paused: true, reason: 'CLOCK_ROLLBACK' })
    expect(h.state().paused).toBe(true)
  })

  it('accumulates repeated small steps instead of resetting the reference', () => {
    const h = harness()
    for (let step = 0; step < 3; step += 1) {
      h.advance(10_000)
      h.setWall(h.guard.now() - 20_000)
      expect(() => h.guard.assertSafe(`test.accumulate.${step}`)).not.toThrow()
    }
    // Trusted time advanced 30 s while the wall fell 20 s per round: >60 s.
    h.setWall(h.guard.now() - 90_000)
    expect(() => h.guard.assertSafe('test.accumulate.severe')).toThrow(ClockUnsafeError)
  })

  it('detects a rollback after a long idle period', () => {
    const h = harness()
    h.advance(3_600_000)
    h.setWall(START_WALL)
    expect(() => h.guard.assertSafe('test.idle')).toThrow(ClockUnsafeError)
    expect(h.state()).toMatchObject({ paused: true, reason: 'CLOCK_ROLLBACK' })
  })

  it('treats a process stall (monotonic and wall advance together) as healthy', () => {
    const h = harness()
    h.advance(7_200_000)
    expect(() => h.guard.assertSafe('test.stall')).not.toThrow()
    expect(h.guard.status().paused).toBe(false)
  })
})

describe('clock guard persistence', () => {
  it('keeps a paused marker across restart and clears it only after 60 s healthy', () => {
    const h = harness()
    h.advance(100_000)
    h.setWall(START_WALL - 40_000)
    expect(() => h.guard.assertSafe('test.pause')).toThrow(ClockUnsafeError)
    const paused = h.state()
    expect(paused.paused).toBe(true)

    // Restart at the same wall time: the pause survives.
    const restarted = harness({ initial: paused })
    expect(restarted.guard.status().paused).toBe(true)
    expect(() => restarted.guard.assertSafe('test.restart')).toThrow(ClockUnsafeError)

    // The wall must first catch up to the persisted reference (140 s), then
    // hold a healthy deviation for a full 60 s.
    restarted.advance(140_000)
    expect(() => restarted.guard.assertSafe('test.caught-up')).toThrow(ClockUnsafeError)
    // 59 s of healthy observation is not enough.
    restarted.advance(59_000)
    expect(() => restarted.guard.assertSafe('test.release.pending')).toThrow(ClockUnsafeError)
    // The next 2 s complete the window.
    restarted.advance(2_000)
    expect(restarted.guard.assertSafe('test.release')).toBeGreaterThan(0)
    expect(restarted.guard.status().paused).toBe(false)
    expect(restarted.state().paused).toBe(false)
    expect(
      restarted.audits.filter((entry) => entry.action === 'clock.unsafe.cleared'),
    ).toHaveLength(1)
  })

  it('audits detection exactly once per pause episode', () => {
    const h = harness()
    h.advance(10_000)
    h.setWall(START_WALL - 120_000)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(() => h.guard.assertSafe(`test.audit.${attempt}`)).toThrow(ClockUnsafeError)
    }
    expect(
      h.audits.filter((entry) => entry.action === 'clock.unsafe.detected'),
    ).toHaveLength(1)
    expect(h.audits.filter((entry) => entry.action === 'clock.unsafe.rejected')).toHaveLength(1)
    const detection = h.audits.find((entry) => entry.action === 'clock.unsafe.detected')
    expect(detection?.detail).toMatchObject({
      instanceId: 'control',
      reason: 'CLOCK_ROLLBACK',
    })
    expect(JSON.stringify(detection?.detail)).not.toMatch(/ticket|token|secret|pem/i)
  })

  it('refuses authorization when state cannot be read or written', () => {
    const unreadable = harness({ failLoad: true })
    expect(() => unreadable.guard.assertSafe('test.load')).toThrow(
      /could not be read.*refused/,
    )

    const unwritable = harness()
    unwritable.failCommit(true)
    expect(() => unwritable.guard.assertSafe('test.commit')).toThrow(
      /could not be persisted.*refused/,
    )
    expect(unwritable.guard.status().paused).toBe(true)

    // A recovered write path clears the failure on the next authorization.
    unwritable.failCommit(false)
    expect(() => unwritable.guard.assertSafe('test.commit.recovered')).not.toThrow()
    expect(unwritable.guard.status().paused).toBe(false)
  })

  it('pauses on a persisted future watermark that the wall cannot catch up with', () => {
    const h = harness({
      initial: {
        watermarkMs: START_WALL + 120_000,
        paused: false,
        updatedAt: new Date(START_WALL).toISOString(),
      },
    })
    expect(h.guard.status()).toMatchObject({ paused: true, reason: 'FUTURE_WATERMARK' })
    expect(() => h.guard.assertSafe('test.future')).toThrow(ClockUnsafeError)
  })
})

describe('clock guard first deployment', () => {
  it('starts in observation mode and never claims external synchronization', () => {
    const h = harness()
    expect(h.guard.status()).toMatchObject({ observing: true, paused: false })
    expect(h.guard.assertSafe('test.first')).toBe(START_WALL)
    expect(h.guard.status().observing).toBe(false)
    expect(h.state().paused).toBe(false)
  })
})

describe('clock guard transactional persistence', () => {
  it('commits a pause detected inside a transaction immediately after it unwinds', async () => {
    const h = harness()
    h.advance(100_000)
    h.setWall(START_WALL - 120_000)

    expect(() => h.guard.assertStillSafe('test.still.safe')).toThrow(ClockUnsafeError)
    // The independent commit is queued for the first microtask after the
    // synchronous business transaction has rolled back.
    await Promise.resolve()
    expect(h.state()).toMatchObject({
      paused: true,
      reason: 'CLOCK_ROLLBACK',
      watermarkMs: START_WALL + 100_000,
    })
  })

  it('fails closed when the independent pause commit cannot be written', async () => {
    const h = harness({ failCommit: true })
    h.advance(100_000)
    h.setWall(START_WALL - 120_000)

    expect(() => h.guard.assertStillSafe('test.still.fail')).toThrow(ClockUnsafeError)
    await Promise.resolve()
    expect(() => h.guard.assertSafe('test.after.fail')).toThrow(
      /could not be persisted.*refused/,
    )
  })
})

describe('clock guard in-flight fence', () => {
  it('closes the rollback-then-crash gap: an uncleared fence pauses on restart', () => {
    const home = tempHome()
    const wall = { value: START_WALL }
    let monoNs = 0n
    const advance = (ms: number): void => {
      wall.value += ms
      monoNs += BigInt(ms) * 1_000_000n
    }
    const source = {
      wall: () => wall.value,
      monotonicNs: () => monoNs,
      sampleIntervalMs: NONE,
    }

    const first = openStore({ home, clockSource: source })
    advance(10_000)
    first.clock.assertSafe('fence.gap.entry')
    // The authorization window is pre-written with the watermark.
    expect(
      rawRows(first.dbPath, 'SELECT fence_at, fence_ctx FROM clock_guard_state WHERE id = 1')[0],
    ).toMatchObject({ fence_at: new Date(START_WALL + 10_000).toISOString(), fence_ctx: 'fence.gap.entry' })

    // The rollback appears only inside the business transaction.
    wall.value = START_WALL - 120_000
    expect(() =>
      first.withTx(() => {
        first.clock.assertStillSafe('fence.gap.detect')
      }),
    ).toThrow(ClockUnsafeError)

    // Process kill before the independent microtask runs: close synchronously
    // and reopen without yielding to the event loop.
    first.close()
    const second = openStore({ home, clockSource: source })
    expect(second.clock.status()).toMatchObject({
      paused: true,
      reason: 'FENCE_UNCLEARED',
    })
    expect(() => second.clock.assertSafe('fence.gap.restart')).toThrow(ClockUnsafeError)
    expect(
      rawRows(
        second.dbPath,
        "SELECT detail FROM audit_log WHERE action = 'clock.unsafe.detected' ORDER BY id DESC LIMIT 1",
      )[0]?.detail,
    ).toContain('FENCE_UNCLEARED')
    second.close()
  })

  it('settle clears the fence after a normal transaction and leaves no pause', () => {
    const home = tempHome()
    const wall = { value: START_WALL }
    let monoNs = 0n
    const advance = (ms: number): void => {
      wall.value += ms
      monoNs += BigInt(ms) * 1_000_000n
    }
    const source = {
      wall: () => wall.value,
      monotonicNs: () => monoNs,
      sampleIntervalMs: NONE,
    }

    const first = openStore({ home, clockSource: source })
    advance(10_000)
    first.clock.assertSafe('fence.normal.entry')
    first.withTx(() => {
      first.clock.assertStillSafe('fence.normal.tx')
    })
    first.clock.settle('fence.normal')
    expect(
      rawRows(first.dbPath, 'SELECT fence_at, fence_ctx FROM clock_guard_state WHERE id = 1')[0],
    ).toMatchObject({ fence_at: null, fence_ctx: null })
    first.close()

    const second = openStore({ home, clockSource: source })
    expect(second.clock.status().paused).toBe(false)
    expect(() => second.clock.assertSafe('fence.normal.restart')).not.toThrow()
    second.close()
  })

  it('fails closed when settle cannot persist', () => {
    const h = harness()
    h.advance(10_000)
    h.guard.assertSafe('fence.settle.entry')
    expect(h.state().fenceAt).toBeDefined()

    h.failCommit(true)
    h.guard.settle('fence.settle.fail')
    expect(() => h.guard.assertSafe('fence.settle.after')).toThrow(
      /could not be persisted.*refused/,
    )
    expect(h.guard.status().paused).toBe(true)

    // Recovery: the next successful write persists the cleared fence.
    h.failCommit(false)
    expect(() => h.guard.assertSafe('fence.settle.recovered')).not.toThrow()
    h.guard.settle('fence.settle.recovered')
    expect(h.state().fenceAt).toBeUndefined()
  })

  it('pauses on an uncleared fence and releases only after the observation window', () => {
    const h = harness({
      initial: {
        watermarkMs: START_WALL,
        paused: false,
        fenceAt: new Date(START_WALL - 10_000).toISOString(),
        fenceCtx: 'crashed.window',
        updatedAt: new Date(START_WALL).toISOString(),
      },
    })
    expect(h.guard.status()).toMatchObject({
      paused: true,
      reason: 'FENCE_UNCLEARED',
    })
    expect(() => h.guard.assertSafe('fence.release.pending')).toThrow(ClockUnsafeError)
    expect(
      h.audits.filter((entry) => entry.action === 'clock.unsafe.detected'),
    ).toHaveLength(1)
    expect(h.audits[0]?.detail.reason).toBe('FENCE_UNCLEARED')

    // 59 s of healthy deviation is not enough for the observation window.
    h.advance(59_000)
    expect(() => h.guard.assertSafe('fence.release.hold')).toThrow(ClockUnsafeError)
    h.advance(2_000)
    expect(h.guard.assertSafe('fence.release.done')).toBeGreaterThan(0)
    expect(h.guard.status().paused).toBe(false)
    // The successful assertSafe opened a fresh window; settling closes it and
    // the stale start-up fence is gone with the release commit.
    h.guard.settle('fence.release.done')
    expect(h.state().paused).toBe(false)
    expect(h.state().fenceAt).toBeUndefined()
    expect(
      h.audits.filter((entry) => entry.action === 'clock.unsafe.cleared'),
    ).toHaveLength(1)
  })
})

const { tempHome, openStore } = useTempStores()


describe('clock guard store persistence', () => {
  it('persists the watermark and keeps the pause marker across reopen and rollback', () => {
    const home = tempHome()
    const wall = { value: START_WALL }
    let monoNs = 0n
    const advance = (ms: number): void => {
      wall.value += ms
      monoNs += BigInt(ms) * 1_000_000n
    }
    const source = {
      wall: () => wall.value,
      monotonicNs: () => monoNs,
      sampleIntervalMs: NONE,
    }

    const first = openStore({ home, clockSource: source })
    expect(first.clock.assertSafe('test.persist')).toBe(START_WALL)
    advance(10_000)
    first.clock.assertSafe('test.persist')
    expect(
      rawRows(first.dbPath, 'SELECT watermark_ms FROM clock_guard_state WHERE id = 1')[0]
        ?.watermark_ms,
    ).toBe(START_WALL + 10_000)

    wall.value = START_WALL - 120_000
    expect(() => first.clock.assertSafe('test.persist.pause')).toThrow(ClockUnsafeError)

    // A rolling-back business transaction must not clear the pause marker.
    expect(() =>
      first.withTx(() => {
        throw new Error('business rollback')
      }),
    ).toThrow('business rollback')
    expect(first.clock.status().paused).toBe(true)
    expect(
      rawRows(first.dbPath, 'SELECT paused, reason FROM clock_guard_state WHERE id = 1')[0],
    ).toMatchObject({ paused: 1, reason: 'CLOCK_ROLLBACK' })
    first.close()

    // Restart at the same wall: the pause survives and is audited only once.
    const second = openStore({ home, clockSource: source })
    expect(second.clock.status().paused).toBe(true)
    expect(() => second.clock.assertSafe('test.persist.restart')).toThrow(ClockUnsafeError)
    expect(
      rawRows(
        second.dbPath,
        "SELECT id FROM audit_log WHERE action = 'clock.unsafe.detected'",
      ),
    ).toHaveLength(1)
    second.close()
  })

  it('keeps a rollback detected inside a business transaction across a restart', async () => {
    const home = tempHome()
    const wall = { value: START_WALL }
    let monoNs = 0n
    const advance = (ms: number): void => {
      wall.value += ms
      monoNs += BigInt(ms) * 1_000_000n
    }
    const source = {
      wall: () => wall.value,
      monotonicNs: () => monoNs,
      sampleIntervalMs: NONE,
    }

    const first = openStore({ home, clockSource: source })
    advance(10_000)
    first.clock.assertSafe('test.tx.initial')

    // The rollback appears only inside the business transaction: nothing was
    // persisted by the earlier assertSafe().
    wall.value = START_WALL - 120_000
    expect(() =>
      first.withTx(() => {
        first.clock.assertStillSafe('test.tx.still')
      }),
    ).toThrow(ClockUnsafeError)

    // The business transaction rolled back; the independent marker commit lands
    // immediately after it, before any later business work.
    await Promise.resolve()
    expect(
      rawRows(
        first.dbPath,
        'SELECT paused, reason, watermark_ms FROM clock_guard_state WHERE id = 1',
      )[0],
    ).toMatchObject({
      paused: 1,
      reason: 'CLOCK_ROLLBACK',
      watermark_ms: START_WALL + 10_000,
    })
    first.close()

    // A restart at the same wall must not bypass the 60 s healthy observation.
    const second = openStore({ home, clockSource: source })
    expect(second.clock.status().paused).toBe(true)
    expect(() => second.clock.assertSafe('test.tx.restart')).toThrow(ClockUnsafeError)
    second.close()
  })
})
