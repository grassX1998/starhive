import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  TASKS_V1_ONLY_OPS,
  taskExecuteStagingDraftsBodySchema,
  type FlowStagingDraft,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  executeTaskStagingDrafts,
  readTaskStagingDraftAuditLog,
  telemetryStagingDraftAuditLogPath,
} from '../hostAgent/stagingDraftExecutor.js'
import { silentLogger } from '../log.js'
import { dispatchMissionRpc, MissionService } from '../mission/missionService.js'
import { FindingDedupeStore, scopeKeyForProjectPath } from '../telemetry/findingDedupeStore.js'
import { parseTaskGovernanceMetaFields } from './storage/paths.js'
import { createChatRuntime } from './managerParts/replay.js'
import { readChatMeta, writeChatMeta, type ChatMeta } from './log.js'
import { archiveTaskInternal } from './managerParts/taskArchive.js'
import {
  handleTaskExecuteStagingDraftsOp,
  resolveTaskCreateGovernance,
} from './managerParts/taskGovernance.js'
import { handleTaskSetIntentOp } from './managerParts/taskIntentOps.js'
import { handleTaskPromoteWorkspaceOp } from './managerParts/taskPromoteOps.js'
import type { ChatManagerOpsContext } from './managerParts/types.js'
import { handleProposeMission } from './subtaskPlanMission.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeDraft(overrides: Partial<FlowStagingDraft> = {}): FlowStagingDraft {
  return {
    id: 'draft-1',
    kind: 'comment',
    platform: 'github',
    targetRef: 'owner/repo#42',
    body: '原始建议回复',
    status: 'staged',
    ...overrides,
  }
}

function makeFakeCtx(root: string, overrides: Partial<ChatManagerOpsContext> = {}): ChatManagerOpsContext {
  const listSummaryCache = new Map()
  return {
    root,
    logger: silentLogger,
    now: () => new Date('2026-12-16T04:00:00.000Z'),
    sink: { sendEvent: () => true },
    launcher: {
      ensure: async () => undefined,
      stop: async () => undefined,
      isAlive: async () => false,
    },
    env: process.env,
    setupScriptTimeoutMs: 5_000,
    archiveRemoteCheckTimeoutMs: 1_000,
    isStopping: () => false,
    systemEnginesAllowed: () => true,
    lazyEventsAllowed: () => true,
    tasksAllowed: () => true,
    notifyChatsChanged: vi.fn(),
    runtimes: new Map(),
    listSummaryCache,
    withCwdLock: async (_cwd, action) => action(),
    runtimeFor: chatId => createChatRuntime(chatId),
    resolveChatCwd: async cwd => cwd,
    allocateChatId: async () => 'newchat00001',
    requireMeta: async chatId => {
      const m = await readChatMeta(root, chatId)
      if (m === null) throw new Error(`missing meta ${chatId}`)
      return m
    },
    closeServer: async () => undefined,
    ensureServer: async () => undefined,
    waitForConnection: async () => undefined,
    waitForAttach: async () => undefined,
    recoverAfterHostDeath: async () => undefined,
    ensureHost: async chatId => (await readChatMeta(root, chatId))!,
    recycleIfStale: async () => undefined,
    requestHost: vi.fn(async () => ({})),
    emit: vi.fn(),
    handleLiveEvent: vi.fn(),
    ...overrides,
  }
}

function makeTaintedPlanMeta(projectPath: string, overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId: 'tainted00001',
    engine: 'claude',
    cwd: projectPath,
    projectPath,
    mode: 'default',
    kind: 'task',
    taskIntent: 'plan',
    title: '外部 Issue #42 分诊方案',
    workspace: {
      mode: 'inplace',
      rootPath: projectPath,
      vcsKind: 'git-remote',
      readonly: true,
    },
    sourceTrust: 'untrusted',
    taintSources: ['issue:#42:@ext[NONE]'],
    triggerOrigin: 'external',
    findingMeta: {
      fingerprint: 'issue_triage:external:owner-repo-42',
      category: 'issue_triage',
      severity: 'high',
      occurrenceCount: 1,
    },
    stagingDrafts: [
      makeDraft({ id: 'draft-1', body: '初稿回复' }),
      makeDraft({ id: 'draft-2', kind: 'add_labels', labels: ['bug'] }),
    ],
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Task governance: Taint gates, archive dismiss & executeStagingDrafts', () => {
  it('Gate 1: forces plan + readonly + inplace + external triggerOrigin when creating tainted task', () => {
    const gov = resolveTaskCreateGovernance({
      opId: 'op-taint-1',
      projectPath: '/repo/demo',
      engine: 'claude',
      taskIntent: 'execute',
      readonly: false,
      workspaceMode: 'worktree',
      autoMergeLocal: true,
      sourceTrust: 'untrusted',
      taintSources: ['issue:#42:@ext[NONE]'],
    })
    expect(gov.isTainted).toBe(true)
    expect(gov.effectiveIntent).toBe('plan')
    expect(gov.effectiveReadonly).toBe(true)
    expect(gov.requestedMode).toBe('inplace')
    expect(gov.allowAutoMergeLocal).toBe(false)
    expect(gov.triggerOrigin).toBe('external')
  })

  it.each([
    { legacy: 'T0', expected: 'trusted' },
    { legacy: 'T1', expected: 'untrusted' },
    { legacy: 'T2', expected: 'untrusted' },
  ])('3-day compat: parses legacy meta.json trustTier=$legacy as sourceTrust=$expected', ({ legacy, expected }) => {
    const parsed = parseTaskGovernanceMetaFields({ trustTier: legacy })
    expect(parsed.sourceTrust).toBe(expected)
  })

  it('Gate 2 & 4: blocks non-human setIntent/promoteWorkspace on tainted task, preserves external triggerOrigin and sets adoptedAt on human promotion', async () => {
    const root = makeTempDir('starhive-gov-root-')
    const projectDir = makeTempDir('starhive-gov-proj-')
    const wtDir = makeTempDir('starhive-gov-wt-')
    const meta = makeTaintedPlanMeta(projectDir, { triggerOrigin: undefined })
    await writeChatMeta(root, meta)

    const ctx = makeFakeCtx(root, {
      git: {
        inspectDirectory: async () => ({ vcsKind: 'git-remote', defaultBranch: 'main' }),
        inspectDirtyWorkingTree: async () => ({ dirty: false, dirtyFiles: 0, samplePaths: [] }),
        worktreeCreate: async () => ({ path: wtDir, branch: 'task/tainted00001', baseBranch: 'main' }),
      } as unknown as ChatManagerOpsContext['git'],
    })

    // 省略 humanConfirmed（undefined）与显式 false 一律 Fail-Closed 拒绝
    await expect(
      handleTaskSetIntentOp(ctx, {
        chatId: meta.chatId,
        taskIntent: 'execute',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    await expect(
      handleTaskSetIntentOp(ctx, {
        chatId: meta.chatId,
        taskIntent: 'execute',
        humanConfirmed: false,
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    await expect(
      handleTaskPromoteWorkspaceOp(ctx, {
        chatId: meta.chatId,
        targetMode: 'worktree',
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    await expect(
      handleTaskPromoteWorkspaceOp(ctx, {
        chatId: meta.chatId,
        targetMode: 'worktree',
        humanConfirmed: false,
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    const promoted = await handleTaskPromoteWorkspaceOp(ctx, {
      chatId: meta.chatId,
      targetMode: 'worktree',
      humanConfirmed: true,
    })
    expect(promoted.promoted).toBe(true)

    const updated = await readChatMeta(root, meta.chatId)
    expect(updated?.triggerOrigin).toBe('external')
    expect(updated?.taskIntent).toBe('execute')
    expect(updated?.findingMeta?.adoptedAt).toBe('2026-12-16T04:00:00.000Z')
  })

  it('Gate 3: blocks non-human / omitted humanConfirmed / event-turn mission creation from tainted Plan Task, allows explicit humanConfirmed: true', async () => {
    const root = makeTempDir('starhive-gov-mission-')
    const projectDir = makeTempDir('starhive-gov-mproj-')
    const meta = makeTaintedPlanMeta(projectDir)
    await writeChatMeta(root, meta)

    const createdMissionId = 'miss00000001'
    const missionService = new MissionService({
      brokerRoot: root,
      runner: { startMission: vi.fn() } as never,
      getChat: () =>
        ({
          dispatch: vi.fn(async () => ({ chatId: createdMissionId })),
        }) as never,
    })

    // 1. 后台事件轮次拒绝
    await expect(
      missionService.createMission({
        goal: 'Fix issue 42',
        stages: [{ id: 's1', title: 'Stage 1', projectPath: projectDir, prompt: 'fix issue 42' }],
        ownerPlanChatId: meta.chatId,
        fromEventTurn: true,
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // 2. 直接调用省略 humanConfirmed（undefined）Fail-Closed 拒绝
    await expect(
      missionService.createMission({
        goal: 'Fix issue 42',
        stages: [{ id: 's1', title: 'Stage 1', projectPath: projectDir, prompt: 'fix issue 42' }],
        ownerPlanChatId: meta.chatId,
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // 3. 经 mission.create RPC 省略 humanConfirmed Fail-Closed 拒绝
    await expect(
      dispatchMissionRpc(missionService, 'mission.create', {
        goal: 'Fix issue 42',
        stages: [{ id: 's1', title: 'Stage 1', projectPath: projectDir, prompt: 'fix issue 42' }],
        ownerPlanChatId: meta.chatId,
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // 4. Plan Task 无用户授权令牌 propose_mission 拒绝
    await expect(
      handleProposeMission(root, missionService, meta.chatId, meta, {
        goal: 'Fix issue 42',
        stages: [{ id: 's1', title: 'Stage 1', projectPath: projectDir, prompt: 'fix issue 42' }],
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // 5. 经 mission.create RPC 显式传入 humanConfirmed: true 时放行
    const created = (await dispatchMissionRpc(missionService, 'mission.create', {
      goal: 'Fix issue 42',
      stages: [{ id: 's1', title: 'Stage 1', projectPath: projectDir, prompt: 'fix issue 42' }],
      ownerPlanChatId: meta.chatId,
      humanConfirmed: true,
    })) as { chatId: string }
    expect(created.chatId).toBe(createdMissionId)
  })

  it('writes dismissed finding fingerprint when archiving task with dismissFindingPermanently: true', async () => {
    const root = makeTempDir('starhive-gov-archive-')
    const projectDir = makeTempDir('starhive-gov-aproj-')
    const meta = makeTaintedPlanMeta(projectDir)
    await writeChatMeta(root, meta)

    const ctx = makeFakeCtx(root)
    const res = await archiveTaskInternal(
      { ctx, closeChatInternal: async () => undefined },
      {
        chatId: meta.chatId,
        dismissFindingPermanently: true,
        dismissFindingReason: '属于外部误报，不再提醒',
      },
    )
    expect(res.archived).toBe(true)

    const store = new FindingDedupeStore(root)
    const scopeKey = scopeKeyForProjectPath(projectDir)
    expect(
      store.isDismissed(scopeKey, 'issue_triage:external:owner-repo-42', 'issue_triage'),
    ).toBe(true)
    expect(store.listDismissed(scopeKey)[0]?.reason).toBe('属于外部误报，不再提醒')
  })

  it('enforces humanConfirmed === true on task.executeStagingDrafts, sends edited draft, discards unselected, and writes audit log', async () => {
    const root = makeTempDir('starhive-gov-drafts-')
    const projectDir = makeTempDir('starhive-gov-dproj-')
    const meta = makeTaintedPlanMeta(projectDir)
    await writeChatMeta(root, meta)

    expect(TASKS_V1_ONLY_OPS).toContain('task.executeStagingDrafts')
    expect(
      taskExecuteStagingDraftsBodySchema.safeParse({
        chatId: meta.chatId,
        approvedDraftIds: ['draft-1'],
        humanConfirmed: false,
      }).success,
    ).toBe(false)

    const sentPayloads: FlowStagingDraft[] = []
    const ctx = makeFakeCtx(root, {
      executeStagingDraft: async (_context, draft) => {
        sentPayloads.push(draft)
        return { url: 'https://github.com/owner/repo/issues/42#issuecomment-1' }
      },
    })

    await expect(
      handleTaskExecuteStagingDraftsOp(ctx, {
        chatId: meta.chatId,
        approvedDraftIds: ['draft-1'],
        humanConfirmed: false,
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // 底层直接调用 humanConfirmed: false 也会阻断并落盘 blocked 审计日志
    await expect(
      executeTaskStagingDrafts({
        brokerRoot: root,
        chatId: meta.chatId,
        projectPath: projectDir,
        stagingDrafts: meta.stagingDrafts!,
        approvedDraftIds: ['draft-1'],
        humanConfirmed: false,
        nowIso: '2026-12-16T03:59:00.000Z',
      }),
    ).rejects.toThrow(/humanConfirmed/)

    const res = await handleTaskExecuteStagingDraftsOp(ctx, {
      chatId: meta.chatId,
      approvedDraftIds: ['draft-1'],
      editedDrafts: [{ id: 'draft-1', body: '人工审核后的正式回复' }],
      discardDraftIds: ['draft-2'],
      humanConfirmed: true,
    })

    expect(res.sentCount).toBe(1)
    expect(res.discardedCount).toBe(1)
    expect(sentPayloads).toHaveLength(1)
    expect(sentPayloads[0]?.body).toBe('人工审核后的正式回复')
    expect(sentPayloads[0]?.targetRef).toBe('owner/repo#42')

    const persisted = await readChatMeta(root, meta.chatId)
    expect(persisted?.stagingDrafts?.find(d => d.id === 'draft-1')?.status).toBe('approved_sent')
    expect(persisted?.stagingDrafts?.find(d => d.id === 'draft-2')?.status).toBe('discarded')

    expect(telemetryStagingDraftAuditLogPath(root)).toBe(
      join(root, 'state', 'telemetry', 'staging-draft-audit.jsonl'),
    )
    const audits = readTaskStagingDraftAuditLog(root)
    expect(audits.map(a => a.status)).toEqual(['blocked', 'approved_sent', 'discarded'])
    expect(audits[1]?.url).toBe('https://github.com/owner/repo/issues/42#issuecomment-1')
  })
})
