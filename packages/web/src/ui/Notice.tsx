import type { ReactNode } from 'react'

import { Icon, type IconName } from '../icons'
import styles from './Notice.module.css'

export type NoticeTone = 'info' | 'warn' | 'err' | 'ok' | 'neutral'

export interface NoticeProps {
  tone?: NoticeTone
  variant?: 'card' | 'banner'
  icon?: IconName
  role?: 'status' | 'alert'
  actions?: ReactNode
  compact?: boolean
  className?: string
  children: ReactNode
}

/** 统一提示横幅 / 告警条原语。 */
export function Notice({
  tone = 'info',
  variant = 'card',
  icon,
  role = tone === 'err' ? 'alert' : 'status',
  actions,
  compact = false,
  className,
  children,
}: NoticeProps): ReactNode {
  const classes = [
    styles.notice,
    variant === 'banner' ? styles.banner : '',
    compact ? styles.compact : '',
    styles[tone],
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div className={classes} role={role}>
      {icon === undefined ? null : <Icon name={icon} />}
      <div className={styles.body}>{children}</div>
      {actions === undefined ? null : <div className={styles.actions}>{actions}</div>}
    </div>
  )
}
