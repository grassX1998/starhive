import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'

import { copyTextToClipboard } from '../lib/clipboard'
import styles from './CopyTaskIdButton.module.css'

const COPIED_RESET_MS = 1_600

export interface CopyTaskIdButtonProps {
  taskId: string
  variant?: 'pill' | 'icon'
  className?: string
  testId?: string
}

function CopyGlyph(): ReactNode {
  return (
    <svg className={styles.svg} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M10.5 5.5V3.8C10.5 3.08 9.92 2.5 9.2 2.5H3.8C3.08 2.5 2.5 3.08 2.5 3.8V9.2C2.5 9.92 3.08 10.5 3.8 10.5H5.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  )
}

function CheckGlyph(): ReactNode {
  return (
    <svg className={styles.svg} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.2 8.4L6.4 11.6L12.8 4.8"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function CopyTaskIdButton({
  taskId,
  variant = 'pill',
  className,
  testId,
}: CopyTaskIdButtonProps): ReactNode {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])

  const triggerCopy = (): void => {
    void copyTextToClipboard(taskId).then(ok => {
      if (!ok) return
      setCopied(true)
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        setCopied(false)
      }, COPIED_RESET_MS)
    })
  }

  const handleClick = (event: MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation()
    event.preventDefault()
    triggerCopy()
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.stopPropagation()
    }
  }

  const baseClass = variant === 'icon' ? styles.iconBtn : styles.pill
  const fullClass = `${baseClass}${copied ? ` ${styles.copied}` : ''}${className ? ` ${className}` : ''}`
  const label = copied ? `已复制任务 ID ${taskId}` : `复制任务 ID ${taskId}`
  const title = copied ? `已复制：${taskId}` : `点击复制任务 ID：${taskId}`

  return (
    <button
      type="button"
      className={fullClass}
      data-testid={testId ?? `copy-task-id-${taskId}`}
      data-copied={copied ? 'true' : 'false'}
      aria-label={label}
      title={title}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
    >
      {copied ? <CheckGlyph /> : <CopyGlyph />}
      {variant === 'pill' ? (
        <span className={styles.idText}>{copied ? '已复制' : taskId}</span>
      ) : null}
    </button>
  )
}
