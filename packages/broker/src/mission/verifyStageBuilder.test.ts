import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  MISSION_VERIFY_STAGE_ID,
  type MissionAcceptanceCriterion,
  type MissionLedger,
  type MissionStage,
  type MissionStageInput,
} from '@starhive/protocol'

import { createInitialMissionLedger, writeMissionLedger } from '../chat/storage/missionStore.js'
import { silentLogger } from '../log.js'
import {
  buildVerifyStagePrompt,
  collectOwnerPlanDocPaths,
  deriveVerificationTier,
  ensureVerificationStage,
  findExecuteLeafStageIds,
  prepareStageDispatchInput,
  syncVerifyStageOnUpdate,
} from './verifyStageBuilder.js'
import { createBrokerMissionRunner } from './wireBroker.js'

const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-verify-builder-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeStageInput(id: string, extra?: Partial<MissionStageInput>): MissionStageInput {
  return {
    id,
    title: `Stage ${id}`,
    prompt: `implement ${id}`,
    projectPath: '/repo/starhive',
    ...extra,
  }
}

describe('verifyStageBuilder', () => {
  it('appends default __verify__ stage converging all execute leaf stages', () => {
    const stages: MissionStageInput[] = [
      makeStageInput('s1'),
      makeStageInput('s2a', { dependsOn: ['s1'] }),
      makeStageInput('s2b', { dependsOn: ['s1'] }),
    ]
    expect(findExecuteLeafStageIds(stages)).toEqual(['s2a', 's2b'])

    const result = ensureVerificationStage({ stages, primaryProjectPath: '/repo/starhive' })
    expect(result).toHaveLength(4)
    const verify = result[3]!
    expect(verify.id).toBe(MISSION_VERIFY_STAGE_ID)
    expect(verify.kind).toBe('verify')
    expect(verify.advanceOn).toBe('completed')
    expect(verify.workspaceMode).toBe('auto')
    expect(verify.dependsOn).toEqual(['s2a', 's2b'])
  })

  it('normalizes explicit verify stage advanceOn and missing leaf dependencies', () => {
    const stages: MissionStageInput[] = [
      makeStageInput('s1'),
      makeStageInput('s2', { dependsOn: ['s1'] }),
      makeStageInput('s3'),
      makeStageInput('custom-verify', {
        kind: 'verify',
        advanceOn: 'pr_merged',
        dependsOn: ['s2'],
      }),
    ]
    const result = ensureVerificationStage({ stages })
    expect(result).toHaveLength(4)
    const verify = result.find(s => s.id === 'custom-verify')!
    expect(verify.kind).toBe('verify')
    expect(verify.advanceOn).toBe('completed')
    expect(verify.dependsOn).toEqual(['s2', 's3'])
  })

  it('skips appending verify stage when verificationPolicy.mode === skip with non-empty reason', () => {
    const stages = [makeStageInput('doc-1')]
    const skipped = ensureVerificationStage({
      stages,
      verificationPolicy: { mode: 'skip', skipReason: '纯 README 错别字修订' },
    })
    expect(skipped).toHaveLength(1)
    expect(skipped[0]?.id).toBe('doc-1')

    expect(() =>
      ensureVerificationStage({
        stages,
        verificationPolicy: { mode: 'skip', skipReason: '   ' },
      }),
    ).toThrow(/skipReason/)
  })

  it('syncs pending __verify__ dependsOn when update_mission_stages adds or removes execute stages', () => {
    const nowIso = '2026-12-17T08:00:00.000Z'
    const existingStages: MissionStage[] = [
      {
        id: 's1',
        title: 's1',
        prompt: 'p1',
        projectPath: '/repo/starhive',
        dependsOn: [],
        status: 'merged',
        advanceOn: 'pr_merged',
        failureCount: 0,
        updatedAt: nowIso,
      },
      {
        id: 's2',
        title: 's2',
        prompt: 'p2',
        projectPath: '/repo/starhive',
        dependsOn: ['s1'],
        status: 'pending',
        advanceOn: 'pr_merged',
        failureCount: 0,
        updatedAt: nowIso,
      },
      {
        id: MISSION_VERIFY_STAGE_ID,
        kind: 'verify',
        title: '自动验收',
        prompt: 'verify',
        projectPath: '/repo/starhive',
        dependsOn: ['s2'],
        status: 'pending',
        advanceOn: 'completed',
        workspaceMode: 'auto',
        failureCount: 0,
        updatedAt: nowIso,
      },
    ]

    // 改图时未显式传入 __verify__，且新增了 s3 依赖 s2
    const synced = syncVerifyStageOnUpdate({
      existingStages,
      incomingStages: [
        makeStageInput('s1', { title: 's1', prompt: 'p1' }),
        makeStageInput('s2', { title: 's2', prompt: 'p2', dependsOn: ['s1'] }),
        makeStageInput('s3', { dependsOn: ['s2'] }),
      ],
    })
    const verify = synced.find(s => s.id === MISSION_VERIFY_STAGE_ID)!
    expect(verify).toBeDefined()
    expect(verify.dependsOn).toEqual(['s3'])
  })

  it.each([
    {
      name: 'explicit e2e depth -> L3',
      changedFiles: ['packages/protocol/src/mission.ts'],
      depth: 'e2e' as const,
      hasPlanDocs: false,
      expected: 'L3',
    },
    {
      name: 'explicit standard depth overrides UI path -> L2',
      changedFiles: ['packages/web/src/App.tsx'],
      depth: 'standard' as const,
      hasPlanDocs: false,
      expected: 'L2',
    },
    {
      name: 'auto depth with packages/web change -> L3',
      changedFiles: ['packages/web/src/components/MissionBoard.tsx'],
      depth: 'auto' as const,
      hasPlanDocs: false,
      expected: 'L3',
    },
    {
      name: 'auto depth with apps/ change -> L3',
      changedFiles: ['apps/desktop/src/main.ts'],
      depth: 'auto' as const,
      hasPlanDocs: false,
      expected: 'L3',
    },
    {
      name: 'auto depth with web-server change -> L3',
      changedFiles: ['packages/web-server/src/routes.ts'],
      depth: 'auto' as const,
      hasPlanDocs: false,
      expected: 'L3',
    },
    {
      name: 'auto depth with backend code only -> L2',
      changedFiles: ['packages/broker/src/mission/verifyVerdict.ts'],
      depth: 'auto' as const,
      hasPlanDocs: false,
      expected: 'L2',
    },
    {
      name: 'auto depth with generic Vue UI file in non-Starhive repo -> L3',
      changedFiles: ['frontend/src/App.vue'],
      depth: 'auto' as const,
      hasPlanDocs: false,
      expected: 'L3',
    },
    {
      name: 'auto depth with test-only file in web directory -> L2 (not L3)',
      changedFiles: ['packages/web/src/App.test.tsx'],
      depth: 'auto' as const,
      hasPlanDocs: false,
      expected: 'L2',
    },
    {
      name: 'auto depth with ui_e2e AC even without UI files -> L3',
      changedFiles: ['src/core/service.py'],
      depth: 'auto' as const,
      hasPlanDocs: false,
      acceptanceCriteria: [
        { id: 'AC-UI', summary: '界面展示正常', ownerStageId: 's1', verifyKind: 'ui_e2e', mandatory: true },
      ] as MissionAcceptanceCriterion[],
      expected: 'L3',
    },
    {
      name: 'auto depth with unit AC and no changedFiles -> L2',
      changedFiles: [],
      depth: 'auto' as const,
      hasPlanDocs: false,
      acceptanceCriteria: [
        { id: 'AC-1', summary: '单测通过', ownerStageId: 's1', verifyKind: 'unit', mandatory: true },
      ] as MissionAcceptanceCriterion[],
      expected: 'L2',
    },
    {
      name: 'auto depth with no changedFiles and no plan docs -> L1',
      changedFiles: [],
      depth: 'auto' as const,
      hasPlanDocs: false,
      expected: 'L1',
    },
  ])(
    'derives tier deterministically: $name',
    ({ changedFiles, depth, hasPlanDocs, acceptanceCriteria, expected }) => {
      expect(
        deriveVerificationTier({
          changedFiles,
          verificationPolicy: { mode: 'auto', depth },
          hasPlanDocs,
          ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
        }),
      ).toBe(expected)
    },
  )

  it('builds structured verify prompt with upstream PRs, changed files, plan docs and verdict contract', async () => {
    const root = makeTempRoot()
    const planChatId = 'plan-abc123'
    const planDir = join(root, 'state', 'chats', planChatId, 'plan')
    mkdirSync(planDir, { recursive: true })
    writeFileSync(join(planDir, 'design.md'), '# Design\n')
    const planDocPaths = await collectOwnerPlanDocPaths(root, planChatId)
    expect(planDocPaths).toHaveLength(1)

    const nowIso = '2026-12-17T08:00:00.000Z'
    const verifyStage: MissionStage = {
      id: MISSION_VERIFY_STAGE_ID,
      kind: 'verify',
      title: '自动测试与方案验收',
      prompt: '重点核验 Playwright E2E',
      projectPath: '/repo/starhive',
      dependsOn: ['s1'],
      status: 'pending',
      advanceOn: 'completed',
      workspaceMode: 'auto',
      failureCount: 0,
      updatedAt: nowIso,
    }
    const ledger: MissionLedger = {
      schemaVersion: 1,
      goal: '落地自动测试验收闭环',
      phase: 'running',
      milestones: [],
      ownerPlanChatId: planChatId,
      stages: [
        {
          id: 's1',
          title: '前端看板更新',
          prompt: '更新看板',
          projectPath: '/repo/starhive',
          dependsOn: [],
          status: 'merged',
          advanceOn: 'pr_merged',
          artifacts: {
            prNumber: 399,
            prState: 'merged',
            prUrl: 'https://github.com/org/repo/pull/399',
            changedFiles: ['packages/web/src/components/MissionBoard.tsx'],
          },
          failureCount: 0,
          updatedAt: nowIso,
        },
        verifyStage,
      ],
      budget: {
        maxAutoTurns: 10,
        autoTurnsUsed: 0,
        maxChildTasks: 12,
        childTasksCreated: 1,
        autoAdvanceEnabled: true,
      },
      updatedAt: nowIso,
    }

    const prompt = buildVerifyStagePrompt({
      ledger,
      stage: verifyStage,
      vcsKind: 'git-remote',
      planDocPaths,
    })
    expect(prompt).toContain('等级：L3')
    expect(prompt).toContain('PR #399 (merged)')
    expect(prompt).toContain('packages/web/src/components/MissionBoard.tsx')
    expect(prompt).toContain('design.md')
    expect(prompt).toContain('Playwright E2E')
    expect(prompt).toContain('```starhive-verify-verdict')
    expect(prompt).toContain('严禁修改业务代码')
    expect(prompt).toContain('非测试生产主入口可达性审计')
    expect(prompt).not.toContain('pnpm verify')
  })

  it('injects RTM checklist, criteriaResults template, classified production files and cutover read-only boundary', () => {
    const nowIso = '2026-12-17T08:00:00.000Z'
    const verifyStage: MissionStage = {
      id: MISSION_VERIFY_STAGE_ID,
      kind: 'verify',
      title: '自动测试与方案验收',
      prompt: '执行验收',
      projectPath: '/repo/service',
      dependsOn: ['s1'],
      status: 'pending',
      advanceOn: 'completed',
      workspaceMode: 'auto',
      failureCount: 0,
      updatedAt: nowIso,
    }
    const ledger: MissionLedger = {
      schemaVersion: 1,
      goal: '多语言服务切流与 RTM 验收',
      phase: 'running',
      milestones: [],
      acceptanceCriteria: [
        { id: 'AC-1', summary: '新引擎接通主入口', ownerStageId: 's1', verifyKind: 'cutover', mandatory: true },
        { id: 'AC-2', summary: '可选文档同步', ownerStageId: 's1', verifyKind: 'unit', mandatory: false },
      ],
      stages: [
        {
          id: 's1',
          title: '核心切流',
          prompt: '切流',
          projectPath: '/repo/service',
          dependsOn: [],
          status: 'merged',
          advanceOn: 'pr_merged',
          artifacts: {
            changedFiles: [
              'internal/engine/new_engine.go',
              'internal/engine/new_engine_test.go',
              'README.md',
            ],
          },
          failureCount: 0,
          updatedAt: nowIso,
        },
        verifyStage,
      ],
      budget: {
        maxAutoTurns: 10,
        autoTurnsUsed: 0,
        maxChildTasks: 12,
        childTasksCreated: 1,
        autoAdvanceEnabled: true,
      },
      updatedAt: nowIso,
    }

    const prompt = buildVerifyStagePrompt({ ledger, stage: verifyStage, vcsKind: 'git-remote' })
    expect(prompt).toContain('等级：L2')
    expect(prompt).toContain('生产源码 1 个 / 测试 1 个 / 文档配置 1 个')
    expect(prompt).toContain('internal/engine/new_engine.go')
    expect(prompt).not.toContain('internal/engine/new_engine_test.go')
    expect(prompt).toContain('## 需求追踪矩阵（RTM · 必须逐条核验）')
    expect(prompt).toContain('`AC-1`')
    expect(prompt).toContain('## Cutover 入口可达性与只读冒烟安全边界')
    expect(prompt).toContain('禁止重启线上服务')
    expect(prompt).toContain('仅被测试文件引用且无任何非测试生产入口引用的，一律判为 `P0`')
    expect(prompt).toContain('"criteriaResults"')
    expect(prompt).toContain('mandatory: true')
  })

  it('dispatches verify stage via wireBroker with readonly explore intent, auto workspaceMode, on_stage_done recyclePolicy and fetchRemote', async () => {
    const root = makeTempRoot()
    const nowIso = '2026-12-17T08:00:00.000Z'
    const dispatchedCalls: Array<{ op: string; body: Record<string, unknown> }> = []
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
        dispatchedCalls.push({ op, body })
        return { chatId: `verify-chat-${dispatchedCalls.length}` }
      }),
      invalidateChatSummary: vi.fn(),
    }

    // 1) Git 仓：fetchRemote=true, workspaceMode='auto', taskIntent='explore', recyclePolicy='on_stage_done'
    const gitRunner = createBrokerMissionRunner({
      brokerRoot: root,
      getChat: () => fakeChat as never,
      getGit: () => ({ inspectDirectory: async () => ({ vcsKind: 'git-remote' }) }) as never,
      getHostAgent: () => null,
      getBotManager: () => null,
      logger: silentLogger,
    })
    await writeMissionLedger(
      root,
      'mission-git-v1',
      createInitialMissionLedger({
        goal: 'Git 仓验收派发',
        stages: [
          {
            id: MISSION_VERIFY_STAGE_ID,
            kind: 'verify',
            title: '自动验收',
            prompt: '验收',
            projectPath: '/repo/starhive',
            advanceOn: 'completed',
          },
        ],
        nowIso,
      }),
    )
    await gitRunner.startMission('mission-git-v1')
    expect(dispatchedCalls[0]?.op).toBe('task.create')
    expect(dispatchedCalls[0]?.body).toMatchObject({
      taskIntent: 'explore',
      workspaceMode: 'auto',
      recyclePolicy: 'on_stage_done',
      fetchRemote: true,
    })

    // 2) 非 Git 仓：fetchRemote=false，同样只读 explore + auto + on_stage_done
    const nonGitRunner = createBrokerMissionRunner({
      brokerRoot: root,
      getChat: () => fakeChat as never,
      getGit: () => ({ inspectDirectory: async () => ({ vcsKind: 'non-git' }) }) as never,
      getHostAgent: () => null,
      getBotManager: () => null,
      logger: silentLogger,
    })
    await writeMissionLedger(
      root,
      'mission-nongit-v1',
      createInitialMissionLedger({
        goal: '非 Git 仓验收派发',
        stages: [
          {
            id: MISSION_VERIFY_STAGE_ID,
            kind: 'verify',
            title: '自动验收',
            prompt: '验收',
            projectPath: '/tmp/notes',
            advanceOn: 'completed',
          },
        ],
        nowIso,
      }),
    )
    await nonGitRunner.startMission('mission-nongit-v1')
    expect(dispatchedCalls[1]?.body).toMatchObject({
      taskIntent: 'explore',
      workspaceMode: 'auto',
      recyclePolicy: 'on_stage_done',
      fetchRemote: false,
    })
  })

  it('upgrades tier to L3 when upstream contains bot_ui and injects cross-workspace verification checklists', async () => {
    const nowIso = '2026-12-27T08:00:00.000Z'
    expect(
      deriveVerificationTier({
        changedFiles: ['packages/broker/src/api.ts'],
        verificationPolicy: { mode: 'auto', depth: 'auto' },
        hasBotUiStage: true,
      }),
    ).toBe('L3')
    expect(
      deriveVerificationTier({
        changedFiles: ['packages/broker/src/api.ts'],
        verificationPolicy: { mode: 'auto', depth: 'standard' },
        hasBotUiStage: true,
      }),
    ).toBe('L2')

    const ledger: MissionLedger = {
      schemaVersion: 1,
      goal: '跨工作区编排验收',
      phase: 'running',
      milestones: [],
      stages: [
        {
          id: 'proj-1',
          title: '后端接口',
          prompt: '实现 API',
          workspaceTarget: 'project',
          projectPath: '/repo/starhive',
          dependsOn: [],
          status: 'merged',
          advanceOn: 'pr_merged',
          failureCount: 0,
          artifacts: { changedFiles: ['packages/broker/src/api.ts'] },
          updatedAt: nowIso,
        },
        {
          id: 'ops-1',
          title: '设备探针',
          prompt: '采集指标',
          workspaceTarget: 'device_workspace',
          projectPath: '/tmp/broker/state/device-workspace',
          dependsOn: ['proj-1'],
          status: 'completed',
          advanceOn: 'completed',
          workspaceMode: 'inplace',
          failureCount: 0,
          updatedAt: nowIso,
        },
        {
          id: 'ui-1',
          title: 'Bot 自定义看板',
          prompt: '更新 ui/pages.json',
          workspaceTarget: 'bot_ui',
          projectPath: '/tmp/broker/bot-workspaces/bot_test',
          dependsOn: ['ops-1'],
          status: 'completed',
          advanceOn: 'completed',
          workspaceMode: 'inplace',
          failureCount: 0,
          updatedAt: nowIso,
        },
        {
          id: MISSION_VERIFY_STAGE_ID,
          kind: 'verify',
          title: '自动验收',
          prompt: '验收',
          projectPath: '/repo/starhive',
          dependsOn: ['ui-1'],
          status: 'pending',
          advanceOn: 'completed',
          workspaceMode: 'auto',
          failureCount: 0,
          updatedAt: nowIso,
        },
      ],
      budget: { maxAutoTurns: 8, autoTurnsUsed: 0, maxChildTasks: 8, childTasksCreated: 0, autoAdvanceEnabled: true },
      updatedAt: nowIso,
    }

    const prompt = buildVerifyStagePrompt({ ledger, stage: ledger.stages![3]! })
    expect(prompt).toContain('等级：L3')
    expect(prompt).toContain('[业务项目] 阶段「后端接口」')
    expect(prompt).toContain('[设备工作区] 阶段「设备探针」')
    expect(prompt).toContain('[Bot UI 工作区] 阶段「Bot 自定义看板」')
    expect(prompt).toContain('## 跨工作区关联核验清单')
    expect(prompt).toContain('ui/pages.json')
    expect(prompt).toContain('data/*.json')
    expect(prompt).toContain('Playwright 真实浏览器加载对应 Bot 的自定义 Tab 页面')
    expect(prompt).toContain('Device Workspace 关联核验（严格只读）')

    // 纯非 project Mission：__verify__ 自动 fetchRemote=false 并适配环境说明
    const pureNonProjectLedger: MissionLedger = {
      ...ledger,
      stages: [
        { ...ledger.stages![1]!, dependsOn: [] },
        { ...ledger.stages![2]!, dependsOn: ['ops-1'] },
        { ...ledger.stages![3]!, projectPath: '/tmp/broker/bot-workspaces/bot_test', dependsOn: ['ui-1'] },
      ],
    }
    const dispatchInput = await prepareStageDispatchInput({
      brokerRoot: makeTempRoot(),
      missionChatId: 'miss-pure-nonproj',
      ledger: pureNonProjectLedger,
      stage: pureNonProjectLedger.stages![2]!,
      vcsKind: 'git-local',
      fetchRemote: true,
      autoApplyCopy: false,
    })
    expect(dispatchInput.fetchRemote).toBe(false)
    expect(dispatchInput.prompt).toContain('纯非业务项目（设备工作区 / Bot UI 工作区）')
  })
})
