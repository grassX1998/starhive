import { request } from 'node:http'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GatewayStatusServer } from './status.js'
import { exchange, startEchoServer, startTestRelay } from './test-helpers.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'starhive-gateway-status-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function requestStatus(
  socketPath: string,
  method = 'GET',
  statusPath = '/status',
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: statusPath, method }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () =>
        resolve({ statusCode: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
      )
    })
    req.on('error', reject)
    req.end()
  })
}

describe('local status UDS', () => {
  it('serves read-only status JSON over a 0600 socket, with no admin endpoints', async () => {
    const backend = await startEchoServer()
    const relay = await startTestRelay(backend.port)
    cleanups.push(relay.close, backend.close)

    const dir = await tempDir()
    const socketPath = path.join(dir, 'state', 'gateway.sock')
    const status = new GatewayStatusServer({
      socketPath,
      relay: relay.relay,
      gatewayId: relay.config.gatewayId,
      gatewayVersion: '9.9.9',
    })
    cleanups.push(() => status.stop())
    await status.start()

    const info = await stat(socketPath)
    expect(info.isSocket()).toBe(true)
    expect(info.mode & 0o777).toBe(0o600)
    const parent = await stat(path.dirname(socketPath))
    expect(parent.mode & 0o777).toBe(0o700)

    const echoed = await exchange(relay.port, Buffer.from('status probe'))
    expect(echoed.toString('utf8')).toBe('status probe')

    const response = await requestStatus(socketPath)
    expect(response.statusCode).toBe(200)
    const report = JSON.parse(response.body) as {
      schemaVersion: number
      gatewayId: string
      gatewayVersion: string
      listeners: Array<{ routeId: string; service: string; counters: { bytesIn: number } }>
      totals: { accepted: number; bytesIn: number }
      limits: { maxConnections: number }
      bufferedBytes: number
    }
    expect(report.schemaVersion).toBe(1)
    expect(report.gatewayId).toBe('gw_test')
    expect(report.gatewayVersion).toBe('9.9.9')
    expect(report.listeners).toHaveLength(1)
    expect(report.listeners[0]!.routeId).toBe('route_test')
    expect(report.totals.accepted).toBe(1)
    expect(report.totals.bytesIn).toBe('status probe'.length)
    expect(report.limits.maxConnections).toBeGreaterThan(0)
    expect(report.bufferedBytes).toBe(0)
    expect(response.body).not.toContain('status probe')

    const rejected = await requestStatus(socketPath, 'POST')
    expect(rejected.statusCode).toBe(405)
    const missing = await requestStatus(socketPath, 'GET', '/admin/stop')
    expect(missing.statusCode).toBe(404)

    await status.stop()
    await expect(stat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses to clobber a non-socket path', async () => {
    const backend = await startEchoServer()
    const relay = await startTestRelay(backend.port)
    cleanups.push(relay.close, backend.close)

    const dir = await tempDir()
    const socketPath = path.join(dir, 'gateway.sock')
    await writeFile(socketPath, 'not a socket')
    const status = new GatewayStatusServer({
      socketPath,
      relay: relay.relay,
      gatewayId: relay.config.gatewayId,
    })
    await expect(status.start()).rejects.toMatchObject({ code: 'STATUS_PATH_IN_USE' })
  })
})
