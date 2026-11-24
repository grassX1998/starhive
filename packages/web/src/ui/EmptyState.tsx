import type { AriaRole, ReactNode } from 'react'

import { Icon, type IconName } from '../icons'
import styles from './EmptyState.module.css'

export interface EmptyStateProps {
  icon?: IconName
  title?: string
  description?: ReactNode
  action?: ReactNode
  role?: AriaRole
  compact?: boolean
  className?: string
}

/** 统一居中空态 / 只读说明视图原语。 */
export function EmptyState({
  icon,
  title,
  description,
  action,
  role,
  compact = false,
  className,
}: EmptyStateProps): ReactNode {
  const classes = [styles.empty, compact ? styles.compact : '', className ?? '']
    .filter(Boolean)
    .join(' ')

  return (
    <div className={classes} role={role}>
      {icon === undefined ? null : <Icon name={icon} />}
      {title === undefined ? null : <b className={styles.title}>{title}</b>}
      {description === undefined ? null : <p className={styles.description}>{description}</p>}
      {action === undefined ? null : action}
    </div>
  )
}
