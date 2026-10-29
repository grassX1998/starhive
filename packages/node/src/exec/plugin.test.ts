import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import * as plugin from './index.js'

describe('@starhive/node exec plugin surface', () => {
  it('exposes the Cordis plugin contract and injects node-core only', () => {
    expect(plugin.name).toBe('starhive-node-exec')
    expect(plugin.inject).toEqual(['nodeCore'])
    expect(plugin.provide).toBe('nodeExec')
    expect(typeof plugin.apply).toBe('function')
    expect(typeof plugin.NodeExecService).toBe('function')
  })

  it('accepts an empty config surface', () => {
    const validate = plugin.Config as unknown as (input: unknown) => unknown
    expect(validate({})).toEqual({})
  })

  it('fails fast when node-core is not mounted', () => {
    const ctx = {
      get: () => undefined,
    } as unknown as Context
    expect(() => plugin.apply(ctx, {})).toThrow(/nodeCore/)
  })
})
