import type { TaskNonGitDiffResponse } from '@starhive/protocol'
import { useCallback, useEffect, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { Icon } from '../../icons'

export interface ScmNonGitViewProps {
  projectPath: string
  gitInstalled: boolean
  onGitInit: (createInitialCommit: boolean) => Promise<void>
  connection?: UiConnection | null
  deviceId?: string
  chatId?: string
  baseRootPath?: string
  refreshToken?: number
  onChangeCount?: (count: number) => void
  onOpenDiff?: (path: string, opts?: { patch?: string; status?: string; baseRootPath?: string }) => void
}

export function ScmNonGitView({
  projectPath,
  gitInstalled,
  onGitInit,
  connection = null,
  deviceId,
  chatId,
  baseRootPath,
  refreshToken,
  onChangeCount,
  onOpenDiff,
}: ScmNonGitViewProps): ReactNode {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [withCommit, setWithCommit] = useState(true)
  const [busy, setBusy] = useState(false)
  const [errMsg, setErrMsg] = useState<string | null>(null)
  const [diff, setDiff] = useState<TaskNonGitDiffResponse | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)

  const loadDiff = useCallback(async (): Promise<void> => {
    if (connection === null || deviceId === undefined || chatId === undefined || typeof connection.taskNonGitDiff !== 'function') {
      return
    }
    setDiffLoading(true)
    try {
      const res = await connection.taskNonGitDiff(deviceId, chatId)
      setDiff(res)
      onChangeCount?.(res.files.length)
    } catch {
      // 静默降级，仍展示基础初始化入口
    } finally {
      setDiffLoading(false)
    }
  }, [chatId, connection, deviceId, onChangeCount])

  useEffect(() => {
    void loadDiff()
  }, [loadDiff, refreshToken])

  const handleInit = async (): Promise<void> => {
    setBusy(true)
    setErrMsg(null)
    try {
      await onGitInit(withCommit)
      setConfirmOpen(false)
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : '初始化 Git 仓库失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="scm-nongit-empty"
      data-testid="scm-nongit-view"
      style={{
        padding: 16,
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        fontSize: 13,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600 }}>
        <Icon name="folder" />
        <span className="grow">当前目录不是 Git 仓库</span>
        {chatId !== undefined && connection !== null && deviceId !== undefined ? (
          <button
            type="button"
            className="btn sm"
            disabled={diffLoading}
            data-testid="scm-nongit-refresh"
            onClick={() => void loadDiff()}
          >
            {diffLoading ? '刷新中…' : '刷新变更'}
          </button>
        ) : null}
      </div>
      <p style={{ margin: 0, opacity: 0.78, lineHeight: 1.5 }}>
        目录 <code className="mono">{projectPath}</code> 未启用 Git 版本控制。您仍可直接在主目录或受控副本中创建与管理 Task，并通过任务上下文栏查看变更与撤销改动。
      </p>

      {diff !== null ? (
        <div
          data-testid="scm-nongit-diff-list"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            padding: 8,
            borderRadius: 6,
            border: '1px solid var(--bd)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, fontWeight: 600 }}>
            <span>非 Git 任务变更（{diff.files.length}）</span>
            <span>
              <span style={{ color: 'var(--ok, #16a34a)' }}>+{diff.totalAdded}</span>{' '}
              <span style={{ color: 'var(--err, #dc2626)' }}>-{diff.totalRemoved}</span>
            </span>
          </div>
          {diff.files.length === 0 ? (
            <div style={{ fontSize: 12, opacity: 0.7 }}>暂无检测到文件改动。</div>
          ) : (
            diff.files.map(file => (
              <button
                key={file.path}
                type="button"
                className="btn sm"
                data-testid={`scm-nongit-file-${file.path}`}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  textAlign: 'left',
                  gap: 6,
                }}
                onClick={() =>
                  onOpenDiff?.(file.path, {
                    patch: diff.patch,
                    status: file.status,
                    ...(baseRootPath !== undefined ? { baseRootPath } : {}),
                  })
                }
              >
                <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  [{file.status === 'added' ? 'A' : file.status === 'deleted' ? 'D' : 'M'}] {file.path}
                </span>
                <span style={{ flexShrink: 0, fontSize: 11 }}>
                  <span style={{ color: 'var(--ok, #16a34a)' }}>+{file.added}</span>{' '}
                  <span style={{ color: 'var(--err, #dc2626)' }}>-{file.removed}</span>
                </span>
              </button>
            ))
          )}
        </div>
      ) : null}

      {gitInstalled ? (
        !confirmOpen ? (
          <div>
            <button
              type="button"
              className="btn pri sm"
              data-testid="scm-git-init-open"
              onClick={() => setConfirmOpen(true)}
            >
              初始化 Git 仓库…
            </button>
          </div>
        ) : (
          <div
            style={{
              padding: 10,
              borderRadius: 6,
              border: '1px solid var(--bd)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <label className="task-draft-check">
              <input
                type="checkbox"
                checked={withCommit}
                disabled={busy}
                onChange={e => setWithCommit(e.target.checked)}
              />
              <span>同时创建初始空提交（立即启用 Worktree 并行隔离）</span>
            </label>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="btn pri sm"
                disabled={busy}
                data-testid="scm-git-init-confirm"
                onClick={() => void handleInit()}
              >
                {busy ? '初始化中…' : '确认初始化'}
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={busy}
                onClick={() => setConfirmOpen(false)}
              >
                取消
              </button>
            </div>
          </div>
        )
      ) : (
        <div className="cnotice warn">
          <Icon name="warn" />
          <span>目标设备未检测到 git 命令，无法初始化 Git 仓库。</span>
        </div>
      )}

      {errMsg !== null ? (
        <div className="cnotice err" role="alert">
          <Icon name="warn" />
          <span>{errMsg}</span>
        </div>
      ) : null}
    </div>
  )
}
