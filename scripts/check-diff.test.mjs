import { describe, expect, it } from 'vitest'

import { analyzeDiffNumstat, formatMarkdownSummary, isPatchStyleTestFile, resolveDiffArgs } from './check-diff.mjs'

describe('check-diff', () => {
  it.each([
    ['packages/broker/src/chat/v3-batch2.test.ts', true],
    ['packages/web/src/components/chat/batch5WebFixes.test.tsx', true],
    ['packages/broker/src/cron/cronFixes.test.ts', true],
    ['packages/web/src/components/chat/secondBatch.test.tsx', true],
    ['packages/broker/src/chat/manager.test.ts', false],
    ['packages/broker/src/chat/batchHelper.ts', false],
  ])('isPatchStyleTestFile(%s) === %s', (path, expected) => {
    expect(isPatchStyleTestFile(path)).toBe(expected)
  })

  it('passes cleanly for small balanced diffs', () => {
    const numstat = ['80\t20\tpackages/broker/src/a.ts', '60\t10\tpackages/broker/src/a.test.ts'].join('\n')
    const stats = analyzeDiffNumstat(numstat, [])
    expect(stats.fileCount).toBe(2)
    expect(stats.totalChurn).toBe(170)
    expect(stats.warnings).toEqual([])
    expect(formatMarkdownSummary(stats, 'origin/master')).toContain('健康范围')
  })

  it('emits soft warnings for oversized diff, bloated tests, and patch-named test files', () => {
    const numstat = [
      '200\t10\tpackages/broker/src/a.ts',
      '900\t0\tpackages/broker/src/batch9Fixes.test.ts',
    ].join('\n')
    const stats = analyzeDiffNumstat(numstat, ['packages/broker/src/batch9Fixes.test.ts'])
    expect(stats.warnings).toHaveLength(3)
    expect(stats.warnings[0]).toContain('变更体量较大')
    expect(stats.warnings[1]).toContain('测试净增偏高')
    expect(stats.warnings[2]).toContain('batch9Fixes.test.ts')
  })

  it.each([
    ['origin/master', false, true, ['origin/master'], 'origin/master'],
    ['abc123', true, true, ['abc123...HEAD'], 'abc123...HEAD'],
    ['abc123', true, false, ['abc123', 'HEAD'], 'abc123..HEAD'],
  ])('resolveDiffArgs(%s, rangeOnly=%s, mergeBase=%s)', (base, rangeOnly, hasBase, expectedArgs, expectedLabel) => {
    expect(resolveDiffArgs(base, rangeOnly, hasBase)).toEqual({
      diffArgs: expectedArgs,
      baseLabel: expectedLabel,
    })
  })
})
