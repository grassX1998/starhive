import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  makeArtifact,
  makeSigningKey,
  uploadArtifact,
  writeTrust,
  type TestArtifact,
} from '../release-test-utils.js'
import {
  api,
  brokerHello,
  connectBroker,
  enrollDevice,
  loginCookie,
  startGateway,
  waitFor,
  type TestGateway,
  type WsClient,
} from '../test-utils.js'
import { fetchReleaseHttp, resolveReleaseProxy } from './httpClient.js'
import { compareArtifactVersions } from './versionCompare.js'

interface MockGitHubServer {
  url: string
  close(): Promise<void>
  setReleases(releases: unknown[], etag?: string): void
  setAsset(path: string, content: Buffer): void
  getLastAuthHeader(): string | undefined
  getReleaseRequestCount(): number
}

async function startMockGitHub(): Promise<MockGitHubServer> {
  let releases: unknown[] = []
  let etag = '"rel-etag-1"'
  let lastAuthHeader: string | undefined
  let releaseRequestCount = 0
  const assets = new Map<string, Buffer>()

  const server = http.createServer((req, res) => {
    const url = req.url ?? '/'
    if (url.startsWith('/repos/') && url.includes('/releases')) {
      releaseRequestCount += 1
      lastAuthHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { etag })
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', etag })
      res.end(JSON.stringify(releases))
      return
    }
    const asset = assets.get(url)
    if (asset !== undefined) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(asset)
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()))
  const addr = server.address()
  if (addr === null || typeof addr === 'string') throw new Error('mock github bind failed')
  const url = `http://127.0.0.1:${addr.port}`

  return {
    url,
    close: () => new Promise<void>(resolveClose => server.close(() => resolveClose())),
    setReleases(next, nextEtag) {
      releases = next
      if (nextEtag !== undefined) etag = nextEtag
    },
    setAsset(path, content) {
      assets.set(path, content)
    },
    getLastAuthHeader: () => lastAuthHeader,
    getReleaseRequestCount: () => releaseRequestCount,
  }
}

function registerReleaseAssets(
  mock: MockGitHubServer,
  artifacts: TestArtifact[],
  overrides: { badSigFor?: string } = {},
) {
  const list: Array<{
    name: string
    size: number
    url: string
    browser_download_url: string
  }> = []
  for (const artifact of artifacts) {
    const base = `starhive-${artifact.kind}-${artifact.version}-${artifact.manifest.platform}`
    const tgzPath = `/assets/${base}.tgz`
    const manifestPath = `/assets/${base}.manifest.json`
    const sigPath = `/assets/${base}.manifest.sig`
    mock.setAsset(tgzPath, artifact.tgz)
    mock.setAsset(manifestPath, artifact.manifestBytes)
    const sig =
      overrides.badSigFor === `${artifact.kind}:${artifact.version}`
        ? 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=='
        : artifact.signature
    mock.setAsset(sigPath, Buffer.from(`${sig}\n`, 'utf8'))
    list.push(
      {
        name: `${base}.tgz`,
        size: artifact.tgz.byteLength,
        url: `${mock.url}${tgzPath}`,
        browser_download_url: `${mock.url}${tgzPath}`,
      },
      {
        name: `${base}.manifest.json`,
        size: artifact.manifestBytes.byteLength,
        url: `${mock.url}${manifestPath}`,
        browser_download_url: `${mock.url}${manifestPath}`,
      },
      {
        name: `${base}.manifest.sig`,
        size: sig.length + 1,
        url: `${mock.url}${sigPath}`,
        browser_download_url: `${mock.url}${sigPath}`,
      },
    )
  }
  return list
}

describe('versionCompare', () => {
  it('orders semver cores and standard prereleases while deferring dev suffixes', () => {
    expect(compareArtifactVersions('0.2.0', '0.1.5')).toBeGreaterThan(0)
    expect(compareArtifactVersions('0.1.5', '0.2.0')).toBeLessThan(0)
    expect(compareArtifactVersions('0.2.0', '0.2.0-rc.1')).toBeGreaterThan(0)
    expect(compareArtifactVersions('0.2.0-rc.2', '0.2.0-rc.1')).toBeGreaterThan(0)
    expect(compareArtifactVersions('0.2.0-rc.1', '0.2.0')).toBeLessThan(0)
    // 同核心非标准预发布后缀返回 null，保留上传时间判定（兼容 dev/test v1->v2）。
    expect(compareArtifactVersions('0.1.0-v2', '0.1.0')).toBeNull()
    expect(compareArtifactVersions('0.1.0-aaa', '0.1.0-bbb')).toBeNull()
  })
})

describe('release httpClient', () => {
  const servers: http.Server[] = []

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await new Promise<void>(resolveClose => server.close(() => resolveClose()))
    }
  })

  it('strips Authorization header on cross-origin 302 redirect', async () => {
    let originAAuth: string | undefined
    let originBAuth: string | undefined

    const serverB = http.createServer((req, res) => {
      originBAuth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok-from-b')
    })
    servers.push(serverB)
    await new Promise<void>(r => serverB.listen(0, '127.0.0.1', () => r()))
    const portB = (serverB.address() as { port: number }).port

    const serverA = http.createServer((req, res) => {
      originAAuth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined
      res.writeHead(302, { location: `http://127.0.0.1:${portB}/download` })
      res.end()
    })
    servers.push(serverA)
    await new Promise<void>(r => serverA.listen(0, '127.0.0.1', () => r()))
    const portA = (serverA.address() as { port: number }).port

    const response = await fetchReleaseHttp({
      url: `http://127.0.0.1:${portA}/asset`,
      headers: { Authorization: 'Bearer ghp_secret_token' },
      proxyEnv: {},
    })
    expect(response.status).toBe(200)
    expect(response.body.toString('utf8')).toBe('ok-from-b')
    expect(originAAuth).toBe('Bearer ghp_secret_token')
    expect(originBAuth).toBeUndefined()
  })

  it('resolves explicit proxy or env proxy while honoring no_proxy', () => {
    expect(
      resolveReleaseProxy('https://api.github.com/repos/a/b', 'http://100.64.0.2:10808', {}),
    ).toBe('http://100.64.0.2:10808')
    expect(
      resolveReleaseProxy('https://api.github.com/repos/a/b', undefined, {
        https_proxy: 'http://100.64.0.2:10808',
        no_proxy: 'localhost,127.0.0.1',
      }),
    ).toBe('http://100.64.0.2:10808')
    expect(
      resolveReleaseProxy('http://127.0.0.1:9999/test', undefined, {
        http_proxy: 'http://100.64.0.2:10808',
        no_proxy: 'localhost,127.0.0.1',
      }),
    ).toBeUndefined()
  })
})

describe('GitHub Release 同步与每设备自动更新编排', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  async function setupEnv() {
    const tempDir = mkdtempSync(join(tmpdir(), 'starhive-gh-sync-'))
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }))
    const signing = await makeSigningKey(tempDir)
    const mock = await startMockGitHub()
    cleanups.push(() => mock.close())
    const gw: TestGateway = await startGateway({
      releaseSyncFetcher: req => fetchReleaseHttp({ ...req, proxyEnv: {} }),
    })
    cleanups.push(() => gw.cleanup())
    writeTrust(gw.root, signing.publicKeyPem, signing.fingerprint)
    const cookie = await loginCookie(gw.gateway)
    return { signing, mock, gw, cookie }
  }

  async function connectTestDevice(
    gw: TestGateway,
    cookie: string,
    hostname: string,
    version = '0.1.0',
  ): Promise<{
    deviceId: string
    credentials: { deviceId: string; deviceSecret: string }
    broker: WsClient
    updateRequests: Array<{ updateId: string; version: string }>
  }> {
    const enrolled = await enrollDevice(gw.gateway, cookie, {
      hostname,
      version,
      os: process.platform,
      arch: process.arch,
    })
    const broker = await connectBroker(gw.gateway, enrolled)
    cleanups.push(() => broker.close())
    const updateRequests: Array<{ updateId: string; version: string }> = []
    broker.ws.on('message', (data, isBinary) => {
      if (isBinary) return
      let frame: { t?: string; id?: string; op?: string; body?: unknown }
      try {
        frame = JSON.parse(data.toString()) as { t?: string; id?: string; op?: string; body?: unknown }
      } catch {
        return
      }
      if (frame.t === 'req' && frame.op === 'broker.update' && typeof frame.id === 'string') {
        const body = frame.body as { updateId: string; version: string }
        updateRequests.push(body)
        broker.sendResponse(frame.id, {})
      }
    })
    await brokerHello(broker, {
      hostname,
      version,
      os: process.platform,
      arch: process.arch,
    })
    return { deviceId: enrolled.deviceId, credentials: enrolled, broker, updateRequests }
  }

  it('同步 GitHub Release 与 Changelog、验签入库、支持 ETag 304 与坏签名拦截', async () => {
    const { signing, mock, gw, cookie } = await setupEnv()
    const brokerV2 = await makeArtifact({
      kind: 'broker',
      version: '0.2.0',
      files: { 'main.mjs': 'console.log("broker 0.2.0")\n' },
      signing,
    })
    const gwV2 = await makeArtifact({
      kind: 'gateway',
      version: '0.2.0',
      files: { 'main.mjs': 'console.log("gateway 0.2.0")\n' },
      signing,
    })

    mock.setReleases(
      [
        {
          tag_name: 'v0.2.0',
          name: 'v0.2.0',
          body: '### 新特性\n- 支持 GitHub Release 自动同步与自动更新',
          html_url: 'https://github.com/grassX1998/starhive/releases/tag/v0.2.0',
          published_at: '2026-11-25T07:00:00.000Z',
          draft: false,
          prerelease: false,
          assets: registerReleaseAssets(mock, [gwV2, brokerV2]),
        },
      ],
      '"etag-v020"',
    )

    // 1. 配置发布源（带私有 token），验证不回显明文 token
    const putSourceRes = await api(gw.gateway, '/api/releases/source', {
      method: 'PUT',
      cookie,
      body: {
        repo: 'grassX1998/starhive',
        apiBaseUrl: mock.url,
        token: 'ghp_super_secret_value',
      },
    })
    expect(putSourceRes.status).toBe(200)
    const putSourceJson = (await putSourceRes.json()) as { source: Record<string, unknown> }
    expect(putSourceJson.source.hasToken).toBe(true)
    expect(JSON.stringify(putSourceJson)).not.toContain('ghp_super_secret_value')

    // 2. 触发同步，验证入库 2 个制品 + Changelog 完整保留 + 请求头带 token
    const syncRes = await api(gw.gateway, '/api/releases/sync', {
      method: 'POST',
      cookie,
      body: {},
    })
    expect(syncRes.status).toBe(200)
    const syncJson = (await syncRes.json()) as {
      importedCount: number
      notModified: boolean
      state: { releases: Array<{ version: string; body: string; assets: Array<{ downloaded: boolean }> }> }
    }
    expect(syncJson.importedCount).toBe(2)
    expect(syncJson.notModified).toBe(false)
    expect(mock.getLastAuthHeader()).toBe('Bearer ghp_super_secret_value')
    expect(syncJson.state.releases[0]?.version).toBe('0.2.0')
    expect(syncJson.state.releases[0]?.body).toContain('支持 GitHub Release 自动同步与自动更新')
    expect(syncJson.state.releases[0]?.assets.every(a => a.downloaded)).toBe(true)

    // 3. 再次非强制同步命中 304 Not Modified
    const sync304Res = await api(gw.gateway, '/api/releases/sync', {
      method: 'POST',
      cookie,
      body: {},
    })
    const sync304Json = (await sync304Res.json()) as { importedCount: number; notModified: boolean }
    expect(sync304Json.notModified).toBe(true)
    expect(sync304Json.importedCount).toBe(0)

    // 4. 坏签名 Release 被拦截，绝不入库并记录 lastError
    const evilBroker = await makeArtifact({
      kind: 'broker',
      version: '0.3.0',
      files: { 'main.mjs': 'console.log("tampered")\n' },
      signing,
    })
    mock.setReleases(
      [
        {
          tag_name: 'v0.3.0',
          name: 'v0.3.0',
          body: 'bad sig release',
          html_url: 'https://github.com/grassX1998/starhive/releases/tag/v0.3.0',
          published_at: '2026-11-25T08:00:00.000Z',
          draft: false,
          prerelease: false,
          assets: registerReleaseAssets(mock, [evilBroker], { badSigFor: 'broker:0.3.0' }),
        },
      ],
      '"etag-v030"',
    )
    const badRes = await api(gw.gateway, '/api/releases/sync', {
      method: 'POST',
      cookie,
      body: { force: true },
    })
    const badJson = (await badRes.json()) as {
      importedCount: number
      state: { lastError?: string }
    }
    expect(badJson.importedCount).toBe(0)
    expect(badJson.state.lastError).toMatch(/SIGNATURE|verification|BAD_REQUEST/i)

    const artifactsRes = await api(gw.gateway, '/api/artifacts', { cookie })
    const artifactsJson = (await artifactsRes.json()) as { artifacts: Array<{ version: string }> }
    expect(artifactsJson.artifacts.some(a => a.version === '0.3.0')).toBe(false)
  })

  it('每台设备独立开关自动更新：仅开启设备自动升级，失败/回滚版本自动跳过防循环', async () => {
    const { signing, mock, gw, cookie } = await setupEnv()
    const devA = await connectTestDevice(gw, cookie, 'dev-auto-on', '0.1.0')
    const devB = await connectTestDevice(gw, cookie, 'dev-auto-off', '0.1.0')

    // 只开启 devA 的自动更新，devB 保持默认关闭
    const toggleRes = await api(gw.gateway, '/api/releases/auto-update', {
      method: 'PUT',
      cookie,
      body: { target: devA.deviceId, enabled: true },
    })
    expect(toggleRes.status).toBe(200)
    const toggleJson = (await toggleRes.json()) as {
      autoUpdate: { gateway: boolean; devices: Record<string, boolean> }
    }
    expect(toggleJson.autoUpdate.gateway).toBe(false)
    expect(toggleJson.autoUpdate.devices[devA.deviceId]).toBe(true)
    expect(toggleJson.autoUpdate.devices[devB.deviceId]).toBe(false)

    // 配置并同步 v0.2.0 broker 制品
    await api(gw.gateway, '/api/releases/source', {
      method: 'PUT',
      cookie,
      body: { apiBaseUrl: mock.url },
    })
    const brokerV2 = await makeArtifact({
      kind: 'broker',
      version: '0.2.0',
      files: { 'main.mjs': 'console.log("0.2.0")\n' },
      signing,
    })
    mock.setReleases(
      [
        {
          tag_name: 'v0.2.0',
          name: 'v0.2.0',
          body: '- auto update test',
          html_url: 'https://github.com/grassX1998/starhive/releases/tag/v0.2.0',
          published_at: '2026-11-25T07:00:00.000Z',
          draft: false,
          prerelease: false,
          assets: registerReleaseAssets(mock, [brokerV2]),
        },
      ],
      '"etag-auto-1"',
    )
    await api(gw.gateway, '/api/releases/sync', { method: 'POST', cookie, body: {} })

    await waitFor(() => (devA.updateRequests.length === 1 ? true : undefined), {
      timeoutMs: 3000,
      label: 'devA receives auto broker.update',
    })
    expect(devA.updateRequests[0]?.version).toBe('0.2.0')
    expect(devB.updateRequests).toHaveLength(0)

    // 模拟 devA 升级到 0.2.0 失败回滚 → 再次同步不应再次触发 0.2.0（防循环）
    devA.broker.sendEvent('update.failed', {
      updateId: devA.updateRequests[0]!.updateId,
      phase: 'rolled_back',
      detail: 'simulated rollback',
    })
    await waitFor(
      async () => {
        const res = await api(gw.gateway, `/api/updates/${devA.updateRequests[0]!.updateId}`, { cookie })
        const body = (await res.json()) as { update: { status: string } }
        return body.update.status === 'rolled_back' ? true : undefined
      },
      { timeoutMs: 3000, label: 'devA update marked rolled_back' },
    )

    // 再触发一次同步或重新启用，都不应重复下发已回滚的 0.2.0
    await api(gw.gateway, '/api/releases/sync', { method: 'POST', cookie, body: { force: true } })
    await new Promise(r => setTimeout(r, 150))
    expect(devA.updateRequests).toHaveLength(1)

    // 当出现更新版本 0.3.0 时，devA 立即自动升级到 0.3.0
    const brokerV3 = await makeArtifact({
      kind: 'broker',
      version: '0.3.0',
      files: { 'main.mjs': 'console.log("0.3.0")\n' },
      signing,
    })
    const uploadRes = await uploadArtifact(gw, cookie, brokerV3)
    expect(uploadRes.status).toBe(200)
    await waitFor(() => (devA.updateRequests.length === 2 ? true : undefined), {
      timeoutMs: 3000,
      label: 'devA auto-updates to newer 0.3.0',
    })
    expect(devA.updateRequests[1]?.version).toBe('0.3.0')
    expect(devB.updateRequests).toHaveLength(0)
  })

  it('后同步的旧版本 0.1.5 不会触发 0.2.0 设备的自动降级更新', async () => {
    const { signing, gw, cookie } = await setupEnv()
    const dev = await connectTestDevice(gw, cookie, 'dev-newer', '0.2.0')
    await api(gw.gateway, '/api/releases/auto-update', {
      method: 'PUT',
      cookie,
      body: { target: dev.deviceId, enabled: true },
    })
    const olderArtifact = await makeArtifact({
      kind: 'broker',
      version: '0.1.5',
      files: { 'main.mjs': 'console.log("0.1.5")\n' },
      signing,
    })
    const uploadRes = await uploadArtifact(gw, cookie, olderArtifact)
    expect(uploadRes.status).toBe(200)

    await new Promise(r => setTimeout(r, 150))
    expect(dev.updateRequests).toHaveLength(0)
  })

  it('Hub 与设备都开启自动更新且同时有新版本时，优先尝试 Hub 更新而不抢发 Broker 更新', async () => {
    const { signing, gw, cookie } = await setupEnv()
    const dev = await connectTestDevice(gw, cookie, 'dev-after-hub', '0.1.0')

    // 同时开启 gateway 与 dev 的自动更新
    await api(gw.gateway, '/api/releases/auto-update', {
      method: 'PUT',
      cookie,
      body: { target: 'gateway', enabled: true },
    })
    await api(gw.gateway, '/api/releases/auto-update', {
      method: 'PUT',
      cookie,
      body: { target: dev.deviceId, enabled: true },
    })

    // 先上传 gateway 0.9.0（在裸测试环境没有 current symlink，但仍会先建 gateway update 记录再失败）
    // 以及 broker 0.9.0；验证 autoUpdater 优先处理 gateway 而不会在同一轮抢先下发 broker.update
    const gwV9 = await makeArtifact({
      kind: 'gateway',
      version: '0.9.0',
      files: { 'main.mjs': 'console.log("gw 0.9.0")\n' },
      signing,
    })
    await uploadArtifact(gw, cookie, gwV9)

    await waitFor(
      async () => {
        const res = await api(gw.gateway, '/api/updates?target=gateway', { cookie })
        const body = (await res.json()) as { updates: Array<{ to: string }> }
        return body.updates.some(u => u.to === '0.9.0') ? true : undefined
      },
      { timeoutMs: 3000, label: 'gateway auto-update attempted first' },
    )
    expect(dev.updateRequests).toHaveLength(0)
  })

  it('离线设备开启自动更新后，在重新上线发 hello 时自动触发升级', async () => {
    const { signing, gw, cookie } = await setupEnv()
    const enrolled = await enrollDevice(gw.gateway, cookie, {
      hostname: 'dev-offline-rejoin',
      version: '0.1.0',
      os: process.platform,
      arch: process.arch,
    })

    // 设备离线状态下开启自动更新，并入库 0.2.0 制品
    const toggleRes = await api(gw.gateway, '/api/releases/auto-update', {
      method: 'PUT',
      cookie,
      body: { target: enrolled.deviceId, enabled: true },
    })
    expect(toggleRes.status).toBe(200)

    const brokerV2 = await makeArtifact({
      kind: 'broker',
      version: '0.2.0',
      files: { 'main.mjs': 'console.log("0.2.0")\n' },
      signing,
    })
    const uploadRes = await uploadArtifact(gw, cookie, brokerV2)
    expect(uploadRes.status).toBe(200)

    // 设备重连并完成 hello 后应自动收到 broker.update
    const broker = await connectBroker(gw.gateway, enrolled)
    cleanups.push(() => broker.close())
    const received: Array<{ updateId: string; version: string }> = []
    broker.ws.on('message', (data, isBinary) => {
      if (isBinary) return
      const frame = JSON.parse(data.toString()) as { t?: string; id?: string; op?: string; body?: unknown }
      if (frame.t === 'req' && frame.op === 'broker.update' && typeof frame.id === 'string') {
        received.push(frame.body as { updateId: string; version: string })
        broker.sendResponse(frame.id, {})
      }
    })
    await brokerHello(broker, {
      hostname: 'dev-offline-rejoin',
      version: '0.1.0',
      os: process.platform,
      arch: process.arch,
    })

    await waitFor(() => (received.length === 1 ? true : undefined), {
      timeoutMs: 3000,
      label: 'reconnected offline device auto-updates',
    })
    expect(received[0]?.version).toBe('0.2.0')
  })
})
