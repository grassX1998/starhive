import type { TaskApplyCopyResponse, TaskNonGitDiffResponse } from '@starhive/protocol'
import { useCallback, useEffect, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { Icon } from '../../icons'

export interface TaskNonGitChangesPopoverProps {
  connection: UiConnection | null
  deviceId: string
  chatId: string
  workspaceMode: 'inplace' | 'copy'
  baseRootPath?: string
  onOpenFileDiff?: (
    path: string,
    opts?: { patch?: string; status?: string; baseRootPath?: string },
  ) => void
  onClose: () => void
  onChanged?: () => void
  onNotice?: (message: string) => void
}

export function TaskNonGitChangesPopover({
  connection,
  deviceId,
  chatId,
  workspaceMode,
  baseRootPath,
  onOpenFileDiff,
  onClose,
  onChanged,
  onNotice,
}: TaskNonGitChangesPopoverProps): ReactNode {
  const [diff, setDiff] = useState<TaskNonGitDiffResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [applyRes, setApplyRes] = useState<TaskApplyCopyResponse | null>(null)
  const [showPatch, setShowPatch] = useState(false)

  const load = useCallback(async () => {
    if (connection === null) return
    setLoading(true)
    setErrorMsg(null)
    try {
      const res = await connection.taskNonGitDiff(deviceId, chatId)
      setDiff(res)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '读取非 Git 变更失败')
    } finally {
      setLoading(false)
    }
  }, [chatId, connection, deviceId])

  useEffect(() => {
    void load()
  }, [load])

  const handleRollback = async (paths?: string[]): Promise<void> => {
    if (connection === null) return
    setBusy(true)
    setErrorMsg(null)
    try {
      const res = await connection.taskRollback(deviceId, {
        chatId,
        ...(paths !== undefined ? { paths } : {}),
      })
      const count = res.restored.length + res.removed.length
      onNotice?.(
        res.skippedConflicts.length > 0
          ? `已撤销 ${count} 个文件，${res.skippedConflicts.length} 个文件因无备份被跳过`
          : `已撤销 ${count} 个文件改动`,
      )
      await load()
      onChanged?.()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '撤销改动失败')
    } finally {
      setBusy(false)
    }
  }

  const handleApplyCopy = async (overwriteConflicts: boolean, autoArchive: boolean): Promise<void> => {
    if (connection === null) return
    setBusy(true)
    setErrorMsg(null)
    setApplyRes(null)
    try {
      const res = await connection.taskApplyCopy(deviceId, {
        chatId,
        overwriteConflicts,
        autoArchive,
        autoApply: false,
      })
      setApplyRes(res)
      if (res.applied) {
        const count = res.written.length + res.deleted.length
        onNotice?.(
          res.archived
            ? `已回写 ${count} 个文件到主目录并归档清理副本`
            : `已回写 ${count} 个文件到主目录`,
        )
        onChanged?.()
        if (autoArchive) onClose()
        else await load()
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '回写主目录失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="task-delivery-popover"
      role="dialog"
      aria-label="非 Git 任务变更"
      data-testid="nongit-changes-popover"
      style={{ width: '100%', maxWidth: 'min(560px, 100%)', boxSizing: 'border-box', overflow: 'hidden' }}
    >
      <div className="task-delivery-head">
        <strong>
          {workspaceMode === 'copy' ? '副本隔离变更' : '任务变更摘要'}
          {diff !== null ? `（${diff.files.length} 文件，+${diff.totalAdded} / -${diff.totalRemoved}）` : ''}
        </strong>
        <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            className="btn sm"
            disabled={loading || busy}
            data-testid="nongit-changes-refresh-btn"
            onClick={() => void load()}
          >
            {loading ? '刷新中…' : '刷新'}
          </button>
          <button type="button" className="ib" aria-label="关闭" onClick={onClose}>
            <Icon name="x" />
          </button>
        </span>
      </div>

      <div className="task-delivery-body">
        {loading ? <div style={{ fontSize: 12, opacity: 0.7 }}>正在扫描变更…</div> : null}

        {errorMsg !== null ? (
          <div className="cnotice err" role="alert">
            <Icon name="warn" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        {diff !== null && diff.backupLimitExceeded ? (
          <div className="cnotice warn" role="status">
            <Icon name="warn" />
            <span>目录超出 32 MiB 备份预算，部分大文件仅支持变更查看，不支持一键撤销。</span>
          </div>
        ) : null}

        {diff !== null && diff.files.length === 0 ? (
          <div style={{ fontSize: 12, opacity: 0.75 }}>当前暂无检测到文件改动。</div>
        ) : null}

        {diff !== null && diff.files.length > 0 ? (
          <div style={{ maxHeight: 220, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
            {diff.files.map(file => (
              <div
                key={file.path}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  minWidth: 0,
                  fontSize: 12,
                  padding: '4px 6px',
                  borderRadius: 4,
                  background: 'var(--bg-subtle, rgba(127,127,127,0.06))',
                }}
              >
                {onOpenFileDiff !== undefined ? (
                  <button
                    type="button"
                    className="linkbtn mono"
                    data-testid={`nongit-open-diff-${file.path}`}
                    title="在右侧编辑器打开并排 Diff"
                    style={{
                      minWidth: 0,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      textAlign: 'left',
                      flex: 1,
                    }}
                    onClick={() => {
                      onOpenFileDiff(file.path, {
                        patch: diff.patch,
                        status: file.status,
                        ...(baseRootPath !== undefined ? { baseRootPath } : {}),
                      })
                      onClose()
                    }}
                  >
                    [{file.status === 'added' ? 'A' : file.status === 'deleted' ? 'D' : 'M'}] {file.path}
                  </button>
                ) : (
                  <span
                    className="mono"
                    style={{
                      minWidth: 0,
                      flex: 1,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    [{file.status === 'added' ? 'A' : file.status === 'deleted' ? 'D' : 'M'}] {file.path}
                  </span>
                )}
                <span style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                  <span style={{ color: 'var(--ok, #16a34a)' }}>+{file.added}</span>
                  <span style={{ color: 'var(--err, #dc2626)' }}>-{file.removed}</span>
                  {workspaceMode === 'inplace' && file.hasBackup ? (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={busy}
                      data-testid={`rollback-file-${file.path}`}
                      onClick={() => void handleRollback([file.path])}
                    >
                      撤销
                    </button>
                  ) : null}
                </span>
              </div>
            ))}
          </div>
        ) : null}

        {diff !== null && diff.patch.length > 0 ? (
          <div style={{ marginTop: 6 }}>
            <button
              type="button"
              className="btn sm"
              onClick={() => setShowPatch(v => !v)}
            >
              {showPatch ? '收起 Unified Diff' : '展开 Unified Diff'}
            </button>
            {showPatch ? (
              <pre
                className="mono"
                style={{
                  marginTop: 6,
                  maxHeight: 200,
                  overflow: 'auto',
                  fontSize: 11,
                  padding: 8,
                  borderRadius: 4,
                  background: 'var(--bg)',
                  border: '1px solid var(--bd)',
                }}
              >
                {diff.patch}
              </pre>
            ) : null}
          </div>
        ) : null}

        {applyRes !== null && !applyRes.applied && applyRes.conflicts.length > 0 ? (
          <div className="cnotice warn" role="alert" data-testid="copy-apply-conflicts" style={{ minWidth: 0, wordBreak: 'break-word' }}>
            <Icon name="warn" />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div>以下 {applyRes.conflicts.length} 个文件在主目录被外部修改，已中止回写：</div>
              <ul style={{ margin: '4px 0 6px 16px', padding: 0, fontSize: 12 }}>
                {applyRes.conflicts.map(c => (
                  <li key={c} className="mono" style={{ overflowWrap: 'anywhere' }}>
                    {c}
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className="btn danger sm"
                disabled={busy}
                data-testid="copy-apply-force-overwrite"
                onClick={() => void handleApplyCopy(true, false)}
              >
                确认覆盖主目录冲突文件
              </button>
            </div>
          </div>
        ) : null}

        {applyRes !== null && !applyRes.applied && applyRes.conflicts.length === 0 ? (
          <div
            className="cnotice warn"
            role="alert"
            data-testid={
              applyRes.blockedReason === 'high_risk_paths'
                ? 'copy-apply-high-risk'
                : 'copy-apply-blocked'
            }
            style={{ minWidth: 0, wordBreak: 'break-word' }}
          >
            <Icon name="warn" />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div>{applyRes.message ?? '副本回写被安全门禁拦截，请确认后重试。'}</div>
              {(applyRes.highRiskMatchedPaths?.length ?? 0) > 0 ? (
                <ul style={{ margin: '4px 0 6px 16px', padding: 0, fontSize: 12 }}>
                  {applyRes.highRiskMatchedPaths!.map(p => (
                    <li key={p} className="mono" style={{ overflowWrap: 'anywhere' }}>
                      {p}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          </div>
        ) : null}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 10 }}>
          {workspaceMode === 'inplace' && diff !== null && diff.files.length > 0 && diff.hasBackup ? (
            <button
              type="button"
              className="btn danger sm"
              disabled={busy}
              data-testid="rollback-all-btn"
              onClick={() => void handleRollback()}
            >
              撤销全部改动
            </button>
          ) : null}
          {workspaceMode === 'copy' && diff !== null && diff.files.length > 0 ? (
            <>
              <button
                type="button"
                className="btn sm"
                disabled={busy}
                data-testid="copy-apply-btn"
                onClick={() => void handleApplyCopy(false, false)}
              >
                回写主目录
              </button>
              <button
                type="button"
                className="btn pri sm"
                disabled={busy}
                data-testid="copy-apply-archive-btn"
                onClick={() => void handleApplyCopy(false, true)}
              >
                回写并归档
              </button>
            </>
          ) : null}
          <button type="button" className="btn sm" disabled={busy} onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}
