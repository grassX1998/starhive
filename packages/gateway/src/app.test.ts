import { request } from 'node:http'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startGateway, parseGatewayArgs } from './app.js'
import { writeGatewayConfigAtomic } from './config.js'
import {
  exchange,
  getFreePort,
  makeConfig,
  makeListener,
  startEchoServer,
} from './test-helpers.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'starhive-gateway-app-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function requestStatus(socketPath: string): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/status', method: 'GET' }, (response) => {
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

describe('gateway CLI arguments', () => {
  it('parses --config/--status-socket in both forms and reports errors', () => {
    expect(parseGatewayArgs(['--config', '/etc/gw.json'])).toMatchObject({
      configPath: '/etc/gw.json',
      help: false,
      errors: [],
    })
    expect(parseGatewayArgs(['--config=/etc/gw.json', '--status-socket=/run/gw.sock'])).toMatchObject({
      configPath: '/etc/gw.json',
      statusSocketPath: '/run/gw.sock',
    })
    expect(parseGatewayArgs(['--help']).help).toBe(true)
    expect(parseGatewayArgs(['--config']).errors).toEqual(['--config requires a path'])
    expect(parseGatewayArgs(['--bogus']).errors).toEqual(['unknown argument: --bogus'])
    expect(parseGatewayArgs([]).errors).toEqual(['--config <path> is required'])
  })
})

describe('gateway process composition', () => {
  it('starts, serves status, reloads an atomic config and keeps the old config on rejection', async () => {
    const firstBackend = await startEchoServer()
    const secondBackend = await startEchoServer()
    cleanups.push(firstBackend.close, secondBackend.close)

    const dir = await tempDir()
    const configPath = path.join(dir, 'config.json')
    const statusSocketPath = path.join(dir, 'state', 'gateway.sock')
    const listenerPort = await getFreePort()
    const config = makeConfig([
      makeListener({
        port: listenerPort,
        target: { host: '127.0.0.1', port: firstBackend.port },
      }),
    ])
    await writeGatewayConfigAtomic(configPath, config)

    const running = await startGateway({ configPath, statusSocketPath, gatewayVersion: '1.2.3' })
    cleanups.push(() => running.stop())

    expect((await stat(statusSocketPath)).mode & 0o777).toBe(0o600)
    const status = await requestStatus(statusSocketPath)
    expect(status.statusCode).toBe(200)
    expect(JSON.parse(status.body).gatewayVersion).toBe('1.2.3')

    expect((await exchange(listenerPort, Buffer.from('first'))).toString('utf8')).toBe('first')

    const nextConfig = makeConfig([
      makeListener({
        port: listenerPort,
        target: { host: '127.0.0.1', port: secondBackend.port },
      }),
    ])
    await writeGatewayConfigAtomic(configPath, nextConfig)
    const reloaded = await running.reload()
    expect(reloaded.listeners[0]!.target.port).toBe(secondBackend.port)
    expect((await exchange(listenerPort, Buffer.from('second'))).toString('utf8')).toBe('second')

    await writeFile(configPath, JSON.stringify({ ...nextConfig, proxy: { type: 'socks' } }), 'utf8')
    await expect(running.reload()).rejects.toMatchObject({ code: 'CONFIG_INVALID' })
    expect((await exchange(listenerPort, Buffer.from('still-second'))).toString('utf8')).toBe('still-second')
    expect(JSON.parse(await readFile(configPath, 'utf8')).proxy).toEqual({ type: 'socks' })

    await running.stop()
    await expect(stat(statusSocketPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('fails closed when a listener cannot bind and never falls back', async () => {
    const backend = await startEchoServer()
    cleanups.push(backend.close)
    const occupied = await startEchoServer()
    cleanups.push(occupied.close)

    const dir = await tempDir()
    const configPath = path.join(dir, 'config.json')
    const statusSocketPath = path.join(dir, 'state', 'gateway.sock')
    await writeGatewayConfigAtomic(
      configPath,
      makeConfig([
        makeListener({
          port: occupied.port,
          target: { host: '127.0.0.1', port: backend.port },
        }),
      ]),
    )

    await expect(startGateway({ configPath, statusSocketPath })).rejects.toMatchObject({
      code: 'LISTENER_BIND_FAILED',
      routeId: 'route_test',
      port: occupied.port,
    })
    await expect(stat(statusSocketPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
