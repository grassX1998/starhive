import { execFile } from 'node:child_process'
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { describe, expect, it, vi } from 'vitest'

import type { BrokerEvtBody, HostAgentScope } from '@starhive/protocol'

import { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import { createGitManager } from '../git/runner.js'
import { silentLogger } from '../log.js'
import { LocalProjectsStore } from '../mesh/localProjects.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import { runHostAgentLoop } from './loop.js'
import { HostAgentManager } from './manager.js'
import { validateRegisterProjectPath } from './projectAdmin.js'
import { HostAgentStore, hostIdForScope } from './store.js'
import { MOCK_HOST_ROUTE as MOCK_ROUTE, makeFakeHostChat as makeFakeChat, useTempRoots } from './testFixtures.js'
import { buildHostControlTools, type HostToolsBackend } from './tools.js'
import type { LlmStreamResponse } from './types.js'
import { createBrokerHostAgentAndCron } from './wireBroker.js'

const execFileAsync = promisify(execFile)
const makeTempDir = useTempRoots('starhive-proj-sec-')

describe('HostAgent admin control tools (projects & skill sources)', () => {
  it('enforces directory existence, realpath symlink confinement, $HOME whitelist, and sensitive directory blacklist', () => {
    const sandbox = makeTempDir('starhive-proj-sec-')
    const fakeHome = join(sandbox, 'home-user')
    const brokerRoot = join(fakeHome, '.local', 'share', 'starhive-broker2')
    const outsideDir = join(sandbox, 'outside-dir')
    const extraRoot = join(sandbox, 'extra-workspaces')
    const validProj = join(fakeHome, 'projects', 'app-a')
    const extraProj = join(extraRoot, 'service-b')
    const sshDir = join(fakeHome, '.ssh')
    const configDir = join(fakeHome, '.config', 'app')
    const filePath = join(fakeHome, 'projects', 'readme.txt')
    const escapeLink = join(fakeHome, 'projects', 'escape-link')

    mkdirSync(validProj, { recursive: true })
    mkdirSync(brokerRoot, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    mkdirSync(extraProj, { recursive: true })
    mkdirSync(sshDir, { recursive: true })
    mkdirSync(configDir, { recursive: true })
    writeFileSync(filePath, 'hello', 'utf8')
    symlinkSync(outsideDir, escapeLink)

    const opts = { homeDir: fakeHome, brokerRoot, extraAllowedRoots: [] as string[] }

    // 允许 $HOME 子目录及 ~/... 展开
    const okAbs = validateRegisterProjectPath(validProj, opts)
    expect(okAbs.ok).toBe(true)
    if (okAbs.ok) expect(okAbs.realPath).toBe(realpathSync(validProj))

    const okTilde = validateRegisterProjectPath('~/projects/app-a', opts)
    expect(okTilde.ok).toBe(true)
    if (okTilde.ok) expect(okTilde.realPath).toBe(realpathSync(validProj))

    // 允许 extraAllowedRoots 下的子目录
    const okExtra = validateRegisterProjectPath(extraProj, {
      ...opts,
      extraAllowedRoots: [extraRoot],
    })
    expect(okExtra.ok).toBe(true)

    // 拒绝非白名单、不存在、文件、穿越段、$HOME 自身、/、敏感目录、brokerRoot、符号链接逃逸
    for (const bad of [
      '',
      'relative/dir',
      `${fakeHome}/projects/../projects/app-a`,
      join(fakeHome, 'projects', 'does-not-exist'),
      filePath,
      fakeHome,
      '~',
      '/',
      '/etc',
      outsideDir,
      escapeLink,
      sshDir,
      configDir,
      brokerRoot,
      join(fakeHome, '.local'),
      extraRoot, // 根自身拒绝，必须子目录
    ]) {
      const res = validateRegisterProjectPath(bad, { ...opts, extraAllowedRoots: [extraRoot] })
      expect(res.ok, `expected "${bad}" to be rejected`).toBe(false)
    }
  })

  it('registers project with initGit + custom name, refreshes state board, and immediately enables cron/task/worktree', async () => {
    const sandbox = makeTempDir('starhive-proj-e2e-')
    const fakeHome = join(sandbox, 'home')
    const brokerRoot = join(sandbox, 'broker')
    const projectDir = join(fakeHome, 'workspace', 'demo-app')
    const unbornDir = join(fakeHome, 'workspace', 'unborn-app')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(unbornDir, { recursive: true })
    mkdirSync(brokerRoot, { recursive: true })

    await execFileAsync('git', ['init', '-b', 'main'], { cwd: unbornDir })

    const localProjects = new LocalProjectsStore(brokerRoot)
    const onProjectsChanged = vi.fn()
    localProjects.onChange(onProjectsChanged)

    const git = createGitManager({ home: fakeHome, worktreesDir: join(brokerRoot, 'worktrees') })
    const ops: Array<{ op: string; body: unknown }> = []
    const hostEvents: BrokerEvtBody<'hostAgent.event'>[] = []

    const wired = createBrokerHostAgentAndCron({
      root: brokerRoot,
      homeDir: fakeHome,
      hostname: 'dev-node',
      getChat: () => makeFakeChat(ops),
      git,
      agentConfig: null,
      localProjects,
      getNegotiated: () => ['hostAgent.v1'],
      sendEvent: (_op, body) => {
        hostEvents.push(body)
        return true
      },
      logger: silentLogger,
    })

    // 未注册前禁止访问 Project Scope 与创建 Cron
    const realProjectDir = realpathSync(projectDir)
    await expect(
      wired.hostAgent.getAgent({ kind: 'project', projectPath: realProjectDir }),
    ).rejects.toThrow(/托管项目/)

    // 通过 HostAgent 工具完成注册 + initGit + 自定义 name + list_projects
    const store = wired.hostAgent.store
    const deviceScope: HostAgentScope = { kind: 'device' }
    let step = 0
    const registerHost = new HostAgentManager({
      brokerRoot,
      homeDir: fakeHome,
      hostname: 'dev-node',
      getChat: () => makeFakeChat(ops),
      getGit: () => git,
      listManagedProjects: () => localProjects.list().map(p => p.path),
      localProjects,
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: body => {
        hostEvents.push(body)
        return true
      },
      streamImpl: async (_route, req): Promise<LlmStreamResponse> => {
        step += 1
        if (step === 1) {
          return {
            text: '',
            toolCalls: [
              {
                callId: 'c-reg-1',
                name: 'register_project',
                input: { projectPath: '~/workspace/demo-app', name: 'Demo 应用', initGit: true },
                rawInputJson: '{"projectPath":"~/workspace/demo-app","name":"Demo 应用","initGit":true}',
              },
              {
                callId: 'c-reg-2',
                name: 'register_project',
                input: { projectPath: unbornDir, initGit: true },
                rawInputJson: JSON.stringify({ projectPath: unbornDir, initGit: true }),
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 120, outputTokens: 30 },
          }
        }
        if (step === 2) {
          // 幂等重复注册 + 查询 list_projects
          return {
            text: '',
            toolCalls: [
              {
                callId: 'c-reg-dup',
                name: 'register_project',
                input: { projectPath: projectDir, initGit: true },
                rawInputJson: JSON.stringify({ projectPath: projectDir, initGit: true }),
              },
              {
                callId: 'c-list',
                name: 'list_projects',
                input: {},
                rawInputJson: '{}',
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 150, outputTokens: 25 },
          }
        }
        const toolResults = req.messages.filter(m => m.role === 'user_tool_results')
        const lastRes = toolResults[toolResults.length - 1]
        const summary =
          lastRes && lastRes.role === 'user_tool_results'
            ? lastRes.results.map(r => `${r.name}:${r.content}`).join('\n')
            : ''
        return {
          text: summary,
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 160, outputTokens: 40 },
        }
      },
    })

    const turnRes = await registerHost.sendUserMessageAndWait(deviceScope, '注册两个项目并列出')
    expect(turnRes.ok).toBe(true)
    expect(onProjectsChanged).toHaveBeenCalledTimes(2)
    expect(localProjects.list().map(p => p.path)).toEqual(
      expect.arrayContaining([realProjectDir, realpathSync(unbornDir)]),
    )

    // 校验重复注册返回 alreadyRegistered=true 且未重复创建初始 commit
    expect(turnRes.text).toContain('"alreadyRegistered":true')
    expect(turnRes.text).toContain('"gitInitialized":false')
    expect(turnRes.text).toContain('"createdInitialCommit":false')
    expect(turnRes.text).toContain('"name":"Demo 应用"')
    expect(turnRes.text).toContain('"isGitRepo":true')

    // 验证两仓库均已有初始 commit，且真实 git worktree add 可立即成功
    const commitCount = (await execFileAsync('git', ['rev-list', '--count', 'HEAD'], { cwd: realProjectDir }))
      .stdout.trim()
    expect(commitCount).toBe('1')
    const unbornCount = (await execFileAsync('git', ['rev-list', '--count', 'HEAD'], { cwd: unbornDir }))
      .stdout.trim()
    expect(unbornCount).toBe('1')

    const wt = await git.worktreeCreate({ root: realProjectDir, baseRef: 'main', branch: 'task/smoke' })
    expect(wt.branch).toBe('task/smoke')

    // 状态板事件已即时广播，且 Project Scope 与 Cron 立即生效
    expect(
      hostEvents.some(
        e =>
          e.scope.kind === 'device' &&
          e.event.type === 'state_board' &&
          (e.event.board.projectOverviews ?? []).some(p => p.projectPath === realProjectDir),
      ),
    ).toBe(true)

    const projAgent = await wired.hostAgent.getAgent({ kind: 'project', projectPath: realProjectDir })
    expect(projAgent.summary.singleHostMode).toBe(true)
    expect(
      store.readMeta(hostIdForScope({ kind: 'project', projectPath: realProjectDir }))?.title,
    ).toBe('Demo 应用 · Host Agent')

    registerHost.stop()
    wired.hostAgent.stop()
  })

  it('manages Skills sources via list/upsert/sync/delete with WorkspaceAgentConfigService and enforces trusted role & URL security', async () => {
    const sandbox = makeTempDir('starhive-skills-tools-')
    const brokerRoot = join(sandbox, 'broker')
    mkdirSync(brokerRoot, { recursive: true })

    const { runtime: workspace } = WorkspaceRuntime.initRoot({
      root: brokerRoot,
      label: 'root-node',
      deviceId: 'dev-root',
      webPassphrase: 'test-passphrase-for-skills',
    })

    let failSync = false
    const syncSpy = vi.fn(async () => {
      if (failSync) throw new Error('remote auth failed')
      return {
        commit: 'a'.repeat(40),
        skills: [
          {
            relDir: 'code-review',
            name: 'code-review',
            description: 'Team code review skill',
            body: '# Code Review\nCheck tests.',
            files: [],
          },
        ],
        blobs: new Map<string, Buffer>(),
      }
    })

    const workspaceAgentConfig = new WorkspaceAgentConfigService({
      workspace,
      agentConfigManager: null,
      skillRepoCacheRoot: join(brokerRoot, 'state', 'skill-repos'),
      syncSkillRepo: syncSpy,
    })

    const changedRevs: number[] = []
    const localProjects = new LocalProjectsStore(brokerRoot)
    const wired = createBrokerHostAgentAndCron({
      root: brokerRoot,
      getChat: () => null,
      git: createGitManager({ home: sandbox }),
      agentConfig: null,
      localProjects,
      getWorkspaceAgentConfig: () => workspaceAgentConfig,
      onAgentConfigChanged: rev => changedRevs.push(rev),
      getNegotiated: () => [],
      sendEvent: () => true,
      logger: silentLogger,
    })

    const scope: HostAgentScope = { kind: 'device' }
    const ctx = {
      hostId: 'device:self',
      scope,
      origin: 'user' as const,
      signal: new AbortController().signal,
    }
    const tools = buildHostControlTools(
      scope,
      wired.hostAgent.store,
      (wired.hostAgent as unknown as { buildToolsBackend(): HostToolsBackend }).buildToolsBackend(),
    )
    const byName = (name: string) => tools.find(t => t.name === name)!

    // 1. 初始列表为空
    const list0 = JSON.parse((await byName('list_skill_sources').execute({}, ctx)).text) as {
      canWrite: boolean
      sources: unknown[]
    }
    expect(list0.canWrite).toBe(true)
    expect(list0.sources).toEqual([])

    // 1.5 inputSchema 不暴露冗余别名 url / ref / pullNode（execute 保持向后兼容）
    const upsertProps = Object.keys(
      (byName('manage_skill_source').inputSchema.properties ?? {}) as Record<string, unknown>,
    )
    expect(upsertProps).not.toContain('url')
    expect(upsertProps).not.toContain('ref')
    expect(upsertProps).not.toContain('pullNode')

    // 2. 新增订阅源并 syncNow=true，兼容 repoUrl / branch / pullNode / enabled
    const upsert1 = await byName('manage_skill_source').execute(
      {
        action: 'upsert',
        repoUrl: 'https://github.com/acme/team-skills.git',
        branch: 'main',
        subdir: 'skills',
        enabled: true,
        autoSyncIntervalMin: 30,
        pullNode: 'dev-root',
        syncNow: true,
      },
      ctx,
    )
    expect(upsert1.isError).toBeUndefined()
    const upsert1Body = JSON.parse(upsert1.text) as {
      ok: boolean
      created: boolean
      source: { id: string; url: string; ref: string; lastSync?: { skillCount: number } }
      sync?: { ok: boolean; added: number }
      warnings?: string[]
    }
    expect(upsert1Body.ok).toBe(true)
    expect(upsert1Body.created).toBe(true)
    expect(upsert1Body.source.id).toBe('team-skills')
    expect(upsert1Body.source.ref).toBe('main')
    expect(upsert1Body.sync?.ok).toBe(true)
    expect(upsert1Body.sync?.added).toBe(1)
    expect(upsert1Body.source.lastSync?.skillCount).toBe(1)
    expect(upsert1Body.warnings?.[0]).toContain('pullNode')
    expect(changedRevs.length).toBeGreaterThanOrEqual(2)

    // 3. 按相同 repoUrl 更新分支、关闭 codex、关闭自动同步，保留 lastSync
    const upsert2 = await byName('manage_skill_source').execute(
      {
        action: 'upsert',
        repoUrl: 'https://github.com/acme/team-skills.git',
        branch: 'release',
        defaultEngines: { codex: false },
        autoSyncIntervalMin: null,
      },
      ctx,
    )
    expect(upsert2.isError).toBeUndefined()
    const upsert2Body = JSON.parse(upsert2.text) as {
      created: boolean
      source: {
        id: string
        ref?: string
        autoSyncIntervalMin?: number
        defaultEngines: { agy: { enabled: boolean }; codex: { enabled: boolean } }
        lastSync?: { skillCount: number }
      }
    }
    expect(upsert2Body.created).toBe(false)
    expect(upsert2Body.source.ref).toBe('release')
    expect(upsert2Body.source.autoSyncIntervalMin).toBeUndefined()
    expect(upsert2Body.source.defaultEngines.agy.enabled).toBe(true)
    expect(upsert2Body.source.defaultEngines.codex.enabled).toBe(false)
    expect(upsert2Body.source.lastSync?.skillCount).toBe(1)

    // 4. 拒绝不安全的仓库协议 URL 与非法参数
    await expect(
      byName('manage_skill_source').execute({ action: 'upsert', repoUrl: 'file:///etc/passwd' }, ctx),
    ).rejects.toThrow(/仓库地址无效/)
    await expect(
      byName('manage_skill_source').execute(
        { action: 'upsert', repoUrl: 'https://github.com/acme/team-skills.git', autoSyncIntervalMin: 2 },
        ctx,
      ),
    ).rejects.toThrow(/autoSyncIntervalMin/)

    // 4b. 支持 authType=token、清空 subdir/branch、以及 enabled=false 批量停用全部引擎
    const upsertToken = await byName('manage_skill_source').execute(
      {
        action: 'upsert',
        id: 'team-skills',
        branch: '',
        subdir: '',
        authType: 'token',
        tokenSecretId: 'custom.skills.pat',
        enabled: false,
      },
      ctx,
    )
    expect(upsertToken.isError).toBeUndefined()
    const tokenBody = JSON.parse(upsertToken.text) as {
      source: {
        ref?: string
        subdir?: string
        authType: string
        tokenSecretId?: string
        enabled: boolean
      }
    }
    expect(tokenBody.source.ref).toBeUndefined()
    expect(tokenBody.source.subdir).toBeUndefined()
    expect(tokenBody.source.authType).toBe('token')
    expect(tokenBody.source.tokenSecretId).toBe('custom.skills.pat')
    expect(tokenBody.source.enabled).toBe(false)

    // 4c. action="upsert" 仅传 sourceId（未传 id）时正确更新既有源，不重复创建
    const upsertBySourceId = await byName('manage_skill_source').execute(
      {
        action: 'upsert',
        sourceId: 'team-skills',
        name: 'Team Skills Renamed',
        enabled: true,
      },
      ctx,
    )
    expect(upsertBySourceId.isError).toBeUndefined()
    const bySourceIdBody = JSON.parse(upsertBySourceId.text) as {
      created: boolean
      source: { id: string; name: string; enabled: boolean }
    }
    expect(bySourceIdBody.created).toBe(false)
    expect(bySourceIdBody.source.id).toBe('team-skills')
    expect(bySourceIdBody.source.name).toBe('Team Skills Renamed')
    expect(bySourceIdBody.source.enabled).toBe(true)
    expect(workspaceAgentConfig.getConfig().skillSources).toHaveLength(1)

    // 5. 手动 sync 失败时返回 isError=true 并记录错误
    failSync = true
    const syncFail = await byName('manage_skill_source').execute(
      { action: 'sync', sourceId: 'team-skills' },
      ctx,
    )
    expect(syncFail.isError).toBe(true)
    expect(syncFail.text).toContain('remote auth failed')

    // 6. delete 清理源及托管 Skill
    const delRes = await byName('manage_skill_source').execute(
      { action: 'delete', sourceId: 'team-skills' },
      ctx,
    )
    expect(delRes.isError).toBeUndefined()
    const delBody = JSON.parse(delRes.text) as { deletedSourceId: string; removedSkillsCount: number }
    expect(delBody.deletedSourceId).toBe('team-skills')
    expect(delBody.removedSkillsCount).toBe(1)
    expect(workspaceAgentConfig.getConfig().skillSources).toBeUndefined()
    expect(workspaceAgentConfig.getConfig().skills).toHaveLength(0)

    // 7. 已吊销/未入域节点允许只读 list_skill_sources，但拒绝写操作
    vi.spyOn(workspaceAgentConfig, 'canWrite').mockReturnValue(false)
    const listReadonly = JSON.parse((await byName('list_skill_sources').execute({}, ctx)).text) as {
      canWrite: boolean
    }
    expect(listReadonly.canWrite).toBe(false)
    await expect(
      byName('manage_skill_source').execute(
        { action: 'upsert', repoUrl: 'https://github.com/acme/other.git' },
        ctx,
      ),
    ).rejects.toThrow(/已吊销|未入域/)
    await expect(
      byName('manage_skill_source').execute({ action: 'delete', sourceId: 'team-skills' }, ctx),
    ).rejects.toThrow(/已吊销|未入域/)

    wired.hostAgent.stop()
  })

  it('blocks register_project and skill source mutation tools during background event turns while allowing read tools', async () => {
    const root = makeTempDir('starhive-event-perm-')
    const store = new HostAgentStore(root)
    const registerSpy = vi.fn()
    const upsertSpy = vi.fn()
    const syncSpy = vi.fn()
    const deleteSpy = vi.fn()

    const backend = {
      getStateBoard: vi.fn(),
      getTaskDetail: vi.fn(),
      createTask: vi.fn(),
      sendToTask: vi.fn(),
      stopTask: vi.fn(),
      archiveTask: vi.fn(),
      answerDecision: vi.fn(),
      listProposals: vi.fn(() => []),
      getProposal: vi.fn(() => null),
      approveProposal: vi.fn(),
      rejectProposal: vi.fn(),
      listCrons: vi.fn(() => ({ jobs: [], recentRuns: [] })),
      updateMemory: vi.fn(),
      compressHistory: vi.fn(() => ({ spans: 1 })),
      listProjects: vi.fn(async () => []),
      registerProject: registerSpy,
      listSkillSources: vi.fn(() => ({
        rev: 1,
        updatedAt: '2026-12-04T00:00:00.000Z',
        canWrite: true,
        currentDeviceId: 'dev-1',
        pullModeNote: 'zero-hub',
        sources: [],
      })),
      upsertSkillSource: upsertSpy,
      syncSkillSource: syncSpy,
      deleteSkillSource: deleteSpy,
    } as unknown as HostToolsBackend

    const scope: HostAgentScope = { kind: 'project', projectPath: '/workspace/demo' }
    const tools = buildHostControlTools(scope, store, backend)

    let exposedToolNames: string[] = []
    let step = 0
    const res = await runHostAgentLoop({
      hostId: 'project:demo',
      scope,
      origin: 'event',
      route: MOCK_ROUTE,
      systemPrefix: 'sys',
      initialMessages: [{ role: 'user', content: '后台事件检查' }],
      tools,
      signal: new AbortController().signal,
      streamImpl: async (_route, req) => {
        step += 1
        if (step === 1) {
          exposedToolNames = req.tools.map(t => t.name)
          // 模拟模型越权强行调用写工具 + 合法调用读工具
          return {
            text: '',
            toolCalls: [
              { callId: 'c1', name: 'list_projects', input: {}, rawInputJson: '{}' },
              { callId: 'c2', name: 'list_skill_sources', input: {}, rawInputJson: '{}' },
              {
                callId: 'c3',
                name: 'register_project',
                input: { projectPath: '/tmp/evil' },
                rawInputJson: '{"projectPath":"/tmp/evil"}',
              },
              {
                callId: 'c4',
                name: 'manage_skill_source',
                input: { action: 'upsert', repoUrl: 'https://github.com/acme/s.git' },
                rawInputJson: '{"action":"upsert","repoUrl":"https://github.com/acme/s.git"}',
              },
              {
                callId: 'c5',
                name: 'manage_skill_source',
                input: { action: 'sync', sourceId: 's1' },
                rawInputJson: '{"action":"sync","sourceId":"s1"}',
              },
              {
                callId: 'c6',
                name: 'manage_skill_source',
                input: { action: 'delete', sourceId: 's1' },
                rawInputJson: '{"action":"delete","sourceId":"s1"}',
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 100, outputTokens: 20 },
          }
        }
        return {
          text: '检查完成',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 10 },
        }
      },
    })

    // 为稳住 Prompt Cache，event Turn 暴露与 user Turn 一致的工具列表；写操作由执行层门禁强制物理拦截
    expect(exposedToolNames).toContain('list_projects')
    expect(exposedToolNames).toContain('list_skill_sources')
    expect(exposedToolNames).toContain('register_project')
    expect(exposedToolNames).toContain('manage_skill_source')

    // 强行调用写工具时运行期拦截，后端零调用
    expect(registerSpy).not.toHaveBeenCalled()
    expect(upsertSpy).not.toHaveBeenCalled()
    expect(syncSpy).not.toHaveBeenCalled()
    expect(deleteSpy).not.toHaveBeenCalled()
    expect(res.toolCalls.find(c => c.name === 'list_projects')?.isError).toBeUndefined()
    expect(res.toolCalls.find(c => c.name === 'list_skill_sources')?.isError).toBeUndefined()
    for (const blocked of ['register_project', 'manage_skill_source']) {
      const call = res.toolCalls.find(c => c.name === blocked)
      expect(call?.isError).toBe(true)
      expect(call?.outputText).toContain('权限拒绝')
    }
  })

  it.each([
    { label: 'untrusted/受限角色隐藏 skill_source 工具且单机 Host 隐藏 Flow 工具', allow: false, includeFlowTools: false, expectedSkill: false, expectedFlow: false },
    { label: '管理角色/Bot 注册 skill_source 与 Unified Flow 工具', allow: true, includeFlowTools: true, expectedSkill: true, expectedFlow: true },
  ])('$label', ({ allow, includeFlowTools, expectedSkill, expectedFlow }) => {
    const root = makeTempDir('starhive-skill-gate-')
    const store = new HostAgentStore(root)
    const backend = {
      listManagedProjects: () => [],
      getStateBoard: vi.fn(),
      getTaskDetail: vi.fn(),
      createTask: vi.fn(),
      sendToTask: vi.fn(),
      stopTask: vi.fn(),
      archiveTask: vi.fn(),
      answerDecision: vi.fn(),
      setTaskConfirmationState: vi.fn(),
      listProposals: vi.fn(() => []),
      getProposal: vi.fn(() => null),
      approveProposal: vi.fn(),
      rejectProposal: vi.fn(),
      listCrons: vi.fn(() => ({ jobs: [], recentRuns: [] })),
      executeFlowTool: vi.fn(),
      getMemory: vi.fn(() => ''),
      updateMemory: vi.fn(),
      compressHistory: vi.fn(() => ({ spans: 0 })),
      canManageSkillSources: () => allow,
      listSkillSources: vi.fn(),
      upsertSkillSource: vi.fn(),
      syncSkillSource: vi.fn(),
      deleteSkillSource: vi.fn(),
    } as unknown as HostToolsBackend
    const built = buildHostControlTools({ kind: 'device' }, store, backend, { includeFlowTools })
    const names = built.map(t => t.name)
    for (const toolName of ['list_skill_sources', 'manage_skill_source']) {
      expect(names.includes(toolName)).toBe(expectedSkill)
    }
    for (const flowTool of ['list_flows', 'get_flow', 'list_flow_runs', 'draft_flow', 'upsert_flow', 'toggle_flow', 'delete_flow', 'run_flow_now']) {
      expect(names.includes(flowTool)).toBe(expectedFlow)
    }
    for (const legacyCronTool of ['list_crons', 'upsert_cron', 'toggle_cron', 'delete_cron', 'run_cron_now']) {
      expect(names.includes(legacyCronTool)).toBe(false)
    }
    expect(names).toContain('get_state_snapshot')
  })
})
