import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MISSION_VERIFY_STAGE_ID,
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
import {
  countVerifyAutoFixRounds,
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
})
