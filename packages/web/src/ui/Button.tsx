import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'

import { Spinner } from './Spinner'
import styles from './Button.module.css'

export type ButtonVariant = 'default' | 'primary' | 'danger' | 'ghost'
export type ButtonSize = 'md' | 'sm'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
  active?: boolean
  loading?: boolean
}

/** 统一 L1 按钮原语；默认 type="button"，支持加载态与四种语义变体。 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'default',
    size = 'md',
    active = false,
    loading = false,
    disabled,
    type = 'button',
    className,
    children,
    ...rest
  },
  ref,
): ReactNode {
  const classes = [
    styles.button,
    variant === 'default' ? '' : styles[variant],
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
      disabled={Boolean(disabled) || loading}
      {...rest}
    >
      {loading ? <Spinner size="sm" /> : null}
      {children}
    </button>
  )
})
