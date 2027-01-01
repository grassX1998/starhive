import { describe, expect, it } from 'vitest'

import {
  DEFAULT_TIME_GATE_PROMPT,
  isBlockingVerifyFindingSeverity,
  MAX_MISSION_ACCEPTANCE_CRITERIA,
  MISSION_AC_RESULT_STATUSES,
  MISSION_AC_VERIFY_KINDS,
  MISSION_STAGE_KINDS,
  MISSION_STAGE_WORKSPACE_TARGETS,
  MISSION_VERIFY_FINDING_SEVERITIES,
  missionAcceptanceCriterionSchema,
  missionControlBodySchema,
  missionCreateBodySchema,
  missionLedgerSchema,
  missionStageInputSchema,
  missionStageSchema,
  missionTimeGateSchema,
  missionUpdateStagesBodySchema,
  missionVerifyCriterionResultSchema,
  missionVerifyFindingSchema,
  missionVerifyResultSchema,
  resolveMissionStageAdvanceOn,
  resolveMissionStageWorkspaceMode,
  validateMissionAcceptanceCriteria,
  validateMissionStagesDag,
} from './index.js'

const NOW = '2026-12-25T12:00:00.000Z'

const STAGES = [
  { id: 's1', kind: 'execute' as const },
  { id: 's2' },
  { id: 'gate-1', kind: 'time_gate' as const },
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
      label: 'time_gate stage claiming AC',
      criteria: [{ id: 'AC-1', ownerStageId: 'gate-1' }],
      pattern: /不得由时间门禁阶段.*gate-1/,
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

  it('supports time_gate stage kind, normalizes prompt/advanceOn, and validates timeGate schema', () => {
    expect(MISSION_STAGE_KINDS).toEqual(['execute', 'verify', 'time_gate'])

    const parsedGate = missionStageInputSchema.parse({
      id: 'gate-release',
      kind: 'time_gate',
      title: '等待非高峰期窗口',
      projectPath: '/repo/starhive',
      advanceOn: 'pr_merged',
      timeGate: {
        notBefore: '2026-12-26T14:00:00.000Z',
        allowedWindow: { startHour: 22, endHour: 6, timezone: 'Asia/Shanghai', daysOfWeek: [1, 2, 3, 4, 5] },
        reason: '等待夜间低峰窗口发布',
      },
    })
    expect(parsedGate.advanceOn).toBe('completed')
    expect(parsedGate.prompt).toBe('等待夜间低峰窗口发布')

    const parsedDefaultPrompt = missionStageInputSchema.parse({
      id: 'gate-default',
      kind: 'time_gate',
      title: '等待放行',
      projectPath: '/repo/starhive',
      timeGate: { notBefore: '2026-12-26T14:00:00.000Z' },
    })
    expect(parsedDefaultPrompt.prompt).toBe(DEFAULT_TIME_GATE_PROMPT)

    expect(missionTimeGateSchema.safeParse({}).success).toBe(false)
    expect(
      missionTimeGateSchema.safeParse({
        allowedWindow: { startHour: 22, endHour: 6, timezone: 'Invalid/Timezone' },
      }).success,
    ).toBe(false)
    expect(
      missionStageInputSchema.safeParse({
        id: 'gate-missing',
        kind: 'time_gate',
        title: '缺少配置',
        projectPath: '/repo/starhive',
      }).success,
    ).toBe(false)
    expect(
      missionStageInputSchema.safeParse({
        id: 'exec-no-prompt',
        kind: 'execute',
        title: '缺少 prompt',
        projectPath: '/repo/starhive',
      }).success,
    ).toBe(false)
  })

  it('supports workspaceTarget enum, normalizes defaults, and enforces DAG inplace guardrail', () => {
    expect(MISSION_STAGE_WORKSPACE_TARGETS).toEqual(['project', 'device_workspace', 'bot_ui'])

    const devStage = missionStageInputSchema.parse({
      id: 'ops-1',
      title: '设备工作区巡检',
      prompt: '更新脚本',
      workspaceTarget: 'device_workspace',
    })
    expect(devStage.workspaceTarget).toBe('device_workspace')
    expect(devStage.projectPath).toBeUndefined()
    expect(devStage.advanceOn).toBe('completed')
    expect(devStage.workspaceMode).toBe('inplace')

    const botUiStage = missionStageInputSchema.parse({
      id: 'ui-1',
      title: '更新 Bot UI',
      prompt: '更新 ui/pages.json',
      workspaceTarget: 'bot_ui',
    })
    expect(botUiStage.advanceOn).toBe('completed')
    expect(botUiStage.workspaceMode).toBe('inplace')

    expect(resolveMissionStageAdvanceOn({ workspaceTarget: 'bot_ui' })).toBe('completed')
    expect(resolveMissionStageAdvanceOn({ workspaceTarget: 'device_workspace' })).toBe('completed')
    expect(resolveMissionStageAdvanceOn({ kind: 'verify' })).toBe('completed')
    expect(resolveMissionStageAdvanceOn({ workspaceTarget: 'project' })).toBe('pr_merged')
    expect(resolveMissionStageWorkspaceMode({ workspaceTarget: 'bot_ui' })).toBe('inplace')
    expect(resolveMissionStageWorkspaceMode({ kind: 'verify', workspaceTarget: 'bot_ui' })).toBeUndefined()

    // 同工作区无依赖并发 inplace 写阶段触发护栏 1 硬拦截；串行依赖则通过
    const concurrentDag = validateMissionStagesDag([
      {
        id: 'ui-a',
        dependsOn: [],
        workspaceTarget: 'bot_ui',
        projectPath: '/broker/bot-workspaces/bot-1',
        workspaceMode: 'inplace',
      },
      {
        id: 'ui-b',
        dependsOn: [],
        workspaceTarget: 'bot_ui',
        projectPath: '/broker/bot-workspaces/bot-1',
        workspaceMode: 'inplace',
        allowParallelRoot: true,
      },
    ])
    expect(concurrentDag.ok).toBe(false)

    const serialDag = validateMissionStagesDag([
      {
        id: 'ui-a',
        dependsOn: [],
        workspaceTarget: 'bot_ui',
        projectPath: '/broker/bot-workspaces/bot-1',
        workspaceMode: 'inplace',
      },
      {
        id: 'ui-b',
        dependsOn: ['ui-a'],
        workspaceTarget: 'bot_ui',
        projectPath: '/broker/bot-workspaces/bot-1',
        workspaceMode: 'inplace',
      },
    ])
    expect(serialDag.ok).toBe(true)
  })

  it.each([
    {
      label: 'project 缺省时缺少 projectPath',
      input: { id: 's1', title: 't', prompt: 'p' },
    },
    {
      label: 'project 显式声明但缺少 projectPath',
      input: { id: 's1', title: 't', prompt: 'p', workspaceTarget: 'project' },
    },
    {
      label: 'device_workspace 手传 projectPath',
      input: { id: 's1', title: 't', prompt: 'p', workspaceTarget: 'device_workspace', projectPath: '/tmp/a' },
    },
    {
      label: 'bot_ui 手传 projectPath',
      input: { id: 's1', title: 't', prompt: 'p', workspaceTarget: 'bot_ui', projectPath: '/tmp/b' },
    },
    {
      label: 'device_workspace 使用 pr_merged',
      input: { id: 's1', title: 't', prompt: 'p', workspaceTarget: 'device_workspace', advanceOn: 'pr_merged' },
    },
    {
      label: 'bot_ui 使用 pr_merged',
      input: { id: 's1', title: 't', prompt: 'p', workspaceTarget: 'bot_ui', advanceOn: 'pr_merged' },
    },
    {
      label: 'device_workspace 使用 copy',
      input: { id: 's1', title: 't', prompt: 'p', workspaceTarget: 'device_workspace', workspaceMode: 'copy' },
    },
    {
      label: 'bot_ui 使用 worktree',
      input: { id: 's1', title: 't', prompt: 'p', workspaceTarget: 'bot_ui', workspaceMode: 'worktree' },
    },
  ])('rejects invalid workspaceTarget stage input: $label', ({ input }) => {
    expect(missionStageInputSchema.safeParse(input).success).toBe(false)
  })

  it('normalizes verify finding severities (P0..P3/info), rejects unknown values, and parses verdictRepairAttempts & maxChildTasks', () => {
    expect(MISSION_VERIFY_FINDING_SEVERITIES).toEqual(['P0', 'P1', 'P2', 'P3', 'info'])
    expect(isBlockingVerifyFindingSeverity('P0')).toBe(true)
    expect(isBlockingVerifyFindingSeverity('P1')).toBe(true)
    expect(isBlockingVerifyFindingSeverity('P2')).toBe(false)
    expect(isBlockingVerifyFindingSeverity('P3')).toBe(false)
    expect(isBlockingVerifyFindingSeverity('info')).toBe(false)

    for (const [raw, expected] of [
      ['p0', 'P0'],
      [' p1 ', 'P1'],
      ['p2', 'P2'],
      ['p3', 'P3'],
      ['INFO', 'info'],
      [' Info ', 'info'],
    ] as const) {
      const parsed = missionVerifyFindingSchema.parse({ severity: raw, title: 't', detail: 'd' })
      expect(parsed.severity).toBe(expected)
    }

    for (const invalid of ['P4', 'critical', 'warning', '', 123]) {
      expect(
        missionVerifyFindingSchema.safeParse({ severity: invalid, title: 't', detail: 'd' }).success,
      ).toBe(false)
    }

    const stage = missionStageSchema.parse({
      id: '__verify__',
      kind: 'verify',
      title: '验收',
      prompt: 'verify',
      projectPath: '/repo/a',
      verdictRepairAttempts: 1,
      updatedAt: NOW,
    })
    expect(stage.verdictRepairAttempts).toBe(1)
    expect(
      missionStageSchema.safeParse({ ...stage, verdictRepairAttempts: 4 }).success,
    ).toBe(false)

    expect(
      missionControlBodySchema.parse({
        chatId: 'miss00000001',
        action: 'resume',
        maxChildTasks: 20,
      }).maxChildTasks,
    ).toBe(20)
    expect(
      missionControlBodySchema.safeParse({
        chatId: 'miss00000001',
        action: 'resume',
        maxChildTasks: 65,
      }).success,
    ).toBe(false)
    expect(
      missionControlBodySchema.safeParse({
        chatId: 'miss00000001',
        action: 'resume',
        maxChildTasks: 0,
      }).success,
    ).toBe(false)
  })
})
