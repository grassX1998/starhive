import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { BotDefinition, CronJob, HostProposal, ScenarioFlow } from '@starhive/protocol'

import { runCronGate } from '../cron/gateRunner.js'
import {
  extractProposalsFromText,
  filterActionableSessionReviewProposals,
  selectTopRoiProposals,
} from '../cron/scoutRunner.js'
import { runFlowPreflight } from '../flow/stepRunner.js'
import { approveDeviceProposal } from '../hostAgent/managerHelpers.js'
import { ProposalStore } from '../hostAgent/proposalStore.js'
import { MAX_LIVE_BOARD_PENDING_PROPOSALS, renderLayer2LiveStateBoard } from '../hostAgent/stateProjection.js'
import { DEVICE_HOST_ID, HostAgentStore } from '../hostAgent/store.js'
import {
  clusterHighSignalDigests,
  collectSessionTelemetry,
  evaluateAdoptedProposalEffects,
  readSessionReviewWatermark,
} from './collector.js'
import {
  captureChatSessionDigest,
  captureFlowRunDigest,
  digestsPath,
  normalizeThreePartFingerprint,
} from './digestStore.js'
import {
  MAX_DIGEST_BYTES,
  capDigestBytes,
  isAllowedReviewPath,
  sanitizeReviewText,
} from './sanitizer.js'
import { evaluateSignalGate, type SessionTelemetryDigest } from './signalGate.js'

const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-session-review-'))
  tempDirs.push(dir)
  return dir
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(value)}\n`, 'utf8')
}

function writeJsonl(filePath: string, items: readonly unknown[]): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, `${items.map(i => JSON.stringify(i)).join('\n')}\n`, 'utf8')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('SessionReviewer 隐私与白名单脱敏 (sanitizer)', () => {
  it('物理白名单严格拦截密钥目录、路径穿越与 symlink 逃逸', () => {
    const root = makeTempRoot()
    const secretFile = join(root, 'state', 'keys', 'device.key')
    mkdirSync(join(root, 'state', 'keys'), { recursive: true })
    writeFileSync(secretFile, 'SUPER_SECRET_KEY', 'utf8')

    const chatDir = join(root, 'state', 'chats', 'chat001')
    mkdirSync(chatDir, { recursive: true })
    writeFileSync(join(chatDir, 'meta.json'), '{}', 'utf8')
    const symlinkEscape = join(chatDir, 'events.jsonl')
    symlinkSync(secretFile, symlinkEscape)

    // 合法白名单路径放行
    expect(isAllowedReviewPath(root, join(root, 'state', 'chats', 'chat001', 'meta.json'))).toBe(true)
    expect(isAllowedReviewPath(root, join(root, 'state', 'host-agents', 'device-self', 'transcript.jsonl'))).toBe(true)
    expect(isAllowedReviewPath(root, join(root, 'state', 'cron', 'runs.jsonl'))).toBe(true)

    // 密钥目录、配置目录、路径穿越、symlink 逃逸一律拦截
    const denied = [
      secretFile,
      join(root, 'state', 'certs', 'ca.pem'),
      join(root, 'state', 'tokens', 'admin.json'),
      join(root, 'state', 'agent-config', 'providers.json'),
      join(root, 'state', 'chats', 'chat001', '..', '..', 'keys', 'device.key'),
      join(root, 'state', 'chats', 'chat001', 'plan', 'secret.txt'),
      symlinkEscape,
      '/etc/passwd',
    ]
    for (const p of denied) {
      expect(isAllowedReviewPath(root, p)).toBe(false)
    }
  })

  it('拦截 Token、私钥、URL 凭据与绝对 Home 路径且不误伤 worktree 特征', () => {
    const mockJwt = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiJtb2NrIn0', 'mockSignature12345'].join('.')
    const mockAnthropic = ['sk-ant-api03', 'mocktestvalue1234567890'].join('-')
    const mockGhp = ['ghp', 'mocktesttoken1234567890abcdef'].join('_')
    const mockPemHeader = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ')
    const mockPemFooter = ['-----END', 'PRIVATE KEY-----'].join(' ')
    const raw = [
      `Bearer ${mockJwt}`,
      `token=${mockAnthropic}`,
      mockGhp,
      'https://alice:mockpass1234@proxy.internal:8080/api',
      `${mockPemHeader}\nMOCK_KEY_BODY_DATA\n${mockPemFooter}`,
      'cwd=/home/alice/.local/share/starhive-broker2/worktrees/starhive/task-123',
      'mac=/Users/bob/workspace/app',
    ].join('\n')

    const sanitized = sanitizeReviewText(raw, { homeDir: '/home/alice' })
    expect(sanitized).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9')
    expect(sanitized).not.toContain('mocktestvalue1234567890')
    expect(sanitized).not.toContain('mocktesttoken1234567890abcdef')
    expect(sanitized).not.toContain('mockpass1234')
    expect(sanitized).not.toContain('MOCK_KEY_BODY_DATA')
    expect(sanitized).not.toContain('/home/alice')
    expect(sanitized).not.toContain('/Users/bob')
    // 保留 worktree 相对路径特征且不误替换为 [REDACTED]
    expect(sanitized).toContain('~/.local/share/starhive-broker2/worktrees/starhive/task-123')
    expect(sanitized).toContain('~/workspace/app')
    expect(sanitized).not.toContain('[REDACTED]')
  })

  it('capDigestBytes 严格限制序列化摘要 <= 1.5KB', () => {
    const oversized: SessionTelemetryDigest = {
      sourceKind: 'chat',
      refId: 'chat-big',
      evidenceRef: 'chat:chat-big',
      title: 'T'.repeat(300),
      updatedAt: '2026-12-10T00:00:00.000Z',
      closed: true,
      metrics: {
        turnCount: 3,
        userTurnCount: 3,
        errorCount: 1,
        hostRestartCount: 0,
        maxConsecutiveFailures: 0,
        correctionCount: 0,
        interruptedCount: 0,
        cacheEligibleTurns: 2,
        totalInputTokens: 5000,
        totalCacheReadTokens: 0,
        eventTurnCount: 0,
        uselessEventTurnCount: 0,
        redactedCount: 0,
        cronFailedCount: 0,
        cronTimedOutCount: 0,
      },
      snippets: Array.from({ length: 20 }, (_, i) => `snippet-${i}-${'x'.repeat(200)}`),
    }
    const capped = capDigestBytes(oversized)
    expect(Buffer.byteLength(JSON.stringify(capped), 'utf8')).toBeLessThanOrEqual(MAX_DIGEST_BYTES)
  })
})

describe('SessionReviewer 确定性 SignalGate 与增量采集', () => {
  it('顺滑无异常会话 0-Token 静默跳过，且水位线防止重复扫描', async () => {
    const root = makeTempRoot()
    const now = new Date('2026-12-10T10:00:00.000Z')

    // 已结束的顺滑会话（高 Cache 命中、无报错、无纠偏）
    writeJson(join(root, 'state', 'chats', 'smooth01', 'meta.json'), {
      chatId: 'smooth01',
      engine: 'claude',
      cwd: '/home/alice/repo',
      mode: 'agent',
      updatedAt: '2026-12-10T09:00:00.000Z',
      closedAt: '2026-12-10T09:00:00.000Z',
      hostInstances: [{ instance: 'i1', startedAt: '2026-12-10T08:50:00.000Z' }],
    })
    writeJsonl(join(root, 'state', 'chats', 'smooth01', 'events.jsonl'), [
      { seq: 1, event: { type: 'user_message', text: '请帮我运行一下测试' } },
      { seq: 2, event: { type: 'turn_end', usage: { inputTokens: 8000, cacheReadTokens: 6500 } } },
      { seq: 3, event: { type: 'user_message', text: '好的，辛苦了' } },
      { seq: 4, event: { type: 'turn_end', usage: { inputTokens: 9000, cacheReadTokens: 8200 } } },
    ])

    // 活跃未关闭会话（空闲仅 2 分钟 < 15 分钟），应被跳过不纳入本次扫描
    writeJson(join(root, 'state', 'chats', 'active01', 'meta.json'), {
      chatId: 'active01',
      engine: 'claude',
      cwd: '/home/alice/repo',
      mode: 'agent',
      updatedAt: '2026-12-10T09:58:00.000Z',
      hostInstances: [{ instance: 'i1', startedAt: '2026-12-10T09:55:00.000Z' }],
    })
    writeJsonl(join(root, 'state', 'chats', 'active01', 'events.jsonl'), [
      { seq: 1, event: { type: 'error', message: 'transient error' } },
    ])

    const res1 = collectSessionTelemetry({ brokerRoot: root, now, homeDir: '/home/alice' })
    expect(res1.scannedDigests).toHaveLength(1)
    expect(res1.scannedDigests[0]!.refId).toBe('smooth01')
    expect(res1.highSignal).toHaveLength(0)

    // 通过 runCronGate 验证 0-Token 跳过
    const job: CronJob = {
      id: 'cron-review',
      scope: { kind: 'device' },
      name: 'Session Review',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 * * * *' },
      gate: { sessionReview: true },
      action: { mode: 'proposal', engine: 'claude', promptTemplate: 'review' },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 60_000 },
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      consecutiveFailures: 0,
    }
    const gateRes = await runCronGate(job, { brokerRoot: root, homeDir: '/home/alice', now })
    expect(gateRes.pass).toBe(false)
    expect(gateRes.reason).toContain('0 Token')

    // 水位线已记录 smooth01，二次扫描不重复扫
    const wm = readSessionReviewWatermark(root)
    expect(wm.chats.smooth01?.closed).toBe(true)
    const res2 = collectSessionTelemetry({ brokerRoot: root, now, homeDir: '/home/alice' })
    expect(res2.scannedDigests).toHaveLength(0)
  })

  it.each([
    {
      name: '0% Cache 命中 -> dcp_memory',
      patch: { cacheEligibleTurns: 3, totalInputTokens: 12_000, totalCacheReadTokens: 0 },
      expectedKind: 'zero_cache_hit',
      expectedCategory: 'dcp_memory',
    },
    {
      name: '高频纠偏 -> prompt_skill',
      patch: { userTurnCount: 4, correctionCount: 3 },
      expectedKind: 'high_correction',
      expectedCategory: 'prompt_skill',
    },
    {
      name: '[REDACTED] 污染 -> engine_adapter',
      patch: { redactedCount: 2 },
      expectedKind: 'redacted_pollution',
      expectedCategory: 'engine_adapter',
    },
    {
      name: '无效唤醒 >30% -> ux_attention',
      patch: { eventTurnCount: 5, uselessEventTurnCount: 3 },
      expectedKind: 'useless_wakeup',
      expectedCategory: 'ux_attention',
    },
    {
      name: '连续失败 -> engine_adapter',
      patch: { maxConsecutiveFailures: 3 },
      expectedKind: 'consecutive_failures',
      expectedCategory: 'engine_adapter',
    },
  ])('SignalGate 精准识别：$name', ({ patch, expectedKind, expectedCategory }) => {
    const digest: SessionTelemetryDigest = {
      sourceKind: 'chat',
      refId: 'case-1',
      evidenceRef: 'chat:case-1',
      updatedAt: '2026-12-10T09:00:00.000Z',
      closed: true,
      metrics: {
        turnCount: 4,
        userTurnCount: 2,
        errorCount: 0,
        hostRestartCount: 0,
        maxConsecutiveFailures: 0,
        correctionCount: 0,
        interruptedCount: 0,
        cacheEligibleTurns: 0,
        totalInputTokens: 0,
        totalCacheReadTokens: 0,
        eventTurnCount: 0,
        uselessEventTurnCount: 0,
        redactedCount: 0,
        cronFailedCount: 0,
        cronTimedOutCount: 0,
        ...patch,
      },
      snippets: [],
    }
    const res = evaluateSignalGate(digest)
    expect(res.passed).toBe(true)
    expect(res.signals.some(s => s.kind === expectedKind)).toBe(true)
    expect(res.suggestedCategory).toBe(expectedCategory)
  })

  it('端到端采集命中 0% Cache、高频纠偏与 [REDACTED] 污染时准确入池', () => {
    const root = makeTempRoot()
    const now = new Date('2026-12-10T10:00:00.000Z')
    writeJson(join(root, 'state', 'chats', 'noisy01', 'meta.json'), {
      chatId: 'noisy01',
      engine: 'codex',
      cwd: '/home/alice/repo',
      mode: 'agent',
      updatedAt: '2026-12-10T09:00:00.000Z',
      closedAt: '2026-12-10T09:00:00.000Z',
      hostInstances: [{ instance: 'i1', startedAt: '2026-12-10T08:50:00.000Z' }],
    })
    writeJsonl(join(root, 'state', 'chats', 'noisy01', 'events.jsonl'), [
      { seq: 1, event: { type: 'user_message', text: '不对，你改错目录了，重新来' } },
      { seq: 2, event: { type: 'tool_output', text: 'path=/[REDACTED]/worktrees/task-1' } },
      { seq: 3, event: { type: 'turn_end', usage: { inputTokens: 5000, cacheReadTokens: 0 } } },
      { seq: 4, event: { type: 'user_message', text: '不是这样，别这样处理' } },
      { seq: 5, event: { type: 'turn_end', usage: { inputTokens: 6000, cacheReadTokens: 0 } } },
    ])

    const res = collectSessionTelemetry({ brokerRoot: root, now, homeDir: '/home/alice' })
    expect(res.highSignal).toHaveLength(1)
    const kinds = res.highSignal[0]!.gate.signals.map(s => s.kind)
    expect(kinds).toEqual(expect.arrayContaining(['zero_cache_hit', 'high_correction', 'redacted_pollution']))
    expect(Buffer.byteLength(JSON.stringify(res.highSignal[0]!.digest), 'utf8')).toBeLessThanOrEqual(
      MAX_DIGEST_BYTES,
    )
  })
})

describe('ProposalStore 聚重、Top 3 限流、append_memory 与 Phase C 效果闭环', () => {
  it('同指纹多次触发累加 occurrenceCount 与 evidenceRefs 而不重复建卡', () => {
    const root = makeTempRoot()
    const store = new ProposalStore(root)
    const scope = { kind: 'project' as const, projectPath: '/workspace/demo' }

    const first = store.createOrAccumulate(
      {
        scope,
        title: '修复 0% Cache 命中',
        category: 'dcp_memory',
        severity: 'high',
        fingerprint: 'dcp_memory:zero-cache:prompt-prefix',
        summary: 'Prompt 前缀抖动导致缓存失效',
        context: '连续多轮 cacheRead=0',
        proposedPlan: '固定系统提示词前缀顺序',
        affectedFiles: ['packages/broker/src/hostAgent/loop.ts'],
        evidenceRefs: ['chat:c1', 'host:device-self:seq-1-10'],
        applyAction: 'dispatch_task',
      },
      '2026-12-10T09:00:00.000Z',
    )
    expect(first?.created).toBe(true)
    expect(first?.proposal.occurrenceCount).toBe(1)

    const second = store.createOrAccumulate(
      {
        scope,
        title: '修复 0% Cache 命中（复发）',
        category: 'dcp_memory',
        severity: 'high',
        fingerprint: 'dcp_memory:zero-cache:prompt-prefix',
        summary: '再次触发',
        context: '再次触发',
        proposedPlan: '固定系统提示词前缀顺序',
        affectedFiles: [],
        evidenceRefs: ['chat:c1', 'chat:c2'],
      },
      '2026-12-10T10:00:00.000Z',
    )
    expect(second?.created).toBe(false)
    expect(second?.proposal.id).toBe(first?.proposal.id)
    expect(second?.proposal.occurrenceCount).toBe(2)
    expect(second?.proposal.evidenceRefs).toEqual(['chat:c1', 'host:device-self:seq-1-10', 'chat:c2'])
    expect(store.list(DEVICE_HOST_ID)).toHaveLength(1)

    // selectTopRoiProposals 按严重度与频次截取 Top 3
    const parsed = extractProposalsFromText(
      '```json-proposals\n' +
        JSON.stringify([
          { title: 'low-1', category: 'ux_attention', severity: 'low', summary: 's', occurrenceCount: 5 },
          { title: 'crit-1', category: 'engine_adapter', severity: 'critical', summary: 's', applyAction: 'dispatch_task' },
          { title: 'high-1', category: 'dcp_memory', severity: 'high', summary: 's', occurrenceCount: 1 },
          { title: 'high-2', category: 'prompt_skill', severity: 'high', summary: 's', occurrenceCount: 4, applyAction: 'append_memory', evidenceRefs: ['chat:x'] },
        ]) +
        '\n```',
    )
    const top3 = selectTopRoiProposals(parsed, 3)
    expect(top3.map(p => p.title)).toEqual(['crit-1', 'high-2', 'high-1'])
    expect(top3[1]?.applyAction).toBe('append_memory')
    expect(top3[1]?.evidenceRefs).toEqual(['chat:x'])
  })

  it('append_memory 动作安全写入目标 memory.md 且记录 adoptedAt，支持 Phase C 效果闭环对比', async () => {
    const root = makeTempRoot()
    const hostStore = new HostAgentStore(root)
    const proposalStore = new ProposalStore(root)
    const projectPath = '/workspace/app-mem'
    hostStore.writeProjectMemory(projectPath, '- 已有项目约束：禁止修改数据库迁移脚本')

    const created = proposalStore.create(
      {
        scope: { kind: 'project', projectPath },
        title: '默认使用 claude 引擎处理架构审查',
        category: 'prompt_skill',
        severity: 'medium',
        fingerprint: 'prompt_skill:engine-routing',
        summary: '避免误派引擎导致频繁纠偏',
        context: '多次出现误派引擎后用户纠偏',
        proposedPlan: '- 架构审查类任务优先派发 claude 引擎，避免误派。',
        affectedFiles: [],
        evidenceRefs: ['chat:c9'],
        applyAction: 'append_memory',
      },
      '2026-12-10T09:00:00.000Z',
    )
    expect(created).not.toBeNull()

    const dispatchSpy = vi.fn()
    const approved = await approveDeviceProposal(
      {
        store: hostStore,
        proposals: proposalStore,
        taskBridge: { dispatchApprovedProposal: dispatchSpy } as never,
        now: () => new Date('2026-12-10T10:00:00.000Z'),
        emit: vi.fn(),
        broadcastDeviceState: vi.fn(async () => undefined),
        runWithProposalLock: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
      } as never,
      { proposalId: created!.id, userNote: '已确认生效' },
    )

    // 不派发 Worktree Task，安全追加写入项目 memory.md 且保留原有内容
    expect(dispatchSpy).not.toHaveBeenCalled()
    expect(approved.taskChatId).toBeUndefined()
    expect(approved.proposal.adoptedAt).toBe('2026-12-10T10:00:00.000Z')
    const mem = hostStore.readProjectMemory(projectPath)
    expect(mem).toContain('已有项目约束：禁止修改数据库迁移脚本')
    expect(mem).toContain('### [prompt_skill] 默认使用 claude 引擎处理架构审查')
    expect(mem).toContain('架构审查类任务优先派发 claude 引擎')
    expect(mem).toContain('已确认生效')

    // Phase C 效果闭环：对比 adoptedAt 前后同类异常信号频次
    const reports = evaluateAdoptedProposalEffects(
      [approved.proposal as HostProposal],
      [
        { at: '2026-12-10T08:00:00.000Z', counts: { high_correction: 4 }, scannedCount: 5 },
        { at: '2026-12-10T09:30:00.000Z', counts: { high_correction: 3 }, scannedCount: 5 },
        { at: '2026-12-10T12:00:00.000Z', counts: { high_correction: 1 }, scannedCount: 5 },
      ],
    )
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({
      proposalId: approved.proposal.id,
      beforeCount: 7,
      afterCount: 1,
      delta: -6,
      status: 'improved',
    })
  })
})

describe('SessionReviewer v2 闭环：4 类历史噪音源硬过滤、轻遥测落盘、聚类收敛与 Top-3 预算', () => {
  it.each([
    { label: 'version_recycle', endReason: 'version_recycle', expectRestart: false },
    { label: 'proxy_recycle', endReason: 'proxy_recycle', expectRestart: false },
    { label: 'graceful_close', endReason: 'graceful_close', expectRestart: false },
    { label: 'crash 仍需告警', endReason: 'crash', expectRestart: true },
  ])('噪音 1 过滤：$label -> expectRestart=$expectRestart', ({ endReason, expectRestart }) => {
    const root = makeTempRoot()
    const now = new Date('2026-12-16T10:00:00.000Z')
    writeJson(join(root, 'state', 'chats', 'rec01', 'meta.json'), {
      chatId: 'rec01',
      engine: 'claude',
      cwd: '/workspace/starhive',
      projectPath: '/workspace/starhive',
      mode: 'agent',
      updatedAt: '2026-12-16T09:00:00.000Z',
      closedAt: '2026-12-16T09:00:00.000Z',
      hostInstances: [
        { instance: 'i1', startedAt: '2026-12-16T08:00:00.000Z', endedAt: '2026-12-16T08:30:00.000Z', endReason },
        { instance: 'i2', startedAt: '2026-12-16T08:31:00.000Z', endedAt: '2026-12-16T09:00:00.000Z', endReason: 'graceful_close' },
      ],
    })
    writeJsonl(join(root, 'state', 'chats', 'rec01', 'events.jsonl'), [
      { seq: 1, event: { type: 'user_message', text: '继续' } },
      { seq: 2, event: { type: 'turn_end', usage: { inputTokens: 2000, cacheReadTokens: 1500 } } },
    ])

    const digest = captureChatSessionDigest(root, 'rec01', { now })
    expect(digest).not.toBeNull()
    expect(existsSync(digestsPath(root))).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(digest), 'utf8')).toBeLessThanOrEqual(MAX_DIGEST_BYTES)
    const gate = evaluateSignalGate(digest!)
    expect(gate.signals.some(s => s.kind === 'host_restart')).toBe(expectRestart)
    expect(gate.passed).toBe(expectRestart)
  })

  it('噪音 2 过滤：Host 自省工具 get_proposal / read_history 读旧 [REDACTED] 不触发自指递归，非自省工具仍命中', () => {
    const root = makeTempRoot()
    const now = new Date('2026-12-16T10:00:00.000Z')
    writeJsonl(join(root, 'state', 'host-agents', 'device-self', 'transcript.jsonl'), [
      {
        seq: 1,
        at: '2026-12-16T09:00:00.000Z',
        kind: 'assistant',
        text: '查到历史提案中包含 [REDACTED] 污染记录',
        toolCalls: [
          { name: 'get_proposal', inputJson: '{"id":"prop-1"}', outputText: 'context: path=/[REDACTED]/worktrees' },
          { name: 'read_history', inputJson: '{"startSeq":1}', outputText: 'err: [REDACTED] leaked' },
        ],
      },
    ])
    const res1 = collectSessionTelemetry({ brokerRoot: root, now })
    expect(res1.highSignal).toHaveLength(0)

    writeJsonl(join(root, 'state', 'host-agents', 'device-self', 'transcript.jsonl'), [
      {
        seq: 1,
        at: '2026-12-16T09:00:00.000Z',
        kind: 'assistant',
        text: '查到历史提案中包含 [REDACTED] 污染记录',
        toolCalls: [{ name: 'get_proposal', outputText: '[REDACTED]' }],
      },
      {
        seq: 2,
        at: '2026-12-16T09:10:00.000Z',
        kind: 'assistant',
        text: '派发任务完成',
        toolCalls: [{ name: 'dispatch_task', outputText: 'cwd=/[REDACTED]/repo' }],
      },
    ])
    const res2 = collectSessionTelemetry({ brokerRoot: root, now })
    expect(res2.highSignal.some(h => h.gate.signals.some(s => s.kind === 'redacted_pollution'))).toBe(true)
  })

  it.each([
    { label: 'archiveReason=merged', metaPatch: { archiveReason: 'merged' } },
    { label: 'archiveReason=completed', metaPatch: { archiveReason: 'completed' } },
    { label: 'mergedLocallyAt', metaPatch: { workspace: { mode: 'worktree', mergedLocallyAt: '2026-12-16T09:20:00.000Z' } } },
    { label: 'remote-status PR merged', metaPatch: {}, prMerged: true },
  ])('噪音 3 过滤：过程失败但终态自愈 ($label) 0 误报', ({ metaPatch, prMerged }) => {
    const root = makeTempRoot()
    const now = new Date('2026-12-16T10:00:00.000Z')
    writeJson(join(root, 'state', 'chats', 'heal01', 'meta.json'), {
      chatId: 'heal01',
      engine: 'claude',
      cwd: '/workspace/starhive',
      projectPath: '/workspace/starhive',
      mode: 'agent',
      updatedAt: '2026-12-16T09:00:00.000Z',
      closedAt: '2026-12-16T09:00:00.000Z',
      hostInstances: [
        { instance: 'i1', startedAt: '2026-12-16T08:00:00.000Z' },
        { instance: 'i2', startedAt: '2026-12-16T08:10:00.000Z' },
      ],
      ...metaPatch,
    })
    if (prMerged) {
      writeJson(join(root, 'state', 'chats', 'heal01', 'remote-status.json'), {
        pr: { number: 260, state: 'merged' },
      })
    }
    writeJsonl(join(root, 'state', 'chats', 'heal01', 'events.jsonl'), [
      { seq: 1, event: { type: 'error', message: 'transient CI error' } },
      { seq: 2, event: { type: 'tool_call', status: 'failed' } },
      { seq: 3, event: { type: 'tool_call', status: 'failed' } },
      { seq: 4, event: { type: 'tool_call', status: 'succeeded' } },
    ])

    const res = collectSessionTelemetry({ brokerRoot: root, now })
    expect(res.scannedDigests[0]?.selfHealed).toBe(true)
    expect(res.highSignal).toHaveLength(0)
  })

  it('噪音 4 与阶段 2 闭环：digests.jsonl 聚类、三段式指纹、作用域自动收敛、机械提案拦截、Flow 0-Token 跳过与 Top-3 预算', async () => {
    const root = makeTempRoot()
    const now = new Date('2026-12-16T10:00:00.000Z')
    for (const id of ['c-dup-1', 'c-dup-2']) {
      writeJson(join(root, 'state', 'chats', id, 'meta.json'), {
        chatId: id,
        engine: 'codex',
        cwd: '/workspace/starhive',
        projectPath: '/workspace/starhive',
        mode: 'agent',
        updatedAt: '2026-12-16T09:00:00.000Z',
        closedAt: '2026-12-16T09:00:00.000Z',
        hostInstances: [{ instance: 'i1', startedAt: '2026-12-16T08:50:00.000Z' }],
      })
      writeJsonl(join(root, 'state', 'chats', id, 'events.jsonl'), [
        { seq: 1, event: { type: 'turn_end', usage: { inputTokens: 6000, cacheReadTokens: 0 } } },
        { seq: 2, event: { type: 'turn_end', usage: { inputTokens: 7000, cacheReadTokens: 0 } } },
      ])
      captureChatSessionDigest(root, id, { now })
    }
    // 阶段 1 flow.run_completed 轻采集仅写 digests.jsonl，不直出提案
    captureFlowRunDigest(root, {
      runId: 'run_abc123',
      flowId: 'flow-review',
      botId: 'bot:host:dev1',
      triggerSource: 'schedule',
      status: 'silent',
      startedAt: '2026-12-16T09:05:00.000Z',
      finishedAt: '2026-12-16T09:05:01.000Z',
      durationMs: 1000,
      stepResults: [],
    })
    const digestLines = readFileSync(digestsPath(root), 'utf8').trim().split('\n')
    expect(digestLines.length).toBeGreaterThanOrEqual(3)

    // 阶段 2 Flow Preflight 聚类并按三段式指纹汇聚 + 自动收敛 project 作用域
    const bot = { id: 'bot:host:dev1', kind: 'host', name: 'Host', hostDeviceId: 'dev1' } as BotDefinition
    const flow = {
      id: 'flow-session-review',
      name: 'Daily Session Review',
      enabled: true,
      preflight: { target: 'any_scoped_device', sessionReview: true },
      steps: [],
    } as unknown as ScenarioFlow
    const pre1 = await runFlowPreflight(
      {
        selfDeviceId: 'dev1',
        getTags: () => ({ version: 1, deviceTags: {}, projectTags: {} }),
        listKnownDeviceIds: () => ['dev1'],
        dispatchTask: vi.fn(),
        brokerRoot: root,
        now: () => now.getTime(),
      },
      bot,
      flow,
      new AbortController().signal,
    )
    expect(pre1.pass).toBe(true)
    expect(pre1.sessionReviewContext).toContain('dcp_memory:zero_cache_hit:starhive')
    expect(pre1.sessionReviewContext).toContain('occ=2')
    expect(pre1.sessionReviewContext).toContain('scope=project:/workspace/starhive')

    // 无新增高信号时 Flow Preflight 0-Token 跳过
    const pre2 = await runFlowPreflight(
      {
        selfDeviceId: 'dev1',
        getTags: () => ({ version: 1, deviceTags: {}, projectTags: {} }),
        listKnownDeviceIds: () => ['dev1'],
        dispatchTask: vi.fn(),
        brokerRoot: root,
        now: () => now.getTime(),
      },
      bot,
      flow,
      new AbortController().signal,
    )
    expect(pre2.pass).toBe(false)
    expect(pre2.reason).toContain('零 Token 跳过')

    // 机械 review:chat:* 与空 affectedFiles 代码提案被准入门禁拦截，append_memory 放行且三段式聚重
    const gated = filterActionableSessionReviewProposals([
      {
        title: '机械单会话模板',
        category: 'engine_adapter',
        severity: 'high',
        fingerprint: 'review:chat:c-dup-1',
        summary: '机械模板',
        context: 'ctx',
        proposedPlan: 'plan',
        affectedFiles: [],
      },
      {
        title: '空文件代码提案',
        category: 'engine_adapter',
        severity: 'high',
        fingerprint: 'engine_adapter:error_or_crash:codex',
        summary: '无文件定位',
        context: 'ctx',
        proposedPlan: 'plan',
        affectedFiles: [],
        applyAction: 'dispatch_task',
      },
      {
        title: '规则沉淀进记忆',
        category: 'prompt_skill',
        severity: 'medium',
        fingerprint: 'prompt_skill:high_correction:starhive:seq-1-20',
        summary: '沉淀用户偏好',
        context: 'ctx',
        proposedPlan: '- 先跑单测再提交',
        affectedFiles: [],
        applyAction: 'append_memory',
        evidenceRefs: ['chat:c-dup-1'],
      },
      {
        title: '修复 Prompt Cache 失效 #1',
        category: 'dcp_memory',
        severity: 'high',
        fingerprint: 'dcp_memory:zero_cache_hit:starhive:chat:c-dup-1',
        summary: 's1',
        context: 'c1',
        proposedPlan: 'p1',
        affectedFiles: ['packages/broker/src/hostAgent/stateProjection.ts'],
        applyAction: 'dispatch_task',
        evidenceRefs: ['chat:c-dup-1'],
      },
      {
        title: '修复 Prompt Cache 失效 #2',
        category: 'dcp_memory',
        severity: 'high',
        fingerprint: 'dcp_memory:zero_cache_hit:starhive:chat:c-dup-2',
        summary: 's2',
        context: 'c2',
        proposedPlan: 'p2',
        affectedFiles: ['packages/broker/src/hostAgent/stateProjection.ts'],
        applyAction: 'dispatch_task',
        evidenceRefs: ['chat:c-dup-2'],
      },
    ])
    expect(gated).toHaveLength(2)
    expect(gated[0]?.fingerprint).toBe('dcp_memory:zero_cache_hit:starhive')
    expect(gated[0]?.occurrenceCount).toBe(2)
    expect(gated[0]?.evidenceRefs).toEqual(['chat:c-dup-1', 'chat:c-dup-2'])
    expect(gated[1]?.applyAction).toBe('append_memory')
    expect(normalizeThreePartFingerprint('dcp_memory:zero_cache_hit:starhive:seq-1-50', 'dcp_memory')).toBe(
      'dcp_memory:zero_cache_hit:starhive',
    )

    // ProposalStore 自动收敛 device -> project 作用域并验证 stateProjection Top-3 注意力预算
    const store = new ProposalStore(root)
    const pA = store.createOrAccumulate(
      {
        scope: { kind: 'device' },
        title: 'P1',
        category: 'dcp_memory',
        severity: 'high',
        fingerprint: 'dcp_memory:zero_cache_hit:starhive:chat:c-dup-1',
        summary: 's',
        context: 'c',
        proposedPlan: 'p',
        affectedFiles: ['packages/broker/src/hostAgent/stateProjection.ts'],
        evidenceRefs: ['chat:c-dup-1'],
      },
      '2026-12-16T10:00:00.000Z',
    )
    expect(pA?.proposal.scope).toEqual({ kind: 'project', projectPath: '/workspace/starhive' })
    const pB = store.createOrAccumulate(
      {
        scope: { kind: 'device' },
        title: 'P1 dup',
        category: 'dcp_memory',
        severity: 'high',
        fingerprint: 'dcp_memory:zero_cache_hit:starhive:chat:c-dup-2',
        summary: 's',
        context: 'c',
        proposedPlan: 'p',
        affectedFiles: ['packages/broker/src/hostAgent/stateProjection.ts'],
        evidenceRefs: ['chat:c-dup-2'],
      },
      '2026-12-16T10:05:00.000Z',
    )
    expect(pB?.created).toBe(false)
    expect(pB?.proposal.occurrenceCount).toBe(2)

    const extraProposals = (['low', 'medium', 'critical', 'high'] as const).map((severity, idx) =>
      store.create(
        {
          scope: { kind: 'device' },
          title: `Extra-${severity}`,
          category: 'ux_attention',
          severity,
          fingerprint: `ux_attention:sig-${idx}:target`,
          summary: `summary-${severity}`,
          context: 'c',
          proposedPlan: 'p',
          affectedFiles: ['a.ts'],
        },
        `2026-12-16T10:1${idx}:00.000Z`,
      )!,
    )
    expect(extraProposals).toHaveLength(4)
    const boardText = renderLayer2LiveStateBoard({
      board: {
        generatedAt: '2026-12-16T10:20:00.000Z',
        scope: { kind: 'device' },
        activeTasks: [],
        pendingDecisions: [],
        pendingProposalsCount: 5,
        enabledCronsCount: 0,
      },
      pendingProposals: store.list(DEVICE_HOST_ID),
      crons: [],
    })
    expect(MAX_LIVE_BOARD_PENDING_PROPOSALS).toBe(3)
    expect(boardText).toContain('Extra-critical')
    expect(boardText).toContain('P1')
    expect(boardText).toContain('x2')
    expect(boardText).toContain('其余 2 条低优先级待确认提案省略')
    expect(boardText).not.toContain('Extra-low')
    expect(clusterHighSignalDigests([])).toEqual([])
  })
})
