import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import {
  projectHostAgentStateBoardWithoutV2,
  type BrokerEvtBody,
  type BrokerFeature,
  type BrokerRequestFrame,
  type HostAgentGetResponse,
  type HostAgentStateBoard,
  type TaskDeliveryState,
  type TaskRemoteStatus,
} from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'

import { appendChatEvents, ensureChatDir, readChatMeta, writeChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import type { GitManager } from '../git/runner.js'
import { dispatchBrokerRequest, type BrokerDispatchContext } from '../rpc/router.js'
import type { ScmManager } from '../scm/manager.js'
import { writeTaskDeliveryState } from '../scm/deliveryStore.js'
import { writeTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import { HostAgentManager } from './manager.js'
import { renderLayer2LiveStateBoard } from './stateProjection.js'
import { HostTaskBridge } from './taskBridge.js'
import { useTempRoots } from './testFixtures.js'

const makeTempRoot = useTempRoots('starhive-host-board-')

async function seedTaskChat(root: string, chatId: string, projectPath: string, title: string): Promise<void> {
  await ensureChatDir(root, chatId)
  await writeChatMeta(root, {
    chatId,
    engine: 'claude',
    cwd: projectPath,
    mode: 'bypassPermissions',
    kind: 'task',
    projectPath,
    title,
    worktree: {
      path: `${projectPath}/.wt/${chatId}`,
      branch: `task/${chatId}`,
      baseBranch: 'master',
      managed: true,
    },
    createdAt: '2026-12-04T06:00:00.000Z',
    updatedAt: '2026-12-04T06:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
  })
}

async function waitForBoard(
  events: BrokerEvtBody<'hostAgent.event'>[],
  predicate: (board: HostAgentStateBoard) => boolean,
): Promise<HostAgentStateBoard> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]?.event
      if (ev?.type === 'state_board' && predicate(ev.board)) return ev.board
    }
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error('timed out waiting for expected state_board event')
}

describe('HostAgent state board: subagents/bg tasks, autoMerge/prDraft, no-PR CI & LLM-free push', () => {
  it('exposes runningSubagents/runningBgTasks, respects isHostAlive, and pushes board on tool_call without invoking LLM', async () => {
    const root = makeTempRoot()
    const projectPath = '/workspace/starhive'
    await seedTaskChat(root, 't-sub', projectPath, '后台子任务测试')

    let hostAlive = true
    const fakeChat = {
      isHostAlive: () => hostAlive,
    } as unknown as ChatManager
    const streamImpl = vi.fn()
    const events: BrokerEvtBody<'hostAgent.event'>[] = []

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => fakeChat,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: false, reason: 'no llm needed' }),
      publishEvent: body => {
        events.push(body)
        return true
      },
      streamImpl,
    })

    // 写入主 Turn idle + 1 个子 Agent + 1 个显式后台任务
    const subTool = {
      type: 'tool_call' as const,
      id: 'sub-1',
      name: 'invoke_subagent',
      summary: '调研子任务',
      status: 'running' as const,
      kind: 'agent' as const,
    }
    const bgTool = {
      type: 'tool_call' as const,
      id: 'bg-1',
      name: 'schedule',
      summary: '后台定时检查',
      status: 'running' as const,
    }
    await appendChatEvents(root, 't-sub', [
      { seq: 1, event: { type: 'turn_state', state: 'idle' } },
      { seq: 2, event: subTool },
      { seq: 3, event: bgTool },
    ])

    // 实时事件推送：不触发 LLM，直接广播带运行计数的 state_board
    manager.onChatEvent({ chatId: 't-sub', seq: 2, event: subTool })
    const boardWithRunning = await waitForBoard(
      events,
      b => b.activeTasks[0]?.runningSubagents === 1 && b.activeTasks[0]?.runningBgTasks === 1,
    )
    expect(boardWithRunning.activeTasks[0]).toMatchObject({
      chatId: 't-sub',
      turnState: 'idle',
      runningSubagents: 1,
      runningBgTasks: 1,
    })
    expect(streamImpl).not.toHaveBeenCalled()

    // 子 Agent 与后台任务结束后，再次实时推送清除计数
    const subDone = { ...subTool, status: 'succeeded' as const }
    const bgDone = { ...bgTool, status: 'succeeded' as const }
    await appendChatEvents(root, 't-sub', [
      { seq: 4, event: subDone },
      { seq: 5, event: bgDone },
    ])
    manager.onChatEvent({ chatId: 't-sub', seq: 5, event: bgDone })
    const boardCleared = await waitForBoard(
      events,
      b => b.activeTasks[0]?.runningSubagents === undefined && b.activeTasks[0]?.runningBgTasks === undefined,
    )
    expect(boardCleared.activeTasks[0]?.runningSubagents).toBeUndefined()
    expect(boardCleared.activeTasks[0]?.runningBgTasks).toBeUndefined()

    // 宿主断连（isHostAlive=false）时即使日志未清理也不暴露幽灵计数
    await appendChatEvents(root, 't-sub', [
      { seq: 6, event: { ...subTool, id: 'sub-ghost' } },
    ])
    hostAlive = false
    const resDead = await manager.getAgent({ kind: 'device' })
    expect(resDead.board.activeTasks[0]?.runningSubagents).toBeUndefined()

    manager.stop()
  })

  it('exposes autoMerge/prDraft, suppresses no-PR historical CI failure, and pushes board on watching/autoMerge changes without LLM', async () => {
    const root = makeTempRoot()
    const projectPath = '/workspace/starhive'
    await seedTaskChat(root, 't-nopr', projectPath, '刚切分支未建 PR')
    await seedTaskChat(root, 't-auto', projectPath, '自动合并中任务')

    const streamImpl = vi.fn()
    const events: BrokerEvtBody<'hostAgent.event'>[] = []
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({
        ok: true,
        route: {
          providerId: 'mock',
          providerName: 'Mock',
          model: 'mock-1',
          protocol: 'anthropic-messages',
          endpointUrl: 'http://127.0.0.1:1/v1/messages',
          apiKey: 'test',
        },
      }),
      publishEvent: body => {
        events.push(body)
        return true
      },
      eventCoalesceWindowMs: 20,
      streamImpl,
    })

    // 1) 无 PR 但远端缓存了基线历史 CI 失败：状态板必须不透出 ciState，也不触发 LLM 事件
    const noPrFailedStatus: TaskRemoteStatus = {
      provider: 'github',
      host: 'github.com',
      ownerRepo: 'org/starhive',
      branch: 'task/t-nopr',
      baseBranch: 'master',
      headSha: 'base123',
      ci: { state: 'failed', total: 1, passed: 0, failed: 1, pending: 0, checks: [] },
      mergedIntoBase: false,
      syncedAt: '2026-12-04T06:01:00.000Z',
    }
    await writeTaskRemoteStatus(root, 't-nopr', noPrFailedStatus)
    manager.onTaskRemoteStatus('t-nopr', noPrFailedStatus)

    const initial = await manager.getAgent({ kind: 'device' })
    const noPrDigest = initial.board.activeTasks.find(t => t.chatId === 't-nopr')
    expect(noPrDigest?.prNumber).toBeUndefined()
    expect(noPrDigest?.ciState).toBeUndefined()

    // 2) 创建开放 PR + 开启 autoMerge 并进入 watching：不触发 LLM，但实时推送 state_board
    const delivery: TaskDeliveryState = {
      phase: 'watching',
      policy: {
        autoMerge: true,
        mergeMethod: 'squash',
        autoFixCi: true,
        autoResolveConflict: true,
        conflictStrategy: 'merge',
        maxCiFixRounds: 3,
        maxConflictRounds: 2,
      },
      ciFixRounds: 0,
      conflictRounds: 0,
      updatedAt: '2026-12-04T06:02:00.000Z',
    }
    const autoMergeStatus: TaskRemoteStatus = {
      provider: 'github',
      host: 'github.com',
      ownerRepo: 'org/starhive',
      branch: 'task/t-auto',
      baseBranch: 'master',
      headSha: 'head456',
      pr: {
        number: 108,
        title: 'feat: automerge',
        url: 'https://github.com/org/starhive/pull/108',
        state: 'open',
        draft: false,
        autoMergeEnabled: true,
      },
      ci: { state: 'running', total: 2, passed: 1, failed: 0, pending: 1, checks: [] },
      mergedIntoBase: false,
      delivery,
      syncedAt: '2026-12-04T06:02:00.000Z',
    }
    await writeTaskDeliveryState(root, 't-auto', delivery)
    await writeTaskRemoteStatus(root, 't-auto', autoMergeStatus)
    manager.onTaskRemoteStatus('t-auto', autoMergeStatus)

    const pushedWatching = await waitForBoard(
      events,
      b =>
        b.activeTasks.some(
          t =>
            t.chatId === 't-auto' &&
            t.prNumber === 108 &&
            t.deliveryPhase === 'watching' &&
            t.autoMerge === true &&
            t.prDraft === undefined,
        ),
    )
    expect(pushedWatching.activeTasks.find(t => t.chatId === 't-auto')).toMatchObject({
      prNumber: 108,
      prState: 'open',
      ciState: 'running',
      deliveryPhase: 'watching',
      autoMerge: true,
    })

    // 3) 切换为 Draft PR 且关闭 autoMerge：再次不经 LLM 实时推送更新
    const draftDelivery: TaskDeliveryState = {
      ...delivery,
      policy: { ...delivery.policy, autoMerge: false },
      updatedAt: '2026-12-04T06:03:00.000Z',
    }
    const draftStatus: TaskRemoteStatus = {
      ...autoMergeStatus,
      pr: { ...autoMergeStatus.pr!, draft: true, autoMergeEnabled: false },
      delivery: draftDelivery,
      syncedAt: '2026-12-04T06:03:00.000Z',
    }
    await writeTaskDeliveryState(root, 't-auto', draftDelivery)
    await writeTaskRemoteStatus(root, 't-auto', draftStatus)
    manager.onTaskRemoteStatus('t-auto', draftStatus)

    const pushedDraft = await waitForBoard(
      events,
      b =>
        b.activeTasks.some(
          t => t.chatId === 't-auto' && t.prDraft === true && t.autoMerge === undefined,
        ),
    )
    expect(pushedDraft.activeTasks.find(t => t.chatId === 't-auto')).toMatchObject({
      prNumber: 108,
      prDraft: true,
      deliveryPhase: 'watching',
    })

    // 等过 coalesce 窗口确认全程未因无 PR CI 或 watching/autoMerge 变化唤醒 LLM
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(streamImpl).not.toHaveBeenCalled()
    expect(events.some(e => e.event.type === 'entry_appended')).toBe(false)

    manager.stop()
  })

  it('strips hostAgent.v2 digest fields in broker RPC router for hostAgent.v1-only peers and preserves them for hostAgent.v2 peers', async () => {
    const root = makeTempRoot()
    const projectPath = '/workspace/starhive'
    await seedTaskChat(root, 't-compat', projectPath, '跨版本兼容任务')
    await appendChatEvents(root, 't-compat', [
      { seq: 1, event: { type: 'turn_state', state: 'idle' } },
      {
        seq: 2,
        event: {
          type: 'tool_call',
          id: 's1',
          name: 'invoke_subagent',
          summary: 'compat subagent',
          status: 'running',
          kind: 'agent',
        },
      },
    ])
    const delivery: TaskDeliveryState = {
      phase: 'watching',
      policy: {
        autoMerge: true,
        mergeMethod: 'squash',
        autoFixCi: true,
        autoResolveConflict: false,
        conflictStrategy: 'merge',
        maxCiFixRounds: 2,
        maxConflictRounds: 1,
      },
      ciFixRounds: 0,
      conflictRounds: 0,
      updatedAt: '2026-12-04T06:00:00.000Z',
    }
    await writeTaskDeliveryState(root, 't-compat', delivery)
    await writeTaskRemoteStatus(root, 't-compat', {
      provider: 'github',
      host: 'github.com',
      ownerRepo: 'org/starhive',
      branch: 'task/t-compat',
      baseBranch: 'master',
      pr: {
        number: 5,
        title: 'compat',
        url: 'https://github.com/org/starhive/pull/5',
        state: 'open',
        draft: true,
      },
      ci: { state: 'running', total: 1, passed: 0, failed: 0, pending: 1, checks: [] },
      mergedIntoBase: false,
      delivery,
      syncedAt: '2026-12-04T06:00:00.000Z',
    })

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      getGit: () =>
        ({
          inspectDirectory: async (p: string) => ({
            projectPath: p,
            exists: true,
            gitInstalled: true,
            isGitRepo: true,
            vcsKind: 'git-remote' as const,
            hasCommits: true,
            hasRemotes: true,
            remotes: [
              {
                name: 'origin',
                url: 'https://github.com/org/starhive.git',
                transport: 'https' as const,
                host: 'github.com',
                ownerRepo: 'org/starhive',
                provider: 'github' as const,
              },
            ],
            defaultBranch: 'main',
          }),
        }) as unknown as GitManager,
      getScm: () =>
        ({
          isProjectScmBound: async () => true,
        }) as unknown as ScmManager,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: false, reason: 'none' }),
      publishEvent: () => true,
    })

    const frame = {
      t: 'req',
      id: 'r1',
      op: 'hostAgent.get',
      body: { scope: { kind: 'device' } },
    } as unknown as BrokerRequestFrame
    const makeCtx = (negotiated: readonly BrokerFeature[]): BrokerDispatchContext =>
      ({
        negotiated,
        hostAgent: manager,
      }) as unknown as BrokerDispatchContext

    const resV1 = (await dispatchBrokerRequest(
      frame,
      makeCtx(['chat.v3', 'tasks.v1', 'hostAgent.v1']),
    )) as HostAgentGetResponse
    const taskV1 = resV1.board.activeTasks[0]!
    expect('runningSubagents' in taskV1).toBe(false)
    expect('prDraft' in taskV1).toBe(false)
    expect('autoMerge' in taskV1).toBe(false)
    expect(taskV1.prNumber).toBe(5)
    expect('vcsKind' in (resV1.board.projectOverviews?.[0] ?? {})).toBe(false)

    // 模拟已发布 0.62.2 旧端（已协商 hostAgent.v2，未协商 hostAgent.projectVcs.v1）
    const resV2Legacy = (await dispatchBrokerRequest(
      frame,
      makeCtx(['chat.v3', 'tasks.v1', 'hostAgent.v1', 'hostAgent.v2']),
    )) as HostAgentGetResponse
    const taskV2 = resV2Legacy.board.activeTasks[0]!
    expect(taskV2).toMatchObject({
      runningSubagents: 1,
      prDraft: true,
      autoMerge: true,
    })
    const overviewLegacy = resV2Legacy.board.projectOverviews?.[0]
    expect(overviewLegacy).toBeDefined()
    expect('vcsKind' in overviewLegacy!).toBe(false)
    expect('remoteProvider' in overviewLegacy!).toBe(false)
    expect('remoteRepo' in overviewLegacy!).toBe(false)
    expect('scmBound' in overviewLegacy!).toBe(false)

    // 协商了 hostAgent.projectVcs.v1 的新端完整保留 4 个字段
    const resProjectVcs = (await dispatchBrokerRequest(
      frame,
      makeCtx(['chat.v3', 'tasks.v1', 'hostAgent.v1', 'hostAgent.v2', 'hostAgent.projectVcs.v1']),
    )) as HostAgentGetResponse
    expect(resProjectVcs.board.projectOverviews?.[0]).toMatchObject({
      vcsKind: 'git-remote',
      remoteProvider: 'github',
      remoteRepo: 'org/starhive',
      scmBound: true,
    })

    manager.stop()
  })

  it('refreshes project remote status in state board, upgrades existing git-local task, and prevents autoMergeLocal on remote repos', async () => {
    const root = makeTempRoot()
    const proj = join(root, 'repo-switch')
    mkdirSync(proj, { recursive: true })
    await writeChatMeta(root, {
      chatId: 't-local-old',
      engine: 'claude',
      cwd: proj,
      mode: 'default',
      kind: 'task',
      title: 'Existing local task',
      projectPath: proj,
      worktree: { path: proj, branch: 'task/old', baseBranch: 'main', managed: true },
      workspace: {
        mode: 'worktree',
        rootPath: proj,
        vcsKind: 'git-local',
        autoMergeLocal: true,
        autoMergeLocalStrategy: 'ff-only',
      },
      createdAt: '2026-12-09T01:00:00.000Z',
      updatedAt: '2026-12-09T01:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    let hasRemote = false
    let scmBound = false
    const triggeredRepos: string[] = []
    const dispatchedBodies: Array<{ op: string; body: Record<string, unknown> }> = []
    const mockGit = {
      inspectDirectory: async (p: string) => ({
        projectPath: p,
        exists: true,
        gitInstalled: true,
        isGitRepo: true,
        vcsKind: hasRemote ? ('git-remote' as const) : ('git-local' as const),
        hasCommits: true,
        hasRemotes: hasRemote,
        remotes: hasRemote
          ? [{ name: 'origin', url: 'https://github.com/org/switch.git', transport: 'https' as const, host: 'github.com', ownerRepo: 'org/switch', provider: 'github' as const }]
          : [],
        defaultBranch: 'main',
      }),
      branches: async () => ({ current: 'main', branches: [{ name: 'main', current: true }] }),
    } as unknown as GitManager
    const mockScm = {
      isProjectScmBound: async () => scmBound,
      projectGet: async () => ({
        detected: { remotes: [] },
        config: { remoteName: 'origin', defaultBranch: 'main', ciMonitorEnabled: true },
      }),
    } as unknown as ScmManager
    const mockChat = {
      dispatch: async (op: string, body: Record<string, unknown>) => {
        dispatchedBodies.push({ op, body })
        return { chatId: 't-new-remote', worktree: { branch: 'task/new' }, workspace: { mode: 'worktree' } }
      },
      invalidateChatSummary: vi.fn(),
    } as unknown as ChatManager

    const bridge = new HostTaskBridge({
      brokerRoot: root,
      getChat: () => mockChat,
      getGit: () => mockGit,
      getScm: () => mockScm,
      onTriggerTaskMonitorRepo: repo => triggeredRepos.push(repo),
      listManagedProjects: () => [proj],
      proposals: { list: () => [] } as unknown as ConstructorParameters<typeof HostTaskBridge>[0]['proposals'],
      countEnabledCrons: () => 0,
    })

    // 1) 纯本地阶段：状态板展示纯本地Git
    const localBoard = await bridge.buildStateBoard({ kind: 'device' })
    expect(localBoard.projectOverviews?.[0]?.vcsKind).toBe('git-local')
    expect(renderLayer2LiveStateBoard({ board: localBoard, pendingProposals: [], crons: [] })).toContain('纯本地Git')

    // 2) 运行期添加 GitHub remote 并绑定 SCM：失效 VCS 缓存后状态板立即刷新，既有 git-local 任务自动升级并唤醒 monitor
    hasRemote = true
    scmBound = true
    bridge.invalidateProjectVcsCache(proj)
    const remoteBoard = await bridge.buildStateBoard({ kind: 'device' })
    expect(remoteBoard.projectOverviews?.[0]).toMatchObject({
      vcsKind: 'git-remote',
      remoteProvider: 'github',
      remoteRepo: 'org/switch',
      scmBound: true,
    })
    const v1Projected = projectHostAgentStateBoardWithoutV2(remoteBoard)
    expect('vcsKind' in (v1Projected.projectOverviews?.[0] ?? {})).toBe(false)
    expect('scmBound' in (v1Projected.projectOverviews?.[0] ?? {})).toBe(false)

    expect(remoteBoard.activeTasks[0]?.vcsKind).toBe('git-remote')
    expect(remoteBoard.activeTasks[0]?.autoMergeLocal).toBeUndefined()
    const rendered = renderLayer2LiveStateBoard({ board: remoteBoard, pendingProposals: [], crons: [] })
    expect(rendered).toContain('Git远端(github:org/switch, PR/CI自动合并可用)')

    await new Promise(resolve => setTimeout(resolve, 30))
    const upgradedMeta = await readChatMeta(root, 't-local-old')
    expect(upgradedMeta?.workspace?.vcsKind).toBe('git-remote')
    expect(upgradedMeta?.workspace?.autoMergeLocal).toBeUndefined()
    expect(triggeredRepos).toContain(proj)

    // 3) 即使 Host Agent 误传 autoMergeLocal=true，对已切换 GitHub 的项目也自动忽略并返回 PR 交付模式
    const created = await bridge.createTask({
      projectPath: proj,
      title: 'New feature',
      prompt: 'do work',
      autoMergeLocal: true,
      autoMergeLocalStrategy: 'ff-only',
    })
    expect(created).toMatchObject({
      chatId: 't-new-remote',
      vcsKind: 'git-remote',
      deliveryMode: 'pr',
      scmBound: true,
      remoteRepo: 'org/switch',
    })
    const createCall = dispatchedBodies.find(c => c.op === 'task.create')
    expect(createCall?.body.autoMergeLocal).toBeUndefined()

    // 4) 后台事件 Turn 尝试本地自动合并被拒绝
    const mergeDenied = await bridge.mergeTaskLocal({
      chatId: 't-local-old',
      scope: { kind: 'device' },
      origin: 'event',
    })
    expect(mergeDenied).toMatchObject({ merged: false, reason: 'policy_denied' })
  })
})
