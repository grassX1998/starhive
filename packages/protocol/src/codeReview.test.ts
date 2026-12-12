import { describe, expect, it } from 'vitest'

import {
  codeReviewReportSchema,
  taskReviewGetBodySchema,
  taskReviewRunBodySchema,
} from './codeReview.js'

describe('codeReview protocol schemas', () => {
  it('accepts valid code review report and RPC request bodies', () => {
    const runBody = taskReviewRunBodySchema.parse({
      chatId: 'revchat00001',
      reviewerEngine: 'codex',
      baseRef: 'main',
      focus: '重点检查权限与并发锁',
    })
    expect(runBody.reviewerEngine).toBe('codex')

    const getBody = taskReviewGetBodySchema.parse({ chatId: 'revchat00001' })
    expect(getBody.chatId).toBe('revchat00001')

    const report = codeReviewReportSchema.parse({
      reviewId: 'rev_0123456789abcdef',
      chatId: 'revchat00001',
      createdAt: '2026-12-11T12:00:00.000Z',
      verdict: 'request_changes',
      summary: '发现 1 处高危安全缺陷',
      findings: [
        {
          id: 'f-1',
          severity: 'high',
          file: 'packages/broker/src/scm/codeReview.ts',
          line: 42,
          endLine: 50,
          category: 'security',
          title: '未校验不可信输入',
          summary: '外部输入未包裹围栏',
          suggestion: '使用 fenceUntrustedContent 包裹',
        },
      ],
      authorEngine: 'claude',
      reviewerEngine: 'codex',
      reviewerModel: 'gpt-5-codex',
      heterogeneous: true,
      degraded: false,
      baseBranch: 'master',
      headSha: 'abc1234',
      diffStats: {
        filesChanged: 2,
        additions: 120,
        deletions: 10,
        truncated: false,
      },
      durationMs: 3200,
    })
    expect(report.verdict).toBe('request_changes')
    expect(report.findings).toHaveLength(1)
  })

  it('rejects unknown fields and invalid verdict/severity values', () => {
    expect(
      taskReviewRunBodySchema.safeParse({
        chatId: 'revchat00001',
        unknownField: true,
      }).success,
    ).toBe(false)

    expect(
      codeReviewReportSchema.safeParse({
        reviewId: 'rev_1',
        chatId: 'revchat00001',
        createdAt: '2026-12-11T12:00:00.000Z',
        verdict: 'ship_it',
        summary: 'ok',
        findings: [],
        authorEngine: 'claude',
        reviewerEngine: 'codex',
        heterogeneous: true,
        degraded: false,
        diffStats: { filesChanged: 1, additions: 1, deletions: 0, truncated: false },
        durationMs: 100,
      }).success,
    ).toBe(false)
  })
})
