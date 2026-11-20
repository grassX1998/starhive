import './ensure-build.js'

import { existsSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  makeArtifact,
  makeMaliciousArtifact,
  makeSigningKey,
  uploadArtifact,
  writeTrust,
  type SigningMaterial,
} from './release-test-utils.js'
import {
  api,
  brokerHello,
  connectBroker,
  connectUi,
  enrollDevice,
  fetchDevices,
  loginCookie,
  startGateway,
  waitFor,
  type DeviceCredentials,
  type TestGateway,
} from './test-utils.js'

const SIGNING_DIR = mkdtempSync(join(tmpdir(), 'starhive-gw-signing-'))
let signing: SigningMaterial

beforeAll(async () => {
  signing = await makeSigningKey(SIGNING_DIR)
})

interface Harness {
  test: TestGateway
  cookie: string
  device: DeviceCredentials
}

async function setup(): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'starhive-gw-rel-'))
  writeTrust(root, signing.publicKeyPem, signing.fingerprint)
  const test = await startGateway({
    root,
    updateTimeouts: { offlineUnknownMs: 400, selfCheckTimeoutMs: 5000 },
  })
  const cookie = await loginCookie(test.gateway)
  const device = await enrollDevice(test.gateway, cookie)
  return { test, cookie, device }
}

async function postUpdate(
  harness: Harness,
  body: { target: string; version: string },
): Promise<Response> {
  return api(harness.test.gateway, '/api/updates', {
    method: 'POST',
    cookie: harness.cookie,
    body,
  })
}

async function getUpdate(harness: Harness, updateId: string): Promise<any> {
  const response = await api(harness.test.gateway, `/api/updates/${updateId}`, {
    cookie: harness.cookie,
  })
  expect(response.status).toBe(200)
  return ((await response.json()) as { update: any }).update
}

function brokerFiles(): Record<string, string> {
  return { 'main.mjs': '// fake broker\n' }
}

describe('artifact repository', () => {
  it('accepts a signed artifact, lists it, and serves it to an enrolled device', async () => {
    const harness = await setup()
    try {
      const artifact = await makeArtifact({
        kind: 'broker',
        version: '1.0.0-artifact',
        files: brokerFiles(),
        signing,
      })
      const uploaded = await uploadArtifact(harness.test, harness.cookie, artifact)
      expect(uploaded.status).toBe(200)
      const body = (await uploaded.json()) as { artifact: any }
      expect(body.artifact).toMatchObject({
        name: '@starhive/broker',
        kind: 'broker',
        version: artifact.version,
        protocol: { min: 1, max: 1 },
        sha256: artifact.sha256,
        signerFingerprint: signing.fingerprint,
      })

      const list = await api(harness.test.gateway, '/api/artifacts', { cookie: harness.cookie })
      expect(list.status).toBe(200)
      const listed = (await list.json()) as { artifacts: any[] }
      expect(listed.artifacts.map(item => item.version)).toContain(artifact.version)

      // 未鉴权、错误 Bearer 都被拒。
      const anonymous = await fetch(
        `${harness.test.gateway.url}/api/artifacts/broker/${artifact.version}`,
      )
      expect(anonymous.status).toBe(401)
      const wrong = await fetch(
        `${harness.test.gateway.url}/api/artifacts/broker/${artifact.version}`,
        { headers: { authorization: `Bearer ${harness.device.deviceId}.wrong` } },
      )
      expect(wrong.status).toBe(401)

      const authorization = `Bearer ${harness.device.deviceId}.${harness.device.deviceSecret}`
      const download = await fetch(
        `${harness.test.gateway.url}/api/artifacts/broker/${artifact.version}`,
        { headers: { authorization } },
      )
      expect(download.status).toBe(200)
      expect(Buffer.from(await download.arrayBuffer())).toEqual(artifact.tgz)

      const manifest = await fetch(
        `${harness.test.gateway.url}/api/artifacts/broker/${artifact.version}/manifest`,
        { headers: { authorization } },
      )
      expect(manifest.status).toBe(200)
      expect(Buffer.from(await manifest.arrayBuffer())).toEqual(artifact.manifestBytes)

      const signature = await fetch(
        `${harness.test.gateway.url}/api/artifacts/broker/${artifact.version}/signature`,
        { headers: { authorization } },
      )
      expect(signature.status).toBe(200)
      expect((await signature.text()).trim()).toBe(artifact.signature)
    } finally {
      await harness.test.cleanup()
    }
  }, 20000)

  it('lists gateway, broker, runtime and launcher through the protocol DTO', async () => {
    const harness = await setup()
    try {
      const artifacts = [
        await makeArtifact({
          kind: 'gateway',
          version: '1.0.0-gw',
          files: { 'main.mjs': '// gateway\n' },
          signing,
        }),
        await makeArtifact({
          kind: 'broker',
          version: '1.0.0-broker',
          files: brokerFiles(),
          signing,
        }),
        await makeArtifact({
          kind: 'runtime',
          version: 'node-v22.22.0-linux-x64',
          files: { node: '// node\n' },
          signing,
        }),
        await makeArtifact({
          kind: 'launcher',
          version: '1.0.0-launcher',
          files: { 'launcher.mjs': '// launcher\n' },
          signing,
        }),
      ]
      for (const artifact of artifacts) {
        const uploaded = await uploadArtifact(harness.test, harness.cookie, artifact)
        expect(uploaded.status).toBe(200)
        const body = (await uploaded.json()) as { artifact: { kind: string } }
        expect(body.artifact.kind).toBe(artifact.kind)
      }

      const list = await api(harness.test.gateway, '/api/artifacts', { cookie: harness.cookie })
      expect(list.status).toBe(200)
      const listed = (await list.json()) as { artifacts: Array<{ kind: string }> }
      expect(listed.artifacts.map(item => item.kind).sort()).toEqual([
        'broker',
        'gateway',
        'launcher',
        'runtime',
      ])
    } finally {
      await harness.test.cleanup()
    }
  }, 20000)

  it('rejects a bad signature without leaving stored artifacts', async () => {
    const harness = await setup()
    try {
      const artifact = await makeArtifact({
        kind: 'gateway',
        version: '1.0.0-badsig',
        files: { 'main.mjs': '// x\n' },
        signing,
      })
      const tampered = `${artifact.signature.slice(0, -4)}AAAA`
      const response = await uploadArtifact(harness.test, harness.cookie, artifact, {
        signature: tampered,
      })
      expect(response.status).toBe(400)
      const list = await api(harness.test.gateway, '/api/artifacts', { cookie: harness.cookie })
      expect(((await list.json()) as { artifacts: unknown[] }).artifacts).toEqual([])
    } finally {
      await harness.test.cleanup()
    }
  }, 20000)

  it('rejects a tgz whose sha256 does not match the manifest', async () => {
    const harness = await setup()
    try {
      const artifact = await makeArtifact({
        kind: 'gateway',
        version: '1.0.0-baddigest',
        files: { 'main.mjs': '// x\n' },
        signing,
      })
      const modified = Buffer.concat([artifact.tgz, Buffer.from([0])])
      const response = await uploadArtifact(harness.test, harness.cookie, artifact, {
        tgz: modified,
      })
      expect(response.status).toBe(400)
      const list = await api(harness.test.gateway, '/api/artifacts', { cookie: harness.cookie })
      expect(((await list.json()) as { artifacts: unknown[] }).artifacts).toEqual([])
    } finally {
      await harness.test.cleanup()
    }
  }, 20000)

  it('rejects tar traversal and symlink entries with no residue', async () => {
    const harness = await setup()
    try {
      const traversal = await makeMaliciousArtifact(signing, 'gateway', [
        { name: '../evil.txt', type: '0', data: Buffer.from('pwn') },
      ])
      expect((await uploadArtifact(harness.test, harness.cookie, traversal)).status).toBe(400)

      const symlink = await makeMaliciousArtifact(signing, 'gateway', [
        { name: 'main.mjs', type: '2', data: Buffer.from('/etc/passwd') },
      ])
      expect((await uploadArtifact(harness.test, harness.cookie, symlink)).status).toBe(400)

      const list = await api(harness.test.gateway, '/api/artifacts', { cookie: harness.cookie })
      expect(((await list.json()) as { artifacts: unknown[] }).artifacts).toEqual([])
      const { readdirSync } = await import('node:fs')
      const entries = readdirSync(join(harness.test.root, 'state', 'artifacts'))
      expect(entries.filter(name => name.startsWith('.upload-'))).toEqual([])
    } finally {
      await harness.test.cleanup()
    }
  }, 20000)
})

describe('broker update orchestration', () => {
  it('is idempotent, reconciles progress and hello receipts, and conflicts with gateway updates', async () => {
    const harness = await setup()
    const broker = await connectBroker(harness.test.gateway, harness.device)
    let broker2: Awaited<ReturnType<typeof connectBroker>> | undefined
    try {
      await brokerHello(broker)
      const artifact = await makeArtifact({
        kind: 'broker',
        version: '1.0.0-broker',
        files: brokerFiles(),
        signing,
      })
      expect((await uploadArtifact(harness.test, harness.cookie, artifact)).status).toBe(200)

      const ui = await connectUi(harness.test.gateway, harness.cookie)
      const updateEvent = ui.nextEvent('update.status', 5000)

      // POST 会等待 broker 的 ack，因此先挂上「收请求 → 回 ack」再发请求。
      const brokerRequestPromise = (async () => {
        const request = await broker.nextRequest('broker.update', 5000)
        broker.sendResponse(request.id, {})
        return request
      })()
      const first = await postUpdate(harness, {
        target: harness.device.deviceId,
        version: artifact.version,
      })
      expect(first.status).toBe(200)
      const created = ((await first.json()) as { update: any }).update
      const brokerRequest = await brokerRequestPromise
      expect(brokerRequest.body).toEqual({
        updateId: created.updateId,
        version: artifact.version,
      })
      broker.sendResponse(brokerRequest.id, {})

      const event = await updateEvent
      expect(event.body.update.updateId).toBe(created.updateId)

      // /ws/ui resume 按 updateIds 回填升级记录。
      ui.sendRequest('resume-updates', 'resume', { updateIds: [created.updateId] })
      const resumed = await ui.nextResponse('resume-updates', 5000)
      expect(resumed.ok).toBe(true)
      expect(
        (resumed.body.updates as Array<{ updateId: string }>).map(item => item.updateId),
      ).toEqual([created.updateId])

      // 重复点击：同一个 updateId，不再向 broker 发第二条 broker.update。
      const duplicate = await postUpdate(harness, {
        target: harness.device.deviceId,
        version: artifact.version,
      })
      expect(duplicate.status).toBe(200)
      expect(((await duplicate.json()) as { update: any }).update.updateId).toBe(created.updateId)
      await expect(broker.nextRequest('broker.update', 200)).rejects.toThrow(/timed out/)

      // broker 升级进行中：gateway 自升级 409。
      const conflict = await postUpdate(harness, { target: 'gateway', version: '9.9.9' })
      expect(conflict.status).toBe(409)
      expect(((await conflict.json()) as { error: any }).error.code).toBe('CONFLICT')

      broker.sendEvent('update.progress', {
        updateId: created.updateId,
        phase: 'draining',
        detail: 'drain started',
      })
      await waitFor(
        async () => {
          const update = await getUpdate(harness, created.updateId)
          return update.status === 'running' ? update : undefined
        },
        { label: 'update running after progress' },
      )

      // 重连 hello 携带回执 → succeeded。
      broker.close()
      broker2 = await connectBroker(harness.test.gateway, harness.device)
      await brokerHello(broker2, {
        update: { updateId: created.updateId, phase: 'committed', result: 'succeeded' },
      })
      await waitFor(
        async () => {
          const update = await getUpdate(harness, created.updateId)
          return update.status === 'succeeded' ? update : undefined
        },
        { label: 'update succeeded' },
      )
    } finally {
      broker2?.close()
      broker.close()
      await harness.test.cleanup()
    }
  }, 30000)

  it('marks an unreconciled update unknown after broker offline timeout, then backfills on reconnect', async () => {
    const harness = await setup()
    const broker = await connectBroker(harness.test.gateway, harness.device)
    let broker2: Awaited<ReturnType<typeof connectBroker>> | undefined
    try {
      await brokerHello(broker)
      const artifact = await makeArtifact({
        kind: 'broker',
        version: '1.0.0-unknown',
        files: brokerFiles(),
        signing,
      })
      expect((await uploadArtifact(harness.test, harness.cookie, artifact)).status).toBe(200)

      const brokerRequestPromise = (async () => {
        const request = await broker.nextRequest('broker.update', 5000)
        broker.sendResponse(request.id, {})
        return request
      })()
      const response = await postUpdate(harness, {
        target: harness.device.deviceId,
        version: artifact.version,
      })
      expect(response.status).toBe(200)
      const created = ((await response.json()) as { update: any }).update
      const request = await brokerRequestPromise
      broker.sendResponse(request.id, {})

      broker.close()
      await waitFor(
        async () => {
          const update = await getUpdate(harness, created.updateId)
          return update.status === 'unknown' ? update : undefined
        },
        { timeoutMs: 5000, intervalMs: 100, label: 'update unknown after offline timeout' },
      )

      broker2 = await connectBroker(harness.test.gateway, harness.device)
      await brokerHello(broker2, {
        update: { updateId: created.updateId, phase: 'rolled_back', result: 'rolled_back' },
      })
      await waitFor(
        async () => {
          const update = await getUpdate(harness, created.updateId)
          return update.status === 'rolled_back' ? update : undefined
        },
        { label: 'unknown backfilled to rolled_back' },
      )
    } finally {
      broker2?.close()
      broker.close()
      await harness.test.cleanup()
    }
  }, 30000)

  it('lets a later hello receipt override an earlier succeeded (last receipt wins)', async () => {
    const harness = await setup()
    const broker = await connectBroker(harness.test.gateway, harness.device)
    let broker2: Awaited<ReturnType<typeof connectBroker>> | undefined
    let broker3: Awaited<ReturnType<typeof connectBroker>> | undefined
    try {
      await brokerHello(broker)
      const artifact = await makeArtifact({
        kind: 'broker',
        version: '1.0.0-override',
        files: brokerFiles(),
        signing,
      })
      expect((await uploadArtifact(harness.test, harness.cookie, artifact)).status).toBe(200)

      const ackPromise = (async () => {
        const request = await broker.nextRequest('broker.update', 5000)
        broker.sendResponse(request.id, {})
        return request
      })()
      const response = await postUpdate(harness, {
        target: harness.device.deviceId,
        version: artifact.version,
      })
      expect(response.status).toBe(200)
      const created = ((await response.json()) as { update: any }).update
      await ackPromise

      broker.close()
      broker2 = await connectBroker(harness.test.gateway, harness.device)
      await brokerHello(broker2, {
        update: { updateId: created.updateId, phase: 'confirming', result: 'succeeded' },
      })
      await waitFor(
        async () => {
          const update = await getUpdate(harness, created.updateId)
          return update.status === 'succeeded' ? update : undefined
        },
        { label: 'first receipt succeeded' },
      )

      // 候选在 ready 前崩溃后，旧版本用同一 updateId 再报 rolled_back。
      broker2.close()
      broker3 = await connectBroker(harness.test.gateway, harness.device)
      await brokerHello(broker3, {
        update: { updateId: created.updateId, phase: 'rolled_back', result: 'rolled_back' },
      })
      const rolledBack = await waitFor(
        async () => {
          const update = await getUpdate(harness, created.updateId)
          return update.status === 'rolled_back' ? update : undefined
        },
        { label: 'later receipt overrides succeeded' },
      )
      expect(rolledBack.detail).toContain('was succeeded')
    } finally {
      broker3?.close()
      broker2?.close()
      broker.close()
      await harness.test.cleanup()
    }
  }, 30000)

  it('rejects a broker update when the device is offline', async () => {
    const harness = await setup()
    try {
      const response = await postUpdate(harness, {
        target: harness.device.deviceId,
        version: '1.0.0-offline',
      })
      expect(response.status).toBe(409)
      expect(((await response.json()) as { error: any }).error.code).toBe('BROKER_DISCONNECTED')
    } finally {
      await harness.test.cleanup()
    }
  }, 20000)

  it('rejects unknown artifacts with 404', async () => {
    const harness = await setup()
    try {
      const broker = await connectBroker(harness.test.gateway, harness.device)
      try {
        await brokerHello(broker)
        const response = await postUpdate(harness, {
          target: harness.device.deviceId,
          version: '9.9.9-missing',
        })
        expect(response.status).toBe(404)
      } finally {
        broker.close()
      }
    } finally {
      await harness.test.cleanup()
    }
  }, 20000)
})

describe('artifact platform isolation', () => {
  const LINUX = 'linux-x64'
  const DARWIN_ARM = 'darwin-arm64'
  const DARWIN_X64 = 'darwin-x64'

  function authorization(device: DeviceCredentials): string {
    return `Bearer ${device.deviceId}.${device.deviceSecret}`
  }

  async function download(
    harness: Harness,
    path: string,
    auth = true,
  ): Promise<Response> {
    return fetch(`${harness.test.gateway.url}${path}`, {
      headers: auth ? { authorization: authorization(harness.device) } : {},
    })
  }

  it('同一版本三个平台共存、互不覆盖，非 linux 制品落在旧 gateway 扫描不到的目录', async () => {
    const harness = await setup()
    try {
      const version = '1.0.0-multi'
      for (const platform of [LINUX, DARWIN_ARM, DARWIN_X64]) {
        const artifact = await makeArtifact({
          kind: 'broker',
          version,
          files: { 'main.mjs': `// ${platform}\n` },
          signing,
          manifest: { platform },
        })
        expect((await uploadArtifact(harness.test, harness.cookie, artifact)).status).toBe(200)
      }

      const list = await api(harness.test.gateway, '/api/artifacts', { cookie: harness.cookie })
      const listed = (await list.json()) as { artifacts: Array<any> }
      const sameVersion = listed.artifacts.filter(item => item.version === version)
      expect(sameVersion.map(item => item.platform).sort()).toEqual([
        DARWIN_ARM,
        DARWIN_X64,
        LINUX,
      ])

      // linux-x64 保持旧布局；darwin 进 platforms/<platform> 子目录。
      const artifactsRoot = join(harness.test.root, 'state', 'artifacts')
      expect(existsSync(join(artifactsRoot, `starhive-broker-${version}`, 'meta.json'))).toBe(true)
      expect(
        existsSync(join(artifactsRoot, 'platforms', DARWIN_ARM, `starhive-broker-${version}`)),
      ).toBe(true)
      expect(
        existsSync(join(artifactsRoot, 'platforms', DARWIN_X64, `starhive-broker-${version}`)),
      ).toBe(true)

      // 模拟旧 gateway：只扫描 state/artifacts 直接子目录里的 meta.json。
      const legacyVisible = readdirSync(artifactsRoot).filter(
        name => !name.startsWith('.') && existsSync(join(artifactsRoot, name, 'meta.json')),
      )
      expect(legacyVisible).toEqual([`starhive-broker-${version}`])
    } finally {
      await harness.test.cleanup()
    }
  }, 20000)

  it('下载不带 platform 时拿到 linux-x64；带平台参数按平台取；旧 linux launcher 仍兼容', async () => {
    const harness = await setup()
    try {
      const brokerVersion = '2.0.0-default'
      const linuxBroker = await makeArtifact({
        kind: 'broker',
        version: brokerVersion,
        files: { 'main.mjs': '// linux\n' },
        signing,
        manifest: { platform: LINUX },
      })
      const darwinBroker = await makeArtifact({
        kind: 'broker',
        version: brokerVersion,
        files: { 'main.mjs': '// darwin\n' },
        signing,
        manifest: { platform: DARWIN_ARM },
      })
      expect((await uploadArtifact(harness.test, harness.cookie, linuxBroker)).status).toBe(200)
      expect((await uploadArtifact(harness.test, harness.cookie, darwinBroker)).status).toBe(200)

      const legacy = await download(
        harness,
        `/api/artifacts/broker/${brokerVersion}`,
      )
      expect(legacy.status).toBe(200)
      expect(Buffer.from(await legacy.arrayBuffer())).toEqual(linuxBroker.tgz)

      const darwin = await download(
        harness,
        `/api/artifacts/broker/${brokerVersion}?platform=${DARWIN_ARM}`,
      )
      expect(darwin.status).toBe(200)
      expect(Buffer.from(await darwin.arrayBuffer())).toEqual(darwinBroker.tgz)

      const unknown = await download(
        harness,
        `/api/artifacts/broker/${brokerVersion}?platform=freebsd-x64`,
      )
      expect(unknown.status).toBe(400)

      // 旧 install.sh 形态：/api/install/<kind> 不带 platform → linux-x64。
      const installLinux = await download(harness, '/api/install/broker')
      expect(installLinux.status).toBe(200)
      expect(Buffer.from(await installLinux.arrayBuffer())).toEqual(linuxBroker.tgz)

      const installDarwin = await download(
        harness,
        `/api/install/broker?platform=${DARWIN_ARM}`,
      )
      expect(installDarwin.status).toBe(200)
      expect(Buffer.from(await installDarwin.arrayBuffer())).toEqual(darwinBroker.tgz)

      // launcher：旧 linux-x64 launcher 仍对 Linux 设备可用；`any` 制品对任意设备平台可用。
      const legacyLauncher = await makeArtifact({
        kind: 'launcher',
        version: '0.9.0-legacy',
        files: { 'launcher.mjs': '// legacy\n' },
        signing,
        manifest: { platform: LINUX },
      })
      expect((await uploadArtifact(harness.test, harness.cookie, legacyLauncher)).status).toBe(200)
      const installLegacyLauncher = await download(harness, '/api/install/launcher')
      expect(installLegacyLauncher.status).toBe(200)
      expect(Buffer.from(await installLegacyLauncher.arrayBuffer())).toEqual(legacyLauncher.tgz)

      const anyLauncher = await makeArtifact({
        kind: 'launcher',
        version: '1.0.0-any',
        files: { 'launcher.mjs': '// any\n' },
        signing,
        manifest: { platform: 'any' },
      })
      expect((await uploadArtifact(harness.test, harness.cookie, anyLauncher)).status).toBe(200)
      const installLauncher = await download(harness, '/api/install/launcher')
      expect(installLauncher.status).toBe(200)
      expect(Buffer.from(await installLauncher.arrayBuffer())).toEqual(anyLauncher.tgz)

      const darwinLauncher = await download(
        harness,
        `/api/install/launcher?platform=${DARWIN_ARM}`,
      )
      expect(darwinLauncher.status).toBe(200)
      expect(Buffer.from(await darwinLauncher.arrayBuffer())).toEqual(anyLauncher.tgz)
    } finally {
      await harness.test.cleanup()
    }
  }, 20000)

  it('Linux 设备的 updateAvailable 看不到 darwin 制品，请求 darwin 版本返回 409', async () => {
    const harness = await setup()
    const broker = await connectBroker(harness.test.gateway, harness.device)
    try {
      await brokerHello(broker)

      const darwinOnly = await makeArtifact({
        kind: 'broker',
        version: '0.2.0-darwin',
        files: brokerFiles(),
        signing,
        manifest: { platform: DARWIN_ARM },
      })
      expect((await uploadArtifact(harness.test, harness.cookie, darwinOnly)).status).toBe(200)

      let devices = await fetchDevices(harness.test.gateway, harness.cookie)
      let summary = devices.find(device => device.deviceId === harness.device.deviceId)
      expect(summary.updateAvailable).toBeUndefined()

      const response = await postUpdate(harness, {
        target: harness.device.deviceId,
        version: darwinOnly.version,
      })
      expect(response.status).toBe(409)
      const error = ((await response.json()) as { error: any }).error
      expect(error.code).toBe('CONFLICT')
      expect(error.message).toContain('darwin-arm64')
      expect(error.message).toContain(LINUX)

      const linuxArtifact = await makeArtifact({
        kind: 'broker',
        version: '0.3.0-linux',
        files: brokerFiles(),
        signing,
        manifest: { platform: LINUX },
      })
      expect((await uploadArtifact(harness.test, harness.cookie, linuxArtifact)).status).toBe(200)

      devices = await fetchDevices(harness.test.gateway, harness.cookie)
      summary = devices.find(device => device.deviceId === harness.device.deviceId)
      expect(summary.updateAvailable).toEqual({ version: linuxArtifact.version })
    } finally {
      broker.close()
      await harness.test.cleanup()
    }
  }, 30000)

  it('非 launcher 制品不接受 platform=any', async () => {
    const harness = await setup()
    try {
      const artifact = await makeArtifact({
        kind: 'broker',
        version: '1.0.0-any',
        files: brokerFiles(),
        signing,
        manifest: { platform: 'any' },
      })
      expect((await uploadArtifact(harness.test, harness.cookie, artifact)).status).toBe(400)
    } finally {
      await harness.test.cleanup()
    }
  }, 20000)
})

afterAll(async () => {
  const { rmSync } = await import('node:fs')
  rmSync(SIGNING_DIR, { recursive: true, force: true })
})
