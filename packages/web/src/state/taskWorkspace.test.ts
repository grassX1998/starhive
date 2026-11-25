import type { ChatSummary, Project, SessionInfo } from '@starhive/protocol'
import { beforeEach, describe, expect, it } from 'vitest'

import { makeDevice, makeSession } from '../test/fixtures'
import {
  chatOwnerProject,
  collectWorktreePaths,
  filterSessionsForRoot,
  stripWorktreeSessionsFromGroups,
} from './projects'
import { patchWorkspace, readWorkspace } from './persistence'
import {
  applyWorkspacePatch,
  buildWorkspaceScopePatch,
  createWorkspaceState,
  readWorkspaceScope,
  toSerializableWorkspace,
} from './workspaceState'

function makeProject(deviceId: string, path: string): Project {
  return { deviceId, path, addedAt: '2026-11-25T00:00:00.000Z' }
}

describe('Task / Worktree 隔离辅助与持久化现场', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('chatOwnerProject 优先按 projectPath 匹配托管在 worktrees 目录下的 Task', () => {
    const projects = [
      makeProject('d-1', '/home/alpha/projects'),
      makeProject('d-1', '/home/alpha/projects/starhive'),
    ]
    const taskChat: Pick<ChatSummary, 'cwd' | 'projectPath'> = {
      cwd: '/home/alpha/.local/share/starhive-broker2/worktrees/starhive/feat-1-abc',
      projectPath: '/home/alpha/projects/starhive',
    }
    expect(chatOwnerProject(projects, 'd-1', taskChat, '/home/alpha')?.path).toBe(
      '/home/alpha/projects/starhive',
    )

    const sessionChat = { cwd: '/home/alpha/projects/starhive/packages/web' }
    expect(chatOwnerProject(projects, 'd-1', sessionChat, '/home/alpha')?.path).toBe(
      '/home/alpha/projects/starhive',
    )
  })

  it('filterSessionsForRoot 与 stripWorktreeSessionsFromGroups 严格隔离 worktree 终端', () => {
    const primaryRoot = '/home/alpha/projects/starhive'
    const wtA = '/home/alpha/.local/share/starhive-broker2/worktrees/starhive/feat-a-111'
    const wtB = '/home/alpha/.local/share/starhive-broker2/worktrees/starhive/feat-b-222'
    const nestedWt = `${primaryRoot}/.worktrees/nested-c`

    const sessions: SessionInfo[] = [
      makeSession({ name: 'shell-main', cwd: primaryRoot }),
      makeSession({ name: 'shell-a', cwd: `${wtA}/packages/web` }),
      makeSession({ name: 'shell-b', cwd: wtB }),
      makeSession({ name: 'shell-nested', cwd: nestedWt }),
      makeSession({ name: 'shell-other', cwd: '/home/alpha/other' }),
    ]
    const worktrees = collectWorktreePaths([
      { worktree: { path: wtA } },
      { worktree: { path: wtB } },
      { worktree: { path: nestedWt } },
    ])

    expect(filterSessionsForRoot(sessions, primaryRoot, '/home/alpha', worktrees).map(s => s.name)).toEqual([
      'shell-main',
    ])
    expect(filterSessionsForRoot(sessions, wtA, '/home/alpha', worktrees).map(s => s.name)).toEqual([
      'shell-a',
    ])
    expect(filterSessionsForRoot(sessions, nestedWt, '/home/alpha', worktrees).map(s => s.name)).toEqual([
      'shell-nested',
    ])

    const stripped = stripWorktreeSessionsFromGroups(
      [
        {
          device: makeDevice({ deviceId: 'd-1', home: '/home/alpha' }),
          loose: sessions.filter(s => s.cwd !== primaryRoot && s.cwd !== nestedWt),
          suggestions: [
            { deviceId: 'd-1', path: wtA, sessionCount: 1 },
            { deviceId: 'd-1', path: '/home/alpha/other', sessionCount: 1 },
          ],
        },
      ],
      { 'd-1': worktrees },
    )
    expect(stripped[0]!.loose.map(s => s.name)).toEqual(['shell-other'])
    expect(stripped[0]!.suggestions.map(s => s.path)).toEqual(['/home/alpha/other'])
  })

  it('readWorkspaceScope / buildWorkspaceScopePatch 按 root 独立存取且序列化保留 scopeScenes', () => {
    const primary = '/home/alpha/projects/starhive'
    const wtA = '/home/alpha/wt/feat-a'
    const wtB = '/home/alpha/wt/feat-b'
    const key = `d-1\u0000${primary}`

    let ws = createWorkspaceState()
    ws = applyWorkspacePatch(
      ws,
      buildWorkspaceScopePatch(ws, primary, primary, {
        openFiles: [{ path: `${primary}/README.md` }],
        activeFile: `${primary}/README.md`,
        treeView: 'files',
      }),
    )
    ws = applyWorkspacePatch(
      ws,
      buildWorkspaceScopePatch(ws, wtA, primary, {
        openFiles: [{ path: `${wtA}/src/a.ts` }],
        activeFile: `${wtA}/src/a.ts`,
        treeView: 'changes',
        activeShell: { name: 'shell-a', createdAt: '2026-11-25T00:00:00.000Z' },
      }),
    )
    ws = applyWorkspacePatch(
      ws,
      buildWorkspaceScopePatch(ws, wtB, primary, {
        openFiles: [{ path: `${wtB}/src/b.ts` }],
        activeFile: `${wtB}/src/b.ts`,
      }),
    )

    expect(readWorkspaceScope(ws, primary, primary).activeFile).toBe(`${primary}/README.md`)
    expect(readWorkspaceScope(ws, wtA, primary).treeView).toBe('changes')
    expect(readWorkspaceScope(ws, wtA, primary).activeShell?.name).toBe('shell-a')
    expect(readWorkspaceScope(ws, wtB, primary).activeFile).toBe(`${wtB}/src/b.ts`)
    expect(readWorkspaceScope(ws, wtB, primary).activeShell).toBeNull()

    const serialized = toSerializableWorkspace(ws)
    expect(serialized.scopeScenes?.[wtA]?.activeFile).toBe(`${wtA}/src/a.ts`)

    patchWorkspace(key, serialized)
    const reloaded = readWorkspace(key)
    expect(reloaded?.activeFile).toBe(`${primary}/README.md`)
    expect(reloaded?.scopeScenes?.[wtA]?.treeView).toBe('changes')
    expect(reloaded?.scopeScenes?.[wtB]?.openFiles).toEqual([{ path: `${wtB}/src/b.ts` }])
  })
})
