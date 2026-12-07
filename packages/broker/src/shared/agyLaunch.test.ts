import { DEFAULT_AGY_MODEL } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { appendDefaultAgyModelArgs } from './agyLaunch.js'

describe('appendDefaultAgyModelArgs', () => {
  it('默认 agy / antigravity 可执行文件自动追加 --model gemini-4-neon-medium', () => {
    expect(appendDefaultAgyModelArgs(['agy'])).toEqual(['agy', '--model', DEFAULT_AGY_MODEL])
    expect(appendDefaultAgyModelArgs(['/home/u/.local/bin/agy'])).toEqual([
      '/home/u/.local/bin/agy',
      '--model',
      DEFAULT_AGY_MODEL,
    ])
    expect(appendDefaultAgyModelArgs(['C:\\tools\\agy.exe'])).toEqual([
      'C:\\tools\\agy.exe',
      '--model',
      DEFAULT_AGY_MODEL,
    ])
    expect(appendDefaultAgyModelArgs(['antigravity', '--add-dir', '/tmp/cfg'])).toEqual([
      'antigravity',
      '--add-dir',
      '/tmp/cfg',
      '--model',
      DEFAULT_AGY_MODEL,
    ])
  })

  it('已显式指定 --model / --effort 或替换为测试替身时不追加默认模型参数', () => {
    expect(appendDefaultAgyModelArgs(['agy', '--model', 'gemini-4-neon-high'])).toEqual([
      'agy',
      '--model',
      'gemini-4-neon-high',
    ])
    expect(appendDefaultAgyModelArgs(['agy', '--model=gemini-4-neon-low'])).toEqual([
      'agy',
      '--model=gemini-4-neon-low',
    ])
    expect(appendDefaultAgyModelArgs(['agy', '--effort', 'high'])).toEqual([
      'agy',
      '--effort',
      'high',
    ])
    expect(appendDefaultAgyModelArgs(['sleep', '3600'])).toEqual(['sleep', '3600'])
  })
})
