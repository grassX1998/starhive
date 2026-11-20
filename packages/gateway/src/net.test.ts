import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createGateway, type GatewayInstance } from './index.js'
import { decodeAccessCode } from './join-script.js'
import { ADMIN_TOKEN, api, loginCookie } from './test-utils.js'
import { silentLogger } from './types.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

interface HeadscaleMock {
  apiUrl: string
  apiKeyFile: string
  createdKeys: Array<{ id: string; key: string; aclTags: string[]; expiration: string }>
  expired: string[]
  deleted: string[]
  nodeListCalls: number
}

async function startHeadscaleMock(): Promise<HeadscaleMock> {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-net-hs-'))
  const apiKeyFile = join(dir, 'api-key')
  writeFileSync(apiKeyFile, 'net-api-key\n', { mode: 0o600 })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

  const state: HeadscaleMock = {
    apiUrl: '',
    apiKeyFile,
    createdKeys: [],
    expired: [],
    deleted: [],
    nodeListCalls: 0,
  }
  let nextId = 100
  const server = createServer((req, res) => {
    let text = ''
    req.on('data', chunk => (text += chunk.toString('utf8')))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const body = text === '' ? {} : (JSON.parse(text) as Record<string, unknown>)
      res.setHeader('content-type', 'application/json')
      if (req.method === 'GET' && url.pathname === '/api/v1/user') {
        res.end(JSON.stringify({ users: [{ id: '7', name: 'starhive' }] }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/preauthkey') {
        const id = String(nextId++)
        const key = `tskey-auth-${id}-abcdefgh`
        const created = {
          id,
          key,
          aclTags: Array.isArray(body.aclTags) ? (body.aclTags as string[]) : [],
          expiration: String(body.expiration ?? ''),
        }
        state.createdKeys.push(created)
        res.end(JSON.stringify({ preAuthKey: { ...created, reusable: false, ephemeral: false, used: false } }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/preauthkey/expire') {
        state.expired.push(String(body.id))
        res.end('{}')
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/node') {
        state.nodeListCalls += 1
        res.end(
          JSON.stringify({
            nodes: state.createdKeys.map(entry => ({
              id: `node-${entry.id}`,
              name: `device-${entry.id}`,
              ipAddresses: [`100.64.0.${entry.id}`],
              online: true,
              preAuthKey: { id: entry.id, key: entry.key },
            })),
          }),
        )
        return
      }
      const deleteMatch = /^\/api\/v1\/node\/([^/]+)$/.exec(url.pathname)
      if (req.method === 'DELETE' && deleteMatch !== null) {
        state.deleted.push(decodeURIComponent(deleteMatch[1] as string))
        res.end('{}')
        return
      }
      res.statusCode = 500
      res.end(JSON.stringify({ message: 'unexpected' }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('headscale mock did not bind')
  state.apiUrl = `http://127.0.0.1:${address.port}`
  return state
}

const DEVICE_HOSTNAME = ['net', 'device'].join('-')

function prepareRoot(tailnet: Record<string, unknown> | undefined): string {
  const root = mkdtempSync(join(tmpdir(), 'starhive-net-root-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'state', 'net', 'bootstrap'), { recursive: true })
  mkdirSync(join(root, 'state', 'tls'), { recursive: true })
  writeFileSync(
    join(root, 'state', 'tls', 'ca.crt'),
    '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
    { mode: 0o644 },
  )
  writeFileSync(join(root, 'state', 'net', 'bootstrap', 'tailscale.tgz'), 'package-bytes')
  const config = {
    rev: 0,
    params: {},
    ...(tailnet !== undefined ? { tailnet } : {}),
  }
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(join(root, 'state', 'config.json'), JSON.stringify(config))
  return root
}

function tailnetConfig(mock: HeadscaleMock): Record<string, unknown> {
  return {
    controlUrl: 'https://control.hive.internal:8444',
    apiUrl: mock.apiUrl,
    apiKeyFile: mock.apiKeyFile,
    user: 'starhive',
    bootstrapPin: 'sha256//YWJjZGVmZ2g=',
    controlHost: 'control.hive.internal',
    entries: [
      { name: 'shanghai', label: '上海', publicIp: '203.0.113.10' },
      { name: 'singapore', label: '新加坡', publicIp: '198.51.100.20' },
    ],
    hubTailnetUrl: 'https://100.64.0.5:8443',
    hubPin: 'sha256//aHVicGlu',
  }
}

async function newGateway(root: string): Promise<GatewayInstance> {
  const gateway = await createGateway({
    root,
    host: '127.0.0.1',
    port: 0,
    adminToken: ADMIN_TOKEN,
    logger: silentLogger,
    netTiming: { bindIntervalMs: 20, bindTimeoutMs: 2000, expirySweepMs: 20 },
  })
  cleanups.push(() => gateway.close())
  return gateway
}

async function waitFor<T>(probe: () => T | undefined, label: string): Promise<T> {
  const deadline = Date.now() + 4000
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

describe('tailnet enrollment flow', () => {
  it('returns netCommand/accessCode, binds the node id and deletes it with the device', async () => {
    const mock = await startHeadscaleMock()
    const root = prepareRoot(tailnetConfig(mock))
    const gateway = await newGateway(root)
    const cookie = await loginCookie(gateway)

    const created = await api(gateway, '/api/join-tokens', { method: 'POST', cookie, body: {} })
    expect(created.status).toBe(200)
    const body = (await created.json()) as {
      token: string
      expiresAt: string
      netCommand: string
      accessCode: string
    }
    expect(body.token).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(body.netCommand).toContain('--resolve control.hive.internal:8444:203.0.113.10')
    expect(body.netCommand).toContain("--pinnedpubkey 'sha256//YWJjZGVmZ2g='")
    expect(body.netCommand).toContain('/bootstrap/join.sh')
    expect(decodeAccessCode(body.accessCode)).toMatchObject({
      joinToken: body.token,
      mode: 'full',
      controlIp: '203.0.113.10',
    })
    expect(mock.createdKeys[0]?.aclTags).toEqual(['tag:starhive-device'])

    // 选择第二个入口。
    const second = await api(gateway, '/api/join-tokens', {
      method: 'POST',
      cookie,
      body: { entry: 'singapore' },
    })
    const secondBody = (await second.json()) as { netCommand: string; accessCode: string }
    expect(secondBody.netCommand).toContain('--resolve control.hive.internal:8444:198.51.100.20')
    expect(decodeAccessCode(secondBody.accessCode).controlIp).toBe('198.51.100.20')

    // enroll 后后台按 key id 绑定 node id；随后删除设备应删除对应 headscale 节点。
    const enrolled = await api(gateway, '/api/enroll', {
      method: 'POST',
      body: {
        token: body.token,
        hostname: DEVICE_HOSTNAME,
        os: 'linux',
        arch: 'x64',
        version: '0.1.0',
        protocol: 1,
      },
    })
    expect(enrolled.status).toBe(200)
    const credentials = (await enrolled.json()) as { deviceId: string; deviceSecret: string }
    const keyId = mock.createdKeys[0]?.id as string

    // 绑定成功后必须停止轮询（曾因 .finally 续排而每个间隔重复绑定、刷屏日志）。
    await waitFor(() => (mock.nodeListCalls > 0 ? true : undefined), 'node binding')
    await new Promise(resolve => setTimeout(resolve, 150))
    const callsAfterBind = mock.nodeListCalls
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(mock.nodeListCalls).toBe(callsAfterBind)

    const deleted = await api(gateway, `/api/devices/${credentials.deviceId}`, {
      method: 'DELETE',
      cookie,
    })
    expect(deleted.status).toBe(200)
    // 绑定轮询可能尚未完成；等待由 keyId 兜底找到节点后删除。
    await waitFor(() => (mock.deleted.length > 0 ? mock.deleted[0] : undefined), 'node deletion')
    expect(mock.deleted[0]).toBe(`node-${keyId}`)
  })

  it('netOnly signs an admin key without a join token', async () => {
    const mock = await startHeadscaleMock()
    const root = prepareRoot(tailnetConfig(mock))
    const gateway = await newGateway(root)
    const cookie = await loginCookie(gateway)

    const response = await api(gateway, '/api/join-tokens', {
      method: 'POST',
      cookie,
      body: { netOnly: true },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { token?: string; accessCode: string; netCommand: string }
    expect(body.token).toBeUndefined()
    expect(body.netCommand).toContain('--resolve control.hive.internal:8444:203.0.113.10')
    expect(decodeAccessCode(body.accessCode)).toMatchObject({ mode: 'net', joinToken: '' })
    expect(mock.createdKeys[0]?.aclTags).toEqual(['tag:starhive-admin'])
  })

  it('keeps the old response shape when tailnet is not configured', async () => {
    const root = prepareRoot(undefined)
    const gateway = await newGateway(root)
    const cookie = await loginCookie(gateway)
    const response = await api(gateway, '/api/join-tokens', { method: 'POST', cookie, body: {} })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { token?: string; netCommand?: string; accessCode?: string }
    expect(body.token).toBeDefined()
    expect(body.netCommand).toBeUndefined()
    expect(body.accessCode).toBeUndefined()
  })

  it('expires the pre-auth key after the join token expires', async () => {
    const mock = await startHeadscaleMock()
    const root = prepareRoot(tailnetConfig(mock))
    const gateway = await newGateway(root)
    const cookie = await loginCookie(gateway)

    const response = await api(gateway, '/api/join-tokens', {
      method: 'POST',
      cookie,
      body: { ttlMs: 40 },
    })
    expect(response.status).toBe(200)
    const keyId = mock.createdKeys[0]?.id as string
    await waitFor(() => (mock.expired.includes(keyId) ? true : undefined), 'pre-auth key expiry')
  })
})
