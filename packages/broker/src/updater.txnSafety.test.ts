import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readTxn, setCurrentLink, writeTxn, type TxnPhase } from '@starhive/launcher/txn'
import { normalizePlatform } from '@starhive/protocol'
import { generateSigningKey, packTarGz, sha256Hex, signManifest } from '@starhive/release'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { addTrustKey } from './trust.js'
import { AutoUpdateGuardStore } from './releases/autoUpdateState.js'
import {
  createUpdater,
  UPDATE_GUARD_REASON_PREFIXES,
  UpdateGuardError,
  UpdateInProgressError,
} from './updater.js'
import { DEFAULT_EXIT_CLEANUP_TIMEOUT_MS, notifyLauncherExiting, runBoundedCleanup } from './updaterTxnRecovery.js'

const dirs: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('updater clearPreparedTxn safety', () => {
  it('keeps prepared update-txn.json if current symlink already points to target release', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-updater-txn-'))
    dirs.push(root)

    await mkdir(join(root, 'releases', '1.0.0'), { recursive: true })
    await mkdir(join(root, 'releases', '2.0.0'), { recursive: true })
    await writeFile(join(root, 'releases', '1.0.0', 'main.mjs'), '')
    await writeFile(join(root, 'releases', '2.0.0', 'main.mjs'), '')
    setCurrentLink(root, 'releases/1.0.0')

    let failedResolve!: () => void
    const failedDone = new Promise<void>(resolve => {
      failedResolve = resolve
    })

    const updater = createUpdater({
      root,
      gatewayUrl: 'http://127.0.0.1:1',
      credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
      send: {
        progress: () => undefined,
        failed: () => failedResolve(),
      },
      exec: { activeCount: () => 0, killAll: () => undefined },
      terminal: { closeAll: () => undefined },
      fetchImpl: async () => {
        // 模拟切链已发生（current 已指向 2.0.0），但随后失败进入 fail() -> clearPreparedTxn()。
        setCurrentLink(root, 'releases/2.0.0')
        throw new Error('simulated failure after link switch')
      },
    })

    updater.start({ updateId: 'upd-keep-txn', version: '2.0.0' })
    await failedDone

    const txn = readTxn(root)
    expect(txn).not.toBeNull()
    expect(txn?.txnId).toBe('upd-keep-txn')
    expect(txn?.phase).toBe('prepared')
  })

  it.each<TxnPhase>(['prepared', 'switched', 'confirming', 'rolling_back'])(
    'rejects starting a new update with CONFLICT while disk txn is %s without overwriting update-txn.json',
    async phase => {
      const root = await mkdtemp(join(tmpdir(), `starhive-updater-reentry-${phase}-`))
      dirs.push(root)

      await mkdir(join(root, 'releases', '1.0.0'), { recursive: true })
      await mkdir(join(root, 'releases', '2.0.0'), { recursive: true })
      await writeFile(join(root, 'releases', '1.0.0', 'main.mjs'), '')
      await writeFile(join(root, 'releases', '2.0.0', 'main.mjs'), '')
      setCurrentLink(root, 'releases/2.0.0')

      writeTxn(root, {
        txnId: `txn-inflight-${phase}`,
        from: 'releases/1.0.0',
        to: 'releases/2.0.0',
        phase,
        gen: 3,
        startedAt: '2026-12-09T00:00:00.000Z',
      })

      const updater = createUpdater({
        root,
        gatewayUrl: 'http://127.0.0.1:1',
        credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
        send: { progress: () => undefined, failed: () => undefined },
        exec: { activeCount: () => 0, killAll: () => undefined },
        terminal: { closeAll: () => undefined },
      })

      expect(() => updater.start({ updateId: 'upd-new', version: '3.0.0' })).toThrow(
        UpdateInProgressError,
      )
      expect(() =>
        updater.startDirect({
          updateId: 'upd-direct-new',
          version: '3.0.0',
          tgzUrl: 'https://example.com/a.tgz',
          manifestUrl: 'https://example.com/a.json',
          sigUrl: 'https://example.com/a.sig',
        }),
      ).toThrow(UpdateInProgressError)

      const txn = readTxn(root)
      expect(txn?.txnId).toBe(`txn-inflight-${phase}`)
      expect(txn?.phase).toBe(phase)
    },
  )

  it('reclaims stale prepared txn (current !== to) on createUpdater/startDirect and recovers from watchdog timeout', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-updater-stale-'))
    dirs.push(root)

    await mkdir(join(root, 'releases', '1.0.0'), { recursive: true })
    await mkdir(join(root, 'releases', '2.0.0'), { recursive: true })
    await writeFile(join(root, 'releases', '1.0.0', 'main.mjs'), '')
    await writeFile(join(root, 'releases', '2.0.0', 'main.mjs'), '')
    setCurrentLink(root, 'releases/1.0.0')

    // 写入一条已超过 15 分钟的陈旧 prepared 事务（current 仍指向 1.0.0 != 2.0.0）
    writeTxn(root, {
      txnId: 'txn-stale-prepared',
      from: 'releases/1.0.0',
      to: 'releases/2.0.0',
      phase: 'prepared',
      gen: 1,
      startedAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
    })

    // writeTxn 会把 updatedAt 写成当前真实时间，因此通过注入 future nowMs 模拟超过 15 分钟的陈旧事务
    let nowMs = Date.now() + 20 * 60_000
    const failedEvents: Array<{ updateId: string; phase: string; detail?: string }> = []
    let failedResolve!: () => void
    const failedDone = new Promise<void>(resolve => {
      failedResolve = resolve
    })

    const updater = createUpdater({
      root,
      gatewayUrl: '',
      credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
      now: () => new Date(nowMs),
      timeouts: {
        downloadMs: 5_000,
        downloadIdleMs: 5_000,
        drainMs: 1_000,
        watchdogMs: 60,
        stalePreparedTxnMs: 15 * 60_000,
      },
      send: {
        progress: () => undefined,
        failed: body => {
          failedEvents.push(body)
          failedResolve()
        },
      },
      exec: { activeCount: () => 0, killAll: () => undefined },
      terminal: { closeAll: () => undefined },
      // 模拟下载阶段永久挂起，验证看门狗超时强制释放 current 锁并清理 prepared 事务
      fetchImpl: () => new Promise<Response>(() => undefined),
    })

    // 1. 陈旧 prepared 事务已在构造时自愈回收，startDirect 不再抛 CONFLICT
    expect(readTxn(root)).toBeNull()
    expect(
      updater.startDirect({
        updateId: 'upd-watchdog-1',
        version: '2.0.0',
        tgzUrl: 'https://example.com/a.tgz',
        manifestUrl: 'https://example.com/a.json',
        sigUrl: 'https://example.com/a.sig',
      }),
    ).toBe('started')
    expect(updater.isUpdating()).toBe(true)

    // 2. 等待看门狗触发超时释放锁与 prepared 事务
    await failedDone
    expect(failedEvents).toHaveLength(1)
    expect(failedEvents[0]?.detail).toContain('watchdog timeout')
    expect(updater.isUpdating()).toBe(false)
    expect(readTxn(root)).toBeNull()

    // 3. 未超时的 prepared 事务仍受严格保护，抛出 UpdateInProgressError
    nowMs = Date.now() + 60_000
    writeTxn(root, {
      txnId: 'txn-fresh-prepared',
      from: 'releases/1.0.0',
      to: 'releases/2.0.0',
      phase: 'prepared',
      gen: 999,
      startedAt: new Date(Date.now()).toISOString(),
    })
    expect(() =>
      updater.startDirect({
        updateId: 'upd-blocked-fresh',
        version: '3.0.0',
        tgzUrl: 'https://example.com/b.tgz',
        manifestUrl: 'https://example.com/b.json',
        sigUrl: 'https://example.com/b.sig',
      }),
    ).toThrow(UpdateInProgressError)
    nowMs += 20 * 60_000
    // 超过阈值后再次发起可自愈回收
    expect(
      updater.startDirect({
        updateId: 'upd-recovered-after-expiry',
        version: '3.0.0',
        tgzUrl: 'https://example.com/b.tgz',
        manifestUrl: 'https://example.com/b.json',
        sigUrl: 'https://example.com/b.sig',
      }),
    ).toBe('started')
  })
})

async function createSignedReleaseFixture(root: string, version: string): Promise<{
  platform: string
  tgzBytes: Buffer
  manifestBytes: Buffer
  sig: string
}> {
  await mkdir(join(root, 'releases', '1.0.0'), { recursive: true })
  await writeFile(join(root, 'releases', '1.0.0', 'main.mjs'), 'export {}\n')
  setCurrentLink(root, 'releases/1.0.0')

  const keyPath = join(root, 'signing.key')
  const key = await generateSigningKey(keyPath)
  await addTrustKey(root, key.publicKeyPem)

  const payloadDir = join(root, 'payload')
  await mkdir(payloadDir, { recursive: true })
  await writeFile(join(payloadDir, 'main.mjs'), 'export const version = "next"\n')

  const platform = normalizePlatform(process.platform, process.arch) ?? 'linux-x64'
  const tgzBytes = await packTarGz({ srcDir: payloadDir })
  const manifestBytes = Buffer.from(
    JSON.stringify({
      name: '@starhive/broker',
      version,
      platform,
      protocol: { min: 1, max: 3 },
      sha256: sha256Hex(tgzBytes),
      node: '>=22.22.0',
    }),
    'utf8',
  )
  const sig = signManifest(manifestBytes, readFileSync(keyPath, 'utf8'))
  return { platform, tgzBytes, manifestBytes, sig }
}

describe('updater watchdog abort & switching window guard', () => {
  it('propagates AbortSignal to in-flight download on watchdog timeout', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-updater-dl-abort-'))
    dirs.push(root)
    await mkdir(join(root, 'releases', '1.0.0'), { recursive: true })
    await writeFile(join(root, 'releases', '1.0.0', 'main.mjs'), '')
    setCurrentLink(root, 'releases/1.0.0')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    let receivedSignal: AbortSignal | undefined
    const failedEvents: Array<{ phase: string; detail?: string }> = []
    let downloadStartedResolve!: () => void
    const downloadStarted = new Promise<void>(resolve => {
      downloadStartedResolve = resolve
    })
    let failedResolve!: () => void
    const failedDone = new Promise<void>(resolve => {
      failedResolve = resolve
    })

    const updater = createUpdater({
      root,
      gatewayUrl: '',
      credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
      timeouts: { downloadMs: 5_000, downloadIdleMs: 5_000, drainMs: 500, watchdogMs: 50 },
      send: {
        progress: () => undefined,
        failed: body => {
          failedEvents.push({ phase: body.phase, ...(body.detail !== undefined ? { detail: body.detail } : {}) })
          failedResolve()
        },
      },
      exec: { activeCount: () => 0, killAll: () => undefined },
      terminal: { closeAll: () => undefined },
      fetchImpl: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          receivedSignal = init?.signal ?? undefined
          init?.signal?.addEventListener('abort', () => reject(new Error('fetch aborted')), { once: true })
          downloadStartedResolve()
        }),
    })

    updater.startDirect({
      updateId: 'upd-dl-abort',
      version: '2.0.0',
      tgzUrl: 'https://example.invalid/a.tgz',
      manifestUrl: 'https://example.invalid/a.manifest.json',
      sigUrl: 'https://example.invalid/a.manifest.sig',
    })

    await downloadStarted
    await vi.advanceTimersByTimeAsync(50)
    await failedDone
    expect(receivedSignal?.aborted).toBe(true)
    expect(failedEvents).toHaveLength(1)
    expect(failedEvents[0]?.phase).toBe('downloading')
    expect(failedEvents[0]?.detail).toContain('watchdog timeout')
    expect(updater.isUpdating()).toBe(false)
    expect(readTxn(root)).toBeNull()
  })

  it('aborts drain on watchdog timeout without killing execs or allowing concurrent update', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-updater-drain-abort-'))
    dirs.push(root)
    const fixture = await createSignedReleaseFixture(root, '2.0.0')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    let killAllCalled = 0
    let drainSignal: AbortSignal | undefined
    const exitCodes: number[] = []
    const failedEvents: Array<{ phase: string; detail?: string }> = []
    let concurrentError: unknown
    let drainingReachedResolve!: () => void
    const drainingReached = new Promise<void>(resolve => {
      drainingReachedResolve = resolve
    })
    let failedResolve!: () => void
    const failedDone = new Promise<void>(resolve => {
      failedResolve = resolve
    })

    const updater = createUpdater({
      root,
      gatewayUrl: '',
      credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
      platform: fixture.platform,
      timeouts: { downloadMs: 5_000, drainMs: 260, pollMs: 15, killWaitMs: 50, watchdogMs: 80 },
      send: {
        progress: body => {
          if (body.phase === 'draining') {
            try {
              updater.startDirect({
                updateId: 'upd-concurrent-blocked',
                version: '2.0.0',
                tgzUrl: 'https://example.invalid/a.tgz',
                manifestUrl: 'https://example.invalid/a.manifest.json',
                sigUrl: 'https://example.invalid/a.manifest.sig',
              })
            } catch (err) {
              concurrentError = err
            }
          }
        },
        failed: body => {
          failedEvents.push({ phase: body.phase, ...(body.detail !== undefined ? { detail: body.detail } : {}) })
          failedResolve()
        },
      },
      exec: { activeCount: () => 1, killAll: () => { killAllCalled += 1 } },
      hostAgent: {
        activeCount: () => 0,
        drainAndFreeze: ({ signal }) => {
          drainSignal = signal
          drainingReachedResolve()
          return new Promise<void>(() => undefined)
        },
      },
      terminal: { closeAll: () => undefined },
      fetchImpl: async url => {
        const u = String(url)
        if (u.endsWith('.manifest.json')) return new Response(fixture.manifestBytes)
        if (u.endsWith('.manifest.sig')) return new Response(fixture.sig)
        return new Response(fixture.tgzBytes)
      },
      exit: code => exitCodes.push(code),
    })

    updater.startDirect({
      updateId: 'upd-drain-abort',
      version: '2.0.0',
      tgzUrl: 'https://example.invalid/a.tgz',
      manifestUrl: 'https://example.invalid/a.manifest.json',
      sigUrl: 'https://example.invalid/a.manifest.sig',
    })

    await drainingReached
    await vi.advanceTimersByTimeAsync(80)
    await failedDone
    // 推进时钟超过 drainMs，确认旧 drain 协程已彻底退出且绝不误杀 exec；
    // 因已调用不可逆 hostAgent.drainAndFreeze，完成 update.failed 与 clearPreparedTxn 后应受控 exit(1) 交由 launcher 重拉旧版，绝不触发 exit(75)
    await vi.advanceTimersByTimeAsync(280)

    expect(concurrentError).toBeInstanceOf(UpdateInProgressError)
    expect(drainSignal?.aborted).toBe(true)
    expect(killAllCalled).toBe(0)
    expect(exitCodes).toEqual([1])
    expect(failedEvents).toHaveLength(1)
    expect(failedEvents[0]?.phase).toBe('draining')
    expect(failedEvents[0]?.detail).toContain('watchdog timeout')
    expect(updater.isUpdating()).toBe(false)
    expect(readTxn(root)).toBeNull()
  })

  it('exits 1 after update.failed and clearPreparedTxn when switching fails after irreversible drainAndFreeze', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-updater-switch-fail-'))
    dirs.push(root)
    const fixture = await createSignedReleaseFixture(root, '2.0.0')

    const timeline: string[] = []
    let exitedResolve!: () => void
    const exitedDone = new Promise<void>(resolve => {
      exitedResolve = resolve
    })

    const updater = createUpdater({
      root,
      gatewayUrl: '',
      credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
      platform: fixture.platform,
      timeouts: { downloadMs: 5_000, drainMs: 200, flushMs: 5 },
      send: {
        progress: () => undefined,
        failed: body => {
          timeline.push(`failed:${body.phase}:txn=${readTxn(root) === null ? 'cleared' : 'present'}`)
        },
      },
      exec: { activeCount: () => 0, killAll: () => undefined },
      hostAgent: {
        activeCount: () => 0,
        drainAndFreeze: async () => {
          timeline.push('drainAndFreeze')
        },
      },
      terminal: {
        closeAll: () => {
          throw new Error('simulated switching failure before switchCurrent')
        },
      },
      beforeExit: async () => {
        timeline.push('beforeExit')
      },
      fetchImpl: async url => {
        const u = String(url)
        if (u.endsWith('.manifest.json')) return new Response(fixture.manifestBytes)
        if (u.endsWith('.manifest.sig')) return new Response(fixture.sig)
        return new Response(fixture.tgzBytes)
      },
      exit: code => {
        timeline.push(`exit:${code}`)
        exitedResolve()
      },
    })

    updater.startDirect({
      updateId: 'upd-switch-fail',
      version: '2.0.0',
      tgzUrl: 'https://example.invalid/a.tgz',
      manifestUrl: 'https://example.invalid/a.manifest.json',
      sigUrl: 'https://example.invalid/a.manifest.sig',
    })

    await exitedDone
    expect(timeline).toEqual([
      'drainAndFreeze',
      'failed:switching:txn=cleared',
      'beforeExit',
      'exit:1',
    ])
    expect(updater.isUpdating()).toBe(false)
    expect(readTxn(root)).toBeNull()
  })

  it('clears watchdog before switching so slow beforeExit exits 75 without update.failed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-updater-switch-guard-'))
    dirs.push(root)
    const fixture = await createSignedReleaseFixture(root, '2.0.0')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    const progressPhases: string[] = []
    const failedEvents: Array<{ phase: string; detail?: string }> = []
    const exitCodes: number[] = []
    let switchingReachedResolve!: () => void
    const switchingReached = new Promise<void>(resolve => {
      switchingReachedResolve = resolve
    })
    let beforeExitEnteredResolve!: () => void
    const beforeExitEntered = new Promise<void>(resolve => {
      beforeExitEnteredResolve = resolve
    })
    let exitedResolve!: () => void
    const exitedDone = new Promise<void>(resolve => {
      exitedResolve = resolve
    })

    const updater = createUpdater({
      root,
      gatewayUrl: '',
      credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
      platform: fixture.platform,
      timeouts: { downloadMs: 5_000, drainMs: 200, flushMs: 30, watchdogMs: 100 },
      send: {
        progress: body => {
          progressPhases.push(body.phase)
          if (body.phase === 'switching') switchingReachedResolve()
        },
        failed: body => failedEvents.push({ phase: body.phase, ...(body.detail !== undefined ? { detail: body.detail } : {}) }),
      },
      exec: { activeCount: () => 0, killAll: () => undefined },
      terminal: { closeAll: () => undefined },
      beforeExit: () =>
        new Promise(resolve => {
          beforeExitEnteredResolve()
          setTimeout(resolve, 200)
        }),
      fetchImpl: async url => {
        const u = String(url)
        if (u.endsWith('.manifest.json')) return new Response(fixture.manifestBytes)
        if (u.endsWith('.manifest.sig')) return new Response(fixture.sig)
        return new Response(fixture.tgzBytes)
      },
      exit: code => {
        exitCodes.push(code)
        exitedResolve()
      },
    })

    updater.startDirect({
      updateId: 'upd-switch-guard',
      version: '2.0.0',
      tgzUrl: 'https://example.invalid/a.tgz',
      manifestUrl: 'https://example.invalid/a.manifest.json',
      sigUrl: 'https://example.invalid/a.manifest.sig',
    })

    await switchingReached
    await vi.advanceTimersByTimeAsync(30)
    await beforeExitEntered
    await vi.advanceTimersByTimeAsync(200)
    await exitedDone
    expect(progressPhases).toContain('switching')
    expect(exitCodes).toEqual([75])
    expect(failedEvents).toEqual([])
    expect(updater.isUpdating()).toBe(false)
  })
})

describe('updater monotonic semver guard, cooldown & persistent circuit breaker', () => {
  it('rejects downgrade, same-version, expectedFromVersion mismatch and non-semver before prepareSwitch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-updater-guard-'))
    dirs.push(root)
    await mkdir(join(root, 'releases', '2.0.0'), { recursive: true })
    await writeFile(join(root, 'releases', '2.0.0', 'main.mjs'), 'export {}\n')
    setCurrentLink(root, 'releases/2.0.0')

    const updater = createUpdater({
      root,
      gatewayUrl: '',
      currentVersion: '2.0.0',
      credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
      send: { progress: () => undefined, failed: () => undefined },
      exec: { activeCount: () => 0, killAll: () => undefined },
      terminal: { closeAll: () => undefined },
      fetchImpl: () => new Promise<Response>(() => undefined),
    })

    // 1. 默认拒绝降级
    expect(() =>
      updater.startDirect({
        updateId: 'upd-down',
        version: '1.9.0',
        tgzUrl: 'https://example.invalid/a.tgz',
        manifestUrl: 'https://example.invalid/a.json',
        sigUrl: 'https://example.invalid/a.sig',
      }),
    ).toThrow(UpdateGuardError)
    try {
      updater.start({ updateId: 'upd-down-2', version: '1.9.0' })
    } catch (err) {
      expect(err).toBeInstanceOf(UpdateGuardError)
      expect((err as UpdateGuardError).code).toBe('BAD_REQUEST')
      expect((err as UpdateGuardError).reason).toBe(UPDATE_GUARD_REASON_PREFIXES.DOWNGRADE_REJECTED)
    }

    // 2. 同版本重复热切拒绝
    try {
      updater.start({ updateId: 'upd-same', version: '2.0.0' })
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(UpdateGuardError)
      expect((err as UpdateGuardError).code).toBe('CONFLICT')
      expect((err as UpdateGuardError).reason).toBe(UPDATE_GUARD_REASON_PREFIXES.ALREADY_AT_VERSION)
    }

    // 3. expectedFromVersion 不一致拒绝
    try {
      updater.startDirect({
        updateId: 'upd-mismatch',
        version: '2.1.0',
        expectedFromVersion: '1.9.0',
        tgzUrl: 'https://example.invalid/a.tgz',
        manifestUrl: 'https://example.invalid/a.json',
        sigUrl: 'https://example.invalid/a.sig',
      })
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(UpdateGuardError)
      expect((err as UpdateGuardError).code).toBe('CONFLICT')
      expect((err as UpdateGuardError).reason).toBe(UPDATE_GUARD_REASON_PREFIXES.VERSION_MISMATCH)
    }

    // 4. 非 SemVer 版本号 fail-closed 拒绝
    try {
      updater.start({ updateId: 'upd-non-semver', version: 'v3' })
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(UpdateGuardError)
      expect((err as UpdateGuardError).code).toBe('BAD_REQUEST')
      expect((err as UpdateGuardError).reason).toBe(UPDATE_GUARD_REASON_PREFIXES.DOWNGRADE_REJECTED)
    }

    // 以上均在 prepareSwitch 之前拦截，不得污染 update-txn.json
    expect(readTxn(root)).toBeNull()

    // 5. 显式 allowDowngrade: true 允许回滚
    expect(
      updater.startDirect({
        updateId: 'upd-rollback-ok',
        version: '1.9.0',
        allowDowngrade: true,
        tgzUrl: 'https://example.invalid/a.tgz',
        manifestUrl: 'https://example.invalid/a.json',
        sigUrl: 'https://example.invalid/a.sig',
      }),
    ).toBe('started')
  })

  it('enforces 60s hot-switch cooldown and persistent 30m loop/rate circuit breaker across restarts, and checks pre-switch consistency', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-updater-circuit-'))
    dirs.push(root)
    const fixture = await createSignedReleaseFixture(root, '2.0.0')

    let nowMs = Date.parse('2026-12-30T00:00:00.000Z')
    const exited: number[] = []
    let exitResolve!: () => void
    const exitDone = new Promise<void>(resolve => { exitResolve = resolve })

    const updater1 = createUpdater({
      root,
      gatewayUrl: '',
      currentVersion: '1.0.0',
      credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
      platform: fixture.platform,
      now: () => new Date(nowMs),
      timeouts: { flushMs: 1 },
      send: { progress: () => undefined, failed: () => undefined },
      exec: { activeCount: () => 0, killAll: () => undefined },
      terminal: { closeAll: () => undefined },
      fetchImpl: async url => {
        const u = String(url)
        if (u.endsWith('.manifest.json')) return new Response(fixture.manifestBytes)
        if (u.endsWith('.manifest.sig')) return new Response(fixture.sig)
        return new Response(fixture.tgzBytes)
      },
      exit: code => {
        exited.push(code)
        exitResolve()
      },
    })

    updater1.startDirect({
      updateId: 'upd-switch-1',
      version: '2.0.0',
      tgzUrl: 'https://example.invalid/a.tgz',
      manifestUrl: 'https://example.invalid/a.manifest.json',
      sigUrl: 'https://example.invalid/a.manifest.sig',
    })
    await exitDone
    expect(exited).toEqual([75])

    // 模拟重启为 2.0.0 后：60s 冷却期内新实例拒绝再次热切
    writeTxn(root, {
      txnId: 'upd-switch-1',
      from: 'releases/1.0.0',
      to: 'releases/2.0.0',
      phase: 'committed',
      gen: 2,
      startedAt: new Date(nowMs).toISOString(),
    })
    nowMs += 30_000
    const updater2 = createUpdater({
      root,
      gatewayUrl: '',
      currentVersion: '2.0.0',
      credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
      platform: fixture.platform,
      now: () => new Date(nowMs),
      send: { progress: () => undefined, failed: () => undefined },
      exec: { activeCount: () => 0, killAll: () => undefined },
      terminal: { closeAll: () => undefined },
      fetchImpl: () => new Promise<Response>(() => undefined),
    })

    try {
      updater2.start({ updateId: 'upd-in-cooldown', version: '2.1.0' })
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(UpdateGuardError)
      expect((err as UpdateGuardError).code).toBe('CONFLICT')
      expect((err as UpdateGuardError).reason).toBe(UPDATE_GUARD_REASON_PREFIXES.COOLDOWN_ACTIVE)
    }

    // 模拟 30m 内触发版本回环（2.0.0 -> 1.0.0）后，熔断持久化生效
    const store = new AutoUpdateGuardStore({ root, now: () => new Date(nowMs) })
    const rec = store.recordSwitch('2.0.0', '1.0.0', nowMs + 70_000)
    expect(rec.circuitOpened).toBe(true)

    nowMs += 140_000
    try {
      updater2.start({ updateId: 'upd-circuit-blocked', version: '2.1.0' })
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(UpdateGuardError)
      expect((err as UpdateGuardError).code).toBe('CONFLICT')
      expect((err as UpdateGuardError).reason).toBe(UPDATE_GUARD_REASON_PREFIXES.CIRCUIT_OPEN)
    }

    // 显式 allowDowngrade: true 可穿透并重置熔断
    expect(updater2.start({ updateId: 'upd-manual-rollback', version: '1.5.0', allowDowngrade: true })).toBe('started')
    expect(store.getCircuitOpenUntil()).toBeUndefined()
  })

  it('aborts with UPDATE_VERSION_MISMATCH before switchCurrent when current symlink drifts mid-update', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-updater-drift-'))
    dirs.push(root)
    const fixture = await createSignedReleaseFixture(root, '2.0.0')
    await mkdir(join(root, 'releases', '1.5.0'), { recursive: true })
    await writeFile(join(root, 'releases', '1.5.0', 'main.mjs'), 'export {}\n')

    const failedEvents: Array<{ phase: string; detail?: string }> = []
    let failedResolve!: () => void
    const failedDone = new Promise<void>(resolve => { failedResolve = resolve })
    const exits: number[] = []

    const updater = createUpdater({
      root,
      gatewayUrl: '',
      currentVersion: '1.0.0',
      credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
      platform: fixture.platform,
      send: {
        progress: body => {
          if (body.phase === 'draining') {
            // 模拟切链前磁盘 current 符号链被外部修改发生漂移
            setCurrentLink(root, 'releases/1.5.0')
          }
        },
        failed: body => {
          failedEvents.push({ phase: body.phase, ...(body.detail !== undefined ? { detail: body.detail } : {}) })
          failedResolve()
        },
      },
      exec: { activeCount: () => 0, killAll: () => undefined },
      terminal: { closeAll: () => undefined },
      fetchImpl: async url => {
        const u = String(url)
        if (u.endsWith('.manifest.json')) return new Response(fixture.manifestBytes)
        if (u.endsWith('.manifest.sig')) return new Response(fixture.sig)
        return new Response(fixture.tgzBytes)
      },
      exit: code => exits.push(code),
    })

    updater.startDirect({
      updateId: 'upd-drift-1',
      version: '2.0.0',
      tgzUrl: 'https://example.invalid/a.tgz',
      manifestUrl: 'https://example.invalid/a.manifest.json',
      sigUrl: 'https://example.invalid/a.manifest.sig',
    })
    await failedDone
    expect(failedEvents).toHaveLength(1)
    expect(failedEvents[0]?.phase).toBe('switching')
    expect(failedEvents[0]?.detail).toContain(UPDATE_GUARD_REASON_PREFIXES.VERSION_MISMATCH)
    expect(exits).toEqual([])
  })
})

describe('updater exit notification & bounded cleanup', () => {
  function stubProcessIpc(): { sent: unknown[]; restore: () => void } {
    const origSend = process.send
    const origConnected = Object.getOwnPropertyDescriptor(process, 'connected')
    const origGen = process.env.STARHIVE_LAUNCH_GEN
    const sent: unknown[] = []
    Object.defineProperty(process, 'connected', { value: true, configurable: true })
    process.send = ((msg: unknown) => {
      sent.push(msg)
      return true
    }) as typeof process.send
    process.env.STARHIVE_LAUNCH_GEN = '11'
    return {
      sent,
      restore: () => {
        if (origSend === undefined) Reflect.deleteProperty(process, 'send')
        else process.send = origSend
        if (origConnected !== undefined) Object.defineProperty(process, 'connected', origConnected)
        else Reflect.deleteProperty(process, 'connected')
        if (origGen === undefined) delete process.env.STARHIVE_LAUNCH_GEN
        else process.env.STARHIVE_LAUNCH_GEN = origGen
      },
    }
  }

  it('sends notifyExiting(gen, 75, updateId) after switchCurrent and bounds hung beforeExit to 3s with warn log', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-updater-exit-notify-'))
    dirs.push(root)
    const fixture = await createSignedReleaseFixture(root, '2.0.0')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const ipc = stubProcessIpc()

    const warns: string[] = []
    const logger = { debug: () => undefined, info: () => undefined, warn: (m: string) => warns.push(m), error: () => undefined }
    const exitCodes: number[] = []
    let beforeExitEnteredResolve!: () => void
    const beforeExitEntered = new Promise<void>(resolve => { beforeExitEnteredResolve = resolve })
    let exitedResolve!: () => void
    const exitedDone = new Promise<void>(resolve => { exitedResolve = resolve })

    try {
      const updater = createUpdater({
        root,
        gatewayUrl: '',
        credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
        platform: fixture.platform,
        timeouts: { downloadMs: 5_000, drainMs: 200, flushMs: 10 },
        logger,
        send: { progress: () => undefined, failed: () => undefined },
        exec: { activeCount: () => 0, killAll: () => undefined },
        terminal: { closeAll: () => undefined },
        beforeExit: () => new Promise<void>(() => { beforeExitEnteredResolve() }),
        fetchImpl: async url => {
          const u = String(url)
          if (u.endsWith('.manifest.json')) return new Response(fixture.manifestBytes)
          if (u.endsWith('.manifest.sig')) return new Response(fixture.sig)
          return new Response(fixture.tgzBytes)
        },
        exit: code => {
          exitCodes.push(code)
          exitedResolve()
        },
      })

      updater.startDirect({
        updateId: 'upd-notify-75',
        version: '2.0.0',
        tgzUrl: 'https://example.invalid/a.tgz',
        manifestUrl: 'https://example.invalid/a.manifest.json',
        sigUrl: 'https://example.invalid/a.manifest.sig',
      })

      await vi.waitFor(() => {
        expect(ipc.sent).toEqual([{ type: 'exiting', gen: 11, code: 75, txnId: 'upd-notify-75' }])
      })
      await vi.advanceTimersByTimeAsync(10)
      await beforeExitEntered
      // 3s 超时前尚未调用 exit(75)
      await vi.advanceTimersByTimeAsync(DEFAULT_EXIT_CLEANUP_TIMEOUT_MS - 100)
      expect(exitCodes).toEqual([])
      // 达到 3s 超时后脱出并打 warn 日志
      await vi.advanceTimersByTimeAsync(100)
      await exitedDone

      expect(exitCodes).toEqual([75])
      expect(warns.some(w => w.includes('beforeExit') && w.includes('3000ms'))).toBe(true)
    } finally {
      ipc.restore()
    }
  })

  it('sends notifyExiting(gen, 1, updateId) when failing after irreversible hostAgent drain', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-updater-exit-notify-1-'))
    dirs.push(root)
    const fixture = await createSignedReleaseFixture(root, '2.0.0')
    const ipc = stubProcessIpc()
    let exitedResolve!: () => void
    const exitedDone = new Promise<void>(resolve => { exitedResolve = resolve })
    const exitCodes: number[] = []

    try {
      const updater = createUpdater({
        root,
        gatewayUrl: '',
        credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
        platform: fixture.platform,
        timeouts: { downloadMs: 5_000, drainMs: 200, flushMs: 5 },
        send: { progress: () => undefined, failed: () => undefined },
        exec: { activeCount: () => 0, killAll: () => undefined },
        hostAgent: { activeCount: () => 0, drainAndFreeze: async () => undefined },
        terminal: { closeAll: () => { throw new Error('boom after drain') } },
        fetchImpl: async url => {
          const u = String(url)
          if (u.endsWith('.manifest.json')) return new Response(fixture.manifestBytes)
          if (u.endsWith('.manifest.sig')) return new Response(fixture.sig)
          return new Response(fixture.tgzBytes)
        },
        exit: code => {
          exitCodes.push(code)
          exitedResolve()
        },
      })

      updater.startDirect({
        updateId: 'upd-notify-1',
        version: '2.0.0',
        tgzUrl: 'https://example.invalid/a.tgz',
        manifestUrl: 'https://example.invalid/a.manifest.json',
        sigUrl: 'https://example.invalid/a.manifest.sig',
      })

      await exitedDone
      expect(exitCodes).toEqual([1])
      expect(ipc.sent).toEqual([{ type: 'exiting', gen: 11, code: 1, txnId: 'upd-notify-1' }])
    } finally {
      ipc.restore()
    }
  })

  it('runBoundedCleanup logs warn and resolves on 3s hang (cleanupDownloads) and notifyLauncherExiting skips without gen', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const warns: string[] = []
    const logger = { debug: () => undefined, info: () => undefined, warn: (m: string) => warns.push(m), error: () => undefined }

    const pending = runBoundedCleanup(
      'cleanupDownloads(upd-hang)',
      () => new Promise<void>(() => undefined),
      DEFAULT_EXIT_CLEANUP_TIMEOUT_MS,
      logger,
    )
    await vi.advanceTimersByTimeAsync(DEFAULT_EXIT_CLEANUP_TIMEOUT_MS)
    expect(await pending).toBe(false)
    expect(warns.some(w => w.includes('cleanupDownloads(upd-hang)') && w.includes('3000ms'))).toBe(true)

    expect(notifyLauncherExiting(75, 'upd-no-gen', {})).toBe(false)
  })
})
