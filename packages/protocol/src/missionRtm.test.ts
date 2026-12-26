import { describe, expect, it } from 'vitest'

import {
  MAX_MISSION_ACCEPTANCE_CRITERIA,
  MISSION_AC_RESULT_STATUSES,
  MISSION_AC_VERIFY_KINDS,
  missionAcceptanceCriterionSchema,
  missionCreateBodySchema,
  missionLedgerSchema,
  missionUpdateStagesBodySchema,
  missionVerifyCriterionResultSchema,
  missionVerifyResultSchema,
  validateMissionAcceptanceCriteria,
} from './index.js'

const NOW = '2026-12-25T12:00:00.000Z'

const STAGES = [
  { id: 's1', kind: 'execute' as const },
  { id: 's2' },
  { id: '__verify__', kind: 'verify' as const },
]

describe('mission RTM protocol schemas & static ownership validator', () => {
  it('parses acceptanceCriteria defaults and criteriaResults in ledger, verifyResult and RPC bodies', () => {
    expect(MAX_MISSION_ACCEPTANCE_CRITERIA).toBe(50)
    expect(MISSION_AC_VERIFY_KINDS).toEqual(['unit', 'runtime_e2e', 'cutover', 'ui_e2e'])
    expect(MISSION_AC_RESULT_STATUSES).toEqual(['met', 'unmet', 'waived'])

    const ac = missionAcceptanceCriterionSchema.parse({
      id: 'AC-1',
      summary: '协议静态校验覆盖所有错误场景',
      ownerStageId: 's1',
      verifyKind: 'unit',
    })
    expect(ac.mandatory).toBe(true)

    const res = missionVerifyCriterionResultSchema.parse({
      id: 'AC-1',
      status: 'met',
      evidence: 'pnpm test pass',
    })
    expect(res.status).toBe('met')

    const verifyRes = missionVerifyResultSchema.parse({
      verdict: 'pass',
      tier: 'L2',
      summary: 'ok',
      checks: [{ name: 'unit', status: 'pass' }],
      findings: [],
      criteriaResults: [res],
    })
    expect(verifyRes.criteriaResults).toHaveLength(1)

    const ledger = missionLedgerSchema.parse({
      schemaVersion: 1,
      goal: 'RTM 契约',
      phase: 'planning',
      acceptanceCriteria: [ac],
      budget: {},
      updatedAt: NOW,
    })
    expect(ledger.acceptanceCriteria?.[0]?.mandatory).toBe(true)

    const createReq = missionCreateBodySchema.parse({
      goal: 'RTM 创建',
      stages: [{ id: 's1', title: 'S1', prompt: 'do s1', projectPath: '/repo/a' }],
      acceptanceCriteria: [
        { id: 'AC-1', summary: 's1 完成', ownerStageId: 's1', verifyKind: 'unit' },
      ],
    })
    expect(createReq.acceptanceCriteria?.[0]?.mandatory).toBe(true)

    const updateReq = missionUpdateStagesBodySchema.parse({
      chatId: 'miss00000001',
      stages: [{ id: 's1', title: 'S1', prompt: 'do s1', projectPath: '/repo/a' }],
      acceptanceCriteria: [
        {
          id: 'AC-1',
          summary: 's1 完成',
          ownerStageId: 's1',
          verifyKind: 'cutover',
          mandatory: false,
        },
      ],
    })
    expect(updateReq.acceptanceCriteria?.[0]?.mandatory).toBe(false)
  })

  it('allows omitted or empty acceptanceCriteria with zero burden (progressive enforcement 2A)', () => {
    expect(validateMissionAcceptanceCriteria(undefined, STAGES)).toEqual({ ok: true })
    expect(validateMissionAcceptanceCriteria([], STAGES)).toEqual({ ok: true })
    expect(validateMissionAcceptanceCriteria(undefined, [])).toEqual({ ok: true })
  })

  it('accepts valid unique ACs claimed by non-verify stages', () => {
    expect(
      validateMissionAcceptanceCriteria(
        [
          { id: 'AC-1', ownerStageId: 's1' },
          { id: 'AC-2', ownerStageId: 's2' },
        ],
        STAGES,
      ),
    ).toEqual({ ok: true })
  })

  it.each([
    {
      label: 'duplicate AC id',
      criteria: [
        { id: 'AC-1', ownerStageId: 's1' },
        { id: 'AC-1', ownerStageId: 's2' },
      ],
      pattern: /重复的验收标准 ID：AC-1/,
    },
    {
      label: 'dangling ownerStageId',
      criteria: [{ id: 'AC-1', ownerStageId: 's-missing' }],
      pattern: /不存在的认领阶段：s-missing/,
    },
    {
      label: 'verify stage claiming AC',
      criteria: [{ id: 'AC-1', ownerStageId: '__verify__' }],
      pattern: /不得由终态验收阶段.*__verify__/,
    },
    {
      label: 'exceeding max acceptanceCriteria count',
      criteria: Array.from({ length: MAX_MISSION_ACCEPTANCE_CRITERIA + 1 }, (_, i) => ({
        id: `AC-${i + 1}`,
        ownerStageId: 's1',
      })),
      pattern: /验收标准数量超出上限/,
    },
  ])('rejects invalid RTM: $label', ({ criteria, pattern }) => {
    const result = validateMissionAcceptanceCriteria(criteria, STAGES)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toMatch(pattern)
    }
  })
})
