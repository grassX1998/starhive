import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { NodeCore } from './client.js'
import { resolveNodeHome } from './config.js'
import * as plugin from './index.js'
import { LoopbackServer } from './test-helpers/loopback-server.js'

const homes: string[] = []

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function readPackageJson(): {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
} {
  return JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
  ) as ReturnType<typeof readPackageJson>
}

const FORBIDDEN_PACKAGES = ['@starhive/control', '@starhive/vault', '@starhive/web']

describe('@starhive/node plugin surface', () => {
  it('exposes a stable Cordis plugin name and the nodeCore service', () => {
    expect(plugin.name).toBe('starhive-node-core')
    expect(plugin.inject).toEqual([])
    expect(plugin.provide).toBe('nodeCore')
    expect(typeof plugin.apply).toBe('function')
    expect(plugin.apply.length).toBeLessThanOrEqual(2)
  })

  it('validates required config and fills pacing defaults', () => {
    const validate = plugin.Config as unknown as (input: unknown) => unknown
    expect(() => validate({})).toThrow()

    const config = plugin.Config({
      serverUrl: 'ws://127.0.0.1:1/node',
      deviceId: 'dev_x',
    })
    expect(config.heartbeatIntervalMs).toBe(30_000)
    expect(config.reconnectDelayMs).toBe(1_000)
    expect(config.reconnectMaxDelayMs).toBe(30_000)
    expect(config.reconnectJitterMs).toBe(250)
    expect(config.capabilities).toEqual({})
  })

  it('declares no compile-time dependency on control, vault, or web (D-2)', () => {
    const pkg = readPackageJson()
    const declared = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.peerDependencies,
    }
    for (const forbidden of FORBIDDEN_PACKAGES) {
      expect(declared).not.toHaveProperty(forbidden)
    }
    expect(pkg.dependencies?.['@starhive/contracts']).toBe('workspace:*')

    const sources = readdirSync(new URL('.', import.meta.url), { recursive: true })
      .map(String)
      .filter(
        (file) =>
          file.endsWith('.ts') &&
          !file.endsWith('.test.ts') &&
          !file.includes('test-helpers'),
      )
    const importPattern = /from\s+['"]@starhive\/(control|vault|web)(?:[\/'"])/
    for (const file of sources) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8')
      expect(source, file).not.toMatch(importPattern)
    }
  })

  it('resolves node home from config, env, then the default', () => {
    const previous = process.env.STARHIVE_NODE_HOME
    try {
      expect(resolveNodeHome('/explicit')).toBe('/explicit')
      delete process.env.STARHIVE_NODE_HOME
      expect(resolveNodeHome()).toMatch(/\.local[/\\]share[/\\]starhive-node$/)
      process.env.STARHIVE_NODE_HOME = '/from-env'
      expect(resolveNodeHome()).toBe('/from-env')
    } finally {
      if (previous === undefined) delete process.env.STARHIVE_NODE_HOME
      else process.env.STARHIVE_NODE_HOME = previous
    }
  })

  it('mounts via Cordis, starts the client, and closes everything on unload', async () => {
    const server = await LoopbackServer.start()
    const home = mkdtempSync(join(tmpdir(), 'starhive-node-plugin-'))
    homes.push(home)
    const ctx = new Context()
    const fiber = ctx.plugin(plugin.plugin, {
      serverUrl: server.url,
      deviceId: 'dev_pluginnode',
      home,
      heartbeatIntervalMs: 0,
      reconnectDelayMs: 10,
      reconnectJitterMs: 0,
    })

    let core: NodeCore | undefined
    try {
      await fiber
      core = ctx.get('nodeCore') as NodeCore | undefined
      expect(core).toBeInstanceOf(NodeCore)
      await server.waitForFrame((entry) => entry.frame.type === 'device.register')
      expect(core?.state).toBe('open')
    } finally {
      await fiber.dispose()
      await server.close()
    }

    expect(core?.state).toBe('closed')
    expect(ctx.get('nodeCore')).toBeUndefined()
  })
})
