import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MISSION_VERIFY_STAGE_ID,
  type MissionAcceptanceCriterion,
  type MissionLedger,
  type MissionVerifyResult,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createInitialMissionLedger,
  readMissionLedger,
  writeMissionLedger,
} from '../chat/storage/missionStore.js'
import { MissionRunner, type CreateMissionStageTaskInput } from './index.js'
import { computeMissionProgress } from './ledgerTransitions.js'
import { buildOwnerPlanMissionNotice } from './ownerPlanNotify.js'
import {
  countVerifyAutoFixRounds,
  planRerunVerify,
  planVerifyAutoFix,
  resolveEffectiveMaxFixRounds,
} from './verifyAutoFix.js'

const NOW = '2026-12-17T10:00:00.000Z'
const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-verify-autofix-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeFailVerifyResult(overrides: Partial<MissionVerifyResult> = {}): MissionVerifyResult {
  return {
    verdict: 'fail',
    tier: 'L3',
    summary: '发现 1 项 P1 阻断缺陷与 E2E 失败',
    checks: [
      { name: 'pnpm verify', command: 'pnpm verify', status: 'pass', evidence: 'all unit tests ok' },
      {
        name: 'Playwright E2E',
        command: 'node scripts/e2e.mjs',
        status: 'fail',
        evidence: 'AssertionError: verify badge missing',
      },
    ],
    findings: [
      {
        severity: 'P1',
        title: '验收节点缺少分层徽章',
        detail: 'MissionStageNode 未渲染 L3 徽章，导致用户无法区分验收层级。',
        file: 'packages/web/src/components/chat/MissionStageNode.tsx',
      },
      {
        severity: 'P2',
        title: '样式间距可微调',
        detail: '非阻断 UI 间距建议。',
      },
    ],
    ...overrides,
  }
}

function makeVerdictMarkdown(result: MissionVerifyResult): string {
  return `已完成验收检查。\n\n\`\`\`starhive-verify-verdict\n${JSON.stringify(result, null, 2)}\n\`\`\``
}

function makeLedgerWithVerify(overrides: Partial<MissionLedger> = {}): MissionLedger {
  const base = createInitialMissionLedger({
    goal: '落地验收 UI 与自迭代修复',
    stages: [
      {
        id: 's1',
        title: '阶段 1：实施改动',
        prompt: '实现核心逻辑',
        projectPath: '/repo/starhive',
      },
      {
        id: MISSION_VERIFY_STAGE_ID,
        kind: 'verify',
        title: '自动测试与方案验收',
        prompt: '执行验收',
        projectPath: '/repo/starhive',
        dependsOn: ['s1'],
        advanceOn: 'completed',
      },
    ],
    nowIso: NOW,
  })
  const stages = base.stages!.map(s =>
    s.id === 's1'
      ? {
          ...s,
          status: 'merged' as const,
          artifacts: {
            branch: 'task/s1',
            prNumber: 401,
            prState: 'merged',
            prUrl: 'https://github.com/org/repo/pull/401',
            changedFiles: ['packages/web/src/components/chat/MissionStageNode.tsx'],
          },
        }
      : { ...s, status: 'running' as const, chatId: 'verify-chat-1' },
  )
  return {
    ...base,
    phase: 'running',
    stages,
    budget: { ...base.budget, childTasksCreated: 2, maxChildTasks: 10 },
    ...overrides,
  }
}

describe('verifyAutoFix planner (Strategy B opt-in)', () => {
  it('defaults to Strategy A (pause) unless verificationPolicy.onFail === auto_fix', () => {
    const ledger = makeLedgerWithVerify()
    const verifyStage = ledger.stages!.find(s => s.id === MISSION_VERIFY_STAGE_ID)!
    const plan = planVerifyAutoFix({
      ledger,
      verifyStage,
      verifyResult: makeFailVerifyResult(),
      failReason: '验收未通过',
      nowIso: NOW,
    })
    expect(plan).toEqual({ action: 'pause', reason: '验收未通过' })
  })

  it('inserts verify-fix-1 with P0/P1 findings, failed checks, PR context and resets verify stage', () => {
    const ledger = makeLedgerWithVerify({
      verificationPolicy: { mode: 'auto', onFail: 'auto_fix', maxFixRounds: 2 },
    })
    const verifyStage = ledger.stages!.find(s => s.id === MISSION_VERIFY_STAGE_ID)!
    const plan = planVerifyAutoFix({
      ledger,
      verifyStage,
      verifyResult: makeFailVerifyResult(),
      failReason: '验收未通过',
      vcsKind: 'git-remote',
      nowIso: NOW,
    })

    expect(plan.action).toBe('auto_fix')
    if (plan.action !== 'auto_fix') return
    expect(plan.round).toBe(1)
    expect(plan.fixStage.id).toBe('verify-fix-1')
    expect(plan.fixStage.advanceOn).toBe('pr_merged')
    expect(plan.fixStage.dependsOn).toEqual(['s1'])
    expect(plan.fixStage.prompt).toContain('[P1] 验收节点缺少分层徽章')
    expect(plan.fixStage.prompt).toContain('AssertionError: verify badge missing')
    expect(plan.fixStage.prompt).toContain('PR #401')
    expect(plan.fixStage.prompt).toContain('保持工作区零改动')

    const nextStages = plan.nextLedger.stages!
    expect(nextStages.map(s => s.id)).toEqual(['s1', 'verify-fix-1', MISSION_VERIFY_STAGE_ID])
    const resetVerify = nextStages[2]!
    expect(resetVerify.status).toBe('pending')
    expect(resetVerify.chatId).toBeUndefined()
    expect(resetVerify.dependsOn).toEqual(['verify-fix-1'])
  })

  it('sets advanceOn=completed for non-git projects', () => {
    const ledger = makeLedgerWithVerify({
      verificationPolicy: { mode: 'auto', onFail: 'auto_fix' },
    })
    const verifyStage = ledger.stages!.find(s => s.id === MISSION_VERIFY_STAGE_ID)!
    const plan = planVerifyAutoFix({
      ledger,
      verifyStage,
      verifyResult: makeFailVerifyResult(),
      failReason: '验收未通过',
      vcsKind: 'non-git',
      nowIso: NOW,
    })
    expect(plan.action).toBe('auto_fix')
    if (plan.action === 'auto_fix') {
      expect(plan.fixStage.advanceOn).toBe('completed')
    }
  })

  it('forces workspaceMode=worktree and picks non-inplace templateStage for git-remote when tail execute stage is inplace', () => {
    const base = createInitialMissionLedger({
      goal: '多阶段含尾部 inplace 运维阶段',
      verificationPolicy: { mode: 'auto', onFail: 'auto_fix', maxFixRounds: 2 },
      stages: [
        {
          id: 's1',
          title: '代码实现',
          prompt: '实现功能',
          projectPath: '/repo/starhive',
          workspaceMode: 'worktree',
          advanceOn: 'pr_merged',
          baseRef: 'main',
          engine: 'agy',
          model: 'claude-sonnet-4-6',
          deliveryOverride: { mode: 'autopilot', autoMerge: true },
        },
        {
          id: 's2-cutover',
          title: '尾部切流脚本',
          prompt: '主目录切流',
          projectPath: '/repo/other-ops',
          dependsOn: ['s1'],
          workspaceMode: 'inplace',
          advanceOn: 'completed',
          engine: 'codex',
        },
        {
          id: MISSION_VERIFY_STAGE_ID,
          kind: 'verify',
          title: '自动验收',
          prompt: '验收',
          projectPath: '/repo/starhive',
          dependsOn: ['s2-cutover'],
          advanceOn: 'completed',
        },
      ],
      nowIso: NOW,
    })
    const ledger: MissionLedger = {
      ...base,
      phase: 'running',
      stages: base.stages!.map(s =>
        s.id === MISSION_VERIFY_STAGE_ID
          ? { ...s, status: 'running' as const, chatId: 'verify-chat-1' }
          : { ...s, status: 'completed' as const },
      ),
    }
    const verifyStage = ledger.stages!.find(s => s.id === MISSION_VERIFY_STAGE_ID)!
    const plan = planVerifyAutoFix({
      ledger,
      verifyStage,
      verifyResult: makeFailVerifyResult(),
      failReason: '验收未通过',
      vcsKind: 'git-remote',
      nowIso: NOW,
    })

    expect(plan.action).toBe('auto_fix')
    if (plan.action !== 'auto_fix') return
    expect(plan.fixStage.workspaceMode).toBe('worktree')
    expect(plan.fixStage.advanceOn).toBe('pr_merged')
    expect(plan.fixStage.projectPath).toBe('/repo/starhive')
    expect(plan.fixStage.baseRef).toBe('main')
    expect(plan.fixStage.engine).toBe('agy')
    expect(plan.fixStage.model).toBe('claude-sonnet-4-6')
    expect(plan.fixStage.deliveryOverride).toEqual({ mode: 'autopilot', autoMerge: true })
  })

  it('never inherits inplace for git-remote even when all execute stages are inplace', () => {
    const ledger = makeLedgerWithVerify({
      verificationPolicy: { mode: 'auto', onFail: 'auto_fix' },
    })
    ledger.stages = ledger.stages!.map(s =>
      s.id === 's1' ? { ...s, workspaceMode: 'inplace' as const, advanceOn: 'completed' as const } : s,
    )
    const verifyStage = ledger.stages.find(s => s.id === MISSION_VERIFY_STAGE_ID)!
    const plan = planVerifyAutoFix({
      ledger,
      verifyStage,
      verifyResult: makeFailVerifyResult(),
      failReason: '验收未通过',
      vcsKind: 'git-remote',
      nowIso: NOW,
    })
    expect(plan.action).toBe('auto_fix')
    if (plan.action === 'auto_fix') {
      expect(plan.fixStage.workspaceMode).toBe('worktree')
      expect(plan.fixStage.advanceOn).toBe('pr_merged')
    }
  })

  it('guards verifyAutoFix edge cases: vcsKind=undefined never assumes non-git inplace, git-local uses worktree + completed', () => {
    const ledger = makeLedgerWithVerify({
      verificationPolicy: { mode: 'auto', onFail: 'auto_fix' },
    })
    ledger.stages = ledger.stages!.map(s =>
      s.id === 's1' ? { ...s, workspaceMode: 'inplace' as const, advanceOn: 'completed' as const } : s,
    )
    const verifyStage = ledger.stages.find(s => s.id === MISSION_VERIFY_STAGE_ID)!

    // 1) inspectProject 瞬态失败（vcsKind=undefined）绝不误判 non-git 透传 inplace
    const unknownPlan = planVerifyAutoFix({
      ledger,
      verifyStage,
      verifyResult: makeFailVerifyResult(),
      failReason: '验收未通过',
      nowIso: NOW,
    })
    expect(unknownPlan.action).toBe('auto_fix')
    if (unknownPlan.action === 'auto_fix') {
      expect(unknownPlan.fixStage.workspaceMode).toBe('worktree')
      expect(unknownPlan.fixStage.advanceOn).toBe('pr_merged')
    }

    // 2) git-local 无远端 -> worktree + advanceOn=completed（不要求创建 PR）
    const localPlan = planVerifyAutoFix({
      ledger,
      verifyStage,
      verifyResult: makeFailVerifyResult(),
      failReason: '验收未通过',
      vcsKind: 'git-local',
      nowIso: NOW,
    })
    expect(localPlan.action).toBe('auto_fix')
    if (localPlan.action === 'auto_fix') {
      expect(localPlan.fixStage.workspaceMode).toBe('worktree')
      expect(localPlan.fixStage.advanceOn).toBe('completed')
      expect(localPlan.fixStage.prompt).toContain('本地仓无远端')
    }
  })

  it('planRerunVerify skips unfinished verify-fix stages and resets __verify__ dependsOn to active execute leaves', () => {
    const ledger = makeLedgerWithVerify({ phase: 'paused', pausedReason: 'verify-fix-1 卡死' })
    const s1 = ledger.stages![0]!
    const verify = ledger.stages![1]!
    ledger.stages = [
      s1,
      {
        ...s1,
        id: 'verify-fix-1',
        title: '验收缺陷修复（第 1 轮）',
        status: 'running',
        chatId: 'fix-chat-1',
        dependsOn: ['s1'],
      },
      {
        ...verify,
        status: 'pending',
        chatId: 'old-verify-chat',
        artifacts: { verifyResult: makeFailVerifyResult() },
        dependsOn: ['verify-fix-1'],
      },
    ]

    const plan = planRerunVerify({ ledger, reason: '外部修复 PR 已合入', nowIso: NOW })
    expect(plan.stagesToStop.map(s => s.chatId)).toEqual(['fix-chat-1', 'old-verify-chat'])
    expect(plan.unbindChatIds).toEqual(['fix-chat-1', 'old-verify-chat'])
    expect(plan.nextLedger.phase).toBe('running')
    expect(plan.nextLedger.pausedReason).toBeUndefined()
    expect(plan.nextLedger.stages?.find(s => s.id === 'verify-fix-1')?.status).toBe('skipped')
    const resetVerify = plan.nextLedger.stages?.find(s => s.id === MISSION_VERIFY_STAGE_ID)
    expect(resetVerify?.status).toBe('pending')
    expect(resetVerify?.chatId).toBeUndefined()
    expect(resetVerify?.artifacts).toBeUndefined()
    expect(resetVerify?.dependsOn).toEqual(['s1'])
  })

  it.each([
    {
      name: 'hard caps maxFixRounds at 2 even when configured higher',
      maxFixRounds: 5,
      usedFixIds: ['verify-fix-1', 'verify-fix-2'],
      expectedMatch: '自动修复已达上限（2/2 轮）',
    },
    {
      name: 'respects configured maxFixRounds=1',
      maxFixRounds: 1,
      usedFixIds: ['verify-fix-1'],
      expectedMatch: '自动修复已达上限（1/1 轮）',
    },
    {
      name: 'falls back to pause when maxChildTasks budget is exhausted',
      maxFixRounds: 2,
      usedFixIds: [],
      childTasksCreated: 10,
      maxChildTasks: 10,
      expectedMatch: '已达子任务数量上限',
    },
    {
      name: 'falls back to pause when fewer than 2 budget slots remain (1 slot left)',
      maxFixRounds: 2,
      usedFixIds: [],
      childTasksCreated: 9,
      maxChildTasks: 10,
      expectedMatch: '剩余预算不足 2 槽',
    },
  ])('$name', ({ maxFixRounds, usedFixIds, childTasksCreated, maxChildTasks, expectedMatch }) => {
    const ledger = makeLedgerWithVerify({
      verificationPolicy: { mode: 'auto', onFail: 'auto_fix', maxFixRounds },
    })
    if (childTasksCreated !== undefined && maxChildTasks !== undefined) {
      ledger.budget.childTasksCreated = childTasksCreated
      ledger.budget.maxChildTasks = maxChildTasks
    }
    const existingFixes = usedFixIds.map(id => ({
      ...ledger.stages![0]!,
      id,
      status: 'merged' as const,
    }))
    const verifyStage = ledger.stages!.find(s => s.id === MISSION_VERIFY_STAGE_ID)!
    ledger.stages = [ledger.stages![0]!, ...existingFixes, verifyStage]

    expect(resolveEffectiveMaxFixRounds(ledger)).toBe(Math.min(maxFixRounds, 2))
    expect(countVerifyAutoFixRounds(ledger.stages)).toBe(usedFixIds.length)

    const plan = planVerifyAutoFix({
      ledger,
      verifyStage,
      verifyResult: makeFailVerifyResult(),
      failReason: '验收未通过',
      nowIso: NOW,
    })
    expect(plan.action).toBe('pause')
    if (plan.action === 'pause') {
      expect(plan.reason).toContain(expectedMatch)
    }
  })

  it('falls back to pause when verifyResult is missing or has no P0/P1 findings', () => {
    const ledger = makeLedgerWithVerify({
      verificationPolicy: { mode: 'auto', onFail: 'auto_fix' },
    })
    const verifyStage = ledger.stages!.find(s => s.id === MISSION_VERIFY_STAGE_ID)!

    expect(
      planVerifyAutoFix({
        ledger,
        verifyStage,
        failReason: 'JSON 解析失败',
        nowIso: NOW,
      }),
    ).toEqual({ action: 'pause', reason: 'JSON 解析失败' })

    expect(
      planVerifyAutoFix({
        ledger,
        verifyStage,
        verifyResult: makeFailVerifyResult({
          findings: [{ severity: 'P2', title: '仅建议', detail: '无阻断缺陷' }],
        }),
        failReason: '无 P0/P1 但检查失败',
        nowIso: NOW,
      }),
    ).toEqual({ action: 'pause', reason: '无 P0/P1 但检查失败' })
  })

  it('triggers auto_fix when findings have no P0/P1 but criteriaResults has unmet AC, and injects RTM section', () => {
    const acceptanceCriteria: MissionAcceptanceCriterion[] = [
      { id: 'AC-1', summary: '新模块接通主入口', ownerStageId: 's1', verifyKind: 'cutover', mandatory: true },
      { id: 'AC-2', summary: '单测全绿', ownerStageId: 's1', verifyKind: 'unit', mandatory: true },
    ]
    const ledger = makeLedgerWithVerify({
      acceptanceCriteria,
      verificationPolicy: { mode: 'auto', onFail: 'auto_fix', maxFixRounds: 2 },
    })
    const verifyStage = ledger.stages!.find(s => s.id === MISSION_VERIFY_STAGE_ID)!
    const plan = planVerifyAutoFix({
      ledger,
      verifyStage,
      verifyResult: makeFailVerifyResult({
        findings: [],
        criteriaResults: [
          { id: 'AC-1', status: 'unmet', evidence: 'rg 未发现主入口引用' },
          { id: 'AC-2', status: 'met', evidence: 'vitest passed' },
        ],
      }),
      failReason: '存在未满足的 RTM 验收标准（unmet）：AC-1',
      vcsKind: 'git-remote',
      nowIso: NOW,
    })

    expect(plan.action).toBe('auto_fix')
    if (plan.action !== 'auto_fix') return
    expect(plan.fixStage.description).toContain('补齐验收未满足的 1 项 RTM 验收标准')
    expect(plan.fixStage.prompt).toContain('## 未满足的验收标准（RTM AC）')
    expect(plan.fixStage.prompt).toContain('**AC-1**')
    expect(plan.fixStage.prompt).toContain('新模块接通主入口')
    expect(plan.fixStage.prompt).toContain('rg 未发现主入口引用')
  })

  it('falls back to pause when no P0/P1 and no unmet AC (e.g. mandatory AC illegally waived)', () => {
    const ledger = makeLedgerWithVerify({
      acceptanceCriteria: [
        { id: 'AC-1', summary: '必达项', ownerStageId: 's1', verifyKind: 'unit', mandatory: true },
      ],
      verificationPolicy: { mode: 'auto', onFail: 'auto_fix', maxFixRounds: 2 },
    })
    const verifyStage = ledger.stages!.find(s => s.id === MISSION_VERIFY_STAGE_ID)!
    const plan = planVerifyAutoFix({
      ledger,
      verifyStage,
      verifyResult: makeFailVerifyResult({
        findings: [],
        criteriaResults: [{ id: 'AC-1', status: 'waived', waiveReason: '试图绕过' }],
      }),
      failReason: '强制必达 AC（mandatory=true）禁止自动豁免放行：AC-1',
      vcsKind: 'git-remote',
      nowIso: NOW,
    })
    expect(plan).toEqual({
      action: 'pause',
      reason: '强制必达 AC（mandatory=true）禁止自动豁免放行：AC-1',
    })
  })

  it('formats RTM coverage stats and gap details in ownerPlanNotify', () => {
    const ledger = makeLedgerWithVerify({
      phase: 'paused',
      pausedReason: 'RTM 验收未通过',
      acceptanceCriteria: [
        { id: 'AC-1', summary: '必达项 1', ownerStageId: 's1', verifyKind: 'unit', mandatory: true },
        { id: 'AC-2', summary: '必达项 2', ownerStageId: 's1', verifyKind: 'cutover', mandatory: true },
        { id: 'AC-3', summary: '必达项 3', ownerStageId: 's1', verifyKind: 'ui_e2e', mandatory: true },
      ],
    })
    ledger.stages = ledger.stages!.map(s =>
      s.id === MISSION_VERIFY_STAGE_ID
        ? {
            ...s,
            status: 'failed' as const,
            artifacts: {
              verifyResult: makeFailVerifyResult({
                findings: [],
                criteriaResults: [
                  { id: 'AC-1', status: 'unmet', evidence: '缺少断言' },
                  { id: 'AC-2', status: 'waived', waiveReason: '先跳过' },
                ],
              }),
            },
          }
        : s,
    )
    const notice = buildOwnerPlanMissionNotice({
      kind: 'mission_paused',
      missionChatId: 'mission-rtm-1',
      stageId: MISSION_VERIFY_STAGE_ID,
      reason: 'RTM 验收未通过',
      summary: 'RTM 验收未通过',
      progress: computeMissionProgress(ledger),
      ledger,
      at: NOW,
    })
    expect(notice).toContain('RTM 覆盖：met=0 / unmet=1 / waived=1 / missing=1（共声明 3 项）')
    expect(notice).toContain('[UNMET] AC-1')
    expect(notice).toContain('[违规 WAIVED] AC-2：必达项禁止自动豁免')
    expect(notice).toContain('[MISSING] AC-3')
  })
})

describe('MissionRunner Strategy B opt-in auto-fix integration', () => {
  it('auto-inserts verify-fix-1 on verify FAIL, re-runs verify after PR merge, and completes on PASS', async () => {
    const root = makeTempRoot()
    const missionId = 'mission-autofix-ok'
    await writeMissionLedger(
      root,
      missionId,
      createInitialMissionLedger({
        goal: '验证受控自迭代修复闭环',
        verificationPolicy: { mode: 'auto', onFail: 'auto_fix', maxFixRounds: 2 },
        stages: [
          {
            id: 's1',
            title: '实施阶段',
            prompt: '实现功能',
            projectPath: '/repo/starhive',
          },
          {
            id: MISSION_VERIFY_STAGE_ID,
            kind: 'verify',
            title: '自动测试验收',
            prompt: '验收',
            projectPath: '/repo/starhive',
            dependsOn: ['s1'],
            advanceOn: 'completed',
          },
        ],
        nowIso: NOW,
      }),
    )

    const dispatched: CreateMissionStageTaskInput[] = []
    const recycled: string[] = []
    const details = new Map<string, Record<string, unknown>>()
    let seq = 0

    const runner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async input => {
        dispatched.push(input)
        seq += 1
        return { chatId: `task-${seq}`, branch: `task/b${seq}` }
      },
      getTaskDetail: async chatId => details.get(chatId) ?? null,
      inspectProject: async () => ({ vcsKind: 'git-remote' as const }),
      scheduleStageTaskRecycle: vi.fn(({ chatId }) => {
        recycled.push(chatId)
      }),
      now: () => new Date(NOW),
    })

    await runner.startMission(missionId)
    expect(dispatched.map(d => d.stageId)).toEqual(['s1'])

    // s1 PR 合并 -> 派发 __verify__
    details.set('task-1', {
      remoteStatus: { pr: { number: 501, state: 'merged', url: 'https://github.com/org/repo/pull/501' } },
      changedFiles: ['packages/web/src/components/chat/MissionStageNode.tsx'],
    })
    await runner.onTaskSignal({ chatId: 'task-1', event: 'pr_merged' })
    expect(dispatched.map(d => d.stageId)).toEqual(['s1', MISSION_VERIFY_STAGE_ID])

    // 第 1 轮 __verify__ 判 FAIL（含 P1）-> 自动插入并派发 verify-fix-1，同时回收旧验收任务
    details.set('task-2', {
      turnState: 'idle',
      lastAssistantText: makeVerdictMarkdown(makeFailVerifyResult()),
    })
    await runner.onTaskSignal({ chatId: 'task-2', event: 'completed' })
    expect(dispatched.map(d => d.stageId)).toEqual(['s1', MISSION_VERIFY_STAGE_ID, 'verify-fix-1'])
    expect(recycled).toContain('task-2')

    const midLedger = await readMissionLedger(root, missionId)
    expect(midLedger?.phase).toBe('running')
    expect(midLedger?.stages?.map(s => s.id)).toEqual(['s1', 'verify-fix-1', MISSION_VERIFY_STAGE_ID])
    expect(midLedger?.stages?.[2]?.status).toBe('pending')
    expect(midLedger?.stages?.[2]?.dependsOn).toEqual(['verify-fix-1'])

    // verify-fix-1 PR 合并 -> 自动重跑 __verify__
    details.set('task-3', {
      remoteStatus: { pr: { number: 502, state: 'merged', url: 'https://github.com/org/repo/pull/502' } },
      changedFiles: ['packages/web/src/components/chat/MissionStageNode.tsx'],
    })
    await runner.onTaskSignal({ chatId: 'task-3', event: 'pr_merged' })
    expect(dispatched.map(d => d.stageId)).toEqual([
      's1',
      MISSION_VERIFY_STAGE_ID,
      'verify-fix-1',
      MISSION_VERIFY_STAGE_ID,
    ])

    // 复验 PASS -> Mission 进入 completed
    details.set('task-4', {
      turnState: 'idle',
      lastAssistantText: makeVerdictMarkdown({
        verdict: 'pass',
        tier: 'L3',
        summary: '全部缺陷已修复，E2E 与单测全绿',
        checks: [{ name: 'pnpm verify', command: 'pnpm verify', status: 'pass', evidence: 'ok' }],
        findings: [],
      }),
    })
    await runner.onTaskSignal({ chatId: 'task-4', event: 'completed' })

    const finalLedger = await readMissionLedger(root, missionId)
    expect(finalLedger?.phase).toBe('completed')
    expect(finalLedger?.stages?.[2]?.artifacts?.verifyResult?.verdict).toBe('pass')
  })

  it('pauses and falls back to Strategy A when fix stage hits high-risk path downgrade', async () => {
    const root = makeTempRoot()
    const missionId = 'mission-autofix-highrisk'
    await writeMissionLedger(
      root,
      missionId,
      createInitialMissionLedger({
        goal: '高危路径熔断回归测试',
        verificationPolicy: { mode: 'auto', onFail: 'auto_fix', maxFixRounds: 2 },
        stages: [
          {
            id: 's1',
            title: '实施阶段',
            prompt: '实现功能',
            projectPath: '/repo/starhive',
          },
          {
            id: MISSION_VERIFY_STAGE_ID,
            kind: 'verify',
            title: '自动测试验收',
            prompt: '验收',
            projectPath: '/repo/starhive',
            dependsOn: ['s1'],
            advanceOn: 'completed',
          },
        ],
        nowIso: NOW,
      }),
    )

    const details = new Map<string, Record<string, unknown>>()
    let seq = 0
    const runner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async () => {
        seq += 1
        return { chatId: `hr-task-${seq}`, branch: `task/hr${seq}` }
      },
      getTaskDetail: async chatId => details.get(chatId) ?? null,
      inspectProject: async () => ({ vcsKind: 'git-remote' as const }),
      now: () => new Date(NOW),
    })

    await runner.startMission(missionId)
    details.set('hr-task-1', { remoteStatus: { pr: { number: 601, state: 'merged' } } })
    await runner.onTaskSignal({ chatId: 'hr-task-1', event: 'pr_merged' })

    details.set('hr-task-2', {
      turnState: 'idle',
      lastAssistantText: makeVerdictMarkdown(makeFailVerifyResult()),
    })
    await runner.onTaskSignal({ chatId: 'hr-task-2', event: 'completed' })

    // verify-fix-1 (hr-task-3) 命中高危路径降级 Draft -> 立即熔断暂停回落策略 A
    await runner.onTaskSignal({
      chatId: 'hr-task-3',
      event: 'draft_downgraded',
      reason: '修复阶段命中高危路径 .github/workflows/ci.yml，已降级 Draft',
    })

    const paused = await readMissionLedger(root, missionId)
    expect(paused?.phase).toBe('paused')
    expect(paused?.pausedReason).toContain('高危路径')
    expect(paused?.stages?.find(s => s.id === 'verify-fix-1')?.status).toBe('paused')
  })

  it('rerunVerify atomically stops stuck verify-fix-1, resets __verify__ and re-dispatches with fetchRemote', async () => {
    const root = makeTempRoot()
    const missionId = 'mission-rerun-verify'
    await writeMissionLedger(
      root,
      missionId,
      createInitialMissionLedger({
        goal: '验证 rerun_verify 原子重跑验收',
        verificationPolicy: { mode: 'auto', onFail: 'auto_fix', maxFixRounds: 2 },
        stages: [
          { id: 's1', title: '实施阶段', prompt: '实现功能', projectPath: '/repo/starhive' },
          {
            id: MISSION_VERIFY_STAGE_ID,
            kind: 'verify',
            title: '自动测试验收',
            prompt: '验收',
            projectPath: '/repo/starhive',
            dependsOn: ['s1'],
            advanceOn: 'completed',
          },
        ],
        nowIso: NOW,
      }),
    )

    const dispatched: CreateMissionStageTaskInput[] = []
    const details = new Map<string, Record<string, unknown>>()
    const stopTask = vi.fn(async () => undefined)
    let seq = 0

    const runner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async input => {
        dispatched.push(input)
        seq += 1
        return { chatId: `rv-task-${seq}`, branch: `task/rv${seq}` }
      },
      getTaskDetail: async chatId => details.get(chatId) ?? null,
      inspectProject: async () => ({ vcsKind: 'git-remote' as const }),
      stopTask,
      now: () => new Date(NOW),
    })

    await runner.startMission(missionId)
    details.set('rv-task-1', { remoteStatus: { pr: { number: 701, state: 'merged' } } })
    await runner.onTaskSignal({ chatId: 'rv-task-1', event: 'pr_merged' })
    details.set('rv-task-2', {
      turnState: 'idle',
      lastAssistantText: makeVerdictMarkdown(makeFailVerifyResult()),
    })
    await runner.onTaskSignal({ chatId: 'rv-task-2', event: 'completed' })

    // verify-fix-1 (rv-task-3) 处于 running 卡死态，外部已直接合入修复 PR，调用 rerunVerify 原子跳过并重跑验收
    expect(dispatched.map(d => d.stageId)).toEqual(['s1', MISSION_VERIFY_STAGE_ID, 'verify-fix-1'])
    const rerunLedger = await runner.rerunVerify(missionId, '外部修复 PR 已合入 master')

    expect(stopTask).toHaveBeenCalledWith('rv-task-3', undefined)
    expect(rerunLedger.phase).toBe('running')
    expect(rerunLedger.stages?.find(s => s.id === 'verify-fix-1')?.status).toBe('skipped')
    const verifyStage = rerunLedger.stages?.find(s => s.id === MISSION_VERIFY_STAGE_ID)
    expect(verifyStage?.status).toBe('running')
    expect(verifyStage?.chatId).toBe('rv-task-4')
    expect(verifyStage?.dependsOn).toEqual(['s1'])
    expect(dispatched[3]?.stageId).toBe(MISSION_VERIFY_STAGE_ID)
    expect(dispatched[3]?.fetchRemote).toBe(true)
    expect(runner.isStageTask('rv-task-3')).toBe(false)
    expect(runner.isStageTask('rv-task-4')).toBe(true)
  })

  it('triggers anti-loop pause when previous verify-fix stage was skipped as noOp', () => {
    const ledger = makeLedgerWithVerify({
      verificationPolicy: { mode: 'auto', onFail: 'auto_fix', maxFixRounds: 2 },
    })
    const s1 = ledger.stages![0]!
    const verify = ledger.stages![1]!
    ledger.stages = [
      s1,
      {
        ...s1,
        id: 'verify-fix-1',
        title: '验收缺陷修复（第 1 轮）',
        status: 'skipped',
        artifacts: { noOp: true, summary: 'no-op' },
        dependsOn: ['s1'],
      },
      { ...verify, dependsOn: ['verify-fix-1'] },
    ]
    const plan = planVerifyAutoFix({
      ledger,
      verifyStage: ledger.stages[2]!,
      verifyResult: makeFailVerifyResult(),
      failReason: '重跑验收依然失败',
      vcsKind: 'git-remote',
      nowIso: NOW,
    })
    expect(plan.action).toBe('pause')
    if (plan.action === 'pause') {
      expect(plan.reason).toContain('no-op')
      expect(plan.reason).toContain('反循环保护')
    }
  })

  it('repairs __verify__ format_error in-place once (without creating new child task), succeeds on fixed JSON, and fails closed on 2nd failure or send error', async () => {
    const root = makeTempRoot()
    const missionId = 'mission-verdict-repair-ok'
    await writeMissionLedger(
      root,
      missionId,
      createInitialMissionLedger({
        goal: '验证同子任务 1 轮轻量 JSON 纠偏',
        acceptanceCriteria: [
          { id: 'AC-1', summary: '单测全绿', ownerStageId: 's1', verifyKind: 'unit', mandatory: true },
          { id: 'AC-2', summary: '文档同步', ownerStageId: 's1', verifyKind: 'unit', mandatory: true },
        ],
        stages: [
          { id: 's1', title: '实施阶段', prompt: '实现功能', projectPath: '/repo/starhive' },
          {
            id: MISSION_VERIFY_STAGE_ID,
            kind: 'verify',
            title: '自动测试验收',
            prompt: '验收',
            projectPath: '/repo/starhive',
            dependsOn: ['s1'],
            advanceOn: 'completed',
          },
        ],
        nowIso: NOW,
      }),
    )

    const details = new Map<string, Record<string, unknown>>()
    const sentRepairs: Array<{ chatId: string; text: string; clientMessageId: string }> = []
    let seq = 0
    const runner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async () => {
        seq += 1
        return { chatId: `vr-task-${seq}`, branch: `task/vr${seq}` }
      },
      getTaskDetail: async chatId => details.get(chatId) ?? null,
      sendToStageTask: async req => {
        sentRepairs.push({ chatId: req.chatId, text: req.text, clientMessageId: req.clientMessageId })
      },
      inspectProject: async () => ({ vcsKind: 'git-remote' as const }),
      now: () => new Date(NOW),
    })

    await runner.startMission(missionId)
    details.set('vr-task-1', { remoteStatus: { pr: { number: 801, state: 'merged' } } })
    await runner.onTaskSignal({ chatId: 'vr-task-1', event: 'pr_merged' })
    expect(seq).toBe(2)

    // 首次验收输出：pass + 零缺陷但漏填 AC-2 -> 命中 format_error，同子任务发送 1 轮轻量纠偏
    details.set('vr-task-2', {
      turnState: 'idle',
      lastAssistantText: makeVerdictMarkdown({
        verdict: 'pass',
        tier: 'L2',
        summary: '全部检查通过',
        checks: [{ name: 'pnpm verify', status: 'pass', evidence: 'ok' }],
        criteriaResults: [{ id: 'AC-1', status: 'met', evidence: 'ok' }],
        findings: [{ severity: 'P3', title: '小建议', detail: '可精简变量名' }],
      }),
    })
    await runner.onTaskSignal({ chatId: 'vr-task-2', event: 'completed' })

    expect(sentRepairs).toHaveLength(1)
    expect(sentRepairs[0]!.chatId).toBe('vr-task-2')
    expect(sentRepairs[0]!.clientMessageId).toMatch(/^mission-verdict-repair-/)
    expect(sentRepairs[0]!.text).toContain('AC-2')
    expect(sentRepairs[0]!.text).toContain('严禁重跑单测')
    expect(seq).toBe(2) // 未新建子任务

    const repairingLedger = await readMissionLedger(root, missionId)
    expect(repairingLedger?.phase).toBe('running')
    expect(repairingLedger?.budget.childTasksCreated).toBe(2)
    expect(repairingLedger?.stages?.find(s => s.id === MISSION_VERIFY_STAGE_ID)?.status).toBe('running')
    expect(repairingLedger?.stages?.find(s => s.id === MISSION_VERIFY_STAGE_ID)?.verdictRepairAttempts).toBe(1)
    expect(runner.isStageTask('vr-task-2')).toBe(true)

    // 同子任务补齐 AC-2 后完成 -> 直接推进 Mission completed
    details.set('vr-task-2', {
      turnState: 'idle',
      lastAssistantText: makeVerdictMarkdown({
        verdict: 'pass',
        tier: 'L2',
        summary: '全部检查通过',
        checks: [{ name: 'pnpm verify', status: 'pass', evidence: 'ok' }],
        criteriaResults: [
          { id: 'AC-1', status: 'met', evidence: 'ok' },
          { id: 'AC-2', status: 'met', evidence: 'doc synced' },
        ],
        findings: [
          { severity: 'P3', title: '小建议', detail: '可精简变量名' },
          { severity: 'info', title: '耗时说明', detail: '8s' },
        ],
      }),
    })
    await runner.onTaskSignal({ chatId: 'vr-task-2', event: 'completed' })

    const doneLedger = await readMissionLedger(root, missionId)
    expect(doneLedger?.phase).toBe('completed')
    expect(doneLedger?.finalSummary?.deliverables.join('\n')).toContain('P3=1/info=1')

    // 二次失败不再重试 + 真实 verdict_fail 严禁走纠偏 + sendToStageTask 异常回落暂停
    const missionFailId = 'mission-verdict-repair-cap'
    await writeMissionLedger(
      root,
      missionFailId,
      createInitialMissionLedger({
        goal: '验证纠偏上限与异常回落',
        stages: [
          { id: 's1', title: '实施', prompt: 'p', projectPath: '/repo/starhive', advanceOn: 'completed' },
          {
            id: MISSION_VERIFY_STAGE_ID,
            kind: 'verify',
            title: '验收',
            prompt: 'v',
            projectPath: '/repo/starhive',
            dependsOn: ['s1'],
            advanceOn: 'completed',
          },
        ],
        nowIso: NOW,
      }),
    )
    const capSent: string[] = []
    let failSend = false
    const capDetails = new Map<string, Record<string, unknown>>()
    let capSeq = 0
    const capRunner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async () => ({ chatId: `cap-task-${++capSeq}` }),
      getTaskDetail: async id => capDetails.get(id) ?? null,
      sendToStageTask: async req => {
        if (failSend) throw new Error('session closed')
        capSent.push(req.chatId)
      },
      inspectProject: async () => ({ vcsKind: 'non-git' as const }),
      now: () => new Date(NOW),
    })
    await capRunner.startMission(missionFailId)
    capDetails.set('cap-task-1', { turnState: 'idle', lastAssistantText: 'done' })
    await capRunner.onTaskSignal({ chatId: 'cap-task-1', event: 'completed' })
    // 1st bad output -> triggers 1 repair
    capDetails.set('cap-task-2', { turnState: 'idle', lastAssistantText: 'no fence at all' })
    await capRunner.onTaskSignal({ chatId: 'cap-task-2', event: 'completed' })
    expect(capSent).toEqual(['cap-task-2'])
    // 2nd bad output -> hits cap -> Fail-Closed pause (still bound in taskToStage for inspection)
    await capRunner.onTaskSignal({ chatId: 'cap-task-2', event: 'completed' })
    expect(capSent).toEqual(['cap-task-2'])
    const capPaused = await readMissionLedger(root, missionFailId)
    expect(capPaused?.phase).toBe('paused')
    expect(capRunner.isStageTask('cap-task-2')).toBe(true)

    // resume resets stage & clears verdictRepairAttempts; next send error falls back to Fail-Closed pause
    failSend = true
    await capRunner.resumeMission(missionFailId)
    const resetLedger = await readMissionLedger(root, missionFailId)
    expect(resetLedger?.stages?.find(s => s.id === MISSION_VERIFY_STAGE_ID)?.verdictRepairAttempts).toBeUndefined()
    capDetails.set('cap-task-3', { turnState: 'idle', lastAssistantText: '```starhive-verify-verdict\n{bad\n```' })
    await capRunner.onTaskSignal({ chatId: 'cap-task-3', event: 'completed' })
    const sendErrPaused = await readMissionLedger(root, missionFailId)
    expect(sendErrPaused?.phase).toBe('paused')
    expect(sendErrPaused?.pausedReason).toContain('纠偏发送失败')
  })
})
