import { describe, expect, it } from 'vitest'

import { parseToml } from './toml.js'

describe('parseToml 原型链污染防护（Batch 5 P2-9）', () => {
  it('拒绝 [__proto__]、[constructor.prototype]、[[__proto__]]、点分键与内联表污染 Object.prototype', () => {
    const malicious = [
      '__proto__.polluted1 = "pwn"',
      'constructor.prototype.polluted2 = "pwn"',
      'inline = { __proto__ = { polluted3 = "pwn" }, safe = 1 }',
      '',
      '[__proto__]',
      'polluted4 = "pwn"',
      '',
      '[constructor.prototype]',
      'polluted5 = "pwn"',
      '',
      '[[__proto__]]',
      'polluted6 = "pwn"',
      '',
      '[valid]',
      'name = "ok"',
    ].join('\n')

    const parsed = parseToml(malicious)
    const probe: Record<string, unknown> = {}
    expect(probe.polluted1).toBeUndefined()
    expect(probe.polluted2).toBeUndefined()
    expect(probe.polluted3).toBeUndefined()
    expect(probe.polluted4).toBeUndefined()
    expect(probe.polluted5).toBeUndefined()
    expect(probe.polluted6).toBeUndefined()
    expect((parsed.inline as Record<string, unknown>).safe).toBe(1)
    expect((parsed.valid as Record<string, unknown>).name).toBe('ok')
  })
})
