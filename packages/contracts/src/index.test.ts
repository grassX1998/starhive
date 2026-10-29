import { describe, expect, it } from 'vitest'
import Schema from '@deepseek-ai/schemastery'
import * as plugin from './index.ts'

/**
 * Contract test for the RV-1 plugin surface (`docs/04-任务书-技术验证.md` §RV-1).
 *
 * This pins the *shape* DSH's loader requires, so a DSH upgrade that changes the
 * plugin contract fails here instead of at profile boot. It is the seed of the
 * "契约测试" gate named in `docs/14-roadmap.md` §8 (DSH preview API drift).
 */
describe('@starhive/contracts plugin surface', () => {
  it('exposes a stable Cordis plugin name', () => {
    expect(plugin.name).toBe('starhive-contracts')
  })

  it('exposes an inject list (empty at RV-1)', () => {
    expect(Array.isArray(plugin.inject)).toBe(true)
    expect(plugin.inject).toEqual([])
  })

  it('exposes apply as a function of (ctx, config)', () => {
    expect(typeof plugin.apply).toBe('function')
    expect(plugin.apply.length).toBeLessThanOrEqual(2)
  })

  it('exposes a Schemastery Config that accepts the empty object', () => {
    expect(plugin.Config).toBeInstanceOf(Schema)
    expect(() => plugin.Config({})).not.toThrow()
  })

  it('empty Schemastery object is permissive: unknown keys pass through', () => {
    // Observed on @deepseek-ai/schemastery 3.18.6-alpha.1: `Schema.object({})`
    // forwards unknown keys instead of rejecting them. Consequence for every
    // starhive plugin: declaring `Config` is not by itself input validation —
    // either enumerate fields or validate explicitly inside `apply()`.
    const value = plugin.Config({ unexpected: true })
    expect(Object.hasOwn(value, 'unexpected')).toBe(true)
  })
})
