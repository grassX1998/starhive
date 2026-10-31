import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import * as storePlugin from '../core/store/index.js'
import { LegacyTransportServer } from './gateway.js'
import * as transportPlugin from './index.js'
import { RawClient, TEST_TOKEN } from './test-helpers.js'

const homes: string[] = []

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

const coreStorePlugin = {
  name: storePlugin.name,
  inject: storePlugin.inject,
  Config: storePlugin.Config,
  apply: storePlugin.apply,
}

describe('@starhive/control transport plugin surface', () => {
  it('exposes the loader contract and the starhive.transport service key', () => {
    expect(transportPlugin.name).toBe('starhive-transport')
    expect(transportPlugin.inject).toEqual(['starhive.store'])
    expect(transportPlugin.provide).toBe('starhive.transport')
    expect(typeof transportPlugin.apply).toBe('function')
    expect(transportPlugin.apply.length).toBeLessThanOrEqual(2)
  })

  it('validates config with Schemastery and fills M0 defaults', () => {
    const validate = transportPlugin.Config as unknown as (input: unknown) => unknown
    expect(() => validate({ port: -1 })).toThrow()
    expect(() => validate({ port: 70_000 })).toThrow()
    expect(() => validate({ tokens: 'not-an-array' })).toThrow()

    const config = transportPlugin.Config({ tokens: ['t'] })
    expect(config.mode).toBe('secure')
    expect(config.host).toBe('127.0.0.1')
    expect(config.path).toBe('/node')
    expect(config.tokens).toEqual(['t'])
    expect(config.ackTimeoutMs).toBe(10_000)
    expect(config.drainIntervalMs).toBe(250)
    expect(config.drainBatchSize).toBe(100)
  })

  it('mounts after core-store, listens, and stops on unload', async () => {
    const home = mkdtempSync(join(tmpdir(), 'starhive-transport-plugin-'))
    homes.push(home)

    const ctx = new Context()
    const storeFiber = ctx.plugin(coreStorePlugin, { home })
    await storeFiber

    const transportFiber = ctx.plugin(transportPlugin.plugin, {
      mode: 'legacy',
      allowPlaintextLoopback: true,
      host: '127.0.0.1',
      port: 0,
      tokens: [TEST_TOKEN],
      drainIntervalMs: 0,
    })
    await transportFiber

    const gateway = ctx.get('starhive.transport') as LegacyTransportServer | undefined
    expect(gateway).toBeInstanceOf(LegacyTransportServer)
    const url = gateway!.url

    const client = await RawClient.connect(url, TEST_TOKEN)
    expect(client.socket.readyState).toBe(WebSocket.OPEN)
    client.close()

    await transportFiber.dispose()
    expect(ctx.get('starhive.transport')).toBeUndefined()
    await expect(RawClient.connect(url, TEST_TOKEN)).rejects.toThrow()

    await storeFiber.dispose()
  })
})
