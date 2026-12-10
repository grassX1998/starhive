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
})
