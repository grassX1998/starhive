import { execFile, spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import type { BrokerEvtBody, TaskRemoteStatus } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ensureChatDir, writeChatMeta, type ChatMeta } from '../chat/log.js'
import type { GitManager } from '../git/runner.js'
import {
  AUTOPILOT_MESSAGE_PREFIX,
  createDeliveryAutopilot,
  resolveDefaultPolicy,
} from './deliveryAutopilot.js'
import type { ScmManager } from './manager.js'
import { writeTaskRemoteStatus } from './remoteStatusStore.js'
import { createTaskBridgeServer } from './taskBridge.js'

const execFileAsync = promisify(execFile)

const cleanupDirs: string[] = []

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createTempBroker(): Promise<{ root: string; chatId: string }> {
  const root = await mkdtemp(join(tmpdir(), 'starhive-delivery-test-'))
  cleanupDirs.push(root)
  const chatId = 'taskdeliver1'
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
      branch: 'feat/delivery',
      baseBranch: 'main',
      managed: true,
    },
    createdAt: '2026-11-25T10:00:00.000Z',
    updatedAt: '2026-11-25T10:00:00.000Z',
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
    branch: 'feat/delivery',
    baseBranch: 'main',
    headSha: 'sha-111',
    pr: {
      number: 18,
      title: 'feat: delivery autopilot',
      url: 'https://github.com/org/repo/pull/18',
      state: 'open',
      draft: false,
      mergeable: true,
      hasConflicts: false,
      mergeState: 'clean',
    },
    ci: {
      state: 'running',
      total: 1,
      passed: 0,
      failed: 0,
      pending: 1,
      checks: [
        {
          id: 'chk-1',
          name: 'unit-test',
          status: 'in_progress',
        },
      ],
    },
    mergedIntoBase: false,
    syncedAt: '2026-11-25T10:01:00.000Z',
    ...overrides,
  }
}

function makeMockScm(overrides: Partial<ScmManager> = {}): ScmManager {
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
      updatedAt: '2026-11-25T10:00:00.000Z',
    },
    token: 'ghp_test_token_123456',
    branch: 'feat/delivery',
    baseBranch: 'main',
  }
  return {
    accountList: vi.fn(async () => []),
    accountPut: vi.fn(),
    accountDelete: vi.fn(),
    accountTest: vi.fn(),
    projectGet: vi.fn(),
    projectPut: vi.fn(),
    prCreate: vi.fn(async () => ({
      pr: makeRemoteStatus().pr!,
      remoteStatus: makeRemoteStatus(),
    })),
    prUpdate: vi.fn(async input => ({
      pr: { ...makeRemoteStatus().pr!, ...(input.title !== undefined ? { title: input.title } : {}) },
      remoteStatus: makeRemoteStatus(),
    })),
    resolveGitAuth: vi.fn(async () => null),
    getProjectTaskDefaults: vi.fn(async () => null),
    resolveTaskRemote: vi.fn(async () => ctx),
    pollTaskRemote: vi.fn(),
    enableAutoMerge: vi.fn(async () => ({ ok: true, mode: 'native' as const })),
    disableAutoMerge: vi.fn(async () => ({ ok: true })),
    mergePr: vi.fn(async () => ({ merged: true, sha: 'merged-sha' })),
    fetchFailedCheckLog: vi.fn(async () => ({
      name: 'unit-test',
      excerpt: 'Error: expected 1 to equal 2',
      truncated: false,
    })),
    ...overrides,
  } as unknown as ScmManager
}

describe('DeliveryAutopilot & TaskBridge', () => {
  it('原生 Auto-merge 不可用时降级为 broker_fallback，CI 全绿后自动合并且不自动删除 worktree', async () => {
    const { root, chatId } = await createTempBroker()
    const published: BrokerEvtBody<'task.remoteStatus'>[] = []
    const mergePr = vi.fn(async () => ({ merged: true, sha: 'merge-sha-1' }))
    const scm = makeMockScm({
      enableAutoMerge: vi.fn(async () => ({
        ok: false,
        fallbackAllowed: true,
        reason: 'Pull request Auto merge is not allowed for this repository',
      })),
      mergePr,
    })

    const autopilot = createDeliveryAutopilot({
      brokerRoot: root,
      scm,
      getGit: () => undefined,
      getChatBridge: () => null,
      sendTaskRemoteStatus: body => {
        published.push(body)
        return true
      },
      now: () => new Date('2026-11-25T10:05:00.000Z'),
    })

    await writeTaskRemoteStatus(root, chatId, makeRemoteStatus())
    const configured = await autopilot.configureAfterPr(chatId, {
      autoMerge: true,
      mergeMethod: 'squash',
      autoFixCi: true,
      autoResolveConflict: true,
      prNumber: 18,
      headSha: 'sha-111',
    })
    expect(configured.phase).toBe('watching')
    expect(configured.policy.autoMerge).toBe(true)
    expect(configured.policy.autoMergeMode).toBe('broker_fallback')

    const afterPassed = await autopilot.onRemoteStatus(
      chatId,
      makeRemoteStatus({
        ci: {
          state: 'passed',
          total: 1,
          passed: 1,
          failed: 0,
          pending: 0,
          checks: [{ id: 'chk-1', name: 'unit-test', status: 'completed', conclusion: 'success' }],
        },
      }),
    )
    expect(mergePr).toHaveBeenCalledTimes(1)
    expect(afterPassed.mergedIntoBase).toBe(true)
    expect(afterPassed.pr?.state).toBe('merged')
    expect(afterPassed.delivery?.phase).toBe('merged')
    expect(published.length).toBeGreaterThan(0)
  })

  it('CI 失败时自动拉日志唤醒 Agent 修复；同一 SHA 幂等去重，相同错误指纹或达上限触发熔断暂停', async () => {
    const { root, chatId } = await createTempBroker()
    const prompts: string[] = []
    let chatIdle = true
    let logExcerpt = 'TypeError: foo is undefined'
    const scm = makeMockScm({
      fetchFailedCheckLog: vi.fn(async () => ({
        name: 'unit-test',
        excerpt: logExcerpt,
        truncated: false,
      })),
    })

    const autopilot = createDeliveryAutopilot({
      brokerRoot: root,
      scm,
      getGit: () => undefined,
      getChatBridge: () => ({
        isChatIdleAndReady: async () => chatIdle,
        sendAutopilotPrompt: async (_id, prompt) => {
          prompts.push(prompt)
        },
      }),
      sendTaskRemoteStatus: () => true,
      now: () => new Date('2026-11-25T10:05:00.000Z'),
    })

    await writeTaskRemoteStatus(root, chatId, makeRemoteStatus())
    await autopilot.configureAfterPr(chatId, {
      autoMerge: false,
      autoFixCi: true,
      maxCiFixRounds: 2,
      prNumber: 18,
      headSha: 'sha-111',
    })

    const failedStatus = makeRemoteStatus({
      headSha: 'sha-111',
      ci: {
        state: 'failed',
        total: 1,
        passed: 0,
        failed: 1,
        pending: 0,
        checks: [{ id: 'chk-1', name: 'unit-test', status: 'completed', conclusion: 'failure' }],
      },
    })

    // 对话忙时不打断
    chatIdle = false
    const busyRes = await autopilot.onRemoteStatus(chatId, failedStatus)
    expect(prompts).toHaveLength(0)
    expect(busyRes.delivery?.phase).toBe('watching')

    // 空闲后第 1 轮触发
    chatIdle = true
    const round1 = await autopilot.onRemoteStatus(chatId, failedStatus)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain(AUTOPILOT_MESSAGE_PREFIX)
    expect(prompts[0]).toContain('TypeError: foo is undefined')
    expect(round1.delivery?.phase).toBe('fixing_ci')
    expect(round1.delivery?.ciFixRounds).toBe(1)

    // 同一 SHA 不重复触发
    await autopilot.onRemoteStatus(chatId, failedStatus)
    expect(prompts).toHaveLength(1)

    // 新 SHA 但完全相同的错误日志指纹 → 提前熔断暂停
    const sameErrRes = await autopilot.onRemoteStatus(chatId, {
      ...failedStatus,
      headSha: 'sha-222',
    })
    expect(prompts).toHaveLength(1)
    expect(sameErrRes.delivery?.phase).toBe('paused')
    expect(sameErrRes.delivery?.pausedReason).toContain('连续两次 CI 失败日志完全相同')

    // 恢复托管后，不同日志触发第 1 轮，再新 SHA 不同日志触发第 2 轮，第 3 次达上限熔断
    await autopilot.handleUpdate({ chatId, action: 'resume' })
    logExcerpt = 'AssertionError: A != B'
    await autopilot.onRemoteStatus(chatId, { ...failedStatus, headSha: 'sha-333' })
    logExcerpt = 'AssertionError: C != D'
    await autopilot.onRemoteStatus(chatId, { ...failedStatus, headSha: 'sha-444' })
    expect(prompts).toHaveLength(3)

    logExcerpt = 'AssertionError: E != F'
    const capped = await autopilot.onRemoteStatus(chatId, { ...failedStatus, headSha: 'sha-555' })
    expect(prompts).toHaveLength(3)
    expect(capped.delivery?.phase).toBe('paused')
    expect(capped.delivery?.pausedReason).toContain('已达上限')
  })

  it('检测到代码冲突时预拉基线并唤醒 Agent 解冲突；用户手动中断立即暂停托管', async () => {
    const { root, chatId } = await createTempBroker()
    const prompts: string[] = []
    const fetchMock = vi.fn(async () => undefined)
    const git = {
      fetch: fetchMock,
      mergeCheck: vi.fn(async () => ({
        isAncestor: false,
        dirtyFiles: 0,
        unpushedCommits: 0,
        headSha: 'base-sha-999',
      })),
    } as unknown as GitManager

    const autopilot = createDeliveryAutopilot({
      brokerRoot: root,
      scm: makeMockScm(),
      getGit: () => git,
      getChatBridge: () => ({
        isChatIdleAndReady: async () => true,
        sendAutopilotPrompt: async (_id, prompt) => {
          prompts.push(prompt)
        },
      }),
      sendTaskRemoteStatus: () => true,
      now: () => new Date('2026-11-25T10:05:00.000Z'),
    })

    await writeTaskRemoteStatus(root, chatId, makeRemoteStatus())
    await autopilot.configureAfterPr(chatId, {
      autoResolveConflict: true,
      conflictStrategy: 'merge',
      prNumber: 18,
      headSha: 'sha-111',
    })

    const conflictStatus = makeRemoteStatus({
      pr: {
        ...makeRemoteStatus().pr!,
        mergeable: false,
        hasConflicts: true,
        mergeState: 'dirty',
      },
    })
    const res = await autopilot.onRemoteStatus(chatId, conflictStatus)
    expect(fetchMock).toHaveBeenCalled()
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('代码冲突解决')
    expect(prompts[0]).toContain('git merge origin/main')
    expect(res.delivery?.phase).toBe('resolving_conflict')

    // 用户手动中断 -> 立即暂停
    await autopilot.onUserInterrupt(chatId)
    const paused = await autopilot.getState(chatId)
    expect(paused?.phase).toBe('paused')
    expect(paused?.pausedReason).toContain('手动中断')
  })

  it('TaskBridge CLI (starhive-task) 安全代理 status/push/pr create/pause 且吊销令牌后拒绝访问', async () => {
    const { root, chatId } = await createTempBroker()
    const pushMock = vi.fn(async () => ({
      remote: 'origin',
      branch: 'feat/delivery',
      headSha: 'sha-new',
    }))
    const git = {
      status: vi.fn(async () => ({ branch: 'feat/delivery', ahead: 1, behind: 0, changes: [] })),
      mergeCheck: vi.fn(async () => ({
        isAncestor: false,
        dirtyFiles: 0,
        unpushedCommits: 1,
        headSha: 'sha-111',
      })),
      fetch: vi.fn(async () => undefined),
      push: pushMock,
    } as unknown as GitManager
    const scm = makeMockScm()
    const autopilot = createDeliveryAutopilot({
      brokerRoot: root,
      scm,
      getGit: () => git,
      getChatBridge: () => null,
      sendTaskRemoteStatus: () => true,
    })
    const bridge = createTaskBridgeServer({
      brokerRoot: root,
      scm,
      getGit: () => git,
      getTaskMonitor: () => null,
      getDeliveryAutopilot: () => autopilot,
    })

    try {
      const ctx = await bridge.issueForChat(chatId)
      const cli = join(ctx.binDir, 'starhive-task')
      const env = {
        ...process.env,
        STARHIVE_TASK_BRIDGE_SOCKET: ctx.socketPath,
        STARHIVE_TASK_BRIDGE_TOKEN: ctx.token,
      }

      const pushOut = await execFileAsync(cli, ['push'], { env })
      expect(JSON.parse(pushOut.stdout)).toMatchObject({ branch: 'feat/delivery', headSha: 'sha-new' })
      expect(pushMock).toHaveBeenCalledWith(
        expect.objectContaining({ branch: 'feat/delivery', setUpstream: true }),
      )

      const prOut = await execFileAsync(
        cli,
        ['pr', 'create', '--title', 'feat: auto delivery', '--auto-merge', '--auto-fix-ci'],
        { env },
      )
      const prJson = JSON.parse(prOut.stdout) as { pr: { number: number }; delivery: { phase: string } }
      expect(prJson.pr.number).toBe(18)
      expect(prJson.delivery.phase).toBe('watching')

      const bodyFile = join(root, 'pr-body.md')
      await writeFile(bodyFile, '## 摘要\n- 支持 `pr update --body-file`\n', 'utf8')
      const updOut = await execFileAsync(
        cli,
        ['pr', 'update', '--title', 'feat: updated title', '--body-file', bodyFile, '--auto-merge', 'off'],
        { env },
      )
      const updJson = JSON.parse(updOut.stdout) as {
        pr: { number: number; title: string }
        delivery: { policy: { autoMerge: boolean } }
      }
      expect(updJson.pr.title).toBe('feat: updated title')
      expect(updJson.delivery.policy.autoMerge).toBe(false)
      expect(scm.prUpdate).toHaveBeenCalledWith({
        chatId,
        title: 'feat: updated title',
        body: '## 摘要\n- 支持 `pr update --body-file`\n',
      })

      // 支持 --body-file - 从 stdin 读取多行正文
      const stdinOut = await new Promise<string>((resolvePromise, rejectPromise) => {
        const child = spawn(cli, ['pr', 'update', '--body-file', '-'], { env })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', chunk => {
          stdout += String(chunk)
        })
        child.stderr.on('data', chunk => {
          stderr += String(chunk)
        })
        child.on('error', rejectPromise)
        child.on('close', code => {
          if (code === 0) resolvePromise(stdout)
          else rejectPromise(new Error(stderr || `exit ${code}`))
        })
        child.stdin.end('## Stdin Body\nline 2')
      })
      expect(JSON.parse(stdinOut).pr.number).toBe(18)
      expect(scm.prUpdate).toHaveBeenLastCalledWith({
        chatId,
        body: '## Stdin Body\nline 2',
      })

      await expect(
        execFileAsync(cli, ['pr', 'update', '--body', 'a', '--body-file', bodyFile], { env }),
      ).rejects.toThrow(/不能同时使用/)
      await expect(execFileAsync(cli, ['pr', 'update'], { env })).rejects.toThrow(/至少需要指定一个更新参数/)
      await expect(execFileAsync(cli, ['pr', 'update', '--title', '   '], { env })).rejects.toThrow(
        /--title 不能为空/,
      )

      const pauseOut = await execFileAsync(cli, ['pause', '--reason', '需要人工确认业务冲突'], { env })
      expect(JSON.parse(pauseOut.stdout).delivery.phase).toBe('paused')

      bridge.revokeForChat(chatId)
      await expect(execFileAsync(cli, ['status'], { env })).rejects.toThrow(/unauthorized/)
    } finally {
      await bridge.stop()
    }
  })

  it('TaskBridge 令牌持久化到 state 目录：Broker 热更重启后旧 agent-host 令牌持续有效，吊销后不复活', async () => {
    const { root, chatId } = await createTempBroker()
    const git = {
      status: vi.fn(async () => ({ branch: 'feat/delivery', ahead: 0, behind: 0, changes: [] })),
      mergeCheck: vi.fn(async () => ({
        isAncestor: false,
        dirtyFiles: 0,
        unpushedCommits: 0,
        headSha: 'sha-restart',
      })),
      fetch: vi.fn(async () => undefined),
      push: vi.fn(),
    } as unknown as GitManager
    const scm = makeMockScm()

    const bridge1 = createTaskBridgeServer({
      brokerRoot: root,
      scm,
      getGit: () => git,
      getTaskMonitor: () => null,
      getDeliveryAutopilot: () => null,
    })
    const ctx = await bridge1.issueForChat(chatId)
    const cli = join(ctx.binDir, 'starhive-task')
    const env = {
      ...process.env,
      STARHIVE_TASK_BRIDGE_SOCKET: ctx.socketPath,
      STARHIVE_TASK_BRIDGE_TOKEN: ctx.token,
    }
    await bridge1.stop()

    // 模拟 Broker 重启后直接 start()（不再为该保活会话重新 issueForChat）
    const bridge2 = createTaskBridgeServer({
      brokerRoot: root,
      scm,
      getGit: () => git,
      getTaskMonitor: () => null,
      getDeliveryAutopilot: () => null,
    })
    try {
      await bridge2.start()
      const statusOut = await execFileAsync(cli, ['status'], { env })
      expect(JSON.parse(statusOut.stdout)).toMatchObject({
        branch: 'feat/delivery',
        headSha: 'sha-restart',
      })

      // 吊销后重启也不应复活
      bridge2.revokeForChat(chatId)
    } finally {
      await bridge2.stop()
    }

    const bridge3 = createTaskBridgeServer({
      brokerRoot: root,
      scm,
      getGit: () => git,
      getTaskMonitor: () => null,
      getDeliveryAutopilot: () => null,
    })
    try {
      await bridge3.start()
      await expect(execFileAsync(cli, ['status'], { env })).rejects.toThrow(/unauthorized/)
    } finally {
      await bridge3.stop()
    }
  })

  it('默认托管重试轮数提升为 CI 6 轮、冲突 5 轮，且 Base branch was modified 瞬时合并错误自动重试', async () => {
    const defaults = resolveDefaultPolicy()
    expect(defaults.maxCiFixRounds).toBe(6)
    expect(defaults.maxConflictRounds).toBe(5)

    const { root, chatId } = await createTempBroker()
    const mergePr = vi
      .fn()
      .mockRejectedValueOnce(
        new Error('合并 GitHub Pull Request 失败：Base branch was modified. Review and try the merge again.'),
      )
      .mockRejectedValueOnce(
        new Error('合并 GitHub Pull Request 失败：Base branch was modified. Review and try the merge again.'),
      )
      .mockResolvedValueOnce({ merged: true })

    const scm = makeMockScm({
      enableAutoMerge: vi.fn(async () => ({
        ok: false,
        fallbackAllowed: true,
        reason: 'repo auto-merge disabled',
      })),
      mergePr,
    })

    const autopilot = createDeliveryAutopilot({
      brokerRoot: root,
      scm,
      getGit: () => undefined,
      getChatBridge: () => null,
      sendTaskRemoteStatus: () => true,
      now: () => new Date('2026-11-26T05:20:00.000Z'),
    })

    await writeTaskRemoteStatus(root, chatId, makeRemoteStatus())
    await autopilot.configureAfterPr(chatId, {
      autoMerge: true,
      mergeMethod: 'squash',
      prNumber: 18,
      headSha: 'sha-111',
    })

    const passedStatus = makeRemoteStatus({
      headSha: 'sha-111',
      ci: {
        state: 'passed',
        total: 1,
        passed: 1,
        failed: 0,
        pending: 0,
        checks: [{ id: 'chk-1', name: 'unit-test', status: 'completed', conclusion: 'success' }],
      },
    })

    // 前两次遇到 Base branch was modified 保持 watching 以便下轮重试
    const first = await autopilot.onRemoteStatus(chatId, passedStatus)
    expect(first.delivery?.phase).toBe('watching')
    const second = await autopilot.onRemoteStatus(chatId, passedStatus)
    expect(second.delivery?.phase).toBe('watching')

    // 第三次合并成功
    const third = await autopilot.onRemoteStatus(chatId, passedStatus)
    expect(mergePr).toHaveBeenCalledTimes(3)
    expect(third.delivery?.phase).toBe('merged')
    expect(third.mergedIntoBase).toBe(true)

    // 若连续 4 次（首次 + 3 次重试）都遇瞬时错误则暂停
    const { root: root2, chatId: chatId2 } = await createTempBroker()
    const alwaysFail = vi
      .fn()
      .mockRejectedValue(
        new Error('合并 GitHub Pull Request 失败：Base branch was modified. Review and try the merge again.'),
      )
    const autopilot2 = createDeliveryAutopilot({
      brokerRoot: root2,
      scm: makeMockScm({
        enableAutoMerge: vi.fn(async () => ({
          ok: false,
          fallbackAllowed: true,
          reason: 'repo auto-merge disabled',
        })),
        mergePr: alwaysFail,
      }),
      getGit: () => undefined,
      getChatBridge: () => null,
      sendTaskRemoteStatus: () => true,
      now: () => new Date('2026-11-26T05:20:00.000Z'),
    })
    await writeTaskRemoteStatus(root2, chatId2, makeRemoteStatus())
    await autopilot2.configureAfterPr(chatId2, {
      autoMerge: true,
      mergeMethod: 'squash',
      prNumber: 18,
      headSha: 'sha-222',
    })
    const passed2 = { ...passedStatus, headSha: 'sha-222' }
    expect((await autopilot2.onRemoteStatus(chatId2, passed2)).delivery?.phase).toBe('watching')
    expect((await autopilot2.onRemoteStatus(chatId2, passed2)).delivery?.phase).toBe('watching')
    expect((await autopilot2.onRemoteStatus(chatId2, passed2)).delivery?.phase).toBe('watching')
    const paused = await autopilot2.onRemoteStatus(chatId2, passed2)
    expect(paused.delivery?.phase).toBe('paused')
    expect(paused.delivery?.pausedReason).toContain('Base branch was modified')
  })
})
