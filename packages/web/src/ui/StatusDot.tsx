import type { ReactNode } from 'react'

import styles from './StatusDot.module.css'

export type StatusDotTone = 'ok' | 'warn' | 'err' | 'off' | 'idle'

export interface StatusDotProps {
  tone: StatusDotTone
  pulse?: boolean
  title?: string
  label?: string
  className?: string
}

/** 统一语义状态圆点（在线 / 警告 / 错误 / 离线 / 空闲）。 */
export function StatusDot({
  tone,
  pulse = false,
  title,
  label,
  className,
}: StatusDotProps): ReactNode {
  const classes = [
    styles.dot,
    styles[tone],
    pulse ? styles.pulse : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <span
      className={classes}
      title={title}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
    />
  )
}
