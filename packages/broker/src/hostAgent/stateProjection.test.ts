import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { HostAgentStateBoard } from '@starhive/protocol'

import { dedupeTaskDetailDelivery } from '../shared/textSlice.js'
import { buildPrunedLlmMessages } from './contextPruner.js'
import { buildDeviceHostSummary } from './managerHelpers.js'
import { buildLayer0SystemPrefix, renderLayer2LiveStateBoard } from './stateProjection.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE, HostAgentStore } from './store.js'
import {
  computeContiguousCompressedEndSeq,
  isZeroCacheDegraded,
  parseHostCacheDiagnostics,
  readTranscriptTailPage,
  summarizeHostCacheDiagnostics,
  updateHostCacheDiagnostics,
  type ArchiveDigestRecord,
} from './storeHelpers.js'
import { useTempRoots } from './testFixtures.js'
import { recordHostCacheUsageAndAlert } from './turnCompression.js'

const makeRoot = useTempRoots('starhive-host-state-proj-')

function makeBoard(): HostAgentStateBoard {
  return {
    generatedAt: '2026-12-11T08:00:00.000Z',
    scope: { kind: 'device' },
    activeTasks: [],
    pendingDecisions: [],
    enabledCronsCount: 0,
  }
}

describe('HostAgent stateProjection & prompt cache diagnostics', () => {
  it('keeps buildLayer0SystemPrefix byte-identical after appending new archiveDigests and moves digests to Layer 2 tail', () => {
    const scope = { kind: 'device' as const }
    const memory = '设备级规范：严格遵守 6 包 DAG 边界'
    const projectMemories = {
      '/workspace/starhive': '- 默认引擎 agy\n- 提交前运行 pnpm verify',
    }
    const beforeDigests: ArchiveDigestRecord[] = [
      { at: '2026-12-10T10:00:00.000Z', kind: 'task', refId: 't1', line: '完成基础架构迁移' },
    ]
    const afterDigests: ArchiveDigestRecord[] = [
      ...beforeDigests,
      { at: '2026-12-11T08:00:00.000Z', kind: 'task', refId: 't2', line: '完成缓存前缀稳定性优化' },
      { at: '2026-12-11T09:00:00.000Z', kind: 'cron', refId: 'c3', line: '完成空闲微碎片整理巡检' },
    ]

    const prefixBefore = buildLayer0SystemPrefix({
      scope,
      memory,
      projectMemories,
    })
    const prefixAfter = buildLayer0SystemPrefix({
      scope,
      memory,
      projectMemories,
    })

    expect(prefixAfter).toBe(prefixBefore)
    expect(prefixAfter).not.toContain('完成缓存前缀稳定性优化')
    expect(prefixAfter).not.toContain('已归档里程碑')
    expect(prefixAfter).toContain('你是 Starhive 创世总控 Meta-Bot')

    const metaBotPrefix = buildLayer0SystemPrefix({
      scope,
      memory: '',
      botContext: {
        id: 'bot:starhive',
        kind: 'starhive',
        name: 'Starhive',
        description: '全集群治理',
        personaPrompt: '',
      },
    })
    expect(metaBotPrefix).toContain('你是 Starhive 创世总控 Meta-Bot「Starhive」')
    expect(metaBotPrefix).not.toContain('单机 Host Agent')
    expect(metaBotPrefix).not.toContain('统一管理本机托管项目')

    const layer2 = renderLayer2LiveStateBoard({
      board: makeBoard(),
      crons: [],
      archiveDigests: afterDigests,
    })
    expect(layer2).toContain('### 已归档里程碑 (最近 3 条')
    expect(layer2).toContain('[task:t2] 完成缓存前缀稳定性优化')
    expect(layer2).toContain('[cron:c3] 完成空闲微碎片整理巡检')
  })

  it('parameterizes identity header and memory title for Scenario Bot and Meta-Bot without single-host conflict', () => {
    const scope = { kind: 'device' as const }
    const scenarioPrefix = buildLayer0SystemPrefix({
      scope,
      memory: '场景记忆',
      botContext: {
        id: 'bot-ops',
        kind: 'scenario',
        name: '运维助手',
        description: '负责日常巡检',
        personaPrompt: '',
      },
    })
    expect(scenarioPrefix).toContain('你是 Starhive Scenario Bot「运维助手」(bot-ops)')
    expect(scenarioPrefix).toContain('## Bot 专属记忆索引 (bot)')
    expect(scenarioPrefix).not.toContain('单机 Host Agent')
    expect(scenarioPrefix).not.toContain('全局长期记忆索引')

    const metaPrefix = buildLayer0SystemPrefix({
      scope,
      memory: '总控记忆',
      botContext: {
        id: 'bot-starhive',
        kind: 'starhive',
        name: 'Starhive',
        description: '全局编排',
        personaPrompt: '',
      },
    })
    expect(metaPrefix).toContain('你是 Starhive 创世总控 Meta-Bot「Starhive」(bot-starhive)')
    expect(metaPrefix).toContain('## Meta-Bot 专属记忆索引 (bot)')
    expect(metaPrefix).not.toContain('单机 Host Agent')
  })

  it.each([
    ['默认总控', undefined],
    ['Scenario Bot', { id: 'bot-ops', kind: 'scenario' as const, name: '运维助手', description: '', personaPrompt: '' }],
    ['Meta-Bot', { id: 'bot:starhive', kind: 'starhive' as const, name: 'Starhive', description: '', personaPrompt: '' }],
  ])('enforces read-only research-first design constraint in Layer 0 prompt for %s', (_label, botContext) => {
    const prefix = buildLayer0SystemPrefix({
      scope: { kind: 'device' },
      memory: '',
      ...(botContext !== undefined ? { botContext } : {}),
    })
    expect(prefix).toContain('严禁凭空盲推，须第一时间派发只读调研/方案 Task 读完源码后再与用户讨论')
    expect(prefix).toContain('控制面仅直接处理意图澄清、状态汇总与决策调度')
  })

  it('records sanitized zero-cache diagnostics when inputTokens crosses threshold with cacheReadTokens=0 and emits status alert', () => {
    let diag = updateHostCacheDiagnostics(null, {
      inputTokens: 8_000,
      cacheReadTokens: 0,
      routeProtocol: 'anthropic-messages',
      at: '2026-12-11T01:00:00.000Z',
    })
    expect(diag.zeroCacheAlertCount).toBe(0)

    diag = updateHostCacheDiagnostics(diag, {
      inputTokens: 8_000,
      cacheReadTokens: 0,
      routeProtocol: 'anthropic-messages',
      at: '2026-12-11T01:05:00.000Z',
    })
    expect(diag.zeroCacheAlertCount).toBe(0)

    // 第 3 轮累计达到 24,000 inputTokens 且 cacheRead=0 -> 触发脱敏告警计数
    diag = updateHostCacheDiagnostics(diag, {
      inputTokens: 8_000,
      cacheReadTokens: 0,
      routeProtocol: 'anthropic-messages',
      at: '2026-12-11T01:10:00.000Z',
    })
    expect(diag.zeroCacheAlertCount).toBe(1)
    expect(diag.consecutiveZeroCacheTurns).toBe(3)
    expect(diag.routeProtocol).toBe('anthropic-messages')

    // 一旦命中缓存，重置连续零命中计数但保留历史告警计数
    const recovered = updateHostCacheDiagnostics(diag, {
      inputTokens: 8_000,
      cacheReadTokens: 6_000,
      routeProtocol: 'anthropic-messages',
      at: '2026-12-11T01:15:00.000Z',
    })
    expect(recovered.consecutiveZeroCacheTurns).toBe(0)
    expect(recovered.zeroCacheAlertCount).toBe(1)

    // 验证 recordHostCacheUsageAndAlert 达到阈值时持久化 cache-diagnostics.json 并写入状态栏诊断事件
    const alertRoot = makeRoot()
    const alertStore = new HostAgentStore(alertRoot)
    const alertMeta = alertStore.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-11T02:00:00.000Z')
    const emitted: Array<{ type: string }> = []
    for (let i = 1; i <= 3; i += 1) {
      const res = recordHostCacheUsageAndAlert({
        hostId: DEVICE_HOST_ID,
        scope: DEVICE_HOST_SCOPE,
        meta: alertMeta,
        store: alertStore,
        usage: { inputTokens: 8_000, outputTokens: 150, cacheReadTokens: 0 },
        routeProtocol: 'anthropic-messages',
        at: `2026-12-11T02:0${i}:00.000Z`,
        emit: (_id, _sc, ev) => emitted.push(ev),
      })
      expect(res.alerted).toBe(i === 3)
    }
    expect(alertStore.readCacheDiagnostics(DEVICE_HOST_ID)?.zeroCacheAlertCount).toBe(1)
    const alertEntries = alertStore
      .readAllTranscript(DEVICE_HOST_ID)
      .filter(e => e.kind === 'system_event' && e.source === 'host.zero_cache_alert')
    expect(alertEntries).toHaveLength(1)
    expect(emitted.some(e => e.type === 'entry_appended')).toBe(true)
  })

  it('exposes low-noise cacheDiagnostics in HostAgentSummary across degraded and recovered states', async () => {
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-11T03:00:00.000Z')
    const deps = {
      store,
      taskBridge: {} as unknown as Parameters<typeof buildDeviceHostSummary>[0]['taskBridge'],
      buildStateBoard: async () => makeBoard(),
      resolveLlmRoute: () => ({ ok: false as const, reason: 'none' }),
      getTurnState: () => 'idle' as const,
    }
    expect((await buildDeviceHostSummary(deps, meta)).cacheDiagnostics).toBeUndefined()

    for (let i = 1; i <= 3; i += 1) {
      store.recordCacheUsage(DEVICE_HOST_ID, {
        inputTokens: 10_000,
        cacheReadTokens: 0,
        routeProtocol: 'anthropic-messages',
        at: `2026-12-11T03:0${i}:00.000Z`,
      })
    }
    expect(isZeroCacheDegraded(store.readCacheDiagnostics(DEVICE_HOST_ID))).toBe(true)
    expect((await buildDeviceHostSummary(deps, meta)).cacheDiagnostics).toEqual({
      hitRatePct: 0,
      consecutiveZeroCacheTurns: 3,
      zeroCacheDegraded: true,
      zeroCacheAlertCount: 1,
      shortIntervalStep1HitRatePct: 0,
    })

    // 恢复缓存命中后自动解除降级态并更新命中率（anthropic-messages 分母含 input + cacheRead = 48k，8k/48k = 17%）
    store.recordCacheUsage(DEVICE_HOST_ID, {
      inputTokens: 10_000,
      cacheReadTokens: 8_000,
      routeProtocol: 'anthropic-messages',
      at: '2026-12-11T03:04:00.000Z',
    })
    expect((await buildDeviceHostSummary(deps, meta)).cacheDiagnostics).toEqual({
      hitRatePct: 17,
      consecutiveZeroCacheTurns: 0,
      zeroCacheDegraded: false,
      zeroCacheAlertCount: 1,
      shortIntervalStep1HitRatePct: 33,
    })
  })

  it('computes cache hitRatePct accurately across anthropic-messages, openai-responses, and legacy persisted diagnostics', () => {
    // 1. anthropic-messages：input=24.6M, cacheRead=169.3M -> 169.3 / (24.6 + 169.3) ≈ 87.3% -> 87%（而非旧逻辑的 100%）
    const anthropicDiag = updateHostCacheDiagnostics(null, {
      inputTokens: 24_600_000,
      cacheReadTokens: 169_300_000,
      routeProtocol: 'anthropic-messages',
      at: '2026-12-28T01:00:00.000Z',
    })
    expect(anthropicDiag.totalPromptTokens).toBe(193_900_000)
    expect(summarizeHostCacheDiagnostics(anthropicDiag)?.hitRatePct).toBe(87)

    // anthropic-messages 含 cacheWriteTokens 时同样计入总输入分母
    const anthropicWithWrite = updateHostCacheDiagnostics(null, {
      inputTokens: 10_000,
      cacheReadTokens: 70_000,
      cacheWriteTokens: 20_000,
      routeProtocol: 'anthropic-messages',
      at: '2026-12-28T01:01:00.000Z',
    })
    expect(anthropicWithWrite.totalPromptTokens).toBe(100_000)
    expect(summarizeHostCacheDiagnostics(anthropicWithWrite)?.hitRatePct).toBe(70)

    // 2. openai-responses / openai-chat：inputTokens 已包含 cached_tokens，不重复相加
    const responsesDiag = updateHostCacheDiagnostics(null, {
      inputTokens: 100_000,
      cacheReadTokens: 80_000,
      routeProtocol: 'openai-responses',
      at: '2026-12-28T01:02:00.000Z',
    })
    expect(responsesDiag.totalPromptTokens).toBe(100_000)
    expect(summarizeHostCacheDiagnostics(responsesDiag)?.hitRatePct).toBe(80)

    // 3. 跨协议切换累加：先 anthropic-messages（总输入 100k, cacheRead 70k），再切 openai-responses（总输入 100k, cacheRead 80k）
    const mixedDiag = updateHostCacheDiagnostics(anthropicWithWrite, {
      inputTokens: 100_000,
      cacheReadTokens: 80_000,
      routeProtocol: 'openai-responses',
      at: '2026-12-28T01:03:00.000Z',
    })
    expect(mixedDiag.totalPromptTokens).toBe(200_000)
    expect(summarizeHostCacheDiagnostics(mixedDiag)?.hitRatePct).toBe(75)

    // 4. 兼容无 totalPromptTokens 字段的历史旧持久化数据
    const legacyAnthropic = parseHostCacheDiagnostics({
      eligibleTurns: 42,
      totalInputTokens: 24_600_000,
      totalCacheReadTokens: 169_300_000,
      consecutiveZeroCacheTurns: 0,
      consecutiveZeroCacheInputTokens: 0,
      zeroCacheAlertCount: 0,
      routeProtocol: 'anthropic-messages',
      updatedAt: '2026-12-27T12:00:00.000Z',
    })
    expect(legacyAnthropic).not.toBeNull()
    expect(legacyAnthropic?.totalPromptTokens).toBeUndefined()
    expect(summarizeHostCacheDiagnostics(legacyAnthropic)?.hitRatePct).toBe(87)

    // 在旧持久化数据基础上继续累加新样本，总分母连续衔接不跳变
    const continuedLegacy = updateHostCacheDiagnostics(legacyAnthropic, {
      inputTokens: 100_000,
      cacheReadTokens: 900_000,
      routeProtocol: 'anthropic-messages',
      at: '2026-12-28T01:05:00.000Z',
    })
    expect(continuedLegacy.totalPromptTokens).toBe(194_900_000)
    expect(summarizeHostCacheDiagnostics(continuedLegacy)?.hitRatePct).toBe(87)

    const legacyOpenai = parseHostCacheDiagnostics({
      eligibleTurns: 10,
      totalInputTokens: 100_000,
      totalCacheReadTokens: 80_000,
      consecutiveZeroCacheTurns: 0,
      consecutiveZeroCacheInputTokens: 0,
      zeroCacheAlertCount: 0,
      routeProtocol: 'openai-responses',
      updatedAt: '2026-12-27T12:00:00.000Z',
    })
    expect(legacyOpenai?.routeProtocol).toBe('openai-responses')
    expect(summarizeHostCacheDiagnostics(legacyOpenai)?.hitRatePct).toBe(80)
  })

  it('reads transcript tail pages identically to full-file parsing across chunk boundaries, UTF-8 text, and corrupt lines', () => {
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-11T04:00:00.000Z')
    for (let i = 1; i <= 25; i += 1) {
      const at = `2026-12-11T04:${String(i).padStart(2, '0')}:00.000Z`
      const text = `第${i}条多字节中文测试内容🚀：${'校验尾部逆向分块读取一致性'.repeat(8)}`
      store.appendTranscriptEntry(
        meta,
        i % 2 === 1
          ? { at, kind: 'user', text }
          : { at, kind: 'assistant', text, origin: 'user' },
      )
    }
    const transcriptFile = join(store.dirFor(DEVICE_HOST_ID), 'transcript.jsonl')
    appendFileSync(transcriptFile, '\n{broken-json-line\n{"seq":999,"kind":"unknown"}\n\n', 'utf8')

    const all = store.readAllTranscript(DEVICE_HOST_ID)
    expect(all).toHaveLength(25)

    // 强制极小 chunkBytes=1024 验证跨多块拼接与 UTF-8 边界安全
    expect(readTranscriptTailPage(transcriptFile, 1, undefined, 1024)).toEqual({
      entries: all.slice(-1),
      hasMore: true,
    })
    expect(readTranscriptTailPage(transcriptFile, 25, undefined, 1024)).toEqual({
      entries: all,
      hasMore: false,
    })
    expect(readTranscriptTailPage(transcriptFile, 4, 10, 1024)).toEqual({
      entries: all.slice(5, 9),
      hasMore: true,
    })
    expect(store.readTranscriptPage(DEVICE_HOST_ID, { limit: 1 })).toEqual({
      entries: all.slice(-1),
      hasMore: true,
    })
    expect(store.readTranscriptPage(DEVICE_HOST_ID, { beforeSeq: 6, limit: 10 })).toEqual({
      entries: all.slice(0, 5),
      hasMore: false,
    })
  })

  it('performs fast reverse-chunked incremental reads on large transcript.jsonl identically to full scans and dedupes get_task_detail delivery', () => {
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-11T05:00:00.000Z')
    const transcriptFile = join(store.dirFor(DEVICE_HOST_ID), 'transcript.jsonl')
    const totalEntries = 600
    const lines: string[] = []
    const payloadPad = '大型历史对话内容块🚀'.repeat(160)
    for (let seq = 1; seq <= totalEntries; seq += 1) {
      lines.push(
        JSON.stringify(
          seq % 2 === 1
            ? { seq, at: '2026-12-11T05:00:00.000Z', kind: 'user', text: `U#${seq} ${payloadPad}` }
            : { seq, at: '2026-12-11T05:00:01.000Z', kind: 'assistant', text: `A#${seq} ${payloadPad}`, origin: 'user' },
        ),
      )
    }
    appendFileSync(transcriptFile, `${lines.join('\n')}\n`, 'utf8')

    // 1. 尾部增量读取（按 seq 查单条、sinceSeq、range、aroundSeq、afterSeq）与全量语义完全一致且极速
    const t0 = performance.now()
    const single = store.readTranscriptEntryBySeq(DEVICE_HOST_ID, 595)
    const since590 = store.readTranscriptSinceSeq(DEVICE_HOST_ID, 590)
    const range585to592 = store.readTranscriptRange(DEVICE_HOST_ID, 585, 592)
    const around590 = store.readTranscriptPage(DEVICE_HOST_ID, { aroundSeq: 590, limit: 6 })
    const after595 = store.readTranscriptPage(DEVICE_HOST_ID, { afterSeq: 595, limit: 3 })
    const elapsedMs = performance.now() - t0

    expect(single?.seq).toBe(595)
    expect(store.readTranscriptEntryBySeq(DEVICE_HOST_ID, 9999)).toBeNull()
    expect(since590.map(e => e.seq)).toEqual([591, 592, 593, 594, 595, 596, 597, 598, 599, 600])
    expect(range585to592.map(e => e.seq)).toEqual([585, 586, 587, 588, 589, 590, 591, 592])
    expect(around590.entries.map(e => e.seq)).toEqual([587, 588, 589, 590, 591, 592])
    expect(around590.hasMore).toBe(true)
    expect(after595.entries.map(e => e.seq)).toEqual([596, 597, 598])
    expect(after595.hasMore).toBe(true)
    expect(elapsedMs).toBeLessThan(250)

    // 2. 跳过连续已压缩前缀后，buildPrunedLlmMessages 与传入全量 transcript 产出的 messages 字节级完全一致
    const spans = [
      { startSeq: 1, endSeq: 300, summary: '阶段一总结', createdAt: '2026-12-11T05:10:00.000Z' },
      { startSeq: 301, endSeq: 590, summary: '阶段二总结', createdAt: '2026-12-11T05:20:00.000Z' },
    ]
    const skipSeq = computeContiguousCompressedEndSeq(spans)
    expect(skipSeq).toBe(590)
    const prunedIncremental = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: since590,
      compressions: spans,
      liveTailMessage: '最新请求',
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    const prunedFull = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: store.readAllTranscript(DEVICE_HOST_ID),
      compressions: spans,
      liveTailMessage: '最新请求',
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(JSON.stringify(prunedIncremental.messages)).toBe(JSON.stringify(prunedFull.messages))

    // 3. get_task_detail 载荷去重 remoteStatus.delivery 与顶层 delivery
    const rawDetail = {
      chatId: 't-detail',
      remoteStatus: { pr: { number: 42 }, delivery: { phase: 'watching' } },
      delivery: { phase: 'watching' },
    }
    const deduped = dedupeTaskDetailDelivery(rawDetail)
    expect((deduped.remoteStatus as Record<string, unknown>).delivery).toBeUndefined()
    expect(deduped.delivery).toEqual({ phase: 'watching' })
  })

  it('renders taskIntent/deliveryMode labels and closed PR recycle label without local-merge misguidance', () => {
    const board = makeBoard()
    board.activeTasks = [
      {
        chatId: 't-ops',
        title: '检查节点磁盘',
        engine: 'agy',
        projectPath: '/state/device-workspace',
        turnState: 'idle',
        workspaceMode: 'inplace',
        vcsKind: 'git-local',
        taskIntent: 'ops',
        deliveryMode: 'none',
        updatedAt: '2026-12-15T00:00:00.000Z',
      },
      {
        chatId: 't-explore',
        title: '调研调度架构',
        engine: 'agy',
        projectPath: '/workspace/starhive',
        turnState: 'idle',
        workspaceMode: 'inplace',
        vcsKind: 'git-local',
        taskIntent: 'explore',
        deliveryMode: 'none',
        updatedAt: '2026-12-15T00:01:00.000Z',
      },
      {
        chatId: 't-plan',
        title: '设计回收方案',
        engine: 'agy',
        projectPath: '/workspace/starhive',
        turnState: 'idle',
        workspaceMode: 'worktree',
        branch: 'task/plan',
        vcsKind: 'git-local',
        taskIntent: 'plan',
        deliveryMode: 'none',
        updatedAt: '2026-12-15T00:02:00.000Z',
      },
      {
        chatId: 't-local',
        title: '本地功能实现',
        engine: 'agy',
        projectPath: '/workspace/local-app',
        turnState: 'idle',
        workspaceMode: 'worktree',
        branch: 'task/local',
        vcsKind: 'git-local',
        taskIntent: 'execute',
        deliveryMode: 'local-merge',
        updatedAt: '2026-12-15T00:03:00.000Z',
      },
      {
        chatId: 't-closed-pr',
        title: '已关闭PR任务',
        engine: 'agy',
        projectPath: '/workspace/starhive',
        turnState: 'idle',
        workspaceMode: 'worktree',
        branch: 'task/closed',
        vcsKind: 'git-remote',
        taskIntent: 'execute',
        deliveryMode: 'pr',
        prNumber: 42,
        prState: 'closed',
        updatedAt: '2026-12-15T00:04:00.000Z',
      },
    ]

    const text = renderLayer2LiveStateBoard({ board, crons: [] })
    const lines = text.split('\n')
    const lineOf = (id: string) => lines.find(l => l.includes(id)) ?? ''

    expect(lineOf('t-ops')).toContain('| 设备运维')
    expect(lineOf('t-ops')).not.toContain('待本地合并')
    expect(lineOf('t-explore')).toContain('| 只读调研')
    expect(lineOf('t-explore')).not.toContain('待本地合并')
    expect(lineOf('t-plan')).toContain('| 方案设计')
    expect(lineOf('t-plan')).not.toContain('待本地合并')
    expect(lineOf('t-local')).toContain('| 本地Git(待本地合并)')
    expect(lineOf('t-closed-pr')).toContain('PR已关闭(待确认回收)')
  })

  it('projects inplaceBranchHealth drift tag on inplace tasks in live state board', () => {
    const board = makeBoard()
    board.activeTasks = [
      {
        chatId: 't-drifted',
        title: '旧分支调研',
        engine: 'agy',
        projectPath: '/workspace/starhive',
        turnState: 'idle',
        workspaceMode: 'inplace',
        vcsKind: 'git-remote',
        taskIntent: 'explore',
        deliveryMode: 'none',
        inplaceBranchHealth: {
          currentBranch: 'feat/legacy',
          defaultBranch: 'master',
          isDetached: false,
          behindDefaultBranch: 5,
          dirty: false,
          inspectedAt: '2026-12-15T00:00:00.000Z',
        },
        updatedAt: '2026-12-15T00:01:00.000Z',
      },
      {
        chatId: 't-healthy',
        title: '默认分支调研',
        engine: 'agy',
        projectPath: '/workspace/starhive',
        turnState: 'idle',
        workspaceMode: 'inplace',
        vcsKind: 'git-remote',
        taskIntent: 'explore',
        deliveryMode: 'none',
        inplaceBranchHealth: {
          currentBranch: 'master',
          defaultBranch: 'master',
          isDetached: false,
          behindDefaultBranch: 0,
          dirty: false,
          inspectedAt: '2026-12-15T00:00:00.000Z',
        },
        updatedAt: '2026-12-15T00:02:00.000Z',
      },
    ]

    const text = renderLayer2LiveStateBoard({ board, crons: [] })
    const lines = text.split('\n')
    const driftedLine = lines.find(l => l.includes('t-drifted')) ?? ''
    const healthyLine = lines.find(l => l.includes('t-healthy')) ?? ''

    expect(driftedLine).toContain('⚠️主目录非默认分支(feat/legacy≠master, 落后5)')
    expect(healthyLine).not.toContain('⚠️主目录非默认分支')
  })

  it('caps Layer 2 archiveDigests to recent 8 entries and filters incrementally by lastCompressedAt', () => {
    const manyDigests: ArchiveDigestRecord[] = Array.from({ length: 30 }, (_, i) => ({
      at: `2026-12-${String((i % 28) + 1).padStart(2, '0')}T${String(i % 24).padStart(2, '0')}:00:00.000Z`,
      kind: 'task',
      refId: `t-${i + 1}`,
      line: `归档任务 #${i + 1}`,
    }))

    // 未传 lastCompressedAt：最多保留最近 8 条
    const capped = renderLayer2LiveStateBoard({
      board: makeBoard(),
      crons: [],
      archiveDigests: manyDigests,
    })
    expect(capped).toContain('### 已归档里程碑 (最近 8 条')
    expect(capped).toContain('[task:t-30]')
    expect(capped).toContain('[task:t-23]')
    expect(capped).not.toContain('[task:t-22]')

    // 传入 lastCompressedAt：仅增量注入 at > lastCompressedAt 的条目
    const orderedDigests: ArchiveDigestRecord[] = [
      { at: '2026-12-20T01:00:00.000Z', kind: 'task', refId: 'old-1', line: '已压缩旧归档' },
      { at: '2026-12-21T01:00:00.000Z', kind: 'task', refId: 'new-1', line: '压缩后新增归档' },
    ]
    const incremental = renderLayer2LiveStateBoard({
      board: makeBoard(),
      crons: [],
      archiveDigests: orderedDigests,
      lastCompressedAt: '2026-12-20T12:00:00.000Z',
    })
    expect(incremental).toContain('### 已归档里程碑 (最近 1 条')
    expect(incremental).toContain('[task:new-1] 压缩后新增归档')
    expect(incremental).not.toContain('[task:old-1]')

    // 所有归档均早于 lastCompressedAt 时完全省略区块（0 uncached tokens）
    const emptyTail = renderLayer2LiveStateBoard({
      board: makeBoard(),
      crons: [],
      archiveDigests: orderedDigests,
      lastCompressedAt: '2026-12-25T00:00:00.000Z',
    })
    expect(emptyTail).not.toContain('已归档里程碑')
  })
})
