import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PROTOCOL_VERSION } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { createBroker, expandHomeCwd, WorkspaceRuntime, type Broker, type ReadyInfo } from './index.js'
import { silentLogger } from './log.js'
import {
  disposeTmuxServer,
  isProcessGroupAlive,
  shellQuote,
  uniqueTmuxSocket,
  waitFor,
} from './test-helpers.js'

const brokers: Broker[] = []
const websockets: WebSocket[] = []
const roots: string[] = []
const sockets: string[] = []

async function newTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function trackSocket(): string {
  const socket = uniqueTmuxSocket('sh2cli')
  sockets.push(socket)
  return socket
}

function requestJson(input: {
  url: string
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: unknown
  mtls?: { keyPem: string; certPem: string }
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: unknown }> {
  const parsed = new URL(input.url)
  const payload = input.body !== undefined ? JSON.stringify(input.body) : undefined
  const isHttps = parsed.protocol === 'https:'
  const agent = isHttps
    ? new HttpsAgent({
        ...(input.mtls !== undefined ? { key: input.mtls.keyPem, cert: input.mtls.certPem } : {}),
        rejectUnauthorized: false,
      })
    : undefined
  return new Promise((resolve, reject) => {
    const reqFn = isHttps ? httpsRequest : httpRequest
    const req = reqFn(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method: input.method ?? 'GET',
        headers: {
          ...(payload !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
          ...input.headers,
        },
        ...(agent !== undefined ? { agent } : {}),
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        res.on('end', () => {
          agent?.destroy()
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: text.length > 0 ? JSON.parse(text) : null,
          })
        })
      },
    )
    req.on('error', err => {
      agent?.destroy()
      reject(err)
    })
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

afterEach(async () => {
  for (const ws of websockets.splice(0)) {
    if (ws.readyState !== WebSocket.CLOSED) ws.terminate()
  }
  for (const broker of brokers.splice(0)) await broker.stop().catch(() => undefined)
  for (const socket of sockets.splice(0)) await disposeTmuxServer(socket)
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('session cwd expansion', () => {
  it('expands ~ and ~/... but leaves ~user untouched', () => {
    expect(expandHomeCwd('~', '/home/test')).toBe('/home/test')
    expect(expandHomeCwd('~/projects/starhive', '/home/test')).toBe('/home/test/projects/starhive')
    expect(expandHomeCwd('~other/x', '/home/test')).toBe('~other/x')
    expect(expandHomeCwd('/tmp', '/home/test')).toBe('/tmp')
  })
})

describe('Zero-Hub createBroker lifecycle', () => {
  it('拒绝缺少 root/workspace 或未初始化 workspace 的启动请求（无 credentials.json 降级）', async () => {
    expect(() => createBroker({})).toThrow(/requires root or mesh\.workspace/)

    const emptyRoot = await newTempDir('starhive-uninit-')
    const broker = createBroker({
      root: emptyRoot,
      tmuxSocket: trackSocket(),
      logger: silentLogger,
    })
    await expect(broker.start()).rejects.toThrow(/workspace is not initialized/)
  })

  it('无 credentials.json 直接基于 WorkspaceRuntime 启动 PeerServer、触发 onReady 并在停机时清理会话 exec', async () => {
    const root = await newTempDir('starhive-zh-broker-')
    const { runtime: initWs } = WorkspaceRuntime.initRoot({
      root,
      label: 'zero-hub-node',
      webPassphrase: 'test-passphrase-zero-hub',
      logger: silentLogger,
    })
    const expectedDeviceId = initWs.deviceId
    const tls = initWs.ensureTlsMaterial()
    initWs.close()
    expect(existsSync(join(root, 'state', 'credentials.json'))).toBe(false)

    const readyInfos: ReadyInfo[] = []
    const broker = createBroker({
      root,
      tmuxSocket: trackSocket(),
      version: '0.99.0-zh',
      logger: silentLogger,
      toolsDetector: async () => ({ codex: false, agy: false }),
      tailnetDetector: async () => null,
      timeouts: { execKillGraceMs: 50, requestTimeoutMs: 2_000 },
      mesh: {
        peerEnabled: true,
        peerPort: 0,
        peerHosts: ['127.0.0.1'],
        webSupported: false,
        controlSocket: false,
        autoDetectTailnetProvider: false,
        releaseAutoCheck: false,
      },
      onReady: info => readyInfos.push(info),
    })
    brokers.push(broker)
    await broker.start()

    const ready = await waitFor(() => readyInfos[0], 5_000, 'Zero-Hub onReady')
    expect(ready.deviceId).toBe(expectedDeviceId)
    expect(ready.peerPort).toBeGreaterThan(0)
    expect(broker.deviceId).toBe(expectedDeviceId)
    expect(broker.peerPort).toBe(ready.peerPort)

    // 校验 mTLS PeerServer GET /peer/info 正常响应
    const infoRes = await requestJson({
      url: `https://127.0.0.1:${ready.peerPort}/peer/info`,
      mtls: { keyPem: tls.keyPem, certPem: tls.certPem },
    })
    expect(infoRes.status).toBe(200)
    expect(infoRes.body).toMatchObject({
      device: {
        deviceId: expectedDeviceId,
        version: '0.99.0-zh',
        protocol: PROTOCOL_VERSION,
        peerPort: ready.peerPort,
      },
    })

    // 建立 mTLS WS /ws/peer 连接并启动长跑 exec，验证 broker.stop() 按进程组清理子进程
    const ws = new WebSocket(`wss://127.0.0.1:${ready.peerPort}/ws/peer`, {
      key: tls.keyPem,
      cert: tls.certPem,
      rejectUnauthorized: false,
    })
    websockets.push(ws)
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })

    const pgidFile = join(root, 'exec.pgid')
    const execStarted = new Promise<void>((resolve, reject) => {
      ws.on('message', (data, isBinary) => {
        if (isBinary) return
        const frame = JSON.parse(data.toString('utf8')) as { t: string; id?: string; ok?: boolean }
        if (frame.t === 'res' && frame.id === 'e1') {
          if (frame.ok) resolve()
          else reject(new Error(`exec.start rejected: ${data.toString('utf8')}`))
        }
      })
    })
    ws.send(
      JSON.stringify({
        t: 'req',
        id: 'e1',
        op: 'exec.start',
        body: {
          execId: 'sleep-30',
          cmd: `echo $$ > ${shellQuote(pgidFile)}; exec sleep 30`,
        },
      }),
    )
    await execStarted

    const pgid = await waitFor(
      async () => {
        try {
          const parsed = Number.parseInt((await readFile(pgidFile, 'utf8')).trim(), 10)
          return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
        } catch {
          return undefined
        }
      },
      2_000,
      'exec pgid file',
    )
    expect(isProcessGroupAlive(pgid)).toBe(true)

    await broker.stop()
    await waitFor(() => !isProcessGroupAlive(pgid), 3_000, 'exec process group exit on broker stop')
  })

  it('启用本地 Web 时无需 credentials.json 即可提供 GET /api/gateway 并在 stop() 后关闭端口', async () => {
    const root = await newTempDir('starhive-zh-web-')
    const webDir = join(root, 'web')
    await mkdir(webDir, { recursive: true })
    await writeFile(join(webDir, 'index.html'), '<!doctype html><title>Zero-Hub</title>\n')

    const { runtime: initWs } = WorkspaceRuntime.initRoot({
      root,
      label: 'web-node',
      webPassphrase: 'test-passphrase-zero-hub',
      logger: silentLogger,
    })
    initWs.close()

    const readyInfos: ReadyInfo[] = []
    const broker = createBroker({
      root,
      tmuxSocket: trackSocket(),
      version: '0.99.1-zh',
      logger: silentLogger,
      toolsDetector: async () => ({ codex: false, agy: false }),
      tailnetDetector: async () => null,
      mesh: {
        peerEnabled: true,
        peerPort: 0,
        peerHosts: ['127.0.0.1'],
        webSupported: true,
        webEnabled: true,
        webBind: 'loopback',
        webPort: 0,
        webDir,
        controlSocket: false,
        autoDetectTailnetProvider: false,
        releaseAutoCheck: false,
      },
      onReady: info => readyInfos.push(info),
    })
    brokers.push(broker)
    await broker.start()
    await waitFor(() => readyInfos[0], 5_000, 'web broker onReady')

    const urls = broker.localWeb?.getConfig().urls ?? []
    expect(urls.length).toBeGreaterThan(0)
    const origin = urls[0]!

    const loginRes = await requestJson({
      url: `${origin}/api/login`,
      method: 'POST',
      headers: { origin },
      body: { token: 'test-passphrase-zero-hub' },
    })
    expect(loginRes.status).toBe(200)
    const setCookie = loginRes.headers['set-cookie']
    const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(';')[0] ?? ''
    expect(cookie.length).toBeGreaterThan(0)

    const gwRes = await requestJson({
      url: `${origin}/api/gateway`,
      headers: { cookie },
    })
    expect(gwRes.status).toBe(200)
    expect(gwRes.body).toMatchObject({
      version: '0.99.1-zh',
      protocol: PROTOCOL_VERSION,
    })

    await broker.stop()
    await expect(requestJson({ url: `${origin}/api/gateway` })).rejects.toThrow()
  })
})
