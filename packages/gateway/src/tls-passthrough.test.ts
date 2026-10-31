import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer as createTlsServer, connect as connectTls, type TLSSocket } from 'node:tls'
import { afterEach, describe, expect, it } from 'vitest'
import { startTestRelay, waitPeerGone, withTimeout } from './test-helpers.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const fixture = async (name: string): Promise<string> =>
  readFile(new URL(`./test-fixtures/tls/${name}`, import.meta.url), 'utf8')

async function startMutualTlsServer(): Promise<{
  port: number
  close(): Promise<void>
  peerCn: () => string | null
}> {
  const [key, cert, ca] = await Promise.all([
    fixture('server.key'),
    fixture('server.crt'),
    fixture('ca.crt'),
  ])
  let seenCn: string | null = null
  const server = createTlsServer(
    { key, cert, ca, requestCert: true, rejectUnauthorized: true },
    (socket) => {
      const peer = socket.getPeerCertificate()
      seenCn = typeof peer.subject?.CN === 'string' ? peer.subject.CN : null
      socket.write(`peer=${seenCn ?? 'none'}\n`)
      socket.end()
    },
  )
  server.on('tlsClientError', () => undefined)
  const sockets = new Set<import('node:net').Socket>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (typeof address !== 'object' || address === null) throw new Error('missing TLS server address')
  return {
    port: address.port,
    peerCn: () => seenCn,
    async close() {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function connectClient(port: number): Promise<TLSSocket> {
  const [ca, cert, key] = await Promise.all([
    fixture('ca.crt'),
    fixture('client.crt'),
    fixture('client.key'),
  ])
  const socket = connectTls({ host: '127.0.0.1', port, ca, cert, key, servername: 'localhost' })
  socket.on('error', () => undefined)
  return socket
}

describe('mTLS passthrough', () => {
  it('carries a mutual-TLS session end to end without terminating or inspecting it', async () => {
    const backend = await startMutualTlsServer()
    const relay = await startTestRelay(backend.port, { service: 'mtls' })
    cleanups.push(relay.close, backend.close)

    // Gateway config is a plain TCP route: no certificates or TLS options.
    const configText = JSON.stringify(relay.config)
    expect(configText).not.toContain('BEGIN CERTIFICATE')
    expect(configText).not.toContain('PRIVATE KEY')

    const client = await connectClient(relay.port)
    const chunks: Buffer[] = []
    client.on('data', (chunk) => chunks.push(chunk))
    await withTimeout(once(client, 'secureConnect'), 5_000, 'client TLS handshake')
    await withTimeout(once(client, 'end'), 5_000, 'TLS response end')

    expect(Buffer.concat(chunks).toString('utf8')).toBe('peer=starhive-test-device\n')
    expect(backend.peerCn()).toBe('starhive-test-device')

    const snapshot = relay.relay.snapshot()
    expect(snapshot.totals.bytesIn).toBeGreaterThan(0)
    expect(snapshot.totals.bytesOut).toBeGreaterThan(0)
    // Logs must not leak handshake/certificate bytes.
    expect(JSON.stringify(relay.events)).not.toContain('BEGIN')
    expect(JSON.stringify(relay.events)).not.toContain('starhive-test-device')
    client.destroy()
  })

  it('rejects a client with no certificate through the relay (server-enforced)', async () => {
    const backend = await startMutualTlsServer()
    const relay = await startTestRelay(backend.port, { service: 'mtls' })
    cleanups.push(relay.close, backend.close)

    const [ca] = await Promise.all([fixture('ca.crt')])
    const socket = connectTls({ host: '127.0.0.1', port: relay.port, ca, servername: 'localhost' })
    socket.on('error', () => undefined)
    const chunks: Buffer[] = []
    socket.on('data', (chunk) => chunks.push(chunk))
    await withTimeout(waitPeerGone(socket), 5_000, 'rejected TLS client close')
    expect(Buffer.concat(chunks).toString('utf8')).not.toContain('peer=')
    socket.destroy()
  })

  it('drops in-flight TLS sessions when the relay stops', async () => {
    const backend = await startMutualTlsServer()
    const relay = await startTestRelay(backend.port, { service: 'mtls' })
    cleanups.push(relay.close, backend.close)

    const client = await connectClient(relay.port)
    await withTimeout(once(client, 'secureConnect'), 5_000, 'client TLS handshake')

    const closed = waitPeerGone(client)
    await relay.relay.stop()
    await withTimeout(closed, 3_000, 'TLS client close after relay stop')
    client.destroy()
    expect(relay.relay.snapshot().started).toBe(false)
  })
})
