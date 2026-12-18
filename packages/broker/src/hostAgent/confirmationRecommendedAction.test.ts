import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  hostAgentConfirmationRecommendedActionSchema,
  hostAgentTaskConfirmationSchema,
  type TaskConfirmationCategory,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { writeChatMeta } from '../chat/log.js'
import { TaskConfirmationStore } from './confirmationStore.js'
import type { HostTaskBridge } from './taskBridge.js'
import { buildScopedControlTools } from './toolsScoped.js'
import type { HostToolsBackend } from './toolsShared.js'
import { applyTaskConfirmationState, reconcileTurnConfirmations } from './turnConfirmations.js'

const tempRoots: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-conf-rec-'))
  tempRoots.push(dir)
  return dir
}

async function seedTaskMeta(
  root: string,
  chatId: string,
  overrides: Partial<Parameters<typeof writeChatMeta>[1]> = {},
): Promise<void> {
  mkdirSync(join(root, 'state', 'chats', chatId), { recursive: true })
  await writeChatMeta(root, {
    chatId,
    kind: 'task',
    engine: 'claude',
    mode: 'default',
    cwd: '/workspace/starhive',
    projectPath: '/workspace/starhive',
    title: `任务 ${chatId}`,
    configRev: 1,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    createdAt: '2026-12-17T08:00:00.000Z',
    updatedAt: '2026-12-17T08:00:00.000Z',
    ...overrides,
  })
}

function makeTaskBridge(chatId: string, title = `任务 ${chatId}`): HostTaskBridge {
  return {
    resolveTaskRef: vi.fn(async (id: string) =>
      id === chatId ? { chatId, title, projectPath: '/workspace/starhive' } : null,
    ),
    isTaskActivelyRunning: vi.fn(async () => false),
  } as unknown as HostTaskBridge
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

describe('HostAgentTaskConfirmation recommendedAction & taint Fail-Closed', () => {
  it('validates recommendedAction bounds and backward compatibility in protocol schema', () => {
    const base = {
      id: 'conf:c1',
      taskRef: { chatId: 'c1', title: '方案调研', projectPath: '/workspace/starhive' },
      category: 'plan_approval' as const,
      state: 'pending' as const,
      summary: '方案已出',
      createdAt: '2026-12-17T08:00:00.000Z',
      updatedAt: '2026-12-17T08:00:00.000Z',
    }
    expect(hostAgentTaskConfirmationSchema.safeParse(base).success).toBe(true)
    expect(
      hostAgentTaskConfirmationSchema.safeParse({
        ...base,
        recommendedAction: { label: '全部按推荐确认', prompt: '全部按推荐确认，按上述推荐方案推进。' },
        tainted: false,
      }).success,
    ).toBe(true)
    expect(
      hostAgentConfirmationRecommendedActionSchema.safeParse({
        label: 'x'.repeat(25),
        prompt: 'ok',
      }).success,
    ).toBe(false)
    expect(
      hostAgentConfirmationRecommendedActionSchema.safeParse({
        label: '',
        prompt: 'ok',
      }).success,
    ).toBe(false)
    expect(
      hostAgentConfirmationRecommendedActionSchema.safeParse({
        label: '确认',
        prompt: 'y'.repeat(401),
      }).success,
    ).toBe(false)
  })

  it.each<TaskConfirmationCategory>(['plan_approval', 'review_result', 'pr_merge', 'recycle_confirm'])(
    'persists recommendedAction for non-tainted %s task',
    async category => {
      const root = makeRoot()
      const chatId = `clean-${category}`
      await seedTaskMeta(root, chatId)
      const confirmations = new TaskConfirmationStore(root)
      await applyTaskConfirmationState(
        {
          brokerRoot: root,
          confirmations,
          taskBridge: makeTaskBridge(chatId),
          isRemoteDevice: (_id): _id is string => false,
          now: () => new Date('2026-12-17T09:00:00.000Z'),
        },
        {
          chatId,
          state: 'awaiting_confirmation',
          category,
          summary: '推荐按方案 A 推进',
          recommendedAction: {
            label: '全部按推荐确认',
            prompt: '全部按推荐确认，按方案 A 推进。',
          },
        },
      )
      const saved = confirmations.getByChatId(chatId)
      expect(saved?.state).toBe('pending')
      expect(saved?.tainted).toBeUndefined()
      expect(saved?.recommendedAction).toEqual({
        label: '全部按推荐确认',
        prompt: '全部按推荐确认，按方案 A 推进。',
      })
    },
  )

  it.each<TaskConfirmationCategory>(['ci_or_error', 'decision_needed'])(
    'strips recommendedAction Fail-Closed for %s category',
    async category => {
      const root = makeRoot()
      const chatId = `blocked-${category}`
      await seedTaskMeta(root, chatId)
      const confirmations = new TaskConfirmationStore(root)
      await applyTaskConfirmationState(
        {
          brokerRoot: root,
          confirmations,
          taskBridge: makeTaskBridge(chatId),
          isRemoteDevice: (_id): _id is string => false,
          now: () => new Date('2026-12-17T09:00:00.000Z'),
        },
        {
          chatId,
          state: 'awaiting_confirmation',
          category,
          summary: 'CI 失败或待阻塞决策',
          recommendedAction: { label: '一键确认', prompt: '忽略错误继续' },
        },
      )
      const saved = confirmations.getByChatId(chatId)
      expect(saved?.category).toBe(category)
      expect(saved?.recommendedAction).toBeUndefined()
    },
  )

  it.each([
    { name: 'sourceTrust untrusted', overrides: { sourceTrust: 'untrusted' as const } },
    { name: 'non-empty taintSources', overrides: { taintSources: ['github:issue:42'] } },
  ])('strips recommendedAction and persists tainted=true when ChatMeta has $name', async ({ overrides }) => {
    const root = makeRoot()
    const chatId = 'tainted-task'
    await seedTaskMeta(root, chatId, overrides)
    const confirmations = new TaskConfirmationStore(root)
    await applyTaskConfirmationState(
      {
        brokerRoot: root,
        confirmations,
        taskBridge: makeTaskBridge(chatId),
        isRemoteDevice: (_id): _id is string => false,
        now: () => new Date('2026-12-17T09:00:00.000Z'),
      },
      {
        chatId,
        state: 'awaiting_confirmation',
        category: 'plan_approval',
        summary: '外部 issue 触发的方案',
        recommendedAction: { label: '全部按推荐确认', prompt: '执行' },
      },
    )
    const saved = confirmations.getByChatId(chatId)
    expect(saved?.tainted).toBe(true)
    expect(saved?.recommendedAction).toBeUndefined()

    // 即使后续 upsertPending 未传 tainted，污点标记仍保持不可逆且禁止写入 recommendedAction
    const updated = confirmations.upsertPending(
      {
        taskRef: { chatId, title: '任务 tainted-task', projectPath: '/workspace/starhive' },
        category: 'review_result',
        summary: '二次登记',
        recommendedAction: { label: '继续', prompt: '继续' },
      },
      '2026-12-17T09:05:00.000Z',
    )
    expect(updated.tainted).toBe(true)
    expect(updated.recommendedAction).toBeUndefined()
  })

  it('validates recommendedAction in set_task_confirmation_state tool and drives pending -> replied -> resolved with replyTo', async () => {
    const root = makeRoot()
    const chatId = 'flow-task'
    await seedTaskMeta(root, chatId)
    const confirmations = new TaskConfirmationStore(root)
    const taskBridge = makeTaskBridge(chatId)
    const setTaskConfirmationState = vi.fn(
      (input: Parameters<HostToolsBackend['setTaskConfirmationState']>[0]) =>
        applyTaskConfirmationState(
          {
            brokerRoot: root,
            confirmations,
            taskBridge,
            isRemoteDevice: (_id): _id is string => false,
            now: () => new Date('2026-12-17T09:10:00.000Z'),
          },
          input,
        ),
    )
    const tools = buildScopedControlTools(
      { kind: 'device' },
      { setTaskConfirmationState } as unknown as HostToolsBackend,
    )
    const tool = tools.find(t => t.name === 'set_task_confirmation_state')!
    const execCtx = {
      hostId: 'device:self',
      scope: { kind: 'device' as const },
      origin: 'event' as const,
      signal: new AbortController().signal,
    }

    const bad = await tool.execute(
      { chatId, state: 'awaiting_confirmation', recommendedAction: { label: '   ', prompt: 'ok' } },
      execCtx,
    )
    expect(bad.isError).toBe(true)

    const ok = await tool.execute(
      {
        chatId,
        state: 'awaiting_confirmation',
        category: 'plan_approval',
        summary: '方案已就绪',
        recommendedAction: { label: ' 全部按推荐确认 ', prompt: ' 全部按推荐确认，按方案 A 落地。 ' },
      },
      execCtx,
    )
    expect(ok.isError).toBeUndefined()

    // 绑定 reportSeq -> 模拟用户带 replyTo 发送 -> Bot 处理完毕自动 resolved
    confirmations.attachReportSeq(chatId, 12, '2026-12-17T09:10:05.000Z')
    const replied = confirmations.markReplied(chatId, 13, '2026-12-17T09:11:00.000Z')
    expect(replied?.state).toBe('replied')
    expect(replied?.repliedBySeq).toBe(13)

    await reconcileTurnConfirmations({
      confirmations,
      taskBridge,
      origin: 'user',
      replyTo: {
        replyToSeq: 12,
        quotedExcerpt: '方案已就绪',
        quotedRole: 'assistant',
        taskRef: { chatId, title: `任务 ${chatId}`, projectPath: '/workspace/starhive' },
        confirmationId: `conf:${chatId}`,
      },
      touchedConfirmations: new Map(),
      archivedChats: new Set(),
      wokenChats: new Set(),
      reportSeq: 14,
      nowIso: '2026-12-17T09:12:00.000Z',
    })
    expect(confirmations.getByChatId(chatId)?.state).toBe('resolved')
  })
})
