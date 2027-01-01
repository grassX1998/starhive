import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
  BrokerEvtBody,
  ChatForkResponse,
  ChatListResponse,
  TaskArchiveResponse,
  TaskCreateResponse,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createGitManager } from '../git/runner.js'
import { silentLogger } from '../log.js'
import { isProcessGroupAlive, shellQuote, waitFor } from '../test-helpers.js'
import { createTmuxManager } from '../tmux.js'
import { startAgentHost, type AgentHostHandle } from './agent-host.js'
import type { AgentRuntimeProvider, EngineAdapterFactory } from './contracts.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from './launcher.js'
import { appendChatEvents, readChatMeta, writeChatMeta } from './log.js'
import { createChatManager, type ChatManager } from './manager.js'
import { createTaskOpHandlers } from './managerParts/tasks.js'
import type { ChatManagerOpsContext } from './managerParts/types.js'
import { StubEngineAdapter } from './stub-adapter.js'

const dirs: string[] = []
const hosts: AgentHostHandle[] = []
const managers: ChatManager[] = []
const tmuxCleanup: Array<() => Promise<void>> = []

async function newDir(prefix = 'starhive-tasks-test-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error !== null) reject(new Error(`${error.message}\n${stderr}`))
      else resolve(stdout)
    })
  })
}

async function createRepo(): Promise<string> {
  const dir = await newDir('starhive-task-repo-')
  await git(dir, ['init', '-q', '-b', 'main'])
  await git(dir, ['config', 'user.email', 'test@example.com'])
  await git(dir, ['config', 'user.name', 'Test'])
  await writeFile(join(dir, 'README.md'), 'hello\n')
  await git(dir, ['add', '--', 'README.md'])
  await git(dir, ['commit', '-q', '-m', 'init'])
  return dir
}

function runtimeProvider(): AgentRuntimeProvider {
  return {
    async resolve(engine) {
      return {
        engine,
        version: 'test-1',
        binPath: '/bin/true',
        configDir: '/tmp',
        configRev: 7,
        env: {},
        model: 'test/model',
      }
    },
  }
}

class InProcessLauncher implements AgentHostLauncher {
  private readonly running = new Map<string, AgentHostHandle>()

  constructor(private readonly factory: EngineAdapterFactory) {}

  async ensure(input: AgentHostLaunchInput): Promise<void> {
    if (this.running.has(input.chatId)) return
    const host = startAgentHost({
      chatId: input.chatId,
      root: input.root,
      adapterFactory: this.factory,
      logger: silentLogger,
      checkLock: false,
      connectRetryMs: 20,
    })
    this.running.set(input.chatId, host)
    hosts.push(host)
  }

  async stop(chatId: string): Promise<void> {
    this.running.get(chatId)?.hardStop()
    this.running.delete(chatId)
  }

  async isAlive(chatId: string): Promise<boolean> {
    return this.running.has(chatId)
  }
}

afterEach(async () => {
  for (const cleanup of tmuxCleanup.splice(0)) {
    await cleanup().catch(() => undefined)
  }
  for (const host of hosts.splice(0)) {
    host.hardStop()
    await host.done.catch(() => undefined)
  }
  for (const manager of managers.splice(0)) {
    await manager.stop().catch(() => undefined)
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('Task lifecycle, worktree cleanup, fork refcount, and merge gate', () => {
  it('creates task with setup script & initialInput, supports idempotency, blocks unmerged archive, and cleans up on merge or force', async () => {
    const brokerRoot = await newDir('starhive-task-broker-')
    const repo = await createRepo()
    const wtRoot = join(brokerRoot, 'worktrees')
    const progressEvents: BrokerEvtBody<'task.setupProgress'>[] = []
    const createdAdapters: StubEngineAdapter[] = []
    let chatsChangedCount = 0

    let chatRef: ChatManager | null = null
    const gitMgr = createGitManager({
      home: brokerRoot,
      worktreesDir: wtRoot,
      logger: silentLogger,
      onBranchChanged: async (root, branch) => {
        await chatRef?.syncWorktreeBranch(root, branch)
      },
    })

    const launcher = new InProcessLauncher(engine => {
      const adapter = new StubEngineAdapter(engine)
      createdAdapters.push(adapter)
      return adapter
    })
    const manager = createChatManager({
      root: brokerRoot,
      home: brokerRoot,
      git: gitMgr,
      runtimeProvider: runtimeProvider(),
      launcher,
      sink: {
        sendEvent: () => true,
        sendTaskSetupProgress: body => {
          progressEvents.push(body)
          return true
        },
        onChatsChanged: () => {
          chatsChangedCount += 1
        },
      },
      logger: silentLogger,
      hostConnectTimeoutMs: 2_000,
      hostOpTimeoutMs: 5_000,
    })
    chatRef = manager
    managers.push(manager)
    await manager.start()

    const created = (await manager.dispatch('task.create', {
      opId: 'create-1',
      projectPath: repo,
      engine: 'dsh',
      baseRef: 'main',
      branch: 'feat/task-alpha',
      setupCommand: 'echo setup-line-1 && echo setup-line-2',
      initialInput: {
        clientMessageId: 'init-msg-1',
        text: 'hello from task draft',
      },
      clientProto: 3,
    })) as TaskCreateResponse

    expect(created.worktree!.branch).toBe('feat/task-alpha')
    expect(created.worktree!.baseBranch).toBe('main')
    expect(created.worktree!.path.startsWith(wtRoot)).toBe(true)
    expect(createdAdapters[0]?.received.send.map(item => item.text)).toContain('hello from task draft')
    expect(progressEvents.some(ev => ev.phase === 'done' && ev.chatId === created.chatId)).toBe(true)

    // opId idempotency
    const createdAgain = (await manager.dispatch('task.create', {
      opId: 'create-1',
      projectPath: repo,
      engine: 'dsh',
      baseRef: 'main',
      branch: 'feat/task-alpha',
      clientProto: 3,
    })) as TaskCreateResponse
    expect(createdAgain).toEqual(created)

    // Summary carries Task metadata
    const listRes = (await manager.dispatch('chat.list', { clientProto: 3 })) as ChatListResponse
    const taskItem = listRes.chats.find(c => c.chatId === created.chatId)
    expect(taskItem).toMatchObject({
      kind: 'task',
      projectPath: repo,
      worktree: {
        path: created.worktree!.path,
        branch: 'feat/task-alpha',
        baseBranch: 'main',
        managed: true,
      },
    })

    // External git checkout inside worktree synchronizes meta.worktree.branch on status()
    await git(created.worktree!.path, ['checkout', '-q', '-b', 'feat/task-renamed'])
    await gitMgr.status({ root: created.worktree!.path })
    const updatedMeta = await readChatMeta(brokerRoot, created.chatId)
    expect(updatedMeta?.worktree?.branch).toBe('feat/task-renamed')

    // Rejects chat.archive on Task
    await expect(
      manager.dispatch('chat.archive', { chatId: created.chatId, archived: true, clientProto: 3 }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // Dirty uncommitted change blocks task.archive without force
    await writeFile(join(created.worktree!.path, 'wip.txt'), 'dirty\n')
    const blocked = (await manager.dispatch('task.archive', {
      chatId: created.chatId,
      force: false,
      clientProto: 3,
    })) as TaskArchiveResponse
    expect(blocked).toMatchObject({
      archived: false,
      blocked: {
        reason: 'not_merged',
        branch: 'feat/task-renamed',
        baseBranch: 'main',
        dirtyFiles: 1,
      },
    })

    // Commit, merge into main, then task.archive succeeds and removes worktree & branch
    await gitMgr.stage({ root: created.worktree!.path, paths: ['wip.txt'] })
    await gitMgr.commit({ root: created.worktree!.path, message: 'feat: complete task' })
    await git(repo, ['merge', '--ff-only', 'feat/task-renamed'])

    const archived = (await manager.dispatch('task.archive', {
      chatId: created.chatId,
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
    await expect(lstat(created.worktree!.path)).rejects.toMatchObject({ code: 'ENOENT' })
    const finalMeta = await readChatMeta(brokerRoot, created.chatId)
    expect(finalMeta?.archived).toBe(true)
    expect(finalMeta?.archiveReason).toBe('merged')
    expect(finalMeta?.worktree?.cleanedAt).toBeDefined()
    await vi.waitFor(() => expect(chatsChangedCount).toBeGreaterThan(0))
  })

  it('cancels setup-script mid-flight and rolls back worktree and branch', async () => {
    const brokerRoot = await newDir('starhive-task-cancel-')
    const repo = await createRepo()
    const wtRoot = join(brokerRoot, 'worktrees')
    const progress: BrokerEvtBody<'task.setupProgress'>[] = []
    const gitMgr = createGitManager({ home: brokerRoot, worktreesDir: wtRoot, logger: silentLogger })

    const manager = createChatManager({
      root: brokerRoot,
      home: brokerRoot,
      git: gitMgr,
      runtimeProvider: runtimeProvider(),
      launcher: new InProcessLauncher(engine => new StubEngineAdapter(engine)),
      sink: {
        sendEvent: () => true,
        sendTaskSetupProgress: body => {
          progress.push(body)
          return true
        },
      },
      logger: silentLogger,
    })
    managers.push(manager)
    await manager.start()

    const createPromise = manager.dispatch('task.create', {
      opId: 'cancel-op-1',
      projectPath: repo,
      engine: 'dsh',
      baseRef: 'main',
      branch: 'feat/to-cancel',
      setupCommand: 'sleep 15',
      clientProto: 3,
    })

    // Wait until setup-script stage is running
    await new Promise<void>(resolve => {
      const timer = setInterval(() => {
        if (progress.some(p => p.stages.some(s => s.id === 'setup-script' && s.status === 'running'))) {
          clearInterval(timer)
          resolve()
        }
      }, 20)
    })

    const cancelRes = await manager.dispatch('task.cancelSetup', { opId: 'cancel-op-1' })
    expect(cancelRes).toEqual({ cancelled: true })
    await expect(createPromise).rejects.toThrow()
    expect(progress.at(-1)?.phase).toBe('cancelled')
    expect((await gitMgr.worktreeList({ root: repo })).worktrees).toHaveLength(1)
    expect((await gitMgr.branches({ root: repo })).branches.some(b => b.name === 'feat/to-cancel')).toBe(
      false,
    )
  })

  it('preserves shared worktree across forked tasks until the final reference archives, and kills worktree tmux terminals on cleanup', async () => {
    const brokerRoot = await newDir('starhive-task-fork-')
    const repo = await createRepo()
    const wtRoot = join(brokerRoot, 'worktrees')
    const socket = `starhive-test-${process.pid}-${Date.now().toString(36)}`
    const tmux = createTmuxManager({ socket, logger: silentLogger })
    tmuxCleanup.push(async () => {
      await new Promise<void>(resolve => {
        execFile('tmux', ['-L', socket, 'kill-server'], () => resolve())
      })
    })

    const gitMgr = createGitManager({ home: brokerRoot, worktreesDir: wtRoot, logger: silentLogger })
    const manager = createChatManager({
      root: brokerRoot,
      home: brokerRoot,
      git: gitMgr,
      tmux,
      runtimeProvider: runtimeProvider(),
      launcher: new InProcessLauncher(engine => new StubEngineAdapter(engine)),
      sink: { sendEvent: () => true },
      logger: silentLogger,
    })
    managers.push(manager)
    await manager.start()

    const created = (await manager.dispatch('task.create', {
      opId: 'fork-base-1',
      projectPath: repo,
      engine: 'dsh',
      baseRef: 'main',
      branch: 'feat/shared-wt',
      initialInput: { clientMessageId: 'm1', text: 'first turn' },
      clientProto: 3,
    })) as TaskCreateResponse

    const childMetaId = 'forkchild123'
    await new Promise(resolve => setTimeout(resolve, 150))
    const parentMeta = await readChatMeta(brokerRoot, created.chatId)
    expect(parentMeta).not.toBeNull()

    await writeChatMeta(brokerRoot, {
      ...parentMeta!,
      chatId: childMetaId,
      title: 'forked task',
    })

    const wtTerm = await tmux.create({ kind: 'shell', cwd: created.worktree!.path, name: 'wt-shell' })
    const mainTerm = await tmux.create({ kind: 'shell', cwd: repo, name: 'main-shell' })

    const firstArchive = (await manager.dispatch('task.archive', {
      chatId: created.chatId,
      force: true,
      clientProto: 3,
    })) as TaskArchiveResponse
    expect(firstArchive).toEqual({
      archived: true,
      reason: 'abandoned',
      cleanup: {
        worktreeRemoved: false,
        branchDeleted: false,
        terminalsKilled: 0,
        sharedByOthers: true,
      },
    })
    expect((await lstat(created.worktree!.path)).isDirectory()).toBe(true)
    expect(await tmux.has(wtTerm.name)).toBe(true)

    const finalArchive = (await manager.dispatch('task.archive', {
      chatId: childMetaId,
      force: true,
      clientProto: 3,
    })) as TaskArchiveResponse
    expect(finalArchive).toEqual({
      archived: true,
      reason: 'abandoned',
      cleanup: {
        worktreeRemoved: true,
        branchDeleted: true,
        terminalsKilled: 1,
        sharedByOthers: false,
      },
    })
    await expect(lstat(created.worktree!.path)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await tmux.has(wtTerm.name)).toBe(false)
    expect(await tmux.has(mainTerm.name)).toBe(true)
    void (0 as unknown as ChatForkResponse)
  })

  it('task.create forwards initialInput image attachments (including image-only prompt) after validation', async () => {
    const repo = await createRepo()
    const brokerRoot = await newDir('starhive-broker-img-')
    const wtRoot = join(brokerRoot, 'worktrees')
    const gitMgr = createGitManager({ home: brokerRoot, worktreesDir: wtRoot, logger: silentLogger })
    const createdAdapters: StubEngineAdapter[] = []
    const imgPath = join(brokerRoot, 'pasted.png')
    await writeFile(
      imgPath,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
    )

    const manager = createChatManager({
      root: brokerRoot,
      home: brokerRoot,
      git: gitMgr,
      runtimeProvider: runtimeProvider(),
      launcher: new InProcessLauncher(engine => {
        const adapter = new StubEngineAdapter(engine)
        createdAdapters.push(adapter)
        return adapter
      }),
      sink: { sendEvent: () => true },
      logger: silentLogger,
    })
    managers.push(manager)
    await manager.start()

    const created = (await manager.dispatch('task.create', {
      opId: 'create-img-1',
      projectPath: repo,
      engine: 'dsh',
      baseRef: 'main',
      branch: 'feat/task-img',
      initialInput: {
        clientMessageId: 'init-img-1',
        text: '',
        attachments: [{ kind: 'image', path: imgPath, mimeType: 'image/png' }],
      },
      clientProto: 3,
    })) as TaskCreateResponse

    expect(created.worktree!.branch).toBe('feat/task-img')
    expect(createdAdapters[0]?.received.send).toHaveLength(1)
    expect(createdAdapters[0]?.received.send[0]).toMatchObject({
      text: '',
      attachments: [{ kind: 'image', path: imgPath, mimeType: 'image/png' }],
    })
  })

  it('task.create adopts engine auto-generated title instead of locking title to branch name', async () => {
    const repo = await createRepo()
    const brokerRoot = await newDir('starhive-broker-title-')
    const wtRoot = join(brokerRoot, 'worktrees')
    const gitMgr = createGitManager({ home: brokerRoot, worktreesDir: wtRoot, logger: silentLogger })
    const createdAdapters: StubEngineAdapter[] = []
    let chatsChangedCount = 0

    const manager = createChatManager({
      root: brokerRoot,
      home: brokerRoot,
      git: gitMgr,
      runtimeProvider: runtimeProvider(),
      launcher: new InProcessLauncher(engine => {
        const adapter = new StubEngineAdapter(engine)
        createdAdapters.push(adapter)
        return adapter
      }),
      sink: {
        sendEvent: () => true,
        onChatsChanged: () => {
          chatsChangedCount += 1
        },
      },
      logger: silentLogger,
    })
    managers.push(manager)
    await manager.start()

    const created = (await manager.dispatch('task.create', {
      opId: 'create-title-1',
      projectPath: repo,
      engine: 'codex',
      baseRef: 'main',
      branch: 'task/65c9950e',
      initialInput: {
        clientMessageId: 'init-title-1',
        text: 'task 草稿需要支持粘贴图片',
      },
      clientProto: 3,
    })) as TaskCreateResponse

    // meta.title 不再预填为分支名
    expect((await readChatMeta(brokerRoot, created.chatId))?.title).toBeUndefined()

    // 引擎推标题前，列表先用首条用户消息作为可读标题，而不是分支名
    const beforeList = (await manager.dispatch('chat.list', { clientProto: 3 })) as ChatListResponse
    expect(beforeList.chats.find(c => c.chatId === created.chatId)?.title).toBe(
      'task 草稿需要支持粘贴图片',
    )

    // 引擎推送自生成 task name 后持久化并刷新列表
    const changedBefore = chatsChangedCount
    createdAdapters[0]!.emit({ type: 'title', title: 'Task 草稿支持粘贴图片' })
    await vi.waitFor(
      async () => {
        expect(chatsChangedCount).toBeGreaterThan(changedBefore)
        expect((await readChatMeta(brokerRoot, created.chatId))?.title).toBe('Task 草稿支持粘贴图片')
      },
      { timeout: 5000 },
    )

    const afterList = (await manager.dispatch('chat.list', { clientProto: 3 })) as ChatListResponse
    expect(afterList.chats.find(c => c.chatId === created.chatId)?.title).toBe(
      'Task 草稿支持粘贴图片',
    )

    // 已有正式标题后不再被后续引擎 title 事件覆盖
    createdAdapters[0]!.emit({ type: 'title', title: '不应覆盖的新标题' })
    await new Promise(resolve => setTimeout(resolve, 60))
    expect((await readChatMeta(brokerRoot, created.chatId))?.title).toBe('Task 草稿支持粘贴图片')
  })

  it('task.archive syncs externally switched worktree branch before checking merge status and deleting branch', async () => {
    const brokerRoot = await newDir('starhive-task-sync-archive-')
    const repo = await createRepo()
    const wtRoot = join(brokerRoot, 'worktrees')
    let managerRef: ReturnType<typeof createChatManager> | null = null
    const gitMgr = createGitManager({
      home: brokerRoot,
      worktreesDir: wtRoot,
      logger: silentLogger,
      onBranchChanged: async (rootPath, branch) => {
        await managerRef?.syncWorktreeBranch(rootPath, branch)
      },
    })
    const checkedRemoteBranches: string[] = []
    const manager = createChatManager({
      root: brokerRoot,
      home: brokerRoot,
      git: gitMgr,
      runtimeProvider: runtimeProvider(),
      launcher: new InProcessLauncher(engine => new StubEngineAdapter(engine)),
      checkRemoteMerged: async meta => {
        if (meta.worktree !== undefined) checkedRemoteBranches.push(meta.worktree.branch)
        return null
      },
      sink: { sendEvent: () => true },
      logger: silentLogger,
    })
    managerRef = manager
    managers.push(manager)
    await manager.start()

    const created = (await manager.dispatch('task.create', {
      opId: 'sync-arch-1',
      projectPath: repo,
      engine: 'dsh',
      baseRef: 'main',
      branch: 'task/orig-1',
      clientProto: 3,
    })) as TaskCreateResponse

    // Agent switches to a new branch and merges it into main WITHOUT any prior git.status call
    await git(created.worktree!.path, ['checkout', '-q', '-b', 'feat/delivered-mr'])
    await writeFile(join(created.worktree!.path, 'delivered.txt'), 'done\n')
    await git(created.worktree!.path, ['add', '--', 'delivered.txt'])
    await git(created.worktree!.path, ['commit', '-q', '-m', 'feat: delivered'])
    await git(repo, ['merge', '--no-ff', '-m', 'merge delivered', 'feat/delivered-mr'])

    const archived = (await manager.dispatch('task.archive', {
      chatId: created.chatId,
      force: false,
      clientProto: 3,
    })) as TaskArchiveResponse

    expect(checkedRemoteBranches).toEqual(['feat/delivered-mr'])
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
    const remainingBranches = (await gitMgr.branches({ root: repo })).branches.map(b => b.name)
    expect(remainingBranches).not.toContain('feat/delivered-mr')
  })

  it('ensureHost applies resolveTaskRuntimePatch on initial Task chat launch', async () => {
    const brokerRoot = await newDir('starhive-task-runtime-patch-')
    const repo = await createRepo()
    const wtRoot = join(brokerRoot, 'worktrees')
    const gitMgr = createGitManager({ home: brokerRoot, worktreesDir: wtRoot, logger: silentLogger })
    const capturedRuntimes: Array<{ env: Record<string, string>; extraPathDirs?: string[] }> = []

    class CapturingStubAdapter extends StubEngineAdapter {
      override async start(options: Parameters<StubEngineAdapter['start']>[0]): Promise<void> {
        capturedRuntimes.push({
          env: { ...options.runtime.env },
          ...(options.runtime.extraPathDirs !== undefined
            ? { extraPathDirs: [...options.runtime.extraPathDirs] }
            : {}),
        })
        await super.start(options)
      }
    }

    const manager = createChatManager({
      root: brokerRoot,
      home: brokerRoot,
      git: gitMgr,
      runtimeProvider: runtimeProvider(),
      launcher: new InProcessLauncher(engine => new CapturingStubAdapter(engine)),
      resolveTaskRuntimePatch: async meta => {
        if (meta.kind !== 'task' || meta.worktree === undefined) return null
        return {
          env: {
            STARHIVE_TASK_MODE: '1',
            STARHIVE_TASK_BRANCH: meta.worktree.branch,
            STARHIVE_TASK_BASE_BRANCH: meta.worktree.baseBranch,
            STARHIVE_TASK_DELIVERY_PROMPT: '1',
            STARHIVE_TASK_BRIDGE_SOCKET: '/tmp/starhive-bridge.sock',
            STARHIVE_TASK_BRIDGE_TOKEN: 'tok-test',
          },
          extraPathDirs: ['/tmp/starhive-task-bin'],
        }
      },
      sink: { sendEvent: () => true },
      logger: silentLogger,
    })
    managers.push(manager)
    await manager.start()

    const created = (await manager.dispatch('task.create', {
      opId: 'patch-1',
      projectPath: repo,
      engine: 'dsh',
      baseRef: 'main',
      branch: 'task/runtime-patch',
      clientProto: 3,
    })) as TaskCreateResponse

    await manager.dispatch('chat.send', {
      chatId: created.chatId,
      text: 'check task env',
      clientProto: 3,
    })

    await vi.waitFor(() => expect(capturedRuntimes.length).toBeGreaterThan(0))
    expect(capturedRuntimes[0]).toMatchObject({
      env: {
        STARHIVE_TASK_MODE: '1',
        STARHIVE_TASK_BRANCH: 'task/runtime-patch',
        STARHIVE_TASK_BASE_BRANCH: 'main',
        STARHIVE_TASK_DELIVERY_PROMPT: '1',
        STARHIVE_TASK_BRIDGE_SOCKET: '/tmp/starhive-bridge.sock',
        STARHIVE_TASK_BRIDGE_TOKEN: 'tok-test',
      },
      extraPathDirs: ['/tmp/starhive-task-bin'],
    })
  })

  it('task.archive succeeds when branch is based on origin/main ahead of stale local main', async () => {
    const brokerRoot = await newDir('starhive-task-origin-ahead-')
    const bareRemote = await newDir('starhive-task-remote-')
    await git(bareRemote, ['init', '--bare', '-b', 'main'])
    const repo = await createRepo()
    await git(repo, ['remote', 'add', 'origin', bareRemote])
    await git(repo, ['push', '-u', 'origin', 'main'])

    // Advance origin/main from another clone while local repo's main stays behind
    const otherClone = await newDir('starhive-task-other-')
    await git(otherClone, ['clone', '-q', bareRemote, '.'])
    await git(otherClone, ['config', 'user.email', 'test@example.com'])
    await git(otherClone, ['config', 'user.name', 'Test'])
    await writeFile(join(otherClone, 'upstream.txt'), 'newer commit\n')
    await git(otherClone, ['add', '--', 'upstream.txt'])
    await git(otherClone, ['commit', '-q', '-m', 'upstream advance'])
    await git(otherClone, ['push', '-q', 'origin', 'main'])

    const wtRoot = join(brokerRoot, 'worktrees')
    const gitMgr = createGitManager({ home: brokerRoot, worktreesDir: wtRoot, logger: silentLogger })
    const manager = createChatManager({
      root: brokerRoot,
      home: brokerRoot,
      git: gitMgr,
      runtimeProvider: runtimeProvider(),
      launcher: new InProcessLauncher(engine => new StubEngineAdapter(engine)),
      sink: { sendEvent: () => true },
      logger: silentLogger,
    })
    managers.push(manager)
    await manager.start()

    // Task creates worktree from origin/main (ahead of stale local main)
    const created = (await manager.dispatch('task.create', {
      opId: 'origin-ahead-1',
      projectPath: repo,
      engine: 'dsh',
      baseRef: 'main',
      fetchRemote: true,
      branch: 'task/origin-ahead',
      clientProto: 3,
    })) as TaskCreateResponse

    // Archiving without force must NOT fail on `git branch -d` against stale local HEAD
    const archived = (await manager.dispatch('task.archive', {
      chatId: created.chatId,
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
    await expect(lstat(created.worktree!.path)).rejects.toMatchObject({ code: 'ENOENT' })
    const remainingBranches = (await gitMgr.branches({ root: repo })).branches.map(b => b.name)
    expect(remainingBranches).not.toContain('task/origin-ahead')
    const finalMeta = await readChatMeta(brokerRoot, created.chatId)
    expect(finalMeta?.archived).toBe(true)
    expect(finalMeta?.worktree?.cleanedAt).toBeDefined()
  })

  it('task.archive recovers missing worktree even if main repo is dirty, skips remote check on force, and bounds slow remote check', async () => {
    const brokerRoot = await newDir('starhive-task-recover-')
    const repo = await createRepo()
    const wtRoot = join(brokerRoot, 'worktrees')
    const gitMgr = createGitManager({ home: brokerRoot, worktreesDir: wtRoot, logger: silentLogger })

    let remoteChecks = 0
    const manager = createChatManager({
      root: brokerRoot,
      home: brokerRoot,
      git: gitMgr,
      runtimeProvider: runtimeProvider(),
      launcher: new InProcessLauncher(engine => new StubEngineAdapter(engine)),
      archiveRemoteCheckTimeoutMs: 80,
      checkRemoteMerged: async () => {
        remoteChecks += 1
        // Simulate hung GitHub/GitLab API call
        await new Promise(resolve => setTimeout(resolve, 10_000))
        return null
      },
      sink: { sendEvent: () => true },
      logger: silentLogger,
    })
    managers.push(manager)
    await manager.start()

    // Case 1: force archive skips checkRemoteMerged entirely and completes immediately
    const forced = (await manager.dispatch('task.create', {
      opId: 'force-skip-1',
      projectPath: repo,
      engine: 'dsh',
      baseRef: 'main',
      branch: 'task/force-skip',
      clientProto: 3,
    })) as TaskCreateResponse
    const t0 = Date.now()
    const forcedRes = (await manager.dispatch('task.archive', {
      chatId: forced.chatId,
      force: true,
      clientProto: 3,
    })) as TaskArchiveResponse
    expect(forcedRes.archived).toBe(true)
    expect(remoteChecks).toBe(0)
    expect(Date.now() - t0).toBeLessThan(3_000)

    // Case 2: worktree already removed on disk + main repo dirty + hung checkRemoteMerged
    const partial = (await manager.dispatch('task.create', {
      opId: 'partial-recover-1',
      projectPath: repo,
      engine: 'dsh',
      baseRef: 'main',
      branch: 'task/partial-recover',
      clientProto: 3,
    })) as TaskCreateResponse
    await gitMgr.worktreeRemove({ root: repo, path: partial.worktree!.path, force: true })
    await writeFile(join(repo, 'main-dirty.txt'), 'uncommitted in main repo\n')

    const t1 = Date.now()
    const recovered = (await manager.dispatch('task.archive', {
      chatId: partial.chatId,
      force: false,
      clientProto: 3,
    })) as TaskArchiveResponse
    expect(recovered).toEqual({
      archived: true,
      reason: 'merged',
      cleanup: {
        worktreeRemoved: true,
        branchDeleted: true,
        terminalsKilled: 0,
        sharedByOthers: false,
      },
    })
    expect(remoteChecks).toBe(1)
    expect(Date.now() - t1).toBeLessThan(3_000)
  })

  it('closed chat with more than 32 events replays completely to replayTo after closeChatInternal', async () => {
    const brokerRoot = await newDir('starhive-task-replay-closed-')
    const repo = await createRepo()
    const wtRoot = join(brokerRoot, 'worktrees')
    const gitMgr = createGitManager({ home: brokerRoot, worktreesDir: wtRoot, logger: silentLogger })

    const replayedSeqs: number[] = []
    const manager = createChatManager({
      root: brokerRoot,
      home: brokerRoot,
      git: gitMgr,
      runtimeProvider: runtimeProvider(),
      launcher: new InProcessLauncher(engine => new StubEngineAdapter(engine)),
      sink: {
        sendEvent: body => {
          if (body.subscriptionId === 'sub-after-close') {
            replayedSeqs.push(body.seq)
          }
          return true
        },
      },
      logger: silentLogger,
    })
    managers.push(manager)
    await manager.start()

    const created = (await manager.dispatch('task.create', {
      opId: 'replay-closed-1',
      projectPath: repo,
      engine: 'dsh',
      baseRef: 'main',
      branch: 'task/replay-closed',
      clientProto: 3,
    })) as TaskCreateResponse

    // Close the chat (sets runtime.stopping during close)
    await manager.dispatch('chat.close', { chatId: created.chatId })

    // Append 70 events (> REPLAY_BATCH_SIZE = 32) to simulate a closed session with multi-batch history
    const entries = Array.from({ length: 70 }, (_, idx) => ({
      seq: idx + 1,
      event: { type: 'text_delta' as const, text: `chunk-${idx + 1}` },
    }))
    await appendChatEvents(brokerRoot, created.chatId, entries)

    const sub = (await manager.dispatch('chat.subscribe', {
      chatId: created.chatId,
      fromSeq: 0,
      subscriptionId: 'sub-after-close',
      clientProto: 3,
    })) as { subscriptionId: string; replayTo: number }
    expect(sub.replayTo).toBe(70)

    await vi.waitFor(() => expect(replayedSeqs).toHaveLength(70))
    expect(replayedSeqs[0]).toBe(1)
    expect(replayedSeqs.at(-1)).toBe(70)
  })

  it('ChatManager.stop() aborts in-flight setupCommand, kills its process group and rolls back worktree', async () => {
    const brokerRoot = await newDir('starhive-task-stop-abort-')
    const repo = await createRepo()
    const wtRoot = join(brokerRoot, 'worktrees')
    const pgidFile = join(brokerRoot, 'setup.pgid')
    const gitMgr = createGitManager({ home: brokerRoot, worktreesDir: wtRoot, logger: silentLogger })

    const manager = createChatManager({
      root: brokerRoot,
      home: brokerRoot,
      git: gitMgr,
      runtimeProvider: runtimeProvider(),
      launcher: new InProcessLauncher(engine => new StubEngineAdapter(engine)),
      sink: { sendEvent: () => true },
      logger: silentLogger,
    })
    managers.push(manager)
    await manager.start()

    const createPromise = manager.dispatch('task.create', {
      opId: 'stop-abort-1',
      projectPath: repo,
      engine: 'dsh',
      baseRef: 'main',
      branch: 'task/stop-abort',
      setupCommand: `echo $$ > ${shellQuote(pgidFile)}; exec sleep 30`,
      clientProto: 3,
    })
    // 防止在 stop() 期间触发 unhandledRejection
    createPromise.catch(() => undefined)

    const pgid = await waitFor(
      async () => {
        try {
          const parsed = Number.parseInt((await readFile(pgidFile, 'utf8')).trim(), 10)
          return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
        } catch {
          return undefined
        }
      },
      5_000,
      'setupCommand pgid',
    )
    expect(isProcessGroupAlive(pgid)).toBe(true)

    await manager.stop()

    await expect(createPromise).rejects.toThrow()
    await waitFor(() => !isProcessGroupAlive(pgid), 4_000, 'setupCommand process group exit')

    const remainingBranches = (await gitMgr.branches({ root: repo })).branches.map(b => b.name)
    expect(remainingBranches).not.toContain('task/stop-abort')
    const worktrees = (await gitMgr.worktreeList({ root: repo })).worktrees
    expect(worktrees.some(w => w.branch === 'task/stop-abort')).toBe(false)
  }, 15_000)

  it('waits for worktree and branch rollback before task.cancelSetup returns so immediate retry with same branch succeeds', async () => {
    const brokerRoot = await newDir('starhive-task-cancel-wait-')
    const repo = await createRepo()
    const wtRoot = join(brokerRoot, 'worktrees')
    const progress: BrokerEvtBody<'task.setupProgress'>[] = []
    const gitMgr = createGitManager({ home: brokerRoot, worktreesDir: wtRoot, logger: silentLogger })

    const manager = createChatManager({
      root: brokerRoot,
      home: brokerRoot,
      git: gitMgr,
      runtimeProvider: runtimeProvider(),
      launcher: new InProcessLauncher(engine => new StubEngineAdapter(engine)),
      sink: {
        sendEvent: () => true,
        sendTaskSetupProgress: body => {
          progress.push(body)
          return true
        },
      },
      logger: silentLogger,
    })
    managers.push(manager)
    await manager.start()

    const createPromise = manager.dispatch('task.create', {
      opId: 'cancel-wait-op-1',
      projectPath: repo,
      engine: 'dsh',
      baseRef: 'main',
      branch: 'feat/cancel-wait-retry',
      setupCommand: 'sleep 15',
      clientProto: 3,
    })
    createPromise.catch(() => undefined)

    await waitFor(
      () => progress.some(p => p.stages.some(s => s.id === 'setup-script' && s.status === 'running')),
      5_000,
      'setup-script running',
    )

    const cancelRes = await manager.dispatch('task.cancelSetup', { opId: 'cancel-wait-op-1' })
    expect(cancelRes).toEqual({ cancelled: true })

    // cancelSetup 返回时回滚已完成，无需再等待 createPromise 即可立刻同分支重新创建
    expect((await gitMgr.worktreeList({ root: repo })).worktrees).toHaveLength(1)
    expect((await gitMgr.branches({ root: repo })).branches.some(b => b.name === 'feat/cancel-wait-retry')).toBe(false)

    const retried = (await manager.dispatch('task.create', {
      opId: 'cancel-wait-op-2',
      projectPath: repo,
      engine: 'dsh',
      baseRef: 'main',
      branch: 'feat/cancel-wait-retry',
      clientProto: 3,
    })) as TaskCreateResponse
    expect(retried.worktree?.branch).toBe('feat/cancel-wait-retry')
    await expect(createPromise).rejects.toThrow()
  }, 15_000)

  it('rolls back host, chat files, worktree, and branch when task.cancelSetup arrives during initialInput send', async () => {
    const brokerRoot = await newDir('starhive-task-cancel-send-')
    const repo = await createRepo()
    const wtRoot = join(brokerRoot, 'worktrees')
    const progress: BrokerEvtBody<'task.setupProgress'>[] = []
    const gitMgr = createGitManager({ home: brokerRoot, worktreesDir: wtRoot, logger: silentLogger })

    let startedChatId = ''
    let markSendEntered!: () => void
    const sendEntered = new Promise<void>(resolve => {
      markSendEntered = resolve
    })
    let releaseSend!: () => void
    const sendGate = new Promise<void>(resolve => {
      releaseSend = resolve
    })

    const launcher = new InProcessLauncher(engine => {
      const adapter = new StubEngineAdapter(engine)
      const origStart = adapter.start.bind(adapter)
      adapter.start = async options => {
        startedChatId = options.chatId
        await origStart(options)
      }
      const origSend = adapter.send.bind(adapter)
      adapter.send = async payload => {
        markSendEntered()
        await sendGate
        await origSend(payload)
      }
      return adapter
    })

    const manager = createChatManager({
      root: brokerRoot,
      home: brokerRoot,
      git: gitMgr,
      runtimeProvider: runtimeProvider(),
      launcher,
      sink: {
        sendEvent: () => true,
        sendTaskSetupProgress: body => {
          progress.push(body)
          return true
        },
      },
      logger: silentLogger,
      hostConnectTimeoutMs: 2_000,
      hostOpTimeoutMs: 5_000,
    })
    managers.push(manager)
    await manager.start()

    const createPromise = manager.dispatch('task.create', {
      opId: 'cancel-during-send-1',
      projectPath: repo,
      engine: 'dsh',
      baseRef: 'main',
      branch: 'feat/cancel-during-send',
      initialInput: {
        clientMessageId: 'init-msg-cancel-race',
        text: 'hello before cancel',
      },
      clientProto: 3,
    })
    createPromise.catch(() => undefined)

    await sendEntered
    expect(startedChatId).not.toBe('')
    expect(await launcher.isAlive(startedChatId)).toBe(true)
    expect(await readChatMeta(brokerRoot, startedChatId)).not.toBeNull()

    const cancelPromise = manager.dispatch('task.cancelSetup', { opId: 'cancel-during-send-1' })
    releaseSend()

    expect(await cancelPromise).toEqual({ cancelled: true })
    await expect(createPromise).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: '已取消创建 Task',
    })
    expect(progress.at(-1)?.phase).toBe('cancelled')
    expect(await launcher.isAlive(startedChatId)).toBe(false)
    expect(await readChatMeta(brokerRoot, startedChatId)).toBeNull()
    await expect(lstat(join(brokerRoot, 'chats', startedChatId))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect((await gitMgr.worktreeList({ root: repo })).worktrees).toHaveLength(1)
    expect(
      (await gitMgr.branches({ root: repo })).branches.some(b => b.name === 'feat/cancel-during-send'),
    ).toBe(false)
  }, 15_000)

  it('returns { cancelled: false } and warns when task.cancelSetup times out waiting for rollback', async () => {
    vi.useFakeTimers()
    try {
      const brokerRoot = await newDir('starhive-task-cancel-timeout-')
      const wtPath = join(brokerRoot, 'worktrees', 'wt-timeout')
      const warn = vi.fn()
      const stop = vi.fn(async () => undefined)
      const closeServer = vi.fn(async () => undefined)
      const worktreeRemove = vi.fn(async () => undefined)
      const branchDelete = vi.fn(async () => undefined)
      let markSendEntered!: () => void
      const sendEntered = new Promise<void>(resolve => {
        markSendEntered = resolve
      })
      let releaseSend!: () => void
      const sendGate = new Promise<void>(resolve => {
        releaseSend = resolve
      })
      const runtimes = new Map<string, { stopping: boolean }>()

      const ctx = {
        root: brokerRoot,
        logger: { debug: () => undefined, info: () => undefined, warn, error: () => undefined },
        now: () => new Date('2026-12-24T10:00:00.000Z'),
        notifyChatsChanged: vi.fn(),
        listSummaryCache: new Map(),
        resolveChatCwd: async (p: string) => p,
        allocateChatId: async () => 'chat-timeout-1',
        ensureHost: async (chatId: string) => {
          runtimes.set(chatId, { stopping: false })
        },
        runtimeFor: (chatId: string) => runtimes.get(chatId),
        requestHost: async () => {
          markSendEntered()
          await sendGate
          return {}
        },
        runtimes,
        launcher: { stop },
        closeServer,
        sink: { sendTaskSetupProgress: () => true },
        git: {
          worktreeCreate: async () => ({
            path: wtPath,
            branch: 'feat/cancel-timeout',
            baseBranch: 'main',
          }),
          worktreeRemove,
          branchDelete,
        },
      } as unknown as ChatManagerOpsContext

      const handlers = createTaskOpHandlers(ctx, async () => {
        throw new Error('unexpected archive')
      })

      const createPromise = handlers.handleTaskCreate({
        opId: 'cancel-timeout-op-1',
        projectPath: '/repo/demo',
        engine: 'dsh',
        branch: 'feat/cancel-timeout',
        initialInput: {
          clientMessageId: 'init-timeout-1',
          text: 'slow initial send',
        },
      })
      createPromise.catch(() => undefined)

      await sendEntered
      const cancelPromise = handlers.handleTaskCancelSetup({ opId: 'cancel-timeout-op-1' })

      await vi.advanceTimersByTimeAsync(15_000)
      expect(await cancelPromise).toEqual({ cancelled: false })
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('cancel-timeout-op-1'))

      releaseSend()
      await expect(createPromise).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: '已取消创建 Task',
      })
      expect(stop).toHaveBeenCalledWith('chat-timeout-1')
      expect(closeServer).toHaveBeenCalledTimes(1)
      expect(worktreeRemove).toHaveBeenCalledWith({
        root: '/repo/demo',
        path: wtPath,
        force: true,
      })
      expect(branchDelete).toHaveBeenCalledWith({
        root: '/repo/demo',
        branch: 'feat/cancel-timeout',
        force: true,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('task.create atomically persists orchestrator into meta.json before ensureHost and initialInput dispatch', async () => {
    const brokerRoot = await newDir('starhive-task-atomic-orch-')
    const repo = await createRepo()
    const wtPath = join(brokerRoot, 'wt-atomic')
    await mkdir(wtPath, { recursive: true })

    let orchestratorDuringEnsureHost: unknown
    let orchestratorDuringInitialSend: unknown
    const orchestrator = {
      deviceId: 'dev-root',
      hostId: 'bot:scn_starhive_dev',
      botId: 'bot:scn_starhive_dev',
      botName: 'Starhive Dev',
      boundAt: '2026-12-29T01:00:00.000Z',
    }

    const ctx = {
      root: brokerRoot,
      logger: silentLogger,
      now: () => new Date('2026-12-29T01:00:00.000Z'),
      notifyChatsChanged: vi.fn(),
      listSummaryCache: new Map(),
      resolveChatCwd: async (p: string) => p,
      allocateChatId: async () => 'chat-atomic-1',
      ensureHost: async (chatId: string) => {
        orchestratorDuringEnsureHost = (await readChatMeta(brokerRoot, chatId))?.orchestrator
        return {} as never
      },
      runtimeFor: () => ({}) as never,
      requestHost: async (_rt: unknown, op: string, body: { chatId: string }) => {
        if (op === 'send') {
          orchestratorDuringInitialSend = (await readChatMeta(brokerRoot, body.chatId))?.orchestrator
        }
        return { ok: true }
      },
      runtimes: new Map(),
      launcher: { stop: vi.fn(async () => undefined) },
      closeServer: vi.fn(async () => undefined),
      sink: { sendEvent: () => true, sendTaskSetupProgress: () => true },
      setupScriptTimeoutMs: 5_000,
      env: process.env,
      git: {
        inspectDirectory: async () => ({ vcsKind: 'git-remote', defaultBranch: 'main' }),
        worktreeCreate: async () => ({ path: wtPath, branch: 'feat/atomic-orch', baseBranch: 'main' }),
        worktreeRemove: vi.fn(async () => undefined),
        branchDelete: vi.fn(async () => undefined),
      },
    } as unknown as ChatManagerOpsContext

    const handlers = createTaskOpHandlers(ctx, async () => {
      throw new Error('unexpected archive')
    })

    const res = await handlers.handleTaskCreate({
      opId: 'atomic-orch-1',
      projectPath: repo,
      engine: 'dsh',
      branch: 'feat/atomic-orch',
      orchestrator,
      initialInput: {
        clientMessageId: 'init-atomic-1',
        text: 'hello',
      },
    })
    expect(res.chatId).toBe('chat-atomic-1')
    expect(orchestratorDuringEnsureHost).toEqual(orchestrator)
    expect(orchestratorDuringInitialSend).toEqual(orchestrator)
  })

  it('cleans up inFlightCreates on pre-stage sync/async errors so retrying with the same opId succeeds', async () => {
    const brokerRoot = await newDir('starhive-task-inflight-leak-')
    const repo = await createRepo()
    const wtPath = join(brokerRoot, 'wt-retry-ok')
    await mkdir(wtPath, { recursive: true })

    let cwdAttempt = 0
    let inspectAttempt = 0
    const ctx = {
      root: brokerRoot,
      logger: silentLogger,
      now: () => new Date('2027-01-01T00:00:00.000Z'),
      notifyChatsChanged: vi.fn(),
      listSummaryCache: new Map(),
      resolveChatCwd: (p: string) => {
        cwdAttempt += 1
        if (cwdAttempt === 1) {
          // 模拟首次前置校验同步抛错（在任何 await 之前）
          throw new Error('sync cwd error')
        }
        return Promise.resolve(p)
      },
      allocateChatId: async () => 'chat-retry-ok',
      ensureHost: async () => ({}) as never,
      runtimeFor: () => ({}) as never,
      requestHost: async () => ({ ok: true }),
      runtimes: new Map(),
      launcher: { stop: vi.fn(async () => undefined) },
      closeServer: vi.fn(async () => undefined),
      sink: { sendEvent: () => true, sendTaskSetupProgress: () => true },
      setupScriptTimeoutMs: 5_000,
      env: process.env,
      git: {
        inspectDirectory: async () => {
          inspectAttempt += 1
          if (inspectAttempt === 1) {
            // 模拟第二次前置异步探测返回非 Git 目录触发工作区模式校验失败
            return { vcsKind: 'non-git' as const }
          }
          return { vcsKind: 'git-remote' as const, defaultBranch: 'main' }
        },
        worktreeCreate: async () => ({ path: wtPath, branch: 'feat/retry-ok', baseBranch: 'main' }),
        worktreeRemove: vi.fn(async () => undefined),
        branchDelete: vi.fn(async () => undefined),
      },
    } as unknown as ChatManagerOpsContext

    const handlers = createTaskOpHandlers(ctx, async () => {
      throw new Error('unexpected archive')
    })

    const req = {
      opId: 'retryable-op-1',
      projectPath: repo,
      engine: 'dsh',
      workspaceMode: 'worktree',
      branch: 'feat/retry-ok',
    }

    // 第 1 次：resolveChatCwd 同步抛错，不得泄漏到 inFlightCreates
    await expect(handlers.handleTaskCreate(req)).rejects.toThrow('sync cwd error')
    // 第 2 次（复用同一 opId）：前置异步探测后因非 Git 目录拒绝 worktree 模式，也不得毒化 opId
    await expect(handlers.handleTaskCreate(req)).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    // 第 3 次（复用同一 opId）：恢复正常后必须成功创建，不再命中残留失败 Promise
    const res = await handlers.handleTaskCreate(req)
    expect(res.chatId).toBe('chat-retry-ok')
    expect(cwdAttempt).toBe(3)
    expect(inspectAttempt).toBe(2)
  })
})
