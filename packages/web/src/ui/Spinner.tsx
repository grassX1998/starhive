import type { ReactNode } from 'react'

import styles from './Spinner.module.css'

export interface SpinnerProps {
  size?: 'sm' | 'md'
  label?: string
  className?: string
}

/** 统一旋转加载指示器。 */
export function Spinner({ size = 'sm', label, className }: SpinnerProps): ReactNode {
  const ringClass = `${styles.spinner}${size === 'sm' ? ` ${styles.sm}` : ''}`
  if (label !== undefined) {
    return (
      <span
        className={`${styles.labeled}${className === undefined ? '' : ` ${className}`}`}
        role="status"
      >
        <span className={ringClass} aria-hidden="true" />
        <span>{label}</span>
      </span>
    )
  }
  return (
    <span
      className={`${ringClass}${className === undefined ? '' : ` ${className}`}`}
      aria-hidden="true"
    />
  )
}
