import { randomBytes, scryptSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AdminAuthVerifier } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'

import { LocalWebAuth } from './auth/localAuth.js'
import { requireSameOrigin, safeParseRequestUrl, sameOrigin } from './http/helpers.js'
import { createMeshWebServer } from './server.js'
import type { PeerRouter, WebLogger } from './types.js'
import { MeshUiHub } from './ui/hub.js'

const silentLogger: WebLogger = {
  info() {},
  warn() {},
  error() {},
}

function makeVerifier(password: string): AdminAuthVerifier {
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 })
  return {
    rev: 1,
    scheme: 'scrypt-v1',
    salt: salt.toString('base64url'),
    hash: hash.toString('base64url'),
  }
}

function makeRouter(): PeerRouter {
  return {
    selfDeviceId: 'dev-self',
    isOnline: () => false,
    hasCap: () => false,
    hasFeature: () => false,
    hasEnginesV2: () => false,
    currentGen: () => undefined,
    getSummary: () => undefined,
    listSummaries: () => [],
    getLinkMode: () => 'offline',
    request: async () => {
      throw new Error('not implemented')
    },
    startExec: async () => {
      throw new Error('not implemented')
    },
    hasActiveExec: () => false,
    sendTerminalFrame: () => false,
    listProjects: async () => [],
    addProject: async () => {
      throw new Error('not implemented')
    },
    deleteProject: async () => {
      throw new Error('not implemented')
    },
  }
}

function rawTcpExchange(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest)
    })
    const chunks: Buffer[] = []
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.includes('\r\n\r\n')) {
        socket.end()
      }
    })
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    socket.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')))
    socket.on('error', reject)
  })
}

describe('web-server HTTP/Upgrade hardening & login rate limit', () => {
  const temps: string[] = []
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const close of closers.splice(0)) await close()
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('validates Origin protocol scheme against server TLS mode', () => {
    const httpReq = {
      headers: { origin: 'http://127.0.0.1:8443', host: '127.0.0.1:8443' },
    } as unknown as IncomingMessage
    const httpsReq = {
      headers: { origin: 'https://127.0.0.1:8443', host: '127.0.0.1:8443' },
    } as unknown as IncomingMessage
    const ftpReq = {
      headers: { origin: 'ftp://127.0.0.1:8443', host: '127.0.0.1:8443' },
    } as unknown as IncomingMessage

    expect(sameOrigin(httpReq, false)).toBe(true)
    expect(sameOrigin(httpReq, true)).toBe(false)
    expect(() => requireSameOrigin(httpReq, true)).toThrow(/protocol/i)

    expect(sameOrigin(httpsReq, true)).toBe(true)
    expect(sameOrigin(httpsReq, false)).toBe(false)
    expect(() => requireSameOrigin(httpsReq, false)).toThrow(/protocol/i)

    expect(sameOrigin(ftpReq)).toBe(false)
    expect(safeParseRequestUrl('/ws/ui?f=1')?.pathname).toBe('/ws/ui')
    expect(safeParseRequestUrl('http://[::1')).toBeUndefined()
    expect(safeParseRequestUrl('//evil.com/ws/ui')).toBeUndefined()
  })

  it('returns 400 on malformed HTTP/Upgrade request targets and rejects mismatched Origin protocol', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-webserver-hardening-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    const auth = new LocalWebAuth({ getVerifier: () => makeVerifier('admin-pass-123') })
    const router = makeRouter()
    const uiHub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const server = createMeshWebServer({
      webDir,
      version: '0.25.0',
      startedAt: '2026-12-09T00:00:00.000Z',
      auth,
      router,
      uiHub,
      logger: silentLogger,
    })
    closers.push(async () => {
      uiHub.close()
      await server.close()
    })

    const { port } = await server.listen(['127.0.0.1'], 0)

    // Malformed HTTP request-target -> 400 without crashing
    const badHttp = await rawTcpExchange(
      port,
      'GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
    )
    expect(badHttp).toContain('HTTP/1.1 400 ')

    // Malformed Upgrade request-target -> 400 without crashing
    const badUpgrade = await rawTcpExchange(
      port,
      'GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    )
    expect(badUpgrade).toContain('HTTP/1.1 400 ')

    // Origin protocol mismatch (https Origin on plain http server) -> 403 on POST /api/login
    const originMismatch = await fetch(`http://127.0.0.1:${port}/api/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `https://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ token: 'admin-pass-123' }),
    })
    expect(originMismatch.status).toBe(403)

    // Origin protocol mismatch on /ws/ui Upgrade -> 403
    const upgradeMismatch = await rawTcpExchange(
      port,
      `GET /ws/ui HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: https://127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
    )
    expect(upgradeMismatch).toContain('HTTP/1.1 403 ')

    // Server remains healthy after malformed requests
    const okRes = await fetch(`http://127.0.0.1:${port}/index.html`)
    expect(okRes.status).toBe(200)
  })

  it('rate-limits /api/login and /api/login/ticket bursts with 429', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-login-ratelimit-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    const auth = new LocalWebAuth({ getVerifier: () => undefined })
    const router = makeRouter()
    const uiHub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const server = createMeshWebServer({
      webDir,
      version: '0.25.0',
      startedAt: '2026-12-09T00:00:00.000Z',
      auth,
      router,
      uiHub,
      logger: silentLogger,
    })
    closers.push(async () => {
      uiHub.close()
      await server.close()
    })

    const { port } = await server.listen(['127.0.0.1'], 0)
    const origin = `http://127.0.0.1:${port}`

    let login429 = false
    let loginRetryAfter: string | null = null
    for (let i = 0; i < 25; i += 1) {
      const res = await fetch(`${origin}/api/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin,
        },
        body: JSON.stringify({ token: 'wrong-token' }),
      })
      if (res.status === 429) {
        login429 = true
        loginRetryAfter = res.headers.get('retry-after')
        break
      }
      expect(res.status).toBe(401)
    }
    expect(login429).toBe(true)
    expect(Number(loginRetryAfter)).toBeGreaterThanOrEqual(1)

    let ticket429 = false
    let ticketRetryAfter: string | null = null
    for (let i = 0; i < 25; i += 1) {
      const ticketRes = await fetch(`${origin}/api/login/ticket`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin,
        },
        body: JSON.stringify({ ticket: 'invalid-ticket' }),
      })
      if (ticketRes.status === 429) {
        ticket429 = true
        ticketRetryAfter = ticketRes.headers.get('retry-after')
        break
      }
      expect(ticketRes.status).toBe(401)
    }
    expect(ticket429).toBe(true)
    expect(Number(ticketRetryAfter)).toBeGreaterThanOrEqual(1)
  })

  it('passes mode=bg from /ws/ui query parameter to MeshUiHub.attach', async () => {
    const webDir = mkdtempSync(join(tmpdir(), 'starhive-ws-mode-'))
    temps.push(webDir)
    writeFileSync(join(webDir, 'index.html'), '<html>ok</html>')

    const verifier = makeVerifier('admin-pass-123')
    const auth = new LocalWebAuth({ getVerifier: () => verifier })
    const router = makeRouter()
    const uiHub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const attachSpy = vi.spyOn(uiHub, 'attach')
    const server = createMeshWebServer({
      webDir,
      version: '0.25.0',
      startedAt: '2026-12-09T00:00:00.000Z',
      auth,
      router,
      uiHub,
      logger: silentLogger,
    })
    closers.push(async () => {
      uiHub.close()
      await server.close()
    })

    const { port } = await server.listen(['127.0.0.1'], 0)
    const origin = `http://127.0.0.1:${port}`
    const loginRes = await fetch(`${origin}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ token: 'admin-pass-123' }),
    })
    expect(loginRes.status).toBe(200)
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''

    const connectWs = (path: string) =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
          headers: { Origin: origin, Cookie: cookie },
        })
        ws.once('open', () => resolve(ws))
        ws.once('error', reject)
      })

    const wsBg = await connectWs('/ws/ui?features=bot.v1&mode=bg')
    const wsFg = await connectWs('/ws/ui?features=bot.v1')
    expect(attachSpy).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      ['bot.v1'],
      expect.objectContaining({ mode: 'bg' }),
    )
    expect(attachSpy).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      ['bot.v1'],
      expect.objectContaining({ mode: 'fg' }),
    )
    wsBg.close()
    wsFg.close()
  })
})
