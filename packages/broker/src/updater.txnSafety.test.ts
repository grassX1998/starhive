import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readTxn, setCurrentLink, writeTxn, type TxnPhase } from '@starhive/launcher/txn'
import { afterEach, describe, expect, it } from 'vitest'

import { createUpdater, UpdateInProgressError } from './updater.js'

const dirs: string[] = []

afterEach(async () => {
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
