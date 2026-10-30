/**
 * Cordis 插件表面测试：loader 契约、服务键与卸载清理。
 *
 * @module @starhive/control/core/dshkit/index.test
 */
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import * as plugin from './index.js'
import { DshKitService } from './service.js'

describe('dshkit Cordis plugin surface', () => {
  it('exposes the loader contract and the DSH host dependencies', () => {
    expect(plugin.name).toBe('starhive-dshkit')
    expect(plugin.inject).toEqual([
      'agents',
      'sessionPersistence',
      'sessionController',
      'workspaceRegistry',
      'tools',
    ])
    expect(typeof plugin.apply).toBe('function')
    expect(plugin.apply.length).toBeLessThanOrEqual(2)
    expect(plugin.SERVICE_NAME).toBe('starhive.dshkit')
  })

  it('validates config with Schemastery', () => {
    expect(plugin.Config({}).promptTimeoutMs).toBeUndefined()
    expect(plugin.Config({ promptTimeoutMs: 1000, pageSize: 10 })).toMatchObject({
      promptTimeoutMs: 1000,
      pageSize: 10,
    })
    expect(() => plugin.Config({ promptTimeoutMs: 'nope' as never })).toThrow()
  })

  it('provides starhive.dshkit and shuts the service down with the owning fiber', async () => {
    const provided = new Map<string, unknown>()
    const disposers: (() => unknown)[] = []
    const fakeCtx = {
      provide(key: string, value: unknown) {
        provided.set(key, value)
      },
      effect(factory: () => () => unknown) {
        disposers.push(factory())
      },
    } as unknown as Context

    plugin.apply(fakeCtx, { promptTimeoutMs: 1234 })
    const service = provided.get(plugin.SERVICE_NAME)
    expect(service).toBeInstanceOf(DshKitService)
    expect(disposers).toHaveLength(1)

    await disposers[0]?.()
    await expect(service && (service as DshKitService).createSession({})).rejects.toMatchObject({
      code: 'driver_failed',
    })
  })
})
