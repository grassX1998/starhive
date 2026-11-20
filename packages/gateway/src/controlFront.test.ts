import { createServer } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Socket } from 'node:net'

import { afterEach, describe, expect, it } from 'vitest'

import { createControlFront } from './controlFront.js'
import { initTls } from './tls.js'
import { httpsCall, onCleanup, runCleanup, tempDir } from './tls-test-utils.js'
import { silentLogger } from './types.js'

afterEach(async () => {
  await runCleanup()
})

interface Harness {
  frontUrl: string
  ca: string
}

async function startFront(bootstrapDir?: string): Promise<Harness> {
  const root = tempDir('starhive-front-root-')
  const caDir = tempDir('starhive-front-ca-')
  initTls({ root, caDir, sans: ['127.0.0.1'] })
  const ca = readFileSync(join(root, 'state', 'tls', 'ca.crt'), 'utf8')
  const keyPem = readFileSync(join(root, 'state', 'tls', 'server.key'), 'utf8')
  const certPem = readFileSync(join(root, 'state', 'tls', 'server.crt'), 'utf8')

  const upstream = createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
      return
    }
    if (req.url === '/key') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ publicKey: 'upstream-key' }))
      return
    }
    if (req.url === '/machine/ping-response' && req.method === 'HEAD') {
      res.writeHead(204)
      res.end()
      return
    }
    res.writeHead(404)
    res.end('no')
  })
  const upstreamSockets = new Set<Socket>()
  upstream.on('upgrade', (req, socket: Socket) => {
    upstreamSockets.add(socket)
    socket.on('close', () => upstreamSockets.delete(socket))
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: tailscale-control-protocol\r\nConnection: Upgrade\r\nX-Upstream-Seen: ${req.headers['x-tailscale-handshake'] ?? ''}\r\n\r\n`,
    )
    socket.on('data', chunk => socket.write(chunk))
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  onCleanup(() => {
    for (const socket of upstreamSockets) socket.destroy()
    upstreamSockets.clear()
    return new Promise<void>(resolve => upstream.close(() => resolve()))
  })
  const address = upstream.address()
  if (address === null || typeof address === 'string') throw new Error('upstream did not bind')

  const front = createControlFront({
    listen: { host: '127.0.0.1', port: 0 },
    upstream: { host: '127.0.0.1', port: address.port },
    keyPem,
    certPem,
    ...(bootstrapDir !== undefined ? { bootstrapDir } : {}),
    logger: silentLogger,
  })
  const bound = await front.listen()
  onCleanup(() => front.close())
  return { frontUrl: `https://127.0.0.1:${bound.port}`, ca }
}

describe('control front', () => {
  it('proxies only whitelisted control paths and 404s everything else', async () => {
    const { frontUrl, ca } = await startFront()

    const health = await httpsCall(`${frontUrl}/health`, { ca })
    expect(health.status).toBe(200)
    expect(health.body.toString('utf8')).toBe('ok')

    const key = await httpsCall(`${frontUrl}/key`, { ca })
    expect(key.status).toBe(200)
    expect(JSON.parse(key.body.toString('utf8'))).toEqual({ publicKey: 'upstream-key' })

    const ping = await httpsCall(`${frontUrl}/machine/ping-response`, { method: 'HEAD', ca })
    expect(ping.status).toBe(204)

    for (const path of ['/api/v1/apikey', '/', '/register/x', '/swagger']) {
      const response = await httpsCall(`${frontUrl}${path}`, { ca })
      expect(response.status, path).toBe(404)
    }

    const wrongMethod = await httpsCall(`${frontUrl}/key`, { method: 'POST', ca })
    expect(wrongMethod.status).toBe(404)
  })

  it('serves regular files under the bootstrap dir and rejects traversal/symlinks', async () => {
    const bootstrapDir = tempDir('starhive-front-bootstrap-')
    writeFileSync(join(bootstrapDir, 'join.sh'), '#!/bin/sh\nexit 0\n')
    const outside = tempDir('starhive-front-outside-')
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    symlinkSync(join(outside, 'secret.txt'), join(bootstrapDir, 'link.txt'))

    const { frontUrl, ca } = await startFront(bootstrapDir)
    const ok = await httpsCall(`${frontUrl}/bootstrap/join.sh`, { ca })
    expect(ok.status).toBe(200)
    expect(ok.headers['content-type']).toContain('x-shellscript')
    expect(ok.body.toString('utf8')).toContain('exit 0')

    const traversal = await httpsCall(`${frontUrl}/bootstrap/../outside/secret.txt`, { ca })
    expect(traversal.status).toBe(404)
    const symlink = await httpsCall(`${frontUrl}/bootstrap/link.txt`, { ca })
    expect(symlink.status).toBe(404)
    const missing = await httpsCall(`${frontUrl}/bootstrap/nope.sh`, { ca })
    expect(missing.status).toBe(404)
  })

  it('streams bootstrap packages larger than the old 8 MiB limit intact', async () => {
    const bootstrapDir = tempDir('starhive-front-bootstrap-big-')
    const big = Buffer.alloc(20 * 1024 * 1024)
    for (let i = 0; i < big.length; i += 4096) big[i] = i % 251
    writeFileSync(join(bootstrapDir, 'tailscale.tgz'), big)

    const { frontUrl, ca } = await startFront(bootstrapDir)
    const response = await httpsCall(`${frontUrl}/bootstrap/tailscale.tgz`, { ca })
    expect(response.status).toBe(200)
    expect(Number(response.headers['content-length'])).toBe(big.length)
    expect(response.body.equals(big)).toBe(true)
  })

  it('passes /ts2021 upgrades through, preserving control headers and bytes', async () => {
    const { frontUrl, ca } = await startFront()
    const response = await new Promise<{ status: number; headers: Record<string, string>; socket: Socket }>(
      (resolve, reject) => {
        const req = httpsRequest(
          `${frontUrl}/ts2021`,
          {
            method: 'POST',
            ca,
            headers: {
              connection: 'Upgrade',
              upgrade: 'tailscale-control-protocol',
              'x-tailscale-handshake': 'handshake-123',
            },
          },
          res => {
            reject(new Error(`unexpected normal response ${res.statusCode}`))
          },
        )
        req.on('upgrade', (res, socket) => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers as Record<string, string>, socket })
        })
        req.on('error', reject)
        req.end()
      },
    )

    expect(response.status).toBe(101)
    expect(response.headers['x-upstream-seen']).toBe('handshake-123')

    const echoed = await new Promise<string>((resolve, reject) => {
      response.socket.once('data', chunk => resolve(chunk.toString('utf8')))
      response.socket.once('error', reject)
      response.socket.write('hello-through-upgrade')
    })
    expect(echoed).toBe('hello-through-upgrade')
    response.socket.destroy()
  })

  it('rejects non-whitelisted upgrade requests with 404', async () => {
    const { frontUrl, ca } = await startFront()
    await expect(
      new Promise((resolve, reject) => {
        const req = httpsRequest(
          `${frontUrl}/ws/ui`,
          {
            method: 'GET',
            ca,
            headers: { connection: 'Upgrade', upgrade: 'websocket' },
          },
          res => resolve(res.statusCode),
        )
        req.on('upgrade', () => reject(new Error('unexpected upgrade')))
        req.on('error', reject)
        req.end()
      }),
    ).resolves.toBe(404)
  })
})
