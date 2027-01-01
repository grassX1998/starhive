import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import {
  BROKER_FEATURES,
  parseBrokerFrame,
  scmAccountSummarySchema,
  taskRemoteStatusSchema,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { composeAgyInstructions } from '../chat/adapters/agy/helpers.js'
import { writeChatMeta } from '../chat/log.js'
import { createChatManager } from '../chat/manager.js'
import type { ChatManagerSink } from '../chat/managerParts/types.js'
import { createGitManager } from '../git/runner.js'
import { silentLogger } from '../log.js'
import { dispatchBrokerRequest, BrokerRequestError, type BrokerDispatchContext } from '../rpc/router.js'
import { createTaskRuntimePatchResolver } from '../rpc/taskRuntimePatch.js'
import { createGitHubAdapter } from './github.js'
import { createGitLabAdapter } from './gitlab.js'
import { withGitAuth } from '../git/gitAuth.js'
import { scmHttpRequest } from './httpClient.js'
import { createScmManager } from './manager.js'
import { redactSecrets } from '../shared/redact.js'
import { readTaskRemoteStatus } from './remoteStatusStore.js'
import { parseGitRemoteUrl } from '../git/remoteUrl.js'
import { createScmStore } from './store.js'

const execFileAsync = promisify(execFile)

async function gitCmd(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; host: string; close: () => Promise<void> }> {
  const server = http.createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  const host = `127.0.0.1:${addr.port}`
  return {
    url: `http://${host}`,
    host,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close(err => (err ? reject(err) : resolve()))
      }),
  }
}

describe('broker scm.v1 模块', () => {
  const cleanupDirs: string[] = []
  const cleanupClosers: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const close of cleanupClosers.splice(0)) {
      await close().catch(() => undefined)
    }
    for (const dir of cleanupDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('parseGitRemoteUrl 解析 https、ssh://、scp 与 GitLab 多级组，redactSecrets 双向脱敏', () => {
    expect(parseGitRemoteUrl('https://github.com/octocat/hello-world.git')).toEqual({
      transport: 'https',
      host: 'github.com',
      ownerRepo: 'octocat/hello-world',
      provider: 'github',
    })
    expect(parseGitRemoteUrl('git@github.com:octocat/hello-world.git')).toEqual({
      transport: 'ssh',
      host: 'github.com',
      ownerRepo: 'octocat/hello-world',
      provider: 'github',
    })
    expect(parseGitRemoteUrl('ssh://git@gitlab.corp.local:2222/team/sub/repo.git')).toEqual({
      transport: 'ssh',
      host: 'gitlab.corp.local',
      ownerRepo: 'team/sub/repo',
      provider: 'gitlab',
    })
    const secret = 'glpat-abc+123/xyz'
    const encoded = encodeURIComponent(secret)
    const clean = redactSecrets(`failed with ${secret} and ${encoded}`, [secret])
    expect(clean).not.toContain(secret)
    expect(clean).not.toContain(encoded)
    expect(clean).toBe('failed with *** and ***')
  })

  it('createScmStore 原子写入 0600 scm-secrets.json，编辑留空保留原密钥且列表永不回传明文 token', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-scm-store-'))
    cleanupDirs.push(root)

    const store = createScmStore(root, () => new Date('2026-11-25T10:00:00.000Z'))
    const created = await store.putAccount({
      provider: 'github',
      name: 'Work GitHub',
      host: 'https://github.com/',
      token: 'ghp_super_secret_token_9876',
      proxyMode: 'auto',
    })

    expect(created.tokenSet).toBe(true)
    expect(created.tokenHint).toBe('••••9876')
    expect((created as Record<string, unknown>).token).toBeUndefined()
    expect(scmAccountSummarySchema.safeParse(created).success).toBe(true)

    const secretStat = await stat(join(root, 'state', 'scm-secrets.json'))
    expect(secretStat.mode & 0o777).toBe(0o600)

    // 编辑账号名称与代理模式且不传 token，应保留原有密钥
    const edited = await store.putAccount({
      accountId: created.accountId,
      provider: 'github',
      name: 'Personal GitHub',
      host: 'github.com',
      proxyMode: 'direct',
    })
    expect(edited.name).toBe('Personal GitHub')
    expect(edited.proxyMode).toBe('direct')
    expect(edited.tokenHint).toBe('••••9876')
    expect((await store.getAccountWithSecret(created.accountId))?.token).toBe(
      'ghp_super_secret_token_9876',
    )

    const listed = await store.listAccounts()
    expect(listed).toHaveLength(1)
    expect(scmAccountSummarySchema.safeParse(listed[0]).success).toBe(true)

    await store.putProjectConfig('/tmp/my-repo', {
      remoteName: 'origin',
      accountId: created.accountId,
      defaultBranch: 'main',
      worktreeInclude: ['.env.local'],
      setupCommand: 'pnpm install',
      defaultTaskMode: 'copy',
      symlinkIgnoredDeps: true,
      autoApplyCopy: true,
      eventAutonomy: 'off',
      ciMonitorEnabled: true,
    })
    expect(await store.getProjectConfig('/tmp/my-repo')).toMatchObject({
      remoteName: 'origin',
      accountId: created.accountId,
      setupCommand: 'pnpm install',
      defaultTaskMode: 'copy',
      symlinkIgnoredDeps: true,
      autoApplyCopy: true,
      eventAutonomy: 'off',
    })

    await store.deleteAccount(created.accountId)
    expect(await store.listAccounts()).toEqual([])
    expect(await store.getAccountWithSecret(created.accountId)).toBeNull()
  })

  it('scmHttpRequest 支持直连、HTTP 代理与鉴权、no_proxy 跳过及跨 host 重定向剥离敏感头', async () => {
    const receivedAuthHeaders: Array<string | undefined> = []
    const secondary = await startServer((req, res) => {
      receivedAuthHeaders.push(req.headers.authorization)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, target: 'secondary' }))
    })
    cleanupClosers.push(secondary.close)

    const target = await startServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: `${secondary.url}/final` })
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ via: 'direct', path: req.url }))
    })
    cleanupClosers.push(target.close)

    const proxyAuths: Array<string | undefined> = []
    const proxy = await startServer((req, res) => {
      proxyAuths.push(req.headers['proxy-authorization'] as string | undefined)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ via: 'proxy', url: req.url }))
    })
    cleanupClosers.push(proxy.close)

    const directRes = await scmHttpRequest({
      method: 'GET',
      url: `${target.url}/hello`,
      proxyMode: 'auto',
      proxyEnv: { http_proxy: `http://u:p@${proxy.host}`, no_proxy: '127.0.0.1,localhost' },
    })
    expect(directRes.status).toBe(200)
    expect(directRes.json).toEqual({ via: 'direct', path: '/hello' })
    expect(proxyAuths).toHaveLength(0)

    const proxiedRes = await scmHttpRequest({
      method: 'GET',
      url: `${target.url}/via-proxy`,
      proxyMode: 'proxy',
      proxyEnv: { http_proxy: `http://user:pass@${proxy.host}` },
    })
    expect(proxiedRes.status).toBe(200)
    expect(proxiedRes.json).toMatchObject({ via: 'proxy' })
    expect(proxyAuths[0]).toBe(`Basic ${Buffer.from('user:pass').toString('base64')}`)

    const redirRes = await scmHttpRequest({
      method: 'GET',
      url: `${target.url}/redirect`,
      headers: { Authorization: 'Bearer secret-tok' },
      proxyMode: 'direct',
    })
    expect(redirRes.status).toBe(200)
    expect(receivedAuthHeaders[0]).toBeUndefined()
  })

  it('GitHubAdapter 与 GitLabAdapter 完成账号测试、PR/MR 创建与状态查询', async () => {
    const ghSecret = 'ghp_secret_abc'
    const ghServer = await startServer((req, res) => {
      const auth = req.headers.authorization
      if (req.url === '/leak-self/user' || auth !== `Bearer ${ghSecret}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ message: `bad token ${auth ?? 'none'}` }))
        return
      }
      if (req.url === '/user') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'x-oauth-scopes': 'repo, read:org',
        })
        res.end(JSON.stringify({ login: 'octocat' }))
        return
      }
      if (req.method === 'POST' && req.url === '/repos/org/app/pulls') {
        res.writeHead(201, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            number: 42,
            title: 'Feat X',
            html_url: 'https://github.com/org/app/pull/42',
            state: 'open',
            draft: false,
            mergeable: true,
            head: { sha: 'deadbeef' },
          }),
        )
        return
      }
      if (req.url?.startsWith('/repos/org/app/pulls?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify([
            {
              number: 42,
              title: 'Feat X',
              html_url: 'https://github.com/org/app/pull/42',
              state: 'closed',
              draft: false,
              merged_at: '2026-11-25T09:00:00Z',
              head: { sha: 'deadbeef' },
            },
          ]),
        )
        return
      }
      if (req.url?.startsWith('/repos/org/app/commits/deadbeef/check-runs')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            check_runs: [
              {
                id: 101,
                name: 'ci / test',
                status: 'completed',
                conclusion: 'success',
                html_url: 'https://github.com/org/app/runs/101',
              },
            ],
          }),
        )
        return
      }
      res.writeHead(404).end()
    })
    cleanupClosers.push(ghServer.close)

    const github = createGitHubAdapter()
    const ghAccount = {
      accountId: 'scm_gh1',
      provider: 'github' as const,
      name: 'GH',
      host: 'github.com',
      apiBaseUrl: ghServer.url,
      tokenSet: true,
      proxyMode: 'direct' as const,
      updatedAt: '2026-11-25T00:00:00.000Z',
    }
    const testOk = await github.testAccount({ account: ghAccount, token: ghSecret })
    expect(testOk.ok).toBe(true)
    expect(testOk.username).toBe('octocat')
    expect(testOk.scopes).toEqual(['repo', 'read:org'])

    const testFail = await github.testAccount({ account: ghAccount, token: 'wrong-gh-tok' })
    expect(testFail.ok).toBe(false)
    expect(testFail.error).not.toContain('wrong-gh-tok')

    const serverLeakTest = await github.testAccount({
      account: { ...ghAccount, apiBaseUrl: `${ghServer.url}/leak-self` },
      token: ghSecret,
    })
    expect(serverLeakTest.ok).toBe(false)
    expect(serverLeakTest.error).not.toContain(ghSecret)

    const createdPr = await github.createPr({
      account: ghAccount,
      token: ghSecret,
      ownerRepo: 'org/app',
      head: 'feat/x',
      base: 'main',
      title: 'Feat X',
    })
    expect(createdPr.pr.number).toBe(42)

    const ghStatus = await github.fetchBranchRemoteStatus({
      account: ghAccount,
      token: ghSecret,
      ownerRepo: 'org/app',
      branch: 'feat/x',
      baseBranch: 'main',
    })
    expect(ghStatus.mergedIntoBase).toBe(true)
    expect(ghStatus.ci.state).toBe('passed')

    const glSecret = 'glpat_secret_123'
    const glServer = await startServer((req, res) => {
      if (req.headers['private-token'] !== glSecret) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ message: '401 Unauthorized' }))
        return
      }
      if (req.url === '/user') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ username: 'gl-user' }))
        return
      }
      if (req.url === '/personal_access_tokens/self') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ scopes: ['api'] }))
        return
      }
      if (req.method === 'POST' && req.url === '/projects/team%2Fsub%2Fapp/merge_requests') {
        res.writeHead(201, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            iid: 7,
            title: 'Draft: Fix Y',
            web_url: 'https://gitlab.example.com/team/sub/app/-/merge_requests/7',
            state: 'opened',
            draft: true,
            detailed_merge_status: 'mergeable',
            sha: 'cafebabe',
          }),
        )
        return
      }
      if (req.url?.startsWith('/projects/team%2Fsub%2Fapp/merge_requests?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify([
            {
              iid: 7,
              title: 'Draft: Fix Y',
              web_url: 'https://gitlab.example.com/team/sub/app/-/merge_requests/7',
              state: 'opened',
              draft: true,
              sha: 'cafebabe',
            },
          ]),
        )
        return
      }
      if (req.url?.startsWith('/projects/team%2Fsub%2Fapp/pipelines?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify([{ id: 55, web_url: 'https://gitlab.example.com/-/pipelines/55' }]))
        return
      }
      if (req.url?.startsWith('/projects/team%2Fsub%2Fapp/pipelines/55/jobs')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify([
            { id: 9, name: 'lint', status: 'failed', duration: 12.4, web_url: 'https://gitlab.example.com/-/jobs/9' },
          ]),
        )
        return
      }
      res.writeHead(404).end()
    })
    cleanupClosers.push(glServer.close)

    const gitlab = createGitLabAdapter()
    const glAccount = {
      accountId: 'scm_gl1',
      provider: 'gitlab' as const,
      name: 'GL',
      host: 'gitlab.example.com',
      apiBaseUrl: glServer.url,
      tokenSet: true,
      proxyMode: 'direct' as const,
      updatedAt: '2026-11-25T00:00:00.000Z',
    }
    const glTest = await gitlab.testAccount({ account: glAccount, token: glSecret })
    expect(glTest.ok).toBe(true)
    expect(glTest.username).toBe('gl-user')
    expect(glTest.scopes).toEqual(['api'])

    const glMr = await gitlab.createPr({
      account: glAccount,
      token: glSecret,
      ownerRepo: 'team/sub/app',
      head: 'fix/y',
      base: 'main',
      title: 'Fix Y',
      draft: true,
    })
    expect(glMr.pr.number).toBe(7)
    expect(glMr.pr.draft).toBe(true)

    const glStatus = await gitlab.fetchBranchRemoteStatus({
      account: glAccount,
      token: glSecret,
      ownerRepo: 'team/sub/app',
      branch: 'fix/y',
      baseBranch: 'main',
    })
    expect(glStatus.ci.state).toBe('failed')
    expect(glStatus.ci.failed).toBe(1)
  })

  it('GitManager remoteInfo/fetch/push/受保护分支强推拦截与 withGitAuth 清理脱敏', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'starhive-git-remote-'))
    cleanupDirs.push(baseDir)
    const bareDir = join(baseDir, 'remote.git')
    const mainDir = join(baseDir, 'main')
    const worktreesDir = join(baseDir, 'worktrees')
    await mkdir(bareDir, { recursive: true })
    await gitCmd(bareDir, ['init', '--bare', '--initial-branch=main'])

    await execFileAsync('git', ['clone', bareDir, mainDir])
    await gitCmd(mainDir, ['config', 'user.name', 'Test'])
    await gitCmd(mainDir, ['config', 'user.email', 'test@example.com'])
    await writeFile(join(mainDir, 'README.md'), 'init\n')
    await gitCmd(mainDir, ['add', '.'])
    await gitCmd(mainDir, ['commit', '-m', 'init'])
    await gitCmd(mainDir, ['push', '-u', 'origin', 'main'])

    const git = createGitManager({ home: baseDir, worktreesDir })
    const info = await git.remoteInfo({ root: mainDir })
    expect(info.remotes).toHaveLength(1)
    expect(info.remotes[0]?.name).toBe('origin')
    expect(info.defaultBranch).toBe('main')

    // 即使主目录切到特性分支且删除本地 main 与 origin/HEAD，仍应探测到 origin/main
    await gitCmd(mainDir, ['checkout', '-b', 'feat/only-local'])
    await gitCmd(mainDir, ['branch', '-D', 'main'])
    await gitCmd(mainDir, ['remote', 'set-head', 'origin', '-d'])
    const infoFromFeature = await git.remoteInfo({ root: mainDir })
    expect(infoFromFeature.defaultBranch).toBe('main')
    await gitCmd(mainDir, ['checkout', '-b', 'main', 'origin/main'])
    await gitCmd(mainDir, ['branch', '-D', 'feat/only-local'])

    const wt = await git.worktreeCreate({
      root: mainDir,
      baseRef: 'main',
      branch: 'feat/remote-test',
    })
    expect(await git.resolveMainRepoRoot?.(wt.path)).toBe(mainDir)

    await writeFile(join(wt.path, 'feature.txt'), 'hello\n')
    await git.stage({ root: wt.path, paths: ['feature.txt'] })
    await git.commit({ root: wt.path, message: 'add feature' })

    const pushed = await git.push({ root: wt.path, setUpstream: true })
    expect(pushed.remote).toBe('origin')
    expect(pushed.branch).toBe('feat/remote-test')
    const bareBranches = await gitCmd(bareDir, ['branch', '--list'])
    expect(bareBranches).toContain('feat/remote-test')

    // 远端新增提交后 fetch 可以同步
    await git.fetch({ root: wt.path })

    // 受保护分支 main 禁止 forceWithLease
    await expect(
      git.push({ root: mainDir, branch: 'main', forceWithLease: true }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // withGitAuth 清理临时 askpass 脚本并脱敏抛错中的敏感 token
    let createdAskpassPath = ''
    await expect(
      withGitAuth(
        {
          provider: 'github',
          host: 'github.com',
          transport: 'https',
          token: 'ghp_secret_askpass_xyz',
          proxyMode: 'direct',
        },
        process.env,
        async ctx => {
          createdAskpassPath = ctx.envOverrides.GIT_ASKPASS ?? ''
          expect(createdAskpassPath).not.toBe('')
          await stat(createdAskpassPath)
          const body = await readFile(createdAskpassPath, 'utf8')
          expect(body).toContain('STARHIVE_GIT_PASS')
          expect(body).not.toContain('ghp_secret_askpass_xyz')
          throw new Error('push failed with ghp_secret_askpass_xyz')
        },
      ),
    ).rejects.toThrow('push failed with ***')
    await expect(stat(createdAskpassPath)).rejects.toThrow()
  })

  it('ScmManager prCreate 写入 remote-status.json 并回调刷新；router 门控 scm.v1 与剥离', async () => {
    const brokerRoot = await mkdtemp(join(tmpdir(), 'starhive-scm-mgr-'))
    const repoDir = join(brokerRoot, 'repo')
    cleanupDirs.push(brokerRoot)
    await mkdir(repoDir, { recursive: true })
    await gitCmd(repoDir, ['init', '--initial-branch=main'])
    await gitCmd(repoDir, ['config', 'user.name', 'Test'])
    await gitCmd(repoDir, ['config', 'user.email', 'test@example.com'])
    await gitCmd(repoDir, ['remote', 'add', 'origin', 'git@github.com:org/starhive-test.git'])
    await writeFile(join(repoDir, 'a.txt'), 'a\n')
    await gitCmd(repoDir, ['add', '.'])
    await gitCmd(repoDir, ['commit', '-m', 'init'])
    await gitCmd(repoDir, ['checkout', '-b', 'feat/pr-ui'])

    const ghServer = await startServer((req, res) => {
      if (req.method === 'POST' && req.url === '/repos/org/starhive-test/pulls') {
        res.writeHead(201, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            number: 88,
            title: 'Implement PR',
            html_url: 'https://github.com/org/starhive-test/pull/88',
            state: 'open',
            draft: false,
            head: { sha: 'abc123' },
          }),
        )
        return
      }
      if (req.url?.includes('/check-runs')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ check_runs: [] }))
        return
      }
      if (req.url?.includes('/pulls?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify([]))
        return
      }
      res.writeHead(404).end()
    })
    cleanupClosers.push(ghServer.close)

    const git = createGitManager({ home: brokerRoot })
    const updatedChatIds: string[] = []
    const scm = createScmManager({
      brokerRoot,
      getGit: () => git,
      onRemoteStatusUpdated: chatId => {
        updatedChatIds.push(chatId)
      },
    })

    const acc = await scm.accountPut({
      provider: 'github',
      name: 'Mock GH',
      host: 'github.com',
      apiBaseUrl: ghServer.url,
      token: 'ghp_test_mgr_1234',
      proxyMode: 'direct',
    })
    await scm.projectPut(repoDir, {
      remoteName: 'origin',
      accountId: acc.accountId,
      defaultBranch: 'main',
      worktreeInclude: ['.env.local'],
      setupCommand: 'echo setup',
      ciMonitorEnabled: true,
    })
    expect(await scm.getProjectTaskDefaults(repoDir)).toEqual({
      copyPatterns: ['.env.local'],
      setupCommand: 'echo setup',
    })

    await writeChatMeta(brokerRoot, {
      chatId: 'taskchat1234',
      engine: 'codex',
      cwd: repoDir,
      mode: 'agent',
      kind: 'task',
      projectPath: repoDir,
      worktree: {
        path: repoDir,
        branch: 'feat/pr-ui',
        baseBranch: 'main',
        managed: true,
      },
      createdAt: '2026-11-25T00:00:00.000Z',
      updatedAt: '2026-11-25T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    const res = await scm.prCreate({
      chatId: 'taskchat1234',
      title: 'Implement PR',
    })
    expect(res.pr.number).toBe(88)
    expect(res.remoteStatus.pr?.number).toBe(88)
    expect(updatedChatIds).toEqual(['taskchat1234'])
    expect((await readTaskRemoteStatus(brokerRoot, 'taskchat1234'))?.pr?.number).toBe(88)

    // 验证 router 在未协商 scm.v1 时拒绝 scm.* 并剥离 ChatSummary.remoteStatus
    const chatSink: ChatManagerSink = {
      sendEvent: () => true,
      sendTaskSetupProgress: () => true,
    }
    const chatManager = createChatManager({
      root: brokerRoot,
      home: brokerRoot,
      runtimeProvider: {
        resolve: async () => ({
          unavailable: { reason: 'not-installed', message: 'mock' },
        }),
      },
      launcher: {
        ensure: async () => undefined,
        stop: async () => undefined,
        isAlive: async () => false,
      },
      sink: chatSink,
    })

    const baseCtx: BrokerDispatchContext = {
      home: brokerRoot,
      logger: silentLogger,
      negotiated: ['chat.v2', 'chat.v3', 'tasks.v1'],
      chatCapable: true,
      exec: {} as BrokerDispatchContext['exec'],
      tmux: {} as BrokerDispatchContext['tmux'],
      terminal: {} as BrokerDispatchContext['terminal'],
      fs: {} as BrokerDispatchContext['fs'],
      git,
      updater: null,
      chat: chatManager,
      scm,
      systemEngines: null,
      requireEngines: () => {
        throw new Error('unused')
      },
      requireAgentConfig: () => {
        throw new Error('unused')
      },
      resolveCwd: p => p,
      applyConfigUpdate: () => undefined,
      sendEvent: () => undefined,
    }

    const noScmCtx: BrokerDispatchContext = {
      ...baseCtx,
      scm: null,
    }
    await expect(
      dispatchBrokerRequest({ t: 'req', id: 'r1', op: 'scm.accountList', body: {} }, noScmCtx),
    ).rejects.toBeInstanceOf(BrokerRequestError)

    const newCtx: BrokerDispatchContext = {
      ...baseCtx,
      negotiated: [...BROKER_FEATURES],
    }
    const newList = (await dispatchBrokerRequest(
      { t: 'req', id: 'r3', op: 'chat.list', body: { clientProto: 3 } },
      newCtx,
    )) as { chats: Array<{ chatId: string; remoteStatus?: { pr?: { number: number } } }> }
    expect(newList.chats[0]?.remoteStatus?.pr?.number).toBe(88)
  })

  it('GitLab 带 +08:00 时区偏移的 updated_at/merged_at 规范化为 UTC Z，能通过协议校验与磁盘恢复并识别已合并', async () => {
    const glToken = 'glpat_tz_offset_test'
    let mrQueryUrl = ''
    const glServer = await startServer((req, res) => {
      if (req.url?.startsWith('/projects/team%2Fapp/merge_requests?')) {
        mrQueryUrl = req.url
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify([
            {
              iid: 7,
              title: 'feat(async-checks): IVRider monitor',
              web_url: 'https://gitlab.example.com/team/app/-/merge_requests/7',
              state: 'merged',
              draft: false,
              sha: '166d290abcdef1234567890',
              updated_at: '2026-11-26T13:12:05.456+08:00',
              merged_at: '2026-11-26T13:12:00.123+08:00',
            },
          ]),
        )
        return
      }
      if (req.url?.startsWith('/projects/team%2Fapp/pipelines?')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify([]))
        return
      }
      res.writeHead(404).end()
    })
    cleanupClosers.push(glServer.close)

    const gitlab = createGitLabAdapter()
    const glAccount = {
      accountId: 'scm_gl_tz',
      provider: 'gitlab' as const,
      name: 'Self-hosted GL',
      host: 'gitlab.example.com',
      apiBaseUrl: glServer.url,
      tokenSet: true,
      proxyMode: 'direct' as const,
      updatedAt: '2026-11-26T00:00:00.000Z',
    }

    const status = await gitlab.fetchBranchRemoteStatus({
      account: glAccount,
      token: glToken,
      ownerRepo: 'team/app',
      branch: 'task/49d0fcd9',
      baseBranch: 'main',
    })
    expect(mrQueryUrl).toContain('state=all')
    expect(status.mergedIntoBase).toBe(true)
    expect(status.pr?.state).toBe('merged')
    expect(status.pr?.updatedAt).toBe('2026-11-26T05:12:05.456Z')
    expect(status.pr?.mergedAt).toBe('2026-11-26T05:12:00.123Z')
    expect(taskRemoteStatusSchema.safeParse(status).success).toBe(true)
    expect(
      parseBrokerFrame(
        JSON.stringify({
          t: 'evt',
          op: 'task.remoteStatus',
          body: { chatId: 'taskchat1234', status },
        }),
      ).ok,
    ).toBe(true)

    // 兼容历史已落盘的带 +08:00 时间戳的 remote-status.json
    const brokerRoot = await mkdtemp(join(tmpdir(), 'starhive-legacy-remote-'))
    cleanupDirs.push(brokerRoot)
    const chatDir = join(brokerRoot, 'state', 'chats', 'tasklegacy01')
    await mkdir(chatDir, { recursive: true })
    await writeFile(
      join(chatDir, 'remote-status.json'),
      JSON.stringify({
        ...status,
        pr: {
          ...status.pr!,
          updatedAt: '2026-11-26T13:12:05.456+08:00',
          mergedAt: '2026-11-26T13:12:00.123+08:00',
        },
      }),
      'utf8',
    )
    const recovered = await readTaskRemoteStatus(brokerRoot, 'tasklegacy01')
    expect(recovered).not.toBeNull()
    expect(recovered?.mergedIntoBase).toBe(true)
    expect(recovered?.pr?.state).toBe('merged')
    expect(recovered?.pr?.mergedAt).toBe('2026-11-26T05:12:00.123Z')
    expect(recovered?.pr?.updatedAt).toBe('2026-11-26T05:12:05.456Z')
  })

  it('GitHub/GitLab updatePr 与 ScmManager.prUpdate 支持标题/正文更新、远端回查与参数校验', async () => {
    const ghRequests: Array<{ method?: string; url?: string; body: Record<string, unknown> }> = []
    let ghPolled = false
    const ghServer = await startServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const parsed = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {}
      if (req.method === 'PATCH' && req.url === '/repos/org/starhive-test/pulls/88') {
        ghRequests.push({ method: req.method, url: req.url, body: parsed })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            number: 88,
            title: typeof parsed.title === 'string' ? parsed.title : 'Old Title',
            html_url: 'https://github.com/org/starhive-test/pull/88',
            state: 'open',
            draft: false,
            head: { sha: 'sha-gh-88' },
            updated_at: '2026-12-08T06:00:00Z',
          }),
        )
        return
      }
      if (req.method === 'GET' && req.url?.startsWith('/repos/org/starhive-test/pulls?')) {
        ghPolled = true
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify([
            {
              number: 88,
              title: 'Polled Title',
              html_url: 'https://github.com/org/starhive-test/pull/88',
              state: 'open',
              draft: false,
              head: { sha: 'sha-gh-88' },
            },
          ]),
        )
        return
      }
      if (req.method === 'GET' && req.url === '/repos/org/starhive-test/pulls/88') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            number: 88,
            title: 'Polled Title',
            html_url: 'https://github.com/org/starhive-test/pull/88',
            state: 'open',
            draft: false,
            mergeable: true,
            head: { sha: 'sha-gh-88' },
          }),
        )
        return
      }
      if (req.url?.includes('/check-runs')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ check_runs: [] }))
        return
      }
      res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'Not Found' }))
    })
    cleanupClosers.push(ghServer.close)

    const glRequests: Array<{ method?: string; url?: string; body: Record<string, unknown> }> = []
    const glServer = await startServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const parsed = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {}
      if (req.method === 'PUT' && req.url === '/projects/team%2Fapp/merge_requests/12') {
        glRequests.push({ method: req.method, url: req.url, body: parsed })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            iid: 12,
            title: typeof parsed.title === 'string' ? parsed.title : 'GL Title',
            web_url: 'https://gitlab.example.com/team/app/-/merge_requests/12',
            state: 'opened',
            draft: false,
            sha: 'sha-gl-12',
            updated_at: '2026-12-08T14:00:00+08:00',
          }),
        )
        return
      }
      res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'Forbidden' }))
    })
    cleanupClosers.push(glServer.close)

    const gitlab = createGitLabAdapter()
    const glAccount = {
      accountId: 'acc-gl',
      provider: 'gitlab' as const,
      name: 'GL',
      host: 'gitlab.example.com',
      apiBaseUrl: glServer.url,
      tokenSet: true,
      proxyMode: 'direct' as const,
      updatedAt: '2026-12-08T00:00:00.000Z',
    }
    const glUpdated = await gitlab.updatePr({
      account: glAccount,
      token: 'glpat-secret',
      ownerRepo: 'team/app',
      prNumber: 12,
      title: 'fix: update mr title',
      body: '## 变更\n- 更新描述',
    })
    expect(glUpdated.pr.number).toBe(12)
    expect(glUpdated.pr.title).toBe('fix: update mr title')
    expect(glRequests).toEqual([
      {
        method: 'PUT',
        url: '/projects/team%2Fapp/merge_requests/12',
        body: { title: 'fix: update mr title', description: '## 变更\n- 更新描述' },
      },
    ])
    await expect(
      gitlab.updatePr({
        account: glAccount,
        token: 'glpat-secret',
        ownerRepo: 'team/app',
        prNumber: 999,
        title: 'denied',
      }),
    ).rejects.toThrow(/鉴权或权限不足/)

    const brokerRoot = await mkdtemp(join(tmpdir(), 'starhive-scm-update-'))
    const repoDir = join(brokerRoot, 'repo')
    cleanupDirs.push(brokerRoot)
    await mkdir(repoDir, { recursive: true })
    await gitCmd(repoDir, ['init', '--initial-branch=main'])
    await gitCmd(repoDir, ['config', 'user.name', 'Test'])
    await gitCmd(repoDir, ['config', 'user.email', 'test@example.com'])
    await gitCmd(repoDir, ['remote', 'add', 'origin', 'git@github.com:org/starhive-test.git'])
    await writeFile(join(repoDir, 'a.txt'), 'a\n')
    await gitCmd(repoDir, ['add', '.'])
    await gitCmd(repoDir, ['commit', '-m', 'init'])
    await gitCmd(repoDir, ['checkout', '-b', 'feat/update-pr'])

    const git = createGitManager({ home: brokerRoot })
    const callbacks: string[] = []
    const scm = createScmManager({
      brokerRoot,
      getGit: () => git,
      onRemoteStatusUpdated: chatId => {
        callbacks.push(chatId)
      },
    })
    const acc = await scm.accountPut({
      provider: 'github',
      name: 'Mock GH',
      host: 'github.com',
      apiBaseUrl: ghServer.url,
      token: 'ghp_test_update_1234',
      proxyMode: 'direct',
    })
    await scm.projectPut(repoDir, {
      remoteName: 'origin',
      accountId: acc.accountId,
      defaultBranch: 'main',
      ciMonitorEnabled: true,
    })
    await writeChatMeta(brokerRoot, {
      chatId: 'taskupdate01',
      engine: 'codex',
      cwd: repoDir,
      mode: 'agent',
      kind: 'task',
      projectPath: repoDir,
      worktree: { path: repoDir, branch: 'feat/update-pr', baseBranch: 'main', managed: true },
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    await expect(scm.prUpdate({ chatId: 'taskupdate01' })).rejects.toThrow(/至少需要提供 title 或 body/)
    await expect(scm.prUpdate({ chatId: 'taskupdate01', title: '   ' })).rejects.toThrow(/PR 标题不能为空/)

    // 未缓存 remote-status.json 时，自动回查远端 PR 后再 PATCH
    const updated = await scm.prUpdate({
      chatId: 'taskupdate01',
      title: 'feat: refined PR title',
      body: '## Summary\n- updated via manager',
    })
    expect(ghPolled).toBe(true)
    expect(updated.pr.number).toBe(88)
    expect(updated.pr.title).toBe('feat: refined PR title')
    expect(callbacks).toEqual(['taskupdate01'])
    expect((await readTaskRemoteStatus(brokerRoot, 'taskupdate01'))?.pr?.title).toBe('feat: refined PR title')
    expect(ghRequests).toEqual([
      {
        method: 'PATCH',
        url: '/repos/org/starhive-test/pulls/88',
        body: { title: 'feat: refined PR title', body: '## Summary\n- updated via manager' },
      },
    ])
  })

  it('auto-restores ciMonitorEnabled when a local-only project adds a GitHub remote, and distinguishes unbound remote in task runtime env', async () => {
    const brokerRoot = await mkdtemp(join(tmpdir(), 'starhive-scm-local2gh-'))
    const repoDir = join(brokerRoot, 'repo')
    cleanupDirs.push(brokerRoot)
    await mkdir(repoDir, { recursive: true })
    await gitCmd(repoDir, ['init', '-b', 'main'])
    await gitCmd(repoDir, ['config', 'user.email', 'test@example.com'])
    await gitCmd(repoDir, ['config', 'user.name', 'Test'])
    await writeFile(join(repoDir, 'README.md'), '# hello\n', 'utf8')
    await gitCmd(repoDir, ['add', 'README.md'])
    await gitCmd(repoDir, ['commit', '-m', 'init'])

    const git = createGitManager({ home: brokerRoot })
    const scm = createScmManager({ brokerRoot, getGit: () => git })
    const resolvePatch = createTaskRuntimePatchResolver({ scm, taskBridge: null })

    // 1) 纯本地阶段曾保存过项目配置（模拟旧前端落盘 ciMonitorEnabled: false）
    await scm.projectPut(repoDir, {
      remoteName: 'origin',
      setupCommand: 'echo ok',
      ciMonitorEnabled: false,
    })

    const taskMeta = {
      chatId: 'task-l2g',
      engine: 'agy' as const,
      cwd: repoDir,
      mode: 'agent' as const,
      kind: 'task' as const,
      projectPath: repoDir,
      worktree: { path: repoDir, branch: 'task/demo', baseBranch: 'main', managed: true },
      workspace: { mode: 'worktree' as const, rootPath: repoDir, vcsKind: 'git-local' as const },
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    }

    const localPatch = await resolvePatch(taskMeta)
    expect(localPatch?.env).toMatchObject({
      STARHIVE_TASK_VCS: 'git-local',
      STARHIVE_TASK_DELIVERY_MODE: 'local-merge',
      STARHIVE_TASK_SCM_BOUND: '0',
      STARHIVE_TASK_DELIVERY_PROMPT: '0',
    })

    // 2) 运行期添加 GitHub remote（尚未绑定 SCM 账号）
    await gitCmd(repoDir, ['remote', 'add', 'origin', 'https://github.com/org/demo.git'])
    const projAfterRemote = await scm.projectGet(repoDir)
    expect(projAfterRemote.vcsKind).toBe('git-remote')
    expect(projAfterRemote.config.ciMonitorEnabled).toBe(true)

    const unboundPatch = await resolvePatch(taskMeta)
    expect(unboundPatch?.env).toMatchObject({
      STARHIVE_TASK_VCS: 'git-remote',
      STARHIVE_TASK_DELIVERY_MODE: 'pr',
      STARHIVE_TASK_SCM_BOUND: '0',
      STARHIVE_TASK_DELIVERY_PROMPT: '0',
    })
    const unboundPrompt = composeAgyInstructions(undefined, undefined, unboundPatch?.env)
    expect(unboundPrompt).toContain('尚未在 Starhive 绑定对应 SCM 账号')
    expect(unboundPrompt).not.toContain('纯本地 Git Worktree 会话')

    // 3) 绑定 GitHub 账号后自动切换为全局默认 autopilot PR 交付模式
    await scm.accountPut({
      provider: 'github',
      name: 'GH',
      host: 'github.com',
      token: 'ghp_demo_token',
      proxyMode: 'direct',
    })
    const boundPatch = await resolvePatch(taskMeta)
    expect(boundPatch?.env).toMatchObject({
      STARHIVE_TASK_VCS: 'git-remote',
      STARHIVE_TASK_DELIVERY_MODE: 'pr',
      STARHIVE_TASK_DELIVERY_POLICY_MODE: 'autopilot',
      STARHIVE_TASK_SCM_BOUND: '1',
      STARHIVE_TASK_DELIVERY_PROMPT: '0',
    })

    // 3.5) 节点级默认切为 prompt 后持久化在 <root>/state/ 并立即对未覆写项目生效
    await scm.nodeDeliveryPut({ mode: 'prompt' })
    expect(await scm.nodeDeliveryGet()).toEqual({ deliveryDefaults: { mode: 'prompt' } })
    const nodePromptPatch = await resolvePatch(taskMeta)
    expect(nodePromptPatch?.env).toMatchObject({
      STARHIVE_TASK_DELIVERY_POLICY_MODE: 'prompt',
      STARHIVE_TASK_DELIVERY_PROMPT: '1',
    })
    await scm.nodeDeliveryPut(undefined)
    expect(await scm.nodeDeliveryGet()).toEqual({})

    // 3.6) 读盘静默剥离已移除的旧 Blast Radius 字段（3 天滚动升级防崩）
    await writeFile(
      join(brokerRoot, 'state', 'scm-node-delivery.json'),
      JSON.stringify({
        deliveryDefaults: { mode: 'autopilot', maxAutoMergeFiles: 20, maxAutoMergeDiffLines: 1000 },
      }),
    )
    expect(await scm.nodeDeliveryGet()).toEqual({ deliveryDefaults: { mode: 'autopilot' } })
    await scm.nodeDeliveryPut(undefined)
    expect(await scm.nodeDeliveryGet()).toEqual({})

    // 4) 若用户在已有 remote 后显式关闭 ciMonitorEnabled，则尊重用户设置不再自动翻回 true
    await scm.projectPut(repoDir, {
      remoteName: 'origin',
      setupCommand: 'echo ok',
      ciMonitorEnabled: false,
    })
    const explicitDisabled = await scm.projectGet(repoDir)
    expect(explicitDisabled.config.ciMonitorEnabled).toBe(false)
  })

  it('GitHub & GitLab 适配器提取 mergeCommitSha（GitLab 兜底 squash_commit_sha）', async () => {
    const ghAdapter = createGitHubAdapter(async req => {
      if (req.url.includes('/pulls?')) {
        return {
          status: 200,
          headers: {},
          text: '',
          json: [
            {
              number: 42,
              title: 'feat: wave 1',
              html_url: 'https://github.com/org/repo/pull/42',
              state: 'closed',
              draft: false,
              merged_at: '2026-12-20T00:00:00Z',
              merge_commit_sha: 'deadbeef1234567890abcdef1234567890abcdef',
              head: { sha: '1111111111111111111111111111111111111111' },
            },
          ],
        }
      }
      return { status: 200, headers: {}, text: '', json: { check_runs: [] } }
    })
    const ghRes = await ghAdapter.fetchBranchRemoteStatus({
      account: {
        accountId: 'a1',
        provider: 'github',
        name: 'GH',
        host: 'github.com',
        apiBaseUrl: 'https://api.github.com',
        proxyMode: 'direct',
        tokenSet: true,
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      token: 'tok',
      ownerRepo: 'org/repo',
      branch: 'task/wave1',
      baseBranch: 'main',
    })
    expect(ghRes.pr?.state).toBe('merged')
    expect(ghRes.pr?.mergeCommitSha).toBe('deadbeef1234567890abcdef1234567890abcdef')
    expect(taskRemoteStatusSchema.safeParse(ghRes).success).toBe(true)

    const glAdapter = createGitLabAdapter(async req => {
      if (req.url.includes('/merge_requests?')) {
        return {
          status: 200,
          headers: {},
          text: '',
          json: [
            {
              iid: 7,
              title: 'feat: wave 1',
              web_url: 'https://gitlab.example/org/repo/-/merge_requests/7',
              state: 'merged',
              draft: false,
              merged_at: '2026-12-20T00:00:00Z',
              squash_commit_sha: 'cafebabe1234567890abcdef1234567890abcdef',
              sha: '2222222222222222222222222222222222222222',
            },
          ],
        }
      }
      return { status: 200, headers: {}, text: '', json: [] }
    })
    const glRes = await glAdapter.fetchBranchRemoteStatus({
      account: {
        accountId: 'a2',
        provider: 'gitlab',
        name: 'GL',
        host: 'gitlab.example',
        apiBaseUrl: 'https://gitlab.example/api/v4',
        proxyMode: 'direct',
        tokenSet: true,
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      token: 'tok',
      ownerRepo: 'org/repo',
      branch: 'task/wave1',
      baseBranch: 'main',
    })
    expect(glRes.pr?.state).toBe('merged')
    expect(glRes.pr?.mergeCommitSha).toBe('cafebabe1234567890abcdef1234567890abcdef')
    expect(taskRemoteStatusSchema.safeParse(glRes).success).toBe(true)
  })

  it('never extracts mergeCommitSha on open PR/MR, backfills merged GitHub detail, and supports GitLab squash mergePr sha', async () => {
    const ghCalls: string[] = []
    const ghAdapter = createGitHubAdapter(async req => {
      ghCalls.push(req.url)
      if (req.url.includes('/pulls?')) {
        return {
          status: 200,
          headers: {},
          text: '',
          json: [
            {
              number: 51,
              title: 'open pr with speculative merge_commit_sha',
              html_url: 'https://github.com/org/repo/pull/51',
              state: 'open',
              draft: false,
              mergeable: true,
              merge_commit_sha: '0000000000000000000000000000000000000001',
              head: { sha: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111' },
            },
          ],
        }
      }
      return { status: 200, headers: {}, text: '', json: { check_runs: [] } }
    })
    const ghAccount = {
      accountId: 'a1',
      provider: 'github' as const,
      name: 'GH',
      host: 'github.com',
      apiBaseUrl: 'https://api.github.com',
      proxyMode: 'direct' as const,
      tokenSet: true,
      updatedAt: '2026-12-20T00:00:00.000Z',
    }
    const openGh = await ghAdapter.fetchBranchRemoteStatus({
      account: ghAccount,
      token: 'tok',
      ownerRepo: 'org/repo',
      branch: 'feat/open',
      baseBranch: 'main',
    })
    expect(openGh.pr?.state).toBe('open')
    expect(openGh.pr?.mergeCommitSha).toBeUndefined()

    // merged 列表响应缺失 merge_commit_sha 时按需补查 /pulls/<number> detail 获取权威 SHA
    const ghDetailAdapter = createGitHubAdapter(async req => {
      if (req.url.includes('/pulls?')) {
        return {
          status: 200,
          headers: {},
          text: '',
          json: [
            {
              number: 52,
              title: 'merged pr missing sha in list',
              html_url: 'https://github.com/org/repo/pull/52',
              state: 'closed',
              draft: false,
              merged_at: '2026-12-20T01:00:00Z',
              head: { sha: 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222' },
            },
          ],
        }
      }
      if (req.url.endsWith('/pulls/52')) {
        return {
          status: 200,
          headers: {},
          text: '',
          json: {
            number: 52,
            title: 'merged pr missing sha in list',
            html_url: 'https://github.com/org/repo/pull/52',
            state: 'closed',
            draft: false,
            merged_at: '2026-12-20T01:00:00Z',
            merge_commit_sha: 'cccc3333cccc3333cccc3333cccc3333cccc3333',
            head: { sha: 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222' },
          },
        }
      }
      return { status: 200, headers: {}, text: '', json: { check_runs: [] } }
    })
    const mergedGh = await ghDetailAdapter.fetchBranchRemoteStatus({
      account: ghAccount,
      token: 'tok',
      ownerRepo: 'org/repo',
      branch: 'feat/merged',
      baseBranch: 'main',
    })
    expect(mergedGh.pr?.state).toBe('merged')
    expect(mergedGh.pr?.mergeCommitSha).toBe('cccc3333cccc3333cccc3333cccc3333cccc3333')

    // GitLab opened MR 不提取 merge_commit_sha，mergePr 支持 squash_commit_sha
    const glAccount = {
      accountId: 'a2',
      provider: 'gitlab' as const,
      name: 'GL',
      host: 'gitlab.example',
      apiBaseUrl: 'https://gitlab.example/api/v4',
      proxyMode: 'direct' as const,
      tokenSet: true,
      updatedAt: '2026-12-20T00:00:00.000Z',
    }
    const glAdapter = createGitLabAdapter(async req => {
      if (req.url.includes('/merge_requests?')) {
        return {
          status: 200,
          headers: {},
          text: '',
          json: [
            {
              iid: 8,
              title: 'open mr',
              web_url: 'https://gitlab.example/org/repo/-/merge_requests/8',
              state: 'opened',
              draft: false,
              merge_commit_sha: 'dddd4444dddd4444dddd4444dddd4444dddd4444',
              sha: 'eeee5555eeee5555eeee5555eeee5555eeee5555',
            },
          ],
        }
      }
      if (req.method === 'PUT' && req.url.endsWith('/merge_requests/8/merge')) {
        return {
          status: 200,
          headers: {},
          text: '',
          json: {
            state: 'merged',
            merge_commit_sha: null,
            squash_commit_sha: 'ffff6666ffff6666ffff6666ffff6666ffff6666',
          },
        }
      }
      return { status: 200, headers: {}, text: '', json: [] }
    })
    const openGl = await glAdapter.fetchBranchRemoteStatus({
      account: glAccount,
      token: 'tok',
      ownerRepo: 'org/repo',
      branch: 'feat/open-gl',
      baseBranch: 'main',
    })
    expect(openGl.pr?.state).toBe('open')
    expect(openGl.pr?.mergeCommitSha).toBeUndefined()
    const mergeRes = await glAdapter.mergePr({
      account: glAccount,
      token: 'tok',
      ownerRepo: 'org/repo',
      prNumber: 8,
      mergeMethod: 'squash',
    })
    expect(mergeRes).toEqual({
      merged: true,
      sha: 'ffff6666ffff6666ffff6666ffff6666ffff6666',
    })
  })
})
