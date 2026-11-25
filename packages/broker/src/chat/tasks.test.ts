import { execFile } from 'node:child_process'
import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
import { createTmuxManager } from '../tmux.js'
import { startAgentHost, type AgentHostHandle } from './agent-host.js'
import type { AgentRuntimeProvider, EngineAdapterFactory } from './contracts.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from './launcher.js'
import { readChatMeta, writeChatMeta } from './log.js'
import { createChatManager, type ChatManager } from './manager.js'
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
  for (const manager of managers.splice(0)) {
    await manager.stop().catch(() => undefined)
  }
  for (const host of hosts.splice(0)) {
    host.hardStop()
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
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
      tasksAllowed: () => true,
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
      engine: 'claude',
      baseRef: 'main',
      branch: 'feat/task-alpha',
      setupCommand: 'echo setup-line-1 && echo setup-line-2',
      initialInput: {
        clientMessageId: 'init-msg-1',
        text: 'hello from task draft',
      },
      clientProto: 3,
    })) as TaskCreateResponse

    expect(created.worktree.branch).toBe('feat/task-alpha')
    expect(created.worktree.baseBranch).toBe('main')
    expect(created.worktree.path.startsWith(wtRoot)).toBe(true)
    expect(createdAdapters[0]?.received.send.map(item => item.text)).toContain('hello from task draft')
    expect(progressEvents.some(ev => ev.phase === 'done' && ev.chatId === created.chatId)).toBe(true)

    // opId idempotency
    const createdAgain = (await manager.dispatch('task.create', {
      opId: 'create-1',
      projectPath: repo,
      engine: 'claude',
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
        path: created.worktree.path,
        branch: 'feat/task-alpha',
        baseBranch: 'main',
        managed: true,
      },
    })

    // External git checkout inside worktree synchronizes meta.worktree.branch on status()
    await git(created.worktree.path, ['checkout', '-q', '-b', 'feat/task-renamed'])
    await gitMgr.status({ root: created.worktree.path })
    const updatedMeta = await readChatMeta(brokerRoot, created.chatId)
    expect(updatedMeta?.worktree?.branch).toBe('feat/task-renamed')

    // Rejects chat.archive on Task
    await expect(
      manager.dispatch('chat.archive', { chatId: created.chatId, archived: true, clientProto: 3 }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // Dirty uncommitted change blocks task.archive without force
    await writeFile(join(created.worktree.path, 'wip.txt'), 'dirty\n')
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
    await gitMgr.stage({ root: created.worktree.path, paths: ['wip.txt'] })
    await gitMgr.commit({ root: created.worktree.path, message: 'feat: complete task' })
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
    await expect(lstat(created.worktree.path)).rejects.toMatchObject({ code: 'ENOENT' })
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
      tasksAllowed: () => true,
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
      engine: 'claude',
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
      tasksAllowed: () => true,
      sink: { sendEvent: () => true },
      logger: silentLogger,
    })
    managers.push(manager)
    await manager.start()

    const created = (await manager.dispatch('task.create', {
      opId: 'fork-base-1',
      projectPath: repo,
      engine: 'claude',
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

    const wtTerm = await tmux.create({ kind: 'shell', cwd: created.worktree.path, name: 'wt-shell' })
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
    expect((await lstat(created.worktree.path)).isDirectory()).toBe(true)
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
    await expect(lstat(created.worktree.path)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await tmux.has(wtTerm.name)).toBe(false)
    expect(await tmux.has(mainTerm.name)).toBe(true)
    void (0 as unknown as ChatForkResponse)
  })
})
