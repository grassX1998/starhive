import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import type { TaskRemoteStatus } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ensureChatDir, readChatMeta, writeChatMeta, type ChatMeta } from '../chat/log.js'
import { createSubtaskIpcServer } from '../chat/subtaskIpc.js'
import { createGitManager } from '../git/runner.js'
import { createDeliveryAutopilot } from './deliveryAutopilot.js'
import { writeTaskDeliveryState } from './deliveryStore.js'
import { ScmError } from './errors.js'
import { createGitHubAdapter } from './github.js'
import { createGitLabAdapter } from './gitlab.js'
import type { ScmHttpRequest } from './httpClient.js'
import type { ScmManager } from './manager.js'
import { computeRateLimitUntil } from './monitorUtils.js'
import { readTaskRemoteStatus, writeTaskRemoteStatus } from './remoteStatusStore.js'
import { createTaskBridgeServer } from './taskBridge.js'
import { createTaskMonitor } from './taskMonitor.js'

const execFileAsync = promisify(execFile)

async function gitCmd(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>(resolve => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

function makeStatus(overrides: Partial<TaskRemoteStatus> = {}): TaskRemoteStatus {
  return {
    provider: 'github',
    host: 'github.com',
    ownerRepo: 'org/repo',
    branch: 'feat/hardening',
    baseBranch: 'main',
    headSha: 'sha-100',
    pr: {
      number: 42,
      title: 'feat: harden',
      url: 'https://github.com/org/repo/pull/42',
      state: 'open',
      draft: false,
      mergeable: true,
      hasConflicts: false,
      mergeState: 'clean',
    },
    ci: {
      state: 'none',
      total: 0,
      passed: 0,
      failed: 0,
      pending: 0,
      checks: [],
    },
    mergedIntoBase: false,
    syncedAt: '2026-11-26T10:00:00.000Z',
    ...overrides,
  }
}

function makeMockScm(overrides: Partial<ScmManager> = {}): ScmManager {
  const ctx = {
    config: null,
    remoteName: 'origin',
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
      updatedAt: '2026-11-26T10:00:00.000Z',
    },
    token: 'ghp_test_token',
    branch: 'feat/hardening',
    baseBranch: 'main',
  }
  return {
    accountList: vi.fn(async () => []),
    accountPut: vi.fn(),
    accountDelete: vi.fn(),
    accountTest: vi.fn(),
    projectGet: vi.fn(),
    projectPut: vi.fn(),
    prCreate: vi.fn(),
    resolveGitAuth: vi.fn(async () => null),
    getProjectTaskDefaults: vi.fn(async () => null),
    resolveTaskRemote: vi.fn(async () => ctx),
    pollTaskRemote: vi.fn(),
    enableAutoMerge: vi.fn(async () => ({ ok: false, fallbackAllowed: true, reason: 'disabled' })),
    disableAutoMerge: vi.fn(async () => ({ ok: true })),
    mergePr: vi.fn(async () => ({ merged: true, sha: 'merged-sha' })),
    fetchFailedCheckLog: vi.fn(async () => ({
      name: 'check',
      excerpt: '该检查暂未提供可下载的文本日志，请打开链接查看详情。',
      truncated: false,
      hasLog: false,
    })),
    ...overrides,
  } as unknown as ScmManager
}

describe('SCM Autopilot, TaskMonitor, Pagination, and IPC hardening (P0-7 / P1-24 / P1-26 / P2-13 / P3-5)', () => {
  const dirs: string[] = []
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!().catch(() => undefined)
    }
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  async function setupChat(chatId = 'taskharden01'): Promise<{ root: string; chatId: string }> {
    const root = await mkdtemp(join(tmpdir(), 'starhive-hardening-'))
    dirs.push(root)
    await ensureChatDir(root, chatId)
    const meta: ChatMeta = {
      chatId,
      engine: 'agy',
      cwd: join(root, 'wt'),
      mode: 'default',
      kind: 'task',
      projectPath: join(root, 'repo'),
      worktree: {
        path: join(root, 'wt'),
        branch: 'feat/hardening',
        baseBranch: 'main',
        managed: true,
      },
      createdAt: '2026-11-26T10:00:00.000Z',
      updatedAt: '2026-11-26T10:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    }
    await writeChatMeta(root, meta)
    return { root, chatId }
  }

  it('P0-7: enforces strict mergeable/error gates and CI-none settling window before broker_fallback merge', async () => {
    const { root, chatId } = await setupChat()
    const mergePr = vi.fn(async () => ({ merged: true, sha: 'm1' }))
    let nowMs = Date.parse('2026-11-26T10:00:00.000Z')
    const autopilot = createDeliveryAutopilot({
      brokerRoot: root,
      scm: makeMockScm({ mergePr }),
      getGit: () => undefined,
      getChatBridge: () => null,
      sendTaskRemoteStatus: () => true,
      now: () => new Date(nowMs),
      ciSettleMs: 45_000,
    })

    await autopilot.configureAfterPr(chatId, {
      autoMerge: true,
      mergeMethod: 'squash',
      prNumber: 42,
      headSha: 'sha-100',
    })

    // 1) error 存在 / mergeable undefined / mergeState 非 clean 一律拒绝合入
    await autopilot.onRemoteStatus(chatId, makeStatus({ error: 'HTTP 502 Bad Gateway' }))
    await autopilot.onRemoteStatus(
      chatId,
      makeStatus({ pr: { ...makeStatus().pr!, mergeable: undefined } }),
    )
    await autopilot.onRemoteStatus(
      chatId,
      makeStatus({ pr: { ...makeStatus().pr!, mergeState: 'unstable' } }),
    )
    expect(mergePr).not.toHaveBeenCalled()

    // 2) ci=none 首次观察（t=0）与未满 45s（t=30s）均不合入
    await autopilot.onRemoteStatus(chatId, makeStatus())
    nowMs += 30_000
    await autopilot.onRemoteStatus(chatId, makeStatus())
    expect(mergePr).not.toHaveBeenCalled()

    // 3) 跨过 45s 且连续干净轮询 >= 2 次（从未有过 checks）才允许合入
    nowMs += 20_000
    const merged = await autopilot.onRemoteStatus(chatId, makeStatus())
    expect(mergePr).toHaveBeenCalledTimes(1)
    expect(merged.delivery?.phase).toBe('merged')

    // 4) 历史上曾出现过 checks 的 PR，新 SHA 出现 ci=none 永不跳过 CI 合入
    const { root: root2, chatId: chatId2 } = await setupChat('taskharden02')
    const mergePr2 = vi.fn(async () => ({ merged: true }))
    let nowMs2 = Date.parse('2026-11-26T10:00:00.000Z')
    const autopilot2 = createDeliveryAutopilot({
      brokerRoot: root2,
      scm: makeMockScm({ mergePr: mergePr2 }),
      getGit: () => undefined,
      getChatBridge: () => null,
      sendTaskRemoteStatus: () => true,
      now: () => new Date(nowMs2),
      ciSettleMs: 45_000,
    })
    await autopilot2.configureAfterPr(chatId2, { autoMerge: true, prNumber: 42, headSha: 'sha-a' })
    await autopilot2.onRemoteStatus(
      chatId2,
      makeStatus({
        headSha: 'sha-a',
        ci: {
          state: 'running',
          total: 1,
          passed: 0,
          failed: 0,
          pending: 1,
          checks: [{ id: '1', name: 'ci', status: 'in_progress' }],
        },
      }),
    )
    // 推了新提交 sha-b，远端尚未注册 check-runs
    await autopilot2.onRemoteStatus(chatId2, makeStatus({ headSha: 'sha-b' }))
    nowMs2 += 60_000
    await autopilot2.onRemoteStatus(chatId2, makeStatus({ headSha: 'sha-b' }))
    expect(mergePr2).not.toHaveBeenCalled()
  })

  it('P1-24: resolves real refs/remotes/<remote>/<base> SHA in Git so conflict autopilot re-triggers when remote base advances', async () => {
    const base = await mkdtemp(join(tmpdir(), 'starhive-p124-'))
    dirs.push(base)
    const remoteRepo = join(base, 'remote.git')
    const localRepo = join(base, 'repo')
    const otherClone = join(base, 'other')
    const worktreesDir = join(base, 'worktrees')
    const brokerRoot = join(base, 'broker')

    await mkdir(remoteRepo, { recursive: true })
    await gitCmd(remoteRepo, ['init', '--bare', '-q', '-b', 'main'])
    await mkdir(localRepo, { recursive: true })
    await gitCmd(localRepo, ['init', '-q', '-b', 'main'])
    await gitCmd(localRepo, ['config', 'user.email', 't@t'])
    await gitCmd(localRepo, ['config', 'user.name', 't'])
    await writeFile(join(localRepo, 'a.txt'), 'v1\n')
    await gitCmd(localRepo, ['add', '.'])
    await gitCmd(localRepo, ['commit', '-q', '-m', 'init'])
    await gitCmd(localRepo, ['remote', 'add', 'upstream', remoteRepo])
    await gitCmd(localRepo, ['push', '-u', 'upstream', 'main'])
    const baseSha1 = await gitCmd(localRepo, ['rev-parse', 'HEAD'])

    const gitMgr = createGitManager({ home: base, worktreesDir })
    const wt = await gitMgr.worktreeCreate({
      root: localRepo,
      baseRef: 'upstream/main',
      branch: 'feat/conflict-real',
      fetchRemote: true,
    })

    const chatId = 'taskconfreal'
    await ensureChatDir(brokerRoot, chatId)
    await writeChatMeta(brokerRoot, {
      chatId,
      engine: 'agy',
      cwd: wt.path,
      mode: 'default',
      kind: 'task',
      projectPath: localRepo,
      worktree: { path: wt.path, branch: wt.branch, baseBranch: 'main', managed: true },
      createdAt: '2026-11-26T10:00:00.000Z',
      updatedAt: '2026-11-26T10:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    const prompts: string[] = []
    const scm = makeMockScm({
      resolveTaskRemote: vi.fn(async () => ({
        config: null,
        remoteName: 'upstream',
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
          updatedAt: '2026-11-26T10:00:00.000Z',
        },
        token: 'tok',
        branch: wt.branch,
        baseBranch: 'main',
      })),
    })

    const autopilot = createDeliveryAutopilot({
      brokerRoot,
      scm,
      getGit: () => gitMgr,
      getChatBridge: () => ({
        isChatIdleAndReady: async () => true,
        sendAutopilotPrompt: async (_id, prompt) => {
          prompts.push(prompt)
        },
      }),
      sendTaskRemoteStatus: () => true,
      now: () => new Date('2026-11-26T10:05:00.000Z'),
    })

    await autopilot.configureAfterPr(chatId, {
      autoResolveConflict: true,
      prNumber: 42,
      headSha: 'head-1',
    })

    const conflictStatus = makeStatus({
      branch: wt.branch,
      headSha: 'head-1',
      pr: { ...makeStatus().pr!, mergeable: false, hasConflicts: true, mergeState: 'dirty' },
    })

    const r1 = await autopilot.onRemoteStatus(chatId, conflictStatus)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('git merge upstream/main')
    expect(r1.delivery?.lastHandledConflictKey).toBe(`head-1:${baseSha1}`)

    // 推进远端 upstream/main 到新提交 baseSha2，同时重置 phase 为 watching（模拟 Agent 推新提交或恢复监听）
    await mkdir(otherClone, { recursive: true })
    await gitCmd(otherClone, ['clone', '-q', remoteRepo, '.'])
    await gitCmd(otherClone, ['config', 'user.email', 'o@o'])
    await gitCmd(otherClone, ['config', 'user.name', 'o'])
    await writeFile(join(otherClone, 'a.txt'), 'v2\n')
    await gitCmd(otherClone, ['commit', '-qam', 'advance base'])
    await gitCmd(otherClone, ['push', '-q', 'origin', 'main'])
    const baseSha2 = await gitCmd(otherClone, ['rev-parse', 'HEAD'])
    expect(baseSha2).not.toBe(baseSha1)

    await writeTaskDeliveryState(brokerRoot, chatId, {
      ...r1.delivery!,
      phase: 'watching',
    })
    const r2 = await autopilot.onRemoteStatus(chatId, conflictStatus)
    expect(prompts).toHaveLength(2)
    expect(r2.delivery?.lastHandledConflictKey).toBe(`head-1:${baseSha2}`)
  })

  it('P2-13 & P3-5: recovers stuck merging after restart, preserves paused/fingerprint on configure, caps merged:false retries, skips placeholder fingerprints, and detects 403 secondary rate limit', async () => {
    // 1) GitHub 403 secondary rate limit vs ordinary 403 permission error
    const nowMs = Date.parse('2026-11-26T12:00:00.000Z')
    expect(
      computeRateLimitUntil(
        { 'x-ratelimit-remaining': '4999', 'retry-after': '60' },
        403,
        nowMs,
      ),
    ).toBe('2026-11-26T12:01:00.000Z')
    expect(
      computeRateLimitUntil(
        {},
        403,
        nowMs,
        '{"message":"You have exceeded a secondary rate limit"}',
      ),
    ).toBe('2026-11-26T12:01:00.000Z')
    expect(
      computeRateLimitUntil(
        {},
        403,
        nowMs,
        '{"message":"Resource not accessible by personal access token"}',
      ),
    ).toBeUndefined()

    // 2) merging 跨重启恢复 + { merged: false } 连续 3 次暂停
    const { root, chatId } = await setupChat('taskp2130001')
    const mergePr = vi.fn(async () => ({ merged: false, message: 'branch protection pending' }))
    const autopilot = createDeliveryAutopilot({
      brokerRoot: root,
      scm: makeMockScm({ mergePr }),
      getGit: () => undefined,
      getChatBridge: () => null,
      sendTaskRemoteStatus: () => true,
      now: () => new Date('2026-11-26T12:00:00.000Z'),
    })
    await writeTaskDeliveryState(root, chatId, {
      phase: 'merging',
      policy: {
        autoMerge: true,
        autoMergeMode: 'broker_fallback',
        mergeMethod: 'squash',
        autoFixCi: false,
        autoResolveConflict: false,
        conflictStrategy: 'merge',
        maxCiFixRounds: 6,
        maxConflictRounds: 5,
      },
      ciFixRounds: 0,
      conflictRounds: 0,
      startedAt: '2026-11-26T11:00:00.000Z',
      updatedAt: '2026-11-26T11:55:00.000Z',
    })
    const passed = makeStatus({
      ci: {
        state: 'passed',
        total: 1,
        passed: 1,
        failed: 0,
        pending: 0,
        checks: [{ id: '1', name: 'ci', status: 'completed', conclusion: 'success' }],
      },
    })
    expect((await autopilot.onRemoteStatus(chatId, passed)).delivery?.phase).toBe('watching')
    expect((await autopilot.onRemoteStatus(chatId, passed)).delivery?.phase).toBe('watching')
    const pausedRes = await autopilot.onRemoteStatus(chatId, passed)
    expect(mergePr).toHaveBeenCalledTimes(3)
    expect(pausedRes.delivery?.phase).toBe('paused')
    expect(pausedRes.delivery?.pausedReason).toContain('branch protection pending')

    // 3) configure 保持 paused、pausedReason、lastFailureFingerprint 与 startedAt
    await writeTaskDeliveryState(root, chatId, {
      ...pausedRes.delivery!,
      lastFailureFingerprint: 'fp-abc123',
      startedAt: '2026-11-26T10:00:00.000Z',
    })
    const configured = await autopilot.handleUpdate({
      chatId,
      action: 'configure',
      maxCiFixRounds: 4,
    })
    expect(configured.delivery.phase).toBe('paused')
    expect(configured.delivery.pausedReason).toContain('branch protection pending')
    expect(configured.delivery.lastFailureFingerprint).toBe('fp-abc123')
    expect(configured.delivery.startedAt).toBe('2026-11-26T10:00:00.000Z')
    expect(configured.delivery.policy.maxCiFixRounds).toBe(4)

    // 4) P3-5: 无真实日志（hasLog: false）连续两次失败不触发“日志完全相同”误判暂停
    const { root: root3, chatId: chatId3 } = await setupChat('taskp3500001')
    const prompts: string[] = []
    const autopilot3 = createDeliveryAutopilot({
      brokerRoot: root3,
      scm: makeMockScm(),
      getGit: () => undefined,
      getChatBridge: () => ({
        isChatIdleAndReady: async () => true,
        sendAutopilotPrompt: async (_id, prompt) => {
          prompts.push(prompt)
        },
      }),
      sendTaskRemoteStatus: () => true,
      now: () => new Date('2026-11-26T12:00:00.000Z'),
    })
    await autopilot3.configureAfterPr(chatId3, { autoFixCi: true, maxCiFixRounds: 3, prNumber: 42 })
    const failedBase = makeStatus({
      ci: {
        state: 'failed',
        total: 1,
        passed: 0,
        failed: 1,
        pending: 0,
        checks: [{ id: 'c1', name: 'external-check', status: 'completed', conclusion: 'failure' }],
      },
    })
    const f1 = await autopilot3.onRemoteStatus(chatId3, { ...failedBase, headSha: 'sha-x1' })
    expect(f1.delivery?.phase).toBe('fixing_ci')
    expect(f1.delivery?.lastFailureFingerprint).toBeUndefined()
    const f2 = await autopilot3.onRemoteStatus(chatId3, { ...failedBase, headSha: 'sha-x2' })
    expect(f2.delivery?.phase).toBe('fixing_ci')
    expect(prompts).toHaveLength(2)
  })

  it('P0-7 / P1-26 / P3-5: GitHub & GitLab preserve previous checks + error on 500, scope ETag by sha/pipelineId, and paginate >100 checks prioritizing failures', async () => {
    // --- GitHub ---
    let ghMode: 'page2fail' | 'sha2' | 'err500' = 'page2fail'
    let ghSawEtagOnSha2 = false
    const ghServer = await startServer((req, res) => {
      if (req.url?.includes('/pulls?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify([
            {
              number: 1,
              title: 'PR',
              html_url: 'https://github.com/org/repo/pull/1',
              state: 'open',
              draft: false,
              mergeable: true,
              mergeable_state: 'clean',
              head: { sha: ghMode === 'sha2' ? 'sha-2' : 'sha-1' },
            },
          ]),
        )
        return
      }
      if (req.url === '/repos/org/repo/commits/sha-1/check-runs?per_page=100') {
        if (ghMode === 'err500') {
          res.writeHead(502, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ message: 'Bad Gateway' }))
          return
        }
        const page1 = Array.from({ length: 100 }, (_, i) => ({
          id: i + 1,
          name: `pass-${i + 1}`,
          status: 'completed',
          conclusion: 'success',
        }))
        res.writeHead(200, {
          'Content-Type': 'application/json',
          ETag: '"etag-sha1"',
          Link: `<${ghServer.url}/repos/org/repo/commits/sha-1/check-runs?per_page=100&page=2>; rel="next"`,
        })
        res.end(JSON.stringify({ total_count: 105, check_runs: page1 }))
        return
      }
      if (req.url === '/repos/org/repo/commits/sha-1/check-runs?per_page=100&page=2') {
        const page2 = [
          ...Array.from({ length: 4 }, (_, i) => ({
            id: 101 + i,
            name: `pass-${101 + i}`,
            status: 'completed',
            conclusion: 'success',
          })),
          { id: 105, name: 'late-failure', status: 'completed', conclusion: 'failure' },
        ]
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ total_count: 105, check_runs: page2 }))
        return
      }
      if (req.url === '/repos/org/repo/commits/sha-2/check-runs?per_page=100') {
        if (req.headers['if-none-match'] !== undefined) ghSawEtagOnSha2 = true
        res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"etag-sha2"' })
        res.end(JSON.stringify({ total_count: 1, check_runs: [{ id: 201, name: 'new', status: 'completed', conclusion: 'success' }] }))
        return
      }
      res.writeHead(404).end()
    })
    closers.push(ghServer.close)

    const github = createGitHubAdapter()
    const ghAcc = {
      accountId: 'gh',
      provider: 'github' as const,
      name: 'gh',
      host: 'github.com',
      apiBaseUrl: ghServer.url,
      tokenSet: true,
      proxyMode: 'direct' as const,
      updatedAt: '2026-11-26T00:00:00.000Z',
    }
    const p1 = await github.pollBranchRemoteStatus({
      account: ghAcc,
      token: 'tok',
      ownerRepo: 'org/repo',
      branch: 'feat',
      baseBranch: 'main',
    })
    expect(p1.status.ci.state).toBe('failed')
    expect(p1.status.ci.total).toBe(105)
    expect(p1.status.ci.failed).toBe(1)
    expect(p1.status.ci.checks).toHaveLength(100)
    expect(p1.status.ci.checks[0]?.name).toBe('late-failure')

    // 502 不得抹空 checks 为 ci=none 且必须写 error
    ghMode = 'err500'
    const pErr = await github.pollBranchRemoteStatus({
      account: ghAcc,
      token: 'tok',
      ownerRepo: 'org/repo',
      branch: 'feat',
      baseBranch: 'main',
      previousChecks: p1.status.ci.checks,
    })
    expect(pErr.status.error).toContain('Bad Gateway')
    expect(pErr.status.ci.total).toBe(100)
    expect(pErr.status.ci.state).toBe('failed')

    // SHA 变更时不得携带旧 etagSha 的 If-None-Match
    ghMode = 'sha2'
    const pSha2 = await github.pollBranchRemoteStatus({
      account: ghAcc,
      token: 'tok',
      ownerRepo: 'org/repo',
      branch: 'feat',
      baseBranch: 'main',
      etag: '"etag-sha1"',
      etagSha: 'sha-1',
    })
    expect(ghSawEtagOnSha2).toBe(false)
    expect(pSha2.etag).toBe('"etag-sha2"')
    expect(pSha2.etagSha).toBe('sha-2')

    // --- GitLab ---
    let glPipelineId = 100
    let glSawEtagOnNewPipeline = false
    const glServer = await startServer((req, res) => {
      if (req.url?.includes('/merge_requests?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify([
            {
              iid: 9,
              title: 'MR',
              web_url: 'https://gitlab.example.com/team/app/-/merge_requests/9',
              state: 'opened',
              draft: false,
              sha: 'gl-sha-1',
              detailed_merge_status: 'mergeable',
              has_conflicts: false,
            },
          ]),
        )
        return
      }
      if (req.url?.includes('/pipelines?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify([
            { id: glPipelineId, sha: 'gl-sha-1', web_url: 'https://gitlab.example.com/-/pipelines/100' },
          ]),
        )
        return
      }
      if (req.url === '/projects/team%2Fapp/pipelines/100/jobs?per_page=100') {
        const jobs1 = Array.from({ length: 100 }, (_, i) => ({
          id: i + 1,
          name: `job-${i + 1}`,
          status: 'success',
        }))
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'x-next-page': '2',
        })
        res.end(JSON.stringify(jobs1))
        return
      }
      if (req.url === '/projects/team%2Fapp/pipelines/100/jobs?per_page=100&page=2') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'x-next-page': '' })
        res.end(JSON.stringify([{ id: 101, name: 'job-page2-fail', status: 'failed' }]))
        return
      }
      if (req.url === '/projects/team%2Fapp/pipelines/101/jobs?per_page=100') {
        if (req.headers['if-none-match'] !== undefined) glSawEtagOnNewPipeline = true
        res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"gl-p101"', 'x-next-page': '' })
        res.end(JSON.stringify([{ id: 201, name: 'job-new', status: 'success' }]))
        return
      }
      res.writeHead(404).end()
    })
    closers.push(glServer.close)

    const gitlab = createGitLabAdapter()
    const glAcc = {
      accountId: 'gl',
      provider: 'gitlab' as const,
      name: 'gl',
      host: 'gitlab.example.com',
      apiBaseUrl: glServer.url,
      tokenSet: true,
      proxyMode: 'direct' as const,
      updatedAt: '2026-11-26T00:00:00.000Z',
    }
    const gl1 = await gitlab.pollBranchRemoteStatus({
      account: glAcc,
      token: 'gltok',
      ownerRepo: 'team/app',
      branch: 'feat',
      baseBranch: 'main',
    })
    expect(gl1.status.ci.state).toBe('failed')
    expect(gl1.status.ci.total).toBe(101)
    expect(gl1.status.ci.checks).toHaveLength(100)
    expect(gl1.status.ci.checks[0]?.name).toBe('job-page2-fail')

    // 切换 pipelineId 后绝不复用旧 pipelineId 的 ETag
    glPipelineId = 101
    const gl2 = await gitlab.pollBranchRemoteStatus({
      account: glAcc,
      token: 'gltok',
      ownerRepo: 'team/app',
      branch: 'feat',
      baseBranch: 'main',
      etag: '"gl-p100"',
      etagPipelineId: 100,
    })
    expect(glSawEtagOnNewPipeline).toBe(false)
    expect(gl2.etag).toBe('"gl-p101"')
    expect(gl2.etagPipelineId).toBe(101)
  })

  it('P1-26: TaskMonitor pause race does not overwrite paused delivery, and SubtaskIpcServer/TaskBridgeServer survive socket errors and stop cleanly with active connections', async () => {
    // 1) TaskMonitor + DeliveryAutopilot pause 并发竞态
    const { root, chatId } = await setupChat('taskrace0001')
    let releasePoll!: () => void
    const pollGate = new Promise<void>(resolve => {
      releasePoll = resolve
    })
    const scm = makeMockScm({
      pollTaskRemote: vi.fn(async () => {
        await pollGate
        return { status: makeStatus() }
      }),
    })
    const autopilot = createDeliveryAutopilot({
      brokerRoot: root,
      scm,
      getGit: () => undefined,
      getChatBridge: () => null,
      sendTaskRemoteStatus: () => true,
    })
    await writeTaskRemoteStatus(root, chatId, makeStatus())
    await autopilot.configureAfterPr(chatId, { autoFixCi: true, prNumber: 42 })

    const monitor = createTaskMonitor({
      brokerRoot: root,
      scm,
      getGit: () => undefined,
      sendTaskRemoteStatus: () => true,
      onStatusPolled: (id, status, commit) => autopilot.onRemoteStatus(id, status, commit),
    })

    const refreshPromise = monitor.refreshTask(chatId, { force: true })
    // 在 poll 在途期间用户暂停托管
    await autopilot.pause(chatId, '手动暂停')
    releasePoll()
    await refreshPromise

    const persisted = await readTaskRemoteStatus(root, chatId)
    expect(persisted?.delivery?.phase).toBe('paused')
    expect(persisted?.delivery?.pausedReason).toBe('手动暂停')

    // 2) SubtaskIpcServer 抗 ECONNRESET / 超长缓冲截断 / 活跃连接下 stop() 不挂起
    const ipcRoot = await mkdtemp(join(tmpdir(), 'starhive-ipc-stop-'))
    dirs.push(ipcRoot)
    const ipc = createSubtaskIpcServer({
      root: ipcRoot,
      local: {
        dispatch: async () => ({}),
        attachSubtaskLink: async () => ({}),
      },
      transport: {
        selfNodeId: 'node-a',
        listClusterProjects: async () => [],
        callNode: async () => ({}),
      },
    })
    await ipc.start()
    const client1 = net.createConnection(ipc.socketPath)
    await new Promise<void>(resolve => client1.once('connect', resolve))
    // 客户端异常断开（reset/destroy）不得让服务端抛未捕获异常
    client1.destroy()

    const client2 = net.createConnection(ipc.socketPath)
    await new Promise<void>(resolve => client2.once('connect', resolve))
    const client2Closed = new Promise<void>(resolve => client2.once('close', resolve))
    // 超过 1 MiB 无换行符负载应被服务端主动断开
    client2.write('A'.repeat(1024 * 1024 + 64))
    await client2Closed

    // 活跃空闲客户端连接存在时，stop() 应在 1s 内完成
    const idleClient = net.createConnection(ipc.socketPath)
    await new Promise<void>(resolve => idleClient.once('connect', resolve))
    const stopStart = Date.now()
    await ipc.stop()
    expect(Date.now() - stopStart).toBeLessThan(2_000)
    idleClient.destroy()

    // 3) TaskBridgeServer 在存在 HTTP keep-alive 连接时 stop() 立即返回不挂起
    const bridgeRoot = await mkdtemp(join(tmpdir(), 'starhive-bridge-stop-'))
    dirs.push(bridgeRoot)
    const bridge = createTaskBridgeServer({
      brokerRoot: bridgeRoot,
      scm,
      getGit: () => undefined,
      getTaskMonitor: () => null,
      getDeliveryAutopilot: () => null,
    })
    const ctx = await bridge.issueForChat('taskkeep0001')
    const keepAliveSocket = net.createConnection(ctx.socketPath)
    await new Promise<void>(resolve => keepAliveSocket.once('connect', resolve))
    keepAliveSocket.write('GET /unknown HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n')
    await new Promise(resolve => setTimeout(resolve, 30))
    const bridgeStopStart = Date.now()
    await bridge.stop()
    expect(Date.now() - bridgeStopStart).toBeLessThan(2_000)
    keepAliveSocket.destroy()
  })

  it('allows auto conflict/CI fix for writable cross-project Worktree Subtasks via sendAutopilotPrompt', async () => {
    const { root, chatId } = await setupChat('subtaskwt001')
    const meta = (await readChatMeta(root, chatId))!
    await writeChatMeta(root, {
      ...meta,
      workspace: { mode: 'worktree', rootPath: meta.cwd, vcsKind: 'git-remote' },
      parentTask: {
        linkId: 'sub_wt_0001',
        parent: { nodeId: 'node-parent', chatId: 'parenttask01', projectPath: '/workspace/parent' },
        ancestors: [],
        depth: 1,
        relation: 'subtask',
        goal: '跨项目可写 Worktree 修复任务',
        idempotencyKey: 'idem-wt-1',
        createdAt: '2026-11-26T10:00:00.000Z',
      },
    })

    const sendAutopilotPrompt = vi.fn(async () => undefined)
    const autopilot = createDeliveryAutopilot({
      brokerRoot: root,
      scm: makeMockScm(),
      getGit: () => undefined,
      getChatBridge: () => ({ isChatIdleAndReady: async () => true, sendAutopilotPrompt }),
      sendTaskRemoteStatus: () => true,
    })

    await autopilot.configureAfterPr(chatId, { autoResolveConflict: true, prNumber: 42 })
    const conflictRes = await autopilot.onRemoteStatus(
      chatId,
      makeStatus({
        pr: {
          number: 42,
          title: 'Writable Subtask PR',
          url: 'https://example.test/pr/42',
          state: 'open',
          draft: false,
          hasConflicts: true,
          mergeable: false,
          mergeState: 'dirty',
        },
      }),
    )
    expect(conflictRes.delivery?.phase).toBe('resolving_conflict')
    expect(sendAutopilotPrompt).toHaveBeenCalledTimes(1)

    await autopilot.configureAfterPr(chatId, {
      autoFixCi: true,
      autoResolveConflict: false,
      prNumber: 42,
    })
    const ciRes = await autopilot.onRemoteStatus(
      chatId,
      makeStatus({
        headSha: 'ci-fail-sha-2',
        ci: {
          state: 'failed',
          total: 1,
          passed: 0,
          failed: 1,
          pending: 0,
          checks: [{ id: 'chk-1', name: 'test', status: 'completed', conclusion: 'failure' }],
        },
      }),
    )
    expect(ciRes.delivery?.phase).toBe('fixing_ci')
    expect(sendAutopilotPrompt).toHaveBeenCalledTimes(2)
  })

  it.each([
    {
      label: 'readonly workspace',
      patch: (meta: ChatMeta): ChatMeta => ({
        ...meta,
        workspace: { mode: 'worktree', rootPath: meta.cwd, vcsKind: 'git-remote', readonly: true },
      }),
      expectEntryRejected: true,
      reasonPart: '只读或未绑定独立 Worktree',
    },
    {
      label: 'non-worktree task',
      patch: (meta: ChatMeta): ChatMeta => {
        const next: ChatMeta = {
          ...meta,
          workspace: { mode: 'inplace', rootPath: meta.cwd, vcsKind: 'non-git', readonly: false },
        }
        delete next.worktree
        return next
      },
      expectEntryRejected: true,
      reasonPart: '只读或未绑定独立 Worktree',
    },
    {
      label: 'archived cross-project subtask',
      patch: (meta: ChatMeta): ChatMeta => ({
        ...meta,
        archived: true,
        closedAt: '2026-11-26T11:00:00.000Z',
        parentTask: {
          linkId: 'sub_arc_0001',
          parent: { nodeId: 'node-parent', chatId: 'parenttask01', projectPath: '/workspace/parent' },
          ancestors: [],
          depth: 1,
          relation: 'subtask',
          goal: '已归档跨项目子任务',
          idempotencyKey: 'idem-arc-1',
          createdAt: '2026-11-26T10:00:00.000Z',
        },
      }),
      expectEntryRejected: false,
      reasonPart: '已关闭或归档',
    },
  ])(
    'blocks delivery autopilot cleanly for $label without calling sendAutopilotPrompt or logging warnings',
    async ({ label, patch, expectEntryRejected, reasonPart }) => {
      const { root, chatId } = await setupChat(`blk${label.replace(/[^a-z0-9]/g, '').slice(0, 8)}`)
      const meta = (await readChatMeta(root, chatId))!
      await writeChatMeta(root, patch(meta))

      const warnings: string[] = []
      const sendAutopilotPrompt = vi.fn(async () => {
        throw new Error('should not be called')
      })
      const autopilot = createDeliveryAutopilot({
        brokerRoot: root,
        scm: makeMockScm(),
        getGit: () => undefined,
        getChatBridge: () => ({ isChatIdleAndReady: async () => true, sendAutopilotPrompt }),
        sendTaskRemoteStatus: () => true,
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: (msg: string) => warnings.push(msg),
          error: () => undefined,
        },
      })

      if (expectEntryRejected) {
        await expect(
          autopilot.configureAfterPr(chatId, { autoResolveConflict: true, prNumber: 42 }),
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
        await expect(
          autopilot.handleUpdate({ chatId, action: 'resume', autoFixCi: true }),
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
        // pause / disable 仍允许清理历史托管状态
        await expect(autopilot.handleUpdate({ chatId, action: 'pause' })).resolves.toMatchObject({
          delivery: { phase: 'paused' },
        })
        await expect(autopilot.handleUpdate({ chatId, action: 'disable' })).resolves.toMatchObject({
          delivery: { phase: 'off' },
        })
      }

      // 模拟历史持久化 watching 状态，验证运行态冲突与 CI 失败均前置转 paused 且 0 warn
      const nowIso = new Date().toISOString()
      const watchingState = {
        phase: 'watching' as const,
        policy: {
          autoMerge: true,
          mergeMethod: 'squash' as const,
          autoFixCi: true,
          autoResolveConflict: true,
          conflictStrategy: 'rebase' as const,
          maxCiFixRounds: 3,
          maxConflictRounds: 2,
        },
        ciFixRounds: 0,
        conflictRounds: 0,
        startedAt: nowIso,
        updatedAt: nowIso,
      }
      await writeTaskDeliveryState(root, chatId, watchingState)
      const conflictRes = await autopilot.onRemoteStatus(
        chatId,
        makeStatus({
          pr: {
            number: 42,
            title: 'Blocked PR',
            url: 'https://example.test/pr/42',
            state: 'open',
            draft: false,
            hasConflicts: true,
            mergeable: false,
            mergeState: 'dirty',
          },
        }),
      )
      expect(conflictRes.delivery?.phase).toBe('paused')
      expect(conflictRes.delivery?.pausedReason).toContain(reasonPart)

      await writeTaskDeliveryState(root, chatId, watchingState)
      const ciRes = await autopilot.onRemoteStatus(
        chatId,
        makeStatus({
          ci: {
            state: 'failed',
            total: 1,
            passed: 0,
            failed: 1,
            pending: 0,
            checks: [{ id: 'chk-1', name: 'test', status: 'completed', conclusion: 'failure' }],
          },
        }),
      )
      expect(ciRes.delivery?.phase).toBe('paused')
      expect(ciRes.delivery?.pausedReason).toContain(reasonPart)
      expect(sendAutopilotPrompt).not.toHaveBeenCalled()
      expect(warnings).toHaveLength(0)
    },
  )

  it('broker_fallback merge retries transient timeout with [3s, 6s, 12s] backoff, pauses after 4th failure, and never retries 403', async () => {
    const passed = makeStatus({
      ci: {
        state: 'passed',
        total: 1,
        passed: 1,
        failed: 0,
        pending: 0,
        checks: [{ id: '1', name: 'ci', status: 'completed', conclusion: 'success' }],
      },
    })

    // 1) 前 3 次超时按 [3_000, 6_000, 12_000] 退避重试，第 4 次成功合入
    const { root: okRoot, chatId: okChat } = await setupChat('mergetmo01')
    const okScheduled: number[] = []
    let okAttempt = 0
    const okMergePr = vi.fn(async () => {
      okAttempt += 1
      if (okAttempt <= 3) {
        throw new ScmError('SERVICE_UNAVAILABLE', 'HTTP request timed out after 30000ms')
      }
      return { merged: true, sha: 'merged-ok' }
    })
    const okAutopilot = createDeliveryAutopilot({
      brokerRoot: okRoot,
      scm: makeMockScm({ mergePr: okMergePr }),
      getGit: () => undefined,
      getChatBridge: () => null,
      sendTaskRemoteStatus: () => true,
      scheduleRefresh: (_id, delayMs) => okScheduled.push(delayMs),
    })
    await okAutopilot.configureAfterPr(okChat, { autoMerge: true, prNumber: 42, headSha: 'sha-100' })
    for (let i = 0; i < 3; i += 1) {
      expect((await okAutopilot.onRemoteStatus(okChat, passed)).delivery?.phase).toBe('watching')
    }
    expect(okScheduled).toEqual([3_000, 6_000, 12_000])
    const okMerged = await okAutopilot.onRemoteStatus(okChat, passed)
    expect(okMerged.delivery?.phase).toBe('merged')
    expect(okMergePr).toHaveBeenCalledTimes(4)

    // 2) 连续 4 次超时且远端仍未合并 -> 耗尽熔断暂停
    const { root: failRoot, chatId: failChat } = await setupChat('mergetmo02')
    const failScheduled: number[] = []
    const failMergePr = vi.fn(async () => {
      throw new ScmError('SERVICE_UNAVAILABLE', 'HTTP request timed out after 30000ms')
    })
    const failPoll = vi.fn(async () => ({ status: passed }))
    const failAutopilot = createDeliveryAutopilot({
      brokerRoot: failRoot,
      scm: makeMockScm({ mergePr: failMergePr, pollTaskRemote: failPoll }),
      getGit: () => undefined,
      getChatBridge: () => null,
      sendTaskRemoteStatus: () => true,
      scheduleRefresh: (_id, delayMs) => failScheduled.push(delayMs),
    })
    await failAutopilot.configureAfterPr(failChat, {
      autoMerge: true,
      prNumber: 42,
      headSha: 'sha-100',
    })
    for (let i = 0; i < 3; i += 1) {
      expect((await failAutopilot.onRemoteStatus(failChat, passed)).delivery?.phase).toBe('watching')
    }
    const exhausted = await failAutopilot.onRemoteStatus(failChat, passed)
    expect(failScheduled).toEqual([3_000, 6_000, 12_000])
    expect(failMergePr).toHaveBeenCalledTimes(4)
    expect(failPoll).toHaveBeenCalledTimes(1)
    expect(exhausted.delivery?.phase).toBe('paused')
    expect(exhausted.delivery?.pausedReason).toContain('timed out')

    // 3) 403 权限错误严禁重试，首次即暂停且不调度退避刷新
    const { root: forbRoot, chatId: forbChat } = await setupChat('mergetmo03')
    const forbScheduled: number[] = []
    const forbMergePr = vi.fn(async () => {
      throw new ScmError('UNAUTHORIZED', 'GitHub 鉴权或权限不足：Forbidden', 403)
    })
    const forbAutopilot = createDeliveryAutopilot({
      brokerRoot: forbRoot,
      scm: makeMockScm({ mergePr: forbMergePr, pollTaskRemote: vi.fn(async () => ({ status: passed })) }),
      getGit: () => undefined,
      getChatBridge: () => null,
      sendTaskRemoteStatus: () => true,
      scheduleRefresh: (_id, delayMs) => forbScheduled.push(delayMs),
    })
    await forbAutopilot.configureAfterPr(forbChat, {
      autoMerge: true,
      prNumber: 42,
      headSha: 'sha-100',
    })
    const forbRes = await forbAutopilot.onRemoteStatus(forbChat, passed)
    expect(forbMergePr).toHaveBeenCalledTimes(1)
    expect(forbScheduled).toEqual([])
    expect(forbRes.delivery?.phase).toBe('paused')
  })

  it.each([
    {
      label: '405 Pull Request is not mergeable',
      error: new ScmError('BAD_REQUEST', '合并 GitHub Pull Request 失败：Pull Request is not mergeable', 405),
      attemptsBeforeReconcile: 1,
    },
    {
      label: '405 Pull Request is already merged',
      error: new ScmError('BAD_REQUEST', '合并 GitHub Pull Request 失败：Pull Request is already merged', 405),
      attemptsBeforeReconcile: 1,
    },
    {
      label: 'transient timeout exhausted after remote merged',
      error: new ScmError('SERVICE_UNAVAILABLE', 'HTTP request timed out after 30000ms'),
      attemptsBeforeReconcile: 4,
    },
  ])(
    'broker_fallback merge reconciles remote merged state on $label without conflict resolution or pause',
    async ({ label, error, attemptsBeforeReconcile }) => {
      const { root, chatId } = await setupChat(`recon${label.replace(/[^a-z0-9]/gi, '').slice(0, 7)}`)
      const passed = makeStatus({
        ci: {
          state: 'passed',
          total: 1,
          passed: 1,
          failed: 0,
          pending: 0,
          checks: [{ id: '1', name: 'ci', status: 'completed', conclusion: 'success' }],
        },
      })
      const remoteMerged = makeStatus({
        mergedIntoBase: true,
        pr: {
          ...passed.pr!,
          state: 'merged',
          mergedAt: '2026-11-26T10:05:00.000Z',
        },
      })
      const sendAutopilotPrompt = vi.fn(async () => undefined)
      const pollTaskRemote = vi.fn(async () => ({ status: remoteMerged }))
      const mergePr = vi.fn(async () => {
        throw error
      })
      const autopilot = createDeliveryAutopilot({
        brokerRoot: root,
        scm: makeMockScm({ mergePr, pollTaskRemote }),
        getGit: () => undefined,
        getChatBridge: () => ({ isChatIdleAndReady: async () => true, sendAutopilotPrompt }),
        sendTaskRemoteStatus: () => true,
      })
      await autopilot.configureAfterPr(chatId, {
        autoMerge: true,
        autoResolveConflict: true,
        prNumber: 42,
        headSha: 'sha-100',
      })

      let last = passed
      for (let i = 0; i < attemptsBeforeReconcile; i += 1) {
        last = await autopilot.onRemoteStatus(chatId, passed)
      }
      expect(mergePr).toHaveBeenCalledTimes(attemptsBeforeReconcile)
      expect(pollTaskRemote).toHaveBeenCalledTimes(1)
      expect(sendAutopilotPrompt).not.toHaveBeenCalled()
      expect(last.mergedIntoBase).toBe(true)
      expect(last.pr?.state).toBe('merged')
      expect(last.delivery?.phase).toBe('merged')
      expect(last.delivery?.pausedReason).toBeUndefined()
    },
  )

  it('GitHub and GitLab mergePr pass timeoutMs=30_000 while regular queries keep default timeout', async () => {
    const requests: ScmHttpRequest[] = []
    const mockHttp = vi.fn(async (req: ScmHttpRequest) => {
      requests.push(req)
      if (req.url.endsWith('/user')) {
        return {
          status: 200,
          headers: {},
          text: '{"login":"u","username":"u"}',
          json: { login: 'u', username: 'u' },
        }
      }
      return {
        status: 200,
        headers: {},
        text: '{"merged":true,"state":"merged","sha":"s1","merge_commit_sha":"s1"}',
        json: { merged: true, state: 'merged', sha: 's1', merge_commit_sha: 's1' },
      }
    })

    const gh = createGitHubAdapter(mockHttp)
    const ghAcc = {
      accountId: 'gh',
      provider: 'github' as const,
      name: 'gh',
      host: 'github.com',
      apiBaseUrl: 'https://api.github.com',
      tokenSet: true,
      proxyMode: 'direct' as const,
      updatedAt: '2026-11-26T00:00:00.000Z',
    }
    await gh.testAccount({ account: ghAcc, token: 'tok' })
    await gh.mergePr({
      account: ghAcc,
      token: 'tok',
      ownerRepo: 'org/repo',
      prNumber: 42,
      headSha: 'sha-1',
      mergeMethod: 'squash',
    })

    const gl = createGitLabAdapter(mockHttp)
    const glAcc = {
      accountId: 'gl',
      provider: 'gitlab' as const,
      name: 'gl',
      host: 'gitlab.example.com',
      apiBaseUrl: 'https://gitlab.example.com/api/v4',
      tokenSet: true,
      proxyMode: 'direct' as const,
      updatedAt: '2026-11-26T00:00:00.000Z',
    }
    await gl.testAccount({ account: glAcc, token: 'gltok' })
    await gl.mergePr({
      account: glAcc,
      token: 'gltok',
      ownerRepo: 'team/app',
      prNumber: 9,
      headSha: 'sha-2',
      mergeMethod: 'squash',
    })

    const ghMergeReq = requests.find(r => r.url.includes('/pulls/42/merge'))
    const ghUserReq = requests.find(r => r.url === 'https://api.github.com/user')
    const glMergeReq = requests.find(r => r.url.includes('/merge_requests/9/merge'))
    const glUserReq = requests.find(r => r.url === 'https://gitlab.example.com/api/v4/user')
    expect(ghMergeReq?.timeoutMs).toBe(30_000)
    expect(ghUserReq?.timeoutMs).toBeUndefined()
    expect(glMergeReq?.timeoutMs).toBe(30_000)
    expect(glUserReq?.timeoutMs).toBeUndefined()
  })

  it('runBrokerFallbackMerge strips stale open mergeCommitSha and records authoritative mergeRes.sha (or omits when undefined)', async () => {
    const { root, chatId } = await setupChat('fmerge001')
    let mergeShaReturn: string | undefined = 'authoritative1111222233334444555566667777'
    const autopilot = createDeliveryAutopilot({
      brokerRoot: root,
      scm: makeMockScm({
        enableAutoMerge: async () => ({ ok: false, fallbackAllowed: true, reason: 'not enabled' }),
        mergePr: async () => ({
          merged: true,
          ...(mergeShaReturn !== undefined ? { sha: mergeShaReturn } : {}),
        }),
      }),
      getGit: () => undefined,
      getChatBridge: () => ({
        isChatIdleAndReady: async () => true,
        sendAutopilotPrompt: async () => undefined,
      }),
      sendTaskRemoteStatus: () => true,
    })

    await autopilot.configureAfterPr(chatId, {
      autoMerge: true,
      mergeMethod: 'squash',
      prNumber: 88,
      headSha: 'head-1',
    })
    const mergedWithSha = await autopilot.onRemoteStatus(
      chatId,
      makeStatus({
        pr: {
          number: 88,
          title: 'PR with stale mergeCommitSha',
          url: 'https://example.test/pr/88',
          state: 'open',
          draft: false,
          mergeable: true,
          hasConflicts: false,
          mergeState: 'clean',
          mergeCommitSha: 'stale000000000000000000000000000000000000',
        },
        ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
      }),
    )
    expect(mergedWithSha.pr?.state).toBe('merged')
    expect(mergedWithSha.pr?.mergeCommitSha).toBe('authoritative1111222233334444555566667777')

    // 若远端 FF-Rebase 合并未返回单一 mergeCommitSha，必须剥离旧 open 态临时 SHA 而非沿用
    const { root: root2, chatId: chatId2 } = await setupChat('fmerge002')
    mergeShaReturn = undefined
    const autopilot2 = createDeliveryAutopilot({
      brokerRoot: root2,
      scm: makeMockScm({
        enableAutoMerge: async () => ({ ok: false, fallbackAllowed: true, reason: 'not enabled' }),
        mergePr: async () => ({ merged: true }),
      }),
      getGit: () => undefined,
      getChatBridge: () => ({
        isChatIdleAndReady: async () => true,
        sendAutopilotPrompt: async () => undefined,
      }),
      sendTaskRemoteStatus: () => true,
    })
    await autopilot2.configureAfterPr(chatId2, {
      autoMerge: true,
      mergeMethod: 'rebase',
      prNumber: 89,
      headSha: 'head-2',
    })
    const mergedNoSha = await autopilot2.onRemoteStatus(
      chatId2,
      makeStatus({
        pr: {
          number: 89,
          title: 'FF rebase PR',
          url: 'https://example.test/pr/89',
          state: 'open',
          draft: false,
          mergeable: true,
          hasConflicts: false,
          mergeState: 'clean',
          mergeCommitSha: 'stale999999999999999999999999999999999999',
        },
        ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
      }),
    )
    expect(mergedNoSha.pr?.state).toBe('merged')
    expect(mergedNoSha.pr?.mergeCommitSha).toBeUndefined()
  })
})
