import { describe, expect, it } from 'vitest'

import type { BrokerEvtBody } from '@starhive/protocol'

import { HostAgentManager } from './manager.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE } from './store.js'
import { MOCK_HOST_ROUTE as MOCK_ROUTE, useTempRoots } from './testFixtures.js'
import { buildHostControlTools, type HostToolsBackend } from './tools.js'
import type { LlmStreamRequest, LlmStreamResponse } from './types.js'

const makeRoot = useTempRoots('starhive-host-clear-')

describe('HostAgentManager clearContext (1A + 2A)', () => {
  it('soft-truncates context via contextStartSeq while preserving transcript, search_history, memory and digests', async () => {
    const root = makeRoot()
    const events: BrokerEvtBody<'hostAgent.event'>[] = []
    const capturedRequests: LlmStreamRequest[] = []

    const manager = new HostAgentManager({
      brokerRoot: root,
      hostname: 'dev-box',
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app-a'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: body => {
        events.push(body)
        return true
      },
      streamImpl: async (_route, req): Promise<LlmStreamResponse> => {
        capturedRequests.push(req)
        return {
          text: `收到第 ${capturedRequests.length} 轮`,
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 120, outputTokens: 20, cacheReadTokens: 0 },
        }
      },
    })

    // 1. 产生旧对话、压缩段、活跃摘要起始水位、连续 0-Cache 诊断、长期记忆与归档里程碑
    const r1 = await manager.sendUserMessageAndWait(DEVICE_HOST_SCOPE, '旧会话密码暗号-ALPHA')
    expect(r1.ok).toBe(true)
    const metaBefore = manager.store.readMeta(DEVICE_HOST_ID)!
    expect(metaBefore.lastSeq).toBeGreaterThanOrEqual(2)
    manager.store.updateMeta(DEVICE_HOST_SCOPE, new Date().toISOString(), cur => ({
      ...cur,
      activeSpanStartSeq: 12,
    }))
    expect(manager.store.readMeta(DEVICE_HOST_ID)?.activeSpanStartSeq).toBe(12)

    manager.store.writeCompressions(DEVICE_HOST_ID, [
      {
        startSeq: 1,
        endSeq: metaBefore.lastSeq,
        summary: '旧会话摘要内容超过二十个字符的测试记录用于验证清空逻辑',
        createdAt: new Date().toISOString(),
        source: 'deterministic',
      },
    ])
    manager.store.recordCacheUsage(DEVICE_HOST_ID, {
      inputTokens: 25_000,
      cacheReadTokens: 0,
      routeProtocol: 'anthropic-messages',
      at: new Date().toISOString(),
    })
    manager.store.recordCacheUsage(DEVICE_HOST_ID, {
      inputTokens: 25_000,
      cacheReadTokens: 0,
      routeProtocol: 'anthropic-messages',
      at: new Date().toISOString(),
    })
    manager.store.appendArchiveDigest(DEVICE_HOST_ID, {
      at: new Date().toISOString(),
      kind: 'task',
      refId: 'task-digest-1',
      line: '已归档历史里程碑',
      projectPath: '/workspace/app-a',
    })
    manager.memoryStore.upsertTopic(
      { kind: 'global' },
      {
        slug: 'keep-me',
        title: '长期规范',
        summary: '清空上下文不可删除长期记忆',
        origin: 'explicit',
        confidence: 0.95,
        body: '长期规范正文',
      },
    )

    // 2. 通过 RPC 执行 hostAgent.clear
    const clearRes = (await manager.dispatch('hostAgent.clear', { scope: DEVICE_HOST_SCOPE })) as {
      hostId: string
      contextStartSeq: number
      summary: { contextStartSeq?: number; previewText?: string; compression: { estimatedTokens: number; compressedSpans: number } }
    }
    expect(clearRes.hostId).toBe(DEVICE_HOST_ID)
    expect(clearRes.contextStartSeq).toBe(metaBefore.lastSeq)
    expect(clearRes.summary.contextStartSeq).toBe(metaBefore.lastSeq)
    expect(clearRes.summary.compression.estimatedTokens).toBe(0)
    expect(clearRes.summary.compression.compressedSpans).toBe(0)
    expect(clearRes.summary.previewText ?? '').not.toContain('ALPHA')

    // 广播 context_cleared 事件
    expect(events.some(e => e.event.type === 'context_cleared' && e.event.contextStartSeq === metaBefore.lastSeq)).toBe(true)

    // 压缩段清空、activeSpanStartSeq 归零、缓存诊断连续 0 命中归零、归档里程碑与长期记忆保留
    expect(manager.store.readCompressions(DEVICE_HOST_ID)).toHaveLength(0)
    expect(manager.store.readMeta(DEVICE_HOST_ID)?.activeSpanStartSeq).toBe(0)
    const diagAfter = manager.store.readCacheDiagnostics(DEVICE_HOST_ID)
    expect(diagAfter?.consecutiveZeroCacheTurns).toBe(0)
    expect(diagAfter?.consecutiveZeroCacheInputTokens).toBe(0)
    expect(manager.store.readArchiveDigests(DEVICE_HOST_ID)).toHaveLength(1)
    expect(manager.memoryStore.readIndex({ kind: 'global' })).toContain('keep-me')

    // subscribe / history 返回空，且 transcript.jsonl 完整保留
    const subAfter = await manager.subscribeAgent(DEVICE_HOST_SCOPE)
    expect(subAfter.entries).toHaveLength(0)
    expect(subAfter.hasMore).toBe(false)
    const histAfter = await manager.getHistory(DEVICE_HOST_SCOPE)
    expect(histAfter.entries).toHaveLength(0)
    expect(manager.store.readAllTranscript(DEVICE_HOST_ID).length).toBeGreaterThanOrEqual(2)

    // search_history 仍可回溯旧历史，compress_history 拒绝旧 epoch 区间
    const tools = buildHostControlTools(DEVICE_HOST_SCOPE, manager.store, {
      compressHistory: () => ({ spans: 1 }),
    } as unknown as HostToolsBackend)
    const signal = new AbortController().signal
    const searchTool = tools.find(t => t.name === 'search_history')!
    const searchOut = await searchTool.execute(
      { query: 'ALPHA' },
      { hostId: DEVICE_HOST_ID, scope: DEVICE_HOST_SCOPE, origin: 'user', signal },
    )
    expect(searchOut.isError).not.toBe(true)
    expect(searchOut.text).toContain('ALPHA')

    const compressTool = tools.find(t => t.name === 'compress_history')!
    const compressOut = await compressTool.execute(
      {
        startSeq: 1,
        endSeq: metaBefore.lastSeq,
        summary: '尝试压缩已清空之前的历史区间应该被明确拒绝',
      },
      { hostId: DEVICE_HOST_ID, scope: DEVICE_HOST_SCOPE, origin: 'user', currentSeq: metaBefore.lastSeq + 10, signal },
    )
    expect(compressOut.isError).toBe(true)

    // 3. 新会话首轮 LLM 请求不包含旧会话内容
    const r2 = await manager.sendUserMessageAndWait(DEVICE_HOST_SCOPE, '新会话你好-BETA')
    expect(r2.ok).toBe(true)
    const lastReq = capturedRequests[capturedRequests.length - 1]!
    const serializedMessages = JSON.stringify(lastReq.messages)
    expect(serializedMessages).toContain('BETA')
    expect(serializedMessages).not.toContain('ALPHA')

    const subNew = await manager.subscribeAgent(DEVICE_HOST_SCOPE)
    expect(subNew.entries.every(e => e.seq > metaBefore.lastSeq)).toBe(true)
    expect(subNew.entries.some(e => e.kind === 'user' && e.text.includes('BETA'))).toBe(true)

    manager.stop()
  })

  it('aborts running turn, clears queued messages and turn recovery, while keeping pendingEvents and confirmations', async () => {
    const root = makeRoot()
    let turnStartedResolve!: () => void
    const turnStarted = new Promise<void>(resolve => {
      turnStartedResolve = resolve
    })
    let abortedObserved = false

    const manager = new HostAgentManager({
      brokerRoot: root,
      hostname: 'dev-box',
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app-a'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      streamImpl: async (_route, req): Promise<LlmStreamResponse> => {
        turnStartedResolve()
        await new Promise<void>(resolve => {
          if (req.signal?.aborted) {
            abortedObserved = true
            resolve()
            return
          }
          req.signal?.addEventListener('abort', () => {
            abortedObserved = true
            resolve()
          }, { once: true })
        })
        const err = new Error('aborted')
        err.name = 'AbortError'
        throw err
      },
    })

    // 预设 recovery.json（含 pendingTurns 与 pendingEvents）与待确认项
    const nowIso = new Date().toISOString()
    manager.checkpoints.write({
      version: 1,
      hostId: DEVICE_HOST_ID,
      scope: DEVICE_HOST_SCOPE,
      updatedAt: nowIso,
      pendingTurns: [
        {
          hostId: DEVICE_HOST_ID,
          scope: DEVICE_HOST_SCOPE,
          origin: 'user',
          currentSeq: 99,
          payloadText: '旧排队任务',
          enqueuedAt: nowIso,
        },
      ],
      pendingEvents: [
        {
          scope: DEVICE_HOST_SCOPE,
          source: 'task.completed',
          summary: '保留的业务事件',
          chatId: 'chat-keep-1',
          at: nowIso,
        },
      ],
    })
    manager.confirmations.upsertPending(
      {
        taskRef: {
          chatId: 'chat-confirm-keep',
          title: '待确认任务',
          projectPath: '/workspace/app-a',
        },
        category: 'review_result',
        summary: '等待用户确认',
      },
      nowIso,
    )

    // 启动运行中轮次 + 排队消息
    await manager.sendUserMessageWithDelivery(DEVICE_HOST_SCOPE, {
      text: '长时间运行中的任务',
      delivery: 'queue',
      clientMessageId: 'msg-run-1',
    })
    await turnStarted
    const queued = await manager.sendUserMessageWithDelivery(DEVICE_HOST_SCOPE, {
      text: '排队中的第二条消息',
      delivery: 'queue',
      clientMessageId: 'msg-queue-2',
    })
    expect(queued.outcome).toBe('queued')

    // 运行中触发 clearContext
    const clearRes = await manager.clearContext(DEVICE_HOST_SCOPE)
    expect(abortedObserved).toBe(true)
    expect(clearRes.summary.turnState).toBe('idle')

    const subAfter = await manager.subscribeAgent(DEVICE_HOST_SCOPE)
    expect(subAfter.entries).toHaveLength(0)
    expect(subAfter.queue).toHaveLength(0)

    // recovery.json 清除 interruptedTurn/pendingTurns，但严格保留 pendingEvents
    const recovery = manager.checkpoints.read(DEVICE_HOST_ID)
    expect(recovery?.interruptedTurn).toBeUndefined()
    expect(recovery?.pendingTurns ?? []).toHaveLength(0)
    expect(recovery?.pendingEvents).toHaveLength(1)
    expect(recovery?.pendingEvents[0]?.chatId).toBe('chat-keep-1')

    // 待确认项记录未被 clearContext 删除或主动解决
    expect(manager.confirmations.getByChatId('chat-confirm-keep')).not.toBeNull()

    manager.stop()
  })
})
