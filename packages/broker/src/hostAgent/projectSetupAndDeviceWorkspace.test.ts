import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { writeChatMeta, type ChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { createGitManager } from '../git/runner.js'
import { silentLogger } from '../log.js'
import { LocalProjectsStore } from '../mesh/localProjects.js'
import { TaskConfirmationStore } from './confirmationStore.js'
import {
  deviceWorkspacePathFor,
  ensureDeviceWorkspace,
  waitForDeviceWorkspaceWarmup,
} from './deviceWorkspace.js'
import { HostAgentManager } from './manager.js'
import {
  registerManagedProject,
  resolveAllowedProjectRoots,
  validateRegisterProjectPath,
} from './projectAdmin.js'
import { HostAgentStore } from './store.js'
import { HostTaskBridge } from './taskBridge.js'
import { buildHostControlTools, type HostToolsBackend } from './tools.js'
import type { LlmStreamResponse } from './types.js'
import { createBrokerHostAgentAndCron } from './wireBroker.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await waitForDeviceWorkspaceWarmup(dir)
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

const MOCK_ROUTE: ResolvedHostLlmRoute = {
  providerId: 'magpie',
  providerName: 'magpie',
  model: 'group/main',
  protocol: 'anthropic-messages',
  endpointUrl: 'https://magpie.example/v1/messages',
  apiKey: 'sk-test-magpie',
}

function makeFakeChat(ops: Array<{ op: string; body: unknown }>): ChatManager {
  return {
    start: async () => undefined,
    stop: async () => undefined,
    onAgentConfigApplied: () => undefined,
    hasRunningChatInCheckout: async () => false,
    syncWorktreeBranch: async () => undefined,
    dispatch: async (op, body) => {
      ops.push({ op, body })
      if (op === 'task.create') {
        return {
          chatId: `task-${ops.length}`,
          worktree: { path: '/tmp/wt', branch: 'task/auto', baseBranch: 'main' },
        }
      }
      return { ok: true }
    },
  }
}

describe('HostAgent project creation, whitelist exposure & hidden device workspace', () => {
  it('validates missing paths securely against whitelist, symlink escapes, sensitive dirs, and brokerRoot', () => {
    const home = makeTempDir('starhive-home-')
    const brokerRoot = join(home, '.local', 'share', 'starhive-broker2')
    mkdirSync(brokerRoot, { recursive: true })
    const outside = makeTempDir('starhive-outside-')
    const escapeLink = join(home, 'escape-link')
    symlinkSync(outside, escapeLink)

    // Without allowMissing -> fails with actionable createDir=true hint
    const missingDenied = validateRegisterProjectPath('~/nas-config', {
      brokerRoot,
      homeDir: home,
    })
    expect(missingDenied.ok).toBe(false)
    if (!missingDenied.ok) expect(missingDenied.error).toContain('createDir=true')

    // With allowMissing=true -> allows clean subdir inside home
    const missingOk = validateRegisterProjectPath('~/nas-config', {
      brokerRoot,
      homeDir: home,
      allowMissing: true,
    })
    expect(missingOk.ok).toBe(true)
    if (missingOk.ok) {
      expect(missingOk.exists).toBe(false)
      expect(missingOk.realPath).toBe(join(realpathSync(home), 'nas-config'))
    }

    // Reject symlink escape even when allowMissing=true
    const symEscape = validateRegisterProjectPath(join(escapeLink, 'new-proj'), {
      brokerRoot,
      homeDir: home,
      allowMissing: true,
    })
    expect(symEscape.ok).toBe(false)

    // Reject path traversal, sensitive subdirs, outside home, and brokerRoot
    expect(
      validateRegisterProjectPath('~/../etc/evil', { brokerRoot, homeDir: home, allowMissing: true })
        .ok,
    ).toBe(false)
    expect(
      validateRegisterProjectPath('~/.ssh/new-proj', { brokerRoot, homeDir: home, allowMissing: true })
        .ok,
    ).toBe(false)
    expect(
      validateRegisterProjectPath(join(outside, 'new-proj'), {
        brokerRoot,
        homeDir: home,
        allowMissing: true,
      }).ok,
    ).toBe(false)
    expect(
      validateRegisterProjectPath(join(brokerRoot, 'state', 'device-workspace'), {
        brokerRoot,
        homeDir: home,
        allowMissing: true,
      }).ok,
    ).toBe(false)

    // resolveAllowedProjectRoots deduplicates and includes extra roots
    const extra = makeTempDir('starhive-extra-')
    const roots = resolveAllowedProjectRoots({ homeDir: home, extraAllowedRoots: [extra, home] })
    expect(roots).toEqual([realpathSync(home), realpathSync(extra)])
  })

  it('creates directory, non-destructive scaffold, git initial commit, and registers project', async () => {
    const home = makeTempDir('starhive-home-')
    const brokerRoot = makeTempDir('starhive-broker-')
    const projects = new LocalProjectsStore(brokerRoot)
    const store = new HostAgentStore(brokerRoot)
    const git = createGitManager({ worktreesDir: join(brokerRoot, 'worktrees') })

    const res = await registerManagedProject(
      {
        brokerRoot,
        homeDir: home,
        store,
        localProjects: projects,
        git,
        now: () => new Date('2026-12-08T10:00:00.000Z'),
      },
      {
        projectPath: '~/nas-ops',
        name: 'NAS Ops',
        createDir: true,
        scaffold: true,
        initGit: true,
        description: 'NAS 配置与部署管理',
      },
    )

    expect(res.ok).toBe(true)
    expect(res.project.createdDir).toBe(true)
    expect(res.project.createdFiles).toEqual(['README.md', '.gitignore'])
    expect(res.project.isGitRepo).toBe(true)
    expect(res.project.gitInitialized).toBe(true)
    expect(res.project.alreadyRegistered).toBe(false)
    expect(projects.list().map(p => p.path)).toEqual([res.project.path])

    const readme = readFileSync(join(res.project.path, 'README.md'), 'utf8')
    expect(readme).toContain('NAS Ops')
    expect(readme).toContain('NAS 配置与部署管理')
    const headSha = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: res.project.path,
      encoding: 'utf8',
    }).trim()
    expect(headSha.length).toBeGreaterThanOrEqual(7)

    // Existing file is never overwritten when scaffold=true
    const existingDir = join(home, 'keep-existing')
    mkdirSync(existingDir, { recursive: true })
    writeFileSync(join(existingDir, 'README.md'), '# Do Not Overwrite\n')
    const resExisting = await registerManagedProject(
      {
        brokerRoot,
        homeDir: home,
        store,
        localProjects: projects,
        git,
        now: () => new Date('2026-12-08T10:01:00.000Z'),
      },
      { projectPath: existingDir, scaffold: true, initGit: true },
    )
    expect(resExisting.project.createdDir).toBe(false)
    expect(resExisting.project.createdFiles).toEqual(['.gitignore'])
    expect(readFileSync(join(existingDir, 'README.md'), 'utf8')).toBe('# Do Not Overwrite\n')
  })

  it('initializes hidden device workspace idempotently without polluting LocalProjectsStore or projectOverviews', async () => {
    const brokerRoot = makeTempDir('starhive-broker-')
    const projects = new LocalProjectsStore(brokerRoot)
    const git = createGitManager({
      worktreesDir: join(brokerRoot, 'worktrees'),
      deniedRoots: [join(brokerRoot, 'state')],
      allowedRoots: [deviceWorkspacePathFor(brokerRoot)],
    })

    const ws = await ensureDeviceWorkspace(brokerRoot, git)
    expect(ws).toBe(deviceWorkspacePathFor(brokerRoot))
    expect(existsSync(join(ws, '.git'))).toBe(true)
    expect(existsSync(join(ws, 'README.md'))).toBe(true)
    expect(projects.list()).toHaveLength(0)

    // 验证受控 device-workspace 在生产 deniedRoots 约束下可完成 worktree 创建与强制清理
    const wt = await git.worktreeCreate({ root: ws, baseRef: 'HEAD', branch: 'task/dev-archive-check' })
    expect(existsSync(wt.path)).toBe(true)
    await git.worktreeRemove({ root: ws, path: wt.path, force: true })
    await git.branchDelete({ root: ws, branch: wt.branch, force: true })
    expect(existsSync(wt.path)).toBe(false)

    const nowIso = '2026-12-08T10:00:00.000Z'
    const meta: ChatMeta = {
      chatId: 'dev-task-1',
      engine: 'agy',
      cwd: ws,
      projectPath: ws,
      kind: 'task',
      title: '检查 NAS 磁盘与服务状态',
      createdAt: nowIso,
      updatedAt: nowIso,
      mode: 'default',
      baseSeq: 0,
      configRev: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    }
    await writeChatMeta(brokerRoot, meta)

    const bridge = new HostTaskBridge({
      brokerRoot,
      getChat: () => null,
      listManagedProjects: () => [],
      confirmations: new TaskConfirmationStore(brokerRoot),
      countEnabledCrons: () => 0,
    })

    const board = await bridge.buildStateBoard({ kind: 'device' })
    expect(board.projectOverviews).toEqual([])
    expect(board.activeTasks).toHaveLength(1)
    expect(board.activeTasks[0]?.chatId).toBe('dev-task-1')
  })

  it('exposes whitelist roots & hidden workspace on 0-project device and executes register_project + create_device_task end-to-end', async () => {
    const home = makeTempDir('starhive-home-')
    const brokerRoot = makeTempDir('starhive-broker-')
    const projects = new LocalProjectsStore(brokerRoot)
    const git = createGitManager({ worktreesDir: join(brokerRoot, 'worktrees') })
    const chatOps: Array<{ op: string; body: unknown }> = []
    const fakeChat = makeFakeChat(chatOps)

    const observedPrompts: string[] = []
    const observedSystemPrefixes: string[] = []
    let step = 0
    const manager = new HostAgentManager({
      brokerRoot,
      homeDir: home,
      getChat: () => fakeChat,
      getGit: () => git,
      listManagedProjects: () => projects.list().map(p => p.path),
      localProjects: projects,
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      logger: silentLogger,
      streamImpl: async (_route, req): Promise<LlmStreamResponse> => {
        observedSystemPrefixes.push(req.systemPrefix)
        const lastUser = req.messages.filter(m => m.role === 'user').slice(-1)[0]
        if (lastUser?.role === 'user') observedPrompts.push(lastUser.content)
        step += 1
        if (step === 1) {
          return {
            text: '',
            toolCalls: [
              {
                callId: 'c-reg',
                name: 'register_project',
                input: {
                  projectPath: '~/nas-deploy',
                  name: 'NAS Deploy',
                  createDir: true,
                  initGit: true,
                  scaffold: true,
                  description: 'NAS 配置与部署管理',
                },
                rawInputJson: '{}',
              },
              {
                callId: 'c-dev',
                name: 'create_device_task',
                input: {
                  title: '盘点当前 NAS 配置',
                  prompt: '只读巡检 systemd 服务与挂载点，输出结构化报告。',
                  engine: 'agy',
                },
                rawInputJson: '{}',
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
          }
        }
        return {
          text: '已新建并注册 ~/nas-deploy，同时派发了设备级巡检任务。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 },
        }
      },
    })

    const res = await manager.sendUserMessageAndWait(
      { kind: 'device' },
      '新建一个项目用来管理当前 nas 配置及相关部署，并盘点下本机状态',
    )
    manager.stop()

    expect(res.ok).toBe(true)
    const expectedHome = realpathSync(home)
    expect(observedSystemPrefixes[0]).toContain('### 设备工作区白名单')
    expect(observedSystemPrefixes[0]).toContain(expectedHome)
    expect(observedSystemPrefixes[0]).toContain('### 托管项目拓扑 (0)')
    expect(observedSystemPrefixes[0]).toContain('设备级隐藏系统工作区: 已就绪')
    expect(observedPrompts[0]).toContain('【状态基线】')

    const registeredPath = join(expectedHome, 'nas-deploy')
    expect(projects.list().map(p => p.path)).toEqual([registeredPath])
    expect(existsSync(join(registeredPath, '.git'))).toBe(true)
    expect(existsSync(join(registeredPath, 'README.md'))).toBe(true)

    const createOp = chatOps.find(o => o.op === 'task.create')
    expect(createOp).toBeDefined()
    expect((createOp?.body as { projectPath?: string }).projectPath).toBe(
      deviceWorkspacePathFor(brokerRoot),
    )

    // Verify wireBroker warmup initializes hidden workspace without polluting projects
    const wiredRoot = makeTempDir('starhive-wired-')
    const wiredProjects = new LocalProjectsStore(wiredRoot)
    const wired = createBrokerHostAgentAndCron({
      root: wiredRoot,
      homeDir: home,
      getChat: () => fakeChat,
      git,
      agentConfig: null,
      localProjects: wiredProjects,
      getNegotiated: () => [],
      sendEvent: () => true,
      logger: silentLogger,
    })
    await vi.waitFor(
      () => {
        expect(existsSync(join(deviceWorkspacePathFor(wiredRoot), '.git'))).toBe(true)
      },
      { timeout: 3_000 },
    )
    wired.hostAgent.stop()
    await waitForDeviceWorkspaceWarmup(wiredRoot)
    expect(wiredProjects.list()).toHaveLength(0)

    // Security: register_project and create_device_task remain forbidden in event turns
    const tools = buildHostControlTools(
      { kind: 'device' },
      new HostAgentStore(brokerRoot),
      {} as HostToolsBackend,
    )
    expect(tools.find(t => t.name === 'register_project')?.allowInEventTurn).toBe(false)
    expect(tools.find(t => t.name === 'create_device_task')?.allowInEventTurn).toBe(false)
  })
})
