import { execFile } from 'node:child_process'
import { lstat, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import type { BrokerEvtBody, TaskArchiveResponse } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { readChatMeta, writeChatMeta } from '../chat/log.js'
import { createChatManager } from '../chat/manager.js'
import { createGitManager } from '../git/runner.js'
import { silentLogger } from '../log.js'
import { createGitHubAdapter } from './github.js'
import { createGitLabAdapter } from './gitlab.js'
import { createScmManager } from './manager.js'
import { computeAdaptiveIntervalMs, createTaskMonitor } from './taskMonitor.js'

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
      new Promise<void>((resolve, reject) => {
        server.close(err => (err ? reject(err) : resolve()))
      }),
  }
}

describe('broker Phase 3: TaskMonitor、ETag/限流、失败日志与远端合并门禁', () => {
  const dirs: string[] = []
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const close of closers.splice(0)) {
      await close().catch(() => undefined)
    }
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('computeAdaptiveIntervalMs 按 CI/PR/连接状态与 rateLimitedUntil 选择轮询频率', () => {
    const intervals = { runningMs: 20_000, openMs: 60_000, idleMs: 300_000 }
    const nowMs = Date.parse('2026-11-25T12:00:00.000Z')
    const baseStatus = {
      provider: 'github' as const,
      host: 'github.com',
      ownerRepo: 'org/repo',
      branch: 'feat/1',
      baseBranch: 'main',
      ci: { state: 'passed' as const, total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
      mergedIntoBase: false,
      syncedAt: '2026-11-25T12:00:00.000Z',
    }

    expect(
      computeAdaptiveIntervalMs(
        { ...baseStatus, ci: { ...baseStatus.ci, state: 'running' } },
        true,
        intervals,
        nowMs,
      ),
    ).toBe(20_000)

    expect(
      computeAdaptiveIntervalMs(
        {
          ...baseStatus,
          pr: {
            number: 1,
            title: 'PR',
            url: 'https://github.com/org/repo/pull/1',
            state: 'open',
            draft: false,
          },
        },
        true,
        intervals,
        nowMs,
      ),
    ).toBe(60_000)

    expect(
      computeAdaptiveIntervalMs({ ...baseStatus, mergedIntoBase: true }, true, intervals, nowMs),
    ).toBe(300_000)
    expect(computeAdaptiveIntervalMs(baseStatus, false, intervals, nowMs)).toBe(300_000)
    expect(
      computeAdaptiveIntervalMs(
        { ...baseStatus, rateLimitedUntil: '2026-11-25T12:02:00.000Z' },
        true,
        intervals,
        nowMs,
      ),
    ).toBe(120_000)
  })

  it('GitHub ETag 304 复用检查结果并处理 403 限流退避；GitHub/GitLab 失败日志去 ANSI、截断 8KiB 且脱敏', async () => {
    const ghToken = 'ghp_secret_log_1234'
    let checkCallCount = 0
    let rateLimited = false

    const ghServer = await startServer((req, res) => {
      if (req.url?.includes('/pulls?')) {
        if (rateLimited) {
          res.writeHead(403, {
            'Content-Type': 'application/json',
            'x-ratelimit-remaining': '0',
            'retry-after': '90',
          })
          res.end(JSON.stringify({ message: `rate limit with ${ghToken}` }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify([
            {
              number: 10,
              title: 'CI Check',
              html_url: 'https://github.com/org/repo/pull/10',
              state: 'open',
              draft: false,
              mergeable: true,
              head: { sha: 'sha111' },
            },
          ]),
        )
        return
      }
      if (req.url === '/repos/org/repo/commits/sha111/check-runs?per_page=100') {
        checkCallCount += 1
        if (req.headers['if-none-match'] === '"etag-v1"') {
          res.writeHead(304, { ETag: '"etag-v1"' })
          res.end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"etag-v1"' })
        res.end(
          JSON.stringify({
            check_runs: [
              {
                id: 101,
                name: 'unit-tests',
                status: 'in_progress',
                html_url: 'https://github.com/org/repo/runs/101',
              },
            ],
          }),
        )
        return
      }
      if (req.url === '/repos/org/repo/check-runs/101') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ name: 'unit-tests', html_url: 'https://github.com/org/repo/runs/101' }))
        return
      }
      if (req.url === '/repos/org/repo/actions/jobs/101/logs') {
        const longPrefix = 'A'.repeat(9000)
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end(`${longPrefix}\n\x1b[31mFAIL line token=${ghToken}\x1b[0m`)
        return
      }
      res.writeHead(404).end()
    })
    closers.push(ghServer.close)

    const github = createGitHubAdapter()
    const ghAccount = {
      accountId: 'scm_gh',
      provider: 'github' as const,
      name: 'GH',
      host: 'github.com',
      apiBaseUrl: ghServer.url,
      tokenSet: true,
      proxyMode: 'direct' as const,
      updatedAt: '2026-11-25T00:00:00.000Z',
    }

    const now = new Date('2026-11-25T12:00:00.000Z')
    const first = await github.pollBranchRemoteStatus({
      account: ghAccount,
      token: ghToken,
      ownerRepo: 'org/repo',
      branch: 'feat/ci',
      baseBranch: 'main',
      headSha: 'sha111',
      now,
    })
    expect(first.etag).toBe('"etag-v1"')
    expect(first.status.ci.state).toBe('running')
    expect(first.notModified).toBeUndefined()

    const second = await github.pollBranchRemoteStatus({
      account: ghAccount,
      token: ghToken,
      ownerRepo: 'org/repo',
      branch: 'feat/ci',
      baseBranch: 'main',
      headSha: 'sha111',
      etag: first.etag,
      previousChecks: first.status.ci.checks,
      previousPr: first.status.pr,
      now,
    })
    expect(second.notModified).toBe(true)
    expect(second.status.ci.checks).toHaveLength(1)
    expect(checkCallCount).toBe(2)

    rateLimited = true
    const limited = await github.pollBranchRemoteStatus({
      account: ghAccount,
      token: ghToken,
      ownerRepo: 'org/repo',
      branch: 'feat/ci',
      baseBranch: 'main',
      headSha: 'sha111',
      previousChecks: second.status.ci.checks,
      previousPr: second.status.pr,
      now,
    })
    expect(limited.rateLimitedUntil).toBe('2026-11-25T12:01:30.000Z')
    expect(limited.status.error).not.toContain(ghToken)

    const ghLog = await github.fetchFailedCheckLog({
      account: ghAccount,
      token: ghToken,
      ownerRepo: 'org/repo',
      checkId: '101',
    })
    expect(ghLog.name).toBe('unit-tests')
    expect(ghLog.truncated).toBe(true)
    expect(ghLog.excerpt.length).toBeLessThanOrEqual(8192)
    expect(ghLog.excerpt).toContain('FAIL line token=***')
    expect(ghLog.excerpt).not.toContain(ghToken)
    expect(ghLog.excerpt).not.toContain('\x1b[')

    // GitLab 失败 Job 日志抓取与脱敏
    const glToken = 'glpat_trace_5678'
    const glServer = await startServer((req, res) => {
      if (req.url === '/projects/team%2Fapp/jobs/202') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ name: 'lint', web_url: 'https://gitlab.example.com/-/jobs/202' }))
        return
      }
      if (req.url === '/projects/team%2Fapp/jobs/202/trace') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end(`\x1b[33mError using ${glToken}\x1b[0m`)
        return
      }
      res.writeHead(404).end()
    })
    closers.push(glServer.close)

    const gitlab = createGitLabAdapter()
    const glLog = await gitlab.fetchFailedCheckLog({
      account: {
        accountId: 'scm_gl',
        provider: 'gitlab',
        name: 'GL',
        host: 'gitlab.example.com',
        apiBaseUrl: glServer.url,
        tokenSet: true,
        proxyMode: 'direct',
        updatedAt: '2026-11-25T00:00:00.000Z',
      },
      token: glToken,
      ownerRepo: 'team/app',
      checkId: '202',
    })
    expect(glLog.name).toBe('lint')
    expect(glLog.truncated).toBe(false)
    expect(glLog.excerpt).toBe('Error using ***')
  })

  it('TaskMonitor 推送 task.remoteStatus，并在远端 PR Squash Merge 后解锁 task.archive 与 -D 分支清理', async () => {
    const brokerRoot = await mkdtemp(join(tmpdir(), 'starhive-task-monitor-'))
    const repoDir = join(brokerRoot, 'repo')
    const worktreesDir = join(brokerRoot, 'worktrees')
    dirs.push(brokerRoot)

    await mkdir(repoDir, { recursive: true })
    await gitCmd(repoDir, ['init', '--initial-branch=main'])
    await gitCmd(repoDir, ['config', 'user.name', 'Test'])
    await gitCmd(repoDir, ['config', 'user.email', 'test@example.com'])
    await gitCmd(repoDir, ['remote', 'add', 'origin', 'git@github.com:org/squash-repo.git'])
    await writeFile(join(repoDir, 'base.txt'), 'base\n')
    await gitCmd(repoDir, ['add', '.'])
    await gitCmd(repoDir, ['commit', '-m', 'init'])

    let prMerged = false
    let prHeadSha = 'head555'
    let pollHits = 0
    const ghServer = await startServer((req, res) => {
      if (req.url?.includes('/pulls?')) {
        pollHits += 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify([
            {
              number: 55,
              title: 'Squash Task',
              html_url: 'https://github.com/org/squash-repo/pull/55',
              state: prMerged ? 'closed' : 'open',
              draft: false,
              mergeable: true,
              ...(prMerged ? { merged_at: '2026-11-25T11:30:00.000Z' } : {}),
              head: { sha: prHeadSha },
            },
          ]),
        )
        return
      }
      if (req.url?.includes('/check-runs?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            check_runs: [
              {
                id: 501,
                name: 'ci-build',
                status: 'completed',
                conclusion: prMerged ? 'success' : 'failure',
                html_url: 'https://github.com/org/squash-repo/runs/501',
              },
            ],
          }),
        )
        return
      }
      if (req.url === '/repos/org/squash-repo/check-runs/501') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            name: 'ci-build',
            html_url: 'https://github.com/org/squash-repo/runs/501',
            output: { summary: 'Typecheck failed on line 10' },
          }),
        )
        return
      }
      res.writeHead(404).end()
    })
    closers.push(ghServer.close)

    const git = createGitManager({ home: brokerRoot, worktreesDir, logger: silentLogger })
    const wt = await git.worktreeCreate({
      root: repoDir,
      baseRef: 'main',
      branch: 'feat/squash-me',
    })
    // 在 worktree 中制造一个未直接合入本地 main 的提交（模拟远端 Squash Merge）
    await writeFile(join(wt.path, 'feat.txt'), 'feature\n')
    await git.stage({ root: wt.path, paths: ['feat.txt'] })
    await git.commit({ root: wt.path, message: 'feat commit' })
    prHeadSha = await gitCmd(wt.path, ['rev-parse', 'HEAD'])

    const chatId = 'tasksq551234'
    await writeChatMeta(brokerRoot, {
      chatId,
      engine: 'agy',
      cwd: wt.path,
      mode: 'bypassPermissions',
      kind: 'task',
      projectPath: repoDir,
      worktree: {
        path: wt.path,
        branch: wt.branch,
        baseBranch: wt.baseBranch,
        managed: true,
      },
      createdAt: '2026-11-25T10:00:00.000Z',
      updatedAt: '2026-11-25T10:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    const scm = createScmManager({ brokerRoot, getGit: () => git })
    const acc = await scm.accountPut({
      provider: 'github',
      name: 'GH',
      host: 'github.com',
      apiBaseUrl: ghServer.url,
      token: 'ghp_monitor_test_1',
      proxyMode: 'direct',
    })
    await scm.projectPut(repoDir, {
      remoteName: 'origin',
      accountId: acc.accountId,
      defaultBranch: 'main',
      ciMonitorEnabled: true,
    })

    let nowMs = Date.parse('2026-11-25T12:00:00.000Z')
    const remoteEvents: BrokerEvtBody<'task.remoteStatus'>[] = []
    const monitor = createTaskMonitor({
      brokerRoot,
      scm,
      getGit: () => git,
      sendTaskRemoteStatus: body => {
        remoteEvents.push(body)
        return true
      },
      now: () => new Date(nowMs),
      mergeCheckCacheMs: 0,
    })

    const chatManager = createChatManager({
      root: brokerRoot,
      home: brokerRoot,
      git,
      checkRemoteMerged: (meta, opts) => monitor.checkRemoteMerged(meta, opts),
      runtimeProvider: {
        resolve: async () => ({ unavailable: { reason: 'not-installed', message: 'mock' } }),
      },
      launcher: {
        ensure: async () => undefined,
        stop: async () => undefined,
        isAlive: async () => false,
      },
      sink: { sendEvent: () => true, sendTaskSetupProgress: () => true },
      logger: silentLogger,
    })

    // 1) 未合并 + CI failed：归档拦截返回 PR 与 CI 状态，并可拉取失败日志
    const blocked = (await chatManager.dispatch('task.archive', {
      chatId,
      force: false,
      clientProto: 3,
    })) as TaskArchiveResponse
    expect(blocked).toMatchObject({
      archived: false,
      blocked: {
        reason: 'not_merged',
        branch: 'feat/squash-me',
        baseBranch: 'main',
        prState: 'open',
        prUrl: 'https://github.com/org/squash-repo/pull/55',
        ciState: 'failed',
      },
    })
    const logRes = await monitor.failedCheckLog(chatId, '501')
    expect(logRes.name).toBe('ci-build')
    expect(logRes.excerpt).toContain('Typecheck failed on line 10')

    // 2) 推进时钟触发轮询并模拟 PR Squash Merged（本地 main 仍未含 feat/squash-me 提交）
    prMerged = true
    nowMs += 70_000
    await monitor.pollOnce()
    expect(pollHits).toBeGreaterThanOrEqual(2)
    expect(remoteEvents.some(e => e.chatId === chatId && e.status.mergedIntoBase)).toBe(true)

    // 2a) 即使远端已 Squash Merge，存在未提交脏文件或合并后新提交时仍须阻断非强制归档
    const dirtyFile = join(wt.path, 'unsaved.txt')
    await writeFile(dirtyFile, 'wip\n')
    const blockedDirty = (await chatManager.dispatch('task.archive', {
      chatId,
      force: false,
      clientProto: 3,
    })) as TaskArchiveResponse
    expect(blockedDirty).toMatchObject({
      archived: false,
      blocked: { reason: 'not_merged', dirtyFiles: 1, prState: 'merged' },
    })
    await rm(dirtyFile)

    await writeFile(join(wt.path, 'post-merge.txt'), 'extra commit\n')
    await git.stage({ root: wt.path, paths: ['post-merge.txt'] })
    await git.commit({ root: wt.path, message: 'post-merge commit' })
    const blockedNewCommit = (await chatManager.dispatch('task.archive', {
      chatId,
      force: false,
      clientProto: 3,
    })) as TaskArchiveResponse
    expect(blockedNewCommit).toMatchObject({
      archived: false,
      blocked: { reason: 'not_merged', dirtyFiles: 0, prState: 'merged' },
    })
    await gitCmd(wt.path, ['reset', '--hard', prHeadSha])

    // 2b) 工作区干净且 HEAD 与已合并 PR SHA 一致：安全归档并清理 Worktree 与分支
    const archived = (await chatManager.dispatch('task.archive', {
      chatId,
      force: false,
      clientProto: 3,
    })) as TaskArchiveResponse
    expect(archived).toEqual({
      archived: true,
      reason: 'merged',
      cleanup: {
        worktreeRemoved: true,
        branchDeleted: true,
        terminalsKilled: 0,
        sharedByOthers: false,
      },
    })
    await expect(lstat(wt.path)).rejects.toMatchObject({ code: 'ENOENT' })
    const branches = await gitCmd(repoDir, ['branch', '--list'])
    expect(branches).not.toContain('feat/squash-me')
    expect((await readChatMeta(brokerRoot, chatId))?.archiveReason).toBe('merged')
  })

  it('GitHub /check-runs 返回 403 且无限流时自动降级查询 Actions Runs/Jobs 与 Job 元数据日志', async () => {
    const ghToken = 'github_pat_actions_fallback'
    const ghServer = await startServer((req, res) => {
      if (req.url?.includes('/pulls?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify([]))
        return
      }
      if (req.url === '/repos/org/repo/commits/sha222/check-runs?per_page=100') {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ message: 'Resource not accessible by personal access token' }))
        return
      }
      if (req.url === '/repos/org/repo/actions/runs?head_sha=sha222&per_page=10') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            workflow_runs: [
              {
                id: 901,
                workflow_id: 1,
                name: 'CI',
                html_url: 'https://github.com/org/repo/actions/runs/901',
                status: 'completed',
                conclusion: 'failure',
              },
              {
                id: 900,
                workflow_id: 1,
                name: 'CI',
                html_url: 'https://github.com/org/repo/actions/runs/900',
                status: 'completed',
                conclusion: 'failure',
              },
            ],
          }),
        )
        return
      }
      if (req.url === '/repos/org/repo/actions/runs/901/jobs?per_page=100') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jobs: [
              {
                id: 7001,
                name: 'Build & Typecheck',
                status: 'completed',
                conclusion: 'success',
                html_url: 'https://github.com/org/repo/actions/runs/901/job/7001',
                started_at: '2026-11-25T12:00:00Z',
                completed_at: '2026-11-25T12:00:25Z',
              },
              {
                id: 7002,
                name: 'Unit & Integration Tests',
                status: 'completed',
                conclusion: 'failure',
                html_url: 'https://github.com/org/repo/actions/runs/901/job/7002',
                started_at: '2026-11-25T12:00:00Z',
                completed_at: '2026-11-25T12:01:00Z',
              },
            ],
          }),
        )
        return
      }
      if (req.url === '/repos/org/repo/check-runs/7002') {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ message: 'Resource not accessible by personal access token' }))
        return
      }
      if (req.url === '/repos/org/repo/actions/jobs/7002') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 7002,
            name: 'Unit & Integration Tests',
            html_url: 'https://github.com/org/repo/actions/runs/901/job/7002',
          }),
        )
        return
      }
      if (req.url === '/repos/org/repo/actions/jobs/7002/logs') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end(`FAIL exec.test.ts token=${ghToken}`)
        return
      }
      res.writeHead(404).end()
    })
    closers.push(ghServer.close)

    const github = createGitHubAdapter()
    const ghAccount = {
      accountId: 'scm_gh',
      provider: 'github' as const,
      name: 'GH',
      host: 'github.com',
      apiBaseUrl: ghServer.url,
      tokenSet: true,
      proxyMode: 'direct' as const,
      updatedAt: '2026-11-25T00:00:00.000Z',
    }

    const res = await github.pollBranchRemoteStatus({
      account: ghAccount,
      token: ghToken,
      ownerRepo: 'org/repo',
      branch: 'master',
      baseBranch: 'master',
      headSha: 'sha222',
      now: new Date('2026-11-25T12:05:00.000Z'),
    })
    expect(res.etag).toBeUndefined()
    expect(res.status.ci.state).toBe('failed')
    expect(res.status.ci.total).toBe(2)
    expect(res.status.ci.passed).toBe(1)
    expect(res.status.ci.failed).toBe(1)
    expect(res.status.ci.url).toBe('https://github.com/org/repo/actions/runs/901')
    expect(res.status.ci.checks[1]).toMatchObject({
      id: '7002',
      name: 'Unit & Integration Tests',
      status: 'completed',
      conclusion: 'failure',
      durationSec: 60,
    })

    const logRes = await github.fetchFailedCheckLog({
      account: ghAccount,
      token: ghToken,
      ownerRepo: 'org/repo',
      checkId: '7002',
    })
    expect(logRes.name).toBe('Unit & Integration Tests')
    expect(logRes.url).toBe('https://github.com/org/repo/actions/runs/901/job/7002')
    expect(logRes.excerpt).toBe('FAIL exec.test.ts token=***')
  })

  it('刚切分支尚无新提交且无 PR 时，不查询基线 commit 历史 CI 以免误报 CI 失败', async () => {
    const brokerRoot = await mkdtemp(join(tmpdir(), 'starhive-task-monitor-fresh-'))
    const repoDir = join(brokerRoot, 'repo')
    const worktreesDir = join(brokerRoot, 'worktrees')
    dirs.push(brokerRoot)

    await mkdir(repoDir, { recursive: true })
    await gitCmd(repoDir, ['init', '--initial-branch=main'])
    await gitCmd(repoDir, ['config', 'user.name', 'Test'])
    await gitCmd(repoDir, ['config', 'user.email', 'test@example.com'])
    await gitCmd(repoDir, ['remote', 'add', 'origin', 'git@github.com:org/fresh-repo.git'])
    await writeFile(join(repoDir, 'base.txt'), 'base\n')
    await gitCmd(repoDir, ['add', '.'])
    await gitCmd(repoDir, ['commit', '-m', 'base commit with failed ci'])

    let checkRunsCalled = 0
    const ghServer = await startServer((req, res) => {
      if (req.url?.includes('/pulls?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify([]))
        return
      }
      if (req.url?.includes('/check-runs')) {
        checkRunsCalled += 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            check_runs: [
              {
                id: 999,
                name: 'base-ci',
                status: 'completed',
                conclusion: 'failure',
              },
            ],
          }),
        )
        return
      }
      res.writeHead(404).end()
    })
    closers.push(ghServer.close)

    const git = createGitManager({ home: brokerRoot, worktreesDir, logger: silentLogger })
    const wt = await git.worktreeCreate({
      root: repoDir,
      baseRef: 'main',
      branch: 'task/fresh-no-commits',
    })

    const chatId = 'taskfresh001'
    await writeChatMeta(brokerRoot, {
      chatId,
      engine: 'agy',
      cwd: wt.path,
      mode: 'bypassPermissions',
      kind: 'task',
      projectPath: repoDir,
      worktree: {
        path: wt.path,
        branch: wt.branch,
        baseBranch: wt.baseBranch,
        managed: true,
      },
      createdAt: '2026-12-04T06:00:00.000Z',
      updatedAt: '2026-12-04T06:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    const scm = createScmManager({ brokerRoot, getGit: () => git })
    const acc = await scm.accountPut({
      provider: 'github',
      name: 'GH',
      host: 'github.com',
      apiBaseUrl: ghServer.url,
      token: 'ghp_fresh_test',
      proxyMode: 'direct',
    })
    await scm.projectPut(repoDir, {
      remoteName: 'origin',
      accountId: acc.accountId,
      defaultBranch: 'main',
      ciMonitorEnabled: true,
    })

    const monitor = createTaskMonitor({
      brokerRoot,
      scm,
      getGit: () => git,
      sendTaskRemoteStatus: () => true,
    })

    const refreshed = await monitor.refreshTask(chatId, { force: true })
    expect(checkRunsCalled).toBe(0)
    expect(refreshed.remoteStatus.pr).toBeUndefined()
    expect(refreshed.remoteStatus.ci.state).toBe('none')
  })

  it('automatically upgrades existing git-local worktree task metadata to git-remote once remote and SCM are bound', async () => {
    const brokerRoot = await mkdtemp(join(tmpdir(), 'starhive-monitor-upgrade-'))
    const repoDir = join(brokerRoot, 'repo')
    dirs.push(brokerRoot)
    await mkdir(repoDir, { recursive: true })
    await gitCmd(repoDir, ['init', '-b', 'main'])
    await gitCmd(repoDir, ['config', 'user.email', 'test@example.com'])
    await gitCmd(repoDir, ['config', 'user.name', 'Test'])
    await writeFile(join(repoDir, 'a.txt'), 'init\n', 'utf8')
    await gitCmd(repoDir, ['add', 'a.txt'])
    await gitCmd(repoDir, ['commit', '-m', 'init'])
    await gitCmd(repoDir, ['remote', 'add', 'origin', 'https://github.com/org/upgrade-demo.git'])
    await gitCmd(repoDir, ['checkout', '-b', 'task/existing-local'])

    const ghServer = await startServer((req, res) => {
      if (req.url?.startsWith('/repos/org/upgrade-demo/pulls?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('[]')
        return
      }
      res.writeHead(404).end()
    })
    closers.push(ghServer.close)

    const chatId = 'task-upgrade-local'
    await writeChatMeta(brokerRoot, {
      chatId,
      engine: 'agy',
      cwd: repoDir,
      mode: 'default',
      kind: 'task',
      projectPath: repoDir,
      worktree: { path: repoDir, branch: 'task/existing-local', baseBranch: 'main', managed: true },
      workspace: {
        mode: 'worktree',
        rootPath: repoDir,
        vcsKind: 'git-local',
        autoMergeLocal: true,
        autoMergeLocalStrategy: 'ff-only',
      },
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    const git = createGitManager({ home: brokerRoot })
    const scm = createScmManager({ brokerRoot, getGit: () => git })
    await scm.accountPut({
      provider: 'github',
      name: 'GH',
      host: 'github.com',
      apiBaseUrl: ghServer.url,
      token: 'ghp_upgrade_tok',
      proxyMode: 'direct',
    })

    const changed: string[] = []
    const monitor = createTaskMonitor({
      brokerRoot,
      scm,
      getGit: () => git,
      sendTaskRemoteStatus: () => true,
      onRemoteStatusChanged: id => {
        changed.push(id)
      },
    })

    await monitor.pollOnce()

    const updatedMeta = await readChatMeta(brokerRoot, chatId)
    expect(updatedMeta?.workspace?.vcsKind).toBe('git-remote')
    expect(updatedMeta?.workspace?.autoMergeLocal).toBeUndefined()
    expect(updatedMeta?.workspace?.autoMergeLocalStrategy).toBeUndefined()
    expect(changed).toContain(chatId)
  })

  it('stop() blocks subsequent pollOnce, triggerForRepo, triggerAll and aborts in-flight repo trigger', async () => {
    const brokerRoot = await mkdtemp(join(tmpdir(), 'starhive-monitor-stop-'))
    const repoDir = join(brokerRoot, 'repo')
    dirs.push(brokerRoot)
    await mkdir(repoDir, { recursive: true })

    await writeChatMeta(brokerRoot, {
      chatId: 'task-stop-guard',
      engine: 'agy',
      cwd: repoDir,
      mode: 'default',
      kind: 'task',
      projectPath: repoDir,
      worktree: { path: repoDir, branch: 'feat/stop-guard', baseBranch: 'main', managed: true },
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    const gate: { resolveMainRoot: ((value: string) => void) | null } = { resolveMainRoot: null }
    let scmPollCalls = 0
    const fakeScm = {
      resolveTaskRemote: async () => {
        scmPollCalls += 1
        return null
      },
      pollTaskRemote: async () => {
        scmPollCalls += 1
        throw new Error('should not poll after stop')
      },
      fetchFailedCheckLog: async () => {
        throw new Error('unused')
      },
    } as unknown as ReturnType<typeof createScmManager>

    const fakeGit = {
      resolveMainRepoRoot: () => new Promise<string>(resolve => { gate.resolveMainRoot = resolve }),
    } as unknown as ReturnType<typeof createGitManager>

    const monitor = createTaskMonitor({
      brokerRoot,
      scm: fakeScm,
      getGit: () => fakeGit,
      sendTaskRemoteStatus: () => true,
    })

    // 1. triggerForRepo 进行中时调用 stop()，放行后不得触发任何 SCM 轮询
    monitor.triggerForRepo(repoDir)
    await new Promise(r => setTimeout(r, 20))
    monitor.stop()
    gate.resolveMainRoot?.(repoDir)
    await new Promise(r => setTimeout(r, 30))
    expect(scmPollCalls).toBe(0)

    // 2. stop() 之后再次调用 pollOnce / triggerAll / triggerForRepo 均应立即被拦截
    await monitor.pollOnce()
    monitor.triggerAll()
    monitor.triggerForRepo(repoDir)
    await new Promise(r => setTimeout(r, 30))
    expect(scmPollCalls).toBe(0)
  })

  it('GitHub/GitLab 限流或非 2xx 回退 previousPr(merged) 时保留 previousHeadSha，避免本地新提交污染已合并 SHA', async () => {
    const now = new Date('2026-12-20T12:00:00.000Z')
    const mergedPr = {
      number: 9,
      title: 'Merged PR',
      url: 'https://github.com/org/repo/pull/9',
      state: 'merged' as const,
      draft: false,
      mergedAt: '2026-12-20T11:00:00.000Z',
    }

    let ghStatus = 403
    const ghServer = await startServer((req, res) => {
      if (req.url?.includes('/pulls?')) {
        res.writeHead(ghStatus, {
          'Content-Type': 'application/json',
          ...(ghStatus === 403 ? { 'x-ratelimit-remaining': '0', 'retry-after': '60' } : {}),
        })
        res.end(JSON.stringify({ message: ghStatus === 403 ? 'rate limited' : 'server error' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ check_runs: [] }))
    })
    closers.push(ghServer.close)

    const github = createGitHubAdapter()
    const ghAccount = {
      accountId: 'scm_gh_fb',
      provider: 'github' as const,
      name: 'GH',
      host: 'github.com',
      apiBaseUrl: ghServer.url,
      tokenSet: true,
      proxyMode: 'direct' as const,
      updatedAt: '2026-12-20T00:00:00.000Z',
    }

    const ghLimited = await github.pollBranchRemoteStatus({
      account: ghAccount,
      token: 'ghp_tok',
      ownerRepo: 'org/repo',
      branch: 'feat/x',
      baseBranch: 'main',
      headSha: 'local_new_sha',
      previousPr: mergedPr,
      previousHeadSha: 'merged_sha_1',
      now,
    })
    expect(ghLimited.status.mergedIntoBase).toBe(true)
    expect(ghLimited.status.headSha).toBe('merged_sha_1')

    ghStatus = 500
    const ghErrNoPrevSha = await github.pollBranchRemoteStatus({
      account: ghAccount,
      token: 'ghp_tok',
      ownerRepo: 'org/repo',
      branch: 'feat/x',
      baseBranch: 'main',
      headSha: 'local_new_sha',
      previousPr: mergedPr,
      now,
    })
    expect(ghErrNoPrevSha.status.mergedIntoBase).toBe(true)
    expect(ghErrNoPrevSha.status.headSha).toBeUndefined()

    let glStatus = 429
    const glServer = await startServer((req, res) => {
      if (req.url?.includes('/merge_requests?')) {
        res.writeHead(glStatus, {
          'Content-Type': 'application/json',
          ...(glStatus === 429 ? { 'retry-after': '60' } : {}),
        })
        res.end(JSON.stringify({ message: 'error' }))
        return
      }
      if (req.url?.includes('/pipelines?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify([{ id: 77, sha: 'local_new_sha', web_url: 'https://gitlab.example.com/p/77' }]))
        return
      }
      if (req.url?.includes('/jobs?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify([]))
        return
      }
      res.writeHead(404).end()
    })
    closers.push(glServer.close)

    const gitlab = createGitLabAdapter()
    const glAccount = {
      accountId: 'scm_gl_fb',
      provider: 'gitlab' as const,
      name: 'GL',
      host: 'gitlab.example.com',
      apiBaseUrl: glServer.url,
      tokenSet: true,
      proxyMode: 'direct' as const,
      updatedAt: '2026-12-20T00:00:00.000Z',
    }

    const glLimited = await gitlab.pollBranchRemoteStatus({
      account: glAccount,
      token: 'glpat_tok',
      ownerRepo: 'team/app',
      branch: 'feat/x',
      baseBranch: 'main',
      headSha: 'local_new_sha',
      previousPr: { ...mergedPr, url: 'https://gitlab.example.com/team/app/-/merge_requests/9' },
      previousHeadSha: 'merged_sha_gl',
      now,
    })
    expect(glLimited.status.mergedIntoBase).toBe(true)
    expect(glLimited.status.headSha).toBe('merged_sha_gl')

    glStatus = 502
    const glErrNoPrevSha = await gitlab.pollBranchRemoteStatus({
      account: glAccount,
      token: 'glpat_tok',
      ownerRepo: 'team/app',
      branch: 'feat/x',
      baseBranch: 'main',
      headSha: 'local_new_sha',
      previousPr: { ...mergedPr, url: 'https://gitlab.example.com/team/app/-/merge_requests/9' },
      now,
    })
    expect(glErrNoPrevSha.status.mergedIntoBase).toBe(true)
    expect(glErrNoPrevSha.status.headSha).toBeUndefined()
  })
})
