import type { ChatSummary, ProjectInspectResponse } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../../conn/UiConnection'
import { extractFileUnifiedPatch, reconstructBaseFromUnifiedPatch } from '../../lib/unifiedDiff'
import { makeDevice as makeFixtureDevice } from '../../test/fixtures'
import { ScmView } from '../editor/ScmView'
import { ProjectScmDrawer } from '../project/ProjectScmDrawer'
import { TaskContextBar } from './TaskContextBar'
import { TaskDraftView } from './TaskDraftView'
import { TaskLocalMergePopover } from './TaskLocalMergePopover'
import { TaskNonGitChangesPopover } from './TaskNonGitChangesPopover'
import { TaskPlanDualTrackControls } from './TaskPlanDualTrackControls'
import { isRiskySubtask, subtaskArchiveBadge } from './useTaskArchiveFlow'
import { WorktreeSetupCard } from './WorktreeSetupCard'

const makeDevice = () => makeFixtureDevice({ deviceId: 'd-1', hostname: 'devbox' })

describe('tasks.v2 Web UI adaptation (git-local / git-empty / non-git)', () => {
  afterEach(() => {
    cleanup()
  })

  it('TaskDraftView hides fetchRemote on git-local and shows 2-option selector on git-empty', async () => {
    const localInspect: ProjectInspectResponse = {
      projectPath: '/tmp/local-repo',
      exists: true,
      vcsKind: 'git-local',
      gitInstalled: true,
      isGitRepo: true,
      hasCommits: true,
      hasRemotes: false,
      remotes: [],
      defaultBranch: 'main',
      scmBound: false,
      supportedTaskModes: ['worktree'],
      defaultTaskMode: 'worktree',
      activeInplaceTasks: [],
    }
    const conn = {
      projectInspect: vi.fn(async () => localInspect),
      gitBranches: vi.fn(async () => ({ current: 'main', branches: [{ name: 'main', current: true }] })),
      subscribe: vi.fn(() => () => {}),
    } as unknown as UiConnection

    render(
      <TaskDraftView
        connection={conn}
        connectionOpen
        deviceId="d-1"
        projectPath="/tmp/local-repo"
        device={makeDevice()}
        onDismiss={vi.fn()}
        onCreated={vi.fn()}
        onNotice={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByTestId('task-vcs-banner-local')).toBeInTheDocument())
    expect(screen.queryByRole('checkbox', { name: '从远端最新拉起' })).toBeNull()

    cleanup()

    const emptyInspect: ProjectInspectResponse = {
      ...localInspect,
      projectPath: '/tmp/empty-repo',
      vcsKind: 'git-empty',
      hasCommits: false,
      supportedTaskModes: ['worktree', 'inplace'],
      defaultTaskMode: 'inplace',
    }
    const emptyConn = {
      projectInspect: vi.fn(async () => emptyInspect),
      gitBranches: vi.fn(async () => ({ current: null, branches: [] })),
      subscribe: vi.fn(() => () => {}),
    } as unknown as UiConnection

    render(
      <TaskDraftView
        connection={emptyConn}
        connectionOpen
        deviceId="d-1"
        projectPath="/tmp/empty-repo"
        device={makeDevice()}
        onDismiss={vi.fn()}
        onCreated={vi.fn()}
        onNotice={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByTestId('task-vcs-banner-empty')).toBeInTheDocument())
    expect(screen.getByTestId('empty-repo-init-commit')).toBeInTheDocument()
    expect(screen.getByTestId('empty-repo-inplace')).toBeInTheDocument()
  })

  it('TaskDraftView unlocks non-Git Task with inplace/copy selector, write-lease warning and explicit git init', async () => {
    const nonGitInspect: ProjectInspectResponse = {
      projectPath: '/tmp/plain-dir',
      exists: true,
      vcsKind: 'non-git',
      gitInstalled: true,
      isGitRepo: false,
      hasCommits: false,
      hasRemotes: false,
      remotes: [],
      scmBound: false,
      supportedTaskModes: ['inplace', 'copy'],
      defaultTaskMode: 'inplace',
      activeInplaceTasks: [{ chatId: 'abc123def456', title: '已有主目录任务', readonly: false }],
      copyEligible: true,
    }
    const projectGitInit = vi.fn(async () => ({
      initialized: true,
      repoRoot: '/tmp/plain-dir',
      defaultBranch: 'main',
      initialCommitSha: '1234567',
    }))
    const conn = {
      projectInspect: vi.fn(async () => nonGitInspect),
      gitBranches: vi.fn(async () => {
        throw new Error('不是 git 仓库')
      }),
      projectGitInit,
      subscribe: vi.fn(() => () => {}),
    } as unknown as UiConnection

    render(
      <TaskDraftView
        connection={conn}
        connectionOpen
        deviceId="d-1"
        projectPath="/tmp/plain-dir"
        device={makeDevice()}
        onDismiss={vi.fn()}
        onCreated={vi.fn()}
        onNotice={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByTestId('task-vcs-banner-nongit')).toBeInTheDocument())
    expect(screen.getByTestId('draft-mode-task')).not.toBeDisabled()
    expect(screen.getByTestId('nongit-mode-copy')).not.toBeDisabled()
    expect(screen.getByTestId('inplace-lock-warning')).toBeInTheDocument()
    expect(screen.getByTestId('allow-shared-inplace-checkbox')).toBeInTheDocument()

    // Explicit git init confirmation
    fireEvent.click(screen.getByTestId('task-draft-git-init-btn'))
    fireEvent.click(screen.getByTestId('task-draft-git-init-confirm'))
    await waitFor(() =>
      expect(projectGitInit).toHaveBeenCalledWith('d-1', {
        projectPath: '/tmp/plain-dir',
        createInitialCommit: true,
      }),
    )
  })

  it('TaskContextBar adapts cleanly for git-local and non-Git inplace/copy tasks', async () => {
    const localChat: ChatSummary = {
      chatId: 'tlocal000001',
      engine: 'agy',
      cwd: '/tmp/wt/feat-a',
      mode: 'bypassPermissions',
      turnState: 'idle',
      pendingApprovals: 0,
      kind: 'task',
      projectPath: '/tmp/local-repo',
      worktree: { path: '/tmp/wt/feat-a', branch: 'feat/a', baseBranch: 'main', managed: true },
      workspace: { mode: 'worktree', rootPath: '/tmp/wt/feat-a', vcsKind: 'git-local' },
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z',
      lastSeq: 1,
    }
    const conn = {
      gitMergeCheck: vi.fn(async () => ({
        isAncestor: false,
        hasCommits: true,
        dirtyFiles: 0,
        unpushedCommits: 1,
        headSha: 'abc',
      })),
    } as unknown as UiConnection

    render(
      <TaskContextBar
        connection={conn}
        connectionOpen
        deviceOnline
        deviceId="d-1"
        chat={localChat}
        onRequestArchive={vi.fn()}
        onFixCi={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByTestId('task-local-git-badge')).toBeInTheDocument())
    expect(screen.getByTestId('local-merge-open-btn')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /交付 PR/ })).toBeNull()

    cleanup()

    const nonGitChat: ChatSummary = {
      chatId: 'tnongit00001',
      engine: 'agy',
      cwd: '/tmp/plain-dir',
      mode: 'bypassPermissions',
      turnState: 'idle',
      pendingApprovals: 0,
      kind: 'task',
      projectPath: '/tmp/plain-dir',
      workspace: { mode: 'inplace', rootPath: '/tmp/plain-dir', vcsKind: 'non-git' },
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z',
      lastSeq: 1,
    }
    render(
      <TaskContextBar
        connection={conn}
        connectionOpen
        deviceOnline
        deviceId="d-1"
        chat={nonGitChat}
        onRequestArchive={vi.fn()}
      />,
    )
    expect(screen.getByTestId('task-context-bar-nongit')).toBeInTheDocument()
    expect(screen.getByTestId('nongit-changes-btn')).toBeInTheDocument()
  })

  it('ScmView renders dedicated non-Git empty state without error or broken controls', async () => {
    const conn = {
      projectInspect: vi.fn(async () => ({
        projectPath: '/tmp/plain-dir',
        exists: true,
        vcsKind: 'non-git' as const,
        gitInstalled: true,
        isGitRepo: false,
        hasCommits: false,
        hasRemotes: false,
        remotes: [],
        scmBound: false,
        supportedTaskModes: ['inplace' as const],
        defaultTaskMode: 'inplace' as const,
        activeInplaceTasks: [],
      })),
      gitStatus: vi.fn(async () => {
        throw { code: 'BAD_REQUEST', message: '不是 git 仓库' }
      }),
    } as unknown as UiConnection

    render(
      <ScmView
        connection={conn}
        connectionOpen
        deviceId="d-1"
        rootPath="/tmp/plain-dir"
        canWrite
        refreshToken={0}
        onOpenDiff={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByTestId('scm-nongit-view')).toBeInTheDocument())
    expect(screen.getByTestId('scm-git-init-open')).toBeInTheDocument()
  })

  it.each([
    { mode: 'worktree' as const, title: '正在准备隔离 Worktree', checkout: '创建 Worktree 与分支' },
    { mode: 'copy' as const, title: '正在准备隔离副本', checkout: '创建受控隔离副本' },
    { mode: 'inplace' as const, title: '正在准备主目录工作区', checkout: '获取主目录写租约' },
  ])('WorktreeSetupCard adapts title and stage labels for workspaceMode=$mode', ({ mode, title, checkout }) => {
    render(
      <WorktreeSetupCard
        progress={null}
        workspaceMode={mode}
        branchHint="task/demo"
        cancelling={false}
        onCancel={vi.fn()}
        onRetry={vi.fn()}
        onFallbackSession={vi.fn()}
      />,
    )
    expect(screen.getByTestId('worktree-setup-card')).toHaveTextContent(title)
    expect(screen.getByTestId('worktree-setup-card')).toHaveTextContent(checkout)
    if (mode === 'worktree') expect(screen.getByText('task/demo')).toBeInTheDocument()
    else expect(screen.queryByText('task/demo')).toBeNull()
  })

  it('TaskPlanDualTrackControls supports non-Git copy and inplace-write options with copyEligible precheck', async () => {
    const promoteTaskWorkspace = vi.fn(async () => ({
      promoted: true as const,
      effectiveDeliveryMode: 'none' as const,
      carriedUncommitted: false,
    }))
    const projectInspect = vi.fn(async () => ({
      projectPath: '/tmp/plain',
      exists: true,
      vcsKind: 'non-git' as const,
      gitInstalled: true,
      isGitRepo: false,
      hasCommits: false,
      hasRemotes: false,
      remotes: [],
      scmBound: false,
      supportedTaskModes: ['inplace' as const],
      defaultTaskMode: 'inplace' as const,
      copyEligible: false,
      activeInplaceTasks: [],
    }))
    const conn = { promoteTaskWorkspace, projectInspect } as unknown as UiConnection
    const nonGitPlan: ChatSummary = {
      chatId: 't-plan-ng',
      engine: 'agy',
      cwd: '/tmp/plain',
      mode: 'plan',
      turnState: 'idle',
      pendingApprovals: 0,
      kind: 'task',
      taskIntent: 'plan',
      projectPath: '/tmp/plain',
      workspace: { mode: 'inplace', rootPath: '/tmp/plain', vcsKind: 'non-git' },
      createdAt: '2026-12-16T00:00:00Z',
      updatedAt: '2026-12-16T00:00:00Z',
      lastSeq: 1,
    }

    render(
      <TaskPlanDualTrackControls
        connection={conn}
        connectionOpen
        deviceOnline
        deviceId="d-1"
        chat={nonGitPlan}
        effectiveIntent="plan"
        cleaned={false}
        switchingIntent={false}
        onFallbackPromoteInplace={vi.fn()}
      />,
    )

    await waitFor(() => expect(projectInspect).toHaveBeenCalledWith('d-1', '/tmp/plain'))
    fireEvent.click(screen.getByTestId('plan-promote-options-btn'))
    expect(screen.getByTestId('promote-nongit-mode-group')).toBeInTheDocument()
    expect(screen.getByTestId('promote-opt-mode-copy')).toBeDisabled()
    expect(screen.getByTestId('promote-opt-mode-inplace-write')).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByTestId('promote-opt-submit-btn'))
    await waitFor(() =>
      expect(promoteTaskWorkspace).toHaveBeenCalledWith('d-1', expect.objectContaining({
        chatId: 't-plan-ng',
        targetMode: 'inplace-write',
      })),
    )
  })

  it('ProjectScmDrawer renders symlinkIgnoredDeps & autoApplyCopy for non-Git and omits Git deliveryDefaults on save', async () => {
    const projectPut = vi.fn(async (_deviceId: string, _projectPath: string, _config: Record<string, unknown>) => ({ ok: true }))
    const conn = {
      scm: {
        projectGet: vi.fn(async () => ({
          detected: { remotes: [] },
          isGitRepo: false,
          vcsKind: 'non-git' as const,
          config: { remoteName: 'origin', ciMonitorEnabled: false, defaultTaskMode: 'copy' as const, symlinkIgnoredDeps: false, autoApplyCopy: false },
        })),
        accountList: vi.fn(async () => ({ accounts: [] })),
        projectPut,
      },
    } as unknown as UiConnection

    render(
      <ProjectScmDrawer
        deviceId="d-1"
        projectPath="/tmp/plain"
        projectName="plain"
        online
        canWrite
        uiConnection={conn}
        onClose={vi.fn()}
        onOpenScmSettings={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByTestId('nongit-symlink-ignored-deps')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('nongit-symlink-ignored-deps'))
    fireEvent.click(screen.getByTestId('nongit-auto-apply-copy'))
    fireEvent.click(screen.getByRole('button', { name: '保存项目配置' }))

    await waitFor(() => expect(projectPut).toHaveBeenCalled())
    const savedCfg = projectPut.mock.calls[0]?.[2]
    expect(savedCfg?.symlinkIgnoredDeps).toBe(true)
    expect(savedCfg?.autoApplyCopy).toBe(true)
    expect(savedCfg?.deliveryDefaults).toBeUndefined()
  })

  it('TaskNonGitChangesPopover supports refresh and opening side-by-side diff; non-Git subtask archive badge avoids false unmerged', async () => {
    const patch = '--- a/notes.txt\n+++ b/notes.txt\n@@ -1,2 +1,2 @@\n hello\n-old\n+new'
    const taskNonGitDiff = vi.fn(async () => ({
      mode: 'copy' as const,
      files: [{ path: 'notes.txt', status: 'modified' as const, added: 1, removed: 1, hasBackup: true, source: 'copy' as const }],
      patch,
      totalAdded: 1,
      totalRemoved: 1,
      hasBackup: true,
    }))
    const onOpenFileDiff = vi.fn()
    render(
      <TaskNonGitChangesPopover
        connection={{ taskNonGitDiff } as unknown as UiConnection}
        deviceId="d-1"
        chatId="t-copy-1"
        workspaceMode="copy"
        baseRootPath="/tmp/plain"
        onOpenFileDiff={onOpenFileDiff}
        onClose={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByTestId('nongit-open-diff-notes.txt')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('nongit-changes-refresh-btn'))
    await waitFor(() => expect(taskNonGitDiff).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByTestId('nongit-open-diff-notes.txt'))
    expect(onOpenFileDiff).toHaveBeenCalledWith('notes.txt', { patch, status: 'modified', baseRootPath: '/tmp/plain' })

    expect(extractFileUnifiedPatch(patch, 'notes.txt')).toContain('+new')
    expect(reconstructBaseFromUnifiedPatch('hello\nnew', patch, 'modified')).toBe('hello\nold')

    const nonGitInplaceSubtask = {
      linkId: 'l1', targetNodeId: 'd-1', targetChatId: 'sub1', targetProjectKey: 'k', targetProjectPath: '/tmp/p',
      targetProjectName: 'p', hostname: 'h', online: true, relation: 'subtask' as const, goal: 'g', title: 'sub',
      createdAt: '', updatedAt: '', status: 'finished' as const, merged: false, archived: false, pendingApprovals: 0,
      liveSummary: {
        chatId: 'sub1', engine: 'agy' as const, cwd: '/tmp/p', mode: 'default', turnState: 'idle' as const,
        pendingApprovals: 0, createdAt: '', updatedAt: '', lastSeq: 1,
        workspace: { mode: 'inplace' as const, rootPath: '/tmp/p', vcsKind: 'non-git' as const },
      },
    }
    expect(isRiskySubtask(nonGitInplaceSubtask)).toBe(false)
    expect(subtaskArchiveBadge(nonGitInplaceSubtask)).toEqual({ label: '已完成', tone: 'ok' })
  })

  it('TaskLocalMergePopover sends explicit autoMerge: false on manual submit', async () => {
    const mergeTaskLocal = vi.fn(async () => ({ merged: true, archived: true }))
    const onMerged = vi.fn()
    const onClose = vi.fn()
    render(
      <TaskLocalMergePopover
        connection={{ mergeTaskLocal } as unknown as UiConnection}
        deviceId="d-1"
        chatId="t-local-1"
        branch="feat/local"
        baseBranch="main"
        onClose={onClose}
        onMerged={onMerged}
      />,
    )

    fireEvent.click(screen.getByTestId('local-merge-submit'))
    await waitFor(() => expect(mergeTaskLocal).toHaveBeenCalledTimes(1))
    expect(mergeTaskLocal).toHaveBeenCalledWith('d-1', {
      chatId: 't-local-1',
      strategy: 'ff-only',
      autoArchive: true,
      autoMerge: false,
    })
    expect(onMerged).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
