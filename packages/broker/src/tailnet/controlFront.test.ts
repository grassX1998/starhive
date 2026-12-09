import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect as tlsConnect } from 'node:tls'

import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger } from '../log.js'
import { createControlFront, safeParseRequestUrl } from './controlFront.js'

function createSelfSignedCert(dir: string): { certPem: string; keyPem: string } {
  const keyPath = join(dir, 'server.key')
  const certPath = join(dir, 'server.crt')
  execFileSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-keyout',
    keyPath,
    '-out',
    certPath,
    '-days',
    '1',
    '-subj',
    '/CN=127.0.0.1',
    '-addext',
    'subjectAltName=IP:127.0.0.1',
  ])
  return {
    certPem: readFileSync(certPath, 'utf8'),
    keyPem: readFileSync(keyPath, 'utf8'),
  }
}

function httpsGet(url: string, ca: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, { ca }, res => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
      )
    })
    req.on('error', reject)
    req.end()
  })
}

describe('controlFront (net-front)', () => {
  const temps: string[] = []
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const close of closers.splice(0)) await close()
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('forwards allowlisted control paths, serves bootstrap files, and rejects /api/* with 404', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-front-'))
    temps.push(dir)
    const { certPem, keyPem } = createSelfSignedCert(dir)
    const bootstrapDir = join(dir, 'bootstrap')
    execFileSync('mkdir', ['-p', bootstrapDir])
    writeFileSync(join(bootstrapDir, 'join.sh'), '#!/bin/sh\necho ok\n')

    const upstream = createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('ok')
        return
      }
      res.writeHead(404)
      res.end('nope')
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', () => resolve()))
    closers.push(() => new Promise(resolve => upstream.close(() => resolve())))
    const upAddr = upstream.address() as { port: number }

    const front = createControlFront({
      certPem,
      keyPem,
      listen: { host: '127.0.0.1', port: 0 },
      upstream: { host: '127.0.0.1', port: upAddr.port },
      bootstrapDir,
      logger: silentLogger,
    })
    const addr = await front.listen()
    closers.push(() => front.close())
    const origin = `https://127.0.0.1:${addr.port}`

    expect(await httpsGet(`${origin}/health`, certPem)).toEqual({ status: 200, body: 'ok' })
    expect(await httpsGet(`${origin}/bootstrap/join.sh`, certPem)).toEqual({
      status: 200,
      body: '#!/bin/sh\necho ok\n',
    })
    expect((await httpsGet(`${origin}/api/login`, certPem)).status).toBe(404)
    expect((await httpsGet(`${origin}/`, certPem)).status).toBe(404)
  })

  it('P0-4: blocks POST /ts2021 pipelined HTTP smuggling when upstream does not return 101, and tunnels cleanly on 101', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-front-p04-'))
    temps.push(dir)
    const { certPem, keyPem } = createSelfSignedCert(dir)

    const upstreamReceivedPaths: string[] = []
    let allowUpgrade = false
    const upstream = createNetServer(socket => {
      let buf = ''
      let upgraded = false
      socket.on('data', chunk => {
        if (upgraded) {
          socket.write(`echo:${chunk.toString('utf8')}`)
          return
        }
        buf += chunk.toString('utf8')
        const idx = buf.indexOf('\r\n\r\n')
        if (idx === -1) return
        const head = buf.slice(0, idx)
        const rest = buf.slice(idx + 4)
        const firstLine = head.split('\r\n')[0] ?? ''
        upstreamReceivedPaths.push(firstLine)
        if (!allowUpgrade) {
          // Simulate Headscale returning 400 Bad Request with HTTP/1.1 keep-alive
          socket.write('HTTP/1.1 400 Bad Request\r\nContent-Length: 3\r\nConnection: keep-alive\r\n\r\nbad')
          buf = rest
          if (rest.includes('/api/v1/secret')) {
            upstreamReceivedPaths.push('SMUGGLED:/api/v1/secret')
          }
          return
        }
        upgraded = true
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: tailscale-control-protocol\r\nConnection: Upgrade\r\n\r\n')
        if (rest.length > 0) socket.write(`echo:${rest}`)
      })
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', () => resolve()))
    closers.push(() => new Promise<void>(resolve => upstream.close(() => resolve())))
    const upAddr = upstream.address() as { port: number }

    const front = createControlFront({
      certPem,
      keyPem,
      listen: { host: '127.0.0.1', port: 0 },
      upstream: { host: '127.0.0.1', port: upAddr.port },
      logger: silentLogger,
    })
    const addr = await front.listen()
    closers.push(() => front.close())

    // 1. Non-101 response must reject & close without ever delivering pipelined GET /api/v1/secret
    const smuggleRes = await new Promise<string>((resolve, reject) => {
      const sock = tlsConnect({ host: '127.0.0.1', port: addr.port, ca: certPem })
      const chunks: Buffer[] = []
      sock.once('secureConnect', () => {
        sock.write(
          'POST /ts2021 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade, keep-alive\r\nUpgrade: tailscale-control-protocol\r\n\r\n' +
            'GET /api/v1/secret HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n',
        )
      })
      sock.on('data', c => chunks.push(c))
      sock.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')))
      sock.on('error', reject)
    })
    expect(smuggleRes).toContain('HTTP/1.1 400')
    expect(upstreamReceivedPaths).not.toContain('SMUGGLED:/api/v1/secret')
    expect(upstreamReceivedPaths.some(line => line.includes('/api/v1/secret'))).toBe(false)

    // 2. Valid 101 response establishes bidirectional tunnel and delivers buffered head
    allowUpgrade = true
    const tunnelRes = await new Promise<string>((resolve, reject) => {
      const sock = tlsConnect({ host: '127.0.0.1', port: addr.port, ca: certPem })
      let collected = ''
      sock.once('secureConnect', () => {
        sock.write(
          'POST /ts2021 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: tailscale-control-protocol\r\n\r\nnoise-hello',
        )
      })
      sock.on('data', c => {
        collected += c.toString('utf8')
        if (collected.includes('echo:noise-hello')) {
          sock.destroy()
          resolve(collected)
        }
      })
      sock.on('error', err => {
        if (!collected.includes('echo:noise-hello')) reject(err)
      })
    })
    expect(tunnelRes).toContain('HTTP/1.1 101 Switching Protocols')
    expect(tunnelRes).toContain('echo:noise-hello')
  })

  it('P1-4: returns 400 on malformed URL without crashing and does not forward GET request bodies', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-front-p14-'))
    temps.push(dir)
    const { certPem, keyPem } = createSelfSignedCert(dir)

    let receivedBody = ''
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        receivedBody = Buffer.concat(chunks).toString('utf8')
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('ok')
      })
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', () => resolve()))
    closers.push(() => new Promise<void>(resolve => upstream.close(() => resolve())))
    const upAddr = upstream.address() as { port: number }

    const front = createControlFront({
      certPem,
      keyPem,
      listen: { host: '127.0.0.1', port: 0 },
      upstream: { host: '127.0.0.1', port: upAddr.port },
      logger: silentLogger,
    })
    const addr = await front.listen()
    closers.push(() => front.close())
    const origin = `https://127.0.0.1:${addr.port}`

    // 1. Malformed URL (`GET //[::1`) must return 400 and NOT crash server
    const malformedRes = await new Promise<string>((resolve, reject) => {
      const sock = tlsConnect({ host: '127.0.0.1', port: addr.port, ca: certPem })
      const chunks: Buffer[] = []
      sock.once('secureConnect', () => {
        sock.write('GET //[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
      })
      sock.on('data', c => chunks.push(c))
      sock.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')))
      sock.on('error', reject)
    })
    expect(malformedRes).toContain('HTTP/1.1 400')

    // 2. Server still healthy afterwards, and GET with body does not forward body upstream
    const getWithBody = await new Promise<string>((resolve, reject) => {
      const sock = tlsConnect({ host: '127.0.0.1', port: addr.port, ca: certPem })
      const chunks: Buffer[] = []
      sock.once('secureConnect', () => {
        sock.write(
          'GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 10\r\nConnection: close\r\n\r\n0123456789',
        )
      })
      sock.on('data', c => chunks.push(c))
      sock.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')))
      sock.on('error', reject)
    })
    expect(getWithBody).toContain('HTTP/1.1 200')
    expect(receivedBody).toBe('')
    expect(await httpsGet(`${origin}/health`, certPem)).toEqual({ status: 200, body: 'ok' })
  })

  it('rejects non-origin-form, dot-dot, and malformed Upgrade targets with 400', async () => {
    expect(safeParseRequestUrl('/health?v=1')?.pathname).toBe('/health')
    expect(safeParseRequestUrl('http://[::1')).toBeUndefined()
    expect(safeParseRequestUrl('http://evil.com/health')).toBeUndefined()
    expect(safeParseRequestUrl('//evil.com/health')).toBeUndefined()
    expect(safeParseRequestUrl('/foo/../health')).toBeUndefined()
    expect(safeParseRequestUrl(undefined)).toBeUndefined()

    const dir = mkdtempSync(join(tmpdir(), 'starhive-front-dotdot-'))
    temps.push(dir)
    const { certPem, keyPem } = createSelfSignedCert(dir)

    let upstreamHits = 0
    const upstream = createServer((_req, res) => {
      upstreamHits += 1
      res.writeHead(200)
      res.end('ok')
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', () => resolve()))
    closers.push(() => new Promise<void>(resolve => upstream.close(() => resolve())))
    const upAddr = upstream.address() as { port: number }

    const front = createControlFront({
      certPem,
      keyPem,
      listen: { host: '127.0.0.1', port: 0 },
      upstream: { host: '127.0.0.1', port: upAddr.port },
      logger: silentLogger,
    })
    const addr = await front.listen()
    closers.push(() => front.close())

    const sendRaw = (raw: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const sock = tlsConnect({ host: '127.0.0.1', port: addr.port, ca: certPem })
        const chunks: Buffer[] = []
        sock.once('secureConnect', () => sock.write(raw))
        sock.on('data', c => chunks.push(c))
        sock.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')))
        sock.on('error', reject)
      })

    expect(
      await sendRaw('GET /foo/../health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'),
    ).toContain('HTTP/1.1 400')
    expect(
      await sendRaw('GET http://example.com/health HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n'),
    ).toContain('HTTP/1.1 400')
    expect(
      await sendRaw(
        'POST /foo/../ts2021 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: tailscale-control-protocol\r\n\r\n',
      ),
    ).toContain('HTTP/1.1 400')
    expect(
      await sendRaw(
        'POST http://[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: tailscale-control-protocol\r\n\r\n',
      ),
    ).toContain('HTTP/1.1 400')
    expect(upstreamHits).toBe(0)
  })
})
