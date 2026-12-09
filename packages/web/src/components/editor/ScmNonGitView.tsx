import { useState, type ReactNode } from 'react'

import { Icon } from '../../icons'

export interface ScmNonGitViewProps {
  projectPath: string
  gitInstalled: boolean
  onGitInit: (createInitialCommit: boolean) => Promise<void>
}

export function ScmNonGitView({
  projectPath,
  gitInstalled,
  onGitInit,
}: ScmNonGitViewProps): ReactNode {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [withCommit, setWithCommit] = useState(true)
  const [busy, setBusy] = useState(false)
  const [errMsg, setErrMsg] = useState<string | null>(null)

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
        <span>当前目录不是 Git 仓库</span>
      </div>
      <p style={{ margin: 0, opacity: 0.78, lineHeight: 1.5 }}>
        目录 <code className="mono">{projectPath}</code> 未启用 Git 版本控制。您仍可直接在主目录或受控副本中创建与管理 Task，并通过任务上下文栏查看变更与撤销改动。
      </p>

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
