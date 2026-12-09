import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { request as httpsRequest } from 'node:https'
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

function rawTlsExchange(port: number, ca: string, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({ host: '127.0.0.1', port, ca }, () => {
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

  it('rejects malformed, non-origin-form, and dot-dot request targets with 400 without crashing, and drops GET bodies', async () => {
    expect(safeParseRequestUrl('/health?v=1')?.pathname).toBe('/health')
    expect(safeParseRequestUrl('http://[::1')).toBeUndefined()
    expect(safeParseRequestUrl('http://evil.com/health')).toBeUndefined()
    expect(safeParseRequestUrl('//evil.com/health')).toBeUndefined()
    expect(safeParseRequestUrl('/foo/../health')).toBeUndefined()
    expect(safeParseRequestUrl(undefined)).toBeUndefined()

    const dir = mkdtempSync(join(tmpdir(), 'starhive-front-hardening-'))
    temps.push(dir)
    const { certPem, keyPem } = createSelfSignedCert(dir)

    const seenUpstream: Array<{ method: string; url: string; body: string; contentLength?: string }> = []
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        seenUpstream.push({
          method: req.method ?? '',
          url: req.url ?? '',
          body: Buffer.concat(chunks).toString('utf8'),
          contentLength: req.headers['content-length'],
        })
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('ok')
      })
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', () => resolve()))
    closers.push(() => new Promise(resolve => upstream.close(() => resolve())))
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

    // Malformed absolute URL on normal request -> 400, process stays healthy
    const badReqRes = await rawTlsExchange(
      addr.port,
      certPem,
      'GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
    )
    expect(badReqRes).toContain('HTTP/1.1 400 ')

    // Malformed URL on Upgrade request -> 400, process stays healthy
    const badUpgradeRes = await rawTlsExchange(
      addr.port,
      certPem,
      'POST http://[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: tailscale-control-protocol\r\n\r\n',
    )
    expect(badUpgradeRes).toContain('HTTP/1.1 400 ')

    // Path containing '..' -> 400, never reaches upstream
    const dotDotRes = await rawTlsExchange(
      addr.port,
      certPem,
      'GET /foo/../health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
    )
    expect(dotDotRes).toContain('HTTP/1.1 400 ')

    // Dot-dot on Upgrade request -> 400
    const dotDotUpgradeRes = await rawTlsExchange(
      addr.port,
      certPem,
      'POST /foo/../ts2021 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: tailscale-control-protocol\r\n\r\n',
    )
    expect(dotDotUpgradeRes).toContain('HTTP/1.1 400 ')

    // Non-'/' origin-form request -> 400
    const absFormRes = await rawTlsExchange(
      addr.port,
      certPem,
      'GET http://example.com/health HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n',
    )
    expect(absFormRes).toContain('HTTP/1.1 400 ')

    expect(seenUpstream).toHaveLength(0)

    // GET request carrying a body must NOT pipe body to upstream
    const getWithBodyRes = await rawTlsExchange(
      addr.port,
      certPem,
      'GET /health?probe=1 HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 12\r\nConnection: close\r\n\r\nsmuggledbody',
    )
    expect(getWithBodyRes).toContain('HTTP/1.1 200 ')
    expect(seenUpstream).toHaveLength(1)
    expect(seenUpstream[0]).toEqual({
      method: 'GET',
      url: '/health?probe=1',
      body: '',
      contentLength: undefined,
    })

    // Server still responds normally after all malformed requests
    expect(await httpsGet(`${origin}/health`, certPem)).toEqual({ status: 200, body: 'ok' })
  })
})
