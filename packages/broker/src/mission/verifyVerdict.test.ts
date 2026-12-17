import { describe, expect, it } from 'vitest'

import {
  evaluateVerifyStageOutcome,
  extractVerifyVerdictJson,
  mergeVerifyOutcomeIntoArtifacts,
} from './verifyVerdict.js'

function wrapVerdict(payload: unknown): string {
  return `已完成全部验证。\n\n\`\`\`starhive-verify-verdict\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n`
}

describe('verifyVerdict Fail-Closed gate', () => {
  it('passes when verdict=pass, zero P0/P1 findings, >=1 pass check and zero fail checks (allows P2)', () => {
    const text = wrapVerdict({
      verdict: 'pass',
      tier: 'L2',
      summary: '构建、单测与契约 Review 全部通过',
      checks: [
        { name: 'pnpm verify', command: 'pnpm verify', status: 'pass', evidence: '120 tests passed' },
        { name: 'e2e', status: 'skipped', evidence: '纯后端改动' },
      ],
      findings: [
        { severity: 'P2', title: '可提取常量', detail: '建议后续抽取魔法数字', file: 'src/a.ts' },
      ],
    })
    const result = evaluateVerifyStageOutcome({ text, stageTitle: '自动验收' })
    expect(result.passed).toBe(true)
    if (result.passed) {
      expect(result.verifyResult.tier).toBe('L2')
      expect(result.verifyResult.findings).toHaveLength(1)
      expect(result.summary).toContain('[验收 PASS · L2]')
      expect(result.summary).toContain('1 条 P2')
    }
  })

  it('extracts the last verdict block when multiple blocks appear in output', () => {
    const text = [
      '示例格式：',
      '```starhive-verify-verdict',
      '{"verdict":"fail"}',
      '```',
      '最终结果：',
      '```starhive-verify-verdict',
      JSON.stringify({
        verdict: 'pass',
        tier: 'L1',
        summary: '通过',
        checks: [{ name: 'test', status: 'pass' }],
        findings: [],
      }),
      '```',
    ].join('\n')
    expect(extractVerifyVerdictJson(text)).toContain('"verdict":"pass"')
    const evalRes = evaluateVerifyStageOutcome({ text, stageTitle: '自动验收' })
    expect(evalRes.passed).toBe(true)
  })

  it.each([
    {
      name: 'missing verdict fence block',
      text: '所有测试都通过了，LGTM！',
      expectedReason: /未输出合法的 starhive-verify-verdict/,
    },
    {
      name: 'malformed JSON inside fence block',
      text: '```starhive-verify-verdict\n{ bad json }\n```',
      expectedReason: /JSON 解析失败/,
    },
    {
      name: 'schema validation failure (missing checks)',
      text: wrapVerdict({ verdict: 'pass', tier: 'L1', summary: 'ok', findings: [] }),
      expectedReason: /Schema 校验失败/,
    },
    {
      name: 'verdict explicitly fail',
      text: wrapVerdict({
        verdict: 'fail',
        tier: 'L2',
        summary: '契约不匹配',
        checks: [{ name: 'test', status: 'pass' }],
        findings: [],
      }),
      expectedReason: /裁决为 fail/,
    },
    {
      name: 'model claims pass but P0 finding exists',
      text: wrapVerdict({
        verdict: 'pass',
        tier: 'L2',
        summary: '看起来不错',
        checks: [{ name: 'test', status: 'pass' }],
        findings: [{ severity: 'P0', title: '越权漏洞', detail: '缺少权限校验', file: 'src/auth.ts' }],
      }),
      expectedReason: /P0=1\/P1=0/,
    },
    {
      name: 'model claims pass but P1 finding exists',
      text: wrapVerdict({
        verdict: 'pass',
        tier: 'L2',
        summary: '基本通过',
        checks: [{ name: 'test', status: 'pass' }],
        findings: [{ severity: 'P1', title: '边界空指针', detail: '未处理 undefined' }],
      }),
      expectedReason: /P0=0\/P1=1/,
    },
    {
      name: 'model claims pass with zero pass checks (empty checks)',
      text: wrapVerdict({
        verdict: 'pass',
        tier: 'L1',
        summary: '空口通过',
        checks: [{ name: 'skipped-only', status: 'skipped' }],
        findings: [],
      }),
      expectedReason: /至少 1 项通过/,
    },
    {
      name: 'model claims pass while a check has status=fail',
      text: wrapVerdict({
        verdict: 'pass',
        tier: 'L1',
        summary: '部分失败',
        checks: [
          { name: 'typecheck', status: 'pass' },
          { name: 'unit-test', status: 'fail', evidence: '2 failed' },
        ],
        findings: [],
      }),
      expectedReason: /存在 1 项失败检查：unit-test/,
    },
  ])('fails closed when $name', ({ text, expectedReason }) => {
    const evalRes = evaluateVerifyStageOutcome({ text, stageTitle: '自动验收' })
    expect(evalRes.passed).toBe(false)
    if (!evalRes.passed) {
      expect(evalRes.reason).toMatch(expectedReason)
      if (evalRes.verifyResult !== undefined) {
        expect(evalRes.verifyResult.verdict).toBe('fail')
      }
    }
  })

  it('merges verifyResult into existing stage artifacts without dropping fields', () => {
    const evalRes = evaluateVerifyStageOutcome({
      text: wrapVerdict({
        verdict: 'pass',
        tier: 'L3',
        summary: 'Playwright E2E 全绿',
        checks: [{ name: 'e2e', status: 'pass', evidence: '5/5' }],
        findings: [],
        reportPath: '/tmp/report.md',
      }),
      stageTitle: '自动验收',
    })
    const merged = mergeVerifyOutcomeIntoArtifacts({ branch: 'detached' }, evalRes)
    expect(merged.artifacts?.branch).toBe('detached')
    expect(merged.artifacts?.verifyResult?.tier).toBe('L3')
    expect(merged.artifacts?.verifyResult?.reportPath).toBe('/tmp/report.md')
  })
})
