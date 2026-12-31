import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import net, { type AddressInfo, type Socket } from 'node:net'

import { afterEach, describe, expect, it } from 'vitest'

import { buildRedirectRequest, scmHttpRequest } from './httpClient.js'

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{
  server: http.Server
  url: string
  port: number
  close: () => Promise<void>
}> {
  const server = http.createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    server,
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>(resolve => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

describe('scm/httpClient security and stability (P1-25)', () => {
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!().catch(() => undefined)
    }
  })

  it('strips Authorization, PRIVATE-TOKEN, and Cookie case-insensitively across origin changes and rejects unsupported redirect protocols', async () => {
    let seenHeaders: http.IncomingHttpHeaders = {}
    const target = await startHttpServer((req, res) => {
      seenHeaders = req.headers
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    closers.push(target.close)

    const source = await startHttpServer((req, res) => {
      if (req.url === '/redirect-origin') {
        res.writeHead(302, { Location: `${target.url}/dest` })
        res.end()
        return
      }
      if (req.url === '/redirect-file') {
        res.writeHead(302, { Location: 'file:///etc/passwd' })
        res.end()
        return
      }
      res.writeHead(404).end()
    })
    closers.push(source.close)

    const res = await scmHttpRequest({
      method: 'GET',
      url: `${source.url}/redirect-origin`,
      headers: {
        authorization: 'Bearer secret-token',
        'Private-Token': 'glpat-secret',
        Cookie: 'session=abc',
        'X-Custom': 'keep-me',
      },
      proxyMode: 'direct',
    })
    expect(res.status).toBe(200)
    expect(seenHeaders.authorization).toBeUndefined()
    expect(seenHeaders['private-token']).toBeUndefined()
    expect(seenHeaders.cookie).toBeUndefined()
    expect(seenHeaders['x-custom']).toBe('keep-me')

    // 同主机 HTTPS -> HTTP 协议降级重定向必须剥离凭证，同 origin HTTPS 相对路径保留凭证
    const downgraded = buildRedirectRequest(
      {
        method: 'GET',
        url: 'https://gitlab.example.com/api/v4/projects/1/jobs/2/trace',
        headers: {
          Authorization: 'Bearer ghp_secret',
          'PRIVATE-TOKEN': 'glpat_secret',
          Cookie: 'sid=1',
          Accept: 'text/plain',
        },
      },
      302,
      'http://gitlab.example.com/api/v4/projects/1/jobs/2/trace',
    )
    expect(downgraded.headers?.Authorization).toBeUndefined()
    expect(downgraded.headers?.['PRIVATE-TOKEN']).toBeUndefined()
    expect(downgraded.headers?.Cookie).toBeUndefined()
    expect(downgraded.headers?.Accept).toBe('text/plain')

    const sameOrigin = buildRedirectRequest(
      {
        method: 'GET',
        url: 'https://gitlab.example.com/api/v4/old',
        headers: { Authorization: 'Bearer ghp_secret' },
      },
      302,
      '/api/v4/new',
    )
    expect(sameOrigin.headers?.Authorization).toBe('Bearer ghp_secret')

    await expect(
      scmHttpRequest({
        method: 'GET',
        url: `${source.url}/redirect-file`,
        proxyMode: 'direct',
      }),
    ).rejects.toThrow(/Unsupported redirect protocol/i)
  })

  it('supports rolling tail buffer in tail mode without unbounded memory growth and rejects oversized full responses', async () => {
    const server = await startHttpServer((req, res) => {
      if (req.url === '/big-log') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        const chunk = 'X'.repeat(16 * 1024)
        for (let i = 0; i < 16; i += 1) {
          res.write(`${i}:${chunk}\n`)
        }
        res.end('FINAL_TAIL_MARKER_12345')
        return
      }
      if (req.url === '/big-json') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ pad: 'Z'.repeat(32 * 1024) }))
        return
      }
      res.writeHead(404).end()
    })
    closers.push(server.close)

    const tailRes = await scmHttpRequest({
      method: 'GET',
      url: `${server.url}/big-log`,
      proxyMode: 'direct',
      responseMode: 'tail',
      maxResponseBytes: 4096,
    })
    expect(tailRes.status).toBe(200)
    expect(tailRes.truncated).toBe(true)
    expect(Buffer.byteLength(tailRes.text, 'utf8')).toBeLessThanOrEqual(4096)
    expect(tailRes.text.endsWith('FINAL_TAIL_MARKER_12345')).toBe(true)
    expect(tailRes.json).toBeNull()

    await expect(
      scmHttpRequest({
        method: 'GET',
        url: `${server.url}/big-json`,
        proxyMode: 'direct',
        responseMode: 'full',
        maxResponseBytes: 4096,
      }),
    ).rejects.toThrow(/exceeded .* bytes limit/i)
  })

  it('rejects cleanly on premature response close instead of hanging', async () => {
    const server = await startHttpServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Length': '10000',
      })
      res.write('partial')
      // 立即销毁底层 socket 模拟连接中途断开
      res.socket?.destroy()
    })
    closers.push(server.close)

    await expect(
      scmHttpRequest({
        method: 'GET',
        url: `${server.url}/cut`,
        proxyMode: 'direct',
        timeoutMs: 3_000,
      }),
    ).rejects.toThrow()
  })

  it('destroys CONNECT proxy sockets on completion/error without leaking open tunnels', async () => {
    let peerEnded = false
    const sockets = new Set<Socket>()
    const proxyServer = http.createServer((_req, res) => {
      res.writeHead(405).end()
    })
    proxyServer.on('connect', (_req, clientSocket: Socket) => {
      sockets.add(clientSocket)
      clientSocket.on('error', () => {
        peerEnded = true
      })
      clientSocket.on('end', () => {
        peerEnded = true
        clientSocket.destroy()
      })
      clientSocket.on('close', () => {
        peerEnded = true
        sockets.delete(clientSocket)
      })
      clientSocket.resume()
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      // 延迟发送非 TLS 数据使客户端 TLS 握手失败，验证 rawSocket/tlsSocket 立即销毁并向代理发 FIN
      setTimeout(() => {
        if (!clientSocket.destroyed) clientSocket.write('NOT-TLS-DATA\r\n')
      }, 15)
    })
    await new Promise<void>(resolve => proxyServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = proxyServer.address() as AddressInfo
    closers.push(
      () =>
        new Promise<void>(resolve => {
          for (const s of sockets) s.destroy()
          sockets.clear()
          proxyServer.closeAllConnections?.()
          proxyServer.close(() => resolve())
        }),
    )

    await expect(
      scmHttpRequest({
        method: 'GET',
        url: 'https://example.invalid/api',
        proxyMode: 'proxy',
        proxyEnv: { https_proxy: `http://127.0.0.1:${addr.port}` },
        timeoutMs: 3_000,
      }),
    ).rejects.toThrow()

    await new Promise(resolve => setTimeout(resolve, 40))
    expect(peerEnded).toBe(true)
  })

  it('supports SOCKS5(h) proxy with authentication and immediate AbortSignal cancellation', async () => {
    const target = await startHttpServer((req, res) => {
      if (req.url === '/slow') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.write('{"partial":')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, via: 'socks5h' }))
    })
    closers.push(target.close)

    const socksTargets: string[] = []
    const socksSockets = new Set<Socket>()
    const socksServer = net.createServer(client => {
      socksSockets.add(client)
      let stage: 'greeting' | 'auth' | 'req' | 'tunnel' = 'greeting'
      let buf: Buffer = Buffer.alloc(0)
      let upstream: Socket | null = null
      const onData = (chunk: Buffer): void => {
        if (stage === 'tunnel') return
        buf = buf.byteLength === 0 ? chunk : Buffer.concat([buf, chunk])
        while (true) {
          if (stage === 'greeting') {
            if (buf.byteLength < 2) return
            const n = buf[1] ?? 0
            if (buf.byteLength < 2 + n) return
            buf = buf.subarray(2 + n)
            stage = 'auth'
            client.write(Buffer.from([0x05, 0x02]))
            continue
          }
          if (stage === 'auth') {
            if (buf.byteLength < 2) return
            const uLen = buf[1] ?? 0
            if (buf.byteLength < 3 + uLen) return
            const pLen = buf[2 + uLen] ?? 0
            if (buf.byteLength < 3 + uLen + pLen) return
            const u = buf.subarray(2, 2 + uLen).toString('utf8')
            const p = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8')
            buf = buf.subarray(3 + uLen + pLen)
            if (u === 'scm' && p === 'pass123') {
              stage = 'req'
              client.write(Buffer.from([0x01, 0x00]))
            } else {
              client.end(Buffer.from([0x01, 0x01]))
              return
            }
            continue
          }
          if (stage === 'req') {
            if (buf.byteLength < 5) return
            const atyp = buf[3]!
            let host = ''
            let portOffset = 0
            if (atyp === 0x01) {
              if (buf.byteLength < 10) return
              host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
              portOffset = 8
            } else if (atyp === 0x03) {
              const len = buf[4]!
              if (buf.byteLength < 5 + len + 2) return
              host = buf.subarray(5, 5 + len).toString('utf8')
              portOffset = 5 + len
            } else {
              client.end(Buffer.from([0x05, 0x08, 0, 1, 0, 0, 0, 0, 0, 0]))
              return
            }
            const port = buf.readUInt16BE(portOffset)
            const rest = buf.subarray(portOffset + 2)
            buf = Buffer.alloc(0)
            stage = 'tunnel'
            socksTargets.push(`${host}:${port}`)
            client.off('data', onData)
            upstream = net.connect(port, host === 'localhost' ? '127.0.0.1' : host, () => {
              client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
              if (rest.byteLength > 0) upstream?.write(rest)
              client.pipe(upstream!)
              upstream!.pipe(client)
            })
            upstream.on('error', () => client.destroy())
            return
          }
        }
      }
      client.on('data', onData)
      client.on('close', () => {
        socksSockets.delete(client)
        upstream?.destroy()
      })
      client.on('error', () => upstream?.destroy())
    })
    await new Promise<void>(r => socksServer.listen(0, '127.0.0.1', () => r()))
    const socksPort = (socksServer.address() as AddressInfo).port
    closers.push(
      () =>
        new Promise<void>(r => {
          for (const s of socksSockets) s.destroy()
          socksServer.close(() => r())
        }),
    )

    const res = await scmHttpRequest({
      method: 'GET',
      url: `http://localhost:${target.port}/ok`,
      proxyMode: 'proxy',
      proxyEnv: { ALL_PROXY: `socks5h://scm:pass123@127.0.0.1:${socksPort}` },
      timeoutMs: 3_000,
    })
    expect(res.status).toBe(200)
    expect(res.json).toEqual({ ok: true, via: 'socks5h' })
    expect(socksTargets).toContain(`localhost:${target.port}`)

    const ac = new AbortController()
    setTimeout(() => ac.abort(new Error('scm-abort-test')), 50)
    const started = Date.now()
    await expect(
      scmHttpRequest({
        method: 'GET',
        url: `http://localhost:${target.port}/slow`,
        proxyMode: 'proxy',
        proxyEnv: { ALL_PROXY: `socks5h://scm:pass123@127.0.0.1:${socksPort}` },
        timeoutMs: 5_000,
        signal: ac.signal,
      }),
    ).rejects.toThrow(/scm-abort-test/)
    expect(Date.now() - started).toBeLessThan(1_000)
  })
})
