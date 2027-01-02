import type { TaskLocalMergeStrategy, TaskMergeLocalResponse } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { Icon } from '../../icons'

export interface TaskLocalMergePopoverProps {
  connection: UiConnection | null
  deviceId: string
  chatId: string
  branch: string
  baseBranch: string
  onClose: () => void
  onMerged: (res: TaskMergeLocalResponse) => void
  onNotice?: (message: string) => void
}

export function TaskLocalMergePopover({
  connection,
  deviceId,
  chatId,
  branch,
  baseBranch,
  onClose,
  onMerged,
  onNotice,
}: TaskLocalMergePopoverProps): ReactNode {
  const [strategy, setStrategy] = useState<TaskLocalMergeStrategy>('ff-only')
  const [autoArchive, setAutoArchive] = useState(true)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<TaskMergeLocalResponse | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const handleMerge = async (): Promise<void> => {
    if (connection === null) return
    setBusy(true)
    setErrorMsg(null)
    setResult(null)
    try {
      const res = await connection.mergeTaskLocal(deviceId, {
        chatId,
        strategy,
        autoArchive,
        autoMerge: false,
      })
      setResult(res)
      if (res.merged) {
        onNotice?.(
          res.archived
            ? `已本地合并 ${branch} → ${baseBranch} 并归档清理`
            : `已本地合并 ${branch} → ${baseBranch}`,
        )
        onMerged(res)
        onClose()
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '本地合并失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="task-delivery-popover"
      role="dialog"
      aria-label="本地合并到基准分支"
      data-testid="local-merge-popover"
    >
      <div className="task-delivery-head">
        <strong>
          本地合并：<code>{branch}</code> → <code>{baseBranch}</code>
        </strong>
        <button type="button" className="ib" aria-label="关闭" onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>

      <div className="task-delivery-body">
        <label className="task-draft-field">
          <span>合并策略</span>
          <select
            className="input"
            value={strategy}
            disabled={busy}
            data-testid="local-merge-strategy"
            onChange={e => setStrategy(e.target.value as TaskLocalMergeStrategy)}
          >
            <option value="ff-only">Fast-Forward（默认，零干扰推进引用）</option>
            <option value="merge">普通合并（--no-ff，保留分支合并节点）</option>
            <option value="squash">压缩合并（--squash，单次提交合入）</option>
          </select>
        </label>

        <label className="task-draft-check">
          <input
            type="checkbox"
            checked={autoArchive}
            disabled={busy}
            onChange={e => setAutoArchive(e.target.checked)}
          />
          <span>合并成功后自动归档并清理 Worktree 与任务分支</span>
        </label>

        {result !== null && !result.merged ? (
          <div className="cnotice warn" role="alert">
            <Icon name="warn" />
            <div>
              <div>{result.message ?? '本地合并未完成'}</div>
              {result.conflictFiles !== undefined && result.conflictFiles.length > 0 ? (
                <ul style={{ margin: '4px 0 0 16px', padding: 0, fontSize: 12 }}>
                  {result.conflictFiles.map(f => (
                    <li key={f} className="mono">
                      {f}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          </div>
        ) : null}

        {errorMsg !== null ? (
          <div className="cnotice err" role="alert">
            <Icon name="warn" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
          <button type="button" className="btn sm" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn pri sm"
            disabled={busy}
            data-testid="local-merge-submit"
            onClick={() => void handleMerge()}
          >
            {busy ? '合并中…' : `合并到 ${baseBranch}`}
          </button>
        </div>
      </div>
    </div>
  )
}
