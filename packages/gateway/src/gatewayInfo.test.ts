import './ensure-build.js'

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  makeArtifact,
  makeSigningKey,
  uploadArtifact,
  writeTrust,
  type SigningMaterial,
} from './release-test-utils.js'
import {
  api,
  connectUi,
  enrollDevice,
  loginCookie,
  startGateway,
  type TestGateway,
} from './test-utils.js'

const SIGNING_DIR = mkdtempSync(join(tmpdir(), 'starhive-gw-info-signing-'))
const CLOCK_START = Date.parse('2026-11-15T00:00:00.000Z')

let signing: SigningMaterial

beforeAll(async () => {
  signing = await makeSigningKey(SIGNING_DIR)
})

afterAll(() => {
  rmSync(SIGNING_DIR, { recursive: true, force: true })
})

interface Clock {
  now: () => number
  set(value: number): void
  advance(ms?: number): void
}

function makeClock(): Clock {
  let value = CLOCK_START
  return {
    now: () => value,
    set(next: number) {
      value = next
    },
    advance(ms = 1000) {
      value += ms
    },
  }
}

interface Harness {
  test: TestGateway
  cookie: string
  deviceId: string
  clock: Clock
}

function currentManifest(version: string): Record<string, unknown> {
  return {
    name: '@starhive/gateway',
    version,
    protocol: { min: 1, max: 1 },
    sha256: '0'.repeat(64),
    node: '>=22.22.0',
    platform: `${process.platform}-${process.arch}`,
  }
}

async function setup(options: {
  gatewayVersion?: string
  deviceVersion?: string
} = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'starhive-gw-info-'))
  writeTrust(root, signing.publicKeyPem, signing.fingerprint)
  if (options.gatewayVersion !== undefined) {
    mkdirSync(join(root, 'current'), { recursive: true })
    writeFileSync(
      join(root, 'current', 'manifest.json'),
      `${JSON.stringify(currentManifest(options.gatewayVersion), null, 2)}\n`,
    )
  }
  const clock = makeClock()
  const test = await startGateway({ root, clock: clock.now })
  const cookie = await loginCookie(test.gateway)
  const device = await enrollDevice(test.gateway, cookie, {
    version: options.deviceVersion ?? '1.0.0',
  })
  return { test, cookie, deviceId: device.deviceId, clock }
}

async function gatewayArtifact(version: string, protocol = { min: 1, max: 1 }) {
  return makeArtifact({
    kind: 'gateway',
    version,
    files: { 'main.mjs': '// fake gateway\n' },
    signing,
    manifest: { protocol },
  })
}

async function brokerArtifact(version: string, protocol = { min: 1, max: 1 }) {
  return makeArtifact({
    kind: 'broker',
    version,
    files: { 'main.mjs': '// fake broker\n' },
    signing,
    manifest: { protocol },
  })
}

async function pushArtifact(
  harness: Harness,
  artifact: Awaited<ReturnType<typeof gatewayArtifact>>,
): Promise<void> {
  const response = await uploadArtifact(harness.test, harness.cookie, artifact)
  expect(response.status).toBe(200)
}

async function fetchDevice(harness: Harness): Promise<any> {
  const response = await api(harness.test.gateway, '/api/devices', { cookie: harness.cookie })
  expect(response.status).toBe(200)
  const body = (await response.json()) as { devices: any[] }
  return body.devices.find(device => device.deviceId === harness.deviceId)
}

describe('GET /api/gateway', () => {
  it('returns running version/protocol/startedAt and the newest compatible gateway artifact', async () => {
    const harness = await setup({ gatewayVersion: '1.0.0' })
    try {
      const unauthorized = await fetch(`${harness.test.gateway.url}/api/gateway`)
      expect(unauthorized.status).toBe(401)

      const initial = await api(harness.test.gateway, '/api/gateway', {
        cookie: harness.cookie
      })
      expect(initial.status).toBe(200)
      const body = (await initial.json()) as any
      expect(body).toEqual({
        version: '1.0.0',
        protocol: 1,
        startedAt: new Date(CLOCK_START).toISOString(),
      })

      // 比当前版本更早上传的制品不算更新；当前版本自身的制品也不算。
      harness.clock.set(CLOCK_START - 5000)
      await pushArtifact(harness, await gatewayArtifact('0.9.0'))
      harness.clock.set(CLOCK_START)
      await pushArtifact(harness, await gatewayArtifact('1.0.0'))

      const noUpdate = (await (
        await api(harness.test.gateway, '/api/gateway', { cookie: harness.cookie })
      ).json()) as any
      expect(noUpdate.updateAvailable).toBeUndefined()

      harness.clock.advance()
      await pushArtifact(harness, await gatewayArtifact('2.0.0'))
      const updated = (await (
        await api(harness.test.gateway, '/api/gateway', { cookie: harness.cookie })
      ).json()) as any
      expect(updated.updateAvailable).toEqual({ version: '2.0.0' })

      // 协议区间不兼容的制品被忽略（即使上传更晚）。
      harness.clock.advance()
      await pushArtifact(harness, await gatewayArtifact('3.0.0', { min: 2, max: 2 }))
      const still = (await (
        await api(harness.test.gateway, '/api/gateway', { cookie: harness.cookie })
      ).json()) as any
      expect(still.updateAvailable).toEqual({ version: '2.0.0' })
    } finally {
      await harness.test.cleanup()
    }
  }, 20000)
})

describe('DeviceSummary.updateAvailable', () => {
  it('picks the most recently uploaded compatible artifact uploaded after the current version', async () => {
    const harness = await setup({ deviceVersion: '1.0.0' })
    try {
      harness.clock.set(CLOCK_START - 5000)
      await pushArtifact(harness, await brokerArtifact('0.5.0'))
      harness.clock.set(CLOCK_START)
      await pushArtifact(harness, await brokerArtifact('1.0.0'))
      expect((await fetchDevice(harness)).updateAvailable).toBeUndefined()

      harness.clock.advance()
      await pushArtifact(harness, await brokerArtifact('2.0.0'))
      expect((await fetchDevice(harness)).updateAvailable).toEqual({ version: '2.0.0' })

      // 判定按上传时间而不是版本号大小。
      harness.clock.advance()
      await pushArtifact(harness, await brokerArtifact('1.5.0'))
      expect((await fetchDevice(harness)).updateAvailable).toEqual({ version: '1.5.0' })

      harness.clock.advance()
      await pushArtifact(harness, await brokerArtifact('3.0.0', { min: 2, max: 2 }))
      expect((await fetchDevice(harness)).updateAvailable).toEqual({ version: '1.5.0' })

      // 上传后立即经 /ws/ui device.status 推送。
      const ui = await connectUi(harness.test.gateway, harness.cookie)
      try {
        harness.clock.advance()
        await pushArtifact(harness, await brokerArtifact('2.5.0'))
        const event = await ui.nextEvent('device.status', 3000)
        expect(event.body.device.deviceId).toBe(harness.deviceId)
        expect(event.body.device.updateAvailable).toEqual({ version: '2.5.0' })
      } finally {
        ui.close()
      }
    } finally {
      await harness.test.cleanup()
    }
  }, 20000)

  it('treats a current version missing from the repository as the earliest upload', async () => {
    const harness = await setup({ deviceVersion: '9.9.9' })
    try {
      harness.clock.advance()
      await pushArtifact(harness, await brokerArtifact('1.0.0'))
      expect((await fetchDevice(harness)).updateAvailable).toEqual({ version: '1.0.0' })
    } finally {
      await harness.test.cleanup()
    }
  }, 20000)
})
