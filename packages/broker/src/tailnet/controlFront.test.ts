import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger } from '../log.js'
import { createControlFront } from './controlFront.js'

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
})
