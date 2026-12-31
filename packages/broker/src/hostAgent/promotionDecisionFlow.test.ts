import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BrokerEvtBody } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { appendChatEvent, loadChatState, writeChatMeta, type ChatMeta } from '../chat/log.js'
import { TaskConfirmationStore } from './confirmationStore.js'
import { syncSubtaskEventToHosts } from './decisionSync.js'
import {
  translateRemoteChatControlEvent,
  type TrackedRemoteTask,
} from './remoteTrackerHelpers.js'
import { TaskBridgeEventTranslator } from './taskBridgeEvents.js'
import { collectTaskPendingDecisions } from './taskBridgeHelpers.js'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function makePlanMeta(chatId: string, projectPath: string): ChatMeta {
  return {
    chatId,
    engine: 'agy',
    cwd: projectPath,
    projectPath,
    mode: 'plan',
    kind: 'task',
    taskIntent: 'plan',
    title: '控制面排查方案',
    workspace: { mode: 'inplace', rootPath: projectPath, vcsKind: 'git-remote', readonly: true },
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    configRev: 1,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
  }
}

describe('promotion decision control-plane end-to-end flow', () => {
  it('projects promotion into pendingDecisions, wakes once on decision_needed, suppresses same-turn idle, and resolves + clears plan_approval', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-promo-flow-'))
    tempDirs.push(root)
    const projectPath = join(root, 'repo')
    const chatId = 'planpromo001'
    const meta = makePlanMeta(chatId, projectPath)
    await writeChatMeta(root, meta)

    const promoReq = {
      type: 'workspace_promotion_req' as const,
      requestId: 'prom_deadbeef01',
      targetMode: 'worktree' as const,
      reason: '方案已定稿，申请切隔离 Worktree 实施',
      baseRef: 'master',
      branch: 'fix/promo-flow',
      suggestedMessage: '按方案实施并跑通验证',
      requestedAt: '2026-12-31T00:01:00.000Z',
    }
    await appendChatEvent(root, chatId, 1, promoReq)

    // 1. 投影至 pendingDecisions (kind='promotion') 与 blockedKind='promotion'
    const loaded = await loadChatState(root, meta)
    const collected = collectTaskPendingDecisions(meta, projectPath, loaded.state)
    expect(collected.blockedKind).toBe('promotion')
    expect(collected.taskDecisions).toHaveLength(1)
    expect(collected.taskDecisions[0]).toMatchObject({
      chatId,
      kind: 'promotion',
      requestId: 'prom_deadbeef01',
      promotionTargetMode: 'worktree',
      promotionBaseRef: 'master',
      promotionBranch: 'fix/promo-flow',
    })

    // 2. 决策 2A：workspace_promotion_req 触发 task.decision_needed，同轮 turn_state: idle 被抑制
    const translator = new TaskBridgeEventTranslator({
      brokerRoot: root,
      now: () => new Date('2026-12-31T00:02:00.000Z'),
    })
    const wakeEv = await translator.translateChatEvent({
      chatId,
      seq: 1,
      event: promoReq,
    })
    expect(wakeEv?.source).toBe('task.decision_needed')
    expect(wakeEv?.requestId).toBe('prom_deadbeef01')

    const idleEv = { type: 'turn_state' as const, state: 'idle' as const, turnId: 't1' }
    await appendChatEvent(root, chatId, 2, idleEv)
    const suppressedIdle = await translator.translateChatEvent({
      chatId,
      seq: 2,
      event: idleEv,
    })
    expect(suppressedIdle).toBeNull()

    // 3. 决策 1A + 3A：workspace_promotion_res 写入 task.decision_resolved、清理旧 plan_approval，并恢复后续轮次 task.completed
    const confirmations = new TaskConfirmationStore(join(root, 'confirmations'))
    confirmations.upsertPending(
      {
        taskRef: { chatId, title: meta.title!, projectPath },
        category: 'plan_approval',
        summary: '待审旧方案',
      },
      '2026-12-31T00:00:30.000Z',
    )
    const resolutions: Array<{ requestId?: string; summary: string }> = []
    const promoRes = {
      type: 'workspace_promotion_res' as const,
      requestId: 'prom_deadbeef01',
      action: 'reject' as const,
      note: '先补充回滚策略',
      by: 'user' as const,
      respondedAt: '2026-12-31T00:03:00.000Z',
    }
    await appendChatEvent(root, chatId, 3, promoRes)
    const resBody: BrokerEvtBody<'chat.event'> = { chatId, seq: 3, event: promoRes }
    expect(await translator.translateChatEvent(resBody)).toBeNull()

    const broadcastState = vi.fn(async () => undefined)
    await syncSubtaskEventToHosts(root, resBody, {
      isManagedProject: () => true,
      resolveConfirmation: id => {
        confirmations.resolve(id, '2026-12-31T00:03:00.000Z')
      },
      recordResolution: info => resolutions.push(info),
      broadcastState,
    })
    expect(resolutions).toHaveLength(1)
    expect(resolutions[0]?.requestId).toBe('prom_deadbeef01')
    expect(resolutions[0]?.summary).toContain('驳回修改')
    expect(confirmations.getByChatId(chatId)?.state).toBe('resolved')
    expect(broadcastState).toHaveBeenCalledTimes(1)

    // 下一轮完成恢复正常 task.completed
    const nextIdle = { type: 'turn_state' as const, state: 'idle' as const, turnId: 't2' }
    await appendChatEvent(root, chatId, 4, nextIdle)
    const completedEv = await translator.translateChatEvent({
      chatId,
      seq: 4,
      event: nextIdle,
    })
    expect(completedEv?.source).toBe('task.completed')
  })

  it('syncSubtaskEventToHosts resolves decision and clears plan_approval on workspace_promoted, and remoteTracker tracks promotion decisions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-promo-remote-'))
    tempDirs.push(root)
    const projectPath = join(root, 'repo')
    const chatId = 'planpromo002'
    const meta = makePlanMeta(chatId, projectPath)
    await writeChatMeta(root, meta)

    const confirmations = new TaskConfirmationStore(join(root, 'confirmations'))
    confirmations.upsertPending(
      {
        taskRef: { chatId, title: meta.title!, projectPath },
        category: 'plan_approval',
        summary: '待审批方案',
      },
      '2026-12-31T00:00:30.000Z',
    )
    const resolutions: Array<{ requestId?: string; summary: string }> = []
    const promotedEv = {
      type: 'workspace_promoted' as const,
      requestId: 'prom_abc999',
      fromMode: 'inplace' as const,
      toMode: 'worktree' as const,
      previousIntent: 'plan' as const,
      taskIntent: 'execute' as const,
      cwd: join(root, 'wt'),
      branch: 'fix/wt-branch',
      baseBranch: 'master',
      deliveryMode: 'pr' as const,
      promotedAt: '2026-12-31T00:05:00.000Z',
    }
    await syncSubtaskEventToHosts(
      root,
      { chatId, seq: 5, event: promotedEv },
      {
        isManagedProject: () => true,
        resolveConfirmation: id => {
          confirmations.resolve(id, '2026-12-31T00:05:00.000Z')
        },
        recordResolution: info => resolutions.push(info),
        broadcastState: async () => undefined,
      },
    )
    expect(resolutions[0]?.requestId).toBe('prom_abc999')
    expect(resolutions[0]?.summary).toContain('工作区晋升已确认')
    expect(confirmations.getByChatId(chatId)?.state).toBe('resolved')

    // 远端追踪器同步覆盖 promotion 请求/同轮 idle 抑制/晋升清理
    const entry: TrackedRemoteTask = {
      deviceId: 'dev-rem',
      deviceHostname: 'remote-box',
      chatId,
      projectPath,
      title: '远端方案',
      relation: 'owner',
      createdAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:00.000Z',
    }
    const remReq = translateRemoteChatControlEvent(
      'dev-rem',
      'remote-box',
      entry,
      {
        chatId,
        seq: 10,
        event: {
          type: 'workspace_promotion_req',
          requestId: 'prom_rem1',
          targetMode: 'worktree',
          reason: '远端申请晋升',
          requestedAt: '2026-12-31T00:06:00.000Z',
        },
      },
      '2026-12-31T00:06:00.000Z',
    )
    expect(remReq.event?.source).toBe('task.decision_needed')
    expect(entry.reportedDecisionKeys).toEqual(['promotion:prom_rem1'])

    const remIdleSuppressed = translateRemoteChatControlEvent(
      'dev-rem',
      'remote-box',
      entry,
      { chatId, seq: 11, event: { type: 'turn_state', state: 'idle' } },
      '2026-12-31T00:06:05.000Z',
    )
    expect(remIdleSuppressed.event).toBeUndefined()

    const remPromoted = translateRemoteChatControlEvent(
      'dev-rem',
      'remote-box',
      entry,
      { chatId, seq: 12, event: promotedEv },
      '2026-12-31T00:07:00.000Z',
    )
    expect(remPromoted.invalidateOwnerBoard).toBe(true)
    expect(entry.reportedDecisionKeys).toBeUndefined()
  })
})
