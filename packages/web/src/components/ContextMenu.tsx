import { useEffect, useRef, type ReactNode } from 'react'

import { Icon, type IconName } from '../icons'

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

/** 自建右键菜单：方向键移动、Enter 选择、Esc 关闭。 */
export function ContextMenu({ menu, onClose }: ContextMenuProps): ReactNode {
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (menu === null) return
    const handleDown = (event: MouseEvent): void => {
      if (menuRef.current !== null && event.target instanceof Node && menuRef.current.contains(event.target)) {
        return
      }
      onClose()
    }
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])]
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
  }, [menu, onClose])

  if (menu === null) return null
  const left = Math.max(8, Math.min(menu.x, window.innerWidth - 224))
  const top = Math.max(8, Math.min(menu.y, window.innerHeight - menu.items.length * 28 - 16))
  return (
    <div ref={menuRef} className="menu" style={{ left, top }} role="menu" aria-label={menu.label}>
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
  )
}
