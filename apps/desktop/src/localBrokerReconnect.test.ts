import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { connect as netConnect, type Socket as NetSocket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { LocalControlServer } from '../../../packages/broker/src/mesh/controlSocket.js'
import { generateDeviceIdentity } from '../../../packages/broker/src/workspace/crypto.js'
import { computeCertSpkiPin } from '../../../packages/broker/src/workspace/pairing.js'
import { ensureWorkspaceSelfSignedTls } from '../../../packages/broker/src/workspace/tls.js'
import { attachToLocalBroker } from './localBrokerProbe.js'
import { DESKTOP_APP_ORIGIN, handleDesktopProtocolRequest } from './protocolHandler.js'

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function encodeSmallTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  return Buffer.concat([Buffer.from([0x81, payload.byteLength]), payload])
}

function decodeSmallTextFrame(buf: Buffer): string {
  if (buf.byteLength < 2 || buf[0] !== 0x81) {
    throw new Error(`unexpected WS frame header: ${buf.toString('hex')}`)
  }
  const len = (buf[1] ?? 0) & 0x7f
  return buf.subarray(2, 2 + len).toString('utf8')
}

interface FakeBrokerWebInstance {
  port: number
  serverPin: string
  setSession(nextSession: string, nextVersion: string): void
  disconnectAllWs(): void
  close(): Promise<void>
}

async function startFakeBrokerWeb(input: {
  root: string
  deviceId: string
  initialSession: string
  initialVersion: string
}): Promise<FakeBrokerWebInstance> {
  const identity = generateDeviceIdentity(input.deviceId)
  const tlsMat = ensureWorkspaceSelfSignedTls({
    stateDir: join(input.root, 'state', `ws-${Math.random().toString(36).slice(2)}`),
    identity,
    persistKey: false,
  })
  const serverPin = computeCertSpkiPin(tlsMat.certPem)
  let validSession = input.initialSession
  let version = input.initialVersion
  const wsSockets = new Set<import('node:stream').Duplex>()

  const srv: HttpsServer = createHttpsServer({ key: tlsMat.keyPem, cert: tlsMat.certPem }, (req, res) => {
    if (req.method === 'POST' && req.url === '/api/login/ticket') {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { ticket?: string }
        if (!parsed.ticket) {
          res.statusCode = 401
          res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'bad ticket' } }))
          return
        }
        res.setHeader('set-cookie', `starhive_session=${validSession}; HttpOnly; Path=/`)
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ expiresAt: new Date(Date.now() + 60_000).toISOString() }))
      })
      return
    }
    if (req.url === '/api/gateway') {
      if (req.headers.cookie !== `starhive_session=${validSession}`) {
        res.statusCode = 401
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'not authenticated' } }))
        return
      }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ version }))
      return
    }
    res.statusCode = 404
    res.end()
  })

  srv.on('upgrade', (req, socket) => {
    if (req.headers.cookie !== `starhive_session=${validSession}`) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const key = String(req.headers['sec-websocket-key'] ?? '')
    const accept = createHash('sha1').update(`${key}${WS_MAGIC_GUID}`).digest('base64')
    wsSockets.add(socket)
    socket.once('close', () => wsSockets.delete(socket))
    socket.once('error', () => wsSockets.delete(socket))
    // 故意将 101 响应头与首个 WS 文本帧拼接发送，验证隧道不会丢失紧随头部的帧字节。
    const handshake = Buffer.from(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      'ascii',
    )
    const helloFrame = encodeSmallTextFrame(JSON.stringify({ hello: true, version }))
    socket.write(Buffer.concat([handshake, helloFrame]))
  })

  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port

  return {
    port,
    serverPin,
    setSession(nextSession: string, nextVersion: string) {
      validSession = nextSession
      version = nextVersion
    },
    disconnectAllWs() {
      for (const s of [...wsSockets]) s.destroy()
      wsSockets.clear()
    },
    async close() {
      for (const s of [...wsSockets]) s.destroy()
      wsSockets.clear()
      await new Promise<void>(r => {
        srv.closeAllConnections()
        srv.close(() => r())
      })
    },
  }
}

function openTunnelWs(
  wsUrl: string,
  wsCookieHeader: string,
): Promise<{ socket: NetSocket; firstMsg: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(wsUrl)
    const port = Number(parsed.port)
    const socket = netConnect({ host: '127.0.0.1', port })
    const key = randomBytes(16).toString('base64')
    let settled = false
    let buf: Buffer = Buffer.alloc(0)
    const headerMarker = Buffer.from('\r\n\r\n', 'ascii')

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error('ws connect timed out'))
    }, 5_000)

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      reject(err)
    }

    socket.once('connect', () => {
      const req = [
        `GET ${parsed.pathname}${parsed.search} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        `Origin: http://127.0.0.1:${port}`,
        `Cookie: ${wsCookieHeader}`,
        '',
        '',
      ].join('\r\n')
      socket.write(req)
    })

    const onData = (chunk: Buffer): void => {
      if (settled) return
      buf = Buffer.concat([buf, chunk])
      const headerEnd = buf.indexOf(headerMarker)
      if (headerEnd === -1) return
      const headerText = buf.subarray(0, headerEnd).toString('latin1')
      const statusMatch = /^HTTP\/\d+\.\d+\s+(\d{3})\b/.exec(headerText)
      const status = statusMatch ? Number(statusMatch[1]) : 0
      if (status !== 101) {
        fail(new Error(`unexpected WS status ${String(status)}`))
        return
      }
      const frameBytes = buf.subarray(headerEnd + 4)
      if (frameBytes.byteLength < 2) return
      const frameLen = (frameBytes[1] ?? 0) & 0x7f
      if (frameBytes.byteLength < 2 + frameLen) return
      settled = true
      clearTimeout(timer)
      socket.off('data', onData)
      resolve({ socket, firstMsg: decodeSmallTextFrame(frameBytes) })
    }

    socket.on('data', onData)
    socket.once('error', err => fail(err))
    socket.once('close', () => fail(new Error('tunnel socket closed before hello frame')))
  })
}

describe('Desktop attached local broker auto-reattach on hub update/restart', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('recovers WS tunnel and HTTP proxy automatically after hub update wipes in-memory session (401)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-reattach-401-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const web = await startFakeBrokerWeb({
      root,
      deviceId: 'dev-hub-1',
      initialSession: 'sess-v1',
      initialVersion: '0.26.0',
    })
    cleanups.push(() => web.close())

    let attachCount = 0
    const ctrl = new LocalControlServer({
      root,
      handler: async action => {
        if (action === 'web.desktopAttach') {
          attachCount += 1
          return {
            url: `https://127.0.0.1:${web.port}`,
            ticket: `ticket-${attachCount}`,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            serverPin: web.serverPin,
          }
        }
        throw new Error(`unexpected action ${action}`)
      },
    })
    await ctrl.listen()
    cleanups.push(() => ctrl.close())

    const attached = await attachToLocalBroker({ brokerRoot: root, platform: 'linux' })
    cleanups.push(() => attached.close())
    expect(attachCount).toBe(1)

    const wsUrl = `${attached.target.wsOrigin}/ws/ui`
    const wsCookie = attached.target.wsCookieHeader

    // Initial WS + HTTP work with v0.26.0 session
    const conn1 = await openTunnelWs(wsUrl, wsCookie)
    expect(JSON.parse(conn1.firstMsg)).toEqual({ hello: true, version: '0.26.0' })
    const gw1 = await handleDesktopProtocolRequest(new Request(`${DESKTOP_APP_ORIGIN}/api/gateway`), {
      webDir: root,
      getTarget: () => attached.target,
      refreshTarget: opts => attached.refresh!(opts),
    })
    expect(gw1.status).toBe(200)
    expect(await gw1.json()).toEqual({ version: '0.26.0' })

    // Simulate Hub self-update restart: all WS dropped and in-memory LocalWebAuth sessions cleared (401)
    const closedPromise = new Promise<void>(r => conn1.socket.once('close', () => r()))
    web.setSession('sess-v2', '0.26.1')
    web.disconnectAllWs()
    await closedPromise

    // Reconnecting to the SAME wsUrl transparently refreshes session via web.desktopAttach (no infinite 401 loop)
    const conn2 = await openTunnelWs(wsUrl, wsCookie)
    cleanups.push(() => {
      conn2.socket.destroy()
    })
    expect(JSON.parse(conn2.firstMsg)).toEqual({ hello: true, version: '0.26.1' })
    expect(attachCount).toBe(2)

    // Subsequent HTTP API calls also work immediately with the refreshed session
    const gw2 = await handleDesktopProtocolRequest(new Request(`${DESKTOP_APP_ORIGIN}/api/gateway`), {
      webDir: root,
      getTarget: () => attached.target,
      refreshTarget: opts => attached.refresh!(opts),
    })
    expect(gw2.status).toBe(200)
    expect(await gw2.json()).toEqual({ version: '0.26.1' })
    expect(attachCount).toBe(2)
  })

  it('recovers seamlessly when updated hub restarts on a new port and new TLS certificate pin, and deduplicates concurrent refreshes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-reattach-port-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const web1 = await startFakeBrokerWeb({
      root,
      deviceId: 'dev-hub-port-1',
      initialSession: 'sess-old',
      initialVersion: '0.26.0',
    })
    let activeWeb: FakeBrokerWebInstance | null = web1
    let attachCalls = 0

    let ctrl: LocalControlServer | null = new LocalControlServer({
      root,
      handler: async action => {
        if (action === 'web.desktopAttach') {
          attachCalls += 1
          if (activeWeb === null) throw new Error('broker restarting')
          return {
            url: `https://127.0.0.1:${activeWeb.port}`,
            ticket: `ticket-${attachCalls}`,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            serverPin: activeWeb.serverPin,
          }
        }
        throw new Error(`unexpected action ${action}`)
      },
    })
    await ctrl.listen()
    cleanups.push(async () => {
      await ctrl?.close()
      await activeWeb?.close()
    })

    const attached = await attachToLocalBroker({ brokerRoot: root, platform: 'linux' })
    cleanups.push(() => attached.close())
    const oldPort = attached.target.port
    const oldPin = attached.target.serverPin
    const wsUrl = `${attached.target.wsOrigin}/ws/ui`
    const wsCookie = attached.target.wsCookieHeader

    // Hub shuts down completely (old HTTPS port + old control.sock gone)
    await ctrl.close()
    ctrl = null
    await web1.close()
    activeWeb = null

    // While hub is mid-restart, HTTP returns 502 (never 401) and WS rejects with 502
    const downRes = await handleDesktopProtocolRequest(new Request(`${DESKTOP_APP_ORIGIN}/api/gateway`), {
      webDir: root,
      getTarget: () => attached.target,
      refreshTarget: opts => attached.refresh!(opts),
    })
    expect(downRes.status).toBe(502)
    await expect(openTunnelWs(wsUrl, wsCookie)).rejects.toThrow(/502/)

    // New hub starts on a DIFFERENT port with a DIFFERENT TLS cert & serverPin
    const web2 = await startFakeBrokerWeb({
      root,
      deviceId: 'dev-hub-port-2',
      initialSession: 'sess-new',
      initialVersion: '0.27.0',
    })
    activeWeb = web2
    expect(web2.port).not.toBe(oldPort)
    expect(web2.serverPin).not.toBe(oldPin)

    ctrl = new LocalControlServer({
      root,
      handler: async action => {
        if (action === 'web.desktopAttach') {
          attachCalls += 1
          return {
            url: `https://127.0.0.1:${web2.port}`,
            ticket: `ticket-new-${attachCalls}`,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            serverPin: web2.serverPin,
          }
        }
        throw new Error(`unexpected action ${action}`)
      },
    })
    await ctrl.listen()

    const beforeCalls = attachCalls
    // Concurrent HTTP + WS reconnects trigger single-flight re-attach once and all succeed
    const [httpA, httpB, wsConn] = await Promise.all([
      handleDesktopProtocolRequest(new Request(`${DESKTOP_APP_ORIGIN}/api/gateway`), {
        webDir: root,
        getTarget: () => attached.target,
        refreshTarget: opts => attached.refresh!(opts),
      }),
      handleDesktopProtocolRequest(new Request(`${DESKTOP_APP_ORIGIN}/api/gateway`), {
        webDir: root,
        getTarget: () => attached.target,
        refreshTarget: opts => attached.refresh!(opts),
      }),
      openTunnelWs(wsUrl, wsCookie),
    ])
    cleanups.push(() => {
      wsConn.socket.destroy()
    })

    expect(httpA.status).toBe(200)
    expect(await httpA.json()).toEqual({ version: '0.27.0' })
    expect(httpB.status).toBe(200)
    expect(await httpB.json()).toEqual({ version: '0.27.0' })
    expect(JSON.parse(wsConn.firstMsg)).toEqual({ hello: true, version: '0.27.0' })
    expect(attached.target.port).toBe(web2.port)
    expect(attached.target.serverPin).toBe(web2.serverPin)
    expect(attachCalls - beforeCalls).toBe(1)
  })

  it('returns 503 instead of leaking 401 when attached local broker refresh fails mid-restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-reattach-503-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const web = await startFakeBrokerWeb({
      root,
      deviceId: 'dev-hub-503',
      initialSession: 'sess-1',
      initialVersion: '0.26.0',
    })
    cleanups.push(() => web.close())

    const ctrl = new LocalControlServer({
      root,
      handler: async action => {
        if (action === 'web.desktopAttach') {
          return {
            url: `https://127.0.0.1:${web.port}`,
            ticket: 't1',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            serverPin: web.serverPin,
          }
        }
        throw new Error(`unexpected action ${action}`)
      },
    })
    await ctrl.listen()
    cleanups.push(() => ctrl.close())

    const attached = await attachToLocalBroker({ brokerRoot: root, platform: 'linux' })
    cleanups.push(() => attached.close())

    // Invalidate session on server and close control socket so refresh fails
    web.setSession('sess-2', '0.26.1')
    await ctrl.close()

    const res = await handleDesktopProtocolRequest(new Request(`${DESKTOP_APP_ORIGIN}/api/gateway`), {
      webDir: root,
      getTarget: () => attached.target,
      refreshTarget: opts => attached.refresh!(opts),
    })
    expect(res.status).toBe(503)
  })

  it('forces a second refresh on double-401 in Mode A and returns 503 instead of ever leaking 401', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-reattach-double401-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const web = await startFakeBrokerWeb({
      root,
      deviceId: 'dev-hub-double-401',
      initialSession: 'sess-valid',
      initialVersion: '0.28.0',
    })
    cleanups.push(() => web.close())

    const makeTarget = (cookie: string) => ({
      port: web.port,
      origin: `https://127.0.0.1:${web.port}`,
      wsOrigin: 'ws://127.0.0.1:9999',
      wsPort: 9999,
      mode: 'attached' as const,
      cookieHeader: `starhive_session=${cookie}`,
      wsCookieHeader: 'starhive_desktop_session=sec',
      backendProtocol: 'https:' as const,
      serverPin: web.serverPin,
    })

    // Case 1: first refresh returns another stale intermediate cookie -> second 401 triggers forced refresh -> succeeds
    const seenStaleCookies: Array<string | undefined> = []
    let refreshCall = 0
    const recoveredRes = await handleDesktopProtocolRequest(
      new Request(`${DESKTOP_APP_ORIGIN}/api/gateway`),
      {
        webDir: root,
        getTarget: () => makeTarget('sess-stale-1'),
        refreshTarget: async opts => {
          seenStaleCookies.push(opts?.staleCookie)
          refreshCall += 1
          return refreshCall === 1 ? makeTarget('sess-stale-2') : makeTarget('sess-valid')
        },
      },
    )
    expect(recoveredRes.status).toBe(200)
    expect(await recoveredRes.json()).toEqual({ version: '0.28.0' })
    expect(seenStaleCookies).toEqual(['starhive_session=sess-stale-1', 'starhive_session=sess-stale-2'])

    // Case 2: even if forced refresh still yields a 401, Mode A returns 503 and NEVER leaks 401
    const never401Res = await handleDesktopProtocolRequest(
      new Request(`${DESKTOP_APP_ORIGIN}/api/gateway`),
      {
        webDir: root,
        getTarget: () => makeTarget('sess-stale-1'),
        refreshTarget: async () => makeTarget('sess-still-stale'),
      },
    )
    expect(never401Res.status).toBe(503)
  })
})
