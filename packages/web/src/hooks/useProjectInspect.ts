import type { ProjectInspectResponse } from '@starhive/protocol'
import { useCallback, useEffect, useState } from 'react'

import type { UiConnection } from '../conn/UiConnection'

export interface UseProjectInspectResult {
  info: ProjectInspectResponse | null
  loading: boolean
  refresh: () => void
}

/**
 * 探测项目目录的 VCS 形态、支持的工作区隔离模式与活跃主目录写租约。
 * 兼容旧版未实现 `project.inspect` 的 Broker（自动降级回 `gitBranches` 判断）。
 */
export function useProjectInspect(
  connection: UiConnection | null,
  deviceId: string,
  projectPath: string,
  enabled = true,
): UseProjectInspectResult {
  const [info, setInfo] = useState<ProjectInspectResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [rev, setRev] = useState(0)

  const refresh = useCallback(() => {
    setRev(v => v + 1)
  }, [])

  useEffect(() => {
    if (!enabled || connection === null || !deviceId || !projectPath) return
    let cancelled = false
    setLoading(true)

    const run = async (): Promise<void> => {
      try {
        if (typeof connection.projectInspect === 'function') {
          const res = await connection.projectInspect(deviceId, projectPath)
          if (!cancelled) setInfo(res)
          return
        }
        throw new Error('UNSUPPORTED')
      } catch {
        // 兼容旧版 Broker：退回 gitBranches + scm.projectGet 推断
        try {
          const [branchesRes, projRes] = await Promise.all([
            connection.gitBranches(deviceId, projectPath),
            connection.scm?.projectGet(deviceId, projectPath).catch(() => null) ??
              Promise.resolve(null),
          ])
          if (cancelled) return
          const remotes = projRes?.detected.remotes ?? []
          const hasCommits = branchesRes.branches.length > 0 || branchesRes.current !== null
          const vcsKind = !hasCommits
            ? 'git-empty'
            : remotes.length > 0
              ? 'git-remote'
              : 'git-local'
          setInfo({
            projectPath,
            exists: true,
            vcsKind,
            gitInstalled: true,
            isGitRepo: true,
            hasCommits,
            hasRemotes: remotes.length > 0,
            remotes,
            ...(projRes?.detected.defaultBranch !== undefined
              ? { defaultBranch: projRes.detected.defaultBranch }
              : {}),
            scmBound: false,
            supportedTaskModes: hasCommits ? ['worktree'] : ['worktree', 'inplace'],
            defaultTaskMode: hasCommits ? 'worktree' : 'inplace',
            activeInplaceTasks: [],
          })
        } catch {
          if (cancelled) return
          setInfo({
            projectPath,
            exists: true,
            vcsKind: 'non-git',
            gitInstalled: false,
            isGitRepo: false,
            hasCommits: false,
            hasRemotes: false,
            remotes: [],
            scmBound: false,
            supportedTaskModes: ['inplace'],
            defaultTaskMode: 'inplace',
            activeInplaceTasks: [],
          })
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void run()
    return () => {
      cancelled = true
    }
  }, [connection, deviceId, projectPath, enabled, rev])

  return { info, loading, refresh }
}
