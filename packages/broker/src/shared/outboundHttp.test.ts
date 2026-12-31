import { generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import net, { type AddressInfo, type Socket } from 'node:net'

import { afterEach, describe, expect, it } from 'vitest'

import { openOutboundHttpStream, sendOutboundHttp } from './outboundHttp.js'

const closers: Array<() => Promise<void>> = []

afterEach(async () => {
  while (closers.length > 0) {
    await closers.pop()!().catch(() => undefined)
  }
})

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len])
  const bytes: number[] = []
  let n = len
  while (n > 0) {
    bytes.unshift(n & 0xff)
    n >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}
const derTag = (tag: number, content: Buffer): Buffer => Buffer.concat([Buffer.from([tag]), derLen(content.length), content])
const derSeq = (items: Buffer[]): Buffer => derTag(0x30, Buffer.concat(items))
const derSet = (items: Buffer[]): Buffer => derTag(0x31, Buffer.concat(items))
const derInt = (val: number | Buffer): Buffer => {
  const b = typeof val === 'number' ? Buffer.from([val]) : val
  return derTag(0x02, (b[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.from([0]), b]) : b)
}
const derBitString = (b: Buffer): Buffer => derTag(0x03, Buffer.concat([Buffer.from([0]), b]))
const derOid = (oid: number[]): Buffer => {
  const out = [oid[0]! * 40 + oid[1]!]
  for (let i = 2; i < oid.length; i += 1) {
    let v = oid[i]!
    const enc = [v & 0x7f]
    v >>= 7
    while (v > 0) {
      enc.unshift((v & 0x7f) | 0x80)
      v >>= 7
    }
    out.push(...enc)
  }
  return derTag(0x06, Buffer.from(out))
}
const derUtcTime = (d: Date): Buffer => {
  const p = (n: number): string => String(n).padStart(2, '0')
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
  return derTag(0x17, Buffer.from(s, 'ascii'))
}

/** 纯内存生成 127.0.0.1 / localhost 自签名 Ed25519 TLS 证书（无需 openssl）。 */
function makeLoopbackTlsCert(): { keyPem: string; certPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const alg = derSeq([derOid([1, 3, 101, 112])])
  const serial = randomBytes(16)
  serial[0] = (serial[0]! & 0x7f) | 0x01
  const name = derSeq([derSet([derSeq([derOid([2, 5, 4, 3]), derTag(0x0c, Buffer.from('127.0.0.1'))])])])
  const san = derSeq([
    derTag(0x82, Buffer.from('localhost', 'ascii')),
    derTag(0x87, Buffer.from([127, 0, 0, 1])),
  ])
  const ext = (oid: number[], crit: boolean, val: Buffer): Buffer =>
    derSeq([derOid(oid), ...(crit ? [derTag(0x01, Buffer.from([0xff]))] : []), derTag(0x04, val)])
  const extensions = derSeq([
    ext([2, 5, 29, 19], true, derSeq([derTag(0x01, Buffer.from([0xff]))])),
    ext([2, 5, 29, 17], false, san),
  ])
  const now = new Date(Date.now() - 60_000)
  const until = new Date(Date.now() + 86_400_000)
  const tbs = derSeq([derTag(0xa0, derInt(2)), derInt(serial), alg, name, derSeq([derUtcTime(now), derUtcTime(until)]), name, spki, derTag(0xa3, extensions)])
  const sig = cryptoSign(null, tbs, privateKey)
  const b64 = derSeq([tbs, alg, derBitString(sig)]).toString('base64')
  const certPem = `-----BEGIN CERTIFICATE-----\n${(b64.match(/.{1,64}/g) ?? [b64]).join('\n')}\n-----END CERTIFICATE-----\n`
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  return { keyPem, certPem }
}

async function startHttpServer(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = http.createServer(handler)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port
  closers.push(() => new Promise<void>(r => { server.closeAllConnections?.(); server.close(() => r()) }))
  return { server, port, url: `http://127.0.0.1:${port}` }
}

async function startHttpsServer(
  tlsCert: { keyPem: string; certPem: string },
  handler: (req: IncomingMessage, res: ServerResponse) => void,
) {
  const server = https.createServer({ key: tlsCert.keyPem, cert: tlsCert.certPem }, handler)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port
  closers.push(() => new Promise<void>(r => { server.closeAllConnections?.(); server.close(() => r()) }))
  return { server, port, url: `https://127.0.0.1:${port}` }
}

async function startMockSocks5Proxy(options?: {
  username?: string
  password?: string
  hangHandshake?: boolean
}) {
  const seenTargets: Array<{ atyp: number; host: string; port: number }> = []
  let closedClientSockets = 0
  const sockets = new Set<Socket>()
  const requireAuth = options?.username !== undefined
  const server = net.createServer(client => {
    sockets.add(client)
    let stage: 'greeting' | 'auth' | 'request' | 'tunnel' = 'greeting'
    let buf: Buffer = Buffer.alloc(0)
    let upstream: Socket | null = null

    const onData = (chunk: Buffer): void => {
      if (stage === 'tunnel' || options?.hangHandshake === true) return
      buf = buf.byteLength === 0 ? chunk : Buffer.concat([buf, chunk])
      while (true) {
        if (stage === 'greeting') {
          if (buf.byteLength < 2) return
          const n = buf[1] ?? 0
          if (buf.byteLength < 2 + n) return
          const methods = buf.subarray(2, 2 + n)
          buf = buf.subarray(2 + n)
          if (requireAuth && methods.includes(0x02)) { stage = 'auth'; client.write(Buffer.from([0x05, 0x02])) }
          else if (!requireAuth && methods.includes(0x00)) { stage = 'request'; client.write(Buffer.from([0x05, 0x00])) }
          else { client.end(Buffer.from([0x05, 0xff])); return }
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
          if (u === options?.username && p === options?.password) { stage = 'request'; client.write(Buffer.from([0x01, 0x00])) }
          else { client.end(Buffer.from([0x01, 0x01])); return }
          continue
        }
        if (stage === 'request') {
          if (buf.byteLength < 4) return
          const atyp = buf[3]!
          let host = ''
          let portOffset = 0
          if (atyp === 0x01) {
            if (buf.byteLength < 10) return
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
            portOffset = 8
          } else if (atyp === 0x03) {
            if (buf.byteLength < 5) return
            const len = buf[4]!
            if (buf.byteLength < 5 + len + 2) return
            host = buf.subarray(5, 5 + len).toString('utf8')
            portOffset = 5 + len
          } else {
            client.end(Buffer.from([0x05, 0x08, 0, 1, 0, 0, 0, 0, 0, 0])); return
          }
          const port = buf.readUInt16BE(portOffset)
          const leftover = buf.subarray(portOffset + 2)
          buf = Buffer.alloc(0)
          stage = 'tunnel'
          seenTargets.push({ atyp, host, port })
          client.off('data', onData)
          const connectHost = host === 'localhost' ? '127.0.0.1' : host
          upstream = net.connect(port, connectHost, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
            if (leftover.byteLength > 0) upstream?.write(leftover)
            client.pipe(upstream!)
            upstream!.pipe(client)
          })
          upstream.on('error', () => client.end(Buffer.from([0x05, 0x05, 0, 1, 0, 0, 0, 0, 0, 0])))
          return
        }
      }
    }
    client.on('data', onData)
    client.on('close', () => {
      closedClientSockets += 1
      sockets.delete(client)
      upstream?.destroy()
    })
    client.on('error', () => upstream?.destroy())
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port
  closers.push(() => new Promise<void>(r => {
    for (const s of sockets) s.destroy()
    server.close(() => r())
  }))
  return { port, seenTargets, closedCount: () => closedClientSockets }
}

describe('shared/outboundHttp 9-contract matrix', () => {
  it('1. Direct HTTP/HTTPS GET & POST', async () => {
    const tlsCert = makeLoopbackTlsCert()
    const httpSrv = await startHttpServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c as Buffer))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ method: req.method, path: req.url, body: Buffer.concat(chunks).toString('utf8') }))
      })
    })
    const httpsSrv = await startHttpsServer(tlsCert, (req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`secure:${req.url}`)
    })

    const r1 = await sendOutboundHttp({ method: 'POST', url: `${httpSrv.url}/echo`, body: 'hello-direct', timeoutMs: 3_000 })
    expect(r1.status).toBe(200)
    expect(JSON.parse(r1.body.toString('utf8'))).toEqual({ method: 'POST', path: '/echo', body: 'hello-direct' })

    const r2 = await sendOutboundHttp({ method: 'GET', url: `${httpsSrv.url}/tls-ok`, ca: tlsCert.certPem, timeoutMs: 3_000 })
    expect(r2.status).toBe(200)
    expect(r2.body.toString('utf8')).toBe('secure:/tls-ok')
  })

  it('2. Plain HTTP over HTTP proxy with Proxy-Authorization', async () => {
    let seenProxyAuth = ''
    let seenRequestUri = ''
    const proxy = await startHttpServer((req, res) => {
      seenProxyAuth = String(req.headers['proxy-authorization'] ?? '')
      seenRequestUri = req.url ?? ''
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('via-http-proxy')
    })

    const res = await sendOutboundHttp({
      method: 'GET',
      url: 'http://upstream.example/v1/items?a=1',
      proxyUrl: `http://alice:p%40ssword@127.0.0.1:${proxy.port}`,
      timeoutMs: 3_000,
    })
    expect(res.status).toBe(200)
    expect(res.body.toString('utf8')).toBe('via-http-proxy')
    expect(seenRequestUri).toBe('http://upstream.example/v1/items?a=1')
    expect(seenProxyAuth).toBe(`Basic ${Buffer.from('alice:p@ssword').toString('base64')}`)
  })

  it('3. HTTPS over HTTP CONNECT proxy with Proxy-Authorization and TLS verification', async () => {
    const tlsCert = makeLoopbackTlsCert()
    const httpsSrv = await startHttpsServer(tlsCert, (req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`connect-tls:${req.url}`)
    })
    let connectAuth = ''
    let connectTarget = ''
    const tunnelSockets = new Set<Socket>()
    const proxySrv = http.createServer((_req, res) => res.writeHead(405).end())
    proxySrv.on('connect', (req, clientSocket: Socket, head) => {
      tunnelSockets.add(clientSocket)
      connectTarget = req.url ?? ''
      connectAuth = String(req.headers['proxy-authorization'] ?? '')
      const [host, portStr] = connectTarget.split(':')
      const upstream = net.connect(Number(portStr), host!, () => {
        tunnelSockets.add(upstream)
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) upstream.write(head)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
      })
      clientSocket.on('close', () => { tunnelSockets.delete(clientSocket); upstream.destroy() })
      upstream.on('close', () => { tunnelSockets.delete(upstream); clientSocket.destroy() })
      upstream.on('error', () => clientSocket.destroy())
      clientSocket.on('error', () => upstream.destroy())
    })
    await new Promise<void>(r => proxySrv.listen(0, '127.0.0.1', () => r()))
    const proxyPort = (proxySrv.address() as AddressInfo).port
    closers.push(() => new Promise<void>(r => {
      for (const s of tunnelSockets) s.destroy()
      tunnelSockets.clear()
      proxySrv.closeAllConnections?.()
      proxySrv.close(() => r())
    }))

    const res = await sendOutboundHttp({
      method: 'GET',
      url: `${httpsSrv.url}/secret`,
      proxyUrl: `http://bob:connectSecret@127.0.0.1:${proxyPort}`,
      ca: tlsCert.certPem,
      timeoutMs: 3_000,
    })
    expect(res.status).toBe(200)
    expect(res.body.toString('utf8')).toBe('connect-tls:/secret')
    expect(connectTarget).toBe(`127.0.0.1:${httpsSrv.port}`)
    expect(connectAuth).toBe(`Basic ${Buffer.from('bob:connectSecret').toString('base64')}`)
  })

  it('4. HTTP & HTTPS over SOCKS5 and SOCKS5h with username/password auth', async () => {
    const tlsCert = makeLoopbackTlsCert()
    const httpSrv = await startHttpServer((_req, res) => {
      res.writeHead(200).end('socks-http-ok')
    })
    const httpsSrv = await startHttpsServer(tlsCert, (_req, res) => {
      res.writeHead(200).end('socks-https-ok')
    })
    const socks = await startMockSocks5Proxy({ username: 'carol', password: 'socksPass#1' })

    const rHttp = await sendOutboundHttp({
      url: `http://localhost:${httpSrv.port}/ping`,
      proxyUrl: `socks5h://carol:socksPass%231@127.0.0.1:${socks.port}`,
      timeoutMs: 3_000,
    })
    expect(rHttp.status).toBe(200)
    expect(rHttp.body.toString('utf8')).toBe('socks-http-ok')
    expect(socks.seenTargets[0]).toEqual({ atyp: 0x03, host: 'localhost', port: httpSrv.port })

    const rHttps = await sendOutboundHttp({
      url: `${httpsSrv.url}/tls`,
      proxyUrl: `socks5://carol:socksPass%231@127.0.0.1:${socks.port}`,
      ca: tlsCert.certPem,
      timeoutMs: 3_000,
    })
    expect(rHttps.status).toBe(200)
    expect(rHttps.body.toString('utf8')).toBe('socks-https-ok')
    expect(socks.seenTargets[1]).toEqual({ atyp: 0x01, host: '127.0.0.1', port: httpsSrv.port })
  })

  it('5. Cross-origin redirect strips all 6 sensitive headers, re-evaluates proxy, respects validateRedirectUrl & redirect=error', async () => {
    let destHeaders: http.IncomingHttpHeaders = {}
    const dest = await startHttpServer((req, res) => {
      destHeaders = req.headers
      res.writeHead(200).end('reached-dest')
    })
    const src = await startHttpServer((req, res) => {
      if (req.url === '/hop') {
        res.writeHead(302, { location: `${dest.url}/final` }).end()
        return
      }
      res.writeHead(302, { location: '/hop' }).end()
    })

    const resolvedUrls: string[] = []
    const res = await sendOutboundHttp({
      url: `${src.url}/hop`,
      headers: {
        Authorization: 'Bearer tok',
        'Proxy-Authorization': 'Basic abc',
        Cookie: 'sid=123',
        'X-Api-Key': 'key-1',
        'Private-Token': 'gl-1',
        'X-Gitlab-Token': 'gl-2',
        'X-Safe-Header': 'keep-me',
      },
      resolveProxyForUrl: u => { resolvedUrls.push(u); return undefined },
      timeoutMs: 3_000,
    })
    expect(res.status).toBe(200)
    expect(res.finalUrl).toBe(`${dest.url}/final`)
    expect(resolvedUrls).toEqual([`${src.url}/hop`, `${dest.url}/final`])
    for (const h of ['authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'private-token', 'x-gitlab-token']) {
      expect(destHeaders[h]).toBeUndefined()
    }
    expect(destHeaders['x-safe-header']).toBe('keep-me')

    await expect(
      sendOutboundHttp({ url: `${src.url}/hop`, redirect: 'error', timeoutMs: 3_000 }),
    ).rejects.toThrow(/redirect/i)

    await expect(
      sendOutboundHttp({
        url: `${src.url}/hop`,
        validateRedirectUrl: next => { throw new Error(`blocked:${next.hostname}`) },
        timeoutMs: 3_000,
      }),
    ).rejects.toThrow(/blocked:127\.0\.0\.1/)
  })

  it('6. Refuses HTTPS -> HTTP protocol downgrade on redirect', async () => {
    const tlsCert = makeLoopbackTlsCert()
    const httpDest = await startHttpServer((_req, res) => res.writeHead(200).end('should-not-reach'))
    const httpsSrc = await startHttpsServer(tlsCert, (_req, res) => {
      res.writeHead(302, { location: `${httpDest.url}/downgraded` }).end()
    })

    await expect(
      sendOutboundHttp({
        url: `${httpsSrc.url}/start`,
        ca: tlsCert.certPem,
        timeoutMs: 3_000,
      }),
    ).rejects.toThrow(/downgrade/i)
  })

  it('7. Enforces bounded full mode (abort on overflow) and tail mode (sliding tail + truncated)', async () => {
    const srv = await startHttpServer((req, res) => {
      if (req.url === '/stream-big') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        for (let i = 0; i < 16; i += 1) res.write('A'.repeat(1024))
        res.end('TAIL_END_MARKER')
        return
      }
      res.writeHead(200, { 'content-length': '999999' }).end('x')
    })

    await expect(
      sendOutboundHttp({ url: `${srv.url}/declared-big`, responseMode: 'full', maxBytes: 1024 }),
    ).rejects.toThrow(/exceeded 1024 bytes limit/i)

    await expect(
      sendOutboundHttp({ url: `${srv.url}/stream-big`, responseMode: 'full', maxBytes: 2048 }),
    ).rejects.toThrow(/exceeded 2048 bytes limit/i)

    const tail = await sendOutboundHttp({ url: `${srv.url}/stream-big`, responseMode: 'tail', maxBytes: 1024 })
    expect(tail.status).toBe(200)
    expect(tail.truncated).toBe(true)
    expect(tail.body.byteLength).toBe(1024)
    expect(tail.body.toString('utf8').endsWith('TAIL_END_MARKER')).toBe(true)
  })

  it('8. AbortSignal cancels SOCKS5 handshake & in-flight stream immediately with idempotent dispose', async () => {
    const hangingSocks = await startMockSocks5Proxy({ hangHandshake: true })
    const ac1 = new AbortController()
    setTimeout(() => ac1.abort(new Error('cancel-socks-handshake')), 40)

    const t0 = Date.now()
    await expect(
      sendOutboundHttp({
        url: 'http://example.invalid/api',
        proxyUrl: `socks5h://127.0.0.1:${hangingSocks.port}`,
        timeoutMs: 5_000,
        signal: ac1.signal,
      }),
    ).rejects.toThrow(/cancel-socks-handshake/)
    expect(Date.now() - t0).toBeLessThan(1_000)

    await new Promise(r => setTimeout(r, 40))
    expect(hangingSocks.closedCount()).toBeGreaterThanOrEqual(1)

    const slowSrv = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.write('first-chunk')
    })
    const ac2 = new AbortController()
    const handle = await openOutboundHttpStream({ url: `${slowSrv.url}/slow`, signal: ac2.signal })
    handle.dispose()
    handle.dispose() // idempotent
    expect(handle.stream.destroyed).toBe(true)
  })

  it('9. Redacts URL credentials from error messages', async () => {
    await expect(
      sendOutboundHttp({ url: 'ftp://secretUser:UltraSecretPass99@example.invalid/file' }),
    ).rejects.toSatisfy(
      (err: Error) => !err.message.includes('UltraSecretPass99') && !err.message.includes('secretUser'),
    )

    await expect(
      sendOutboundHttp({
        url: 'https://secretUser:TopSecretToken88@bad host/path',
      }),
    ).rejects.toSatisfy(
      (err: Error) => !err.message.includes('TopSecretToken88') && !err.message.includes('secretUser'),
    )
  })
})
