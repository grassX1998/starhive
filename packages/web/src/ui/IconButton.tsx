import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'

import styles from './IconButton.module.css'

export interface IconButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  label: string
  size?: 'md' | 'sm'
  active?: boolean
}

/** 统一图标按钮原语：强制要求无障碍 label 并默认同步写入 title。 */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, title, size = 'md', active = false, type = 'button', className, children, ...rest },
  ref,
): ReactNode {
  const classes = [
    styles.iconButton,
    size === 'sm' ? styles.sm : '',
    active ? styles.active : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <button
      ref={ref}
      type={type}
      className={classes}
      aria-label={label}
      title={title ?? label}
      {...rest}
    >
      {children}
    </button>
  )
})
