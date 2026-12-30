import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readTxn, writeTxn } from '@starhive/launcher/txn'
import { PROTOCOL_VERSION, normalizePlatform, type DeviceSummary } from '@starhive/protocol'
import { packTarGz, sha256Hex } from '@starhive/release'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BrokerClient } from '../client.js'
import { silentLogger } from '../log.js'
import { createZeroHubWebController } from '../mesh/zeroHubWebController.js'
import { addTrustKey } from '../trust.js'
import { createUpdater, UPDATE_GUARD_REASON_PREFIXES, UpdateInProgressError } from '../updater.js'
import { generateDeviceIdentity } from '../workspace/crypto.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import { BrokerAutoUpdateController, type PeerAutoUpdateTransport } from './autoUpdater.js'
import {
  AutoUpdateGuardStore,
  DEFAULT_SWITCH_COOLDOWN_MS,
  MAX_SWITCHES_PER_WINDOW,
  SWITCH_CIRCUIT_OPEN_MS,
  TRANSIENT_RETRY_BACKOFF_MS,
  TRANSIENT_RETRY_COOLDOWN_MS,
} from './autoUpdateState.js'
import { BrokerDirectReleaseService } from './directReleaseService.js'
import { isNewerVersion } from './githubApi.js'
import { DirectUpdateTracker, MAX_TRACKED_UPDATES } from './updateTracker.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

async function waitFor(predicate: () => boolean, timeoutMs = 8_000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, stepMs))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ port: number; url: string; close: () => Promise<void> }> {
  const srv = createServer(handler)
  const port = await new Promise<number>((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (addr === null || typeof addr === 'string') reject(new Error('no port'))
      else resolve(addr.port)
    })
  })
  const close = (): Promise<void> =>
    new Promise(resolve => {
      srv.close(() => resolve())
    })
  cleanups.push(close)
  return { port, url: `http://127.0.0.1:${port}`, close }
}

async function createSignedBrokerRelease(input: {
  version: string
  platform: string
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey']
}): Promise<{ tgzBuf: Buffer; manifestBytes: Buffer; sigBase64: string }> {
  const stage = mkdtempSync(join(tmpdir(), `starhive-rel-stage-${input.version}-`))
  cleanups.push(() => rmSync(stage, { recursive: true, force: true }))
  writeFileSync(join(stage, 'main.mjs'), `export const version = ${JSON.stringify(input.version)}\n`)
  const tgzBuf = await packTarGz({ srcDir: stage })
  const manifestObj = {
    name: 'starhive-broker',
    version: input.version,
    protocol: { min: 1, max: PROTOCOL_VERSION },
    sha256: sha256Hex(tgzBuf),
    node: process.version,
    platform: input.platform,
  }
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2), 'utf8')
  const sigBase64 = sign(null, manifestBytes, input.privateKey).toString('base64')
  return { tgzBuf, manifestBytes, sigBase64 }
}

function makeSummary(overrides: Partial<DeviceSummary> & { deviceId: string }): DeviceSummary {
  return {
    deviceId: overrides.deviceId,
    hostname: overrides.hostname ?? overrides.deviceId,
    os: overrides.os ?? process.platform,
    arch: overrides.arch ?? process.arch,
    version: overrides.version ?? '0.29.0',
    status: overrides.status ?? 'online',
    lastSeenAt: '2026-12-03T08:00:00.000Z',
    configRev: 1,
    caps: ['fs', 'git'],
  }
}

describe('BrokerDirectReleaseService auto-check scheduler', () => {
  it('runs initial check for stale cache, polls periodically with ETag, pauses/resumes on config change, and invalidates ETag on includePrerelease toggle', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-autocheck-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    // 模拟 23 小时前的过期缓存（对应 UI 出现「23 小时前检查 · 每 15 分钟自动检查」场景）
    mkdirSync(join(root, 'state'), { recursive: true })
    writeFileSync(
      join(root, 'state', 'github-releases.json'),
      JSON.stringify({
        etag: '"etag-old"',
        lastSyncedAt: '2026-12-02T09:00:00.000Z',
        releases: [],
      }),
    )

    let requestCount = 0
    const receivedEtags: Array<string | undefined> = []
    const hostPlatform = normalizePlatform(process.platform, process.arch)!
    const server = await startServer((req, res) => {
      requestCount += 1
      const inm = req.headers['if-none-match']
      receivedEtags.push(typeof inm === 'string' ? inm : undefined)
      if (inm === '"etag-v1"') {
        res.statusCode = 304
        res.end()
        return
      }
      res.setHeader('content-type', 'application/json')
      res.setHeader('etag', '"etag-v1"')
      res.end(
        JSON.stringify([
          {
            tag_name: 'v0.30.0-beta.1',
            name: 'v0.30.0-beta.1',
            body: 'beta release',
            html_url: 'https://github.com/org/starhive/releases/tag/v0.30.0-beta.1',
            published_at: '2026-12-03T08:00:00Z',
            draft: false,
            prerelease: true,
            assets: [],
          },
          {
            tag_name: 'v0.29.5',
            name: 'v0.29.5',
            body: 'stable release',
            html_url: 'https://github.com/org/starhive/releases/tag/v0.29.5',
            published_at: '2026-12-03T07:00:00Z',
            draft: false,
            prerelease: false,
            assets: [
              {
                name: `starhive-broker-0.29.5-${hostPlatform}.tgz`,
                size: 1024,
                url: `${server.url}/a1`,
                browser_download_url: `${server.url}/d1`,
              },
              {
                name: `starhive-broker-0.29.5-${hostPlatform}.manifest.json`,
                size: 128,
                url: `${server.url}/a2`,
                browser_download_url: `${server.url}/d2`,
              },
              {
                name: `starhive-broker-0.29.5-${hostPlatform}.manifest.sig`,
                size: 64,
                url: `${server.url}/a3`,
                browser_download_url: `${server.url}/d3`,
              },
            ],
          },
        ]),
      )
    })

    let nowMs = Date.parse('2026-12-03T08:00:00.000Z')
    const svc = new BrokerDirectReleaseService({
      root,
      initialDelayMs: 25,
      now: () => new Date(nowMs),
      logger: silentLogger,
    })
    cleanups.push(() => svc.stop())

    await svc.updateSource({
      repo: 'org/starhive',
      apiBaseUrl: server.url,
      pollIntervalMs: 80,
      enabled: true,
    })

    const syncEvents: number[] = []
    svc.addSyncListener(res => {
      syncEvents.push(res.importedCount)
    })

    svc.start()
    // 1. 首次自动检查 + 至少一次周期自动检查（带 If-None-Match 命中 304），
    // 等待两次 sync 回调都已落盘完成，避免仅按服务端收到请求计数放行导致与 syncEvents[1] 竞态。
    await waitFor(() => syncEvents.length >= 2, 3_000)
    expect(requestCount).toBeGreaterThanOrEqual(2)
    expect(svc.getState().lastSyncedAt).toBe('2026-12-03T08:00:00.000Z')
    expect(svc.getState().releases.map(r => r.version)).toEqual(['0.29.5'])
    expect(receivedEtags[1]).toBe('"etag-v1"')
    expect(syncEvents[0]).toBe(1)
    expect(syncEvents[1]).toBe(0)

    // 2. 暂停自动检查后不再继续发请求（先等待可能已在途的同步结束，避免 CI 高负载下计入旧请求）
    await svc.updateSource({ enabled: false })
    await waitFor(() => !svc.getState().syncing, 3_000)
    const pausedCount = requestCount
    await new Promise(resolve => setTimeout(resolve, 180))
    expect(requestCount).toBe(pausedCount)

    // 3. 强制手动检查绕过 ETag，且因无新增制品 importedCount 应为 0
    nowMs += 60_000
    const forced = await svc.sync({ force: true })
    expect(forced.notModified).toBe(false)
    expect(forced.importedCount).toBe(0)
    expect(receivedEtags.at(-1)).toBeUndefined()

    // 4. 开启 includePrerelease 会清掉 ETag 并重新包含预发布版本
    await svc.updateSource({ includePrerelease: true, enabled: true })
    await waitFor(() => svc.getState().releases.some(r => r.version === '0.30.0-beta.1'), 3_000)
    expect(svc.getState().releases.map(r => r.version)).toEqual(['0.30.0-beta.1', '0.29.5'])
  })

  it('does not immediately re-sync on startup when cached releases are still fresh within pollIntervalMs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-fresh-cache-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const hostPlatform = normalizePlatform(process.platform, process.arch)!
    let hits = 0
    const server = await startServer((_req, res) => {
      hits += 1
      res.setHeader('content-type', 'application/json')
      res.end('[]')
    })

    const nowMs = Date.parse('2026-12-03T08:00:00.000Z')
    mkdirSync(join(root, 'state'), { recursive: true })
    writeFileSync(
      join(root, 'state', 'github-releases.json'),
      JSON.stringify({
        etag: '"etag-fresh"',
        lastSyncedAt: new Date(nowMs - 60_000).toISOString(),
        releases: [
          {
            tagName: 'v0.29.5',
            version: '0.29.5',
            name: 'v0.29.5',
            body: '',
            htmlUrl: 'https://github.com/org/starhive/releases/tag/v0.29.5',
            publishedAt: '2026-12-03T07:00:00Z',
            prerelease: false,
            assets: [
              {
                kind: 'broker',
                platform: hostPlatform,
                version: '0.29.5',
                sizeBytes: 100,
                tgzUrl: `${server.url}/1`,
                tgzApiUrl: `${server.url}/1`,
                manifestUrl: `${server.url}/2`,
                manifestApiUrl: `${server.url}/2`,
                sigUrl: `${server.url}/3`,
                sigApiUrl: `${server.url}/3`,
              },
            ],
          },
        ],
      }),
    )

    const svc = new BrokerDirectReleaseService({
      root,
      initialDelayMs: 10,
      now: () => new Date(nowMs),
      logger: silentLogger,
    })
    cleanups.push(() => svc.stop())
    await svc.updateSource({
      repo: 'org/starhive',
      apiBaseUrl: server.url,
      pollIntervalMs: 600_000,
      enabled: true,
    })
    svc.start()
    await new Promise(resolve => setTimeout(resolve, 120))
    expect(hits).toBe(0)
  })
})

describe('BrokerAutoUpdateController dual-mode execution & safety guards', () => {
  it('autonomously self-updates a headless node when autoUpdate is enabled and newer release is synced', async () => {
    const hostPlatform = normalizePlatform(process.platform, process.arch)!
    const root = mkdtempSync(join(tmpdir(), 'starhive-self-auto-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    await addTrustKey(root, publicKey.export({ type: 'spki', format: 'pem' }).toString())
    mkdirSync(join(root, 'releases', '0.29.0'), { recursive: true })
    writeFileSync(join(root, 'releases', '0.29.0', 'main.mjs'), 'export {}\n')
    symlinkSync('releases/0.29.0', join(root, 'current'))

    const rel = await createSignedBrokerRelease({
      version: '0.30.0',
      platform: hostPlatform,
      privateKey,
    })

    const server = await startServer((req, res) => {
      if (req.url?.startsWith('/repos/org/starhive/releases?')) {
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify([
            {
              tag_name: 'v0.30.0',
              name: 'v0.30.0',
              body: 'auto update test',
              html_url: 'https://github.com/org/starhive/releases/tag/v0.30.0',
              published_at: '2026-12-03T08:00:00Z',
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: `starhive-broker-0.30.0-${hostPlatform}.tgz`,
                  size: rel.tgzBuf.byteLength,
                  url: `${server.url}/dl/broker.tgz`,
                  browser_download_url: `${server.url}/dl/broker.tgz`,
                },
                {
                  name: `starhive-broker-0.30.0-${hostPlatform}.manifest.json`,
                  size: rel.manifestBytes.byteLength,
                  url: `${server.url}/dl/broker.manifest.json`,
                  browser_download_url: `${server.url}/dl/broker.manifest.json`,
                },
                {
                  name: `starhive-broker-0.30.0-${hostPlatform}.manifest.sig`,
                  size: rel.sigBase64.length,
                  url: `${server.url}/dl/broker.manifest.sig`,
                  browser_download_url: `${server.url}/dl/broker.manifest.sig`,
                },
              ],
            },
          ]),
        )
        return
      }
      if (req.url === '/dl/broker.tgz') return res.end(rel.tgzBuf)
      if (req.url === '/dl/broker.manifest.json') return res.end(rel.manifestBytes)
      if (req.url === '/dl/broker.manifest.sig') return res.end(rel.sigBase64)
      res.statusCode = 404
      res.end('not found')
    })

    const svc = new BrokerDirectReleaseService({ root, logger: silentLogger })
    cleanups.push(() => svc.stop())
    await svc.updateSource({ repo: 'org/starhive', apiBaseUrl: server.url, enabled: true })

    let exitCode: number | null = null
    const updater = createUpdater({
      root,
      gatewayUrl: '',
      credentials: { deviceId: 'dev-headless', deviceSecret: 'sec' },
      platform: hostPlatform,
      send: {
        progress: body => {
          svc.handleUpdateProgress('dev-headless', body)
        },
        failed: body => {
          svc.handleUpdateFailed('dev-headless', body)
        },
      },
      exec: { activeCount: () => 0, killAll: () => {} },
      terminal: { closeAll: () => {} },
      timeouts: { flushMs: 1 },
      exit: code => {
        exitCode = code
      },
      logger: silentLogger,
    })

    const controller = new BrokerAutoUpdateController({
      selfDeviceId: 'dev-headless',
      getSelfSummary: () => makeSummary({ deviceId: 'dev-headless', version: '0.29.0' }),
      directReleases: svc,
      updater,
      logger: silentLogger,
    })
    cleanups.push(() => controller.close())

    // 未开启自动更新时同步不触发升级
    await svc.sync()
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(exitCode).toBeNull()

    // 开启自动更新后立即自动下载验签切链并 exit(75)
    await svc.setAutoUpdate('dev-headless', true)
    await waitFor(() => exitCode === 75, 5_000)
    expect(readlinkSync(join(root, 'current'))).toBe('releases/0.30.0')
  })

  it.each([
    {
      name: 'defers self auto-update while Host Agent is busy and resumes automatically once idle',
      initialBusy: true,
      flipBusyOnFirstDownload: false,
    },
    {
      name: 'defers self auto-update before drain when Host Agent becomes busy during download/verify, then completes once idle',
      initialBusy: false,
      flipBusyOnFirstDownload: true,
    },
  ])('$name', async ({ initialBusy, flipBusyOnFirstDownload }) => {
    const hostPlatform = normalizePlatform(process.platform, process.arch)!
    const root = mkdtempSync(join(tmpdir(), 'starhive-auto-busy-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    await addTrustKey(root, publicKey.export({ type: 'spki', format: 'pem' }).toString())
    mkdirSync(join(root, 'releases', '0.29.0'), { recursive: true })
    writeFileSync(join(root, 'releases', '0.29.0', 'main.mjs'), 'export {}\n')
    symlinkSync('releases/0.29.0', join(root, 'current'))
    const rel = await createSignedBrokerRelease({ version: '0.30.0', platform: hostPlatform, privateKey })

    let hostBusy = initialBusy
    let tgzRequests = 0
    const server = await startServer((req, res) => {
      if (req.url?.startsWith('/repos/org/starhive/releases')) {
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify([
            {
              tag_name: 'v0.30.0',
              name: 'v0.30.0',
              body: 'auto update busy guard test',
              html_url: 'https://github.com/org/starhive/releases/tag/v0.30.0',
              prerelease: false,
              draft: false,
              published_at: '2026-12-03T08:00:00Z',
              assets: [
                { name: `starhive-broker-0.30.0-${hostPlatform}.tgz`, url: `${server.url}/dl/broker.tgz`, browser_download_url: `${server.url}/dl/broker.tgz`, size: rel.tgzBuf.byteLength },
                { name: `starhive-broker-0.30.0-${hostPlatform}.manifest.json`, url: `${server.url}/dl/broker.manifest.json`, browser_download_url: `${server.url}/dl/broker.manifest.json`, size: rel.manifestBytes.byteLength },
                { name: `starhive-broker-0.30.0-${hostPlatform}.manifest.sig`, url: `${server.url}/dl/broker.manifest.sig`, browser_download_url: `${server.url}/dl/broker.manifest.sig`, size: rel.sigBase64.length },
              ],
            },
          ]),
        )
        return
      }
      if (req.url === '/dl/broker.tgz') {
        tgzRequests += 1
        if (flipBusyOnFirstDownload && tgzRequests === 1) hostBusy = true
        return res.end(rel.tgzBuf)
      }
      if (req.url === '/dl/broker.manifest.json') return res.end(rel.manifestBytes)
      if (req.url === '/dl/broker.manifest.sig') return res.end(rel.sigBase64)
      res.statusCode = 404
      res.end('not found')
    })

    const svc = new BrokerDirectReleaseService({ root, logger: silentLogger })
    cleanups.push(() => svc.stop())
    await svc.updateSource({ repo: 'org/starhive', apiBaseUrl: server.url, enabled: true })
    await svc.setAutoUpdate('dev-busy', true)

    let drainCalled = 0
    let failedEvents = 0
    let exitCode: number | null = null
    const updater = createUpdater({
      root,
      gatewayUrl: '',
      credentials: { deviceId: 'dev-busy', deviceSecret: 'sec' },
      platform: hostPlatform,
      send: {
        progress: body => { svc.handleUpdateProgress('dev-busy', body) },
        failed: body => {
          failedEvents += 1
          svc.handleUpdateFailed('dev-busy', body)
        },
      },
      exec: { activeCount: () => 0, killAll: () => {} },
      terminal: { closeAll: () => {} },
      hostAgent: {
        activeCount: () => (hostBusy ? 1 : 0),
        isBusy: () => hostBusy,
        drainAndFreeze: async () => { drainCalled += 1 },
      },
      timeouts: { flushMs: 1 },
      exit: code => { exitCode = code },
      logger: silentLogger,
    })

    const controller = new BrokerAutoUpdateController({
      selfDeviceId: 'dev-busy',
      getSelfSummary: () => makeSummary({ deviceId: 'dev-busy', version: '0.29.0' }),
      directReleases: svc,
      updater,
      isSelfBusy: () => hostBusy,
      busyRetryDelayMs: 25,
      logger: silentLogger,
    })
    cleanups.push(() => controller.close())

    await svc.sync()
    if (flipBusyOnFirstDownload) {
      await waitFor(() => tgzRequests === 1 && !updater.isUpdating(), 5_000)
    }
    await new Promise(resolve => setTimeout(resolve, 60))

    // Host Agent 活跃期间：不得进入 drain、不得发 update.failed、不得 exit(75)、不得跳过版本
    expect(drainCalled).toBe(0)
    expect(failedEvents).toBe(0)
    expect(exitCode).toBeNull()
    expect(svc.isVersionSkipped('dev-busy', '0.30.0')).toBe(false)
    expect(readlinkSync(join(root, 'current'))).toBe('releases/0.29.0')

    // Host Agent 变为空闲后自动复查并完成切换
    hostBusy = false
    await waitFor(() => exitCode === 75, 5_000)
    expect(drainCalled).toBe(1)
    expect(failedEvents).toBe(0)
    expect(readlinkSync(join(root, 'current'))).toBe('releases/0.30.0')
  })

  it('persists skipped versions across restarts after failed download or launcher rollback and resumes on newer version', async () => {
    const hostPlatform = normalizePlatform(process.platform, process.arch)!
    const root = mkdtempSync(join(tmpdir(), 'starhive-anti-loop-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(join(root, 'releases', '0.29.0'), { recursive: true })
    writeFileSync(join(root, 'releases', '0.29.0', 'main.mjs'), 'export {}\n')
    mkdirSync(join(root, 'releases', '0.30.0'), { recursive: true })
    writeFileSync(join(root, 'releases', '0.30.0', 'main.mjs'), 'export {}\n')
    symlinkSync('releases/0.29.0', join(root, 'current'))

    // 模拟 launcher 刚回滚过 0.30.0
    writeTxn(root, {
      txnId: 'txn-rb-1',
      phase: 'rolled_back',
      from: 'releases/0.29.0',
      to: 'releases/0.30.0',
      gen: 2,
      startedAt: '2026-12-03T07:50:00.000Z',
      updatedAt: '2026-12-03T07:55:00.000Z',
      reason: 'startup confirm timeout',
      meta: { updateId: 'txn-rb-1', version: '0.30.0' },
    })

    let currentTag = 'v0.30.0'
    const server = await startServer((req, res) => {
      if (req.url?.startsWith('/repos/org/starhive/releases?')) {
        const ver = currentTag.replace(/^v/, '')
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify([
            {
              tag_name: currentTag,
              name: currentTag,
              body: '',
              html_url: `https://github.com/org/starhive/releases/tag/${currentTag}`,
              published_at: '2026-12-03T08:00:00Z',
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: `starhive-broker-${ver}-${hostPlatform}.tgz`,
                  size: 100,
                  url: `${server.url}/missing.tgz`,
                  browser_download_url: `${server.url}/missing.tgz`,
                },
                {
                  name: `starhive-broker-${ver}-${hostPlatform}.manifest.json`,
                  size: 100,
                  url: `${server.url}/missing.json`,
                  browser_download_url: `${server.url}/missing.json`,
                },
                {
                  name: `starhive-broker-${ver}-${hostPlatform}.manifest.sig`,
                  size: 100,
                  url: `${server.url}/missing.sig`,
                  browser_download_url: `${server.url}/missing.sig`,
                },
              ],
            },
          ]),
        )
        return
      }
      res.statusCode = 404
      res.end('not found')
    })

    const svc1 = new BrokerDirectReleaseService({ root, logger: silentLogger })
    cleanups.push(() => svc1.stop())
    await svc1.updateSource({ repo: 'org/starhive', apiBaseUrl: server.url, enabled: true })
    await svc1.setAutoUpdate('dev-self', true)

    const startDirectSpy = vi.fn(() => 'started' as const)
    const fakeUpdater = {
      start: vi.fn(() => 'started' as const),
      startDirect: startDirectSpy,
      isUpdating: () => false,
      activeUpdateId: () => null,
    }

    const ctrl1 = new BrokerAutoUpdateController({
      selfDeviceId: 'dev-self',
      getSelfSummary: () => makeSummary({ deviceId: 'dev-self', version: '0.29.0' }),
      directReleases: svc1,
      updater: fakeUpdater,
      logger: silentLogger,
    })
    cleanups.push(() => ctrl1.close())

    // 同步到已回滚的 0.30.0：必须自动跳过，不死循环
    await svc1.sync()
    await ctrl1.evaluate('test')
    expect(startDirectSpy).not.toHaveBeenCalled()

    // 发布更新版本 0.30.1 后应自动恢复升级
    currentTag = 'v0.30.1'
    await svc1.sync({ force: true })
    await ctrl1.evaluate('newer')
    expect(startDirectSpy).toHaveBeenCalledTimes(1)
    expect(startDirectSpy).toHaveBeenCalledWith(
      expect.objectContaining({ version: '0.30.1' }),
      expect.objectContaining({ deferIfHostBusy: true }),
    )

    // 模拟 0.30.1 下载失败后重启进程：新实例仍记住 0.30.1 失败并跳过
    const active = svc1.listUpdates({ target: 'dev-self' })[0]!
    svc1.handleUpdateFailed('dev-self', {
      updateId: active.updateId,
      phase: 'downloading',
      detail: 'HTTP 404',
    })
    ctrl1.close()

    const svc2 = new BrokerDirectReleaseService({ root, logger: silentLogger })
    cleanups.push(() => svc2.stop())
    await svc2.setAutoUpdate('dev-self', true)
    const startDirectSpy2 = vi.fn(() => 'started' as const)
    const ctrl2 = new BrokerAutoUpdateController({
      selfDeviceId: 'dev-self',
      getSelfSummary: () => makeSummary({ deviceId: 'dev-self', version: '0.29.0' }),
      directReleases: svc2,
      updater: { ...fakeUpdater, startDirect: startDirectSpy2 },
      logger: silentLogger,
    })
    cleanups.push(() => ctrl2.close())
    await ctrl2.evaluate('after-restart')
    expect(startDirectSpy2).not.toHaveBeenCalled()
  })

  it('skips self version on restart when previous attempt did not stick without launcher txn, and does not skip on UpdateInProgressError', async () => {
    const hostPlatform = normalizePlatform(process.platform, process.arch)!
    const root = mkdtempSync(join(tmpdir(), 'starhive-attempt-guard-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const server = await startServer((req, res) => {
      if (req.url?.startsWith('/repos/org/starhive/releases?')) {
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify([
            {
              tag_name: 'v0.33.0',
              name: 'v0.33.0',
              body: '',
              html_url: 'https://github.com/org/starhive/releases/tag/v0.33.0',
              published_at: '2026-12-03T08:00:00Z',
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: `starhive-broker-0.33.0-${hostPlatform}.tgz`,
                  size: 100,
                  url: `${server.url}/a.tgz`,
                  browser_download_url: `${server.url}/a.tgz`,
                },
                {
                  name: `starhive-broker-0.33.0-${hostPlatform}.manifest.json`,
                  size: 100,
                  url: `${server.url}/a.json`,
                  browser_download_url: `${server.url}/a.json`,
                },
                {
                  name: `starhive-broker-0.33.0-${hostPlatform}.manifest.sig`,
                  size: 100,
                  url: `${server.url}/a.sig`,
                  browser_download_url: `${server.url}/a.sig`,
                },
              ],
            },
          ]),
        )
        return
      }
      res.statusCode = 404
      res.end()
    })

    const svc1 = new BrokerDirectReleaseService({ root, logger: silentLogger })
    cleanups.push(() => svc1.stop())
    await svc1.updateSource({ repo: 'org/starhive', apiBaseUrl: server.url, enabled: true })
    await svc1.sync()

    let busy = true
    const started: string[] = []
    const ctrl1 = new BrokerAutoUpdateController({
      selfDeviceId: 'dev-1',
      getSelfSummary: () => makeSummary({ deviceId: 'dev-1', version: '0.29.1' }),
      directReleases: svc1,
      updater: {
        start: vi.fn(() => 'started' as const),
        startDirect: body => {
          if (busy) throw new UpdateInProgressError('other-update')
          started.push(body.version)
          return 'started' as const
        },
        isUpdating: () => false,
        activeUpdateId: () => null,
      },
      logger: silentLogger,
    })
    cleanups.push(() => ctrl1.close())

    await svc1.setAutoUpdate('dev-1', true)
    await ctrl1.evaluate('busy')
    expect(started).toEqual([])
    expect(svc1.isVersionSkipped('dev-1', '0.33.0')).toBe(false)

    // 冲突解除后可以正常启动并持久化 lastSelfAttempt
    busy = false
    await ctrl1.evaluate('retry-after-busy')
    expect(started).toEqual(['0.33.0'])
    ctrl1.close()

    // 模拟无 launcher txn 的静默回滚重启（仍停留在 0.29.1）：新实例自动跳过 0.33.0
    const svc2 = new BrokerDirectReleaseService({ root, logger: silentLogger })
    cleanups.push(() => svc2.stop())
    await svc2.setAutoUpdate('dev-1', true)
    const started2: string[] = []
    const ctrl2 = new BrokerAutoUpdateController({
      selfDeviceId: 'dev-1',
      getSelfSummary: () => makeSummary({ deviceId: 'dev-1', version: '0.29.1' }),
      directReleases: svc2,
      updater: {
        start: vi.fn(() => 'started' as const),
        startDirect: body => {
          started2.push(body.version)
          return 'started' as const
        },
        isUpdating: () => false,
        activeUpdateId: () => null,
      },
      logger: silentLogger,
    })
    cleanups.push(() => ctrl2.close())
    await ctrl2.evaluate('after-silent-rollback')
    expect(started2).toEqual([])
  })

  it('dispatches remote peers before self, ignores CONFLICT race gracefully, and retries after transient disconnect', async () => {
    const hostPlatform = normalizePlatform(process.platform, process.arch)!
    const root = mkdtempSync(join(tmpdir(), 'starhive-peer-orch-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const server = await startServer((req, res) => {
      if (req.url?.startsWith('/repos/org/starhive/releases?')) {
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify([
            {
              tag_name: 'v0.31.0',
              name: 'v0.31.0',
              body: '',
              html_url: 'https://github.com/org/starhive/releases/tag/v0.31.0',
              published_at: '2026-12-03T08:00:00Z',
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: `starhive-broker-0.31.0-${hostPlatform}.tgz`,
                  size: 100,
                  url: `${server.url}/a.tgz`,
                  browser_download_url: `${server.url}/a.tgz`,
                },
                {
                  name: `starhive-broker-0.31.0-${hostPlatform}.manifest.json`,
                  size: 100,
                  url: `${server.url}/a.json`,
                  browser_download_url: `${server.url}/a.json`,
                },
                {
                  name: `starhive-broker-0.31.0-${hostPlatform}.manifest.sig`,
                  size: 100,
                  url: `${server.url}/a.sig`,
                  browser_download_url: `${server.url}/a.sig`,
                },
              ],
            },
          ]),
        )
        return
      }
      res.statusCode = 404
      res.end()
    })

    let nowMs = Date.parse('2026-12-04T04:30:00.000Z')
    const svc = new BrokerDirectReleaseService({
      root,
      now: () => new Date(nowMs),
      logger: silentLogger,
    })
    cleanups.push(() => svc.stop())
    await svc.updateSource({ repo: 'org/starhive', apiBaseUrl: server.url, enabled: true })
    await svc.sync()

    const callOrder: string[] = []
    let failMode: 'conflict' | 'disconnect' | 'ok' = 'conflict'
    const transport: PeerAutoUpdateTransport = {
      listRemoteOnlineSummaries: () => [
        makeSummary({ deviceId: 'dev-peer-a', version: '0.29.0' }),
        makeSummary({ deviceId: 'dev-peer-b', version: '0.31.0' }), // already latest
      ],
      dispatchDirectUpdate: async deviceId => {
        callOrder.push(`peer:${deviceId}`)
        if (failMode === 'conflict') throw new UpdateInProgressError('peer-self-upd')
        if (failMode === 'disconnect') {
          const err = new Error('offline') as Error & { code: string }
          err.code = 'BROKER_DISCONNECTED'
          throw err
        }
      },
      notifyUpdateStatus: () => {},
    }

    const fakeUpdater = {
      start: vi.fn(() => 'started' as const),
      startDirect: vi.fn(() => {
        callOrder.push('self')
        return 'started' as const
      }),
      isUpdating: () => false,
      activeUpdateId: () => null,
    }

    const ctrl = new BrokerAutoUpdateController({
      selfDeviceId: 'dev-admin',
      getSelfSummary: () => makeSummary({ deviceId: 'dev-admin', version: '0.29.0' }),
      directReleases: svc,
      updater: fakeUpdater,
      getPeerTransport: () => transport,
      now: () => new Date(nowMs),
      conflictCooldownMs: 30_000,
      disconnectCooldownMs: 10_000,
      logger: silentLogger,
    })
    cleanups.push(() => ctrl.close())

    await svc.setAutoUpdate('dev-peer-a', true)
    await svc.setAutoUpdate('dev-peer-b', true)
    await svc.setAutoUpdate('dev-admin', true)
    await ctrl.evaluate('conflict-check')

    // 远端优先于本机；CONFLICT 不记录失败也不跳过该版本，但进入短冷却窗口避免重复派发风暴
    expect(callOrder[0]).toBe('peer:dev-peer-a')
    expect(callOrder).toContain('self')
    expect(svc.listUpdates({ target: 'dev-peer-a' })).toHaveLength(0)
    expect(svc.isVersionSkipped('dev-peer-a', '0.31.0')).toBe(false)

    // 冷却窗口内再次触发不会重复派发
    const callsAfterConflict = callOrder.filter(item => item === 'peer:dev-peer-a').length
    nowMs += 5_000
    await ctrl.evaluate('conflict-cooldown-check')
    expect(callOrder.filter(item => item === 'peer:dev-peer-a').length).toBe(callsAfterConflict)

    // 冷却窗口过后触发临时断连：写入瞬态指数退避（首次 2m），不立即拉黑版本
    nowMs += 30_000
    failMode = 'disconnect'
    await ctrl.evaluate('disconnect-check')
    expect(svc.isVersionSkipped('dev-peer-a', '0.31.0')).toBe(false)
    expect(svc.isRetryCoolingDown('dev-peer-a', '0.31.0')).toBe(true)
    const callsAfterDisconnect = callOrder.filter(item => item === 'peer:dev-peer-a').length
    nowMs += 30_000
    await ctrl.evaluate('disconnect-cooldown-check')
    expect(callOrder.filter(item => item === 'peer:dev-peer-a').length).toBe(callsAfterDisconnect)

    // 2m 退避结束后重连可重新派发成功
    nowMs += TRANSIENT_RETRY_BACKOFF_MS[0]!
    failMode = 'ok'
    await ctrl.evaluate('reconnect-check')
    expect(svc.listUpdates({ target: 'dev-peer-a', status: 'running' })).toHaveLength(1)
  })
})

describe('Zero-Hub multi-node Workspace NS2 auto-check & auto-update e2e', () => {
  it('propagates release.source + release.auto_update over NS2 and auto-updates worker node without manual trigger', async () => {
    const hostPlatform = normalizePlatform(process.platform, process.arch)!
    const baseDir = mkdtempSync(join(tmpdir(), 'starhive-zh-auto-e2e-'))
    cleanups.push(() => rmSync(baseDir, { recursive: true, force: true }))
    const rootAdmin = join(baseDir, 'admin')
    const rootWorker = join(baseDir, 'worker')
    const webDir = join(baseDir, 'web')
    mkdirSync(webDir, { recursive: true })
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>test</title>\n')

    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    await addTrustKey(rootWorker, pubPem)
    mkdirSync(join(rootWorker, 'releases', '0.29.0'), { recursive: true })
    writeFileSync(join(rootWorker, 'releases', '0.29.0', 'main.mjs'), 'export {}\n')
    symlinkSync('releases/0.29.0', join(rootWorker, 'current'))

    const rel = await createSignedBrokerRelease({
      version: '0.32.0',
      platform: hostPlatform,
      privateKey,
    })

    const ghServer = await startServer((req, res) => {
      if (req.url?.startsWith('/repos/grassX1998/starhive/releases?')) {
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify([
            {
              tag_name: 'v0.32.0',
              name: 'v0.32.0',
              body: 'Auto-update E2E',
              html_url: 'https://github.com/grassX1998/starhive/releases/tag/v0.32.0',
              published_at: '2026-12-03T08:00:00Z',
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: `starhive-broker-0.32.0-${hostPlatform}.tgz`,
                  size: rel.tgzBuf.byteLength,
                  url: `${ghServer.url}/dl/broker.tgz`,
                  browser_download_url: `${ghServer.url}/dl/broker.tgz`,
                },
                {
                  name: `starhive-broker-0.32.0-${hostPlatform}.manifest.json`,
                  size: rel.manifestBytes.byteLength,
                  url: `${ghServer.url}/dl/broker.manifest.json`,
                  browser_download_url: `${ghServer.url}/dl/broker.manifest.json`,
                },
                {
                  name: `starhive-broker-0.32.0-${hostPlatform}.manifest.sig`,
                  size: rel.sigBase64.length,
                  url: `${ghServer.url}/dl/broker.manifest.sig`,
                  browser_download_url: `${ghServer.url}/dl/broker.manifest.sig`,
                },
              ],
            },
          ]),
        )
        return
      }
      if (req.url === '/dl/broker.tgz') return res.end(rel.tgzBuf)
      if (req.url === '/dl/broker.manifest.json') return res.end(rel.manifestBytes)
      if (req.url === '/dl/broker.manifest.sig') return res.end(rel.sigBase64)
      res.statusCode = 404
      res.end()
    })

    const { runtime: adminWs } = WorkspaceRuntime.initRoot({
      root: rootAdmin,
      deviceId: 'dev-admin',
      label: 'admin-node',
      webPassphrase: 'test-passphrase-1234',
    })
    const workerIdentity = generateDeviceIdentity('dev-worker')
    const { snapshot: workerSnapshot } = await adminWs.approveDevice({
      deviceId: workerIdentity.deviceId,
      signPubKey: workerIdentity.sign.pubKey,
      boxPubKey: workerIdentity.box.pubKey,
      role: 'member',
      label: 'worker-node',
    })
    WorkspaceRuntime.importSnapshot({
      root: rootWorker,
      identity: workerIdentity,
      snapshot: workerSnapshot,
    })
    await adminWs.putConfig('release.source', {
      enabled: true,
      repo: 'grassX1998/starhive',
      apiBaseUrl: ghServer.url,
      pollIntervalMs: 60_000,
      includePrerelease: false,
    })
    await adminWs.putConfig('release.auto_update', {
      gateway: false,
      devices: { 'dev-worker': true },
    })
    adminWs.close()

    const portMap = new Map<string, number>()
    let workerExitCode: number | null = null

    const workerBroker = new BrokerClient({
      credentials: { deviceId: 'dev-worker', deviceSecret: '', gatewayUrl: '' },
      gatewayUrl: '',
      tmuxSocket: `starhive-au-w-${Date.now()}`,
      root: rootWorker,
      hostname: 'worker-node',
      os: process.platform,
      arch: process.arch,
      version: '0.29.0',
      toolsDetector: async () => ({ codex: false }),
      tailnetDetector: async () => ({ ip: '127.0.0.1', name: 'worker-node' }),
      updaterTimeouts: { drainMs: 500, downloadMs: 5_000, flushMs: 5 },
      updaterExit: code => {
        workerExitCode = code
      },
      mesh: {
        zeroHub: true,
        peerEnabled: true,
        peerPort: 0,
        peerHosts: ['127.0.0.1'],
        webSupported: false,
        releaseAutoCheck: true,
        releaseInitialDelayMs: 30,
        workspaceAntiEntropyMs: 150,
        resolvePeerEndpoint: entry => {
          const p = portMap.get(entry.deviceId)
          return p !== undefined ? { host: '127.0.0.1', port: p } : null
        },
      },
    })
    cleanups.push(() => workerBroker.stop())

    const adminBroker = new BrokerClient({
      credentials: { deviceId: 'dev-admin', deviceSecret: '', gatewayUrl: '' },
      gatewayUrl: '',
      tmuxSocket: `starhive-au-a-${Date.now()}`,
      root: rootAdmin,
      hostname: 'admin-node',
      os: process.platform,
      arch: process.arch,
      version: '0.29.0',
      toolsDetector: async () => ({ codex: false }),
      tailnetDetector: async () => ({ ip: '127.0.0.1', name: 'admin-node' }),
      mesh: {
        zeroHub: true,
        peerEnabled: true,
        peerPort: 0,
        peerHosts: ['127.0.0.1'],
        webSupported: true,
        webEnabled: true,
        webBind: 'loopback',
        webPort: 0,
        webDir,
        releaseAutoCheck: true,
        releaseInitialDelayMs: 30,
        workspaceAntiEntropyMs: 150,
        resolvePeerEndpoint: entry => {
          const p = portMap.get(entry.deviceId)
          return p !== undefined ? { host: '127.0.0.1', port: p } : null
        },
      },
    })
    cleanups.push(() => adminBroker.stop())

    workerBroker.start()
    portMap.set('dev-worker', await workerBroker.startPeerServer())
    adminBroker.start()
    portMap.set('dev-admin', await adminBroker.startPeerServer())
    await adminBroker.activePeerPool!.ensureConnected('dev-worker', 5_000)

    // 无需任何手动点击：自动检查 + 自动更新应自动把 worker 节点升级至 0.32.0 并 exit(75)
    await waitFor(() => workerExitCode === 75, 10_000)
    expect(readlinkSync(join(rootWorker, 'current'))).toBe('releases/0.32.0')
  }, 20_000)

  it('defers startup self-update while update-txn.json is confirming and resumes after commit without skipping', async () => {
    const hostPlatform = normalizePlatform(process.platform, process.arch)!
    const root = mkdtempSync(join(tmpdir(), 'starhive-confirm-race-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    await addTrustKey(root, publicKey.export({ type: 'spki', format: 'pem' }).toString())
    mkdirSync(join(root, 'releases', '0.29.0'), { recursive: true })
    writeFileSync(join(root, 'releases', '0.29.0', 'main.mjs'), 'export {}\n')
    mkdirSync(join(root, 'releases', '0.30.0'), { recursive: true })
    writeFileSync(join(root, 'releases', '0.30.0', 'main.mjs'), 'export {}\n')
    symlinkSync('releases/0.30.0', join(root, 'current'))

    // 模拟 launcher 刚切到 0.30.0，事务仍在 confirming 尚未 commit
    writeTxn(root, {
      txnId: 'txn-confirming-030',
      from: 'releases/0.29.0',
      to: 'releases/0.30.0',
      phase: 'confirming',
      gen: 5,
      startedAt: '2026-12-09T00:00:00.000Z',
    })

    const rel = await createSignedBrokerRelease({
      version: '0.31.0',
      platform: hostPlatform,
      privateKey,
    })

    const server = await startServer((req, res) => {
      if (req.url?.startsWith('/repos/org/starhive/releases?')) {
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify([
            {
              tag_name: 'v0.31.0',
              name: 'v0.31.0',
              body: 'next version',
              html_url: 'https://github.com/org/starhive/releases/tag/v0.31.0',
              published_at: '2026-12-09T01:00:00Z',
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: `starhive-broker-0.31.0-${hostPlatform}.tgz`,
                  size: rel.tgzBuf.byteLength,
                  url: `${server.url}/dl/broker.tgz`,
                  browser_download_url: `${server.url}/dl/broker.tgz`,
                },
                {
                  name: `starhive-broker-0.31.0-${hostPlatform}.manifest.json`,
                  size: rel.manifestBytes.byteLength,
                  url: `${server.url}/dl/broker.manifest.json`,
                  browser_download_url: `${server.url}/dl/broker.manifest.json`,
                },
                {
                  name: `starhive-broker-0.31.0-${hostPlatform}.manifest.sig`,
                  size: rel.sigBase64.length,
                  url: `${server.url}/dl/broker.manifest.sig`,
                  browser_download_url: `${server.url}/dl/broker.manifest.sig`,
                },
              ],
            },
          ]),
        )
        return
      }
      if (req.url === '/dl/broker.tgz') return res.end(rel.tgzBuf)
      if (req.url === '/dl/broker.manifest.json') return res.end(rel.manifestBytes)
      if (req.url === '/dl/broker.manifest.sig') return res.end(rel.sigBase64)
      res.statusCode = 404
      res.end()
    })

    const svc = new BrokerDirectReleaseService({ root, logger: silentLogger })
    cleanups.push(() => svc.stop())
    await svc.updateSource({ repo: 'org/starhive', apiBaseUrl: server.url, enabled: true })
    await svc.setAutoUpdate('dev-confirm', true)
    await svc.sync()

    let exitCode: number | null = null
    const updater = createUpdater({
      root,
      gatewayUrl: '',
      credentials: { deviceId: 'dev-confirm', deviceSecret: 'sec' },
      platform: hostPlatform,
      send: {
        progress: body => svc.handleUpdateProgress('dev-confirm', body),
        failed: body => svc.handleUpdateFailed('dev-confirm', body),
      },
      exec: { activeCount: () => 0, killAll: () => {} },
      terminal: { closeAll: () => {} },
      timeouts: { flushMs: 1 },
      exit: code => {
        exitCode = code
      },
      logger: silentLogger,
    })

    const controller = new BrokerAutoUpdateController({
      selfDeviceId: 'dev-confirm',
      getSelfSummary: () => makeSummary({ deviceId: 'dev-confirm', version: '0.30.0' }),
      directReleases: svc,
      updater,
      confirmRetryDelayMs: 60,
      maxConfirmRetries: 5,
      logger: silentLogger,
    })
    cleanups.push(() => controller.close())

    await controller.evaluate('startup')
    // confirming 期间严禁覆写 update-txn.json，也不得将 0.31.0 记入跳过表
    expect(readTxn(root)?.txnId).toBe('txn-confirming-030')
    expect(readTxn(root)?.phase).toBe('confirming')
    expect(svc.isVersionSkipped('dev-confirm', '0.31.0')).toBe(false)
    expect(exitCode).toBeNull()

    // 模拟 launcher 收到 ready 后将事务落盘为 committed
    writeTxn(root, {
      txnId: 'txn-confirming-030',
      from: 'releases/0.29.0',
      to: 'releases/0.30.0',
      phase: 'committed',
      gen: 5,
      startedAt: '2026-12-09T00:00:00.000Z',
    })

    // 延迟重试自动接续完成 0.30.0 -> 0.31.0 升级
    await waitFor(() => exitCode === 75, 5_000)
    expect(readlinkSync(join(root, 'current'))).toBe('releases/0.31.0')
  })

  it('caps concurrent peer dispatches, staggers within a batch, and schedules next batch automatically', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-stagger-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const server = await startServer((req, res) => {
      if (req.url?.startsWith('/repos/org/starhive/releases?')) {
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify([
            {
              tag_name: 'v0.69.3',
              name: 'v0.69.3',
              body: '',
              html_url: 'https://github.com/org/starhive/releases/tag/v0.69.3',
              draft: false,
              prerelease: false,
              published_at: '2026-12-10T01:50:00Z',
              assets: [
                {
                  name: 'starhive-broker-0.69.3-linux-x64.tgz',
                  size: 1024,
                  browser_download_url: `${server.url}/assets/b.tgz`,
                  url: `${server.url}/api/b.tgz`,
                },
                {
                  name: 'starhive-broker-0.69.3-linux-x64.manifest.json',
                  size: 128,
                  browser_download_url: `${server.url}/assets/b.manifest.json`,
                  url: `${server.url}/api/b.manifest.json`,
                },
                {
                  name: 'starhive-broker-0.69.3-linux-x64.manifest.sig',
                  size: 64,
                  browser_download_url: `${server.url}/assets/b.manifest.sig`,
                  url: `${server.url}/api/b.manifest.sig`,
                },
              ],
            },
          ]),
        )
        return
      }
      res.statusCode = 404
      res.end()
    })

    const svc = new BrokerDirectReleaseService({ root, logger: silentLogger })
    cleanups.push(() => svc.stop())
    await svc.updateSource({ repo: 'org/starhive', apiBaseUrl: server.url, enabled: true })
    for (const id of ['peer-1', 'peer-2', 'peer-3']) {
      await svc.setAutoUpdate(id, true)
    }
    await svc.sync()

    const peerVersions: Record<string, string> = {
      'peer-1': '0.69.1',
      'peer-2': '0.69.1',
      'peer-3': '0.69.1',
    }
    const dispatched: Array<{ deviceId: string; at: number }> = []
    const controller = new BrokerAutoUpdateController({
      selfDeviceId: 'self-node',
      getSelfSummary: () => makeSummary({ deviceId: 'self-node', version: '0.69.3' }),
      directReleases: svc,
      updater: null,
      maxConcurrentDispatches: 2,
      staggerDelayMs: 40,
      batchRetryDelayMs: 40,
      getPeerTransport: () => ({
        listRemoteOnlineSummaries: () =>
          (['peer-1', 'peer-2', 'peer-3'] as const).map(id =>
            makeSummary({
              deviceId: id,
              hostname: id,
              os: 'linux',
              arch: 'x64',
              version: peerVersions[id]!,
            }),
          ),
        dispatchDirectUpdate: async deviceId => {
          dispatched.push({ deviceId, at: Date.now() })
        },
        notifyUpdateStatus: () => {},
      }),
      logger: silentLogger,
    })
    cleanups.push(() => controller.close())

    await controller.evaluate('release_synced')
    // 第一批最多派发 2 台，且第 2 台经过错峰延迟
    expect(dispatched.map(d => d.deviceId)).toEqual(['peer-1', 'peer-2'])
    expect(dispatched[1]!.at - dispatched[0]!.at).toBeGreaterThanOrEqual(25)

    // 模拟 peer-1 升级完成释放并发配额，后续批次应自动派发 peer-3
    peerVersions['peer-1'] = '0.69.3'
    svc.reconcileDeviceVersion('peer-1', '0.69.3')
    await waitFor(() => dispatched.length === 3, 2_000)
    expect(dispatched.map(d => d.deviceId)).toEqual(['peer-1', 'peer-2', 'peer-3'])
  })

  const makeReleasePayload = (version: string, platform = 'linux-x64') => [
    {
      tag_name: `v${version}`,
      name: `v${version}`,
      body: 'release',
      html_url: `https://github.com/org/starhive/releases/tag/v${version}`,
      published_at: '2026-12-17T06:00:00Z',
      draft: false,
      prerelease: false,
      assets: [
        {
          name: `starhive-broker-${version}-${platform}.tgz`,
          size: 1024,
          browser_download_url: `https://example.com/starhive-broker-${version}-${platform}.tgz`,
        },
        {
          name: `starhive-broker-${version}-${platform}.manifest.json`,
          size: 128,
          browser_download_url: `https://example.com/starhive-broker-${version}-${platform}.manifest.json`,
        },
        {
          name: `starhive-broker-${version}-${platform}.manifest.sig`,
          size: 96,
          browser_download_url: `https://example.com/starhive-broker-${version}-${platform}.manifest.sig`,
        },
      ],
    },
  ]

  it.each([
    { phase: 'downloading' as const, transient: true },
    { phase: 'verifying' as const, transient: false },
    { phase: 'draining' as const, transient: false },
    { phase: 'switching' as const, transient: false },
  ])(
    'separates transient ($phase -> backoff retry) vs deterministic failure (permanent skip)',
    async ({ phase, transient }) => {
      const root = mkdtempSync(join(tmpdir(), `starhive-auto-class-${phase}-`))
      cleanups.push(() => rmSync(root, { recursive: true, force: true }))
      let nowMs = Date.parse('2026-12-17T06:00:00.000Z')
      const svc = new BrokerDirectReleaseService({
        root,
        now: () => new Date(nowMs),
        fetchImpl: async () =>
          new Response(JSON.stringify(makeReleasePayload('0.135.0', 'linux-x64')), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      })
      await svc.sync()
      const rec = svc.recordUpdate({ target: 'dev-a', from: '0.134.0', to: '0.135.0' })
      svc.handleUpdateFailed('dev-a', { updateId: rec.updateId, phase, detail: `${phase} err` })

      if (transient) {
        expect(svc.isVersionSkipped('dev-a', '0.135.0')).toBe(false)
        expect(svc.isRetryCoolingDown('dev-a', '0.135.0')).toBe(true)
        // 退避期满后自动放行
        nowMs += TRANSIENT_RETRY_BACKOFF_MS[0]! + 1_000
        expect(svc.isRetryCoolingDown('dev-a', '0.135.0')).toBe(false)
      } else {
        expect(svc.isVersionSkipped('dev-a', '0.135.0')).toBe(true)
        expect(svc.isRetryCoolingDown('dev-a', '0.135.0')).toBe(false)
      }
    },
  )

  it('backs off transient downloading/timeout failures across 2m->10m->30m->2h->6h without permanent skip and escalates prolonged CONFLICT to warn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-auto-backoff-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    let nowMs = Date.parse('2026-12-17T07:00:00.000Z')

    // 1. 验证 AutoUpdateGuardStore 指数退避序列与持久化，绝不写入 skipped
    const guard = new AutoUpdateGuardStore({ root, now: () => new Date(nowMs) })
    const expectedDelays = [...TRANSIENT_RETRY_BACKOFF_MS, TRANSIENT_RETRY_COOLDOWN_MS]
    for (let i = 0; i < expectedDelays.length; i += 1) {
      const entry = guard.recordTransientFailure('dev-g', '0.135.0', 'failed:downloading')
      expect(entry?.attempts).toBe(i + 1)
      expect(Date.parse(entry!.nextRetryAt) - nowMs).toBe(expectedDelays[i])
      expect(guard.isVersionSkipped('dev-g', '0.135.0')).toBe(false)
      expect(guard.isRetryCoolingDown('dev-g', '0.135.0')).toBe(true)
      nowMs += expectedDelays[i]! + 1_000
      expect(guard.isRetryCoolingDown('dev-g', '0.135.0')).toBe(false)
    }
    // 发现更高版本时立即放行；达到目标版本后自动清理重试记录
    guard.recordTransientFailure('dev-g', '0.135.0', 'timeout')
    expect(guard.isRetryCoolingDown('dev-g', '0.136.0')).toBe(false)
    guard.clearIfReached('dev-g', '0.135.0')
    expect(guard.getRetryEntry('dev-g')).toBeUndefined()

    // 2. 验证 reapStaleUpdates 超时走瞬态退避，且持续 CONFLICT 超过阈值后升级为 warn 日志
    const svc = new BrokerDirectReleaseService({
      root,
      now: () => new Date(nowMs),
      fetchImpl: async () =>
        new Response(JSON.stringify(makeReleasePayload('0.135.0', 'linux-x64')), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    })
    await svc.sync()
    await svc.setAutoUpdate('dev-stuck', true)

    const staleRec = svc.recordUpdate({ target: 'dev-timeout', from: '0.134.0', to: '0.135.0' })
    expect(staleRec.status).toBe('running')
    nowMs += 11 * 60_000
    expect(svc.reapStaleUpdates()).toHaveLength(1)
    expect(svc.isVersionSkipped('dev-timeout', '0.135.0')).toBe(false)
    expect(svc.isRetryCoolingDown('dev-timeout', '0.135.0')).toBe(true)

    const warnLogs: string[] = []
    const infoLogs: string[] = []
    const ctrl = new BrokerAutoUpdateController({
      selfDeviceId: 'dev-admin',
      getSelfSummary: () => makeSummary({ deviceId: 'dev-admin', version: '0.135.0' }),
      directReleases: svc,
      updater: null,
      now: () => new Date(nowMs),
      conflictCooldownMs: 30_000,
      conflictWarnAfterMs: 10 * 60_000,
      getPeerTransport: () => ({
        listRemoteOnlineSummaries: () => [
          makeSummary({ deviceId: 'dev-stuck', os: 'linux', arch: 'x64', version: '0.134.0' }),
        ],
        dispatchDirectUpdate: async () => {
          throw new UpdateInProgressError('old-txn')
        },
        notifyUpdateStatus: () => {},
      }),
      logger: {
        debug: () => {},
        info: msg => infoLogs.push(msg),
        warn: msg => warnLogs.push(msg),
        error: () => {},
      },
    })
    cleanups.push(() => ctrl.close())

    await ctrl.evaluate('conflict-1')
    expect(infoLogs.some(m => m.includes('already updating'))).toBe(true)
    expect(warnLogs.some(m => m.includes('stuck in CONFLICT'))).toBe(false)

    nowMs += 11 * 60_000
    await ctrl.evaluate('conflict-2')
    expect(warnLogs.some(m => m.includes('stuck in CONFLICT'))).toBe(true)
  })

  it('远端派发连续 3 次 BROKER_DISCONNECTED 走指数退避、第 2 次起静默降噪并在第 3 次熔断跳过版本', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-dispatch-circuit-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    let nowMs = Date.parse('2026-12-28T08:00:00.000Z')
    const svc = new BrokerDirectReleaseService({
      root,
      now: () => new Date(nowMs),
      logger: silentLogger,
      fetchImpl: async () =>
        new Response(
          JSON.stringify([
            {
              tag_name: 'v0.136.0',
              name: 'v0.136.0',
              body: 'release',
              html_url: 'https://github.com/org/starhive/releases/tag/v0.136.0',
              published_at: '2026-12-28T07:00:00Z',
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: 'starhive-broker-0.136.0-linux-x64.tgz',
                  size: 1024,
                  url: 'https://example.invalid/a1',
                  browser_download_url: 'https://example.invalid/d1',
                },
                {
                  name: 'starhive-broker-0.136.0-linux-x64.manifest.json',
                  size: 128,
                  url: 'https://example.invalid/a2',
                  browser_download_url: 'https://example.invalid/d2',
                },
                {
                  name: 'starhive-broker-0.136.0-linux-x64.manifest.sig',
                  size: 64,
                  url: 'https://example.invalid/a3',
                  browser_download_url: 'https://example.invalid/d3',
                },
              ],
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    })
    cleanups.push(() => svc.stop())
    await svc.updateSource({ repo: 'org/starhive', enabled: true })
    await svc.sync()
    await svc.setAutoUpdate('dev-flaky', true)

    let dispatchCount = 0
    const notifiedStatuses: string[] = []
    const ctrl = new BrokerAutoUpdateController({
      selfDeviceId: 'dev-admin',
      getSelfSummary: () => makeSummary({ deviceId: 'dev-admin', version: '0.136.0' }),
      directReleases: svc,
      updater: null,
      now: () => new Date(nowMs),
      disconnectCooldownMs: 10_000,
      getPeerTransport: () => ({
        listRemoteOnlineSummaries: () => [
          makeSummary({ deviceId: 'dev-flaky', os: 'linux', arch: 'x64', version: '0.135.0' }),
        ],
        dispatchDirectUpdate: async () => {
          dispatchCount += 1
          const err = new Error('peer disconnected') as Error & { code: string }
          err.code = 'BROKER_DISCONNECTED'
          throw err
        },
        notifyUpdateStatus: record => {
          notifiedStatuses.push(record.status)
        },
      }),
      logger: silentLogger,
    })
    cleanups.push(() => ctrl.close())

    // 第 1 次断连：广播 1 次 failed，写入 2m 指数退避，不熔断
    await ctrl.evaluate('attempt-1')
    expect(dispatchCount).toBe(1)
    expect(notifiedStatuses.filter(s => s === 'failed')).toHaveLength(1)
    expect(svc.isRetryCoolingDown('dev-flaky', '0.136.0')).toBe(true)
    expect(svc.isVersionSkipped('dev-flaky', '0.136.0')).toBe(false)

    // 2m 内重试被退避抑制
    nowMs += 60_000
    await ctrl.evaluate('within-backoff-1')
    expect(dispatchCount).toBe(1)

    // 第 2 次断连（+2m）：进入 10m 退避，静默 discardUpdate 不广播 failed Toast
    nowMs += TRANSIENT_RETRY_BACKOFF_MS[0]!
    await ctrl.evaluate('attempt-2')
    expect(dispatchCount).toBe(2)
    expect(notifiedStatuses.filter(s => s === 'failed')).toHaveLength(1)
    expect(svc.isRetryCoolingDown('dev-flaky', '0.136.0')).toBe(true)
    expect(svc.isVersionSkipped('dev-flaky', '0.136.0')).toBe(false)

    // 第 3 次断连（+10m）：触发 1A 熔断写入 skipped，且仍不广播重复 failed Toast
    nowMs += TRANSIENT_RETRY_BACKOFF_MS[1]! + 1_000
    await ctrl.evaluate('attempt-3')
    expect(dispatchCount).toBe(3)
    expect(notifiedStatuses.filter(s => s === 'failed')).toHaveLength(1)
    expect(svc.isVersionSkipped('dev-flaky', '0.136.0')).toBe(true)

    const guard = new AutoUpdateGuardStore({ root, now: () => new Date(nowMs) })
    expect(guard.getSkippedEntry('dev-flaky')?.reason).toBe('dispatch:BROKER_DISCONNECTED:circuit_open')

    // 熔断后即使过了很久也不再自动派发该版本
    nowMs += 60 * 60_000
    await ctrl.evaluate('after-circuit-open')
    expect(dispatchCount).toBe(3)
  })

  it('DirectUpdateTracker 超过 MAX_TRACKED_UPDATES 上限时淘汰最早的终态记录并保留运行中记录', () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-tracker-cap-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const guard = new AutoUpdateGuardStore({ root })
    const tracker = new DirectUpdateTracker({ guard })

    const active = tracker.recordUpdate({
      target: 'dev-active',
      from: '0.1.0',
      to: '0.2.0',
      status: 'running',
    })
    const firstFailed = tracker.recordUpdate({
      target: 'dev-old',
      from: '0.1.0',
      to: '0.2.0',
      status: 'failed',
    })
    for (let i = 0; i < MAX_TRACKED_UPDATES + 10; i += 1) {
      tracker.recordUpdate({
        target: `dev-${i}`,
        from: '0.1.0',
        to: '0.2.0',
        status: 'failed',
      })
    }

    const all = tracker.listUpdates()
    expect(all).toHaveLength(MAX_TRACKED_UPDATES)
    expect(all.some(u => u.updateId === active.updateId)).toBe(true)
    expect(all.some(u => u.updateId === firstFailed.updateId)).toBe(false)
  })
})

describe('PR1 monotonic guard, persistent cooldown/circuit, cache view protection & rolling compat', () => {
  it('isNewerVersion delegates to strict SemVer 2.0.0 with prerelease support and fail-closed invalid handling', () => {
    expect(isNewerVersion('1.0.0', '1.0.0-rc.1')).toBe(true)
    expect(isNewerVersion('1.0.0-beta.11', '1.0.0-beta.2')).toBe(true)
    expect(isNewerVersion('1.0.0-alpha', '1.0.0')).toBe(false)
    expect(isNewerVersion('1.0.0+build.9', '1.0.0+build.1')).toBe(false)
    expect(isNewerVersion('zzzz-invalid', '1.0.0')).toBe(false)
    expect(isNewerVersion('v2', 'v1')).toBe(false)
  })

  it('persists 60s switch cooldown, 30m loop (A->B->A) and 5-switch circuit breaker across store instances', () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-switch-circuit-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    let nowMs = Date.parse('2026-12-30T01:00:00.000Z')

    const s1 = new AutoUpdateGuardStore({ root, now: () => new Date(nowMs) })
    expect(s1.checkSwitchGuard('1.0.0', '1.1.0').allowed).toBe(true)
    expect(s1.recordSwitch('1.0.0', '1.1.0').circuitOpened).toBe(false)

    // 60s 内重启新实例仍受冷却拦截
    nowMs += 30_000
    const s2 = new AutoUpdateGuardStore({ root, now: () => new Date(nowMs) })
    expect(s2.checkSwitchGuard('1.1.0', '1.2.0')).toMatchObject({
      allowed: false,
      reason: 'UPDATE_COOLDOWN_ACTIVE',
    })

    // 超过 60s 后正常单调升级放行；尝试 A->B->A 回环立即触发 30m 熔断并持久化
    nowMs += DEFAULT_SWITCH_COOLDOWN_MS
    expect(s2.checkSwitchGuard('1.1.0', '1.2.0').allowed).toBe(true)
    expect(s2.checkSwitchGuard('1.1.0', '1.0.0')).toMatchObject({
      allowed: false,
      reason: 'UPDATE_CIRCUIT_OPEN',
    })

    const s3 = new AutoUpdateGuardStore({ root, now: () => new Date(nowMs + 1_000) })
    expect(s3.checkSwitchGuard('1.1.0', '1.2.0')).toMatchObject({
      allowed: false,
      reason: 'UPDATE_CIRCUIT_OPEN',
    })

    // 显式重置后测试 30m 累计 5 次切换触发熔断
    s3.resetSwitchCircuit()
    expect(s3.getSwitchHistory()).toEqual([])
    for (let i = 0; i < MAX_SWITCHES_PER_WINDOW; i += 1) {
      nowMs += DEFAULT_SWITCH_COOLDOWN_MS + 1_000
      const r = s3.recordSwitch(`1.${i}.0`, `1.${i + 1}.0`)
      expect(r.circuitOpened).toBe(i === MAX_SWITCHES_PER_WINDOW - 1)
    }
    nowMs += DEFAULT_SWITCH_COOLDOWN_MS + 1_000
    expect(s3.checkSwitchGuard('1.5.0', '1.6.0')).toMatchObject({
      allowed: false,
      reason: 'UPDATE_CIRCUIT_OPEN',
    })

    // 30m 熔断到期后自动恢复
    nowMs += SWITCH_CIRCUIT_OPEN_MS + 1_000
    expect(s3.checkSwitchGuard('1.5.0', '1.6.0').allowed).toBe(true)
  })

  it('breaks 15m fresh-cache delay when selfVersion exceeds cached max version and defers stale-cache peer dispatch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-stale-self-cache-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const hostPlatform = normalizePlatform(process.platform, process.arch)!
    const nowMs = Date.parse('2026-12-30T02:00:00.000Z')

    mkdirSync(join(root, 'state'), { recursive: true })
    writeFileSync(
      join(root, 'state', 'github-releases.json'),
      JSON.stringify({
        etag: '"etag-old-145"',
        lastSyncedAt: new Date(nowMs - 30_000).toISOString(),
        releases: [
          {
            tagName: 'v0.145.0',
            version: '0.145.0',
            name: 'v0.145.0',
            body: '',
            htmlUrl: 'https://github.com/org/starhive/releases/tag/v0.145.0',
            publishedAt: '2026-12-30T01:00:00Z',
            prerelease: false,
            assets: [
              {
                kind: 'broker',
                platform: hostPlatform,
                version: '0.145.0',
                sizeBytes: 100,
                tgzUrl: 'https://example.invalid/145.tgz',
                tgzApiUrl: 'https://example.invalid/145.tgz',
                manifestUrl: 'https://example.invalid/145.json',
                manifestApiUrl: 'https://example.invalid/145.json',
                sigUrl: 'https://example.invalid/145.sig',
                sigApiUrl: 'https://example.invalid/145.sig',
              },
            ],
          },
        ],
      }),
    )

    let syncHits = 0
    const svc = new BrokerDirectReleaseService({
      root,
      initialDelayMs: 15,
      selfVersion: '0.146.0',
      now: () => new Date(nowMs),
      fetchImpl: async () => {
        syncHits += 1
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
      logger: silentLogger,
    })
    cleanups.push(() => svc.stop())
    await svc.updateSource({ repo: 'org/starhive', pollIntervalMs: 900_000, enabled: true })
    await svc.setAutoUpdate('dev-peer', true)

    // 1. 缓存仅覆盖 0.145.0 而本机已 0.146.0：阻止将旧版 0.145.0 反推给远端 peer
    const dispatched: Array<{ deviceId: string; body: Record<string, unknown> }> = []
    const ctrl = new BrokerAutoUpdateController({
      selfDeviceId: 'dev-self',
      getSelfSummary: () => makeSummary({ deviceId: 'dev-self', version: '0.146.0' }),
      directReleases: svc,
      updater: null,
      now: () => new Date(nowMs),
      getPeerTransport: () => ({
        listRemoteOnlineSummaries: () => [makeSummary({ deviceId: 'dev-peer', version: '0.144.0' })],
        dispatchDirectUpdate: async (deviceId, body) => {
          dispatched.push({ deviceId, body: body as Record<string, unknown> })
        },
        notifyUpdateStatus: () => {},
      }),
      logger: silentLogger,
    })
    cleanups.push(() => ctrl.close())
    await ctrl.evaluate('stale-cache-check')
    expect(dispatched).toHaveLength(0)

    // 2. 启动轮询时打破 15m 缓存新鲜度延迟，立即主动同步
    svc.start()
    await waitFor(() => syncHits >= 1, 2_000)
    expect(syncHits).toBeGreaterThanOrEqual(1)
  })

  it('enforces 60s post-dispatch peer cooldown, handles guard rejections cleanly, and omits compat fields on regular dispatch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-post-cooldown-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const hostPlatform = normalizePlatform(process.platform, process.arch)!
    let nowMs = Date.parse('2026-12-30T03:00:00.000Z')

    const svc = new BrokerDirectReleaseService({
      root,
      now: () => new Date(nowMs),
      fetchImpl: async () =>
        new Response(
          JSON.stringify([
            {
              tag_name: 'v0.146.0',
              name: 'v0.146.0',
              body: '',
              html_url: 'https://github.com/org/starhive/releases/tag/v0.146.0',
              published_at: '2026-12-30T02:00:00Z',
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: `starhive-broker-0.146.0-${hostPlatform}.tgz`,
                  size: 100,
                  browser_download_url: 'https://example.invalid/146.tgz',
                },
                {
                  name: `starhive-broker-0.146.0-${hostPlatform}.manifest.json`,
                  size: 100,
                  browser_download_url: 'https://example.invalid/146.json',
                },
                {
                  name: `starhive-broker-0.146.0-${hostPlatform}.manifest.sig`,
                  size: 100,
                  browser_download_url: 'https://example.invalid/146.sig',
                },
              ],
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      logger: silentLogger,
    })
    cleanups.push(() => svc.stop())
    await svc.sync()
    await svc.setAutoUpdate('peer-ok', true)
    await svc.setAutoUpdate('peer-guard', true)

    const sentPayloads: Array<{ deviceId: string; body: Record<string, unknown> }> = []
    const refreshedPeers: string[] = []
    let guardErrorMsg = `${UPDATE_GUARD_REASON_PREFIXES.DOWNGRADE_REJECTED}: already newer`

    const ctrl = new BrokerAutoUpdateController({
      selfDeviceId: 'dev-admin',
      getSelfSummary: () => makeSummary({ deviceId: 'dev-admin', version: '0.146.0' }),
      directReleases: svc,
      updater: null,
      now: () => new Date(nowMs),
      postDispatchCooldownMs: 60_000,
      conflictCooldownMs: 30_000,
      staggerDelayMs: 0,
      getPeerTransport: () => ({
        listRemoteOnlineSummaries: () => [
          makeSummary({ deviceId: 'peer-ok', version: '0.145.0' }),
          makeSummary({ deviceId: 'peer-guard', version: '0.145.0' }),
        ],
        dispatchDirectUpdate: async (deviceId, body) => {
          sentPayloads.push({ deviceId, body: body as Record<string, unknown> })
          if (deviceId === 'peer-guard') {
            const err = new Error(guardErrorMsg) as Error & { code: string }
            err.code = 'BAD_REQUEST'
            throw err
          }
        },
        notifyUpdateStatus: () => {},
        refreshPeerInfo: deviceId => {
          refreshedPeers.push(deviceId)
        },
      }),
      logger: silentLogger,
    })
    cleanups.push(() => ctrl.close())

    await ctrl.evaluate('first')

    // 常规自动更新绝不携带 allowDowngrade / expectedFromVersion（兼容旧版 .strict() 节点）
    const okPayload = sentPayloads.find(p => p.deviceId === 'peer-ok')!
    expect('allowDowngrade' in okPayload.body).toBe(false)
    expect('expectedFromVersion' in okPayload.body).toBe(false)

    // 远端返回守卫拒绝时静默丢弃、不写永久 skipped、触发 refreshPeerInfo 并进入冷却
    expect(svc.listUpdates({ target: 'peer-guard' })).toHaveLength(0)
    expect(svc.isVersionSkipped('peer-guard', '0.146.0')).toBe(false)
    expect(refreshedPeers).toEqual(['peer-guard'])

    // 即使 peer-ok 活跃记录被清空，60s 成功派发冷却内仍不再重复派发
    const rec = svc.listUpdates({ target: 'peer-ok' })[0]!
    svc.discardUpdate(rec.updateId)
    nowMs += 20_000
    await ctrl.evaluate('within-post-dispatch-cooldown')
    expect(sentPayloads.filter(p => p.deviceId === 'peer-ok')).toHaveLength(1)

    // 超过 60s 冷却后可再次派发
    nowMs += 45_000
    guardErrorMsg = `${UPDATE_GUARD_REASON_PREFIXES.CIRCUIT_OPEN}: circuit open`
    await ctrl.evaluate('after-cooldown')
    expect(sentPayloads.filter(p => p.deviceId === 'peer-ok')).toHaveLength(2)
    expect(svc.isVersionSkipped('peer-guard', '0.146.0')).toBe(false)
  })

  it('zeroHubWebController.createDirectUpdate blocks downgrade/same-version by default and only forwards allowDowngrade:true when explicit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-zh-ctrl-guard-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const hostPlatform = normalizePlatform(process.platform, process.arch)!
    const { runtime: ws } = WorkspaceRuntime.initRoot({
      root,
      deviceId: 'dev-root',
      label: 'root-node',
      webPassphrase: 'test-passphrase-1234',
    })
    cleanups.push(() => ws.close())

    const svc = new BrokerDirectReleaseService({
      root,
      workspace: ws,
      fetchImpl: async () =>
        new Response(
          JSON.stringify(
            ['0.144.0', '0.145.0', '0.146.0'].map(ver => ({
              tag_name: `v${ver}`,
              name: `v${ver}`,
              body: '',
              html_url: `https://github.com/org/starhive/releases/tag/v${ver}`,
              published_at: '2026-12-30T02:00:00Z',
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: `starhive-broker-${ver}-${hostPlatform}.tgz`,
                  size: 100,
                  browser_download_url: `https://example.invalid/${ver}.tgz`,
                },
                {
                  name: `starhive-broker-${ver}-${hostPlatform}.manifest.json`,
                  size: 100,
                  browser_download_url: `https://example.invalid/${ver}.json`,
                },
                {
                  name: `starhive-broker-${ver}-${hostPlatform}.manifest.sig`,
                  size: 100,
                  browser_download_url: `https://example.invalid/${ver}.sig`,
                },
              ],
            })),
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      logger: silentLogger,
    })
    cleanups.push(() => svc.stop())
    await svc.sync()

    const rpcPayloads: Array<Record<string, unknown>> = []
    const routerStub = {
      selfDeviceId: 'dev-root',
      getSummary: (id: string) =>
        id === 'dev-root' ? makeSummary({ deviceId: 'dev-root', version: '0.145.0' }) : undefined,
      listSummaries: () => [makeSummary({ deviceId: 'dev-root', version: '0.145.0' })],
      hasCap: () => false,
      request: async (_id: string, _op: string, body: Record<string, unknown>) => {
        rpcPayloads.push(body)
        return {}
      },
    }
    const ctrl = createZeroHubWebController({
      workspace: ws,
      agentConfig: null,
      directReleases: svc,
      router: routerStub as never,
      uiHub: {
        deviceStatus: () => {},
        updateStatus: () => {},
        agentConfigChanged: () => {},
      } as never,
      logger: silentLogger,
    })

    // 默认拒绝降级（0.145.0 -> 0.144.0）
    await expect(ctrl.createDirectUpdate!('dev-root', '0.144.0')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining(UPDATE_GUARD_REASON_PREFIXES.DOWNGRADE_REJECTED),
    })

    // 默认拒绝同版本（0.145.0 -> 0.145.0）
    await expect(ctrl.createDirectUpdate!('dev-root', '0.145.0')).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining(UPDATE_GUARD_REASON_PREFIXES.ALREADY_AT_VERSION),
    })

    // 常规手动升级不携带 allowDowngrade / expectedFromVersion
    await ctrl.createDirectUpdate!('dev-root', '0.146.0')
    expect('allowDowngrade' in rpcPayloads[0]!).toBe(false)
    expect('expectedFromVersion' in rpcPayloads[0]!).toBe(false)

    // 显式 allowDowngrade: true 放行回滚、重置跳过与熔断记录并透传 allowDowngrade: true
    svc.markVersionSkipped('dev-root', '0.144.0', 'failed')
    svc.recordSwitch('0.144.0', '0.145.0')
    svc.recordSwitch('0.145.0', '0.144.0')
    expect(svc.getCircuitOpenUntil()).toBeDefined()

    await ctrl.createDirectUpdate!('dev-root', '0.144.0', { allowDowngrade: true })
    expect(rpcPayloads[1]?.allowDowngrade).toBe(true)
    expect('expectedFromVersion' in rpcPayloads[1]!).toBe(false)
    expect(svc.getCircuitOpenUntil()).toBeUndefined()
    expect(svc.isVersionSkipped('dev-root', '0.144.0')).toBe(false)
  })
})
