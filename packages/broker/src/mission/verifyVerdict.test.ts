import type { MissionAcceptanceCriterion } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  evaluateVerifyStageOutcome,
  extractVerifyVerdictJson,
  mergeVerifyOutcomeIntoArtifacts,
  resolveVerifyStageCompletion,
} from './verifyVerdict.js'
import { buildVerifyVerdictRepairPrompt } from './verifyStageBuilder.js'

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

  describe('0-Token Fail-Closed RTM acceptanceCriteria gate', () => {
    const criteria: MissionAcceptanceCriterion[] = [
      { id: 'AC-1', summary: '核心单测通过', ownerStageId: 's1', verifyKind: 'unit', mandatory: true },
      { id: 'AC-2', summary: 'Cutover 入口已接通', ownerStageId: 's2', verifyKind: 'cutover', mandatory: true },
      { id: 'AC-3', summary: '可选 UI 动画微调', ownerStageId: 's2', verifyKind: 'ui_e2e', mandatory: false },
    ]

    it('passes when all mandatory ACs are met and optional AC is waived with non-empty waiveReason', () => {
      const text = wrapVerdict({
        verdict: 'pass',
        tier: 'L3',
        summary: 'RTM 全覆盖通过',
        checks: [{ name: 'verify', status: 'pass', evidence: 'ok' }],
        criteriaResults: [
          { id: 'AC-1', status: 'met', evidence: 'unit tests 100% pass' },
          { id: 'AC-2', status: 'met', evidence: 'rg confirmed main entrypoint import' },
          { id: 'AC-3', status: 'waived', waiveReason: '本期仅做骨架，动画微调延后至下个迭代' },
        ],
        findings: [],
      })
      const evalRes = evaluateVerifyStageOutcome({
        text,
        stageTitle: '自动验收',
        acceptanceCriteria: criteria,
      })
      expect(evalRes.passed).toBe(true)

      const resolved = resolveVerifyStageCompletion({
        stageTitle: '自动验收',
        detail: { lastAssistantText: text },
        acceptanceCriteria: criteria,
      })
      expect(resolved.passed).toBe(true)
    })

    it('does not activate RTM gate when acceptanceCriteria is empty or omitted', () => {
      const text = wrapVerdict({
        verdict: 'pass',
        tier: 'L1',
        summary: '小改动无 RTM',
        checks: [{ name: 'test', status: 'pass' }],
        findings: [],
      })
      expect(
        evaluateVerifyStageOutcome({ text, stageTitle: '自动验收', acceptanceCriteria: [] }).passed,
      ).toBe(true)
    })

    it.each([
      {
        name: 'criteriaResults missing',
        criteriaResults: undefined,
        expectedReason: /criteriaResults 缺失或为空/,
      },
      {
        name: 'criteriaResults empty array',
        criteriaResults: [],
        expectedReason: /criteriaResults 缺失或为空/,
      },
      {
        name: 'missing declared AC id',
        criteriaResults: [
          { id: 'AC-1', status: 'met' },
          { id: 'AC-2', status: 'met' },
        ],
        expectedReason: /遗漏 AC：AC-3/,
      },
      {
        name: 'duplicate AC id',
        criteriaResults: [
          { id: 'AC-1', status: 'met' },
          { id: 'AC-1', status: 'met' },
          { id: 'AC-2', status: 'met' },
          { id: 'AC-3', status: 'met' },
        ],
        expectedReason: /重复 AC ID：AC-1/,
      },
      {
        name: 'unknown undeclared AC id',
        criteriaResults: [
          { id: 'AC-1', status: 'met' },
          { id: 'AC-2', status: 'met' },
          { id: 'AC-3', status: 'met' },
          { id: 'AC-99', status: 'met' },
        ],
        expectedReason: /未知 AC ID：AC-99/,
      },
      {
        name: 'unmet AC exists even when verdict=pass',
        criteriaResults: [
          { id: 'AC-1', status: 'met' },
          { id: 'AC-2', status: 'unmet', evidence: '主入口未引用新模块' },
          { id: 'AC-3', status: 'met' },
        ],
        expectedReason: /未满足的 RTM 验收标准（unmet）：AC-2/,
      },
      {
        name: 'waived optional AC with empty/whitespace waiveReason',
        criteriaResults: [
          { id: 'AC-1', status: 'met' },
          { id: 'AC-2', status: 'met' },
          { id: 'AC-3', status: 'waived', waiveReason: '   ' },
        ],
        expectedReason: /缺少非空 waiveReason：AC-3/,
      },
      {
        name: 'mandatory AC illegally waived even with non-empty waiveReason',
        criteriaResults: [
          { id: 'AC-1', status: 'met' },
          { id: 'AC-2', status: 'waived', waiveReason: '时间紧先跳过' },
          { id: 'AC-3', status: 'met' },
        ],
        expectedReason: /强制必达 AC（mandatory=true）禁止自动豁免放行：AC-2/,
      },
    ])('fails closed on RTM violation: $name', ({ criteriaResults, expectedReason }) => {
      const text = wrapVerdict({
        verdict: 'pass',
        tier: 'L2',
        summary: '看似通过',
        checks: [{ name: 'test', status: 'pass' }],
        ...(criteriaResults !== undefined ? { criteriaResults } : {}),
        findings: [],
      })
      const evalRes = evaluateVerifyStageOutcome({
        text,
        stageTitle: '自动验收',
        acceptanceCriteria: criteria,
      })
      expect(evalRes.passed).toBe(false)
      if (!evalRes.passed) {
        expect(evalRes.reason).toMatch(expectedReason)
        expect(evalRes.verifyResult?.verdict).toBe('fail')
      }
    })

    it('passes with P3 and info findings (including case-normalized inputs) and classifies format_error vs verdict_fail', () => {
      const passText = wrapVerdict({
        verdict: 'pass',
        tier: 'L2',
        summary: '全绿，含低级建议',
        checks: [{ name: 'pnpm verify', status: 'pass', evidence: 'ok' }],
        findings: [
          { severity: 'p3', title: '命名可更直观', detail: '后续可重命名辅助函数' },
          { severity: 'INFO', title: '构建耗时记录', detail: '总耗时 12s' },
        ],
      })
      const passRes = evaluateVerifyStageOutcome({ text: passText, stageTitle: '自动验收' })
      expect(passRes.passed).toBe(true)
      if (passRes.passed) {
        expect(passRes.verifyResult.findings.map(f => f.severity)).toEqual(['P3', 'info'])
        expect(passRes.summary).toContain('P3=1/info=1')
      }

      // format_error: missing fence / bad JSON / unknown severity / pure RTM omission
      const missingFence = evaluateVerifyStageOutcome({ text: '无围栏块', stageTitle: '验收' })
      expect(missingFence.passed ? null : missingFence.failureKind).toBe('format_error')

      const badSeverity = evaluateVerifyStageOutcome({
        text: wrapVerdict({
          verdict: 'pass',
          tier: 'L1',
          summary: 'ok',
          checks: [{ name: 'test', status: 'pass' }],
          findings: [{ severity: 'critical', title: 'bad', detail: 'bad' }],
        }),
        stageTitle: '验收',
      })
      expect(badSeverity.passed ? null : badSeverity.failureKind).toBe('format_error')

      const omittedAc = evaluateVerifyStageOutcome({
        text: wrapVerdict({
          verdict: 'pass',
          tier: 'L2',
          summary: '全部通过但漏列 AC-3',
          checks: [{ name: 'test', status: 'pass' }],
          criteriaResults: [
            { id: 'AC-1', status: 'met' },
            { id: 'AC-2', status: 'met' },
          ],
          findings: [],
        }),
        stageTitle: '验收',
        acceptanceCriteria: criteria,
      })
      expect(omittedAc.passed ? null : omittedAc.failureKind).toBe('format_error')
      expect(omittedAc.passed ? '' : omittedAc.formatErrorDetail).toContain('AC-3')

      // verdict_fail: unmet AC / P0 / fail verdict MUST NOT be classified as format_error
      const unmetAc = evaluateVerifyStageOutcome({
        text: wrapVerdict({
          verdict: 'pass',
          tier: 'L2',
          summary: 'AC-2 未满足且漏了 AC-3',
          checks: [{ name: 'test', status: 'pass' }],
          criteriaResults: [
            { id: 'AC-1', status: 'met' },
            { id: 'AC-2', status: 'unmet', evidence: '缺失' },
          ],
          findings: [],
        }),
        stageTitle: '验收',
        acceptanceCriteria: criteria,
      })
      expect(unmetAc.passed ? null : unmetAc.failureKind).toBe('verdict_fail')

      const repairPrompt = buildVerifyVerdictRepairPrompt({
        stageTitle: '自动验收',
        formatErrorDetail: '遗漏 AC：AC-3',
        acceptanceCriteria: criteria,
      })
      expect(repairPrompt).toContain('严禁重跑单测')
      expect(repairPrompt).toContain('"P0" | "P1" | "P2" | "P3" | "info"')
      expect(repairPrompt).toContain('AC-3')
    })
  })
})
