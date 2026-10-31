import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import * as storePlugin from '../core/store/index.js'
import * as transportPlugin from './index.js'
import { ControlTransportServer } from './secure-gateway.js'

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

  it('validates config with Schemastery and fills secure defaults', () => {
    const validate = transportPlugin.Config as unknown as (input: unknown) => unknown
    expect(() => validate({ port: -1 })).toThrow()
    expect(() => validate({ port: 70_000 })).toThrow()

    const config = transportPlugin.Config({})
    expect(config.host).toBe('127.0.0.1')
    expect(config.path).toBe('/node')
    expect(config.ackTimeoutMs).toBe(10_000)
    expect(config.drainIntervalMs).toBe(250)
    expect(config.drainBatchSize).toBe(100)
    // The retired v1 surface is not part of the public config.
    expect('mode' in config).toBe(false)
    expect('tokens' in config).toBe(false)
    expect('allowPlaintextLoopback' in config).toBe(false)
  })

  it('mounts the secure gateway and stops on unload', async () => {
    const home = mkdtempSync(join(tmpdir(), 'starhive-transport-plugin-'))
    homes.push(home)

    const ctx = new Context()
    const storeFiber = ctx.plugin(coreStorePlugin, { home })
    await storeFiber

    const transportFiber = ctx.plugin(transportPlugin.plugin, {
      host: '127.0.0.1',
      port: 0,
      drainIntervalMs: 0,
      bootstrap: { enabled: false },
    })
    await transportFiber

    const gateway = ctx.get('starhive.transport')
    expect(gateway).toBeInstanceOf(ControlTransportServer)
    const url = (gateway as ControlTransportServer).url
    expect(url.startsWith('wss://')).toBe(true)

    await transportFiber.dispose()
    expect(ctx.get('starhive.transport')).toBeUndefined()

    await storeFiber.dispose()
  })
})
