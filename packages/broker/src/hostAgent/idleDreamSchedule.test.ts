import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { HierarchicalMemoryStore, readDreamWatermark } from '../memory/index.js'
import { readTelemetryWatermark, telemetryWatermarkPath } from '../telemetry/clusterGate.js'
import {
  MAX_DREAM_ERROR_SUMMARY_CHARS,
  MAX_DREAM_SCHEDULE_TELEMETRY_EVENTS,
  appendDreamScheduleTelemetry,
  readDreamScheduleTelemetry,
} from '../telemetry/dreamTelemetry.js'
import { appendSessionDigest, emptyTelemetryMetrics } from '../telemetry/sessionDigest.js'
import {
  DEFAULT_DREAM_TIMEOUT_MS,
  HostIdleDreamRunner,
  type HostIdleDreamOptions,
} from './idleDreamRunner.js'
import type { HostAgentBotContext } from './stateProjection.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE, HostAgentStore } from './store.js'
import type { LlmStreamRequest, LlmStreamResponse } from './types.js'

const tempDirs: string[] = []

function makeBrokerRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-dream-schedule-'))
  tempDirs.push(dir)
  return dir
}

const MOCK_ROUTE: ResolvedHostLlmRoute = {
  providerId: 'mock',
  providerName: 'mock',
  model: 'mock-model',
  protocol: 'anthropic-messages',
  endpointUrl: 'https://mock.example/v1/messages',
  apiKey: 'sk-test-mock',
  contextWindow: 128_000,
}

function makeFakeRoute(): { ok: true; route: ResolvedHostLlmRoute } {
  return { ok: true, route: MOCK_ROUTE }
}

function makeDreamPatchJson(slug: string, title: string, summary: string): string {
  return JSON.stringify({
    noop: false,
    coreRules: [summary],
    ops: [
      {
        op: 'upsert_topic',
        scope: 'global',
        slug,
        title,
        summary,
        origin: 'inferred',
        confidence: 0.85,
        body: `- ${summary}`,
      },
    ],
    dreamSummary: summary,
  })
}

function createRunner(input: {
  brokerRoot: string
  store: HostAgentStore
  memoryStore: HierarchicalMemoryStore
  now: () => Date
  botContext?: HostAgentBotContext
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
  options?: HostIdleDreamOptions
}) {
  return new HostIdleDreamRunner(
    {
      brokerRoot: input.brokerRoot,
      store: input.store,
      memoryStore: input.memoryStore,
      ...(input.botContext !== undefined ? { botContext: input.botContext } : {}),
      listManagedProjects: () => ['/repo/app'],
      resolveLlmRoute: () => makeFakeRoute(),
      streamImpl:
        input.streamImpl ??
        (async (): Promise<LlmStreamResponse> => ({
          text: makeDreamPatchJson(
            'auto-archive-note',
            '自动归档沉淀',
            '0-Token 自动归档也能正常触发 Dreaming 巩固',
          ),
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 120, outputTokens: 60 },
        })),
      now: input.now,
      isStopped: () => false,
      isDraining: () => false,
      isBusy: () => false,
      isCompressionRunning: () => false,
    },
    input.options,
  )
}

afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('HostIdleDreamRunner starvation fixes', () => {
  it('triggers Dreaming independently on 0-Token auto-archive events without any foreground turn', async () => {
    const root = makeBrokerRoot()
    const nowMs = Date.parse('2026-12-16T08:00:00.000Z')
    const now = () => new Date(nowMs)
    const store = new HostAgentStore(root)
    const memoryStore = new HierarchicalMemoryStore(root, { now })

    // 2 小时前存在一次旧初始化记录，全程 0 次前台 runTurn
    store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-16T06:00:00.000Z', 'dev-host')
    store.appendArchiveDigest(DEVICE_HOST_ID, {
      at: '2026-12-16T07:55:00.000Z',
      kind: 'task',
      refId: 'task-auto-1',
      line: '定时巡检完成，自动安全归档任务 task-auto-1',
      projectPath: '/repo/app',
      autoArchived: true,
    })

    const llmSpy = vi.fn(async (): Promise<LlmStreamResponse> => ({
      text: makeDreamPatchJson(
        'zero-token-archive',
        '0-Token 归档记忆',
        '来自 0-Token 自动归档的巩固记忆',
      ),
      toolCalls: [],
      stopReason: 'end_turn',
      usage: { inputTokens: 100, outputTokens: 50 },
    }))

    const runner = createRunner({
      brokerRoot: root,
      store,
      memoryStore,
      now,
      streamImpl: llmSpy,
      options: {
        silentEventThreshold: 3,
        silentEventWindowMs: 30 * 60_000,
      },
    })

    runner.notifySilentActivity('auto_archive')
    expect(runner.hasPendingTimer()).toBe(true)

    await vi.waitFor(() => {
      expect(llmSpy).toHaveBeenCalledTimes(1)
      expect(readDreamWatermark(root, { kind: 'global' }).lastDreamAt).toBeDefined()
    })

    expect(memoryStore.readIndex({ kind: 'global' })).toContain('zero-token-archive')
    const telemetry = readDreamScheduleTelemetry(root)
    expect(telemetry.some(e => e.trigger === 'silent_activity' && e.outcome === 'ran')).toBe(true)
    runner.stop()
  })

  it('reconciles watermark after simulated exit-75 restart and unblocks telemetry Phase 2', async () => {
    const root = makeBrokerRoot()
    const nowMs = Date.parse('2026-12-16T10:00:00.000Z')
    const now = () => new Date(nowMs)
    const store = new HostAgentStore(root)
    const memoryStore = new HierarchicalMemoryStore(root, { now })

    // 模拟 4 小时前有过对话，之后 0-Token 归档 + digests.jsonl 积压，随后旧实例热更新退出（stop）
    const meta = store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-16T06:00:00.000Z', 'dev-host')
    store.appendTranscriptEntry(meta, {
      at: '2026-12-16T06:00:00.000Z',
      kind: 'user',
      text: '上次对话时间在 4 小时前',
    })
    store.appendArchiveDigest(DEVICE_HOST_ID, {
      at: '2026-12-16T09:50:00.000Z',
      kind: 'task',
      refId: 'task-before-restart',
      line: '自动安全归档 task-before-restart',
      projectPath: '/repo/app',
      autoArchived: true,
    })
    appendSessionDigest(root, {
      sourceKind: 'chat',
      refId: 'chat-digest-1',
      evidenceRef: 'chat:chat-digest-1',
      projectPath: '/repo/app',
      updatedAt: '2026-12-16T09:55:00.000Z',
      closed: true,
      metrics: emptyTelemetryMetrics(),
      snippets: [],
    })

    const oldRunner = createRunner({ brokerRoot: root, store, memoryStore, now })
    oldRunner.schedule()
    oldRunner.stop() // 模拟 exit 75 热更新清零内存定时器

    const llmSpy = vi.fn(async (): Promise<LlmStreamResponse> => ({
      text: makeDreamPatchJson(
        'restart-healed',
        '重启自愈沉淀',
        '高频热更新重启后由启动对账自愈触发',
      ),
      toolCalls: [],
      stopReason: 'end_turn',
      usage: { inputTokens: 100, outputTokens: 50 },
    }))

    const newRunner = createRunner({
      brokerRoot: root,
      store,
      memoryStore,
      now,
      streamImpl: llmSpy,
      options: { startupReconcileDelayMs: 20 },
    })
    newRunner.scheduleStartupReconcile()
    expect(newRunner.hasPendingStartupReconcile()).toBe(true)

    await vi.waitFor(() => {
      expect(llmSpy).toHaveBeenCalledTimes(1)
      expect(readDreamWatermark(root, { kind: 'global' }).lastDreamAt).toBeDefined()
    })

    expect(existsSync(telemetryWatermarkPath(root))).toBe(true)
    expect(readTelemetryWatermark(root).lastClusterAt).not.toBe('')
    const telemetry = readDreamScheduleTelemetry(root)
    expect(telemetry.some(e => e.trigger === 'startup_reconcile' && e.outcome === 'ran')).toBe(true)
    newRunner.stop()
  })

  it('defers startup reconcile by remaining idle window when foreground chat occurred 1min before restart', async () => {
    vi.useFakeTimers()
    const root = makeBrokerRoot()
    let nowMs = Date.parse('2026-12-16T10:01:00.000Z')
    const now = () => new Date(nowMs)
    const store = new HostAgentStore(root)
    const memoryStore = new HierarchicalMemoryStore(root, { now })

    const meta = store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-16T10:00:00.000Z', 'dev-host')
    store.appendTranscriptEntry(meta, {
      at: '2026-12-16T10:00:00.000Z',
      kind: 'user',
      text: '刚刚才聊过天',
    })
    store.appendArchiveDigest(DEVICE_HOST_ID, {
      at: '2026-12-16T10:00:30.000Z',
      kind: 'task',
      refId: 'task-recent',
      line: '自动归档 task-recent',
      projectPath: '/repo/app',
      autoArchived: true,
    })

    const llmSpy = vi.fn(async (): Promise<LlmStreamResponse> => ({
      text: JSON.stringify({ noop: true, coreRules: [], ops: [], dreamSummary: 'noop' }),
      toolCalls: [],
      stopReason: 'end_turn',
      usage: { inputTokens: 100, outputTokens: 50 },
    }))
    const runner = createRunner({
      brokerRoot: root,
      store,
      memoryStore,
      now,
      streamImpl: llmSpy,
      options: {
        startupReconcileDelayMs: 30_000,
        thresholds: { idlePeriodicMs: 10 * 60_000, idleExplicitMs: 6 * 60_000 },
      },
    })

    await runner.reconcileOnStartup()
    expect(llmSpy).toHaveBeenCalledTimes(0)
    expect(runner.hasPendingTimer()).toBe(true)

    const deferredEvents = readDreamScheduleTelemetry(root).filter(e => e.outcome === 'deferred')
    expect(deferredEvents.length).toBeGreaterThanOrEqual(1)
    expect(deferredEvents[0]?.reason).toBe('idle_too_short')
    expect(deferredEvents[0]?.nextPlannedAt).toBe('2026-12-16T10:10:00.000Z')

    // 推进剩余 9 分钟到期，此时应触发 Dreaming
    nowMs += 9 * 60_000
    await vi.advanceTimersByTimeAsync(9 * 60_000)
    vi.useRealTimers()
    await vi.waitFor(() => {
      expect(llmSpy).toHaveBeenCalledTimes(1)
    })
    runner.stop()
  })

  it('does not overwrite an earlier scheduled Dream timer when silent events arrive', () => {
    vi.useFakeTimers()
    const root = makeBrokerRoot()
    const nowMs = Date.parse('2026-12-16T10:00:00.000Z')
    const now = () => new Date(nowMs)
    const store = new HostAgentStore(root)
    const memoryStore = new HierarchicalMemoryStore(root, { now })
    store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-16T09:59:00.000Z', 'dev-host')

    const runner = createRunner({
      brokerRoot: root,
      store,
      memoryStore,
      now,
      options: {
        thresholds: { idlePeriodicMs: 10 * 60_000 },
        silentEventThreshold: 3,
        silentEventWindowMs: 30 * 60_000,
      },
    })

    runner.schedule() // 10min 后触发
    expect(runner.hasPendingTimer()).toBe(true)

    // 收到 1 次静默事件（默认 30min 保底窗口），不应覆盖已挂起的 10min 更早定时器
    runner.notifySilentActivity('silent_event')
    expect(runner.hasPendingTimer()).toBe(true)
    const events = readDreamScheduleTelemetry(root)
    expect(events).toHaveLength(1)
    expect(events[0]?.trigger).toBe('turn_idle')
    expect(events[0]?.nextPlannedAt).toBe('2026-12-16T10:10:00.000Z')
    runner.stop()
  })

  it('keeps dream-schedule.jsonl bounded to 100 rolling events', () => {
    const root = makeBrokerRoot()
    for (let i = 0; i < MAX_DREAM_SCHEDULE_TELEMETRY_EVENTS + 25; i += 1) {
      appendDreamScheduleTelemetry(root, {
        at: new Date(Date.parse('2026-12-16T00:00:00.000Z') + i * 1000).toISOString(),
        scope: 'global',
        trigger: 'startup_reconcile',
        outcome: 'skipped',
        reason: `reason_${i}`,
      })
    }
    const events = readDreamScheduleTelemetry(root)
    expect(events).toHaveLength(MAX_DREAM_SCHEDULE_TELEMETRY_EVENTS)
    expect(events[0]?.reason).toBe('reason_25')
    expect(events[events.length - 1]?.reason).toBe('reason_124')
  })

  it.each([
    { botId: 'bot:scn_infra_ops', expectedScope: 'bot:scn_infra_ops' },
    { botId: 'scn_raw_bot', expectedScope: 'bot:scn_raw_bot' },
    { botId: undefined, expectedScope: 'global' },
  ])('deduplicates bot: prefix in telemetry scope for $botId', ({ botId, expectedScope }) => {
    vi.useFakeTimers()
    const root = makeBrokerRoot()
    const now = () => new Date(Date.parse('2026-12-16T10:00:00.000Z'))
    const store = new HostAgentStore(root)
    const memoryStore = new HierarchicalMemoryStore(root, { now })
    const runner = createRunner({
      brokerRoot: root,
      store,
      memoryStore,
      now,
      ...(botId !== undefined
        ? {
            botContext: {
              id: botId,
              name: 'Ops Bot',
              kind: 'scenario' as const,
              description: 'Ops Bot',
              personaPrompt: 'ops',
            },
          }
        : {}),
    })

    runner.schedule()
    const events = readDreamScheduleTelemetry(root)
    expect(events).toHaveLength(1)
    expect(events[0]?.scope).toBe(expectedScope)
    runner.stop()
  })

  it('records redacted errorCode and errorSummary on LLM failure', async () => {
    const root = makeBrokerRoot()
    const now = () => new Date(Date.parse('2026-12-16T10:00:00.000Z'))
    const store = new HostAgentStore(root)
    const memoryStore = new HierarchicalMemoryStore(root, { now })
    store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-16T06:00:00.000Z', 'dev-host')
    store.appendArchiveDigest(DEVICE_HOST_ID, {
      at: '2026-12-16T09:50:00.000Z',
      kind: 'task',
      refId: 'task-err',
      line: '自动归档 task-err',
      projectPath: '/repo/app',
      autoArchived: true,
    })

    const runner = createRunner({
      brokerRoot: root,
      store,
      memoryStore,
      now,
      streamImpl: async () => {
        throw new Error(
          `HTTP 502 from https://admin:topsecret@llm.example/v1 Authorization: Bearer tok_live_abc123 key=sk-secretvalue12345 ${'x'.repeat(240)}`,
        )
      },
    })

    const res = await runner.triggerIfIdle('turn_idle')
    expect(res?.ran).toBe(false)
    const failed = readDreamScheduleTelemetry(root).find(e => e.outcome === 'failed')
    expect(failed?.reason).toBe('failed_backoff')
    expect(failed?.errorCode).toBe('http_error')
    expect(failed?.errorSummary).toBeDefined()
    expect(failed!.errorSummary!.length).toBeLessThanOrEqual(MAX_DREAM_ERROR_SUMMARY_CHARS)
    expect(failed!.errorSummary).not.toContain('topsecret')
    expect(failed!.errorSummary).not.toContain('tok_live_abc123')
    expect(failed!.errorSummary).not.toContain('sk-secretvalue12345')
    runner.stop()
  })

  it('defaults timeout to 180s and separates timeout failure from external cancel abort', async () => {
    expect(DEFAULT_DREAM_TIMEOUT_MS).toBe(180_000)

    vi.useFakeTimers()
    const root = makeBrokerRoot()
    const now = () => new Date(Date.parse('2026-12-16T10:00:00.000Z'))
    const store = new HostAgentStore(root)
    const memoryStore = new HierarchicalMemoryStore(root, { now })
    store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-16T06:00:00.000Z', 'dev-host')
    store.appendArchiveDigest(DEVICE_HOST_ID, {
      at: '2026-12-16T09:50:00.000Z',
      kind: 'task',
      refId: 'task-hang',
      line: '自动归档 task-hang',
      projectPath: '/repo/app',
      autoArchived: true,
    })

    // 1) 外部 cancel() 应立即以 aborted 退出，不计入失败退避
    let notifyStarted!: () => void
    const started = new Promise<void>(resolve => {
      notifyStarted = resolve
    })
    const cancelRunner = createRunner({
      brokerRoot: root,
      store,
      memoryStore,
      now,
      streamImpl: () => {
        notifyStarted()
        return new Promise<LlmStreamResponse>(() => undefined)
      },
      options: { timeoutMs: 2_000 },
    })
    const cancelPromise = cancelRunner.triggerIfIdle('turn_idle')
    await started
    cancelRunner.cancel()
    const cancelRes = await cancelPromise
    expect(cancelRes?.aborted).toBe(true)
    const abortedEvent = readDreamScheduleTelemetry(root).find(e => e.outcome === 'aborted')
    expect(abortedEvent?.reason).toBe('aborted_during_llm')
    expect(abortedEvent?.errorCode).toBeUndefined()
    expect(readDreamWatermark(root, { kind: 'global' }).consecutiveFailures).toBe(0)
    cancelRunner.stop()

    // 2) 超时应由 createStreamAbortGuard 触发 failed_backoff 与 errorCode=timeout
    let notifyTimeoutStarted!: () => void
    const timeoutStarted = new Promise<void>(resolve => {
      notifyTimeoutStarted = resolve
    })
    const timeoutRunner = createRunner({
      brokerRoot: root,
      store,
      memoryStore,
      now,
      streamImpl: () => {
        notifyTimeoutStarted()
        return new Promise<LlmStreamResponse>(() => undefined)
      },
      options: { timeoutMs: 2_000 },
    })
    const timeoutPromise = timeoutRunner.triggerIfIdle('turn_idle')
    await timeoutStarted
    await vi.advanceTimersByTimeAsync(2_050)
    const timeoutRes = await timeoutPromise
    expect(timeoutRes?.ran).toBe(false)
    expect(timeoutRes?.aborted).toBeUndefined()
    expect(timeoutRes?.reason).toBe('failed_backoff')
    const timeoutEvent = readDreamScheduleTelemetry(root).find(e => e.outcome === 'failed')
    expect(timeoutEvent?.errorCode).toBe('timeout')
    expect(timeoutEvent?.errorSummary).toContain('超时')
    timeoutRunner.stop()
  })
})
