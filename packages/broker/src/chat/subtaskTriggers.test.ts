import { mkdtempSync, rmSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { TaskTriggerEngine } from '../hostAgent/triggerEngine.js'
import { TaskTriggerStore } from '../hostAgent/triggerStore.js'
import { ensureChatDir, patchChatMeta, readChatMeta, writeChatMeta } from './log.js'
import { createChatManager } from './manager.js'
import { createSubtaskIpcServer, type SubtaskTriggerBackend } from './subtaskIpc.js'
import {
  cleanupChatTriggersOnClose,
  cleanupSelfWakeupsOnUserActivity,
} from './subtaskTriggers.js'
import { callSubtaskIpc } from './taskMcpServer.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('P0/P1 Subtask 自动唤醒、受信任自愈通道与受控自唤醒原语', () => {
  it('公共 chat.send 拦截只读 Subtask，进程内 sendSystemPrompt 可直驱 Autopilot 自愈且拦截已关闭/归档会话', async () => {
    const root = makeTempDir('starhive-sys-prompt-')
    const cwd = join(root, 'repo')
    await mkdir(cwd, { recursive: true })
    const childId = 'subtask00001'
    await ensureChatDir(root, childId)
    await writeChatMeta(root, {
      chatId: childId,
      engine: 'claude',
      cwd,
      mode: 'default',
      title: '托管修复子任务',
      kind: 'task',
      projectPath: cwd,
      parentTask: {
        linkId: 'sub_1',
        parent: { nodeId: 'node-a', chatId: 'parent000001', projectPath: cwd },
        ancestors: [],
        depth: 1,
        relation: 'subtask',
        goal: '修复冲突',
        idempotencyKey: 'k1',
        createdAt: '2026-12-10T00:00:00.000Z',
      },
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    const chat = createChatManager({
      root,
      home: root,
      runtimeProvider: {
        resolve: async () => ({
          unavailable: { reason: 'not-installed', message: 'stub' },
        }),
      },
      launcher: {
        ensure: async () => undefined,
        stop: async () => undefined,
        isAlive: async () => false,
      },
      sink: { sendEvent: () => true },
      hostConnectTimeoutMs: 50,
    })

    try {
      // 1) 公共 chat.send 必须被 SUBTASK_READ_ONLY 拦截（甚至在连 host 前即拒绝）
      await expect(
        chat.dispatch('chat.send', {
          chatId: childId,
          clientMessageId: 'user-msg-1',
          input: { kind: 'prompt', text: '外部绕过尝试' },
          clientProto: 3,
        }),
      ).rejects.toThrow(/严格只读托管任务/)

      // 2) sendSystemPrompt 绕过 SUBTASK_READ_ONLY（会推进到 ensureHost 而非报 SUBTASK_READ_ONLY）
      await expect(
        chat.sendSystemPrompt!({
          chatId: childId,
          clientMessageId: 'autopilot-1',
          text: '[Starhive 自动托管 · 代码冲突] 请解冲突',
        }),
      ).rejects.not.toThrow(/严格只读托管任务/)

      // 3) 已关闭或已归档的 Subtask，sendSystemPrompt 仍必须拒绝
      await patchChatMeta(root, childId, { closedAt: '2026-12-10T01:00:00.000Z' })
      await expect(
        chat.sendSystemPrompt!({
          chatId: childId,
          clientMessageId: 'autopilot-2',
          text: 'test',
        }),
      ).rejects.toThrow(/已关闭/)

      await patchChatMeta(root, childId, { archived: true })
      await expect(
        chat.sendSystemPrompt!({
          chatId: childId,
          clientMessageId: 'autopilot-3',
          text: 'test',
        }),
      ).rejects.toThrow(/已归档/)
    } finally {
      await chat.stop()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('create_subtask 自动挂载双槽位事件唤醒，send_to_subtask 重武装异常监听器，pr_merged/archive 自动收口', async () => {
    const root = makeTempDir('starhive-subtask-loop-')
    const parentId = 'parent000001'
    const childId = 'child0000001'
    await ensureChatDir(root, parentId)
    await writeChatMeta(root, {
      chatId: parentId,
      engine: 'claude',
      cwd: '/repo/parent',
      projectPath: '/repo/parent',
      mode: 'default',
      title: '诊断父任务',
      kind: 'task',
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    const sentToParent: Array<{ chatId: string; text: string }> = []
    const trackedRemote: string[] = []
    const store = new TaskTriggerStore(join(root, 'triggers'))
    const engine = new TaskTriggerEngine({
      store,
      getTaskDetail: async () => ({
        title: '修复 PR#190',
        branch: 'task/fix-190',
        remoteStatus: { pr: { number: 190, state: 'open', url: 'https://example/190' }, ci: { state: 'passed' } },
        delivery: { phase: 'paused', pausedReason: '合并冲突达到 3 轮上限', conflictRounds: 3 },
        lastAssistantText: '需要人工决策冲突块',
      }),
      executeDirectAction: async (action, text) => {
        if (action.kind === 'send_to_task') sentToParent.push({ chatId: action.target.chatId, text })
        return { affectedChatId: action.kind === 'send_to_task' ? action.target.chatId : undefined, summary: 'ok' }
      },
      publishWakeEvent: () => undefined,
    })

    const triggerBackend: SubtaskTriggerBackend = {
      upsertTrigger: (input, ctx) => engine.upsertTrigger(input, ctx),
      listTriggers: filter => store.list(filter),
      countRuns: filter => store.countRuns(filter),
      cancelTriggers: input => engine.cancelTriggers(input),
      trackRemoteTask: input => trackedRemote.push(`+${input.deviceId}:${input.chatId}`),
      untrackRemoteTask: (d, c) => trackedRemote.push(`-${d}:${c}`),
    }

    const ipc = createSubtaskIpcServer({
      root,
      local: {
        dispatch: async op => {
          if (op === 'subtask.create') {
            return { linkId: 'sub_fixed00001', chatId: childId, title: '修复 PR#190', reused: false }
          }
          if (op === 'subtask.dispatch') return { delivered: true, queued: false }
          if (op === 'subtask.archive') return { archived: true, reason: 'merged' }
          return {}
        },
        attachSubtaskLink: async (pId, link) => {
          const prev = await readChatMeta(root, pId)
          await patchChatMeta(root, pId, { subtasks: [...(prev?.subtasks ?? []), link] })
        },
      },
      transport: {
        selfNodeId: 'node-local',
        listClusterProjects: async () => [],
        callNode: async (_n, op) => {
          if (op === 'subtask.create') {
            return { linkId: 'sub_remote0001', chatId: 'remchild0001', title: '远端修复', reused: false }
          }
          if (op === 'subtask.archive') return { archived: true, reason: 'merged' }
          return {}
        },
      },
      getTriggers: () => triggerBackend,
      socketPath: join(root, 'subtask-ipc.sock'),
    })
    await ipc.start()
    const token = ipc.issueToken(parentId)

    try {
      // 1) 创建本地 Subtask 自动挂载 Terminal + Alert 双触发器
      const created = (await callSubtaskIpc(ipc.socketPath, token, 'create_subtask', {
        projectPath: '/repo/target',
        title: '修复 PR#190',
        prompt: 'fix bug and open PR',
      })) as { linkId: string; notifyTriggers: { triggerIds: string[]; terminalEvents: string[]; alertEvents: string[] } }
      expect(created.notifyTriggers.triggerIds).toHaveLength(2)
      expect(created.notifyTriggers.terminalEvents).toEqual(['pr_merged', 'archived'])
      expect(created.notifyTriggers.alertEvents).toEqual([
        'delivery_paused',
        'ci_failed',
        'error',
        'decision_needed',
      ])

      // 2) Subtask 触发 delivery_paused -> 自动唤醒父任务并注入结构化上下文
      await engine.onTaskSignal({ chatId: childId, event: 'delivery_paused' })
      expect(sentToParent).toHaveLength(1)
      expect(sentToParent[0]?.chatId).toBe(parentId)
      expect(sentToParent[0]?.text).toContain('[Starhive Subtask 生命周期通知 · 需介入/关注]')
      expect(sentToParent[0]?.text).toContain('合并冲突达到 3 轮上限')

      // 3) 父任务调 send_to_subtask 纠偏 -> 自动重武装 Alert 触发器
      await callSubtaskIpc(ipc.socketPath, token, 'send_to_subtask', {
        linkId: created.linkId,
        instruction: '请保留新接口并重新 push',
      })
      const pendingAlertsAfterRearm = store
        .list({ ownerChatId: parentId, subtaskLinkId: created.linkId, category: 'subtask_alert' })
        .filter(t => t.status === 'pending')
      expect(pendingAlertsAfterRearm).toHaveLength(1)

      // 4) Subtask PR 合并 -> 命中 Terminal 唤醒父任务，并自动取消剩余 Alert 触发器
      await engine.onTaskSignal({ chatId: childId, event: 'pr_merged' })
      expect(sentToParent).toHaveLength(2)
      expect(sentToParent[1]?.text).toContain('[Starhive Subtask 生命周期通知 · 终态]')
      expect(
        store
          .list({ ownerChatId: parentId, subtaskLinkId: created.linkId, category: 'subtask_alert' })
          .every(t => t.status !== 'pending'),
      ).toBe(true)

      // 5) 跨节点 Subtask 创建与归档联动 remoteTracker 追踪/取消追踪
      const remoteCreated = (await callSubtaskIpc(ipc.socketPath, token, 'create_subtask', {
        nodeId: 'node-remote',
        projectPath: '/repo/remote',
        title: '远端修复',
        prompt: 'fix remote',
      })) as { linkId: string }
      expect(trackedRemote).toContain('+node-remote:remchild0001')
      await callSubtaskIpc(ipc.socketPath, token, 'archive_subtask', { linkId: remoteCreated.linkId })
      expect(trackedRemote).toContain('-node-remote:remchild0001')
    } finally {
      await ipc.stop()
    }
  })

  it('受控自唤醒（timer 30s~24h & node_version）强制权限锁定、预算上限与自动清理', async () => {
    const root = makeTempDir('starhive-self-wakeup-')
    const parentId = 'parent000002'
    const childId = 'subtask00002'
    await ensureChatDir(root, parentId)
    await ensureChatDir(root, childId)
    await writeChatMeta(root, {
      chatId: parentId,
      engine: 'claude',
      cwd: '/repo/parent',
      mode: 'default',
      title: '验证父任务',
      kind: 'task',
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })
    await writeChatMeta(root, {
      chatId: childId,
      engine: 'claude',
      cwd: '/repo/child',
      mode: 'default',
      title: '只读子任务',
      kind: 'task',
      parentTask: {
        linkId: 'sub_x',
        parent: { nodeId: 'node-local', chatId: parentId, projectPath: '/repo/parent' },
        ancestors: [],
        depth: 1,
        relation: 'subtask',
        goal: 'g',
        idempotencyKey: 'k',
        createdAt: '2026-12-10T00:00:00.000Z',
      },
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    let nowMs = Date.parse('2026-12-10T12:00:00.000Z')
    let curVersion = '0.50.0'
    const woken: Array<{ chatId: string; text: string }> = []
    const store = new TaskTriggerStore(join(root, 'triggers'))
    const engine = new TaskTriggerEngine({
      store,
      now: () => new Date(nowMs),
      getNodeVersion: () => curVersion,
      getTaskDetail: async () => ({}),
      executeDirectAction: async (action, text) => {
        if (action.kind === 'send_to_task') woken.push({ chatId: action.target.chatId, text })
        return { affectedChatId: action.kind === 'send_to_task' ? action.target.chatId : undefined, summary: 'ok' }
      },
      publishWakeEvent: () => undefined,
    })
    const triggerBackend: SubtaskTriggerBackend = {
      upsertTrigger: (input, ctx) => engine.upsertTrigger(input, ctx),
      listTriggers: filter => store.list(filter),
      countRuns: filter => store.countRuns(filter),
      cancelTriggers: input => engine.cancelTriggers(input),
      getNodeVersion: () => curVersion,
    }

    const ipc = createSubtaskIpcServer({
      root,
      local: { dispatch: vi.fn(), attachSubtaskLink: vi.fn() },
      transport: { selfNodeId: 'node-local', listClusterProjects: async () => [], callNode: vi.fn() },
      getTriggers: () => triggerBackend,
      socketPath: join(root, 'self-wakeup.sock'),
    })
    await ipc.start()
    const parentToken = ipc.issueToken(parentId)
    const childToken = ipc.issueToken(childId)

    try {
      // 1) Subtask 禁止调用自唤醒工具
      await expect(
        callSubtaskIpc(ipc.socketPath, childToken, 'schedule_self_wakeup', {
          delaySeconds: 60,
          reason: 'r',
          prompt: 'p',
        }),
      ).rejects.toThrow(/禁止调用自唤醒触发器/)

      // 2) delaySeconds 越界拒绝，24h (86400s) 合法
      await expect(
        callSubtaskIpc(ipc.socketPath, parentToken, 'schedule_self_wakeup', {
          delaySeconds: 10,
          reason: 'too short',
          prompt: 'p',
        }),
      ).rejects.toThrow(/30 ~ 86400/)
      await expect(
        callSubtaskIpc(ipc.socketPath, parentToken, 'schedule_self_wakeup', {
          delaySeconds: 90_000,
          reason: 'too long',
          prompt: 'p',
        }),
      ).rejects.toThrow(/30 ~ 86400/)

      // 3) 预约 timer (86400s) + node_version（并发上限 2），第 3 条被拒
      const t1 = (await callSubtaskIpc(ipc.socketPath, parentToken, 'schedule_self_wakeup', {
        mode: 'timer',
        delaySeconds: 86_400,
        reason: '24h 复查',
        prompt: '复查次日指标',
        idempotencyKey: 'daily-check',
      })) as { triggerId: string; reused: boolean }
      expect(t1.reused).toBe(false)
      // 同 idempotencyKey 幂等复用不占新配额
      const t1Dup = (await callSubtaskIpc(ipc.socketPath, parentToken, 'schedule_self_wakeup', {
        mode: 'timer',
        delaySeconds: 86_400,
        reason: '24h 复查',
        prompt: '复查次日指标',
        idempotencyKey: 'daily-check',
      })) as { triggerId: string; reused: boolean }
      expect(t1Dup.reused).toBe(true)
      expect(t1Dup.triggerId).toBe(t1.triggerId)

      const t2 = (await callSubtaskIpc(ipc.socketPath, parentToken, 'schedule_self_wakeup', {
        mode: 'node_version',
        timeoutSeconds: 3_600,
        reason: '等待发版升级',
        prompt: '核查新版本健康状态',
      })) as { triggerId: string; baselineVersion: string }
      expect(t2.baselineVersion).toBe('0.50.0')

      await expect(
        callSubtaskIpc(ipc.socketPath, parentToken, 'schedule_self_wakeup', {
          delaySeconds: 60,
          reason: 'over concurrency',
          prompt: 'p',
        }),
      ).rejects.toThrow(/上限（2）/)

      // 4) 人工介入自动清理挂起自唤醒（cancelled 后同 idempotencyKey 允许重新预约）
      const cancelledByUser = cleanupSelfWakeupsOnUserActivity(triggerBackend, parentId)
      expect(cancelledByUser.sort()).toEqual([t1.triggerId, t2.triggerId].sort())

      // 5) 累计预算上限 6 次校验 + 已终态 idempotencyKey 复用报错（不返回伪成功）
      for (let i = 0; i < 6; i += 1) {
        await callSubtaskIpc(ipc.socketPath, parentToken, 'schedule_self_wakeup', {
          delaySeconds: 60,
          reason: `第 ${i + 1} 次检查`,
          prompt: `check-${i + 1}`,
          ...(i === 0 ? { idempotencyKey: 'daily-check' } : {}),
        })
        nowMs += 65_000
        await engine.tick()
        if (i === 0) {
          await expect(
            callSubtaskIpc(ipc.socketPath, parentToken, 'schedule_self_wakeup', {
              delaySeconds: 60,
              reason: '重复使用已触发 key',
              prompt: 'should conflict',
              idempotencyKey: 'daily-check',
            }),
          ).rejects.toThrow(/已被历史自唤醒.*占用/)
        }
      }
      expect(woken).toHaveLength(6)
      expect(woken.every(w => w.chatId === parentId)).toBe(true)

      await expect(
        callSubtaskIpc(ipc.socketPath, parentToken, 'schedule_self_wakeup', {
          delaySeconds: 60,
          reason: '第 7 次超预算',
          prompt: 'should fail',
        }),
      ).rejects.toThrow(/预算已用尽/)

      // 6) 会话关闭清理无异常
      expect(cleanupChatTriggersOnClose(triggerBackend, parentId)).toEqual([])
      const listed = (await callSubtaskIpc(ipc.socketPath, parentToken, 'list_self_wakeups', {})) as {
        pending: unknown[]
        budget: { usedCount: number; remaining: number }
      }
      expect(listed.pending).toHaveLength(0)
      expect(listed.budget.usedCount).toBe(6)
      expect(listed.budget.remaining).toBe(0)
    } finally {
      await ipc.stop()
    }
  })
})
