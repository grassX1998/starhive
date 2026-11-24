import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'

import styles from './Chip.module.css'

export interface ChipProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  selected?: boolean
}

/** 胶囊切换芯片原语。 */
export const Chip = forwardRef<HTMLButtonElement, ChipProps>(function Chip(
  { selected = false, type = 'button', className, children, ...rest },
  ref,
): ReactNode {
  const classes = [styles.chip, selected ? styles.selected : '', className ?? '']
    .filter(Boolean)
    .join(' ')

  return (
    <button
      ref={ref}
      type={type}
      className={classes}
      aria-pressed={selected}
      {...rest}
    >
      {children}
    </button>
  )
})
