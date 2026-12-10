import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { TaskRemoteStatus } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ensureChatDir, writeChatMeta, type ChatMeta } from '../chat/log.js'
import type { GitManager } from '../git/runner.js'
import { createDeliveryAutopilot } from './deliveryAutopilot.js'
import { ScmError } from './errors.js'
import type { ScmManager } from './manager.js'
import { writeTaskRemoteStatus } from './remoteStatusStore.js'
import { createTaskMonitor } from './taskMonitor.js'

const cleanupDirs: string[] = []

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createTempBroker(): Promise<{ root: string; chatId: string }> {
  const root = await mkdtemp(join(tmpdir(), 'starhive-delivery-conflict-test-'))
  cleanupDirs.push(root)
  const chatId = 'taskconflict1'
  await ensureChatDir(root, chatId)
  const meta: ChatMeta = {
    chatId,
    engine: 'claude',
    cwd: join(root, 'wt'),
    mode: 'default',
    kind: 'task',
    projectPath: join(root, 'repo'),
    worktree: {
      path: join(root, 'wt'),
      branch: 'feat/conflict-opt',
      baseBranch: 'main',
      managed: true,
    },
    createdAt: '2026-12-04T08:00:00.000Z',
    updatedAt: '2026-12-04T08:00:00.000Z',
    configRev: 1,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
  }
  await writeChatMeta(root, meta)
  return { root, chatId }
}

function makeRemoteStatus(overrides: Partial<TaskRemoteStatus> = {}): TaskRemoteStatus {
  return {
    provider: 'github',
    host: 'github.com',
    ownerRepo: 'org/repo',
    branch: 'feat/conflict-opt',
    baseBranch: 'main',
    headSha: 'sha-100',
    pr: {
      number: 42,
      title: 'feat: merge conflict recovery',
      url: 'https://github.com/org/repo/pull/42',
      state: 'open',
      draft: false,
      mergeable: true,
      hasConflicts: false,
      mergeState: 'clean',
    },
    ci: {
      state: 'passed',
      total: 1,
      passed: 1,
      failed: 0,
      pending: 0,
      checks: [{ id: 'chk-1', name: 'ci', status: 'completed', conclusion: 'success' }],
    },
    mergedIntoBase: false,
    syncedAt: '2026-12-04T08:01:00.000Z',
    ...overrides,
  }
}

function makeUnknownPr(
  base = makeRemoteStatus().pr!,
): NonNullable<TaskRemoteStatus['pr']> {
  const { mergeable: _m, hasConflicts: _c, ...rest } = base
  return { ...rest, mergeState: 'unknown' }
}

function makeFallbackScm(overrides: Partial<ScmManager> = {}): ScmManager {
  const ctx = {
    config: null,
    host: 'github.com',
    ownerRepo: 'org/repo',
    provider: 'github' as const,
    account: {
      accountId: 'acc1',
      provider: 'github' as const,
      name: 'gh',
      host: 'github.com',
      apiBaseUrl: 'https://api.github.com',
      tokenSet: true,
      proxyMode: 'auto' as const,
      updatedAt: '2026-12-04T08:00:00.000Z',
    },
    token: 'ghp_test_token_999',
    branch: 'feat/conflict-opt',
    baseBranch: 'main',
  }
  return {
    getProjectTaskDefaults: vi.fn(async () => null),
    resolveTaskRemote: vi.fn(async () => ctx),
    pollTaskRemote: vi.fn(),
    enableAutoMerge: vi.fn(async () => ({
      ok: false,
      fallbackAllowed: true,
      reason: 'Auto-merge disabled on repo',
    })),
    disableAutoMerge: vi.fn(async () => ({ ok: true })),
    mergePr: vi.fn(async () => ({ merged: true, sha: 'merge-ok-sha' })),
    fetchFailedCheckLog: vi.fn(),
    ...overrides,
  } as unknown as ScmManager
}

function makeGit(getBaseSha: () => string): GitManager {
  return {
    fetch: vi.fn(async () => undefined),
    mergeCheck: vi.fn(async () => ({
      isAncestor: false,
      dirtyFiles: 0,
      unpushedCommits: 0,
      hasCommits: true,
      headSha: getBaseSha(),
    })),
  } as unknown as GitManager
}

function makeChatBridge(prompts: string[], isIdle: () => boolean = () => true) {
  return {
    isChatIdleAndReady: async () => isIdle(),
    sendAutopilotPrompt: async (_id: string, prompt: string) => {
      prompts.push(prompt)
    },
  }
}

describe('DeliveryAutopilot mergeState=unknown & Merge API 冲突恢复', () => {
  it('mergeState=unknown 时不立即调用 Merge API，按退避计划刷新直至状态明确后合并或进入解冲突', async () => {
    const { root, chatId } = await createTempBroker()
    const scheduled: Array<{ chatId: string; delayMs: number }> = []
    const mergePr = vi.fn(async () => ({ merged: true, sha: 'merged-1' }))
    const scm = makeFallbackScm({ mergePr })

    let nowMs = Date.parse('2026-12-04T08:05:00.000Z')
    const autopilot = createDeliveryAutopilot({
      brokerRoot: root,
      scm,
      getGit: () => undefined,
      getChatBridge: () => null,
      sendTaskRemoteStatus: () => true,
      scheduleRefresh: (id, delayMs) => scheduled.push({ chatId: id, delayMs }),
      now: () => new Date(nowMs),
      maxUnknownMergeStateRetries: 3,
      unknownMergeBackoffMs: [3_000, 6_000, 12_000],
    })

    await writeTaskRemoteStatus(root, chatId, makeRemoteStatus())
    await autopilot.configureAfterPr(chatId, {
      autoMerge: true,
      autoResolveConflict: true,
      prNumber: 42,
      headSha: 'sha-100',
    })

    const unknownStatus = makeRemoteStatus({
      headSha: 'sha-100',
      pr: makeUnknownPr(),
      ci: { state: 'none', total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
    })

    // 第 1、2 次 mergeState=unknown：暂不调 mergePr，按退避延迟调度刷新
    const r1 = await autopilot.onRemoteStatus(chatId, unknownStatus)
    expect(r1.delivery?.phase).toBe('watching')
    expect(mergePr).not.toHaveBeenCalled()
    expect(scheduled).toEqual([{ chatId, delayMs: 3_000 }])

    nowMs += 3_000
    const r2 = await autopilot.onRemoteStatus(chatId, unknownStatus)
    expect(r2.delivery?.phase).toBe('watching')
    expect(mergePr).not.toHaveBeenCalled()
    expect(scheduled).toEqual([
      { chatId, delayMs: 3_000 },
      { chatId, delayMs: 6_000 },
    ])

    // 限流期间仍推迟 mergePr，但不额外调度刷新
    const rRateLimited = await autopilot.onRemoteStatus(chatId, {
      ...unknownStatus,
      rateLimitedUntil: new Date(nowMs + 60_000).toISOString(),
    })
    expect(rRateLimited.delivery?.phase).toBe('watching')
    expect(mergePr).not.toHaveBeenCalled()
    expect(scheduled).toHaveLength(2)

    // 刷新后变为 clean -> 立即合并成功
    const r3 = await autopilot.onRemoteStatus(chatId, makeRemoteStatus({ headSha: 'sha-100' }))
    expect(mergePr).toHaveBeenCalledTimes(1)
    expect(r3.delivery?.phase).toBe('merged')
    expect(r3.mergedIntoBase).toBe(true)
  })

  it('mergeState=unknown 达到重试上限或等待超时后回退尝试合并，避免无限死等', async () => {
    // 场景 A：达到重试上限回退
    const { root: rootA, chatId: chatA } = await createTempBroker()
    const mergePrA = vi.fn(async () => ({ merged: true, sha: 'fallback-merged' }))
    const scheduledA: number[] = []
    const autopilotA = createDeliveryAutopilot({
      brokerRoot: rootA,
      scm: makeFallbackScm({ mergePr: mergePrA }),
      getGit: () => undefined,
      getChatBridge: () => null,
      sendTaskRemoteStatus: () => true,
      scheduleRefresh: (_id, delayMs) => scheduledA.push(delayMs),
      now: () => new Date('2026-12-04T08:10:00.000Z'),
      maxUnknownMergeStateRetries: 2,
      unknownMergeBackoffMs: [1_000, 2_000],
    })
    await writeTaskRemoteStatus(rootA, chatA, makeRemoteStatus())
    await autopilotA.configureAfterPr(chatA, { autoMerge: true, prNumber: 42, headSha: 'sha-100' })

    const unknownStatus = makeRemoteStatus({ pr: makeUnknownPr() })
    expect((await autopilotA.onRemoteStatus(chatA, unknownStatus)).delivery?.phase).toBe('watching')
    expect((await autopilotA.onRemoteStatus(chatA, unknownStatus)).delivery?.phase).toBe('watching')
    expect(mergePrA).not.toHaveBeenCalled()
    expect(scheduledA).toEqual([1_000, 2_000])

    // 第 3 次超过 2 次等待预算 -> 回退执行 mergePr 并成功合并
    const resA = await autopilotA.onRemoteStatus(chatA, unknownStatus)
    expect(mergePrA).toHaveBeenCalledTimes(1)
    expect(resA.delivery?.phase).toBe('merged')

    // 场景 B：达到等待超时预算回退
    const { root: rootB, chatId: chatB } = await createTempBroker()
    const mergePrB = vi.fn(async () => ({ merged: true, sha: 'timeout-fallback' }))
    let nowB = Date.parse('2026-12-04T08:20:00.000Z')
    const autopilotB = createDeliveryAutopilot({
      brokerRoot: rootB,
      scm: makeFallbackScm({ mergePr: mergePrB }),
      getGit: () => undefined,
      getChatBridge: () => null,
      sendTaskRemoteStatus: () => true,
      now: () => new Date(nowB),
      maxUnknownMergeStateRetries: 10,
      maxUnknownMergeStateWaitMs: 30_000,
    })
    await writeTaskRemoteStatus(rootB, chatB, makeRemoteStatus())
    await autopilotB.configureAfterPr(chatB, { autoMerge: true, prNumber: 42, headSha: 'sha-100' })

    expect((await autopilotB.onRemoteStatus(chatB, unknownStatus)).delivery?.phase).toBe('watching')
    expect(mergePrB).not.toHaveBeenCalled()

    nowB += 35_000
    const resB = await autopilotB.onRemoteStatus(chatB, unknownStatus)
    expect(mergePrB).toHaveBeenCalledTimes(1)
    expect(resB.delivery?.phase).toBe('merged')
  })

  it('Merge API 返回 Pull Request has merge conflicts 时自动触发下一轮解冲突；达 maxConflictRounds 上限时正确 paused', async () => {
    const { root, chatId } = await createTempBroker()
    const prompts: string[] = []
    let baseSha = 'base-1'
    const mergePr = vi
      .fn()
      .mockRejectedValueOnce(
        new ScmError('BAD_REQUEST', '合并 GitHub Pull Request 失败：Pull Request has merge conflicts', 405),
      )
      .mockRejectedValueOnce(
        new ScmError('BAD_REQUEST', '合并 GitLab Merge Request 失败：Branch cannot be merged', 406),
      )
      .mockRejectedValueOnce(
        new ScmError('BAD_REQUEST', '合并 GitHub Pull Request 失败：Pull Request has merge conflicts', 405),
      )

    const autopilot = createDeliveryAutopilot({
      brokerRoot: root,
      scm: makeFallbackScm({ mergePr }),
      getGit: () => makeGit(() => baseSha),
      getChatBridge: () => makeChatBridge(prompts),
      sendTaskRemoteStatus: () => true,
      now: () => new Date('2026-12-04T08:30:00.000Z'),
    })

    await writeTaskRemoteStatus(root, chatId, makeRemoteStatus())
    await autopilot.configureAfterPr(chatId, {
      autoMerge: true,
      autoResolveConflict: true,
      maxConflictRounds: 2,
      prNumber: 42,
      headSha: 'sha-1',
    })

    // 第 1 轮：Merge API 报 405 Pull Request has merge conflicts -> 不 paused，唤醒解冲突第 1 轮
    const r1 = await autopilot.onRemoteStatus(chatId, makeRemoteStatus({ headSha: 'sha-1' }))
    expect(r1.delivery?.phase).toBe('resolving_conflict')
    expect(r1.delivery?.conflictRounds).toBe(1)
    expect(r1.delivery?.pausedReason).toBeUndefined()
    expect(r1.pr?.hasConflicts).toBe(true)
    expect(r1.pr?.mergeState).toBe('dirty')
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('第 1/2 轮')

    // 同一 headSha 再次轮询：不重复派发，不再调 mergePr
    const r1Dup = await autopilot.onRemoteStatus(chatId, makeRemoteStatus({ headSha: 'sha-1' }))
    expect(r1Dup.delivery?.phase).toBe('resolving_conflict')
    expect(prompts).toHaveLength(1)
    expect(mergePr).toHaveBeenCalledTimes(1)

    // Agent 推送新提交 sha-2：先遇 mergeState=unknown 不急于 merge；刷新为 clean 后再撞冲突 -> 自动进第 2 轮
    baseSha = 'base-2'
    const r2Unknown = await autopilot.onRemoteStatus(
      chatId,
      makeRemoteStatus({ headSha: 'sha-2', pr: makeUnknownPr() }),
    )
    expect(r2Unknown.delivery?.phase).toBe('watching')
    expect(mergePr).toHaveBeenCalledTimes(1)

    const r2 = await autopilot.onRemoteStatus(chatId, makeRemoteStatus({ headSha: 'sha-2' }))
    expect(r2.delivery?.phase).toBe('resolving_conflict')
    expect(r2.delivery?.conflictRounds).toBe(2)
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('第 2/2 轮')

    // Agent 推送 sha-3 再次撞冲突：已达 maxConflictRounds=2 上限 -> paused
    baseSha = 'base-3'
    const r3 = await autopilot.onRemoteStatus(chatId, makeRemoteStatus({ headSha: 'sha-3' }))
    expect(r3.delivery?.phase).toBe('paused')
    expect(r3.delivery?.pausedReason).toContain('代码冲突自动解决已达上限（2 轮）')
    expect(prompts).toHaveLength(2)
  })

  it('未开启 autoResolveConflict、遇权限/非冲突错误或同一 conflictKey 重复冲突时正确 paused 避免死循环', async () => {
    // 1) 未开启 autoResolveConflict -> 直接 paused
    const { root: root1, chatId: chat1 } = await createTempBroker()
    const prompts1: string[] = []
    const autopilot1 = createDeliveryAutopilot({
      brokerRoot: root1,
      scm: makeFallbackScm({
        mergePr: vi.fn().mockRejectedValue(
          new ScmError('BAD_REQUEST', '合并 GitHub Pull Request 失败：Pull Request has merge conflicts', 405),
        ),
      }),
      getGit: () => undefined,
      getChatBridge: () => makeChatBridge(prompts1),
      sendTaskRemoteStatus: () => true,
    })
    await writeTaskRemoteStatus(root1, chat1, makeRemoteStatus())
    await autopilot1.configureAfterPr(chat1, {
      autoMerge: true,
      autoResolveConflict: false,
      prNumber: 42,
      headSha: 'sha-1',
    })
    const res1 = await autopilot1.onRemoteStatus(chat1, makeRemoteStatus({ headSha: 'sha-1' }))
    expect(res1.delivery?.phase).toBe('paused')
    expect(res1.delivery?.pausedReason).toContain('Pull Request has merge conflicts')
    expect(prompts1).toHaveLength(0)

    // 2) 开启 autoResolveConflict 但遇 403 权限错误 -> 直接 paused
    const { root: root2, chatId: chat2 } = await createTempBroker()
    const prompts2: string[] = []
    const autopilot2 = createDeliveryAutopilot({
      brokerRoot: root2,
      scm: makeFallbackScm({
        mergePr: vi.fn().mockRejectedValue(
          new ScmError('UNAUTHORIZED', 'GitHub 鉴权或权限不足：Resource not accessible by integration', 403),
        ),
      }),
      getGit: () => undefined,
      getChatBridge: () => makeChatBridge(prompts2),
      sendTaskRemoteStatus: () => true,
    })
    await writeTaskRemoteStatus(root2, chat2, makeRemoteStatus())
    await autopilot2.configureAfterPr(chat2, {
      autoMerge: true,
      autoResolveConflict: true,
      prNumber: 42,
      headSha: 'sha-1',
    })
    const res2 = await autopilot2.onRemoteStatus(chat2, makeRemoteStatus({ headSha: 'sha-1' }))
    expect(res2.delivery?.phase).toBe('paused')
    expect(res2.delivery?.conflictRounds).toBe(0)
    expect(prompts2).toHaveLength(0)

    // 3) 同一 headSha:baseSha 在空闲态再次撞 Merge API 冲突 -> 去重不重复派发并 paused 防死循环
    const { root: root3, chatId: chat3 } = await createTempBroker()
    const prompts3: string[] = []
    const autopilot3 = createDeliveryAutopilot({
      brokerRoot: root3,
      scm: makeFallbackScm({
        mergePr: vi.fn().mockRejectedValue(
          new ScmError('BAD_REQUEST', '合并 GitHub Pull Request 失败：Pull Request has merge conflicts', 405),
        ),
      }),
      getGit: () => makeGit(() => 'base-fixed'),
      getChatBridge: () => makeChatBridge(prompts3),
      sendTaskRemoteStatus: () => true,
    })
    await writeTaskRemoteStatus(root3, chat3, makeRemoteStatus())
    await autopilot3.configureAfterPr(chat3, {
      autoMerge: true,
      autoResolveConflict: true,
      maxConflictRounds: 5,
      prNumber: 42,
      headSha: 'sha-same',
    })
    const round1 = await autopilot3.onRemoteStatus(chat3, makeRemoteStatus({ headSha: 'sha-same' }))
    expect(round1.delivery?.phase).toBe('resolving_conflict')
    expect(prompts3).toHaveLength(1)

    // 模拟重新进入 watching 但未重置 lastHandledConflictKey，且 headSha 与 baseSha 均未变化
    await autopilot3.configureAfterPr(chat3, {
      autoMerge: true,
      autoResolveConflict: true,
      maxConflictRounds: 5,
      prNumber: 42,
      headSha: 'sha-same',
    })
    const dupConflict = await autopilot3.onRemoteStatus(
      chat3,
      makeRemoteStatus({ headSha: 'sha-same' }),
    )
    expect(dupConflict.delivery?.phase).toBe('paused')
    expect(dupConflict.delivery?.pausedReason).toContain('当前提交已尝试过自动解冲突')
    expect(prompts3).toHaveLength(1)
  })

  it('Merge API 遇冲突但会话正忙时从 merging 回退至 watching，空闲后再触发解冲突；与 TaskMonitor 退避刷新协同完成合并', async () => {
    // 1) 会话忙时不卡死在 merging，空闲后正常唤醒解冲突
    const { root, chatId } = await createTempBroker()
    const prompts: string[] = []
    let idle = false
    const autopilotBusy = createDeliveryAutopilot({
      brokerRoot: root,
      scm: makeFallbackScm({
        mergePr: vi.fn().mockRejectedValue(
          new ScmError('BAD_REQUEST', '合并 GitHub Pull Request 失败：Pull Request has merge conflicts', 405),
        ),
      }),
      getGit: () => makeGit(() => 'base-1'),
      getChatBridge: () => makeChatBridge(prompts, () => idle),
      sendTaskRemoteStatus: () => true,
    })
    await writeTaskRemoteStatus(root, chatId, makeRemoteStatus())
    await autopilotBusy.configureAfterPr(chatId, {
      autoMerge: true,
      autoResolveConflict: true,
      prNumber: 42,
      headSha: 'sha-busy',
    })

    const whileBusy = await autopilotBusy.onRemoteStatus(
      chatId,
      makeRemoteStatus({ headSha: 'sha-busy' }),
    )
    expect(whileBusy.delivery?.phase).toBe('watching')
    expect(prompts).toHaveLength(0)

    idle = true
    const afterIdle = await autopilotBusy.onRemoteStatus(
      chatId,
      makeRemoteStatus({ headSha: 'sha-busy' }),
    )
    expect(afterIdle.delivery?.phase).toBe('resolving_conflict')
    expect(afterIdle.delivery?.conflictRounds).toBe(1)
    expect(prompts).toHaveLength(1)

    // 2) TaskMonitor.scheduleRefresh 与 DeliveryAutopilot 联动：第 1 次 unknown 调度退避刷新，第 2 次 clean 自动合并
    const { root: monRoot, chatId: monChat } = await createTempBroker()
    let pollCalls = 0
    const mergePr = vi.fn(async () => ({ merged: true, sha: 'auto-merged-sha' }))
    const pollTaskRemote = vi.fn(async () => {
      pollCalls += 1
      if (pollCalls === 1) {
        return {
          status: makeRemoteStatus({
            headSha: 'sha-mon',
            pr: makeUnknownPr(),
            ci: { state: 'none', total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
          }),
        }
      }
      return { status: makeRemoteStatus({ headSha: 'sha-mon' }) }
    })
    const scm = makeFallbackScm({ pollTaskRemote, mergePr })
    let monitorRef: ReturnType<typeof createTaskMonitor> | null = null
    const autopilot = createDeliveryAutopilot({
      brokerRoot: monRoot,
      scm,
      getGit: () => undefined,
      getChatBridge: () => null,
      sendTaskRemoteStatus: () => true,
      scheduleRefresh: (id, delayMs) => monitorRef?.scheduleRefresh(id, delayMs),
      unknownMergeBackoffMs: [30],
    })
    const monitor = createTaskMonitor({
      brokerRoot: monRoot,
      scm,
      getGit: () => undefined,
      sendTaskRemoteStatus: () => true,
      onStatusPolled: (id, status) => autopilot.onRemoteStatus(id, status),
    })
    monitorRef = monitor

    try {
      await writeTaskRemoteStatus(monRoot, monChat, makeRemoteStatus({ headSha: 'sha-mon' }))
      await autopilot.configureAfterPr(monChat, {
        autoMerge: true,
        autoResolveConflict: true,
        prNumber: 42,
        headSha: 'sha-mon',
      })

      const first = await monitor.refreshTask(monChat, { force: true })
      expect(first.remoteStatus.delivery?.phase).toBe('watching')
      expect(mergePr).not.toHaveBeenCalled()

      await vi.waitFor(
        async () => {
          const current = await autopilot.getState(monChat)
          expect(current?.phase).toBe('merged')
        },
        { timeout: 2_000 },
      )
      expect(pollTaskRemote).toHaveBeenCalledTimes(2)
      expect(mergePr).toHaveBeenCalledTimes(1)
    } finally {
      monitor.stop()
    }
  })

  it('mergeState=unknown 回退调 Merge API 撞上冲突后自动转入解冲突，推新提交后重新退避刷新并最终合并', async () => {
    const { root, chatId } = await createTempBroker()
    const prompts: string[] = []
    const scheduled: number[] = []
    const mergePr = vi
      .fn()
      .mockRejectedValueOnce(
        new ScmError('BAD_REQUEST', '合并 GitHub Pull Request 失败：Pull Request has merge conflicts', 405),
      )
      .mockResolvedValueOnce({ merged: true, sha: 'final-merged-sha' })

    const autopilot = createDeliveryAutopilot({
      brokerRoot: root,
      scm: makeFallbackScm({ mergePr }),
      getGit: () => makeGit(() => 'base-sha-1'),
      getChatBridge: () => makeChatBridge(prompts),
      sendTaskRemoteStatus: () => true,
      scheduleRefresh: (_id, delayMs) => scheduled.push(delayMs),
      maxUnknownMergeStateRetries: 1,
      unknownMergeBackoffMs: [2_000],
    })
    await writeTaskRemoteStatus(root, chatId, makeRemoteStatus({ headSha: 'sha-old' }))
    await autopilot.configureAfterPr(chatId, {
      autoMerge: true,
      autoResolveConflict: true,
      maxConflictRounds: 5,
      prNumber: 42,
      headSha: 'sha-old',
    })

    const unknownOld = makeRemoteStatus({
      headSha: 'sha-old',
      pr: makeUnknownPr(),
    })
    expect((await autopilot.onRemoteStatus(chatId, unknownOld)).delivery?.phase).toBe('watching')
    expect(mergePr).not.toHaveBeenCalled()

    // 超出 1 次重试回退调 mergePr -> 撞上冲突 -> 自动进入第 1 轮解冲突而非 paused
    const afterFallbackConflict = await autopilot.onRemoteStatus(chatId, unknownOld)
    expect(mergePr).toHaveBeenCalledTimes(1)
    expect(afterFallbackConflict.delivery?.phase).toBe('resolving_conflict')
    expect(afterFallbackConflict.delivery?.conflictRounds).toBe(1)
    expect(prompts).toHaveLength(1)

    // 推送新提交 sha-new -> 先遇 mergeState=unknown 重新开启退避等待 -> 变为 clean 自动合并
    const unknownNew = makeRemoteStatus({ headSha: 'sha-new', pr: makeUnknownPr() })
    const newWait = await autopilot.onRemoteStatus(chatId, unknownNew)
    expect(newWait.delivery?.phase).toBe('watching')
    expect(mergePr).toHaveBeenCalledTimes(1)
    expect(scheduled).toEqual([2_000, 2_000])

    const merged = await autopilot.onRemoteStatus(chatId, makeRemoteStatus({ headSha: 'sha-new' }))
    expect(mergePr).toHaveBeenCalledTimes(2)
    expect(merged.delivery?.phase).toBe('merged')
    expect(merged.mergedIntoBase).toBe(true)
  })

  it('sendAutopilotPrompt 遇到不可恢复错误（如 SUBTASK_READ_ONLY / 会话已关闭）时立即转 paused 而非静默吞错', async () => {
    const { root, chatId } = await createTempBroker()
    const autopilot = createDeliveryAutopilot({
      brokerRoot: root,
      scm: makeFallbackScm(),
      getGit: () => makeGit(() => 'base-sha-err'),
      getChatBridge: () => ({
        isChatIdleAndReady: async () => true,
        sendAutopilotPrompt: async () => {
          throw Object.assign(new Error('该跨项目 Subtask 为严格只读托管任务'), {
            code: 'SUBTASK_READ_ONLY',
          })
        },
      }),
      sendTaskRemoteStatus: () => true,
    })
    await writeTaskRemoteStatus(root, chatId, makeRemoteStatus({ headSha: 'sha-1' }))
    await autopilot.configureAfterPr(chatId, {
      autoMerge: true,
      autoResolveConflict: true,
      prNumber: 42,
      headSha: 'sha-1',
    })
    const res = await autopilot.onRemoteStatus(
      chatId,
      makeRemoteStatus({
        headSha: 'sha-1',
        pr: { ...makeRemoteStatus().pr!, mergeable: false, hasConflicts: true, mergeState: 'dirty' },
      }),
    )
    expect(res.delivery?.phase).toBe('paused')
    expect(res.delivery?.pausedReason).toContain('无法唤醒会话执行自动解冲突')
  })
})
