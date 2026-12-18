import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { HostAgentStateBoard, HostAgentTaskDigest } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { shouldSuppressEventByAttentionGate } from '../../hostAgent/attentionGate.js'
import type { HostControlEvent } from '../../hostAgent/eventBus.js'
import { HostOwnerGuard } from '../../hostAgent/ownerGuard.js'
import { RemoteTaskTracker } from '../../hostAgent/remoteTracker.js'
import { renderLayer2LiveStateBoard } from '../../hostAgent/stateProjection.js'
import { silentLogger } from '../../log.js'
import type { ChatMeta } from '../log.js'
import { handleMuteStallOp, handleRestartEngineOp } from './hostRuntimeDelivery.js'
import { createChatRuntime } from './replay.js'
import {
  createStallWatchdog,
  isReadonlyStallProbeAllowed,
  observeChatActivityEvent,
  type StallWatchdogInspectResult,
} from './stallWatchdog.js'
import type { ChatManagerOpsContext, ChatRuntime, TaskStalledNotice } from './types.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeMeta(overrides: Partial<ChatMeta> = {}): ChatMeta {
  const now = '2026-12-18T00:00:00.000Z'
  return {
    chatId: 'chat00000001',
    engine: 'claude',
    cwd: '/repo/demo',
    projectPath: '/repo/demo',
    mode: 'bypassPermissions',
    title: 'Demo Task',
    kind: 'task',
    taskIntent: 'execute',
    createdAt: now,
    updatedAt: now,
    configRev: 1,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

function makeInspect(
  meta: ChatMeta,
  overrides: Partial<StallWatchdogInspectResult['state']> = {},
): StallWatchdogInspectResult {
  return {
    meta,
    state: {
      turnState: 'running',
      pending: new Map(),
      questions: new Map(),
      runningTools: new Map(),
      lastSeq: 10,
      ...overrides,
    },
  }
}

function makeBoard(activeTasks: HostAgentTaskDigest[], generatedAt = '2026-12-18T00:25:00.000Z'): HostAgentStateBoard {
  return {
    generatedAt,
    scope: { kind: 'device' },
    activeTasks,
    pendingDecisions: [],
    enabledCronsCount: 0,
  }
}

describe('StallWatchdog & Activity Tracking', () => {
  it('enforces dual-tier thresholds (5m/15m no-tool, 8m/20m with-tool) and deduplicates per (chatId, turnId, level)', async () => {
    let nowMs = Date.parse('2026-12-18T00:00:00.000Z')
    const runtimes = new Map<string, ChatRuntime>()
    const knownTurnStates = new Map<string, string>()
    const stateChanges: string[] = []
    const stalled: TaskStalledNotice[] = []

    const rtNoTool = createChatRuntime('chat00000001')
    rtNoTool.connected = true
    observeChatActivityEvent(rtNoTool, 1, { type: 'turn_state', state: 'running' }, nowMs)
    runtimes.set(rtNoTool.chatId, rtNoTool)
    knownTurnStates.set(rtNoTool.chatId, 'running')

    const rtWithTool = createChatRuntime('chat00000002')
    rtWithTool.connected = true
    observeChatActivityEvent(rtWithTool, 1, { type: 'turn_state', state: 'running' }, nowMs)
    observeChatActivityEvent(
      rtWithTool,
      2,
      { type: 'tool_call', id: 'tc1', name: 'run_command', status: 'running', summary: 'x'.repeat(260) },
      nowMs,
    )
    runtimes.set(rtWithTool.chatId, rtWithTool)
    knownTurnStates.set(rtWithTool.chatId, 'running')

    const runningToolEntry = {
      type: 'tool_call' as const,
      id: 'tc1',
      name: 'run_command',
      status: 'running' as const,
      summary: 'pnpm test',
    }
    const watchdog = createStallWatchdog({
      root: '/tmp/unused',
      logger: silentLogger,
      now: () => new Date(nowMs),
      runtimes,
      knownTurnStates,
      isStopping: () => false,
      recoverAfterHostDeath: vi.fn(async () => undefined),
      onStallStateChanged: id => stateChanges.push(id),
      onTaskStalled: n => stalled.push(n),
      inspectChat: async id =>
        id === rtNoTool.chatId
          ? makeInspect(makeMeta({ chatId: id }))
          : makeInspect(makeMeta({ chatId: id }), { runningTools: new Map([['tc1', runningToolEntry]]) }),
    })

    // 4m59s: neither warns
    nowMs += 4 * 60_000 + 59_000
    await watchdog.scanOnce()
    expect(rtNoTool.stallLevel).toBe('none')
    expect(rtWithTool.stallLevel).toBe('none')

    // 5m00s: no-tool enters warn (UI only, no Bot wakeup); with-tool still none
    nowMs += 1_000
    await watchdog.scanOnce()
    await watchdog.scanOnce() // dedupe check
    expect(rtNoTool.stallLevel).toBe('warn')
    expect(rtWithTool.stallLevel).toBe('none')
    expect(stateChanges.filter(id => id === rtNoTool.chatId)).toHaveLength(1)
    expect(stalled).toHaveLength(0)

    // 8m00s: with-tool enters warn, activeToolSummary truncated <= 200
    nowMs += 3 * 60_000
    await watchdog.scanOnce()
    expect(rtWithTool.stallLevel).toBe('warn')
    expect((rtWithTool.activeToolSummary ?? '').length).toBeLessThanOrEqual(200)
    expect(stalled).toHaveLength(0)

    // 15m00s: no-tool enters critical -> fires onTaskStalled once
    nowMs += 7 * 60_000
    await watchdog.scanOnce()
    await watchdog.scanOnce()
    expect(rtNoTool.stallLevel).toBe('critical')
    expect(rtWithTool.stallLevel).toBe('warn')
    expect(stalled).toHaveLength(1)
    expect(stalled[0]?.chatId).toBe(rtNoTool.chatId)

    // 20m00s: with-tool enters critical -> fires onTaskStalled once
    nowMs += 5 * 60_000
    await watchdog.scanOnce()
    expect(rtWithTool.stallLevel).toBe('critical')
    expect(stalled).toHaveLength(2)
    expect(stalled[1]?.chatId).toBe(rtWithTool.chatId)
    expect(stalled[1]?.activeToolSummary).toBeDefined()
  })

  it('exempts pending approval/question cards, resets stallLevel on new events, and recovers dead host', async () => {
    let nowMs = Date.parse('2026-12-18T00:00:00.000Z')
    const runtimes = new Map<string, ChatRuntime>()
    const knownTurnStates = new Map<string, string>()
    const recover = vi.fn(async () => undefined)
    const stalled: TaskStalledNotice[] = []

    const rt = createChatRuntime('chat00000003')
    rt.connected = true
    observeChatActivityEvent(rt, 1, { type: 'turn_state', state: 'running' }, nowMs)
    runtimes.set(rt.chatId, rt)
    knownTurnStates.set(rt.chatId, 'running')

    let hasQuestion = true
    const watchdog = createStallWatchdog({
      root: '/tmp/unused',
      logger: silentLogger,
      now: () => new Date(nowMs),
      runtimes,
      knownTurnStates,
      isStopping: () => false,
      recoverAfterHostDeath: recover,
      onStallStateChanged: vi.fn(),
      onTaskStalled: n => stalled.push(n),
      inspectChat: async id =>
        makeInspect(makeMeta({ chatId: id }), {
          questions: hasQuestion ? new Map([['req1', {} as never]]) : new Map(),
        }),
    })

    // 25m waiting on question card -> strictly exempt
    nowMs += 25 * 60_000
    await watchdog.scanOnce()
    expect(rt.stallLevel).toBe('none')
    expect(stalled).toHaveLength(0)

    // Question answered; 6m later -> warn; then text_delta arrives -> resets stallLevel to none
    hasQuestion = false
    nowMs += 6 * 60_000
    await watchdog.scanOnce()
    expect(rt.stallLevel).toBe('warn')

    const res = observeChatActivityEvent(rt, 5, { type: 'text_delta', text: 'progress' }, nowMs + 1_000)
    expect(res.summaryDirty).toBe(true)
    expect(rt.stallLevel).toBe('none')
    expect(rt.stalledSinceMs).toBeNull()

    // Host disconnects -> triggers recoverAfterHostDeath
    rt.connected = false
    await watchdog.scanOnce()
    expect(recover).toHaveBeenCalledWith(rt)
  })

  it.each([
    ['execute (never allowed)', { taskIntent: 'execute' as const }, false],
    ['execute with readonly=true (still never allowed)', { taskIntent: 'execute' as const, workspace: { readonly: true } }, false],
    ['ops (never allowed)', { taskIntent: 'ops' as const }, false],
    ['explore (allowed)', { taskIntent: 'explore' as const }, true],
    ['plan (allowed)', { taskIntent: 'plan' as const }, true],
    ['readonly without execute/ops (allowed)', { workspace: { readonly: true } }, true],
  ])('readonly probe policy for %s', (_label, metaShape, expected) => {
    expect(isReadonlyStallProbeAllowed(metaShape)).toBe(expected)
  })

  it('respects muteStall for current turn and triggers readonly probe at most once per turn (never for execute)', async () => {
    let nowMs = Date.parse('2026-12-18T00:00:00.000Z')
    const runtimes = new Map<string, ChatRuntime>()
    const knownTurnStates = new Map<string, string>()
    const probed: string[] = []
    const stalled: TaskStalledNotice[] = []

    const rtPlan = createChatRuntime('chat00000004')
    rtPlan.connected = true
    observeChatActivityEvent(rtPlan, 1, { type: 'turn_state', state: 'running' }, nowMs)
    runtimes.set(rtPlan.chatId, rtPlan)
    knownTurnStates.set(rtPlan.chatId, 'running')

    const rtExec = createChatRuntime('chat00000005')
    rtExec.connected = true
    observeChatActivityEvent(rtExec, 1, { type: 'turn_state', state: 'running' }, nowMs)
    rtExec.stallMutedTurnId = rtExec.currentTurnId
    runtimes.set(rtExec.chatId, rtExec)
    knownTurnStates.set(rtExec.chatId, 'running')

    const watchdog = createStallWatchdog({
      root: '/tmp/unused',
      logger: silentLogger,
      now: () => new Date(nowMs),
      runtimes,
      knownTurnStates,
      isStopping: () => false,
      recoverAfterHostDeath: vi.fn(async () => undefined),
      onStallStateChanged: vi.fn(),
      onTaskStalled: n => stalled.push(n),
      sendReadonlyProbe: async (chatId, turnId) => { probed.push(`${chatId}:${turnId}`) },
      inspectChat: async id =>
        makeInspect(makeMeta({ chatId: id, taskIntent: id === rtPlan.chatId ? 'plan' : 'execute' })),
      options: { enableReadonlyProbe: true },
    })

    nowMs += 6 * 60_000
    await watchdog.scanOnce()
    expect(probed).toEqual(['chat00000004:t1'])

    // Even at 16m: plan is not probed a second time; muted exec does not emit onTaskStalled
    nowMs += 10 * 60_000
    await watchdog.scanOnce()
    expect(probed).toEqual(['chat00000004:t1'])
    expect(stalled.map(s => s.chatId)).toEqual(['chat00000004'])
  })

  it('passes task.stalled through AttentionGate, OwnerGuard, RemoteTaskTracker, and StateProjection', async () => {
    const runningDigest: HostAgentTaskDigest = {
      chatId: 'chat00000006',
      title: 'Long Build',
      engine: 'claude',
      projectPath: '/repo/demo',
      turnState: 'running',
      prNumber: 42,
      prState: 'open',
      autoMerge: true,
      ciState: 'running',
      deliveryPhase: 'watching',
      runningSince: '2026-12-18T00:00:00.000Z',
      lastActivityAt: '2026-12-18T00:05:00.000Z',
      stallLevel: 'critical',
      stalledSince: '2026-12-18T00:20:00.000Z',
      activeToolSummary: 'run_command: pnpm test',
      updatedAt: '2026-12-18T00:05:00.000Z',
    }
    const board = makeBoard([runningDigest], '2026-12-18T00:25:00.000Z')

    // 1. AttentionGate must NOT swallow task.stalled even with autoHandledByDeliveryOrCi=true
    const ev: HostControlEvent = {
      scope: { kind: 'device' },
      source: 'task.stalled',
      chatId: runningDigest.chatId,
      projectPath: '/repo/demo',
      summary: 'stalled',
      autoHandledByDeliveryOrCi: true,
      at: '2026-12-18T00:25:00.000Z',
    }
    expect(shouldSuppressEventByAttentionGate(ev, board)).toBe(false)
    expect(shouldSuppressEventByAttentionGate({ ...ev, deviceId: 'dev-remote' }, makeBoard([]))).toBe(false)

    // 2. StateProjection renders stall tag with silent minutes and tool summary
    const rendered = renderLayer2LiveStateBoard({ board, crons: [] })
    expect(rendered).toContain('[疑似卡死 · 已静默 20m · 等待工具: run_command: pnpm test]')

    // 3. OwnerGuard suppresses local task.stalled when remote owner is online, takes over when offline past grace
    const guardOnline = new HostOwnerGuard({ selfDeviceId: 'dev-worker', hasActivePeer: () => true })
    const orch = { deviceId: 'dev-master', hostId: 'device-self', boundAt: '2026-12-18T00:00:00.000Z' }
    expect(guardOnline.shouldSuppressLocalWakeup(orch, 'task.stalled')).toEqual({ suppress: true, failoverTakeover: false })

    const guardOffline = new HostOwnerGuard({
      selfDeviceId: 'dev-worker',
      hasActivePeer: () => false,
      graceMs: 1_000,
      now: () => new Date('2026-12-18T00:05:00.000Z'),
    })
    expect(guardOffline.shouldSuppressLocalWakeup(orch, 'task.stalled')).toEqual({ suppress: false, failoverTakeover: true })

    // 4. RemoteTaskTracker forwards remote critical stall from board overlay with deduplication
    const dir = mkdtempSync(join(tmpdir(), 'stall-remote-'))
    tempDirs.push(dir)
    const forwarded: HostControlEvent[] = []
    const tracker = new RemoteTaskTracker({
      brokerRoot: dir,
      stateDir: dir,
      cluster: {
        selfDeviceId: 'dev-master',
        resolveHostname: () => 'worker-1',
        invalidatePeerCache: vi.fn(),
        getRemoteBoard: vi.fn(async () => ({ hostname: 'worker-1', board })),
      } as never,
      getPeerPool: () => ({ isOnline: () => true } as never),
      onControlEvent: e => forwarded.push(e),
      now: () => new Date('2026-12-18T00:25:00.000Z'),
    })
    tracker.track({ deviceId: 'dev-worker', chatId: runningDigest.chatId, projectPath: '/repo/demo', relation: 'owner' })
    await tracker.collectBoardOverlay()
    await tracker.collectBoardOverlay() // deduped
    expect(forwarded.filter(e => e.source === 'task.stalled')).toHaveLength(1)
    expect(forwarded[0]?.summary).toContain('run_command: pnpm test')
    tracker.stop()
  })

  it('handles chat.muteStall and chat.restartEngine control ops', async () => {
    const rt = createChatRuntime('chat00000007')
    rt.currentTurnId = 't99'
    const notifyChatsChanged = vi.fn()
    const restartHostEngine = vi.fn(async () => true)
    const ctx = {
      requireMeta: async () => makeMeta({ chatId: 'chat00000007' }),
      runtimeFor: () => rt,
      listSummaryCache: new Map(),
      notifyChatsChanged,
      restartHostEngine,
    } as unknown as ChatManagerOpsContext

    const muteRes = await handleMuteStallOp(ctx, { chatId: 'chat00000007' })
    expect(muteRes).toEqual({ muted: true, turnId: 't99' })
    expect(rt.stallMutedTurnId).toBe('t99')

    const restartRes = await handleRestartEngineOp(ctx, { chatId: 'chat00000007' }, () => undefined)
    expect(restartRes).toEqual({ restarted: true })
    expect(restartHostEngine).toHaveBeenCalledWith(rt)
    expect(notifyChatsChanged).toHaveBeenCalledTimes(2)
  })
})
