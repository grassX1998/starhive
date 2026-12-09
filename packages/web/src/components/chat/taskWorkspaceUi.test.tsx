import type { ChatSummary, ProjectInspectResponse } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../../conn/UiConnection'
import { makeDevice as makeFixtureDevice } from '../../test/fixtures'
import { ScmView } from '../editor/ScmView'
import { TaskContextBar } from './TaskContextBar'
import { TaskDraftView } from './TaskDraftView'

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
      engine: 'claude',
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
      engine: 'claude',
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
})
