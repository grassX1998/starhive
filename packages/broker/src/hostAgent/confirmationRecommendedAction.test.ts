import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  hostAgentConfirmationRecommendedActionSchema,
  hostAgentTaskConfirmationSchema,
  type BrokerEvtBody,
  type HostAgentStateBoard,
  type TaskConfirmationCategory,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { writeChatMeta } from '../chat/log.js'
import { TaskConfirmationStore } from './confirmationStore.js'
import { HostAgentManager } from './manager.js'
import { HostOwnerGuard } from './ownerGuard.js'
import type { HostRemoteCoordinator } from './remoteCoordinator.js'
import { HostRemoteRpcHandler } from './remoteRpcHandler.js'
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
    engine: 'agy',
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
    invalidateStateBoardCache: vi.fn(),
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
    expect(taskBridge.invalidateStateBoardCache).toHaveBeenCalled()
  })

  it.each([
    { name: 'clean remote task preserves recommendedAction', overrides: {}, expectTainted: undefined, expectAction: true },
    { name: 'tainted remote task strips recommendedAction Fail-Closed', overrides: { sourceTrust: 'untrusted' as const }, expectTainted: true, expectAction: false },
  ])('forwards recommendedAction across devices and enforces remote taint check ($name)', async ({ overrides, expectTainted, expectAction }) => {
    const remoteRoot = makeRoot()
    const callerRoot = makeRoot()
    const chatId = 'remote-c1'
    await seedTaskMeta(remoteRoot, chatId, overrides)
    const remoteConfirmations = new TaskConfirmationStore(remoteRoot)
    const remoteTaskBridge = makeTaskBridge(chatId)
    const rpcHandler = new HostRemoteRpcHandler({
      brokerRoot: remoteRoot,
      selfDeviceId: 'dev-remote',
      hostname: 'remote-node',
      taskBridge: remoteTaskBridge,
      confirmations: remoteConfirmations,
      ownerGuard: new HostOwnerGuard({ selfDeviceId: 'dev-remote' }),
      listManagedProjects: () => ['/workspace/starhive'],
    })

    const callerConfirmations = new TaskConfirmationStore(callerRoot)
    const callerTaskBridge = makeTaskBridge(chatId)
    const remoteCoordinator = {
      cluster: {
        setRemoteConfirmationState: vi.fn(async (_deviceId: string, body: Record<string, unknown>) =>
          rpcHandler.dispatch('hostAgent.remote.taskConfirmation', body, {
            peer: { deviceId: 'dev-caller', role: 'root' },
          }),
        ),
        resolveHostname: () => 'remote-node',
      },
      resolveTrackedTaskRef: () => ({
        chatId,
        title: `任务 ${chatId}`,
        projectPath: '/workspace/starhive',
        deviceId: 'dev-remote',
        deviceHostname: 'remote-node',
      }),
    } as unknown as HostRemoteCoordinator

    const action = { label: '原型通过', prompt: '原型通过，继续执行。' }
    await applyTaskConfirmationState(
      {
        brokerRoot: callerRoot,
        confirmations: callerConfirmations,
        taskBridge: callerTaskBridge,
        remote: remoteCoordinator,
        isRemoteDevice: (id): id is string => id === 'dev-remote',
        now: () => new Date('2026-12-17T09:20:00.000Z'),
      },
      {
        deviceId: 'dev-remote',
        chatId,
        state: 'awaiting_confirmation',
        category: 'plan_approval',
        summary: '远端方案待确认',
        recommendedAction: action,
      },
    )

    const remoteSaved = remoteConfirmations.getByChatId(chatId)
    const callerSaved = callerConfirmations.getByChatId(chatId)
    expect(remoteSaved?.tainted).toBe(expectTainted)
    expect(callerSaved?.tainted).toBe(expectTainted)
    expect(remoteSaved?.recommendedAction).toEqual(expectAction ? action : undefined)
    expect(callerSaved?.recommendedAction).toEqual(expectAction ? action : undefined)
    expect(remoteTaskBridge.invalidateStateBoardCache).toHaveBeenCalledTimes(1)
    expect(callerTaskBridge.invalidateStateBoardCache).toHaveBeenCalledTimes(1)
  })

  it('pushes state_board before slow turn compression, invalidates cache on reply, and emits fallback board on compression error', async () => {
    const root = makeRoot()
    const chatId = 'realtime-task'
    await seedTaskMeta(root, chatId)
    const events: BrokerEvtBody<'hostAgent.event'>[] = []

    // 预填充长历史以触发 finalizeTurnCompression 自动压缩路径
    let releaseCompression: (() => void) | null = null
    let compressionShouldThrow = false
    let llmCallCount = 0

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/starhive'],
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
          contextWindow: 12_000,
        },
      }),
      publishEvent: body => {
        events.push(body)
        return true
      },
      streamImpl: async (_route, req) => {
        // 压缩摘要调用（无 tools）
        if (req.tools === undefined || req.tools.length === 0) {
          if (compressionShouldThrow) throw new Error('compression failed')
          await new Promise<void>(resolve => {
            releaseCompression = resolve
          })
          return { text: '压缩摘要', toolCalls: [], usage: { inputTokens: 10, outputTokens: 10 }, stopReason: 'end_turn' }
        }
        llmCallCount += 1
        // 第一步：调用 set_task_confirmation_state
        if (llmCallCount === 1) {
          const toolInput = {
            chatId,
            state: 'awaiting_confirmation',
            category: 'plan_approval',
            summary: '原型方案已出',
            recommendedAction: { label: '原型通过', prompt: '原型通过，继续推进' },
          }
          return {
            text: '',
            toolCalls: [{
              callId: 'call-conf-1',
              name: 'set_task_confirmation_state',
              input: toolInput,
              rawInputJson: JSON.stringify(toolInput),
            }],
            usage: { inputTokens: 100, outputTokens: 50 },
            stopReason: 'tool_use',
          }
        }
        return { text: '待你拍板：请确认原型方案。', toolCalls: [], usage: { inputTokens: 100, outputTokens: 50 }, stopReason: 'end_turn' }
      },
    })

    // 预热 1.5s StateBoard 缓存，并塞入足够多历史触发自动压缩（contextWindow=12_000 -> softBudget≈6_600）
    await manager.getAgent({ kind: 'device' })
    const meta = (manager as unknown as { ensureDeviceMeta: () => Parameters<HostAgentManager['getAgent']>[0] }).ensureDeviceMeta()
    const store = (manager as unknown as { store: { appendTranscriptEntry: (m: unknown, e: unknown) => void } }).store
    for (let i = 0; i < 20; i += 1) {
      store.appendTranscriptEntry(meta, {
        at: '2026-12-17T08:00:00.000Z',
        kind: i % 2 === 0 ? 'user' : 'assistant',
        text: `历史消息 ${i}：${'x'.repeat(1_200)}`,
        ...(i % 2 === 1 ? { origin: 'user' } : {}),
      })
    }

    const turnPromise = manager.sendUserMessageAndWait({ kind: 'device' }, '汇报进展')

    // 等待 entry_appended 和紧随其后的 state_board（此时压缩仍被 releaseCompression 阻塞！）
    const deadline = Date.now() + 3_000
    let assistantSeq: number | undefined
    let pushedBoard: HostAgentStateBoard | undefined
    while (Date.now() < deadline) {
      for (const e of events) {
        if (e.event.type === 'entry_appended' && e.event.entry.kind === 'assistant') {
          assistantSeq = e.event.entry.seq
        }
        if (
          e.event.type === 'state_board' &&
          assistantSeq !== undefined &&
          e.event.board.pendingTaskConfirmations?.some(c => c.taskRef.chatId === chatId && c.reportSeq === assistantSeq)
        ) {
          pushedBoard = e.event.board
        }
      }
      if (pushedBoard !== undefined && releaseCompression !== null) break
      await new Promise(resolve => setTimeout(resolve, 15))
    }

    expect(assistantSeq).toBeDefined()
    expect(pushedBoard).toBeDefined()
    const conf = pushedBoard?.pendingTaskConfirmations?.find(c => c.taskRef.chatId === chatId)
    expect(conf).toMatchObject({
      state: 'pending',
      reportSeq: assistantSeq,
      recommendedAction: { label: '原型通过', prompt: '原型通过，继续推进' },
    })
    // 确认在压缩释放前 state_board 与 turn_end(含 replyPreview) 均已推送，且 turnPromise 不被慢速语义压缩阻塞（已脱离 turnLocks）
    const turnRes = await turnPromise
    expect(turnRes.ok).toBe(true)
    const preCompressionTurnEnd = events.find(e => e.event.type === 'turn_end')
    expect(preCompressionTurnEnd?.event.type).toBe('turn_end')
    if (preCompressionTurnEnd?.event.type === 'turn_end') {
      expect(preCompressionTurnEnd.event.replyPreview?.seq).toBe(assistantSeq)
      expect(preCompressionTurnEnd.event.replyPreview?.text).toContain('原型方案')
    }
    expect(events.some(e => e.event.type === 'summary_updated')).toBe(false)

    // 放行后台异步压缩，等待异步补发 summary_updated
    releaseCompression!()
    const summaryDeadline = Date.now() + 3_000
    while (Date.now() < summaryDeadline && !events.some(e => e.event.type === 'summary_updated')) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    expect(events.some(e => e.event.type === 'summary_updated')).toBe(true)

    // 在 1.5s 缓存窗口内用户点击确认发送带 replyTo 的消息，验证 markReplied 立即失效缓存并推送 state_board
    const eventsBeforeReply = events.length
    compressionShouldThrow = true
    await manager.sendUserMessage({ kind: 'device' }, '原型通过，继续推进', undefined, {
      replyToSeq: assistantSeq!,
      quotedExcerpt: '原型方案已出',
      quotedRole: 'assistant',
      taskRef: { chatId, title: `任务 ${chatId}`, projectPath: '/workspace/starhive' },
      confirmationId: `conf:${chatId}`,
    })

    const replyDeadline = Date.now() + 3_000
    let repliedBoard: HostAgentStateBoard | undefined
    while (Date.now() < replyDeadline) {
      for (let i = eventsBeforeReply; i < events.length; i += 1) {
        const ev = events[i]!.event
        if (
          ev.type === 'state_board' &&
          ev.board.pendingTaskConfirmations?.some(c => c.taskRef.chatId === chatId && c.state !== 'pending')
        ) {
          repliedBoard = ev.board
          break
        }
      }
      if (repliedBoard !== undefined) break
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    expect(repliedBoard).toBeDefined()

    manager.stop()
  })

  it('does not block follow-up user turns during slow post-turn compression and aborts in-flight summary cleanly', async () => {
    const root = makeRoot()
    let compressionStarted = false
    let compressionSignalAborted = false
    let releaseStalledCompression: (() => void) | undefined
    let userTurnCount = 0

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/starhive'],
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
          contextWindow: 36_000,
        },
      }),
      publishEvent: () => true,
      idleCompression: { enabled: false },
      streamImpl: async (_route, req) => {
        if (req.tools === undefined || req.tools.length === 0) {
          compressionStarted = true
          req.signal?.addEventListener('abort', () => {
            compressionSignalAborted = true
            releaseStalledCompression?.()
          })
          await new Promise<void>(resolve => {
            releaseStalledCompression = resolve
          })
          return { text: '永不应落盘的过期摘要', toolCalls: [], usage: { inputTokens: 10, outputTokens: 10 }, stopReason: 'end_turn' }
        }
        userTurnCount += 1
        return { text: `回复 #${userTurnCount}`, toolCalls: [], usage: { inputTokens: 100, outputTokens: 20 }, stopReason: 'end_turn' }
      },
    })

    try {
      const meta = manager.store.ensureMeta({ kind: 'device' }, '2026-12-31T08:00:00.000Z')
      for (let i = 0; i < 20; i += 1) {
        manager.store.appendTranscriptEntry(
          meta,
          i % 2 === 0
            ? { at: '2026-12-31T08:00:00.000Z', kind: 'user', text: `历史消息 ${i}：${'x'.repeat(2_400)}` }
            : { at: '2026-12-31T08:00:00.000Z', kind: 'assistant', text: `历史消息 ${i}：${'x'.repeat(2_400)}`, origin: 'user' },
        )
      }

      const t1 = await manager.sendUserMessageAndWait({ kind: 'device' }, '第一轮追问')
      expect(t1.ok).toBe(true)

      const startWait = Date.now() + 2_000
      while (!compressionStarted && Date.now() < startWait) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(compressionStarted).toBe(true)

      // 后台压缩仍在卡死状态时发起第二轮追问：立即执行不阻塞，并中止在途过期摘要
      const t2StartedAt = Date.now()
      const t2 = await manager.sendUserMessageAndWait({ kind: 'device' }, '紧接着第二轮追问')
      expect(t2.ok).toBe(true)
      expect(t2.text).toBe('回复 #2')
      expect(Date.now() - t2StartedAt).toBeLessThan(1_500)
      expect(compressionSignalAborted).toBe(true)
      expect(manager.store.readCompressions('device')).toEqual([])
    } finally {
      if (releaseStalledCompression !== undefined) releaseStalledCompression()
      manager.stop()
    }
  })
})
