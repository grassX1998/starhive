import http from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, describe, expect, it } from 'vitest'

import { fetchBrokerReleaseHttp } from './httpClient.js'

describe('fetchBrokerReleaseHttp timeout enforcement', () => {
  const servers: http.Server[] = []

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!
      srv.closeAllConnections?.()
      await new Promise<void>(resolve => srv.close(() => resolve()))
    }
  })

  it('aborts hung TLS handshake through an HTTP CONNECT proxy within timeoutMs and destroys sockets', async () => {
    let clientSocketEnded = false
    const proxyServer = http.createServer()
    proxyServer.on('connect', (_req, clientSocket) => {
      // Respond 200 Connection Established, drain incoming TLS ClientHello, then stall ServerHello forever.
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      clientSocket.resume()
      clientSocket.on('end', () => {
        clientSocketEnded = true
        clientSocket.destroy()
      })
      clientSocket.on('close', () => {
        clientSocketEnded = true
      })
    })
    servers.push(proxyServer)

    await new Promise<void>(resolve => proxyServer.listen(0, '127.0.0.1', () => resolve()))
    const port = (proxyServer.address() as AddressInfo).port

    const startedAt = Date.now()
    await expect(
      fetchBrokerReleaseHttp({
        url: 'https://example.invalid/starhive-release.tgz',
        proxyUrl: `http://127.0.0.1:${port}`,
        timeoutMs: 250,
        fallbackOnProxyError: false,
      }),
    ).rejects.toThrow(/timed out/i)
    const elapsed = Date.now() - startedAt
    expect(elapsed).toBeLessThan(2_000)

    // Give socket FIN/RST a brief tick to propagate
    const deadline = Date.now() + 1_000
    while (!clientSocketEnded && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    expect(clientSocketEnded).toBe(true)
  })

  it('aborts stalled response body stream within timeoutMs', async () => {
    const slowServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.write('partial-chunk')
      // Never end response
    })
    servers.push(slowServer)

    await new Promise<void>(resolve => slowServer.listen(0, '127.0.0.1', () => resolve()))
    const port = (slowServer.address() as AddressInfo).port

    const startedAt = Date.now()
    await expect(
      fetchBrokerReleaseHttp({
        url: `http://127.0.0.1:${port}/stalled`,
        timeoutMs: 250,
        proxyEnv: {},
      }),
    ).rejects.toThrow(/timed out/i)
    expect(Date.now() - startedAt).toBeLessThan(2_000)
  })
})
