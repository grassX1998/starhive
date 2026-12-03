import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BrokerDirectUpdateBody, UpdateRecord } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { UpdateInProgressError } from '../updater.js'
import { ZeroHubAutoUpdater } from './autoUpdater.js'
import { BrokerDirectReleaseService } from './directReleaseService.js'

const dirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-zh-autoupdate-'))
  dirs.push(dir)
  return dir
}

function makeFakeReleaseResponse(version: string, platform = 'linux-x64'): Response {
  const base = `https://github.com/example/starhive/releases/download/v${version}`
  const apiBase = `https://api.github.com/repos/example/starhive/releases/assets`
  const payload = [
    {
      tag_name: `v${version}`,
      name: `v${version}`,
      body: `release ${version}`,
      html_url: `https://github.com/example/starhive/releases/tag/v${version}`,
      published_at: '2026-12-03T07:00:00Z',
      draft: false,
      prerelease: false,
      assets: [
        {
          name: `starhive-broker-${version}-${platform}.tgz`,
          size: 1024,
          url: `${apiBase}/1`,
          browser_download_url: `${base}/starhive-broker-${version}-${platform}.tgz`,
        },
        {
          name: `starhive-broker-${version}-${platform}.manifest.json`,
          size: 256,
          url: `${apiBase}/2`,
          browser_download_url: `${base}/starhive-broker-${version}-${platform}.manifest.json`,
        },
        {
          name: `starhive-broker-${version}-${platform}.manifest.sig`,
          size: 128,
          url: `${apiBase}/3`,
          browser_download_url: `${base}/starhive-broker-${version}-${platform}.manifest.sig`,
        },
      ],
    },
  ]
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json', etag: `"etag-${version}"` },
  })
}

function makeFakeWorkspace(initialAutoUpdate: Record<string, boolean>) {
  const cfg = new Map<string, unknown>([
    ['release.auto_update', { gateway: false, devices: { ...initialAutoUpdate } }],
  ])
  return {
    isTrusted: true,
    getConfig: <T>(key: string): T | undefined => cfg.get(key) as T | undefined,
    putConfig: async (key: string, value: unknown): Promise<void> => {
      cfg.set(key, value)
    },
    store: {
      readSecret: () => undefined,
      deleteConfig: () => ({ delta: {} }),
      putSecret: () => ({ delta: {} }),
    },
    syncEngine: {
      broadcastLocalDelta: async () => undefined,
    },
  }
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('ZeroHubAutoUpdater', () => {
  it('定时轮询同步 GitHub Releases 并在本机开启自动更新时自动触发验签热更新', async () => {
    const root = makeTempRoot()
    const workspace = makeFakeWorkspace({ 'dev-1': true })
    const fetchImpl = vi.fn(async () => makeFakeReleaseResponse('0.32.0'))
    const directReleases = new BrokerDirectReleaseService({
      root,
      workspace: workspace as never,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    const started: BrokerDirectUpdateBody[] = []
    const statuses: UpdateRecord[] = []
    const autoUpdater = new ZeroHubAutoUpdater({
      root,
      deviceId: 'dev-1',
      os: 'linux',
      arch: 'x64',
      currentVersion: '0.29.1',
      directReleases,
      updater: {
        isUpdating: () => started.length > 0,
        startDirect: body => {
          started.push(body)
          return 'started'
        },
      },
      onUpdateStatus: record => statuses.push(record),
      initialDelayMs: 10,
      minPollIntervalMs: 50,
    })

    autoUpdater.start()
    await vi.waitFor(() => expect(started).toHaveLength(1), { timeout: 2000 })
    autoUpdater.stop()

    expect(fetchImpl).toHaveBeenCalled()
    expect(started[0]?.version).toBe('0.32.0')
    expect(statuses[0]).toMatchObject({ target: 'dev-1', from: '0.29.1', to: '0.32.0', status: 'running' })
  })

  it('未开启本机自动更新时不会自动升级；策略开启后立即触发自更新', async () => {
    const root = makeTempRoot()
    const workspace = makeFakeWorkspace({ 'dev-1': false })
    const fetchImpl = vi.fn(async () => makeFakeReleaseResponse('0.32.0'))
    const directReleases = new BrokerDirectReleaseService({
      root,
      workspace: workspace as never,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    const started: BrokerDirectUpdateBody[] = []
    const autoUpdater = new ZeroHubAutoUpdater({
      root,
      deviceId: 'dev-1',
      os: 'linux',
      arch: 'x64',
      currentVersion: '0.29.1',
      directReleases,
      updater: {
        isUpdating: () => started.length > 0,
        startDirect: body => {
          started.push(body)
          return 'started'
        },
      },
      initialDelayMs: 10,
      minPollIntervalMs: 50,
    })

    await directReleases.sync()
    expect(await autoUpdater.evaluateSelf('initial')).toBe(false)
    expect(started).toHaveLength(0)

    await directReleases.setAutoUpdate('dev-1', true)
    autoUpdater.onPolicyOrSourceChanged('autoUpdate')
    await vi.waitFor(() => expect(started).toHaveLength(1), { timeout: 2000 })
    expect(started[0]?.version).toBe('0.32.0')
    autoUpdater.stop()
  })

  it('防失败/回滚循环：update.failed 或重启后仍停留在旧版本时跳过该版本，直到发布更新版本', async () => {
    const root = makeTempRoot()
    const workspace = makeFakeWorkspace({ 'dev-1': true })
    let remoteVersion = '0.32.0'
    const fetchImpl = vi.fn(async () => makeFakeReleaseResponse(remoteVersion))
    const directReleases = new BrokerDirectReleaseService({
      root,
      workspace: workspace as never,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    const started: BrokerDirectUpdateBody[] = []
    const auto1 = new ZeroHubAutoUpdater({
      root,
      deviceId: 'dev-1',
      os: 'linux',
      arch: 'x64',
      currentVersion: '0.29.1',
      directReleases,
      updater: {
        isUpdating: () => false,
        startDirect: body => {
          started.push(body)
          return 'started'
        },
      },
    })

    await auto1.syncAndEvaluate('tick-1')
    expect(started).toHaveLength(1)
    expect(started[0]?.version).toBe('0.32.0')

    // 模拟本机热切换回滚：进程重启后依然运行 0.29.1，新实例应跳过 0.32.0。
    auto1.stop()
    const auto2 = new ZeroHubAutoUpdater({
      root,
      deviceId: 'dev-1',
      os: 'linux',
      arch: 'x64',
      currentVersion: '0.29.1',
      directReleases,
      updater: {
        isUpdating: () => false,
        startDirect: body => {
          started.push(body)
          return 'started'
        },
      },
    })
    expect(await auto2.evaluateSelf('after-rollback')).toBe(false)
    expect(started).toHaveLength(1)

    // 发布更高版本 0.32.1 后恢复自动更新；若 0.32.1 上报 update.failed 也应自动跳过。
    remoteVersion = '0.32.1'
    await auto2.syncAndEvaluate('newer-release')
    expect(started).toHaveLength(2)
    expect(started[1]?.version).toBe('0.32.1')

    auto2.onUpdateFailed({
      updateId: started[1]!.updateId,
      phase: 'downloading',
      detail: 'network error',
    })
    expect(await auto2.evaluateSelf('retry-after-fail')).toBe(false)
    expect(started).toHaveLength(2)
    auto2.stop()
  })

  it('若已有其他更新在途（UpdateInProgressError），不永久跳过目标版本', async () => {
    const root = makeTempRoot()
    const workspace = makeFakeWorkspace({ 'dev-1': true })
    const fetchImpl = vi.fn(async () => makeFakeReleaseResponse('0.32.0'))
    const directReleases = new BrokerDirectReleaseService({
      root,
      workspace: workspace as never,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    let busy = true
    const started: BrokerDirectUpdateBody[] = []
    const autoUpdater = new ZeroHubAutoUpdater({
      root,
      deviceId: 'dev-1',
      os: 'linux',
      arch: 'x64',
      currentVersion: '0.29.1',
      directReleases,
      updater: {
        isUpdating: () => false,
        startDirect: body => {
          if (busy) throw new UpdateInProgressError('other-update')
          started.push(body)
          return 'started'
        },
      },
    })

    await autoUpdater.syncAndEvaluate('busy-tick')
    expect(started).toHaveLength(0)

    busy = false
    expect(await autoUpdater.evaluateSelf('after-busy')).toBe(true)
    expect(started).toHaveLength(1)
    expect(started[0]?.version).toBe('0.32.0')
    autoUpdater.stop()
  })
})
