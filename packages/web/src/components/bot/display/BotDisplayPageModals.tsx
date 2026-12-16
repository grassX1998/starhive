import type { BotUiHistoryEntry, BotUiPageDefinition } from '@starhive/protocol'
import { useEffect, useRef, type ReactNode } from 'react'

import { APP_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { Modal } from '../../Modal'
import styles from './BotDisplayShell.module.css'

export interface BotPageHistoryModalProps {
  open: boolean
  loading: boolean
  rollingBack: boolean
  error: string | null
  entries: readonly BotUiHistoryEntry[]
  lastKnownGoodCommit: string | null
  canMutate: boolean
  onRefresh: () => void
  onRollbackToCommit: (commit: string) => void
  onRollbackToLastKnownGood: () => void
  onClose: () => void
}

/** 自举页 Git 版本历史与一键回滚弹窗。 */
export function BotPageHistoryModal(props: BotPageHistoryModalProps): ReactNode {
  const {
    open,
    loading,
    rollingBack,
    error,
    entries,
    lastKnownGoodCommit,
    canMutate,
    onRefresh,
    onRollbackToCommit,
    onRollbackToLastKnownGood,
    onClose,
  } = props

  if (!open) return null

  return (
    <Modal label="自举页版本历史" onClose={onClose}>
      <div className="dh">
        <h2>自举页版本历史</h2>
        <button type="button" className="ib" onClick={onClose} aria-label="关闭">
          <Icon name="x" />
        </button>
      </div>
      <div className="db" data-testid="bot-page-history-modal">
        <div className={styles.historyToolbar}>
          <span className="muted small">
            {lastKnownGoodCommit !== null
              ? `最近健康版本：${lastKnownGoodCommit.slice(0, 8)}`
              : '暂无已标记的健康版本'}
          </span>
          <div className={styles.historyToolbarActions}>
            <button
              type="button"
              className="btn"
              disabled={loading || rollingBack || !canMutate}
              onClick={onRefresh}
            >
              刷新
            </button>
            {lastKnownGoodCommit !== null ? (
              <button
                type="button"
                className="btn pri"
                data-testid="bot-page-history-rollback-lkg"
                disabled={loading || rollingBack || !canMutate}
                onClick={onRollbackToLastKnownGood}
              >
                {rollingBack ? '回滚中…' : '回滚上一健康版本'}
              </button>
            ) : null}
          </div>
        </div>

        {!canMutate ? (
          <p className="muted small" style={{ margin: '0 0 8px' }}>
            当前处于离线或只读状态，已禁用版本回滚操作。
          </p>
        ) : null}

        {error !== null ? (
          <div className={styles.historyError} role="alert">
            {error}
          </div>
        ) : null}

        {loading && entries.length === 0 ? (
          <p className="muted small">正在加载 Git 版本历史…</p>
        ) : entries.length === 0 ? (
          <p className="muted small">暂无自定义页面提交记录。</p>
        ) : (
          <div className={styles.historyList}>
            {entries.map((entry, idx) => (
              <div
                key={entry.commit}
                className={styles.historyRow}
                data-testid={`bot-page-history-entry-${entry.commit.slice(0, 7)}`}
              >
                <div className={styles.historyMain}>
                  <div className={styles.historyMeta}>
                    <code className={styles.historyCommit}>{entry.commit.slice(0, 8)}</code>
                    {idx === 0 ? <span className={styles.historyTag}>当前</span> : null}
                    {entry.isLastKnownGood === true ? (
                      <span className={styles.historyTagGood}>健康版本</span>
                    ) : null}
                    <span className="muted small">{new Date(entry.at).toLocaleString()}</span>
                  </div>
                  <div className={styles.historyMsg}>{entry.message || '(无提交说明)'}</div>
                </div>
                {idx > 0 ? (
                  <button
                    type="button"
                    className="btn"
                    disabled={rollingBack || !canMutate}
                    onClick={() => onRollbackToCommit(entry.commit)}
                  >
                    回滚到此版本
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="df">
        <button type="button" className="btn" onClick={onClose}>
          关闭
        </button>
      </div>
    </Modal>
  )
}

export interface BotPageDeleteDialogProps {
  page: BotUiPageDefinition | null
  deleting: boolean
  onConfirm: () => void
  onCancel: () => void
}

/** 删除自举页的宿主原生确认弹窗。 */
export function BotPageDeleteDialog({
  page,
  deleting,
  onConfirm,
  onCancel,
}: BotPageDeleteDialogProps): ReactNode {
  if (page === null) return null

  return (
    <Modal label="确认删除自定义页面" onClose={onCancel}>
      <div className="dh">
        <h2>确认删除自定义页面</h2>
        <button type="button" className="ib" onClick={onCancel} aria-label="关闭">
          <Icon name="x" />
        </button>
      </div>
      <div className="db" data-testid="bot-page-delete-dialog">
        <p style={{ margin: '0 0 8px' }}>
          确定要删除自举页 <strong>{page.title}</strong>（<code>{page.id}</code>）吗？
        </p>
        <p className="muted small" style={{ margin: 0 }}>
          删除操作会移除该页面在 <code>ui/pages.json</code> 中的注册及页面目录，并自动记录一条 Git 快照，后续仍可通过版本历史回滚恢复。
        </p>
      </div>
      <div className="df">
        <button type="button" className="btn" disabled={deleting} onClick={onCancel}>
          {APP_UI.cancel}
        </button>
        <button
          type="button"
          className="btn err"
          data-testid="bot-page-delete-confirm-btn"
          data-autofocus
          disabled={deleting}
          onClick={onConfirm}
        >
          {deleting ? '删除中…' : '确认删除'}
        </button>
      </div>
    </Modal>
  )
}

export interface BotDisplayMenuProps {
  open: boolean
  targetPage: BotUiPageDefinition | null
  canMutate: boolean
  canRefresh: boolean
  onToggle: () => void
  onClose: () => void
  onRefreshCurrent: () => void
  onOpenHistory: () => void
  onEditWithBot: (page: BotUiPageDefinition) => void
  onRequestDelete: (page: BotUiPageDefinition) => void
}

/** 展示区右上角 `[⋮]` 菜单：刷新当前页、查看 Git 历史与回滚、让 Bot 修改此页、删除此页。 */
export function BotDisplayMenu(props: BotDisplayMenuProps): ReactNode {
  const {
    open,
    targetPage,
    canMutate,
    canRefresh,
    onToggle,
    onClose,
    onRefreshCurrent,
    onOpenHistory,
    onEditWithBot,
    onRequestDelete,
  } = props
  const wrapRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (ev: MouseEvent): void => {
      if (wrapRef.current !== null && !wrapRef.current.contains(ev.target as Node)) {
        onClose()
      }
    }
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, onClose])

  return (
    <div className={styles.menuWrap} ref={wrapRef}>
      <button
        type="button"
        className={`${styles.iconBtn} ${open ? styles.iconBtnActive : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="页面更多操作"
        title="页面操作菜单"
        data-testid="bot-display-more-menu-btn"
        onClick={onToggle}
      >
        <span aria-hidden="true">⋮</span>
      </button>

      {open ? (
        <div className={styles.menuPopover} role="menu" data-testid="bot-display-more-menu">
          <button
            type="button"
            role="menuitem"
            className={styles.menuItem}
            disabled={!canRefresh}
            data-testid="bot-display-menu-refresh"
            onClick={() => {
              onClose()
              onRefreshCurrent()
            }}
          >
            {targetPage !== null ? '刷新当前页' : '刷新页面列表'}
          </button>

          <button
            type="button"
            role="menuitem"
            className={styles.menuItem}
            disabled={!canRefresh}
            data-testid="bot-display-menu-history"
            onClick={() => {
              onClose()
              onOpenHistory()
            }}
          >
            查看版本历史与回滚
          </button>

          {targetPage !== null ? (
            <>
              <div className={styles.menuDivider} role="separator" />
              <button
                type="button"
                role="menuitem"
                className={styles.menuItem}
                disabled={!canMutate}
                data-testid="bot-display-menu-edit"
                onClick={() => {
                  onClose()
                  onEditWithBot(targetPage)
                }}
              >
                让 Bot 修改此页
              </button>
              <button
                type="button"
                role="menuitem"
                className={`${styles.menuItem} ${styles.menuItemDanger}`}
                disabled={!canMutate}
                data-testid="bot-display-menu-delete"
                onClick={() => {
                  onClose()
                  onRequestDelete(targetPage)
                }}
              >
                删除此页
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
