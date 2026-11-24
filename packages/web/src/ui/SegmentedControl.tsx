import type { ReactNode } from 'react'

import { Chip } from './Chip'
import styles from './SegmentedControl.module.css'

export interface SegmentedOption<T extends string> {
  value: T
  label: string
  disabled?: boolean
  title?: string
}

export interface SegmentedControlProps<T extends string> {
  label: string
  options: ReadonlyArray<SegmentedOption<T>>
  value: T
  onChange: (value: T) => void
  variant?: 'chips' | 'segmented'
  size?: 'sm' | 'md'
  className?: string
}

/** 统一互斥开关组：支持胶囊组（chips）与紧凑分段切换（segmented）。 */
export function SegmentedControl<T extends string>({
  label,
  options,
  value,
  onChange,
  variant = 'chips',
  size = 'md',
  className,
}: SegmentedControlProps<T>): ReactNode {
  if (variant === 'segmented') {
    const groupClass = [styles.segmentedGroup, className ?? ''].filter(Boolean).join(' ')
    return (
      <span className={groupClass} role="group" aria-label={label}>
        {options.map(option => {
          const selected = option.value === value
          const btnClass = [
            styles.segButton,
            size === 'sm' ? styles.segButtonSm : '',
            selected ? styles.segSelected : '',
          ]
            .filter(Boolean)
            .join(' ')
          return (
            <button
              key={option.value}
              type="button"
              className={btnClass}
              aria-pressed={selected}
              disabled={option.disabled}
              title={option.title}
              onClick={() => onChange(option.value)}
            >
              {option.label}
            </button>
          )
        })}
      </span>
    )
  }

  const chipsClass = [styles.chipsGroup, className ?? ''].filter(Boolean).join(' ')
  return (
    <div className={chipsClass} role="group" aria-label={label}>
      {options.map(option => (
        <Chip
          key={option.value}
          selected={option.value === value}
          disabled={option.disabled}
          title={option.title}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </Chip>
      ))}
    </div>
  )
}
