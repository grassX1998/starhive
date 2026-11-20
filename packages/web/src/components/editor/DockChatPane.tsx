import { useRef, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'

import { CHAT_DEVICE_OUTDATED_TEXT, CHAT_PLACEHOLDER_TEXT, DOCK_UI } from '../../copy'
import { Icon } from '../../icons'
import { DOCK_MAX_WIDTH, DOCK_MIN_WIDTH } from '../../state/persistence'

export interface DockChatPaneProps {
  width: number
  deviceChatAvailable: boolean
  onWidth: (width: number) => void
  onClose: () => void
}

/** Phase B 只提供停靠面板骨架；Phase C 在这里挂统一的 ChatView（variant="docked"）。 */
export function DockChatPane(props: DockChatPaneProps): ReactNode {
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null)

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    dragRef.current = { startX: event.clientX, startWidth: props.width }
    const onMove = (move: PointerEvent): void => {
      const drag = dragRef.current
      if (drag === null) return
      const next = drag.startWidth - (move.clientX - drag.startX)
      props.onWidth(Math.min(DOCK_MAX_WIDTH, Math.max(DOCK_MIN_WIDTH, next)))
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
    <aside className="dock-chat" style={{ width: props.width }} aria-label={DOCK_UI.title}>
      <div
        className="dock-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label={DOCK_UI.widthHandle}
        onPointerDown={onPointerDown}
      />
      <div className="dock-head">
        <Icon name="claude" />
        <span className="grow">{DOCK_UI.title}</span>
        <button type="button" className="ib" title={DOCK_UI.collapse} aria-label={DOCK_UI.collapse} onClick={props.onClose}>
          <Icon name="x" />
        </button>
      </div>
      <div className="dock-body">
        <div className="dock-placeholder">
          <Icon name="claude" />
          <b>{props.deviceChatAvailable ? CHAT_PLACEHOLDER_TEXT : CHAT_DEVICE_OUTDATED_TEXT}</b>
          <p>
            {props.deviceChatAvailable
              ? DOCK_UI.upcoming
              : DOCK_UI.outdatedHint}
          </p>
        </div>
      </div>
    </aside>
  )
}
