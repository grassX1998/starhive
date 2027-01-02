import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import type {
  BrokerEvtBody,
  ProjectInspectResponse,
  TaskApplyCopyResponse,
  TaskArchiveResponse,
  TaskCreateResponse,
  TaskDiffResponse,
  TaskMergeLocalResponse,
  TaskNonGitDiffResponse,
  TaskPromoteWorkspaceResponse,
  TaskRollbackResponse,
} from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { createGitManager } from '../git/runner.js'
import { HostTaskBridge } from '../hostAgent/taskBridge.js'
import { silentLogger } from '../log.js'
import { createTaskRuntimePatchResolver } from '../rpc/taskRuntimePatch.js'
import { createScmManager } from '../scm/manager.js'
import { composeAgyInstructions } from './adapters/agy/helpers.js'
import { resolveTaskAppendPrompt } from './adapters/shared/prompt.js'
import { startAgentHost, type AgentHostHandle } from './agent-host.js'
import type { AgentRuntimeProvider } from './contracts.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from './launcher.js'
import { createChatManager } from './manager.js'
import { pruneOrphanReadonlyWorktrees } from './managerParts/readonlyWorktree.js'
import {
  applyCopyWorkspaceToProject,
  computeCopyWorkspaceDiff,
  createCopyWorkspace,
  readCopyBaseManifest,
  removeCopyWorkspace,
  saveCopyBaseManifest,
} from './storage/copyWorkspace.js'
import {
  ARCHIVED_BACKUP_TTL_MS,
  MANIFEST_MAX_FILES,
  RACY_MTIME_WINDOW_MS,
  canSkipHashByMtime,
  captureNonGitBaseline,
  computeDirFingerprint,
  computeInplaceNonGitDiff,
  pruneExpiredArchivedBackups,
  readArchivedBackupMeta,
  scanNonGitDirectory,
  sha256File,
} from './storage/nonGitSnapshot.js'
import { collectTaskChangedFiles } from '../hostAgent/taskBridgeHelpers.js'
import { readChatMeta, patchChatMeta } from './storage/meta-store.js'
import { checkInplaceWriteConflict } from './storage/workspaceLease.js'
import { StubEngineAdapter } from './stub-adapter.js'

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
  return stdout.trim()
}

function makeFakeRuntimeProvider(): AgentRuntimeProvider {
  return {
    resolve: async engine => ({
      engine,
      version: 'test-1',
      binPath: '/bin/true',
      configDir: '/tmp',
      configRev: 1,
      env: {},
      model: 'test/model',
    }),
  }
}

describe('Phase 1-3: non-Git & pure-local Git task workspace lifecycle', () => {
  const tempDirs: string[] = []

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  function createHarness(brokerRoot: string, worktreesDir: string) {
    const hosts = new Map<string, AgentHostHandle>()
    const launcher: AgentHostLauncher = {
      async ensure(input: AgentHostLaunchInput) {
        if (hosts.has(input.chatId)) return
        const host = startAgentHost({
          chatId: input.chatId,
          root: input.root,
          adapterFactory: engine => new StubEngineAdapter(engine),
          logger: silentLogger,
          checkLock: false,
          connectRetryMs: 20,
        })
        hosts.set(input.chatId, host)
      },
      async stop(chatId: string) {
        hosts.get(chatId)?.hardStop()
        hosts.delete(chatId)
      },
      async isAlive(chatId: string) {
        return hosts.has(chatId)
      },
    }
    const gitMgr = createGitManager({ home: brokerRoot, worktreesDir })
    const scmMgr = createScmManager({ brokerRoot, getGit: () => gitMgr })
    const progressEvents: BrokerEvtBody<'task.setupProgress'>[] = []
    const chat = createChatManager({
      root: brokerRoot,
      home: brokerRoot,
      runtimeProvider: makeFakeRuntimeProvider(),
      launcher,
      git: gitMgr,
      worktreesDir,
      sink: {
        sendEvent: () => true,
        sendTaskSetupProgress: ev => {
          progressEvents.push(ev)
          return true
        },
      },
      getProjectTaskDefaults: p => scmMgr.getProjectTaskDefaults(p),
      isProjectScmBound: p => scmMgr.isProjectScmBound(p),
      resolveTaskRuntimePatch: createTaskRuntimePatchResolver({ scm: scmMgr, taskBridge: null }),
    })
    return {
      chat,
      gitMgr,
      scmMgr,
      progressEvents,
      cleanup: async () => {
        await chat.stop()
        for (const h of hosts.values()) h.hardStop()
      },
    }
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('supports pure-local Git worktree, ff/merge/conflict mergeLocal, and keepBranch archive', async () => {
    const brokerRoot = await makeDir('sh-broker-localgit-')
    const wtRoot = await makeDir('sh-wt-localgit-')
    const repo = await makeDir('sh-repo-localgit-')
    await git(repo, ['init', '-b', 'main'])
    await writeFile(join(repo, 'app.txt'), 'v1\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-m', 'init'])

    const h = createHarness(brokerRoot, wtRoot)
    try {
      const inspected = (await h.chat.dispatch('project.inspect', {
        projectPath: repo,
      })) as ProjectInspectResponse
      expect(inspected.vcsKind).toBe('git-local')
      expect(inspected.hasRemotes).toBe(false)
      expect(inspected.defaultTaskMode).toBe('worktree')

      const created = (await h.chat.dispatch('task.create', {
        opId: 'op-local-1',
        projectPath: repo,
        engine: 'agy',
        workspaceMode: 'auto',
        branch: 'feat/local-ff',
        clientProto: 3,
      })) as TaskCreateResponse
      expect(created.worktree?.branch).toBe('feat/local-ff')
      expect(created.workspace?.vcsKind).toBe('git-local')

      // Check runtime patch & AGY instructions do NOT promote push/PR
      const meta = (await readChatMeta(brokerRoot, created.chatId))!
      const patch = await createTaskRuntimePatchResolver({ scm: h.scmMgr, taskBridge: null })(meta)
      expect(patch?.env.STARHIVE_TASK_DELIVERY_MODE).toBe('local-merge')
      expect(patch?.env.STARHIVE_TASK_DELIVERY_PROMPT).toBe('0')
      const agyInstr = composeAgyInstructions(undefined, undefined, patch?.env)
      expect(agyInstr).toContain('纯本地 Git')
      expect(agyInstr).toContain('切勿执行 push')

      // Make a commit inside worktree
      await writeFile(join(created.worktree!.path, 'app.txt'), 'v2\n')
      await git(created.worktree!.path, ['add', 'app.txt'])
      await git(created.worktree!.path, ['commit', '-m', 'feat: update app'])

      // Unmerged archive returns blocked with hasRemote=false
      const blockedRes = (await h.chat.dispatch('task.archive', {
        chatId: created.chatId,
        force: false,
        clientProto: 3,
      })) as TaskArchiveResponse
      expect(blockedRes.archived).toBe(false)
      if (!blockedRes.archived && blockedRes.blocked.reason === 'not_merged') {
        expect(blockedRes.blocked.hasRemote).toBe(false)
        expect(blockedRes.blocked.aheadOfBase).toBe(1)
      }

      // Local merge + autoArchive succeeds cleanly
      const mergeRes = (await h.chat.dispatch('task.mergeLocal', {
        chatId: created.chatId,
        strategy: 'ff-only',
        autoArchive: true,
      })) as TaskMergeLocalResponse
      expect(mergeRes.merged).toBe(true)
      expect(mergeRes.archived).toBe(true)
      expect(await readFile(join(repo, 'app.txt'), 'utf8')).toBe('v2\n')
      await expect(lstat(created.worktree!.path)).rejects.toMatchObject({ code: 'ENOENT' })

      // Second task: test keepBranch=true archive retains local branch while deleting worktree
      const created2 = (await h.chat.dispatch('task.create', {
        opId: 'op-local-2',
        projectPath: repo,
        engine: 'agy',
        branch: 'feat/keep-me',
        clientProto: 3,
      })) as TaskCreateResponse
      await writeFile(join(created2.worktree!.path, 'extra.txt'), 'keep\n')
      await git(created2.worktree!.path, ['add', 'extra.txt'])
      await git(created2.worktree!.path, ['commit', '-m', 'wip'])

      const keptRes = (await h.chat.dispatch('task.archive', {
        chatId: created2.chatId,
        force: true,
        keepBranch: true,
        clientProto: 3,
      })) as TaskArchiveResponse
      expect(keptRes.archived).toBe(true)
      if (keptRes.archived) {
        expect(keptRes.cleanup.worktreeRemoved).toBe(true)
        expect(keptRes.cleanup.branchDeleted).toBe(false)
        expect(keptRes.cleanup.branchKept).toBe(true)
      }
      const branches = await git(repo, ['branch', '--list', 'feat/keep-me'])
      expect(branches).toContain('feat/keep-me')
    } finally {
      await h.cleanup()
    }
  })

  it('handles empty Git repo (0 commit) with inplace fallback or init-commit upgrade', async () => {
    const brokerRoot = await makeDir('sh-broker-emptygit-')
    const wtRoot = await makeDir('sh-wt-emptygit-')
    const repo = await makeDir('sh-repo-emptygit-')
    await git(repo, ['init', '-b', 'main'])

    const h = createHarness(brokerRoot, wtRoot)
    try {
      const inspected = (await h.chat.dispatch('project.inspect', {
        projectPath: repo,
      })) as ProjectInspectResponse
      expect(inspected.vcsKind).toBe('git-empty')
      expect(inspected.hasCommits).toBe(false)

      // Strategy 1: inplace does not touch git history
      const t1 = (await h.chat.dispatch('task.create', {
        opId: 'op-empty-inplace',
        projectPath: repo,
        engine: 'agy',
        emptyRepoStrategy: 'inplace',
        clientProto: 3,
      })) as TaskCreateResponse
      expect(t1.worktree).toBeUndefined()
      expect(t1.workspace?.mode).toBe('inplace')
      expect(t1.workspace?.vcsKind).toBe('git-empty')
      await h.chat.dispatch('task.archive', { chatId: t1.chatId, force: false, clientProto: 3 })

      // Strategy 2: init-commit creates initial commit and unlocks worktree
      const t2 = (await h.chat.dispatch('task.create', {
        opId: 'op-empty-init',
        projectPath: repo,
        engine: 'agy',
        emptyRepoStrategy: 'init-commit',
        clientProto: 3,
      })) as TaskCreateResponse
      expect(t2.worktree?.baseBranch).toBe('main')
      expect(t2.workspace?.mode).toBe('worktree')
    } finally {
      await h.cleanup()
    }
  })

  it('supports non-Git inplace write lease, manifest diff, Pre-edit Backup rollback, explicit gitInit, and Phase 3 copy isolation', async () => {
    const brokerRoot = await makeDir('sh-broker-nongit-')
    const wtRoot = await makeDir('sh-wt-nongit-')
    const dir = await makeDir('sh-nongit-')
    await writeFile(join(dir, 'hello.txt'), 'line1\nline2\n')
    await writeFile(join(dir, 'remove-me.txt'), 'bye\n')

    const h = createHarness(brokerRoot, wtRoot)
    try {
      // scm.projectGet no longer throws on non-Git dirs
      const scmProj = await h.scmMgr.projectGet(dir)
      expect(scmProj.isGitRepo).toBe(false)
      expect(scmProj.vcsKind).toBe('non-git')

      const inspected = (await h.chat.dispatch('project.inspect', {
        projectPath: dir,
      })) as ProjectInspectResponse
      expect(inspected.vcsKind).toBe('non-git')
      expect(inspected.copyEligible).toBe(true)
      expect(inspected.supportedTaskModes).toEqual(['inplace', 'copy'])

      // 1. Inplace exclusive write lease
      const t1 = (await h.chat.dispatch('task.create', {
        opId: 'op-ng-1',
        projectPath: dir,
        engine: 'agy',
        workspaceMode: 'inplace',
        clientProto: 3,
      })) as TaskCreateResponse
      expect(t1.worktree).toBeUndefined()
      expect(t1.workspace?.mode).toBe('inplace')

      // Second write Task is blocked by INPLACE_LOCKED
      await expect(
        h.chat.dispatch('task.create', {
          opId: 'op-ng-2',
          projectPath: dir,
          engine: 'agy',
          workspaceMode: 'inplace',
          clientProto: 3,
        }),
      ).rejects.toThrow(/INPLACE_LOCKED:/)

      // Readonly Task allowed concurrently
      const roTask = (await h.chat.dispatch('task.create', {
        opId: 'op-ng-ro',
        projectPath: dir,
        engine: 'agy',
        workspaceMode: 'inplace',
        readonly: true,
        clientProto: 3,
      })) as TaskCreateResponse
      expect(roTask.workspace?.readonly).toBe(true)
      await h.chat.dispatch('task.archive', { chatId: roTask.chatId, force: false, clientProto: 3 })

      // 2. Phase 2 Manifest Diff + Pre-edit Backup Rollback
      const fpBefore = await computeDirFingerprint(dir)
      await writeFile(join(dir, 'hello.txt'), 'line1\nline2-edited\n')
      await writeFile(join(dir, 'added.txt'), 'brand new\n')
      await unlink(join(dir, 'remove-me.txt'))
      const fpAfter = await computeDirFingerprint(dir)
      expect(fpAfter).not.toBe(fpBefore)

      const diff = (await h.chat.dispatch('task.nonGitDiff', {
        chatId: t1.chatId,
      })) as TaskNonGitDiffResponse
      expect(diff.mode).toBe('inplace')
      expect(diff.hasBackup).toBe(true)
      expect(diff.files.map(f => `${f.status}:${f.path}`)).toEqual([
        'added:added.txt',
        'modified:hello.txt',
        'deleted:remove-me.txt',
      ])
      expect(diff.patch).toContain('+line2-edited')

      const rb = (await h.chat.dispatch('task.rollback', {
        chatId: t1.chatId,
      })) as TaskRollbackResponse
      expect(rb.restored.sort()).toEqual(['hello.txt', 'remove-me.txt'])
      expect(rb.removed).toEqual(['added.txt'])
      expect(await readFile(join(dir, 'hello.txt'), 'utf8')).toBe('line1\nline2\n')
      expect(await readFile(join(dir, 'remove-me.txt'), 'utf8')).toBe('bye\n')
      await expect(lstat(join(dir, 'added.txt'))).rejects.toMatchObject({ code: 'ENOENT' })

      // Archive releases lease and NEVER deletes project dir
      const arch1 = (await h.chat.dispatch('task.archive', {
        chatId: t1.chatId,
        force: false,
        clientProto: 3,
      })) as TaskArchiveResponse
      expect(arch1.archived).toBe(true)
      if (arch1.archived) {
        expect(arch1.reason).toBe('completed')
        expect(arch1.cleanup.leaseReleased).toBe(true)
      }
      expect((await lstat(dir)).isDirectory()).toBe(true)

      // 3. Phase 3 Controlled Copy Isolation + 3-way conflict detection & apply
      const copyTask = (await h.chat.dispatch('task.create', {
        opId: 'op-ng-copy',
        projectPath: dir,
        engine: 'agy',
        workspaceMode: 'copy',
        clientProto: 3,
      })) as TaskCreateResponse
      expect(copyTask.workspace?.mode).toBe('copy')
      const copyRoot = copyTask.workspace!.rootPath
      expect(copyRoot).not.toBe(dir)

      await writeFile(join(copyRoot, 'hello.txt'), 'copy-version\n')
      await mkdir(join(copyRoot, 'sub'), { recursive: true })
      await writeFile(join(copyRoot, 'sub/new.txt'), 'nested\n')
      // Main dir is still untouched!
      expect(await readFile(join(dir, 'hello.txt'), 'utf8')).toBe('line1\nline2\n')

      const copyDiff = (await h.chat.dispatch('task.nonGitDiff', {
        chatId: copyTask.chatId,
      })) as TaskNonGitDiffResponse
      expect(copyDiff.mode).toBe('copy')
      expect(copyDiff.files.length).toBe(2)

      // Archive without apply blocks with unapplied_copy
      const copyBlocked = (await h.chat.dispatch('task.archive', {
        chatId: copyTask.chatId,
        force: false,
        clientProto: 3,
      })) as TaskArchiveResponse
      expect(copyBlocked.archived).toBe(false)
      if (!copyBlocked.archived) {
        expect(copyBlocked.blocked.reason).toBe('unapplied_copy')
      }

      // Simulate external modification in main dir -> 3-way conflict detected
      await writeFile(join(dir, 'hello.txt'), 'external-edit\n')
      const conflictApply = (await h.chat.dispatch('task.applyCopy', {
        chatId: copyTask.chatId,
        overwriteConflicts: false,
      })) as TaskApplyCopyResponse
      expect(conflictApply.applied).toBe(false)
      expect(conflictApply.conflicts).toEqual(['hello.txt'])

      // Explicit overwrite + autoArchive writes back and deletes copy dir
      const okApply = (await h.chat.dispatch('task.applyCopy', {
        chatId: copyTask.chatId,
        overwriteConflicts: true,
        autoArchive: true,
      })) as TaskApplyCopyResponse
      expect(okApply.applied).toBe(true)
      expect(okApply.archived).toBe(true)
      expect(await readFile(join(dir, 'hello.txt'), 'utf8')).toBe('copy-version\n')
      expect(await readFile(join(dir, 'sub/new.txt'), 'utf8')).toBe('nested\n')
      await expect(lstat(copyRoot)).rejects.toMatchObject({ code: 'ENOENT' })

      // 4. Phase 2 Explicit project.gitInit upgrades non-Git dir -> git-local
      const initRes = (await h.chat.dispatch('project.gitInit', {
        projectPath: dir,
        createInitialCommit: true,
      })) as { initialized: boolean; defaultBranch: string; initialCommitSha?: string }
      expect(initRes.initialized).toBe(true)
      expect(initRes.initialCommitSha).toBeTruthy()
      const afterInit = (await h.chat.dispatch('project.inspect', {
        projectPath: dir,
      })) as ProjectInspectResponse
      expect(afterInit.vcsKind).toBe('git-local')
      expect(afterInit.hasCommits).toBe(true)
    } finally {
      await h.cleanup()
    }
  })

  it(
    'applyCopyWorkspaceToProject 回写 550 个变更文件不因预览 500 条上限而截断',
    async () => {
      const brokerRoot = await makeDir('sh-broker-copy550-')
      const wtRoot = await makeDir('sh-wt-copy550-')
      const projectDir = await makeDir('sh-proj-copy550-')
      await writeFile(join(projectDir, 'seed.txt'), 'seed\n')

      const { copyPath, manifest } = await createCopyWorkspace(wtRoot, projectDir)
      const chatId = 'chat-copy-550'
      await mkdir(join(brokerRoot, 'state', 'chats', chatId), { recursive: true })
      await saveCopyBaseManifest(brokerRoot, chatId, manifest)

      // 在副本目录写入 550 个新文件
      for (let base = 0; base < 550; base += 50) {
        await Promise.all(
          Array.from({ length: 50 }, (_, offset) => {
            const i = base + offset
            return writeFile(join(copyPath, `f-${String(i).padStart(3, '0')}.txt`), `v-${i}\n`)
          }),
        )
      }

      // 默认预览 diff 截断至 500 条并标记 truncated
      const preview = await computeCopyWorkspaceDiff(brokerRoot, chatId, copyPath)
      expect(preview.files).toHaveLength(500)
      expect(preview.truncated).toBe(true)

      // 实际回写必须完整写入全部 550 个文件
      const applied = await applyCopyWorkspaceToProject(brokerRoot, chatId, copyPath)
      expect(applied.applied).toBe(true)
      expect(applied.written).toHaveLength(550)
      expect(await readFile(join(projectDir, 'f-549.txt'), 'utf8')).toBe('v-549\n')
    },
    20_000,
  )

  it('plan 与 explore 在非 Git 与显式 inplace 下统一持有共享读锁且默认 manual 回收，不阻塞并行任务', async () => {
    const brokerRoot = await makeDir('sh-broker-readonly-')
    const wtRoot = await makeDir('sh-wt-readonly-')
    const dir = await makeDir('sh-nongit-readonly-')
    await writeFile(join(dir, 'README.md'), 'hello\n')
    const h = createHarness(brokerRoot, wtRoot)
    try {
      const planAuto = (await h.chat.dispatch('task.create', {
        opId: 'op-plan-auto',
        projectPath: dir,
        engine: 'agy',
        taskIntent: 'plan',
        clientProto: 3,
      })) as TaskCreateResponse
      expect(planAuto.workspace?.mode).toBe('inplace')
      expect(planAuto.workspace?.readonly).toBe(true)
      expect((await readChatMeta(brokerRoot, planAuto.chatId))?.recyclePolicy).toBe('manual')

      const planExplicit = (await h.chat.dispatch('task.create', {
        opId: 'op-plan-explicit',
        projectPath: dir,
        engine: 'agy',
        taskIntent: 'plan',
        workspaceMode: 'inplace',
        clientProto: 3,
      })) as TaskCreateResponse
      expect(planExplicit.workspace?.mode).toBe('inplace')
      expect(planExplicit.workspace?.readonly).toBe(true)

      const exploreTask = (await h.chat.dispatch('task.create', {
        opId: 'op-explore-inplace',
        projectPath: dir,
        engine: 'agy',
        taskIntent: 'explore',
        workspaceMode: 'inplace',
        clientProto: 3,
      })) as TaskCreateResponse
      expect(exploreTask.workspace?.mode).toBe('inplace')
      expect(exploreTask.workspace?.readonly).toBe(true)
      expect((await readChatMeta(brokerRoot, exploreTask.chatId))?.recyclePolicy).toBe('manual')

      // 三个只读共享锁均不产生写锁冲突，且不阻塞后续写任务
      expect(await checkInplaceWriteConflict(brokerRoot, dir)).toEqual([])
      const writeTask = (await h.chat.dispatch('task.create', {
        opId: 'op-write-inplace',
        projectPath: dir,
        engine: 'agy',
        taskIntent: 'execute',
        workspaceMode: 'inplace',
        clientProto: 3,
      })) as TaskCreateResponse
      expect(writeTask.workspace?.mode).toBe('inplace')
      expect(writeTask.workspace?.readonly).toBeUndefined()
      expect((await checkInplaceWriteConflict(brokerRoot, dir)).map(c => c.chatId)).toEqual([
        writeTask.chatId,
      ])

      // 模拟本地未归档 copy 子任务存在未回写改动，非强制归档父 inplace 任务必须阻断（CONFLICT）
      const subCopy = (await h.chat.dispatch('task.create', {
        opId: 'op-sub-copy-block',
        projectPath: dir,
        engine: 'agy',
        workspaceMode: 'copy',
        clientProto: 3,
      })) as TaskCreateResponse
      await writeFile(join(subCopy.workspace!.rootPath, 'dirty.txt'), 'unapplied\n')
      await patchChatMeta(brokerRoot, planAuto.chatId, {
        subtasks: [
          {
            linkId: 'lnk-ng-2',
            target: { nodeId: 'local', chatId: subCopy.chatId, projectPath: dir },
            relation: 'subtask',
            goal: '未回写子任务',
            idempotencyKey: 'idem-ng-2',
            createdAt: new Date().toISOString(),
            snapshot: { archived: false, updatedAt: new Date().toISOString() },
          },
        ],
      })
      await expect(
        h.chat.dispatch('task.archive', {
          chatId: planAuto.chatId,
          force: false,
          clientProto: 3,
        }),
      ).rejects.toThrow(/关联子任务归档失败或存在未合并改动/)
      expect((await readChatMeta(brokerRoot, planAuto.chatId))?.archived).not.toBe(true)
    } finally {
      await h.cleanup()
    }
  })

  it('persists inplaceBranchHealth on explore/plan task creation and injects branch drift warning into adapter prompts', async () => {
    const brokerRoot = await makeDir('sh-broker-branchhealth-')
    const wtRoot = await makeDir('sh-wt-branchhealth-')
    const repo = await makeDir('sh-repo-branchhealth-')
    const bare = await makeDir('sh-bare-branchhealth-')
    await git(bare, ['init', '--bare', '-b', 'main'])
    await git(repo, ['init', '-b', 'main'])
    await writeFile(join(repo, 'app.ts'), 'export const v = 1\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-m', 'init'])
    await git(repo, ['remote', 'add', 'origin', bare])
    await git(repo, ['push', '-u', 'origin', 'main'])
    await git(repo, ['remote', 'set-head', 'origin', 'main'])

    // Create stale branch behind origin/main by 1 commit
    await git(repo, ['checkout', '-b', 'feat/stale'])
    await git(repo, ['checkout', 'main'])
    await writeFile(join(repo, 'app.ts'), 'export const v = 2\n')
    await git(repo, ['add', 'app.ts'])
    await git(repo, ['commit', '-m', 'v2'])
    await git(repo, ['push', 'origin', 'main'])
    await git(repo, ['checkout', 'feat/stale'])

    const h = createHarness(brokerRoot, wtRoot)
    try {
      const created = (await h.chat.dispatch('task.create', {
        opId: 'op-explore-drifted',
        projectPath: repo,
        engine: 'agy',
        taskIntent: 'explore',
        workspaceMode: 'inplace',
        clientProto: 3,
      })) as TaskCreateResponse

      expect(created.workspace?.mode).toBe('inplace')
      expect(created.workspace?.inplaceBranchHealth).toMatchObject({
        currentBranch: 'feat/stale',
        defaultBranch: 'main',
        isDetached: false,
        behindDefaultBranch: 1,
        dirty: false,
      })

      const meta = (await readChatMeta(brokerRoot, created.chatId))!
      const patch = await createTaskRuntimePatchResolver({ scm: h.scmMgr, taskBridge: null })(meta)
      expect(patch?.env.STARHIVE_TASK_INPLACE_BRANCH).toBe('feat/stale')
      expect(patch?.env.STARHIVE_TASK_DEFAULT_BRANCH).toBe('main')
      expect(patch?.env.STARHIVE_TASK_INPLACE_BEHIND).toBe('1')

      const appendPrompt = resolveTaskAppendPrompt({ env: patch!.env })
      expect(appendPrompt).toContain('主目录分支偏差告警')
      expect(appendPrompt).toContain('feat/stale')
      expect(appendPrompt).toContain('git show origin/main:<path>')

      const agyInstr = composeAgyInstructions(undefined, undefined, patch?.env)
      expect(agyInstr).toContain('主目录分支偏差告警')
      expect(agyInstr).toContain('git show origin/main:<path>')
    } finally {
      await h.cleanup()
    }
  })

  it('auto-mounts readonly detached worktree at origin/master when main dir drifts, archives cleanly, supports promotion, and prunes orphans', async () => {
    const brokerRoot = await makeDir('sh-broker-ro-wt-')
    const wtRoot = await makeDir('sh-wt-ro-wt-')
    const repo = await makeDir('sh-repo-ro-wt-')
    const bare = await makeDir('sh-bare-ro-wt-')
    await git(bare, ['init', '--bare', '-b', 'master'])
    await git(repo, ['init', '-b', 'master'])
    await writeFile(join(repo, 'version.txt'), 'v0\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-m', 'v0'])
    await git(repo, ['remote', 'add', 'origin', bare])
    await git(repo, ['push', '-u', 'origin', 'master'])
    await git(repo, ['remote', 'set-head', 'origin', 'master'])

    // Create stale branch and advance origin/master by 10 commits
    await git(repo, ['checkout', '-b', 'feat/old-branch'])
    await git(repo, ['checkout', 'master'])
    for (let i = 1; i <= 10; i += 1) {
      await writeFile(join(repo, 'version.txt'), `v${i}\n`)
      await git(repo, ['add', 'version.txt'])
      await git(repo, ['commit', '-m', `commit ${i}`])
    }
    await git(repo, ['push', 'origin', 'master'])
    const latestOriginSha = (await git(repo, ['rev-parse', 'origin/master'])).trim()
    await git(repo, ['checkout', 'feat/old-branch'])
    expect(await readFile(join(repo, 'version.txt'), 'utf8')).toBe('v0\n')
    const branchesBefore = (await git(repo, ['branch', '--format=%(refname:short)'])).trim().split('\n').sort()

    const h = createHarness(brokerRoot, wtRoot)
    try {
      // 1. Unattended readonly explore task -> detached worktree at latest origin/master
      const created = (await h.chat.dispatch('task.create', {
        opId: 'op-ro-detached-1',
        projectPath: repo,
        engine: 'agy',
        taskIntent: 'explore',
        workspaceMode: 'auto',
        recyclePolicy: 'on_stage_done',
        clientProto: 3,
      })) as TaskCreateResponse

      expect(created.workspace?.mode).toBe('worktree')
      expect(created.workspace?.readonly).toBe(true)
      expect(created.workspace?.detachedWorktree).toBe(true)
      expect(created.workspace?.baseCommitSha).toBe(latestOriginSha)
      expect(created.baseCommitSha).toBe(latestOriginSha)
      expect(created.worktree?.detached).toBe(true)
      expect(created.worktree?.headSha).toBe(latestOriginSha)

      const roPath = created.worktree!.path
      expect(await readFile(join(roPath, 'version.txt'), 'utf8')).toBe('v10\n')
      // Main directory remains untouched on feat/old-branch and no new local branches exist
      expect(await readFile(join(repo, 'version.txt'), 'utf8')).toBe('v0\n')
      expect((await git(repo, ['branch', '--format=%(refname:short)'])).trim().split('\n').sort()).toEqual(branchesBefore)

      // Runtime patch skips taskBridge/sudoBridge and injects detached readonly env + prompt note
      const meta = (await readChatMeta(brokerRoot, created.chatId))!
      const patch = await createTaskRuntimePatchResolver({ scm: h.scmMgr, taskBridge: null })(meta)
      expect(patch?.env.STARHIVE_TASK_DELIVERY_MODE).toBe('none')
      expect(patch?.env.STARHIVE_TASK_DETACHED_READONLY).toBe('1')
      expect(patch?.env.STARHIVE_TASK_BASE_COMMIT).toBe(latestOriginSha)
      expect(patch?.env.STARHIVE_TASK_BRIDGE_SOCKET).toBeUndefined()
      expect(resolveTaskAppendPrompt({ env: patch!.env })).toContain('只读快照工作区')

      // Archive without force succeeds (no not_merged block), removes worktree, skips branchDelete
      const archived = (await h.chat.dispatch('task.archive', {
        chatId: created.chatId,
        force: false,
      })) as TaskArchiveResponse
      expect(archived.archived).toBe(true)
      if (archived.archived) {
        expect(archived.reason).toBe('completed')
        expect(archived.cleanup.worktreeRemoved).toBe(true)
        expect(archived.cleanup.branchDeleted).toBe(false)
      }
      await expect(lstat(roPath)).rejects.toThrow()

      // 2. Tainted Plan Task on drifted repo -> detached readonly worktree, then human-confirmed promote to writable branch worktree
      const tainted = (await h.chat.dispatch('task.create', {
        opId: 'op-taint-detached-1',
        projectPath: repo,
        engine: 'agy',
        taskIntent: 'plan',
        workspaceMode: 'auto',
        sourceTrust: 'untrusted',
        taintSources: ['issue:#99'],
        clientProto: 3,
      })) as TaskCreateResponse
      expect(tainted.workspace?.mode).toBe('worktree')
      expect(tainted.workspace?.readonly).toBe(true)
      expect(tainted.worktree?.detached).toBe(true)
      const taintedRoPath = tainted.worktree!.path
      expect(await readFile(join(taintedRoPath, 'version.txt'), 'utf8')).toBe('v10\n')

      const promoted = (await h.chat.dispatch('task.promoteWorkspace', {
        chatId: tainted.chatId,
        targetMode: 'worktree',
        humanConfirmed: true,
      })) as TaskPromoteWorkspaceResponse
      expect(promoted.promoted).toBe(true)
      if (promoted.promoted) {
        expect(promoted.worktree?.branch).toMatch(/^task\//)
        expect(promoted.worktree?.path).not.toBe(taintedRoPath)
        expect(promoted.taskIntent).toBe('execute')
      }
      // Old readonly detached worktree is cleaned up after promotion
      await expect(lstat(taintedRoPath)).rejects.toThrow()

      // 3. Orphan ro-* cleanup removes stale unreferenced ro-* directories
      const orphanRo = await h.gitMgr.worktreeCreate({
        root: repo,
        baseRef: 'master',
        detached: true,
        fetchRemote: false,
      })
      const pastDate = new Date(Date.now() - 20 * 60 * 1000)
      await utimes(orphanRo.path, pastDate, pastDate)
      const pruned = await pruneOrphanReadonlyWorktrees({
        root: brokerRoot,
        worktreesDir: wtRoot,
        git: h.gitMgr,
        nowMs: Date.now(),
      })
      expect(pruned.prunedPaths).toContain(orphanRo.path)
      await expect(lstat(orphanRo.path)).rejects.toThrow()
    } finally {
      await h.cleanup()
    }
  })

  it('HostTaskBridge.createTask preserves workspaceMode=auto for explore/plan and triggers readonly detached worktree on behind main dir or cronScout', async () => {
    const brokerRoot = await makeDir('sh-broker-bridge-ro-')
    const wtRoot = await makeDir('sh-wt-bridge-ro-')
    const repo = await makeDir('sh-repo-bridge-ro-')
    const bare = await makeDir('sh-bare-bridge-ro-')
    await git(bare, ['init', '--bare', '-b', 'master'])
    await git(repo, ['init', '-b', 'master'])
    await writeFile(join(repo, 'version.txt'), 'v0\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-m', 'v0'])
    await git(repo, ['remote', 'add', 'origin', bare])
    await git(repo, ['push', '-u', 'origin', 'master'])
    await git(repo, ['remote', 'set-head', 'origin', 'master'])

    const h = createHarness(brokerRoot, wtRoot)
    const bridge = new HostTaskBridge({
      brokerRoot,
      getChat: () => h.chat,
      getGit: () => h.gitMgr,
      getScm: () => h.scmMgr,
      listManagedProjects: () => [repo],
    })

    try {
      // 1. Healthy main dir on latest origin/master: interactive plan stays inplace
      const healthyPlan = await bridge.createTask({
        projectPath: repo,
        title: 'Healthy Plan',
        prompt: 'review design',
        engine: 'agy',
        taskIntent: 'plan',
      })
      expect(healthyPlan.workspaceMode).toBe('inplace')
      const healthyMeta = await readChatMeta(brokerRoot, healthyPlan.chatId)
      expect(healthyMeta?.workspace?.mode).toBe('inplace')
      expect(healthyMeta?.workspace?.readonly).toBe(true)
      expect(healthyMeta?.worktree).toBeUndefined()
      await h.chat.dispatch('task.archive', { chatId: healthyPlan.chatId, force: true })

      // 2. Healthy main dir + cronScout=true (unattended scheduled scout): mounts readonly detached worktree
      const cronScout = await bridge.createTask({
        projectPath: repo,
        title: 'Scheduled Scout',
        prompt: 'daily code review',
        engine: 'agy',
        taskIntent: 'explore',
        workspaceMode: 'auto',
        cronScout: true,
        cronActionMode: 'plan',
      })
      expect(cronScout.workspaceMode).toBe('worktree')
      const cronMeta = await readChatMeta(brokerRoot, cronScout.chatId)
      expect(cronMeta?.cronScout).toBe(true)
      expect(cronMeta?.cronActionMode).toBe('plan')
      expect(cronMeta?.workspace?.readonly).toBe(true)
      expect(cronMeta?.workspace?.detachedWorktree).toBe(true)
      expect(cronMeta?.worktree?.detached).toBe(true)
      await h.chat.dispatch('task.archive', { chatId: cronScout.chatId, force: false })

      // 3. Advance origin/master while main dir stays behind on master (commit v0)
      const secondClone = await makeDir('sh-repo-bridge-push-')
      await git(secondClone, ['clone', bare, '.'])
      await git(secondClone, ['config', 'user.email', 'test@example.com'])
      await git(secondClone, ['config', 'user.name', 'Test'])
      await writeFile(join(secondClone, 'version.txt'), 'v2\n')
      await git(secondClone, ['add', 'version.txt'])
      await git(secondClone, ['commit', '-m', 'v2'])
      await git(secondClone, ['push', 'origin', 'master'])
      await git(repo, ['fetch', 'origin'])
      const latestOriginSha = (await git(repo, ['rev-parse', 'origin/master'])).trim()

      // Interactive plan via HostTaskBridge on behind main dir -> auto-mounts readonly detached worktree at origin/master
      const behindPlan = await bridge.createTask({
        projectPath: repo,
        title: 'Behind Main Plan',
        prompt: 'analyze latest code',
        engine: 'agy',
        taskIntent: 'plan',
        workspaceMode: 'auto',
        readonly: true,
      })
      expect(behindPlan.workspaceMode).toBe('worktree')
      const behindMeta = await readChatMeta(brokerRoot, behindPlan.chatId)
      expect(behindMeta?.workspace?.detachedWorktree).toBe(true)
      expect(behindMeta?.workspace?.baseCommitSha).toBe(latestOriginSha)
      expect(await readFile(join(behindMeta!.worktree!.path, 'version.txt'), 'utf8')).toBe('v2\n')
      expect(await readFile(join(repo, 'version.txt'), 'utf8')).toBe('v0\n')
      await h.chat.dispatch('task.archive', { chatId: behindPlan.chatId, force: false })

      // 4. Explicit workspaceMode='inplace' still honors inplace even when behind
      const explicitInplace = await bridge.createTask({
        projectPath: repo,
        title: 'Explicit Inplace',
        prompt: 'read local checkout',
        engine: 'agy',
        taskIntent: 'plan',
        workspaceMode: 'inplace',
      })
      expect(explicitInplace.workspaceMode).toBe('inplace')
      await h.chat.dispatch('task.archive', { chatId: explicitInplace.chatId, force: true })
    } finally {
      await h.cleanup()
    }
  })

  it('blocks copy-mode archive after partial apply or post-apply edits, and keeps non-git auto explore/plan in readonly inplace despite defaultTaskMode=copy', async () => {
    const brokerRoot = await makeDir('sh-broker-p0-')
    const wtRoot = await makeDir('sh-wt-p0-')
    const proj = await makeDir('sh-proj-p0-')
    await writeFile(join(proj, 'a.txt'), 'a0\n')
    await writeFile(join(proj, 'b.txt'), 'b0\n')

    const h = createHarness(brokerRoot, wtRoot)
    try {
      await h.scmMgr.projectPut(proj, {
        remoteName: 'origin',
        ciMonitorEnabled: false,
        defaultTaskMode: 'copy',
      })

      // 1. explore / plan on non-git + auto should stay in inplace(readonly), not copy
      for (const intent of ['explore', 'plan'] as const) {
        const ro = (await h.chat.dispatch('task.create', {
          opId: `op-ro-${intent}`,
          projectPath: proj,
          engine: 'agy',
          taskIntent: intent,
          workspaceMode: 'auto',
          clientProto: 3,
        })) as TaskCreateResponse
        expect(ro.workspace?.mode).toBe('inplace')
        expect(ro.workspace?.readonly).toBe(true)
        await h.chat.dispatch('task.archive', { chatId: ro.chatId, force: true })
      }

      // 2. execute on non-git + auto respects defaultTaskMode='copy'
      const copyTask = (await h.chat.dispatch('task.create', {
        opId: 'op-exec-copy',
        projectPath: proj,
        engine: 'agy',
        workspaceMode: 'auto',
        clientProto: 3,
      })) as TaskCreateResponse
      expect(copyTask.workspace?.mode).toBe('copy')
      const copyDir = copyTask.workspace!.rootPath

      // Edit a.txt & b.txt, apply only a.txt -> archive must still block on b.txt
      await writeFile(join(copyDir, 'a.txt'), 'a1\n')
      await writeFile(join(copyDir, 'b.txt'), 'b1\n')
      const partialApply = (await h.chat.dispatch('task.applyCopy', {
        chatId: copyTask.chatId,
        paths: ['a.txt'],
      })) as TaskApplyCopyResponse
      expect(partialApply.applied).toBe(true)
      const blockedPartial = (await h.chat.dispatch('task.archive', {
        chatId: copyTask.chatId,
        force: false,
      })) as TaskArchiveResponse
      expect(blockedPartial.archived).toBe(false)
      if (!blockedPartial.archived) {
        expect(blockedPartial.blocked).toEqual({ reason: 'unapplied_copy', changedFiles: 1 })
      }

      // Apply b.txt, then edit a.txt again -> archive must still block
      await h.chat.dispatch('task.applyCopy', { chatId: copyTask.chatId })
      await writeFile(join(copyDir, 'a.txt'), 'a2\n')
      const blockedPostEdit = (await h.chat.dispatch('task.archive', {
        chatId: copyTask.chatId,
        force: false,
      })) as TaskArchiveResponse
      expect(blockedPostEdit.archived).toBe(false)
      if (!blockedPostEdit.archived) {
        expect(blockedPostEdit.blocked).toEqual({ reason: 'unapplied_copy', changedFiles: 1 })
      }

      // Apply again -> archive succeeds
      await h.chat.dispatch('task.applyCopy', { chatId: copyTask.chatId })
      const archived = (await h.chat.dispatch('task.archive', {
        chatId: copyTask.chatId,
        force: false,
      })) as TaskArchiveResponse
      expect(archived.archived).toBe(true)
      expect(await readFile(join(proj, 'a.txt'), 'utf8')).toBe('a2\n')
    } finally {
      await h.cleanup()
    }
  })

  it('supports streaming sha256File, .starhiveignore, .svn/.hg ignore, symlinkIgnoredDeps safe cleanup, and unified task.diff', async () => {
    const base = await makeDir('starhive-phase1-')
    const wtDir = join(base, 'worktrees')
    const h = createHarness(base, wtDir)
    try {
      expect(MANIFEST_MAX_FILES).toBe(20_000)

      const proj = join(base, 'non-git-phase1')
      await mkdir(join(proj, 'src'), { recursive: true })
      await mkdir(join(proj, '.svn'), { recursive: true })
      await mkdir(join(proj, '.hg'), { recursive: true })
      await mkdir(join(proj, 'ignored-dir'), { recursive: true })
      await mkdir(join(proj, 'node_modules', 'pkg-a'), { recursive: true })
      await writeFile(join(proj, '.starhiveignore'), '# comment\n*.log\nignored-dir/\nsrc/skip-*.txt\n')
      await writeFile(join(proj, 'src', 'main.ts'), 'export const x = 1\n')
      await writeFile(join(proj, 'src', 'skip-secret.txt'), 'ignored\n')
      await writeFile(join(proj, 'debug.log'), 'noisy\n')
      await writeFile(join(proj, '.svn', 'entries'), 'svn-meta\n')
      await writeFile(join(proj, '.hg', 'dirstate'), 'hg-meta\n')
      await writeFile(join(proj, 'ignored-dir', 'a.txt'), 'ignored\n')
      await writeFile(join(proj, 'node_modules', 'pkg-a', 'index.js'), 'module.exports = 42\n')

      // 1. Streaming sha256File + .starhiveignore + .svn/.hg exclusion
      const scanned = await scanNonGitDirectory(proj)
      const relPaths = scanned.entries.map(e => e.relPath).sort()
      expect(relPaths).toEqual(['.starhiveignore', 'src/main.ts'])
      const hash1 = await sha256File(join(proj, 'src', 'main.ts'))
      expect(hash1).toMatch(/^[a-f0-9]{64}$/)

      // 2. symlinkIgnoredDeps creates top-level symlink and removeCopyWorkspace never deletes main node_modules
      const { copyPath, manifest } = await createCopyWorkspace(wtDir, proj, {
        symlinkIgnoredDeps: true,
      })
      expect(manifest.symlinkedDeps).toEqual(['node_modules'])
      const linkStat = await lstat(join(copyPath, 'node_modules'))
      expect(linkStat.isSymbolicLink()).toBe(true)
      expect(await readFile(join(copyPath, 'node_modules', 'pkg-a', 'index.js'), 'utf8')).toBe(
        'module.exports = 42\n',
      )

      const removed = await removeCopyWorkspace(base, null, wtDir, copyPath)
      expect(removed).toBe(true)
      // Main project's node_modules MUST remain intact
      expect(await readFile(join(proj, 'node_modules', 'pkg-a', 'index.js'), 'utf8')).toBe(
        'module.exports = 42\n',
      )

      // 3. Unified task.diff + collectTaskChangedFiles work on non-git copy Task
      const copyTask = (await h.chat.dispatch('task.create', {
        opId: 'op-unified-diff-copy',
        projectPath: proj,
        engine: 'agy',
        workspaceMode: 'copy',
        clientProto: 3,
      })) as TaskCreateResponse
      await writeFile(join(copyTask.workspace!.rootPath, 'src', 'main.ts'), 'export const x = 2\n')
      await writeFile(join(copyTask.workspace!.rootPath, 'src', 'added.ts'), 'export const y = 3\n')

      const unifiedDiff = (await h.chat.dispatch('task.diff', {
        chatId: copyTask.chatId,
      })) as TaskDiffResponse
      expect(unifiedDiff.mode).toBe('copy')
      expect(unifiedDiff.vcsKind).toBe('non-git')
      expect(unifiedDiff.files.map(f => f.path)).toEqual(['src/added.ts', 'src/main.ts'])
      expect(unifiedDiff.patch).toContain('+export const x = 2')

      const meta = (await readChatMeta(base, copyTask.chatId))!
      const changedFiles = await collectTaskChangedFiles(meta, null, base)
      expect(changedFiles).toEqual(['src/added.ts', 'src/main.ts'])
    } finally {
      await h.cleanup()
      await rm(base, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('guards apply-copy high-risk paths & conflicts, retains 24h archived backup on auto-recycle, and injects unified non-Git prompts', async () => {
    const base = await makeDir('starhive-phase2-')
    const wtDir = join(base, 'worktrees')
    const h = createHarness(base, wtDir)
    try {
      const proj = join(base, 'non-git-phase2')
      await mkdir(join(proj, '.github', 'workflows'), { recursive: true })
      await writeFile(join(proj, 'app.txt'), 'v1\n')
      await writeFile(join(proj, '.github', 'workflows', 'ci.yml'), 'name: ci\n')

      // 1. autoApplyCopy=true + high-risk path -> blocked with structured reason
      const copyTask = (await h.chat.dispatch('task.create', {
        opId: 'op-p2-copy-risk',
        projectPath: proj,
        engine: 'agy',
        workspaceMode: 'copy',
        autoApplyCopy: true,
        clientProto: 3,
      })) as TaskCreateResponse
      expect(copyTask.workspace?.autoApplyCopy).toBe(true)
      await writeFile(join(copyTask.workspace!.rootPath, '.github', 'workflows', 'ci.yml'), 'name: hacked\n')
      await writeFile(join(copyTask.workspace!.rootPath, 'app.txt'), 'v2\n')

      const blockedRisk = (await h.chat.dispatch('task.applyCopy', {
        chatId: copyTask.chatId,
      })) as TaskApplyCopyResponse
      expect(blockedRisk.applied).toBe(false)
      expect(blockedRisk.blockedReason).toBe('high_risk_paths')
      expect(blockedRisk.highRiskMatchedPaths).toEqual(['.github/workflows/ci.yml'])
      expect(await readFile(join(proj, '.github', 'workflows', 'ci.yml'), 'utf8')).toBe('name: ci\n')

      // 2. Non-high-risk path with 3-way conflict -> autoApply blocks overwrite even if overwriteConflicts=true
      await writeFile(join(proj, 'app.txt'), 'external-edit\n')
      const blockedConflict = (await h.chat.dispatch('task.applyCopy', {
        chatId: copyTask.chatId,
        paths: ['app.txt'],
        overwriteConflicts: true,
        autoApply: true,
      })) as TaskApplyCopyResponse
      expect(blockedConflict.applied).toBe(false)
      expect(blockedConflict.blockedReason).toBe('conflicts')
      expect(blockedConflict.conflicts).toEqual(['app.txt'])
      expect(await readFile(join(proj, 'app.txt'), 'utf8')).toBe('external-edit\n')

      // Manual explicit override (autoApply=false) succeeds
      const manualOk = (await h.chat.dispatch('task.applyCopy', {
        chatId: copyTask.chatId,
        paths: ['app.txt'],
        overwriteConflicts: true,
        autoApply: false,
      })) as TaskApplyCopyResponse
      expect(manualOk.applied).toBe(true)
      expect(await readFile(join(proj, 'app.txt'), 'utf8')).toBe('v2\n')

      // 3. Unified non-Git runtime patch & prompt injection (all engines)
      const patchResolver = createTaskRuntimePatchResolver({ scm: null, taskBridge: null })
      const copyMeta = (await readChatMeta(base, copyTask.chatId))!
      const copyPatch = await patchResolver(copyMeta)
      expect(copyPatch?.env.STARHIVE_TASK_DELIVERY_MODE).toBe('apply-copy')
      const copyPrompt = resolveTaskAppendPrompt({ env: copyPatch!.env, taskDeliveryBrief: 'PR BRIEF' })
      expect(copyPrompt).toContain('非 Git 隔离副本工作区')
      expect(copyPrompt).not.toContain('PR BRIEF')
      const agyCopyPrompt = composeAgyInstructions('base', undefined, copyPatch!.env, 'PR BRIEF')
      expect(agyCopyPrompt).toContain('非 Git 隔离副本工作区')
      expect(agyCopyPrompt).not.toContain('PR BRIEF')

      // 4. Auto-recycled inplace write task retains 24h archived backup, supports rollback, and prunes after 24h
      const projInplace = join(base, 'non-git-inplace-24h')
      await mkdir(projInplace, { recursive: true })
      await writeFile(join(projInplace, 'note.txt'), 'before\n')
      const inplaceTask = (await h.chat.dispatch('task.create', {
        opId: 'op-p2-inplace-24h',
        projectPath: projInplace,
        engine: 'codex',
        workspaceMode: 'inplace',
        clientProto: 3,
      })) as TaskCreateResponse
      const inplaceMeta = (await readChatMeta(base, inplaceTask.chatId))!
      const inplacePatch = await patchResolver(inplaceMeta)
      expect(inplacePatch?.env.STARHIVE_TASK_DELIVERY_MODE).toBe('inplace-direct')
      expect(resolveTaskAppendPrompt({ env: inplacePatch!.env })).toContain('非 Git 项目主目录工作区')

      await writeFile(join(projInplace, 'note.txt'), 'after\n')
      const autoArchived = (await h.chat.dispatch('task.archive', {
        chatId: inplaceTask.chatId,
        origin: 'event',
        clientProto: 3,
      })) as TaskArchiveResponse
      expect(autoArchived.archived).toBe(true)
      if (autoArchived.archived) expect(autoArchived.reason).toBe('auto_recycled')

      const backupMeta = await readArchivedBackupMeta(base, inplaceTask.chatId)
      expect(backupMeta).not.toBeNull()
      expect(Date.parse(backupMeta!.expiresAt) - Date.parse(backupMeta!.archivedAt)).toBe(ARCHIVED_BACKUP_TTL_MS)

      // Rollback still works within 24h by reading from archived-backups
      const rolled = (await h.chat.dispatch('task.rollback', {
        chatId: inplaceTask.chatId,
      })) as TaskRollbackResponse
      expect(rolled.restored).toEqual(['note.txt'])
      expect(await readFile(join(projInplace, 'note.txt'), 'utf8')).toBe('before\n')

      // Prune keeps unexpired, removes expired (>24h)
      const keepRes = await pruneExpiredArchivedBackups(base, Date.parse(backupMeta!.archivedAt) + 1000)
      expect(keepRes.kept).toContain(inplaceTask.chatId)
      const pruneRes = await pruneExpiredArchivedBackups(base, Date.parse(backupMeta!.expiresAt) + 1000)
      expect(pruneRes.pruned).toContain(inplaceTask.chatId)
      expect(await readArchivedBackupMeta(base, inplaceTask.chatId)).toBeNull()

      // Manual archive cleans up snapshot immediately without writing archived-backups
      const manualTask = (await h.chat.dispatch('task.create', {
        opId: 'op-p2-inplace-manual',
        projectPath: projInplace,
        engine: 'codex',
        workspaceMode: 'inplace',
        clientProto: 3,
      })) as TaskCreateResponse
      const manualArchived = (await h.chat.dispatch('task.archive', {
        chatId: manualTask.chatId,
        clientProto: 3,
      })) as TaskArchiveResponse
      expect(manualArchived.archived).toBe(true)
      if (manualArchived.archived) expect(manualArchived.reason).toBe('completed')
      expect(await readArchivedBackupMeta(base, manualTask.chatId)).toBeNull()
    } finally {
      await h.cleanup()
      await rm(base, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('detects same-size same-mtimeMs (racy-clean) overwrites in copy and inplace non-Git diffs while preserving fast path for older files', async () => {
    const brokerRoot = await makeDir('sh-broker-racy-')
    const wtRoot = await makeDir('sh-wt-racy-')
    const projDir = await makeDir('sh-proj-racy-')

    const oldFile = join(projDir, 'old.txt')
    const freshFile = join(projDir, 'fresh.txt')
    await writeFile(oldFile, 'older\n')
    await writeFile(freshFile, 'hello\n')
    const oldDate = new Date(Date.now() - 60_000)
    await utimes(oldFile, oldDate, oldDate)

    // 1. Copy workspace: fresh same-size overwrite with locked mtimeMs must be detected
    const { copyPath, manifest } = await createCopyWorkspace(wtRoot, projDir)
    const copyChatId = 'chat-racy-copy'
    await mkdir(join(brokerRoot, 'state', 'chats', copyChatId), { recursive: true })
    await saveCopyBaseManifest(brokerRoot, copyChatId, manifest)

    // Older source mtime is preserved so unchanged old file still hits fast path
    const copyOldEntry = manifest.files['old.txt']!
    const createdMs = Date.parse(manifest.createdAt)
    expect(copyOldEntry.mtimeMs).toBeLessThanOrEqual(createdMs - RACY_MTIME_WINDOW_MS)
    expect(canSkipHashByMtime({ size: copyOldEntry.size, mtimeMs: copyOldEntry.mtimeMs! }, copyOldEntry, createdMs)).toBe(true)

    const copyFreshPath = join(copyPath, 'fresh.txt')
    const baseCopyMtime = new Date(manifest.files['fresh.txt']!.mtimeMs!)
    await writeFile(copyFreshPath, 'dirty\n')
    await utimes(copyFreshPath, baseCopyMtime, baseCopyMtime)

    const copyDiff = await computeCopyWorkspaceDiff(brokerRoot, copyChatId, copyPath)
    expect(copyDiff.files.map(f => `${f.status}:${f.path}`)).toEqual(['modified:fresh.txt'])

    // After applyCopyWorkspaceToProject, updatedAt refreshes baseline and protects immediate same-mtimeMs re-edits
    const applied = await applyCopyWorkspaceToProject(brokerRoot, copyChatId, copyPath)
    expect(applied.applied).toBe(true)
    const updatedManifest = (await readCopyBaseManifest(brokerRoot, copyChatId))!
    expect(updatedManifest.updatedAt).toBeTruthy()
    const appliedMtime = new Date(updatedManifest.files['fresh.txt']!.mtimeMs!)
    await writeFile(copyFreshPath, 'final\n')
    await utimes(copyFreshPath, appliedMtime, appliedMtime)

    const postApplyDiff = await computeCopyWorkspaceDiff(brokerRoot, copyChatId, copyPath)
    expect(postApplyDiff.files.map(f => `${f.status}:${f.path}`)).toEqual(['modified:fresh.txt'])

    // 2. Inplace non-Git snapshot: fresh same-size overwrite with locked mtimeMs must be detected
    const inplaceDir = await makeDir('sh-inplace-racy-')
    const inplaceFile = join(inplaceDir, 'note.txt')
    await writeFile(inplaceFile, 'hello\n')
    const inplaceChatId = 'chat-racy-inplace'
    await mkdir(join(brokerRoot, 'state', 'chats', inplaceChatId), { recursive: true })
    const inplaceManifest = await captureNonGitBaseline(brokerRoot, inplaceChatId, inplaceDir)

    const baseInplaceMtime = new Date(inplaceManifest.files['note.txt']!.mtimeMs)
    await writeFile(inplaceFile, 'dirty\n')
    await utimes(inplaceFile, baseInplaceMtime, baseInplaceMtime)

    const inplaceDiff = await computeInplaceNonGitDiff(brokerRoot, inplaceChatId, inplaceDir)
    expect(inplaceDiff.files.map(f => `${f.status}:${f.path}`)).toEqual(['modified:note.txt'])
  })

  it('blocks ancestor symlink escape in copy apply & inplace rollback, preserves partial racy window, and guards reopen/intent/readonly send', async () => {
    const base = await makeDir('sh-nongit-hardening-')
    const outside = await makeDir('sh-outside-secret-')
    const proj = await makeDir('sh-proj-hardening-')
    await writeFile(join(proj, 'a.txt'), 'alpha\n')
    await writeFile(join(proj, 'racy.txt'), 'hello\n')
    await writeFile(join(outside, 'victim.txt'), 'keep\n')

    const wtDir = join(base, 'worktrees')
    const h = createHarness(base, wtDir)
    try {
      await h.scmMgr.projectPut(proj, {
        remoteName: 'origin',
        ciMonitorEnabled: false,
        defaultTaskMode: 'copy',
        symlinkIgnoredDeps: true,
        autoApplyCopy: true,
      })
      // P0-1: project.inspect respects project defaultTaskMode='copy'
      const inspected = (await h.chat.dispatch('project.inspect', {
        projectPath: proj,
      })) as ProjectInspectResponse
      expect(inspected.defaultTaskMode).toBe('copy')

      // P0-3 + P1-5 + E2E #4: copy workspace ancestor symlink block, partial apply does not set appliedCopyAt or drop racy window
      const copyTask = (await h.chat.dispatch('task.create', {
        opId: 'op-hardening-copy',
        projectPath: proj,
        engine: 'agy',
        workspaceMode: 'copy',
        clientProto: 3,
      })) as TaskCreateResponse
      const copyRoot = copyTask.workspace!.rootPath
      const baseManifest = (await readCopyBaseManifest(base, copyTask.chatId))!

      // Equal-length same-mtime overwrite inside racy window on racy.txt + edit on a.txt
      const racyMtime = new Date(baseManifest.files['racy.txt']!.mtimeMs!)
      await writeFile(join(copyRoot, 'racy.txt'), 'dirty\n')
      await utimes(join(copyRoot, 'racy.txt'), racyMtime, racyMtime)
      await writeFile(join(copyRoot, 'a.txt'), 'alpha-v2\n')

      // Partial apply on a.txt only -> must NOT set appliedCopyAt and must keep racy.txt detectable
      const partialRes = (await h.chat.dispatch('task.applyCopy', {
        chatId: copyTask.chatId,
        paths: ['a.txt'],
      })) as TaskApplyCopyResponse
      expect(partialRes.applied).toBe(true)
      const metaAfterPartial = (await readChatMeta(base, copyTask.chatId))!
      expect(metaAfterPartial.workspace?.appliedCopyAt).toBeUndefined()
      const diffAfterPartial = await computeCopyWorkspaceDiff(base, copyTask.chatId, copyRoot)
      expect(diffAfterPartial.files.map(f => f.path)).toContain('racy.txt')

      // Ancestor symlink in main project: link -> outside; copy writes link/victim.txt
      await symlink(outside, join(proj, 'link'), 'dir')
      await mkdir(join(copyRoot, 'link'), { recursive: true })
      await writeFile(join(copyRoot, 'link', 'victim.txt'), 'pwned\n')
      const escapeRes = (await h.chat.dispatch('task.applyCopy', {
        chatId: copyTask.chatId,
        paths: ['link/victim.txt'],
        overwriteConflicts: true,
        autoApply: false,
      })) as TaskApplyCopyResponse
      expect(escapeRes.applied).toBe(false)
      expect(escapeRes.conflicts).toContain('link/victim.txt')
      expect(await readFile(join(outside, 'victim.txt'), 'utf8')).toBe('keep\n')

      // P1-4 + P0-5 + P1-3: inplace setIntent('explore') downgrades lease, readonly execute blocks chat.send, archived rollback checks write lock
      const inplaceTask = (await h.chat.dispatch('task.create', {
        opId: 'op-hardening-inplace',
        projectPath: proj,
        engine: 'agy',
        workspaceMode: 'inplace',
        clientProto: 3,
      })) as TaskCreateResponse
      await h.chat.dispatch('task.setIntent', {
        chatId: inplaceTask.chatId,
        taskIntent: 'explore',
      })
      // After downgrading to explore(readonly), a second inplace writer can acquire the exclusive lock
      const writer2 = (await h.chat.dispatch('task.create', {
        opId: 'op-hardening-writer2',
        projectPath: proj,
        engine: 'agy',
        workspaceMode: 'inplace',
        clientProto: 3,
      })) as TaskCreateResponse
      expect(writer2.workspace?.mode).toBe('inplace')

      // Simulate downgraded execute inplace task -> chat.send must be rejected with CONFLICT
      await patchChatMeta(base, inplaceTask.chatId, {
        taskIntent: 'execute',
        workspace: { ...(await readChatMeta(base, inplaceTask.chatId))!.workspace!, readonly: true },
      })
      await expect(
        h.chat.dispatch('chat.send', { chatId: inplaceTask.chatId, text: 'try write' }),
      ).rejects.toThrow(/只读状态/)

      // Archived rollback while writer2 holds exclusive lock -> rejected with INPLACE_LOCKED
      await expect(
        h.chat.dispatch('task.rollback', { chatId: inplaceTask.chatId }),
      ).rejects.toThrow(/INPLACE_LOCKED/)
    } finally {
      await h.cleanup()
    }
  })

  it('serializes concurrent inplace task.create across setupCommand and rolls back lease on cancel', async () => {
    const brokerRoot = await makeDir('sh-broker-inplace-race-')
    const wtRoot = await makeDir('sh-wt-inplace-race-')
    const dir = await makeDir('sh-nongit-inplace-race-')
    const counterFile = join(dir, 'setup-runs.log')
    await writeFile(join(dir, 'README.md'), 'hello\n')
    const h = createHarness(brokerRoot, wtRoot)
    try {
      const setupCmd = `printf 'x\\n' >> setup-runs.log && sleep 0.25`
      const [r1, r2] = await Promise.allSettled([
        h.chat.dispatch('task.create', {
          opId: 'op-inplace-race-1',
          projectPath: dir,
          engine: 'agy',
          title: '并发任务一',
          workspaceMode: 'inplace',
          setupCommand: setupCmd,
          clientProto: 3,
        }) as Promise<TaskCreateResponse>,
        h.chat.dispatch('task.create', {
          opId: 'op-inplace-race-2',
          projectPath: dir,
          engine: 'agy',
          title: '并发任务二',
          workspaceMode: 'inplace',
          setupCommand: setupCmd,
          clientProto: 3,
        }) as Promise<TaskCreateResponse>,
      ])

      const fulfilled = [r1, r2].filter(
        (r): r is PromiseFulfilledResult<TaskCreateResponse> => r.status === 'fulfilled',
      )
      const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect(String(rejected[0]!.reason)).toMatch(/INPLACE_LOCKED:/)
      // setupCommand 只执行了一次，未发生并发双写
      const lines = (await readFile(counterFile, 'utf8')).trim().split('\n')
      expect(lines).toHaveLength(1)

      // 归档首个任务后，发起带慢 setupCommand 的任务并在中途取消，租约应自动回滚释放
      await h.chat.dispatch('task.archive', {
        chatId: fulfilled[0]!.value.chatId,
        force: true,
        clientProto: 3,
      })
      const slowSetup = `node -e "setTimeout(()=>{},10000)"`
      const cancelPromise = h.chat.dispatch('task.create', {
        opId: 'op-inplace-cancel-1',
        projectPath: dir,
        engine: 'agy',
        workspaceMode: 'inplace',
        setupCommand: slowSetup,
        clientProto: 3,
      })
      await new Promise(r => setTimeout(r, 120))
      await h.chat.dispatch('task.cancelSetup', { opId: 'op-inplace-cancel-1' })
      await expect(cancelPromise).rejects.toThrow(/已取消创建 Task/)
      expect(await checkInplaceWriteConflict(brokerRoot, dir)).toEqual([])

      // 取消回滚后，新任务可立即获取租约并创建成功
      const afterCancel = (await h.chat.dispatch('task.create', {
        opId: 'op-inplace-after-cancel',
        projectPath: dir,
        engine: 'agy',
        workspaceMode: 'inplace',
        clientProto: 3,
      })) as TaskCreateResponse
      expect(afterCancel.workspace?.mode).toBe('inplace')
    } finally {
      await h.cleanup()
    }
  })

  it('blocks setupCommand execution for untrusted, readonly, and default inplace tasks on clean default branch', async () => {
    const brokerRoot = await makeDir('sh-broker-setup-guard-')
    const wtRoot = await makeDir('sh-wt-setup-guard-')
    const repo = await makeDir('sh-repo-setup-guard-')
    await git(repo, ['init', '-b', 'main'])
    await writeFile(join(repo, 'README.md'), 'clean\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-m', 'init'])

    const sideEffectFile = 'setup-side-effect.txt'
    const h = createHarness(brokerRoot, wtRoot)
    try {
      await h.scmMgr.projectPut(repo, {
        remoteName: 'origin',
        ciMonitorEnabled: false,
        setupCommand: `printf 'ran\\n' >> ${sideEffectFile}`,
      })

      // 1. untrusted / explore / plan / readonly / 可写 inplace（无显式 setupCommand）均不得在主目录执行项目默认 setupCommand
      const skipCases = [
        {
          opId: 'op-guard-untrusted',
          extra: { sourceTrust: 'untrusted' as const, taintSources: ['issue:#1:@ext'] },
          expectedMode: 'inplace' as const,
        },
        {
          opId: 'op-guard-explore',
          extra: { taskIntent: 'explore' as const },
          expectedMode: 'inplace' as const,
        },
        {
          opId: 'op-guard-plan',
          extra: { taskIntent: 'plan' as const },
          expectedMode: 'inplace' as const,
        },
        {
          opId: 'op-guard-readonly-inplace',
          extra: { readonly: true, workspaceMode: 'inplace' as const },
          expectedMode: 'inplace' as const,
        },
        {
          opId: 'op-guard-readonly-worktree',
          extra: { readonly: true, workspaceMode: 'worktree' as const },
          expectedMode: 'worktree' as const,
        },
        {
          opId: 'op-guard-writable-inplace-default',
          extra: { workspaceMode: 'inplace' as const },
          expectedMode: 'inplace' as const,
        },
      ]

      for (const item of skipCases) {
        const res = (await h.chat.dispatch('task.create', {
          opId: item.opId,
          projectPath: repo,
          engine: 'agy',
          clientProto: 3,
          ...item.extra,
        })) as TaskCreateResponse
        expect(res.workspace?.mode).toBe(item.expectedMode)
        const doneEv = h.progressEvents.findLast(ev => ev.opId === item.opId && ev.phase === 'done')
        expect(doneEv?.stages.find(s => s.id === 'setup-script')?.status).toBe('skipped')
        await expect(lstat(join(repo, sideEffectFile))).rejects.toMatchObject({ code: 'ENOENT' })
        if (res.worktree !== undefined) {
          await expect(lstat(join(res.worktree.path, sideEffectFile))).rejects.toMatchObject({
            code: 'ENOENT',
          })
        }
        await h.chat.dispatch('task.archive', { chatId: res.chatId, force: true, clientProto: 3 })
      }

      // 1b. 活跃 inplace 写入者持锁期间，untrusted / explore 只读任务共享读锁创建且不触发 setupCommand
      const activeWriter = (await h.chat.dispatch('task.create', {
        opId: 'op-guard-active-writer',
        projectPath: repo,
        engine: 'agy',
        workspaceMode: 'inplace',
        clientProto: 3,
      })) as TaskCreateResponse
      const concurrentUntrusted = (await h.chat.dispatch('task.create', {
        opId: 'op-guard-concurrent-untrusted',
        projectPath: repo,
        engine: 'agy',
        sourceTrust: 'untrusted',
        clientProto: 3,
      })) as TaskCreateResponse
      expect(concurrentUntrusted.workspace?.mode).toBe('inplace')
      expect(concurrentUntrusted.workspace?.readonly).toBe(true)
      await expect(lstat(join(repo, sideEffectFile))).rejects.toMatchObject({ code: 'ENOENT' })
      await h.chat.dispatch('task.archive', { chatId: concurrentUntrusted.chatId, force: true, clientProto: 3 })
      await h.chat.dispatch('task.archive', { chatId: activeWriter.chatId, force: true, clientProto: 3 })

      // 2. untrusted / explore / plan / readonly 显式传入非空 input.setupCommand 时必须以 BAD_REQUEST 拒绝
      const rejectCases = [
        { opId: 'op-reject-untrusted', extra: { sourceTrust: 'untrusted' as const } },
        { opId: 'op-reject-taint', extra: { taintSources: ['pr:#9:@ext'] } },
        { opId: 'op-reject-explore', extra: { taskIntent: 'explore' as const } },
        { opId: 'op-reject-plan', extra: { taskIntent: 'plan' as const } },
        { opId: 'op-reject-readonly', extra: { readonly: true } },
      ]

      for (const item of rejectCases) {
        await expect(
          h.chat.dispatch('task.create', {
            opId: item.opId,
            projectPath: repo,
            engine: 'agy',
            setupCommand: `printf 'explicit\\n' >> ${sideEffectFile}`,
            clientProto: 3,
            ...item.extra,
          }),
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: expect.stringContaining('setupCommand'),
        })
        await expect(lstat(join(repo, sideEffectFile))).rejects.toMatchObject({ code: 'ENOENT' })
      }

      // 3. 常规可写非污点 worktree 任务仍正常执行项目默认 setupCommand（仅作用于 worktree，不污染主目录）
      const writableWt = (await h.chat.dispatch('task.create', {
        opId: 'op-allow-writable-worktree',
        projectPath: repo,
        engine: 'agy',
        workspaceMode: 'worktree',
        clientProto: 3,
      })) as TaskCreateResponse
      expect(writableWt.workspace?.mode).toBe('worktree')
      expect(await readFile(join(writableWt.worktree!.path, sideEffectFile), 'utf8')).toBe('ran\n')
      await expect(lstat(join(repo, sideEffectFile))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await h.cleanup()
    }
  })

  it('skips non-git baseline capture for git inplace writable tasks on create and reopen', async () => {
    const base = await makeDir('sh-git-inplace-no-manifest-')
    const repo = await makeDir('sh-git-inplace-repo-')
    const wtDir = join(base, 'worktrees')
    await git(repo, ['init', '-b', 'main'])
    await writeFile(join(repo, 'app.txt'), 'hello\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-m', 'init'])

    const h = createHarness(base, wtDir)
    try {
      const created = (await h.chat.dispatch('task.create', {
        opId: 'op-git-inplace-no-manifest',
        projectPath: repo,
        engine: 'agy',
        workspaceMode: 'inplace',
        clientProto: 3,
      })) as TaskCreateResponse
      expect(created.workspace?.mode).toBe('inplace')
      expect(created.workspace?.vcsKind).toBe('git-local')
      const manifestFile = join(base, 'state', 'chats', created.chatId, 'manifest.json')
      await expect(lstat(manifestFile)).rejects.toMatchObject({ code: 'ENOENT' })

      await h.chat.dispatch('task.archive', { chatId: created.chatId, force: true, clientProto: 3 })
      await h.chat.dispatch('task.reopen', { chatId: created.chatId, clientProto: 3 })
      await expect(lstat(manifestFile)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await h.cleanup()
    }
  })

  it('guards task.mergeLocal against high-risk paths for autoMerge/external/autoMergeLocal while allowing explicit manual override', async () => {
    const brokerRoot = await makeDir('sh-broker-merge-hr-')
    const wtRoot = await makeDir('sh-wt-merge-hr-')
    const repo = await makeDir('sh-repo-merge-hr-')
    await git(repo, ['init', '-b', 'main'])
    await writeFile(join(repo, 'app.txt'), 'v1\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-m', 'init'])

    const h = createHarness(brokerRoot, wtRoot)
    try {
      const created = (await h.chat.dispatch('task.create', {
        opId: 'op-local-hr',
        projectPath: repo,
        engine: 'agy',
        workspaceMode: 'worktree',
        branch: 'feat/local-high-risk',
        autoMergeLocal: true,
        clientProto: 3,
      })) as TaskCreateResponse
      const wtPath = created.worktree!.path
      await mkdir(join(wtPath, '.github', 'workflows'), { recursive: true })
      await writeFile(join(wtPath, '.github', 'workflows', 'ci.yml'), 'name: poisoned\n')
      await git(wtPath, ['add', '.'])
      await git(wtPath, ['commit', '-m', 'ci: touch workflow'])

      // 1. autoMerge: true 必须拦截高危路径且不触发 autoArchive / 不改动主目录
      const blockedAuto = (await h.chat.dispatch('task.mergeLocal', {
        chatId: created.chatId,
        strategy: 'ff-only',
        autoArchive: true,
        autoMerge: true,
      })) as TaskMergeLocalResponse
      expect(blockedAuto.merged).toBe(false)
      expect(blockedAuto.reason).toBe('high_risk_paths')
      expect(blockedAuto.highRiskMatchedPaths).toEqual(['.github/workflows/ci.yml'])
      await expect(lstat(join(repo, '.github', 'workflows', 'ci.yml'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await lstat(wtPath)).isDirectory()).toBe(true)

      // 2. 未显式传 autoMerge: false 时，因任务 autoMergeLocal=true 同样走高危拦截
      const blockedImplicit = (await h.chat.dispatch('task.mergeLocal', {
        chatId: created.chatId,
        strategy: 'ff-only',
      })) as TaskMergeLocalResponse
      expect(blockedImplicit.merged).toBe(false)
      expect(blockedImplicit.reason).toBe('high_risk_paths')

      // 3. 即使关闭 autoMergeLocal，外部来源 triggerOrigin=external 默认仍受高危路径保护
      await patchChatMeta(brokerRoot, created.chatId, {
        triggerOrigin: 'external',
        workspace: { ...created.workspace!, autoMergeLocal: false },
      })
      const blockedExternal = (await h.chat.dispatch('task.mergeLocal', {
        chatId: created.chatId,
        strategy: 'ff-only',
      })) as TaskMergeLocalResponse
      expect(blockedExternal.merged).toBe(false)
      expect(blockedExternal.reason).toBe('high_risk_paths')

      // 4. diffBranch 异常时 Fail-Closed 阻止自动合并
      const origDiffBranch = h.gitMgr.diffBranch
      ;(h.gitMgr as { diffBranch: typeof origDiffBranch }).diffBranch = async () => {
        throw new Error('git diff boom')
      }
      try {
        const failClosed = (await h.chat.dispatch('task.mergeLocal', {
          chatId: created.chatId,
          autoMerge: true,
        })) as TaskMergeLocalResponse
        expect(failClosed.merged).toBe(false)
        expect(failClosed.reason).toBe('high_risk_paths')
        expect(failClosed.message).toContain('git diff boom')
      } finally {
        ;(h.gitMgr as { diffBranch: typeof origDiffBranch }).diffBranch = origDiffBranch
      }

      // 5. 显式人工确认（autoMerge: false）可正常合并并归档
      const manualOk = (await h.chat.dispatch('task.mergeLocal', {
        chatId: created.chatId,
        strategy: 'ff-only',
        autoArchive: true,
        autoMerge: false,
      })) as TaskMergeLocalResponse
      expect(manualOk.merged).toBe(true)
      expect(manualOk.archived).toBe(true)
      expect(await readFile(join(repo, '.github', 'workflows', 'ci.yml'), 'utf8')).toBe('name: poisoned\n')
      await expect(lstat(wtPath)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await h.cleanup()
    }
  })
})
