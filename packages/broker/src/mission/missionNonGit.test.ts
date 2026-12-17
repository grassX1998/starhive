import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  taskTriggerActionSchema,
  type BotDefinition,
  type ScenarioFlow,
  type TaskApplyCopyResponse,
} from '@starhive/protocol'

import { ensureChatDir, readChatMeta, writeChatMeta, type ChatMeta } from '../chat/log.js'
import { createCopyWorkspace, saveCopyBaseManifest } from '../chat/storage/copyWorkspace.js'
import { createInitialMissionLedger, readMissionLedger, writeMissionLedger } from '../chat/storage/missionStore.js'
import { acquireInplaceLease, checkInplaceWriteConflict } from '../chat/storage/workspaceLease.js'
import { runFlowStep } from '../flow/stepRunner.js'
import type { HostToolsBackend } from '../hostAgent/toolsShared.js'
import { TaskTriggerEngine } from '../hostAgent/triggerEngine.js'
import { TaskTriggerStore } from '../hostAgent/triggerStore.js'
import { executeDirectTriggerAction, isIsolatedWorkspaceMode, notifyTriggerCopyApplied } from '../hostAgent/triggerWiring.js'
import { MissionAutoRecycler, isAutoRecyclableMissionLedger } from './missionAutoRecycle.js'
import { MissionRunner } from './missionRunner.js'
import { decideStageAfterReconcile } from './reconcile.js'
import type { CreateMissionStageTaskInput } from './types.js'

let tmpRoot = ''

async function seedChatMeta(root: string, meta: Partial<ChatMeta> & { chatId: string; cwd: string }): Promise<void> {
  await ensureChatDir(root, meta.chatId)
  const full: ChatMeta = {
    engine: 'codex',
    mode: 'bypassPermissions',
    kind: 'task',
    createdAt: '2026-12-17T10:00:00.000Z',
    updatedAt: '2026-12-17T10:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...meta,
  }
  await writeChatMeta(root, full)
}

beforeEach(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), 'starhive-phase3-nongit-'))
})

afterEach(async () => {
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true })
})

describe('Phase 3: 非 Git Mission / TaskTrigger / Flow 编排打通', () => {
  it('非 Git 串行 inplace Mission：自动归一化 advanceOn=completed、fetchRemote=false，且 Stage A 完成后降级租约释放写锁供 Stage B 派发', async () => {
    const projectDir = join(tmpRoot, 'proj-nongit')
    await mkdir(projectDir, { recursive: true })
    const nowIso = '2026-12-17T10:00:00.000Z'
    const missionChatId = 'missioninplace1'

    await writeMissionLedger(
      tmpRoot,
      missionChatId,
      createInitialMissionLedger({
        goal: '非 Git 串行原地改造',
        stages: [
          { id: 's1', title: '阶段一', prompt: '修改 A', projectPath: projectDir },
          { id: 's2', title: '阶段二', prompt: '修改 B', projectPath: projectDir, dependsOn: ['s1'] },
        ],
        nowIso,
      }),
    )

    const dispatched: CreateMissionStageTaskInput[] = []
    let seq = 0
    const runner = new MissionRunner({
      brokerRoot: tmpRoot,
      inspectProject: async () => ({ vcsKind: 'non-git', copyEligible: true }),
      createStageTask: async input => {
        dispatched.push(input)
        seq += 1
        const chatId = `stagechat${seq}`
        // 校验写租约冲突并真实申请独占写租约（若 Stage A 未释锁此处会失败）
        const lease = await acquireInplaceLease(tmpRoot, input.projectPath, chatId, { readonly: false })
        if (!lease.acquired) {
          throw new Error(`INPLACE_LOCKED:${lease.holders[0]?.chatId ?? 'unknown'}`)
        }
        await seedChatMeta(tmpRoot, {
          chatId,
          cwd: input.projectPath,
          projectPath: input.projectPath,
          engine: 'codex',
          kind: 'task',
          title: input.title,
          workspace: { mode: 'inplace', rootPath: input.projectPath, vcsKind: 'non-git', readonly: false },
          createdAt: nowIso,
          updatedAt: nowIso,
        })
        return { chatId }
      },
      getTaskDetail: async chatId => ({ chatId, turnState: 'idle', workspace: { mode: 'inplace', vcsKind: 'non-git' } }),
      now: () => new Date(nowIso),
    })

    const started = await runner.startMission(missionChatId)
    expect(started.stages?.[0]?.advanceOn).toBe('completed')
    expect(started.stages?.[0]?.workspaceMode).toBe('inplace')
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]?.fetchRemote).toBe(false)
    expect(dispatched[0]?.workspaceMode).toBe('inplace')

    // Stage A 完成后自动降级租约并成功派发 Stage B（无 INPLACE_LOCKED 死锁）
    await runner.onTaskSignal({ chatId: 'stagechat1', event: 'completed' })
    const metaA = await readChatMeta(tmpRoot, 'stagechat1')
    expect(metaA?.workspace?.readonly).toBe(true)
    expect(dispatched).toHaveLength(2)
    expect(dispatched[1]?.stageId).toBe('s2')

    // Stage B 持有唯一写租约
    const writers = await checkInplaceWriteConflict(tmpRoot, projectDir)
    expect(writers.map(w => w.chatId)).toEqual(['stagechat2'])

    await runner.onTaskSignal({ chatId: 'stagechat2', event: 'completed' })
    const finalLedger = await readMissionLedger(tmpRoot, missionChatId)
    expect(finalLedger?.phase).toBe('completed')
  })

  it('非 Git 并行扇出校验：满足 copyEligible 自动选 copy，超阈值报错引导改为串行 inplace', async () => {
    const projectDir = join(tmpRoot, 'proj-parallel')
    await mkdir(projectDir, { recursive: true })
    const nowIso = '2026-12-17T10:05:00.000Z'

    // 1. copyEligible = false -> 校验失败并引导改为串行 inplace
    await writeMissionLedger(
      tmpRoot,
      'mission-par-blocked',
      createInitialMissionLedger({
        goal: '并行扇出超阈值',
        stages: [
          { id: 'p1', title: '并行 A', prompt: 'A', projectPath: projectDir },
          { id: 'p2', title: '并行 B', prompt: 'B', projectPath: projectDir },
        ],
        nowIso,
      }),
    )
    const blockedRunner = new MissionRunner({
      brokerRoot: tmpRoot,
      inspectProject: async () => ({ vcsKind: 'non-git', copyEligible: false, copyIneligibleReason: '超过 500MB' }),
      createStageTask: async () => ({ chatId: 'unused' }),
      getTaskDetail: async () => null,
    })
    await expect(blockedRunner.startMission('mission-par-blocked')).rejects.toThrow(/串行.*inplace/)

    // 2. copyEligible = true -> 自动选 copy 并派发两个并行阶段
    await writeMissionLedger(
      tmpRoot,
      'mission-par-ok',
      createInitialMissionLedger({
        goal: '并行扇出副本隔离',
        stages: [
          { id: 'p1', title: '并行 A', prompt: 'A', projectPath: projectDir },
          { id: 'p2', title: '并行 B', prompt: 'B', projectPath: projectDir },
        ],
        nowIso,
      }),
    )
    const modes: string[] = []
    let n = 0
    const okRunner = new MissionRunner({
      brokerRoot: tmpRoot,
      inspectProject: async () => ({ vcsKind: 'non-git', copyEligible: true }),
      createStageTask: async input => {
        modes.push(input.workspaceMode ?? '')
        n += 1
        return { chatId: `par-${n}` }
      },
      getTaskDetail: async () => null,
    })
    await okRunner.startMission('mission-par-ok')
    expect(modes).toEqual(['copy', 'copy'])
  })

  it('非 Git 串行 copy Mission：autoApplyCopy 自动回写推进、冲突暂停、未开启时等待 copy_applied 推进', async () => {
    const projectDir = join(tmpRoot, 'proj-copy-serial')
    await mkdir(projectDir, { recursive: true })
    const nowIso = '2026-12-17T10:10:00.000Z'

    // 场景 1：autoApplyCopy=true 且回写成功 -> 自动推进 Stage B
    await writeMissionLedger(
      tmpRoot,
      'mission-copy-auto',
      createInitialMissionLedger({
        goal: 'copy 自动回写推进',
        autoApplyCopy: true,
        stages: [
          { id: 'c1', title: '副本阶段一', prompt: '一', projectPath: projectDir, workspaceMode: 'copy' },
          { id: 'c2', title: '副本阶段二', prompt: '二', projectPath: projectDir, workspaceMode: 'copy', dependsOn: ['c1'] },
        ],
        nowIso,
      }),
    )
    const applySpy = vi.fn(async (): Promise<TaskApplyCopyResponse> => ({
      applied: true,
      written: ['a.txt'],
      deleted: [],
      conflicts: [],
    }))
    let idx = 0
    const runnerAuto = new MissionRunner({
      brokerRoot: tmpRoot,
      inspectProject: async () => ({ vcsKind: 'non-git', copyEligible: true }),
      applyCopyStage: applySpy,
      createStageTask: async () => ({ chatId: `copy-auto-${++idx}` }),
      getTaskDetail: async chatId => ({ chatId, turnState: 'idle', workspace: { mode: 'copy', vcsKind: 'non-git' } }),
    })
    await runnerAuto.startMission('mission-copy-auto')
    await runnerAuto.onTaskSignal({ chatId: 'copy-auto-1', event: 'completed' })
    expect(applySpy).toHaveBeenCalledWith('copy-auto-1', { autoApply: true })
    const ledgerAuto = await readMissionLedger(tmpRoot, 'mission-copy-auto')
    expect(ledgerAuto?.stages?.[0]?.status).toBe('completed')
    expect(ledgerAuto?.stages?.[1]?.status).toBe('running')

    // 场景 2：autoApplyCopy=true 但存在冲突 -> 暂停 Mission 交由用户裁决
    await writeMissionLedger(
      tmpRoot,
      'mission-copy-conflict',
      createInitialMissionLedger({
        goal: 'copy 冲突暂停',
        autoApplyCopy: true,
        stages: [
          { id: 'c1', title: '副本冲突阶段', prompt: '一', projectPath: projectDir, workspaceMode: 'copy' },
          { id: 'c2', title: '后续阶段', prompt: '二', projectPath: projectDir, workspaceMode: 'copy', dependsOn: ['c1'] },
        ],
        nowIso,
      }),
    )
    const runnerConflict = new MissionRunner({
      brokerRoot: tmpRoot,
      inspectProject: async () => ({ vcsKind: 'non-git', copyEligible: true }),
      applyCopyStage: async () => ({
        applied: false,
        written: [],
        deleted: [],
        conflicts: ['README.md'],
        blockedReason: 'conflicts',
      }),
      createStageTask: async () => ({ chatId: 'copy-conf-1' }),
      getTaskDetail: async chatId => ({ chatId, turnState: 'idle', workspace: { mode: 'copy', vcsKind: 'non-git' } }),
    })
    await runnerConflict.startMission('mission-copy-conflict')
    await runnerConflict.onTaskSignal({ chatId: 'copy-conf-1', event: 'completed' })
    const ledgerConflict = await readMissionLedger(tmpRoot, 'mission-copy-conflict')
    expect(ledgerConflict?.phase).toBe('paused')
    expect(ledgerConflict?.pausedReason).toContain('冲突')
    expect(ledgerConflict?.stages?.[1]?.status).toBe('pending')

    // 场景 3：未开启 autoApplyCopy -> completed 后等待 copy_applied 信号再推进下游
    await writeMissionLedger(
      tmpRoot,
      'mission-copy-manual',
      createInitialMissionLedger({
        goal: 'copy 手动确认回写',
        stages: [
          { id: 'c1', title: '副本手动阶段', prompt: '一', projectPath: projectDir, workspaceMode: 'copy' },
          { id: 'c2', title: '后续阶段', prompt: '二', projectPath: projectDir, workspaceMode: 'copy', dependsOn: ['c1'] },
        ],
        nowIso,
      }),
    )
    let mIdx = 0
    const runnerManual = new MissionRunner({
      brokerRoot: tmpRoot,
      inspectProject: async () => ({ vcsKind: 'non-git', copyEligible: true }),
      createStageTask: async () => ({ chatId: `copy-man-${++mIdx}` }),
      getTaskDetail: async chatId => ({ chatId, turnState: 'idle', workspace: { mode: 'copy', vcsKind: 'non-git' } }),
    })
    await runnerManual.startMission('mission-copy-manual')
    await runnerManual.onTaskSignal({ chatId: 'copy-man-1', event: 'completed' })
    const waiting = await readMissionLedger(tmpRoot, 'mission-copy-manual')
    expect(waiting?.stages?.[0]?.status).toBe('running')
    expect(waiting?.stages?.[1]?.status).toBe('pending')
    expect(waiting?.waitingReason).toContain('回写主目录')

    await runnerManual.onTaskCopyApplied('copy-man-1')
    const advanced = await readMissionLedger(tmpRoot, 'mission-copy-manual')
    expect(advanced?.stages?.[0]?.status).toBe('completed')
    expect(advanced?.stages?.[1]?.status).toBe('running')
  })

  it('非 Git Mission 自动回收：全 completed 允许回收，存在未回写 copy 残留时硬拦截', async () => {
    const projectDir = join(tmpRoot, 'proj-recycle')
    await mkdir(projectDir, { recursive: true })
    await writeFile(join(projectDir, 'a.txt'), 'v1', 'utf8')
    const nowIso = '2026-12-17T10:20:00.000Z'

    // 1. 全 completed 无未回写 copy -> 允许回收
    const missionOkId = 'missionrecok'
    await seedChatMeta(tmpRoot, {
      chatId: missionOkId,
      cwd: projectDir,
      projectPath: projectDir,
      engine: 'codex',
      kind: 'task',
      taskKind: 'orchestrator',
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    const ledgerOk = {
      ...createInitialMissionLedger({
        goal: '非 Git 完成回收',
        stages: [{ id: 's1', title: 'S1', prompt: 'p', projectPath: projectDir, advanceOn: 'completed' }],
        nowIso,
      }),
      phase: 'completed' as const,
      stages: [
        {
          id: 's1',
          title: 'S1',
          prompt: 'p',
          projectPath: projectDir,
          dependsOn: [],
          status: 'completed' as const,
          advanceOn: 'completed' as const,
          chatId: 'donestage1',
          failureCount: 0,
          updatedAt: nowIso,
        },
      ],
    }
    await writeMissionLedger(tmpRoot, missionOkId, ledgerOk)
    expect(isAutoRecyclableMissionLedger(ledgerOk)).toBe(true)

    const archiveSpy = vi.fn(async () => ({ ok: true, projectPath: projectDir }))
    const recycler = new MissionAutoRecycler({ brokerRoot: tmpRoot, archiveMissionTask: archiveSpy }, 0)
    const okOutcome = await recycler.tryRecycle(missionOkId)
    expect(okOutcome.archived).toBe(true)

    // 2. 存在未回写 copy 残留 -> 拦截并返回 unapplied_copy_changes
    const missionDirtyId = 'missionrecdirty'
    const dirtyStageId = 'dirtycopystage'
    const { copyPath, manifest } = await createCopyWorkspace(join(tmpRoot, 'worktrees'), projectDir)
    await ensureChatDir(tmpRoot, dirtyStageId)
    await saveCopyBaseManifest(tmpRoot, dirtyStageId, manifest)
    await writeFile(join(copyPath, 'a.txt'), 'v2-unapplied', 'utf8')

    await seedChatMeta(tmpRoot, {
      chatId: missionDirtyId,
      cwd: projectDir,
      projectPath: projectDir,
      engine: 'codex',
      kind: 'task',
      taskKind: 'orchestrator',
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    await seedChatMeta(tmpRoot, {
      chatId: dirtyStageId,
      cwd: copyPath,
      projectPath: projectDir,
      engine: 'codex',
      kind: 'task',
      archived: true,
      workspace: { mode: 'copy', rootPath: copyPath, vcsKind: 'non-git' },
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    await writeMissionLedger(tmpRoot, missionDirtyId, {
      ...ledgerOk,
      stages: [{ ...ledgerOk.stages[0]!, chatId: dirtyStageId, workspaceMode: 'copy' }],
    })
    const dirtyOutcome = await recycler.tryRecycle(missionDirtyId)
    expect(dirtyOutcome).toEqual({ archived: false, reason: 'unapplied_copy_changes' })
  })

  it('TaskTrigger 补齐 copy_applied 事件、apply_copy 动作、isIsolatedWorkspaceMode 与非 Git promote_task 默认 fetchRemote=false', async () => {
    expect(isIsolatedWorkspaceMode({ workspaceMode: 'worktree' })).toBe(true)
    expect(isIsolatedWorkspaceMode({ workspace: { mode: 'copy' } })).toBe(true)
    expect(isIsolatedWorkspaceMode({ workspace: { mode: 'inplace' } })).toBe(false)

    const applyTaskCopy = vi.fn(async () => ({
      applied: true,
      written: ['notes.md'],
      deleted: [],
      conflicts: [],
    }))
    const promoteTaskWorkspace = vi.fn(async () => ({
      promoted: true as const,
      chatId: 'plan-ng',
      workspaceMode: 'copy' as const,
    }))
    const backend = {
      getTaskDetail: vi.fn(async (chatId: string) =>
        chatId === 'copy-1'
          ? { chatId, title: '副本任务', workspace: { mode: 'copy', vcsKind: 'non-git' } }
          : { chatId, title: '非 Git 方案', workspace: { mode: 'inplace', vcsKind: 'non-git' } },
      ),
      applyTaskCopy,
      promoteTaskWorkspace,
      sendToTask: vi.fn(async () => ({ ok: true })),
    } as unknown as HostToolsBackend

    // 1. apply_copy 直接动作
    const parsedAction = taskTriggerActionSchema.parse({
      kind: 'apply_copy',
      target: { chatId: 'copy-1' },
      autoArchive: true,
    })
    const applyRes = await executeDirectTriggerAction(
      backend,
      parsedAction as Extract<typeof parsedAction, { kind: 'apply_copy' }>,
      '',
      { triggerId: 't1', triggerName: '回写', createdOrigin: 'user', snapshots: [] },
    )
    expect(applyTaskCopy).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 'copy-1', autoArchive: true, autoApply: true, origin: 'event' }),
    )
    expect(applyRes.affectedChatId).toBe('copy-1')

    // P0-5: decideStageAfterReconcile 恢复未回写的 paused copy 阶段时绝不重置解绑丢弃副本
    const pausedCopyOutcome = decideStageAfterReconcile({
      stage: {
        id: 's-copy',
        title: '副本阶段',
        projectPath: '/tmp/ng',
        prompt: 'p',
        dependsOn: [],
        advanceOn: 'completed',
        workspaceMode: 'copy',
        status: 'paused',
        chatId: 'copy-1',
        failureCount: 0,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      detail: { chatId: 'copy-1', turnState: 'idle', archived: false, workspace: { mode: 'copy' } },
      retryFailed: false,
      nowIso: '2026-01-01T00:05:00.000Z',
    })
    expect(pausedCopyOutcome.stage.chatId).toBe('copy-1')
    expect(pausedCopyOutcome.stage.status).toBe('paused')
    expect(pausedCopyOutcome.unbindChatId).toBeUndefined()
    expect(pausedCopyOutcome.blockingPauseReason).toContain('尚未回写')

    // 2. promote_task 对 copy 跳过重复晋升；对 non-git inplace 默认 fetchRemote=false
    const promoteCopy = await executeDirectTriggerAction(
      backend,
      taskTriggerActionSchema.parse({ kind: 'promote_task', target: { chatId: 'copy-1' } }) as Extract<
        ReturnType<typeof taskTriggerActionSchema.parse>,
        { kind: 'promote_task' }
      >,
      '',
      { triggerId: 't2', triggerName: '晋升 copy', createdOrigin: 'user', snapshots: [] },
    )
    expect(promoteCopy.summary).toContain('跳过重复晋升')
    expect(promoteTaskWorkspace).not.toHaveBeenCalled()

    await executeDirectTriggerAction(
      backend,
      taskTriggerActionSchema.parse({ kind: 'promote_task', target: { chatId: 'plan-ng' } }) as Extract<
        ReturnType<typeof taskTriggerActionSchema.parse>,
        { kind: 'promote_task' }
      >,
      '',
      { triggerId: 't3', triggerName: '晋升非 Git', createdOrigin: 'user', snapshots: [] },
    )
    expect(promoteTaskWorkspace).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'plan-ng', fetchRemote: false }))

    // 3. copy_applied 触发事件端到端唤醒
    const wakes: string[] = []
    const engine = new TaskTriggerEngine({
      store: new TaskTriggerStore(join(tmpRoot, 'triggers')),
      getTaskDetail: async chatId => ({ chatId, title: 'T', workspace: { mode: 'copy' } }),
      executeDirectAction: async () => ({ summary: 'ok' }),
      publishWakeEvent: ev => wakes.push(ev.triggerName),
    })
    await engine.upsertTrigger(
      {
        name: '副本回写后通知',
        when: { kind: 'task_event', target: { chatId: 'copy-1' }, on: ['copy_applied'] },
        then: { kind: 'wake_bot', instruction: '已回写完成', includeSourceContext: false, severity: 'low' },
      },
      { origin: 'user' },
    )
    notifyTriggerCopyApplied(engine, 'copy-1')
    await new Promise(r => setTimeout(r, 30))
    expect(wakes).toEqual(['副本回写后通知'])
  })

  it('Unified Flow stepRunner：非 Git 项目派发 worktree_task 时解析为 auto，Git 项目仍走 worktree', async () => {
    const dispatchedModes: Array<{ projectPath: string; workspaceMode?: string }> = []
    const bot = {
      id: 'bot-1',
      kind: 'scenario',
      name: 'Ops',
      hostDeviceId: 'dev-1',
      scope: { mode: 'all', deviceIds: [], deviceTags: [], projectPaths: [], projectTags: [] },
    } as unknown as BotDefinition
    const flow = {
      id: 'flow-1',
      name: '非 Git 派发测试',
      guardrails: { timeoutMs: 30_000 },
      steps: [],
    } as unknown as ScenarioFlow

    const runWithVcs = async (projectPath: string, vcsKind: 'non-git' | 'git-remote') => {
      await runFlowStep(
        {
          selfDeviceId: 'dev-1',
          getTags: () => ({ version: 1, deviceTags: {}, projectTags: {}, updatedAt: '2026-12-17T10:00:00.000Z' }),
          listKnownDeviceIds: () => ['dev-1'],
          inspectProjectVcsKind: async () => vcsKind,
          dispatchTask: async input => {
            dispatchedModes.push({ projectPath: input.projectPath, workspaceMode: input.workspaceMode })
            return { chatId: 'flow-chat-1' }
          },
          now: () => Date.now(),
        },
        bot,
        flow,
        {
          id: 'step-1',
          kind: 'dispatch_task',
          mode: 'worktree_task',
          engine: 'codex',
          promptTemplate: 'do work',
          target: { deviceId: 'dev-1', projectPath },
        },
        'run-1',
        new Map(),
        [],
        new AbortController().signal,
      )
    }

    await runWithVcs('/tmp/non-git-proj', 'non-git')
    await runWithVcs('/tmp/git-proj', 'git-remote')
    expect(dispatchedModes).toEqual([
      { projectPath: '/tmp/non-git-proj', workspaceMode: 'auto' },
      { projectPath: '/tmp/git-proj', workspaceMode: 'worktree' },
    ])
  })
})
