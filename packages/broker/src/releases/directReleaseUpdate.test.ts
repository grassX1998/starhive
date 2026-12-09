import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BROKER_FEATURES,
  PROTOCOL_VERSION,
  normalizePlatform,
  type BrokerEvtBody,
} from '@starhive/protocol'
import { packTarGz, sha256Hex } from '@starhive/release'
import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger } from '../log.js'
import { DeviceRuntime } from '../mesh/peerSession.js'
import { DEFAULT_TIMEOUTS } from '../rpc/clientTypes.js'
import { addTrustKey } from '../trust.js'
import { createUpdater } from '../updater.js'
import { BrokerDirectReleaseService } from './directReleaseService.js'
import { fetchBrokerReleaseHttp } from './httpClient.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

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

describe('Zero-Hub direct release download, proxy & status feedback', () => {
  it('downloads private GitHub Release assets via Asset API with Bearer token and strips Authorization on cross-origin redirect', async () => {
    const hostPlatform = normalizePlatform(process.platform, process.arch)!
    const root = mkdtempSync(join(tmpdir(), 'starhive-direct-private-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    // 准备签名三件套与当前 release 目录
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    await addTrustKey(root, pubPem)
    mkdirSync(join(root, 'releases', '0.22.0'), { recursive: true })
    writeFileSync(join(root, 'releases', '0.22.0', 'main.mjs'), 'export {}\n')
    symlinkSync('releases/0.22.0', join(root, 'current'))

    const stage = mkdtempSync(join(tmpdir(), 'starhive-direct-stage-'))
    cleanups.push(() => rmSync(stage, { recursive: true, force: true }))
    writeFileSync(join(stage, 'main.mjs'), 'export const version = "0.24.1"\n')
    const tgzBuf = await packTarGz({ srcDir: stage })

    const manifestObj = {
      name: 'starhive-broker',
      version: '0.24.1',
      protocol: { min: 1, max: PROTOCOL_VERSION },
      sha256: sha256Hex(tgzBuf),
      node: process.version,
      platform: hostPlatform,
    }
    const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2), 'utf8')
    const sigBase64 = sign(null, manifestBytes, privateKey).toString('base64')

    const token = 'ghp_test_private_release_token_12345'
    let cdnSawAuthHeader = false
    const cdnServer = await startServer((req, res) => {
      if (req.headers.authorization !== undefined) {
        cdnSawAuthHeader = true
        res.statusCode = 400
        res.end('must not forward Authorization to CDN origin')
        return
      }
      if (req.url === '/cdn/broker.tgz') return res.end(tgzBuf)
      if (req.url === '/cdn/broker.manifest.json') return res.end(manifestBytes)
      if (req.url === '/cdn/broker.manifest.sig') return res.end(sigBase64)
      res.statusCode = 404
      res.end('not found')
    })

    let apiAssetRequests = 0
    const apiServer = await startServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.statusCode = 404
        res.end('private repo requires token')
        return
      }
      if (req.url?.startsWith('/repos/org/starhive/releases?')) {
        res.setHeader('content-type', 'application/json')
        res.setHeader('etag', '"etag-private-1"')
        res.end(
          JSON.stringify([
            {
              tag_name: 'v0.24.1',
              name: 'v0.24.1',
              body: 'private release',
              html_url: 'https://github.com/org/starhive/releases/tag/v0.24.1',
              published_at: '2026-12-01T00:00:00Z',
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: `starhive-broker-0.24.1-${hostPlatform}.tgz`,
                  size: tgzBuf.byteLength,
                  url: `${apiServer.url}/repos/org/starhive/releases/assets/101`,
                  browser_download_url: `${apiServer.url}/browser-404/broker.tgz`,
                },
                {
                  name: `starhive-broker-0.24.1-${hostPlatform}.manifest.json`,
                  size: manifestBytes.byteLength,
                  url: `${apiServer.url}/repos/org/starhive/releases/assets/102`,
                  browser_download_url: `${apiServer.url}/browser-404/broker.manifest.json`,
                },
                {
                  name: `starhive-broker-0.24.1-${hostPlatform}.manifest.sig`,
                  size: sigBase64.length,
                  url: `${apiServer.url}/repos/org/starhive/releases/assets/103`,
                  browser_download_url: `${apiServer.url}/browser-404/broker.manifest.sig`,
                },
              ],
            },
          ]),
        )
        return
      }
      // GitHub Asset API 要求 Accept: application/octet-stream 才会返回 302 重定向到 CDN
      if (req.url?.startsWith('/repos/org/starhive/releases/assets/')) {
        if (req.headers.accept !== 'application/octet-stream') {
          res.statusCode = 406
          res.end('missing Accept: application/octet-stream')
          return
        }
        apiAssetRequests += 1
        const map: Record<string, string> = {
          '/repos/org/starhive/releases/assets/101': `${cdnServer.url}/cdn/broker.tgz`,
          '/repos/org/starhive/releases/assets/102': `${cdnServer.url}/cdn/broker.manifest.json`,
          '/repos/org/starhive/releases/assets/103': `${cdnServer.url}/cdn/broker.manifest.sig`,
        }
        const loc = map[req.url]
        if (loc !== undefined) {
          res.statusCode = 302
          res.setHeader('location', loc)
          res.end()
          return
        }
      }
      res.statusCode = 404
      res.end('not found')
    })

    const svc = new BrokerDirectReleaseService({ root, logger: silentLogger })
    await svc.updateSource({
      repo: 'org/starhive',
      apiBaseUrl: apiServer.url,
      token,
    })

    const synced = await svc.sync()
    expect(synced.state.lastError).toBeUndefined()
    expect(synced.importedCount).toBe(1)

    const resolved = svc.resolveBrokerDirectUpdate('0.24.1', process.platform, process.arch)
    expect(resolved).toBeDefined()
    expect(resolved?.tgzUrl).toBe(`${apiServer.url}/repos/org/starhive/releases/assets/101`)
    expect(resolved?.manifestUrl).toBe(`${apiServer.url}/repos/org/starhive/releases/assets/102`)
    expect(resolved?.sigUrl).toBe(`${apiServer.url}/repos/org/starhive/releases/assets/103`)

    // 真实启动 updater.startDirect 走 fetchBrokerReleaseHttp 完成下载与切换
    const phases: string[] = []
    const failures: BrokerEvtBody<'update.failed'>[] = []
    let exitCode: number | null = null
    const exited = new Promise<number>(resolve => {
      const updater = createUpdater({
        root,
        gatewayUrl: '',
        credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
        platform: hostPlatform,
        getDirectReleaseToken: () => svc.getDirectToken(),
        getDirectReleaseApiBaseUrl: () => svc.getDirectApiBaseUrl(),
        allowInsecureLoopbackDirectToken: true,
        send: {
          progress: b => phases.push(b.phase),
          failed: b => {
            failures.push(b)
            resolve(-1)
          },
        },
        exec: { activeCount: () => 0, killAll: () => {} },
        terminal: { closeAll: () => {} },
        timeouts: { flushMs: 1 },
        exit: code => {
          exitCode = code
          resolve(code)
        },
        logger: silentLogger,
      })

      updater.startDirect({
        updateId: 'upd-private-1',
        ...resolved!,
      })
    })

    expect(await exited).toBe(75)
    expect(exitCode).toBe(75)
    expect(failures).toEqual([])
    expect(phases).toEqual(['downloading', 'verifying', 'draining', 'switching'])
    expect(apiAssetRequests).toBe(3)
    expect(cdnSawAuthHeader).toBe(false)
  })

  it('uses explicit proxyUrl when reachable and falls back to direct when proxy is unreachable', async () => {
    let originHits = 0
    const origin = await startServer((req, res) => {
      originHits += 1
      res.statusCode = 200
      res.end(`ok:${req.url}`)
    })

    // 1. 可达 HTTP 代理
    let proxyHits = 0
    const proxy = await startServer((req, res) => {
      proxyHits += 1
      res.statusCode = 200
      res.end(`via-proxy:${req.url}`)
    })

    const viaProxy = await fetchBrokerReleaseHttp({
      url: `${origin.url}/asset.tgz`,
      proxyUrl: proxy.url,
      timeoutMs: 3_000,
    })
    expect(viaProxy.status).toBe(200)
    expect(viaProxy.body.toString('utf8')).toContain('via-proxy:')
    expect(proxyHits).toBe(1)
    expect(originHits).toBe(0)

    // 2. 代理端口关闭（模拟不在代理 ACL 内的其他节点）：自动降级直连 origin
    const deadProxyPort = proxy.port
    await proxy.close()
    const fallback = await fetchBrokerReleaseHttp({
      url: `${origin.url}/asset.tgz`,
      proxyUrl: `http://127.0.0.1:${deadProxyPort}`,
      proxyEnv: {},
      timeoutMs: 3_000,
    })
    expect(fallback.status).toBe(200)
    expect(fallback.body.toString('utf8')).toBe('ok:/asset.tgz')
    expect(originHits).toBe(1)
  })

  it('propagates update.progress & update.failed via DeviceRuntime and reconciles succeeded / rolled_back / stale', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-direct-feedback-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(join(root, 'releases', '0.22.0'), { recursive: true })
    writeFileSync(join(root, 'releases', '0.22.0', 'main.mjs'), 'export {}\n')
    symlinkSync('releases/0.22.0', join(root, 'current'))

    let nowMs = Date.parse('2026-12-01T06:00:00.000Z')
    const svc = new BrokerDirectReleaseService({
      root,
      now: () => new Date(nowMs),
      logger: silentLogger,
    })

    // 1. 构造 404 下载端点，验证 updater -> DeviceRuntime.fanoutUpdateFailed -> svc.handleUpdateFailed 全链不卡死
    const notFoundServer = await startServer((_req, res) => {
      res.statusCode = 404
      res.end('not found')
    })

    const receivedProgress: BrokerEvtBody<'update.progress'>[] = []
    const receivedFailed: BrokerEvtBody<'update.failed'>[] = []
    let onFailedResolve: (() => void) | undefined
    const failedDone = new Promise<void>(resolve => {
      onFailedResolve = resolve
    })

    let runtimeRef: DeviceRuntime | null = null
    const updater = createUpdater({
      root,
      gatewayUrl: '',
      credentials: { deviceId: 'dev-1', deviceSecret: 'sec-1' },
      send: {
        progress: body => {
          runtimeRef?.fanoutUpdateProgress(body)
        },
        failed: body => {
          runtimeRef?.fanoutUpdateFailed(body)
        },
      },
      exec: { activeCount: () => 0, killAll: () => {} },
      terminal: { closeAll: () => {} },
      logger: silentLogger,
    })

    const runtime = new DeviceRuntime({
      deviceId: 'dev-1',
      home: root,
      toolsEnv: {},
      timeouts: DEFAULT_TIMEOUTS,
      logger: silentLogger,
      chatSupported: false,
      tmux: {} as never,
      git: {} as never,
      chat: null,
      scm: null,
      taskMonitor: null,
      engines: null,
      systemEngines: null,
      agentConfig: null,
      updater,
      projects: null,
      localUsage: null,
    })
    runtimeRef = runtime

    const session = runtime.createSession({
      peerDeviceId: 'dev-admin',
      negotiated: BROKER_FEATURES,
      sink: {
        sendEvent: (op, body) => {
          if (op === 'update.progress') {
            const p = body as BrokerEvtBody<'update.progress'>
            receivedProgress.push(p)
            svc.handleUpdateProgress('dev-1', p)
          } else if (op === 'update.failed') {
            const f = body as BrokerEvtBody<'update.failed'>
            receivedFailed.push(f)
            svc.handleUpdateFailed('dev-1', f)
            onFailedResolve?.()
          }
          return true
        },
        sendBinary: () => {},
        bufferedAmount: () => 0,
      },
    })
    cleanups.push(() => session.close())

    const rec404 = svc.recordUpdate({ target: 'dev-1', from: '0.22.0', to: '0.24.1' })
    expect(rec404.status).toBe('running')

    updater.startDirect({
      updateId: rec404.updateId,
      version: '0.24.1',
      tgzUrl: `${notFoundServer.url}/missing.tgz`,
      manifestUrl: `${notFoundServer.url}/missing.manifest.json`,
      sigUrl: `${notFoundServer.url}/missing.manifest.sig`,
    })

    await failedDone
    expect(receivedProgress.some(p => p.phase === 'downloading')).toBe(true)
    expect(receivedFailed).toHaveLength(1)
    const afterFail = svc.listUpdates({ target: 'dev-1' })[0]
    expect(afterFail?.status).toBe('failed')
    expect(afterFail?.detail).toContain('HTTP 404')
    expect(afterFail?.finishedAt).toBeDefined()

    // 2. 重连上报新版本自动结算为 succeeded
    const recOk = svc.recordUpdate({ target: 'dev-2', from: '0.22.0', to: '0.24.1' })
    svc.handleUpdateProgress('dev-2', { updateId: recOk.updateId, phase: 'switching' })
    const settledOk = svc.reconcileDeviceVersion('dev-2', '0.24.1')
    expect(settledOk).toHaveLength(1)
    expect(settledOk[0]?.status).toBe('succeeded')

    // 3. switching 后重启仍为旧版本自动结算为 rolled_back
    const recRb = svc.recordUpdate({ target: 'dev-3', from: '0.22.0', to: '0.24.1' })
    svc.handleUpdateProgress('dev-3', { updateId: recRb.updateId, phase: 'switching' })
    const settledRb = svc.reconcileDeviceVersion('dev-3', '0.22.0')
    expect(settledRb).toHaveLength(1)
    expect(settledRb[0]?.status).toBe('rolled_back')

    // 4. 超过阈值无进展的僵尸 running 自动回收为 failed
    const recStale = svc.recordUpdate({ target: 'dev-4', from: '0.22.0', to: '0.24.1' })
    nowMs += 11 * 60_000
    const listed = svc.listUpdates({ target: 'dev-4' })
    expect(listed[0]?.updateId).toBe(recStale.updateId)
    expect(listed[0]?.status).toBe('failed')
    expect(listed[0]?.detail).toContain('超时')

    // 5. 超时标为 failed 后，设备重连上报目标版本（或更高版本）自动对账为 succeeded 并清除残留 detail
    const reconciledAfterTimeout = svc.reconcileDeviceVersion('dev-4', '0.24.1')
    expect(reconciledAfterTimeout).toHaveLength(1)
    expect(reconciledAfterTimeout[0]?.status).toBe('succeeded')
    expect(reconciledAfterTimeout[0]?.detail).toBeUndefined()

    const recHigher = svc.recordUpdate({
      target: 'dev-5',
      from: '0.54.0',
      to: '0.54.1',
      status: 'failed',
      detail: '网络超时',
    })
    const reconciledHigher = svc.reconcileDeviceVersion('dev-5', '0.54.2')
    expect(reconciledHigher).toHaveLength(1)
    expect(reconciledHigher[0]?.updateId).toBe(recHigher.updateId)
    expect(reconciledHigher[0]?.status).toBe('succeeded')
    expect(reconciledHigher[0]?.detail).toBeUndefined()

    // 6. 同版本重装失败时，上报原版本不误清失败态
    svc.recordUpdate({
      target: 'dev-6',
      from: '0.54.1',
      to: '0.54.1',
      status: 'failed',
      detail: '校验失败',
    })
    expect(svc.reconcileDeviceVersion('dev-6', '0.54.1')).toHaveLength(0)
    expect(svc.listUpdates({ target: 'dev-6' })[0]?.status).toBe('failed')
  })

  it('M7: checkNow handles mixed 4-platform GitHub Release assets (.dmg/.exe/.apk/latest*.yml/win32-x64) with zero interference', async () => {
    const hostPlatform = normalizePlatform(process.platform, process.arch)!
    const mixedServer = await startServer((req, res) => {
      if (req.url?.startsWith('/repos/org/starhive/releases?')) {
        res.setHeader('content-type', 'application/json')
        const names = [
          `starhive-broker-0.27.0-${hostPlatform}.tgz`,
          `starhive-broker-0.27.0-${hostPlatform}.manifest.json`,
          `starhive-broker-0.27.0-${hostPlatform}.manifest.sig`,
          'starhive-broker-0.27.0-win32-x64.tgz',
          'starhive-broker-0.27.0-win32-x64.manifest.json',
          'starhive-broker-0.27.0-win32-x64.manifest.sig',
          'starhive-launcher-0.27.0-any.tgz',
          'starhive-launcher-0.27.0-any.manifest.json',
          'starhive-launcher-0.27.0-any.manifest.sig',
          // Desktop & Android client assets in the same unified GitHub Release
          'Starhive-0.27.0-mac-arm64.dmg',
          'Starhive-0.27.0-mac-arm64.zip',
          'Starhive-0.27.0-mac-x64.dmg',
          'Starhive-Setup-0.27.0-win-x64.exe',
          'Starhive-Setup-0.27.0-win-x64.exe.blockmap',
          'latest.yml',
          'latest.yml.sig',
          'latest-mac.yml',
          'latest-mac.yml.sig',
          'Starhive-0.27.0-android-arm64.apk',
          'Starhive-0.27.0-android-arm64.apk.sha256',
          'release-signing.pub.pem',
        ]
        res.end(
          JSON.stringify([
            {
              tag_name: 'v0.27.0',
              name: 'v0.27.0',
              body: 'Unified multi-platform release',
              html_url: 'https://github.com/org/starhive/releases/tag/v0.27.0',
              published_at: '2026-12-02T00:00:00Z',
              draft: false,
              prerelease: false,
              assets: names.map((name, idx) => ({
                name,
                size: 1024 + idx,
                url: `${mixedServer.url}/assets/${idx}`,
                browser_download_url: `${mixedServer.url}/dl/${name}`,
              })),
            },
          ]),
        )
        return
      }
      res.statusCode = 404
      res.end()
    })

    const root = mkdtempSync(join(tmpdir(), 'starhive-direct-mixed-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const svc = new BrokerDirectReleaseService({ root, logger: silentLogger })
    await svc.updateSource({
      repo: 'org/starhive',
      apiBaseUrl: mixedServer.url,
    })

    const synced = await svc.sync()
    expect(synced.state.lastError).toBeUndefined()
    // 3 valid node triplets imported (broker:host, broker:win32-x64, launcher:any); all .dmg/.exe/.apk/latest*.yml ignored
    expect(synced.importedCount).toBe(3)

    const found = svc.resolveBrokerDirectUpdate('0.27.0', process.platform, process.arch)
    expect(found).toBeDefined()
    expect(found?.tgzUrl).toContain(`starhive-broker-0.27.0-${hostPlatform}.tgz`)

    const winFound = svc.resolveBrokerDirectUpdate('0.27.0', 'win32', 'x64')
    expect(winFound).toBeDefined()
    expect(winFound?.tgzUrl).toContain('starhive-broker-0.27.0-win32-x64.tgz')
  })
})
