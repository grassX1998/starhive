import { describe, expect, it } from 'vitest'

import {
  BOT_LATERAL_ALLOWED_OPS,
  ChatSummaryChangeTracker,
  DEFAULT_EXTERNAL_MAX_AUTO_MERGE_DIFF_LINES,
  DEFAULT_EXTERNAL_MAX_AUTO_MERGE_FILES,
  TASKS_V1_ONLY_OPS,
  applyTaskIntentToDeliveryPolicy,
  chatStreamEventSchema,
  deriveDefaultRecyclePolicy,
  deriveTaskDeliveryMode,
  evaluateBlastRadius,
  evaluateHighRiskPaths,
  flowApprovalPolicySchema,
  matchHighRiskGlob,
  projectDeliveryDefaultsSchema,
  resolveEffectiveDeliveryPolicy,
  taskCreateBodySchema,
  taskDeliveryOverrideSchema,
  taskDeliveryStateSchema,
  taskPromoteWorkspaceBodySchema,
  taskPromoteWorkspaceResponseSchema,
  taskReopenBodySchema,
  taskReopenResponseSchema,
  taskSetIntentBodySchema,
  type NodeDeliveryDefaults,
  type ProjectDeliveryDefaults,
  type TaskDeliveryOverride,
} from './index.js'

describe('deliveryPolicy resolution & schemas', () => {
  it.each<{
    name: string
    defaults?: ProjectDeliveryDefaults
    override?: TaskDeliveryOverride
    nodeDefaults?: NodeDeliveryDefaults
    expected: ReturnType<typeof resolveEffectiveDeliveryPolicy>
  }>([
    {
      name: 'defaults to global autopilot when nothing is configured',
      expected: {
        mode: 'autopilot',
        modeSource: 'global',
        autoMerge: true,
        autoFixCi: true,
        autoFixConflict: true,
        draft: false,
        highRiskPaths: [],
      },
    },
    {
      name: 'inherits nodeDefaults when project and task do not override',
      nodeDefaults: { mode: 'prompt', highRiskPaths: ['ops/node/**'] },
      expected: {
        mode: 'prompt',
        modeSource: 'node',
        autoMerge: false,
        autoFixCi: false,
        autoFixConflict: false,
        draft: false,
        highRiskPaths: ['ops/node/**'],
      },
    },
    {
      name: 'lets projectDefaults override nodeDefaults and merges highRiskPaths',
      nodeDefaults: { mode: 'prompt', highRiskPaths: ['ops/node/**', 'infra/prod/**'] },
      defaults: { mode: 'autopilot', highRiskPaths: ['infra/prod/**', ' infra/prod/** ', 'billing/**'] },
      expected: {
        mode: 'autopilot',
        modeSource: 'project',
        autoMerge: true,
        autoFixCi: true,
        autoFixConflict: true,
        draft: false,
        highRiskPaths: ['ops/node/**', 'infra/prod/**', 'billing/**'],
      },
    },
    {
      name: 'lets deliveryOverride override project and node autopilot defaults',
      nodeDefaults: { mode: 'manual' },
      defaults: { mode: 'autopilot', autoMerge: true, autoFixCi: true, autoFixConflict: true },
      override: { mode: 'prompt', autoMerge: false, draft: true },
      expected: {
        mode: 'prompt',
        modeSource: 'task',
        autoMerge: false,
        autoFixCi: true,
        autoFixConflict: true,
        draft: true,
        highRiskPaths: [],
      },
    },
    {
      name: 'lets deliveryOverride promote a prompt project to autopilot with custom toggles',
      defaults: { mode: 'prompt' },
      override: { mode: 'autopilot', autoFixConflict: false },
      expected: {
        mode: 'autopilot',
        modeSource: 'task',
        autoMerge: true,
        autoFixCi: true,
        autoFixConflict: false,
        draft: false,
        highRiskPaths: [],
      },
    },
  ])('$name', ({ defaults, override, nodeDefaults, expected }) => {
    expect(resolveEffectiveDeliveryPolicy(defaults, override, nodeDefaults)).toEqual(expected)
  })

  it('rejects removed legacy deliveryPromptEnabled field in strict ProjectDeliveryDefaults', () => {
    expect(
      projectDeliveryDefaultsSchema.safeParse({
        mode: 'prompt',
        deliveryPromptEnabled: true,
      }).success,
    ).toBe(false)
  })

  it('validates extended ProjectDeliveryDefaults, TaskDeliveryOverride, task.create, and TaskDeliveryState', () => {
    expect(
      projectDeliveryDefaultsSchema.safeParse({
        mode: 'autopilot',
        autoMerge: true,
        autoFixCi: true,
        autoFixConflict: false,
        highRiskPaths: ['deploy/**', 'config/secrets.yaml'],
        defaultMergeMethod: 'squash',
      }).success,
    ).toBe(true)

    expect(
      taskDeliveryOverrideSchema.safeParse({
        mode: 'manual',
        autoMerge: false,
        autoFixCi: false,
        autoFixConflict: false,
        draft: true,
      }).success,
    ).toBe(true)

    expect(
      taskCreateBodySchema.safeParse({
        opId: 'op-delivery-1',
        projectPath: '/repo',
        engine: 'claude',
        deliveryOverride: { mode: 'autopilot', autoMerge: true },
      }).success,
    ).toBe(true)

    expect(
      taskDeliveryStateSchema.safeParse({
        phase: 'paused',
        policy: {
          autoMerge: false,
          mergeMethod: 'squash',
          autoFixCi: true,
          autoResolveConflict: true,
          conflictStrategy: 'merge',
          maxCiFixRounds: 6,
          maxConflictRounds: 5,
        },
        ciFixRounds: 0,
        conflictRounds: 0,
        pausedReason: '命中高危路径',
        downgradeReason: '命中高危路径（.github/workflows/ci.yml），已确定性降级为 Draft PR 并禁用自动合并',
        highRiskMatchedPaths: ['.github/workflows/ci.yml'],
        updatedAt: '2026-12-14T00:00:00.000Z',
      }).success,
    ).toBe(true)
  })
})

describe('high-risk path matching', () => {
  it.each([
    ['.github/workflows/ci.yml', '.github/workflows/**', true],
    ['packages/broker/src/sudo/policyAndAudit.ts', 'packages/broker/src/sudo/**', true],
    ['services/api/auth/jwt.ts', '**/auth/**', true],
    ['auth/jwt.ts', '**/auth/**', true],
    ['infra/prod/k8s/deploy.yaml', 'infra/prod/', true],
    ['packages/web/src/App.tsx', '.github/workflows/**', false],
    ['packages/broker/src/scm/taskBridge.ts', '**/sudo/**', false],
  ])('matchHighRiskGlob(%s, %s) === %s', (filePath, pattern, expected) => {
    expect(matchHighRiskGlob(filePath, pattern)).toBe(expected)
  })

  it('detects builtin and custom high-risk paths and ignores ordinary files', () => {
    expect(evaluateHighRiskPaths(['packages/web/src/App.tsx', 'README.md'])).toEqual({
      highRisk: false,
      matches: [],
    })

    const builtinHit = evaluateHighRiskPaths([
      'packages/broker/src/scm/taskBridge.ts',
      '.github/workflows/release.yml',
      'packages/broker/src/sudo/bridge.ts',
    ])
    expect(builtinHit.highRisk).toBe(true)
    expect(builtinHit.matches.map(m => [m.path, m.source])).toEqual([
      ['.github/workflows/release.yml', 'builtin'],
      ['packages/broker/src/sudo/bridge.ts', 'builtin'],
    ])
    expect(builtinHit.reason).toContain('Draft PR')

    const customHit = evaluateHighRiskPaths(['deploy/prod/values.yaml', 'src/index.ts'], [
      'deploy/prod/**',
    ])
    expect(customHit.highRisk).toBe(true)
    expect(customHit.matches).toEqual([
      { path: 'deploy/prod/values.yaml', pattern: 'deploy/prod/**', source: 'project' },
    ])

    // 锁定基线：package.json / pnpm-lock.yaml / tsconfig*.json 不得加入 BUILTIN_HIGH_RISK_PATHS
    expect(
      evaluateHighRiskPaths(['package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'tsconfig.base.json']),
    ).toEqual({ highRisk: false, matches: [] })
  })
})

describe('Blast Radius policy inheritance & autoRepairGuardrails schema', () => {
  it('resolves maxAutoMergeFiles/DiffLines across 4 layers, applies external defaults, and treats 0 as disabled', () => {
    const extDefault = resolveEffectiveDeliveryPolicy(undefined, undefined, undefined, {
      triggerOrigin: 'external',
    })
    expect(extDefault.maxAutoMergeFiles).toBe(DEFAULT_EXTERNAL_MAX_AUTO_MERGE_FILES)
    expect(extDefault.maxAutoMergeDiffLines).toBe(DEFAULT_EXTERNAL_MAX_AUTO_MERGE_DIFF_LINES)

    const disabledByOverride = resolveEffectiveDeliveryPolicy(
      { maxAutoMergeFiles: 10, maxAutoMergeDiffLines: 300 },
      { maxAutoMergeFiles: 0, maxAutoMergeDiffLines: 0 },
      { maxAutoMergeFiles: 15, maxAutoMergeDiffLines: 500 },
      { triggerOrigin: 'external' },
    )
    expect(disabledByOverride.maxAutoMergeFiles).toBe(0)
    expect(disabledByOverride.maxAutoMergeDiffLines).toBe(0)

    const inheritedFromNode = resolveEffectiveDeliveryPolicy(
      undefined,
      undefined,
      { maxAutoMergeFiles: 8, maxAutoMergeDiffLines: 250 },
    )
    expect(inheritedFromNode.maxAutoMergeFiles).toBe(8)
    expect(inheritedFromNode.maxAutoMergeDiffLines).toBe(250)
  })

  it.each([
    {
      name: 'within limits passes',
      input: { changedFilesCount: 20, totalDiffLines: 1000, maxAutoMergeFiles: 20, maxAutoMergeDiffLines: 1000 },
      exceeded: false,
    },
    {
      name: 'exceeds file limit',
      input: { changedFilesCount: 21, totalDiffLines: 100, maxAutoMergeFiles: 20, maxAutoMergeDiffLines: 1000 },
      exceeded: true,
      contains: '21',
    },
    {
      name: 'exceeds diff line limit',
      input: { changedFilesCount: 3, totalDiffLines: 1001, maxAutoMergeFiles: 20, maxAutoMergeDiffLines: 1000 },
      exceeded: true,
      contains: '1001',
    },
    {
      name: 'explicit 0 disables both limits',
      input: { changedFilesCount: 99, totalDiffLines: 9999, maxAutoMergeFiles: 0, maxAutoMergeDiffLines: 0 },
      exceeded: false,
    },
  ])('evaluateBlastRadius: $name', ({ input, exceeded, contains }) => {
    const res = evaluateBlastRadius(input)
    expect(res.exceeded).toBe(exceeded)
    if (contains !== undefined) expect(res.reason).toContain(contains)
  })

  it('validates autoRepairGuardrails in flowApprovalPolicySchema', () => {
    expect(
      flowApprovalPolicySchema.safeParse({
        mode: 'auto_if_trusted',
        maxAutoDispatchesPerDay: 3,
        deliveryOverride: { mode: 'autopilot', maxAutoMergeFiles: 20, maxAutoMergeDiffLines: 1000 },
        autoRepairGuardrails: {
          maxConsecutiveAutoRepairs: 2,
          signatureCooldownHours: 24,
          maxActivePerRepo: 1,
        },
      }).success,
    ).toBe(true)

    expect(
      flowApprovalPolicySchema.safeParse({
        mode: 'auto_if_trusted',
        autoRepairGuardrails: { maxConsecutiveAutoRepairs: 0 },
      }).success,
    ).toBe(false)
  })
})

describe('taskIntent schemas & delivery policy overlay', () => {
  it('suspends delivery policy to manual in plan intent and preserves in execute', () => {
    const base = resolveEffectiveDeliveryPolicy({ mode: 'autopilot', autoMerge: true })
    expect(applyTaskIntentToDeliveryPolicy(base, 'plan')).toEqual({
      ...base,
      mode: 'manual',
      autoMerge: false,
      autoFixCi: false,
      autoFixConflict: false,
    })
    expect(applyTaskIntentToDeliveryPolicy(base, 'execute')).toEqual(base)
  })

  it('validates taskIntent on task.create and task.setIntent ops', () => {
    expect(TASKS_V1_ONLY_OPS).toContain('task.setIntent')
    expect(
      taskCreateBodySchema.safeParse({
        opId: 'op-intent-1',
        projectPath: '/repo',
        engine: 'agy',
        taskIntent: 'explore',
      }).success,
    ).toBe(true)
    expect(
      taskSetIntentBodySchema.safeParse({
        chatId: 'taskintent01',
        taskIntent: 'execute',
        message: '开始执行',
        delivery: 'queue',
      }).success,
    ).toBe(true)
    expect(
      taskCreateBodySchema.safeParse({
        opId: 'op-intent-ops',
        projectPath: '/repo',
        engine: 'agy',
        taskIntent: 'ops',
        recyclePolicy: 'on_idle_grace',
      }).success,
    ).toBe(true)
    expect(
      taskSetIntentBodySchema.safeParse({
        chatId: 'taskintent01',
        taskIntent: 'invalid',
      }).success,
    ).toBe(false)
  })

  it.each([
    ['execute', 'on_merged'],
    ['ops', 'on_idle_grace'],
    ['explore', 'manual'],
    ['plan', 'manual'],
    [undefined, 'on_merged'],
  ] as const)('derives default recyclePolicy for taskIntent=%s', (intent, expected) => {
    expect(deriveDefaultRecyclePolicy(intent)).toBe(expected)
  })

  it.each([
    [{ taskIntent: 'ops', workspaceMode: 'worktree', vcsKind: 'git-remote' }, 'none'],
    [{ taskIntent: 'ops', workspaceMode: 'worktree', vcsKind: 'git-local' }, 'none'],
    [{ taskIntent: 'explore', workspaceMode: 'worktree', vcsKind: 'git-remote' }, 'none'],
    [{ taskIntent: 'explore', workspaceMode: 'worktree', vcsKind: 'git-local' }, 'none'],
    [{ taskIntent: 'plan', workspaceMode: 'worktree', vcsKind: 'git-remote' }, 'none'],
    [{ taskIntent: 'plan', workspaceMode: 'worktree', vcsKind: 'git-local' }, 'none'],
    [{ taskIntent: 'execute', workspaceMode: 'worktree', vcsKind: 'git-remote' }, 'pr'],
    [{ taskIntent: 'execute', workspaceMode: 'worktree', vcsKind: 'git-local' }, 'local-merge'],
    [{ taskIntent: 'execute', workspaceMode: 'copy', vcsKind: 'non-git' }, 'apply-copy'],
    [{ taskIntent: 'execute', workspaceMode: 'inplace', vcsKind: 'non-git' }, 'inplace-direct'],
    [{ taskIntent: 'execute', workspaceMode: 'inplace', vcsKind: 'git-remote' }, 'inplace-direct'],
    [{ taskIntent: 'execute', workspaceMode: 'none', vcsKind: 'non-git' }, 'none'],
    [{ taskIntent: 'execute', workspaceMode: 'worktree', vcsKind: 'non-git' }, 'none'],
  ] as const)('derives deliveryMode for %o -> %s', (input, expected) => {
    expect(deriveTaskDeliveryMode(input)).toBe(expected)
  })

  it('validates task.promoteWorkspace RPC schemas and workspace_promoted event', () => {
    expect(TASKS_V1_ONLY_OPS).toContain('task.promoteWorkspace')
    expect(BOT_LATERAL_ALLOWED_OPS.has('task.promoteWorkspace')).toBe(true)

    expect(
      taskPromoteWorkspaceBodySchema.safeParse({
        chatId: 'promote00001',
        targetMode: 'worktree',
        baseRef: 'main',
        branch: 'task/demo',
        fetchRemote: true,
        carryUncommitted: 'patch',
        deliveryOverride: { mode: 'autopilot' },
        message: '开始实施',
      }).success,
    ).toBe(true)
    expect(
      taskPromoteWorkspaceBodySchema.safeParse({
        chatId: 'promote00001',
        targetMode: 'inplace',
      }).success,
    ).toBe(false)

    expect(
      taskPromoteWorkspaceResponseSchema.safeParse({
        promoted: false,
        chatId: 'promote00001',
        blocked: {
          reason: 'dirty_workspace',
          dirtyFiles: 2,
          samplePaths: ['src/a.ts'],
        },
      }).success,
    ).toBe(true)

    const ev = chatStreamEventSchema.parse({
      type: 'workspace_promoted',
      fromMode: 'inplace',
      toMode: 'worktree',
      previousIntent: 'plan',
      taskIntent: 'execute',
      cwd: '/tmp/wt',
      branch: 'task/demo',
      baseBranch: 'main',
      deliveryMode: 'pr',
      effectiveDeliveryMode: 'autopilot',
      carriedUncommitted: true,
      promotedAt: '2026-12-15T02:00:00.000Z',
    })
    const tracker = new ChatSummaryChangeTracker()
    expect(tracker.observe('dev:promote00001', ev)).toBe(true)
  })

  it('validates task.reopen RPC schemas and allowlists', () => {
    expect(TASKS_V1_ONLY_OPS).toContain('task.reopen')
    expect(BOT_LATERAL_ALLOWED_OPS.has('task.reopen')).toBe(true)

    expect(taskReopenBodySchema.safeParse({ chatId: 'reopen000001' }).success).toBe(true)
    expect(
      taskReopenBodySchema.safeParse({
        chatId: 'reopen000001',
        recyclePolicy: 'on_idle_grace',
      }).success,
    ).toBe(true)
    expect(
      taskReopenBodySchema.safeParse({
        chatId: 'reopen000001',
        recyclePolicy: 'on_merged',
      }).success,
    ).toBe(false)

    expect(
      taskReopenResponseSchema.safeParse({
        reopened: true,
        chatId: 'reopen000001',
        recyclePolicy: 'manual',
      }).success,
    ).toBe(true)
    expect(
      taskReopenResponseSchema.safeParse({
        reopened: true,
        chatId: 'reopen000001',
        recyclePolicy: 'manual',
        alreadyActive: true,
      }).success,
    ).toBe(true)
  })
})
