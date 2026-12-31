import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { HostAgentStateBoard, HostAgentTranscriptEntry } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { silentLogger } from '../log.js'
import { DEFAULT_IDLE_COMPRESS_MIN_TOKENS, selectIdleCompressionRanges } from './idleCompression.js'
import { HostAgentManager } from './manager.js'
import {
  composeImmutableTurnPayload,
  extractCompactLiveBoardSnapshot,
  extractStaticTopologyFromBoard,
  renderCompactLiveBoardBaseline,
  renderCompactLiveBoardDelta,
} from './stateDelta.js'
import { buildLayer0SystemPrefix } from './stateProjection.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE } from './store.js'
import type { HostToolsBackend } from './tools.js'
import { executeHostTurn } from './turnRunner.js'
import type { LlmMessage, LlmStreamRequest, LlmStreamResponse } from './types.js'
import { ensureAlternatingMessagesImmutable } from './wireJournal.js'

const MOCK_ROUTE: ResolvedHostLlmRoute = {
  providerId: 'mock',
  providerName: 'mock',
  protocol: 'anthropic-messages',
  endpointUrl: 'http://127.0.0.1:9999/v1/messages',
  apiKey: 'test-key',
  model: 'claude-test',
  contextWindow: 200_000,
}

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

function makeBoard(overrides: Partial<HostAgentStateBoard> = {}): HostAgentStateBoard {
  return {
    scope: { kind: 'device' },
    generatedAt: '2026-12-28T10:00:00.000Z',
    enabledCronsCount: 2,
    projectOverviews: [
      {
        hostId: 'device',
        projectPath: '/repo/alpha',
        vcsKind: 'git-remote',
        remoteProvider: 'github',
        remoteRepo: 'org/alpha',
        scmBound: true,
        activeTasks: 1,
        blockedDecisions: 0,
        enabledCrons: 2,
      },
      {
        hostId: 'device',
        projectPath: '/repo/cold',
        vcsKind: 'git-local',
        activeTasks: 0,
        blockedDecisions: 0,
        enabledCrons: 0,
      },
    ],
    clusterDevices: [
      {
        deviceId: 'dev-self',
        hostname: 'local-host',
        role: 'root',
        online: true,
        isSelf: true,
        supportsRemoteHost: true,
        canDispatch: true,
        managedProjectsCount: 2,
        activeTasksCount: 1,
        blockedDecisionsCount: 0,
        engines: ['agy'],
      },
      {
        deviceId: 'dev-remote',
        hostname: 'gpu-node',
        role: 'member',
        online: true,
        isSelf: false,
        supportsRemoteHost: true,
        canDispatch: true,
        managedProjectsCount: 1,
        activeTasksCount: 0,
        blockedDecisionsCount: 0,
        engines: ['codex', 'agy'],
      },
    ],
    activeTasks: [
      {
        chatId: 't-1',
        projectPath: '/repo/alpha',
        title: '修复上下文稳态',
        engine: 'agy',
        turnState: 'running',
        branch: 'feat/fix',
        workspaceMode: 'worktree',
        vcsKind: 'git-remote',
        prNumber: 101,
        prState: 'open',
        ciState: 'pending',
        updatedAt: '2026-12-28T10:00:00.000Z',
      },
    ],
    pendingDecisions: [],
    ...overrides,
  }
}

describe('HostAgent immutable prefix, Layer 0 static topology & state delta', () => {
  it('keeps Layer 0 static topology byte-identical when dynamic counts or generatedAt change', () => {
    const boardA = makeBoard({ generatedAt: '2026-12-28T10:00:00.000Z' })
    const boardB = makeBoard({
      generatedAt: '2026-12-28T10:05:30.000Z',
      projectOverviews: boardA.projectOverviews!.map(p => ({
        ...p,
        activeTasks: p.activeTasks + 5,
        blockedDecisions: 2,
        enabledCrons: 9,
      })),
      clusterDevices: boardA.clusterDevices!.map(d => ({
        ...d,
        online: false,
        activeTasksCount: 99,
      })),
    })

    const ws = { allowedRoots: ['/repo', '/home/user'], deviceWorkspaceReady: true }
    const prefixA = buildLayer0SystemPrefix({
      scope: { kind: 'device' },
      staticTopology: extractStaticTopologyFromBoard(boardA, ws),
    })
    const prefixB = buildLayer0SystemPrefix({
      scope: { kind: 'device' },
      staticTopology: extractStaticTopologyFromBoard(boardB, ws),
    })

    expect(prefixA).toBe(prefixB)
    expect(prefixA).toContain('### 托管项目拓扑 (2)')
    expect(prefixA).toContain('/repo/alpha | Git远端(github:org/alpha, PR/CI可用)')
    expect(prefixA).toContain('### 集群静态节点表 (1)')
    expect(prefixA).toContain('[gpu-node|dev-remote] 角色:member | 引擎:agy,codex')
    expect(prefixA).not.toContain('活跃:')
    expect(prefixA).not.toContain('online')
    expect(prefixA).not.toContain('2026-12-28')
  })

  it('renders compact baseline (<=1.2KB, no generatedAt/crons/digests), 0-byte unchanged delta, and minimal state diff', () => {
    const board1 = makeBoard()
    const snap1 = extractCompactLiveBoardSnapshot(board1)
    const baseline = renderCompactLiveBoardBaseline(snap1)

    expect(baseline).toContain('【状态基线】')
    expect(baseline).toContain('t-1 | [alpha] | 修复上下文稳态 | running | PR#101(open) CI:pending')
    expect(baseline).not.toContain('2026-12-28')
    expect(baseline).not.toContain('定时/事件任务')
    expect(baseline).not.toContain('已归档里程碑')
    expect(Buffer.byteLength(baseline, 'utf8')).toBeLessThanOrEqual(1_200)

    // No substantive change -> 0 bytes injected
    const snap1Same = extractCompactLiveBoardSnapshot(
      makeBoard({ generatedAt: '2026-12-28T10:10:00.000Z' }),
    )
    const noChange = composeImmutableTurnPayload({
      effectivePayload: '继续推进',
      snapshot: snap1Same,
      prevSnapshot: snap1,
    })
    expect(noChange.stateBlock).toBe('')
    expect(noChange.payload).toBe('继续推进')
    expect(noChange.isBaseline).toBe(false)

    // Substantive change -> concise delta only
    const board2 = makeBoard({
      activeTasks: [
        {
          ...board1.activeTasks[0]!,
          turnState: 'idle',
          ciState: 'passed',
        },
        {
          chatId: 't-2',
          projectPath: '/repo/alpha',
          title: '补齐单测',
          engine: 'agy',
          turnState: 'running',
          workspaceMode: 'inplace',
          taskIntent: 'explore',
          updatedAt: '2026-12-28T10:02:00.000Z',
        },
      ],
    })
    const snap2 = extractCompactLiveBoardSnapshot(board2)
    const delta = renderCompactLiveBoardDelta(snap1, snap2)
    expect(delta.isBaseline).toBe(false)
    expect(delta.text).toContain('【状态变更】')
    expect(delta.text).toContain('~ [任务] t-1 | [alpha] | 修复上下文稳态 | idle | PR#101(open) CI:passed')
    expect(delta.text).toContain('+ [任务] t-2 | [alpha] | 补齐单测 | running | explore')
    expect(Buffer.byteLength(delta.text, 'utf8')).toBeLessThan(400)
  })

  it('never mutates prior user messages and keeps user_tool_results -> user wire-exact without fake interruption message', () => {
    const u1: LlmMessage = { role: 'user', content: '第一轮消息' }
    const u2: LlmMessage = { role: 'user', content: '第二轮消息' }
    const out = ensureAlternatingMessagesImmutable([u1, u2])
    expect(out).toHaveLength(3)
    expect(out[0]).toEqual(u1)
    expect(out[1]).toEqual({ role: 'assistant', text: '（上一轮未生成回复）', toolCalls: [] })
    expect(out[2]).toEqual(u2)

    // Steer / 强制收尾：user_tool_results 后紧跟 user 合法透传，绝不插入虚假「（上一轮中断）」
    const steerSeq: LlmMessage[] = [
      { role: 'user', content: '查状态' },
      { role: 'assistant', text: '', toolCalls: [{ callId: 'c1', name: 'list_tasks', input: {}, rawInputJson: '{}' }] },
      { role: 'user_tool_results', results: [{ callId: 'c1', name: 'list_tasks', content: '[]' }] },
      { role: 'user', content: '顺便看下 PR' },
      { role: 'assistant', text: '已合并处理。', toolCalls: [] },
    ]
    const preserved = ensureAlternatingMessagesImmutable(steerSeq)
    expect(preserved).toEqual(steerSeq)
    expect(JSON.stringify(preserved)).not.toContain('上一轮中断')
  })

  it('preserves executed tool trajectory on mid-turn error instead of overwriting with empty wireTurn', async () => {
    const brokerRoot = makeTempDir('starhive-error-tool-preserve-')
    const capturedReqs: LlmMessage[][] = []
    let callIdx = 0

    const manager = new HostAgentManager({
      brokerRoot,
      getChat: () => null,
      listManagedProjects: () => ['/repo/alpha'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      idleCompression: { enabled: false },
      turnRetry: { retryDelaysMs: [] },
      logger: silentLogger,
      streamImpl: async (_route, req) => {
        capturedReqs.push(structuredClone(req.messages))
        callIdx += 1
        if (callIdx === 1) {
          return {
            text: '先查一下状态快照。',
            toolCalls: [{ callId: 'c-snap', name: 'get_state_snapshot', input: { section: 'overview' }, rawInputJson: '{"section":"overview"}' }],
            stopReason: 'tool_use',
            usage: { inputTokens: 200, outputTokens: 30 },
          }
        }
        if (callIdx === 2) {
          throw new Error('simulated step-2 upstream failure')
        }
        return {
          text: '看到上一轮已执行 get_state_snapshot，不再重复。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 300, outputTokens: 30 },
        }
      },
    })

    try {
      const failedTurn = await manager.sendUserMessageAndWait({ kind: 'device' }, '执行一次巡检')
      expect(failedTurn.ok).toBe(false)
      // 异常前已执行过工具：不得写入空 extra=[] 的残缺 wireTurn 覆盖 partialEntry
      expect(manager.store.readWireJournal(DEVICE_HOST_ID)).toEqual([])

      const nextTurn = await manager.sendUserMessageAndWait({ kind: 'device' }, '继续')
      expect(nextTurn.ok).toBe(true)
      const nextSerialized = JSON.stringify(capturedReqs[2])
      expect(nextSerialized).toContain('get_state_snapshot')
      expect(nextSerialized).toContain('先查一下状态快照')
    } finally {
      manager.stop()
    }
  })

  it('guarantees 100% byte-identical wire prefix across 6 mixed turns (tool_use, event, replyTo, error, unchanged) and controlled single reset on compression', async () => {
    const brokerRoot = makeTempDir('starhive-wire-replay-')

    const capturedReqs: Array<{ systemPrefix: string; messages: LlmMessage[] }> = []
    let streamCall = 0
    let failNextCall = false

    const manager = new HostAgentManager({
      brokerRoot,
      getChat: () => null,
      listManagedProjects: () => ['/repo/alpha', '/repo/cold'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      idleCompression: { enabled: false },
      turnRetry: { retryDelaysMs: [] },
      logger: silentLogger,
      streamImpl: async (_route, req: LlmStreamRequest): Promise<LlmStreamResponse> => {
        capturedReqs.push({
          systemPrefix: req.systemPrefix,
          messages: structuredClone(req.messages),
        })
        streamCall += 1
        if (failNextCall) {
          failNextCall = false
          throw new Error('simulated upstream network drop')
        }
        // Turn 2: 2-step tool call (get_state_snapshot crons + overview)
        if (streamCall === 2) {
          return {
            text: '先查一下概览和定时任务。',
            toolCalls: [
              {
                callId: 'call-ov',
                name: 'get_state_snapshot',
                input: { section: 'overview' },
                rawInputJson: '{"section":"overview"}',
              },
              {
                callId: 'call-cron',
                name: 'get_state_snapshot',
                input: { section: 'crons' },
                rawInputJson: '{"section":"crons"}',
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 400, outputTokens: 60 },
          }
        }
        return {
          text: `回复第 ${streamCall} 次调用`,
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 500, outputTokens: 40, cacheReadTokens: 300 },
        }
      },
    })

    try {
      // Turn 1: 普通 user 对话（首轮输出基线）
      const t1 = await manager.sendUserMessageAndWait({ kind: 'device' }, '你好，先看看当前状态')
      expect(t1.ok).toBe(true)
      const req1 = capturedReqs[0]!
      const afterTurn1: LlmMessage[] = [
        ...req1.messages,
        { role: 'assistant', text: '回复第 1 次调用', toolCalls: [] },
      ]

      // Turn 2: 多步 tool_use / tool_result（同时验证 crons & overview 按需 Pull）
      const t2 = await manager.sendUserMessageAndWait({ kind: 'device' }, '帮我查一下概览和定时任务')
      expect(t2.ok).toBe(true)
      const req2Step1 = capturedReqs[1]!
      const req2Step2 = capturedReqs[2]!
      // Turn 2 前缀与 Turn 1 结束时 100% 字节级一致（0-rebase）
      expect(req2Step1.systemPrefix).toBe(req1.systemPrefix)
      expect(req2Step1.messages.slice(0, afterTurn1.length)).toEqual(afterTurn1)
      // 校验 tool_result 包含 overview 与 crons 结果
      const toolResultMsg = req2Step2.messages.find(m => m.role === 'user_tool_results')
      expect(toolResultMsg?.role).toBe('user_tool_results')
      if (toolResultMsg?.role === 'user_tool_results') {
        expect(toolResultMsg.results.find(r => r.callId === 'call-ov')?.content).toContain('activeTasksCount')
        expect(toolResultMsg.results.find(r => r.callId === 'call-cron')?.content).toContain('"jobs"')
      }
      const afterTurn2: LlmMessage[] = [
        ...req2Step2.messages,
        { role: 'assistant', text: '回复第 3 次调用', toolCalls: [] },
      ]

      // Turn 3: 带 replyTo 的 user 对话（验证 Turn 2 完整 tool_use/tool_result 字节原样保留，未次轮折叠）
      const t3 = await manager.sendUserMessageAndWait(
        { kind: 'device' },
        '基于刚才的结论继续',
        undefined,
        undefined,
        {
          replyToSeq: 1,
          quotedRole: 'user',
          quotedExcerpt: '你好，先看看当前状态',
        },
      )
      expect(t3.ok).toBe(true)
      const req3 = capturedReqs[3]!
      expect(req3.systemPrefix).toBe(req1.systemPrefix)
      expect(req3.messages.slice(0, afterTurn2.length)).toEqual(afterTurn2)
      const afterTurn3: LlmMessage[] = [
        ...req3.messages,
        { role: 'assistant', text: '回复第 4 次调用', toolCalls: [] },
      ]

      // Turn 4: 上游报错无回复（不改写旧前缀）
      failNextCall = true
      const t4 = await manager.sendUserMessageAndWait({ kind: 'device' }, '这一轮会触发报错')
      expect(t4.ok).toBe(false)
      const req4 = capturedReqs[4]!
      expect(req4.messages.slice(0, afterTurn3.length)).toEqual(afterTurn3)

      // Turn 5: 报错后继续追问且状态无变化（验证 Turn 4 旧 user 未被拼接改写，且本轮状态注入 0 字节）
      const t5 = await manager.sendUserMessageAndWait({ kind: 'device' }, '重试一下，状态没变')
      expect(t5.ok).toBe(true)
      const req5 = capturedReqs[5]!
      expect(req5.messages.slice(0, req4.messages.length)).toEqual(req4.messages)
      const tail5 = req5.messages[req5.messages.length - 1]
      expect(tail5).toEqual({ role: 'user', content: '重试一下，状态没变' })

      // Turn 6: 触发手动压缩后，仅发生 1 次受控重置，随后新轮次恢复 0-rebase
      await manager.compressNow({ kind: 'device' })
      const t6 = await manager.sendUserMessageAndWait({ kind: 'device' }, '压缩后的第一轮')
      expect(t6.ok).toBe(true)
      const req6 = capturedReqs[capturedReqs.length - 1]!
      const afterTurn6: LlmMessage[] = [
        ...req6.messages,
        { role: 'assistant', text: t6.text, toolCalls: [] },
      ]
      // 压缩把旧基线压掉后，Turn 6 自动补齐一次紧凑基线
      const tail6 = req6.messages[req6.messages.length - 1]
      expect(tail6?.role === 'user' && tail6.content.includes('【状态基线】')).toBe(true)

      const t7 = await manager.sendUserMessageAndWait({ kind: 'device' }, '压缩后的第二轮')
      expect(t7.ok).toBe(true)
      const req7 = capturedReqs[capturedReqs.length - 1]!
      expect(req7.messages.slice(0, afterTurn6.length)).toEqual(afterTurn6)

      // 清空上下文后 Wire Journal 清零，新会话首轮重新输出基线
      await manager.clearContext({ kind: 'device' })
      const t8 = await manager.sendUserMessageAndWait({ kind: 'device' }, '新会话第一轮')
      expect(t8.ok).toBe(true)
      const req8 = capturedReqs[capturedReqs.length - 1]!
      expect(req8.messages).toHaveLength(1)
      expect(req8.messages[0]?.role).toBe('user')
      if (req8.messages[0]?.role === 'user') {
        expect(req8.messages[0].content).toContain('【状态基线】')
      }
    } finally {
      manager.stop()
    }
  })

  it('keeps Layer 0 byte-identical across 5 consecutive event turns mixed with user turns without duplicating rules into wireJournal', async () => {
    const brokerRoot = makeTempDir('starhive-event-wire-slim-')
    const capturedReqs: Array<{ systemPrefix: string; messages: LlmMessage[] }> = []
    let turnEndCount = 0

    const manager = new HostAgentManager({
      brokerRoot,
      getChat: () => null,
      listManagedProjects: () => ['/repo/alpha'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: body => {
        if (body.event.type === 'turn_end') turnEndCount += 1
        return true
      },
      eventCoalesceWindowMs: 10,
      idleCompression: { enabled: false },
      turnRetry: { retryDelaysMs: [] },
      logger: silentLogger,
      streamImpl: async (_route, req: LlmStreamRequest): Promise<LlmStreamResponse> => {
        capturedReqs.push({
          systemPrefix: req.systemPrefix,
          messages: structuredClone(req.messages),
        })
        return {
          text: `收到第 ${capturedReqs.length} 轮`,
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 300, outputTokens: 20, cacheReadTokens: 250 },
        }
      },
    })

    const waitForTurnEnds = async (target: number) => {
      const deadline = Date.now() + 5_000
      while (turnEndCount < target) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${target} turn_end events (got ${turnEndCount})`)
        await new Promise(resolve => setTimeout(resolve, 15))
      }
    }

    try {
      // 1 轮普通 user 对话
      const userTurn = await manager.sendUserMessageAndWait(DEVICE_HOST_SCOPE, '先同步一下上下文')
      expect(userTurn.ok).toBe(true)
      expect(capturedReqs).toHaveLength(1)

      // 连续 5 轮生产路径 event Turn（经 managerHelpers 自带【后台聚合事件通知】包头）
      for (let i = 1; i <= 5; i += 1) {
        const expectedEnds = turnEndCount + 1
        manager.publishControlEvent({
          scope: DEVICE_HOST_SCOPE,
          source: 'task.ci_failed',
          projectPath: '/repo/alpha',
          summary: `第 ${i} 轮 CI 巡检通知`,
          dedupeKey: `ci-event-${i}`,
          at: `2026-12-30T10:0${i}:00.000Z`,
        })
        await waitForTurnEnds(expectedEnds)
      }

      // 再穿插 1 轮 user 对话，验证 user/event 间 Layer 0 100% 共享
      const tailUserTurn = await manager.sendUserMessageAndWait(DEVICE_HOST_SCOPE, '确认上述 5 条事件已收悉')
      expect(tailUserTurn.ok).toBe(true)
      expect(capturedReqs).toHaveLength(7)

      const basePrefix = capturedReqs[0]!.systemPrefix
      expect(basePrefix).toContain('8. 事件轮次（【后台聚合事件通知】/【后台事件轮次】）')
      expect(basePrefix).not.toContain('event Turn 专属归档与 L0 自主约束随事件轮次注入')
      for (const req of capturedReqs) {
        expect(req.systemPrefix).toBe(basePrefix)
        for (const msg of req.messages) {
          if (msg.role === 'user') {
            expect(msg.content).not.toContain('【事件轮次专属约束')
            expect(msg.content).not.toContain('【后台事件轮次】')
          }
        }
      }

      // 校验 wireJournal 中 5 条事件轮次均无重复规则长文，也未向已有包头追加【后台事件轮次】
      const wireTurns = manager.store.readWireJournal(DEVICE_HOST_ID)
      expect(wireTurns).toHaveLength(7)
      const eventWireTexts = wireTurns.slice(1, 6).map(w => {
        const first = w.messages[0]
        return first?.role === 'user' ? first.content : ''
      })
      for (const text of eventWireTexts) {
        expect(text).toContain('【后台聚合事件通知】')
        expect(text).not.toContain('【后台事件轮次】')
        expect(text).not.toContain('【事件轮次专属约束')
      }

      // 直接调用 executeHostTurn({ origin: 'event' }) 且无【后台聚合事件通知】包头时，仅补充 8 字轻标记
      const directCaptured: Array<{ systemPrefix: string; messages: LlmMessage[] }> = []
      const noopAsync = async () => ({ ok: true })
      const stubBackend = {
        getStateBoard: async () => makeBoard(),
        listManagedProjects: () => ['/repo/alpha'],
        listCrons: () => ({ jobs: [], recentRuns: [] }),
        compressHistory: () => ({ spans: 0 }),
      } as unknown as HostToolsBackend
      const meta = manager.store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-30T10:10:00.000Z')
      const entry = manager.store.appendTranscriptEntry(meta, {
        at: '2026-12-30T10:10:00.000Z',
        kind: 'system_event',
        source: 'direct.event',
        summary: '直接注入的轻量事件正文',
      })
      const directRes = await executeHostTurn(
        {
          store: manager.store,
          memoryStore: manager.memoryStore,
          confirmations: manager.confirmations,
          taskBridge: manager.getTaskBridge(),
          buildStateBoard: async () => makeBoard(),
          listManagedProjects: () => ['/repo/alpha'],
          now: () => new Date('2026-12-30T10:10:00.000Z'),
          isStopped: () => false,
          ensureMeta: () => meta,
          resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
          listCrons: () => [],
          buildToolsBackend: () => stubBackend,
          buildSummary: async () => ({ ...(await noopAsync()) }) as never,
          emit: () => {},
          setTurnState: () => {},
          getTurnState: () => 'running',
          registerAbort: () => {},
          clearAbort: () => {},
          streamImpl: async (_route, req) => {
            directCaptured.push({
              systemPrefix: req.systemPrefix,
              messages: structuredClone(req.messages),
            })
            return {
              text: '已处理直接事件',
              toolCalls: [],
              stopReason: 'end_turn',
              usage: { inputTokens: 120, outputTokens: 10 },
            }
          },
        },
        {
          hostId: DEVICE_HOST_ID,
          scope: DEVICE_HOST_SCOPE,
          origin: 'event',
          payloadText: '直接注入的轻量事件正文',
          currentSeq: entry.seq,
        },
      )
      expect(directRes).toEqual({ ok: true, text: '已处理直接事件' })
      expect(directCaptured).toHaveLength(1)
      const directLast = directCaptured[0]!.messages.at(-1)
      expect(directLast?.role).toBe('user')
      if (directLast?.role === 'user') {
        expect(directLast.content).toContain('【后台事件轮次】\n\n直接注入的轻量事件正文')
        expect(directLast.content).not.toContain('【事件轮次专属约束')
      }
    } finally {
      manager.stop()
    }
  })

  it('sets DEFAULT_IDLE_COMPRESS_MIN_TOKENS to 6,000 for steady-state control', () => {
    expect(DEFAULT_IDLE_COMPRESS_MIN_TOKENS).toBe(6_000)
    // ~3,600 tokens of history stays below 6,000 threshold
    const entries: HostAgentTranscriptEntry[] = Array.from({ length: 14 }, (_, idx) =>
      idx % 2 === 0
        ? {
            seq: idx + 1,
            at: '2026-12-28T10:00:00.000Z',
            kind: 'user' as const,
            text: '中文历史对话内容记录。'.repeat(20),
          }
        : {
            seq: idx + 1,
            at: '2026-12-28T10:00:00.000Z',
            kind: 'assistant' as const,
            origin: 'user' as const,
            text: '中文历史对话内容记录。'.repeat(20),
          },
    )
    const sel = selectIdleCompressionRanges(entries, [])
    expect(sel.estimatedTokens).toBeGreaterThan(2_000)
    expect(sel.estimatedTokens).toBeLessThan(6_000)
    expect(sel.eligible).toBe(false)
  })
})
