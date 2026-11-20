import { useRef, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'

export type SplitterOrientation = 'vertical' | 'horizontal'

export interface SplitterProps {
  orientation: SplitterOrientation
  value: number
  min: number
  max: number | (() => number)
  onChange: (value: number) => void
  label: string
  className?: string
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)))
}

/**
 * 拖拽分隔条（由 `DockChatPane` 的拖拽逻辑抽出，支持横/竖）。
 *
 * - vertical：列宽，向右拖变大；
 * - horizontal：行高，向上拖变大。
 * 拖拽期间只看指针位移，松手即结束；不写持久化（由调用方决定）。
 */
export function Splitter(props: SplitterProps): ReactNode {
  const dragRef = useRef<{ start: number; value: number; max: number } | null>(null)

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const max = typeof props.max === 'function' ? props.max() : props.max
    const axis = props.orientation === 'vertical' ? event.clientX : event.clientY
    dragRef.current = { start: axis, value: props.value, max }
    const onMove = (move: PointerEvent): void => {
      const drag = dragRef.current
      if (drag === null) return
      const delta =
        props.orientation === 'vertical' ? move.clientX - drag.start : drag.start - move.clientY
      props.onChange(clamp(drag.value + delta, props.min, Math.max(props.min, drag.max)))
    }
    const onUp = (): void => {
      dragRef.current = null
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  return (
    <div
      className={`splitter ${props.orientation}${props.className === undefined ? '' : ` ${props.className}`}`}
      role="separator"
      aria-orientation={props.orientation === 'vertical' ? 'vertical' : 'horizontal'}
      aria-label={props.label}
      onPointerDown={onPointerDown}
    />
  )
}
