import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  hostAgentRemoteTaskDetailBodySchema,
  type BrokerFeature,
  type DeviceSummary,
} from '@starhive/protocol'

import { appendChatEvents, ensureChatDir, writeChatMeta } from '../chat/log.js'
import type { GitManager } from '../git/runner.js'
import { HostTaskBridge } from './taskBridge.js'
import { TaskConfirmationStore } from './confirmationStore.js'
import { HostOwnerGuard } from './ownerGuard.js'
import { HostRemoteCluster, type HostRemotePeerPool } from './remoteCluster.js'
import { HostRemoteRpcHandler } from './remoteRpcHandler.js'
import { renderLayer2LiveStateBoard } from './stateProjection.js'
import { DEVICE_HOST_SCOPE } from './storeHelpers.js'
import { TaskTriggerEngine, type TaskTriggerWakeEvent } from './triggerEngine.js'
import { buildSnapshotFromDetail, detectReconciledEvent } from './triggerHelpers.js'
import { TaskTriggerStore } from './triggerStore.js'
import { notifyTriggerArchived } from './triggerWiring.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('TaskTrigger context, archived signal and delayed projection regressions', () => {
  it('getTaskDetail returns branch, baseRef, changedFiles and lastSeq for trigger snapshots & reconciliation', async () => {
    const brokerRoot = makeTempDir('starhive-detail-reg-')
    const projectPath = '/repo/starhive'
    const chatId = 'task-detail-1'
    const nowIso = '2026-12-14T11:00:00.000Z'

    await ensureChatDir(brokerRoot, chatId)
    await writeChatMeta(brokerRoot, {
      chatId,
      engine: 'agy',
      cwd: '/tmp/wt-1',
      mode: 'default',
      kind: 'task',
      title: '协议层改动',
      projectPath,
      worktree: {
        path: '/tmp/wt-1',
        branch: 'task/proto-v1',
        baseBranch: 'master',
        managed: true,
      },
      createdAt: nowIso,
      updatedAt: nowIso,
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })
    await appendChatEvents(brokerRoot, chatId, [
      { seq: 1, event: { type: 'turn_state', state: 'running' } },
      {
        seq: 2,
        event: {
          type: 'message',
          message: { id: 'm1', role: 'assistant', text: '协议层单测已通过', at: nowIso },
        },
      },
      { seq: 3, event: { type: 'turn_state', state: 'idle' } },
    ])

    const diffBranch = vi.fn(async () => ({
      baseRef: 'master',
      mergeBase: 'abc1234',
      files: [
        { path: 'packages/protocol/src/mission.ts', status: 'modified', additions: 10, deletions: 2 },
        { path: 'packages/protocol/src/mission.test.ts', status: 'modified', additions: 20, deletions: 0 },
      ],
      totalAdditions: 30,
      totalDeletions: 2,
    }))

    const bridge = new HostTaskBridge({
      brokerRoot,
      getChat: () => null,
      getGit: () => ({ diffBranch }) as unknown as GitManager,
      listManagedProjects: () => [projectPath],
      confirmations: new TaskConfirmationStore(join(brokerRoot, 'confirmations')),
      countEnabledCrons: () => 0,
    })

    const detail = await bridge.getTaskDetail(chatId, DEVICE_HOST_SCOPE)
    expect(detail.branch).toBe('task/proto-v1')
    expect(detail.baseRef).toBe('master')
    expect(detail.lastSeq).toBe(3)
    expect(detail.changedFiles).toEqual([
      'packages/protocol/src/mission.ts',
      'packages/protocol/src/mission.test.ts',
    ])

    // 验证下游快照与对账可正确消费上述字段
    const snap = buildSnapshotFromDetail({ chatId }, 'completed', detail)
    expect(snap.branch).toBe('task/proto-v1')
    expect(snap.baseRef).toBe('master')
    expect(snap.changedFiles).toEqual([
      'packages/protocol/src/mission.ts',
      'packages/protocol/src/mission.test.ts',
    ])
    expect(
      detectReconciledEvent(['completed'], detail, { lastSeq: 1, turnState: 'idle', capturedAt: nowIso }),
    ).toBe('completed')
  })

  it('notifyTriggerArchived fires archived triggers and active filter/state board preserves delayed triggers', async () => {
    const dir = makeTempDir('starhive-trg-reg-')
    const store = new TaskTriggerStore(dir)
    const wakeEvents: TaskTriggerWakeEvent[] = []
    let nowMs = Date.parse('2026-12-14T12:00:00.000Z')

    const engine = new TaskTriggerEngine({
      store,
      getTaskDetail: async chatId => ({ chatId, title: `Task ${chatId}`, archived: true }),
      executeDirectAction: async () => ({ summary: 'ok' }),
      publishWakeEvent: ev => wakeEvents.push(ev),
      now: () => new Date(nowMs),
    })

    // 1) archived 触发器经 notifyTriggerArchived 立即命中
    const { trigger: archTrg } = await engine.upsertTrigger(
      {
        name: '监听任务归档',
        when: { kind: 'task_event', target: { chatId: 't-arch-1' }, on: ['archived'] },
        then: { kind: 'wake_bot', instruction: '已归档 {{source.chatId}}', includeSourceContext: false, severity: 'low' },
      },
      { origin: 'user' },
    )
    notifyTriggerArchived(engine, 't-arch-1')
    await vi.waitFor(() => {
      expect(store.get(archTrg.id)?.status).toBe('fired')
    })
    expect(wakeEvents).toHaveLength(1)
    expect(wakeEvents[0]?.instruction).toContain('t-arch-1')

    // 2) delayed 状态在 list({ status: 'active' }) 与状态板投影中不丢失
    const { trigger: delayTrg } = await engine.upsertTrigger(
      {
        name: '延迟 60 秒推进',
        when: { kind: 'task_event', target: { chatId: 't-delay-1' }, on: ['completed'], afterDelaySeconds: 60 },
        then: { kind: 'wake_bot', instruction: '延迟到期', includeSourceContext: false, severity: 'medium' },
      },
      { origin: 'user' },
    )
    await engine.onTaskSignal({ chatId: 't-delay-1', event: 'completed' })
    const delayed = store.get(delayTrg.id)
    expect(delayed?.status).toBe('delayed')
    expect(delayed?.delayedUntil).toBeDefined()

    const activeList = store.list({ status: 'active', limit: 10 })
    expect(activeList.map(t => t.id)).toContain(delayTrg.id)

    const boardText = renderLayer2LiveStateBoard({
      board: {
        generatedAt: new Date(nowMs).toISOString(),
        scope: DEVICE_HOST_SCOPE,
        activeTasks: [],
        pendingDecisions: [],
        pendingTaskConfirmations: [],
        enabledCronsCount: 0,
      },
      crons: [],
      pendingTriggers: activeList,
    })
    expect(boardText).toContain('延迟 60 秒推进')
    expect(boardText).toContain(`delayed@${delayed!.delayedUntil}`)
  })

  it('preserves real head & tail on trigger.fired for 5,000+ char replies and supports empty/draft fallback + remote taskDetail slicing', async () => {
    const brokerRoot = makeTempDir('starhive-detail-slice-')
    const projectPath = '/repo/starhive'
    const nowIso = '2026-12-15T10:00:00.000Z'

    const seedTask = async (chatId: string, events: Parameters<typeof appendChatEvents>[2]) => {
      await ensureChatDir(brokerRoot, chatId)
      await writeChatMeta(brokerRoot, {
        chatId,
        engine: 'agy',
        cwd: projectPath,
        mode: 'default',
        kind: 'task',
        title: `Task ${chatId}`,
        projectPath,
        createdAt: nowIso,
        updatedAt: nowIso,
        configRev: 0,
        baseSeq: 0,
        hostInstances: [],
        pendingNativeConfirms: [],
      })
      await appendChatEvents(brokerRoot, chatId, events)
    }

    const longReply = `REAL_OPENING_SECTION_${'中'.repeat(5_500)}_REAL_CLOSING_VERDICT`
    await seedTask('task-long-5k', [
      { seq: 1, event: { type: 'turn_state', state: 'running' } },
      { seq: 2, event: { type: 'message', message: { id: 'm1', role: 'assistant', text: longReply, at: nowIso } } },
      { seq: 3, event: { type: 'message', message: { id: 'm2', role: 'assistant', text: '   ', at: nowIso } } },
      { seq: 4, event: { type: 'turn_state', state: 'idle' } },
    ])
    await seedTask('task-running-draft', [
      { seq: 1, event: { type: 'turn_state', state: 'running' } },
      { seq: 2, event: { type: 'text_delta', text: 'DRAFT_STREAM_PROGRESS' } },
    ])

    const bridge = new HostTaskBridge({
      brokerRoot,
      getChat: () => null,
      listManagedProjects: () => [projectPath],
      confirmations: new TaskConfirmationStore(join(brokerRoot, 'confirmations')),
      countEnabledCrons: () => 0,
    })

    // 1) 空白尾消息回退 + 5,500 字 <= 6,000 完整返回；运行态读取 draftText
    const fullDetail = await bridge.getTaskDetail('task-long-5k', DEVICE_HOST_SCOPE)
    expect(fullDetail.lastAssistantText).toBe(longReply)
    expect((fullDetail.lastAssistantTextMeta as { truncated: boolean }).truncated).toBe(false)

    const runningDetail = await bridge.getTaskDetail('task-running-draft', DEVICE_HOST_SCOPE)
    expect(runningDetail.lastAssistantText).toBe('DRAFT_STREAM_PROGRESS')

    // 2) trigger.fired 5,000+ 字回归：唤醒上下文同时包含真实开头与收尾，无中间悬空切片
    const wakeEvents: TaskTriggerWakeEvent[] = []
    const triggerEngine = new TaskTriggerEngine({
      store: new TaskTriggerStore(join(brokerRoot, 'triggers')),
      getTaskDetail: chatId => bridge.getTaskDetail(chatId, DEVICE_HOST_SCOPE),
      executeDirectAction: async () => ({ summary: 'ok' }),
      publishWakeEvent: ev => wakeEvents.push(ev),
    })
    await triggerEngine.upsertTrigger(
      {
        name: '长回复完成触发',
        when: { kind: 'task_event', target: { chatId: 'task-long-5k' }, on: ['completed'] },
        then: { kind: 'wake_bot', instruction: '请复核结果', includeSourceContext: true, severity: 'medium' },
      },
      { origin: 'user' },
    )
    await triggerEngine.onTaskSignal({ chatId: 'task-long-5k', event: 'completed' })
    await vi.waitFor(() => expect(wakeEvents).toHaveLength(1))
    expect(wakeEvents[0]!.instruction).toContain('REAL_OPENING_SECTION_')
    expect(wakeEvents[0]!.instruction).toContain('_REAL_CLOSING_VERDICT')

    // 3) 跨节点 hostAgent.remote.taskDetail 协议契约与缺省兼容 + 切片透传
    expect(hostAgentRemoteTaskDetailBodySchema.safeParse({ chatId: 'task-long-5k' }).success).toBe(true)
    expect(
      hostAgentRemoteTaskDetailBodySchema.safeParse({ chatId: 'task-long-5k', textOffset: 100, textMaxChars: 11_000 })
        .success,
    ).toBe(true)
    expect(
      hostAgentRemoteTaskDetailBodySchema.safeParse({ chatId: 'task-long-5k', textMaxChars: 11_001 }).success,
    ).toBe(false)

    const rpcHandler = new HostRemoteRpcHandler({
      brokerRoot,
      selfDeviceId: 'dev-remote',
      hostname: 'remote-box',
      taskBridge: bridge,
      confirmations: new TaskConfirmationStore(join(brokerRoot, 'confirmations-rem')),
      ownerGuard: new HostOwnerGuard({ selfDeviceId: 'dev-remote' }),
      listManagedProjects: () => [projectPath],
    })

    const sentBodies: unknown[] = []
    const remoteSummary: DeviceSummary = {
      deviceId: 'dev-remote',
      hostname: 'remote-box',
      os: 'linux',
      arch: 'x64',
      version: '1.0.0',
      status: 'online',
      lastSeenAt: nowIso,
    }
    const pool: HostRemotePeerPool = {
      listSummaries: () => [remoteSummary],
      getSummary: id => (id === 'dev-remote' ? remoteSummary : undefined),
      isOnline: id => id === 'dev-remote',
      hasFeature: (_id: string, f: BrokerFeature) => f === 'hostAgent.remote.v1',
      ensureConnected: async () => true,
      request: async (_deviceId, op, body) => {
        sentBodies.push(body)
        return rpcHandler.dispatch(op, body as Record<string, unknown>, {
          peer: { deviceId: 'dev-local', role: 'root' },
        }) as never
      },
    }
    const cluster = new HostRemoteCluster({
      selfDeviceId: 'dev-local',
      getSelfHostname: () => 'local-box',
      listLocalManagedProjects: () => [projectPath],
      getLocalDeviceBoard: async () => bridge.buildStateBoard(DEVICE_HOST_SCOPE),
      getPeerPool: () => pool,
    })

    // 缺省调用不附带 textOffset / textMaxChars，保持旧节点兼容
    const defaultRemote = await cluster.getRemoteTaskDetail('dev-remote', 'task-long-5k')
    expect(sentBodies[0]).toEqual({ chatId: 'task-long-5k' })
    expect(defaultRemote.lastAssistantText).toBe(longReply)

    // 显式切片调用自动 clamp 并透传至远端 HostTaskBridge
    const slicedRemote = await cluster.getRemoteTaskDetail('dev-remote', 'task-long-5k', {
      textOffset: 0,
      textMaxChars: 20_000,
    })
    expect(sentBodies[1]).toEqual({ chatId: 'task-long-5k', textOffset: 0, textMaxChars: 11_000 })
    expect(slicedRemote.lastAssistantText).toBe(longReply)

    const partialRemote = await cluster.getRemoteTaskDetail('dev-remote', 'task-long-5k', {
      textOffset: 0,
      textMaxChars: 21,
    })
    expect(partialRemote.lastAssistantText).toBe('REAL_OPENING_SECTION_')
    expect((partialRemote.lastAssistantTextMeta as { truncated: boolean; nextOffset?: number }).nextOffset).toBe(21)

    // 4) 续页（textOffset > 0）本地与远端均返回轻量载荷，且 lastAssistantTextMeta 位于 lastAssistantText 之前，满 11k 切片不触发 16k 截断
    const localCont = await bridge.getTaskDetail('task-long-5k', DEVICE_HOST_SCOPE, {
      textOffset: 21,
      textMaxChars: 11_000,
    })
    expect(Object.keys(localCont)).toEqual([
      'chatId',
      'title',
      'turnState',
      'lastAssistantTextMeta',
      'lastAssistantText',
    ])
    expect(localCont.plan).toBeUndefined()
    expect(localCont.changedFiles).toBeUndefined()
    expect(localCont.remoteStatus).toBeUndefined()
    expect(JSON.stringify(localCont, null, 2).length).toBeLessThanOrEqual(16_000)

    const remoteCont = await cluster.getRemoteTaskDetail('dev-remote', 'task-long-5k', {
      textOffset: 21,
      textMaxChars: 100,
    })
    expect(Object.keys(remoteCont)).toEqual([
      'chatId',
      'title',
      'turnState',
      'lastAssistantTextMeta',
      'lastAssistantText',
      'deviceId',
      'deviceHostname',
      'isRemote',
    ])
    expect(remoteCont.plan).toBeUndefined()
    expect(remoteCont.changedFiles).toBeUndefined()
    expect(
      (remoteCont.lastAssistantTextMeta as { remainingChars?: number; nextParallelOffsets?: number[] })
        .nextParallelOffsets,
    ).toEqual([121, 221, 321, 421])
  })
})
