import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'

import { Icon, type IconName } from '../icons'
import { OverlayPortal, computeFloatingPosition } from '../layout'

export type MenuEntry =
  | { separator: true }
  | {
      label: string
      icon?: IconName
      shortcut?: string
      danger?: boolean
      disabled?: boolean
      onSelect: () => void
    }

export interface MenuState {
  x: number
  y: number
  label: string
  items: MenuEntry[]
}

interface ContextMenuProps {
  menu: MenuState | null
  onClose: () => void
}

/** 自建右键菜单：Portal 挂载、视口钳制、方向键移动、Enter 选择、Esc 关闭。 */
export function ContextMenu({ menu, onClose }: ContextMenuProps): ReactNode {
  const menuRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const [coords, setCoords] = useState<{ left: number; top: number }>(() => {
    if (menu === null || typeof window === 'undefined') return { left: 8, top: 8 }
    return computeFloatingPosition({
      anchor: { x: menu.x, y: menu.y },
      menuSize: { width: 220, height: menu.items.length * 28 + 12 },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      gap: 0,
      margin: 8,
    })
  })

  useLayoutEffect(() => {
    if (menu === null || typeof window === 'undefined') return
    const rect = menuRef.current?.getBoundingClientRect()
    const next = computeFloatingPosition({
      anchor: { x: menu.x, y: menu.y },
      menuSize: {
        width: rect !== undefined && rect.width > 0 ? rect.width : 220,
        height: rect !== undefined && rect.height > 0 ? rect.height : menu.items.length * 28 + 12,
      },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      gap: 0,
      margin: 8,
    })
    setCoords({ left: next.left, top: next.top })
  }, [menu])

  useEffect(() => {
    if (menu === null) return
    const handleDown = (event: MouseEvent): void => {
      if (
        menuRef.current !== null &&
        event.target instanceof Node &&
        menuRef.current.contains(event.target)
      ) {
        return
      }
      onCloseRef.current()
    }
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current()
        return
      }
      const buttons = [
        ...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []),
      ]
      if (buttons.length === 0) return
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        buttons[(index + 1) % buttons.length]?.focus()
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        buttons[(index - 1 + buttons.length) % buttons.length]?.focus()
      }
    }
    const timer = setTimeout(() => {
      document.addEventListener('mousedown', handleDown)
      document.addEventListener('keydown', handleKey)
    }, 0)
    const first = menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')
    first?.focus()
    return () => {
      clearTimeout(timer)
      document.removeEventListener('mousedown', handleDown)
      document.removeEventListener('keydown', handleKey)
    }
  }, [menu])

  if (menu === null) return null
  return (
    <OverlayPortal>
      <div
        ref={menuRef}
        className="menu"
        style={{ left: coords.left, top: coords.top }}
        role="menu"
        aria-label={menu.label}
      >
        {menu.items.map((item, index) =>
          'separator' in item ? (
            <div className="msep" key={`sep-${index}`} role="separator" />
          ) : (
            <button
              key={item.label}
              type="button"
              className={`mi${item.danger === true ? ' danger' : ''}`}
              role="menuitem"
              disabled={item.disabled === true}
              onClick={() => {
                if (item.disabled === true) return
                onClose()
                item.onSelect()
              }}
            >
              {item.icon === undefined ? null : <Icon name={item.icon} />}
              <span className="grow">{item.label}</span>
              {item.shortcut === undefined ? null : <kbd>{item.shortcut}</kbd>}
            </button>
          ),
        )}
      </div>
    </OverlayPortal>
  )
}
