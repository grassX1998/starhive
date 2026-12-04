import type { HostAgentSummary } from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import type { HostAgentExtrasKind } from './HostAgentExtrasModal'
import styles from './HostAgentView.module.css'

export interface HostAgentHeaderMenuProps {
  disabled: boolean
  actionDisabled: boolean
  isRunning: boolean
  enabledCronsCount: number
  cronsCount: number
  memoryNonEmpty: boolean
  proposalsCount: number
  summary: HostAgentSummary | null
  onOpenExtras: (kind: HostAgentExtrasKind) => void
  onCompress: () => void
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`
  return String(tokens)
}

export function HostAgentHeaderMenu(props: HostAgentHeaderMenuProps): ReactNode {
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (event: MouseEvent): void => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [menuOpen])

  return (
    <div className={styles.menuAnchor} ref={menuRef}>
      <button
        type="button"
        className={styles.menuTrigger}
        aria-label="Host Agent 选项"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        disabled={props.disabled}
        onClick={() => setMenuOpen(open => !open)}
      >
        <span>···</span>
        {props.enabledCronsCount > 0 ? (
          <span className={styles.menuBadge} title={`${props.enabledCronsCount} 个定时任务启用中`}>
            {props.enabledCronsCount}
          </span>
        ) : null}
      </button>

      {menuOpen ? (
        <div className={styles.popover} role="menu" data-testid="host-agent-menu">
          <button
            type="button"
            role="menuitem"
            className={styles.popoverItem}
            onClick={() => {
              setMenuOpen(false)
              props.onOpenExtras('crons')
            }}
          >
            <span>定时任务</span>
            <span className={styles.popoverMeta}>{props.cronsCount}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={styles.popoverItem}
            onClick={() => {
              setMenuOpen(false)
              props.onOpenExtras('memory')
            }}
          >
            <span>长期记忆 (memory.md)</span>
            <span className={styles.popoverMeta}>{props.memoryNonEmpty ? '已配置' : '空'}</span>
          </button>
          {props.proposalsCount > 0 ? (
            <button
              type="button"
              role="menuitem"
              className={styles.popoverItem}
              onClick={() => {
                setMenuOpen(false)
                props.onOpenExtras('proposals')
              }}
            >
              <span>全部提案</span>
              <span className={styles.popoverMeta}>{props.proposalsCount}</span>
            </button>
          ) : null}
          <div className={styles.popoverDivider} />
          <button
            type="button"
            role="menuitem"
            className={styles.popoverItem}
            disabled={props.actionDisabled || props.isRunning}
            onClick={() => {
              setMenuOpen(false)
              props.onCompress()
            }}
          >
            <span>压缩上下文</span>
            <span className={styles.popoverMeta}>
              {formatCompactTokens(props.summary?.compression.estimatedTokens ?? 0)} /{' '}
              {formatCompactTokens(props.summary?.compression.hardBudgetTokens ?? 24000)}
            </span>
          </button>
        </div>
      ) : null}
    </div>
  )
}
