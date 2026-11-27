import type { DeviceSummary, Project, SessionInfo, SessionKind } from '@starhive/protocol'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import {
  AGENT_UI,
  KIND_LABEL,
  SESSION_KIND_ORDER,
  basename,
  deviceCapAvailable,
  sessionDisplayName,
  sessionDisplayNames,
  sessionKindAvailable,
  sessionKindMissingText,
  type ConnectionPhase,
} from '../copy'
import { Icon, type IconName } from '../icons'
import { isMac } from '../hooks/useHotkeys'
import { OverlayPortal } from '../layout'
import type { PrefsPane } from '../state/appState'
import { keyForProject } from '../state/workspaceState'

const MOD = isMac() ? '⌘' : 'Ctrl+'
const ALT = isMac() ? '⌥' : 'Alt+'

interface PaletteItem {
  group: string
  icon: IconName
  title: string
  meta?: string
  shortcut?: string
  disabled?: boolean
  run: () => void
}

export interface CommandPaletteProps {
  devices: DeviceSummary[]
  sessions: Record<string, SessionInfo[]>
  projects?: Project[]
  connection: ConnectionPhase
  /** 快速创建会落到哪个设备（与 ⌥T 的逻辑一致），用于判断工具可用性。 */
  activeDeviceId?: string
  onClose: () => void
  onActivateProject?: (key: string) => void
  onOpenSession: (deviceId: string, session: SessionInfo) => void
  onQuickCreate: (kind: SessionKind) => void
  onOpenFolder: (deviceId?: string) => void
  onRunPanel: () => void
  onAddDevice: () => void
  onSettings: (pane: PrefsPane) => void
  onAgentConfig: () => void
  onToggleSidebar: () => void
  onLogout: () => void
  onDeviceInfo: (deviceId: string) => void
  onRenameDevice?: (deviceId: string) => void
}

export function CommandPalette(props: CommandPaletteProps): ReactNode {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const previousRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    previousRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    inputRef.current?.focus()
    return () => previousRef.current?.focus()
  }, [])

  const items = useMemo<PaletteItem[]>(() => {
    const result: PaletteItem[] = []
    const online = props.devices.filter(device => device.status === 'online')
    const quickDevice =
      online.find(device => device.deviceId === props.activeDeviceId) ?? online[0]
    const folderDevice =
      online.find(
        device => device.deviceId === props.activeDeviceId && deviceCapAvailable(device, 'fs'),
      ) ?? online.find(device => deviceCapAvailable(device, 'fs'))
    for (const project of props.projects ?? []) {
      const hostname =
        props.devices.find(device => device.deviceId === project.deviceId)?.hostname ??
        project.deviceId
      result.push({
        group: '项目',
        icon: 'folder',
        title: basename(project.path),
        meta: `${hostname} · ${project.path}`,
        run: () => props.onActivateProject?.(keyForProject(project)),
      })
    }
    for (const device of props.devices) {
      const list = props.sessions[device.deviceId] ?? []
      const labels = sessionDisplayNames(list)
      for (const session of list) {
        result.push({
          group: '会话',
          icon: session.kind,
          title: labels.get(session.name) ?? sessionDisplayName(session),
          meta: device.hostname,
          disabled: device.status !== 'online' || props.connection !== 'open',
          run: () => props.onOpenSession(device.deviceId, session),
        })
      }
    }
    result.push({
      group: '操作',
      icon: 'folder',
      title: '打开文件夹…',
      meta:
        folderDevice !== undefined
          ? folderDevice.hostname
          : online.length > 0
            ? '这台设备需要更新'
            : '没有在线设备',
      disabled: folderDevice === undefined,
      run: () => props.onOpenFolder(folderDevice?.deviceId),
    })
    for (const kind of SESSION_KIND_ORDER) {
      const unavailable = !sessionKindAvailable(quickDevice, kind)
      result.push({
        group: '操作',
        icon: kind,
        title: kind === 'shell' ? '新建终端' : `新建 ${KIND_LABEL[kind]} 会话`,
        meta: unavailable ? sessionKindMissingText(kind) : undefined,
        disabled: unavailable,
        run: () => props.onQuickCreate(kind),
      })
    }
    result.push(
      {
        group: '操作',
        icon: 'run',
        title: '在设备上运行命令…',
        run: props.onRunPanel,
      },
      { group: '操作', icon: 'plus', title: '添加设备', run: props.onAddDevice },
      {
        group: '操作',
        icon: 'agent',
        title: AGENT_UI.viewLabel,
        run: props.onAgentConfig,
      },
      {
        group: '操作',
        icon: 'gear',
        title: '打开设置',
        shortcut: `${MOD},`,
        run: () => props.onSettings('general'),
      },
      {
        group: '操作',
        icon: 'up',
        title: '版本与更新',
        run: () => props.onSettings('updates'),
      },
      {
        group: '操作',
        icon: 'side',
        title: '显示 / 隐藏侧边栏',
        shortcut: `${ALT}B`,
        run: props.onToggleSidebar,
      },
      { group: '操作', icon: 'out', title: '退出登录', run: props.onLogout },
    )
    for (const device of props.devices) {
      result.push({
        group: '设备',
        icon: 'server',
        title: `${device.hostname} · 设备信息`,
        meta: device.status === 'online' ? '在线' : '离线',
        run: () => props.onDeviceInfo(device.deviceId),
      })
      if (props.onRenameDevice !== undefined) {
        result.push({
          group: '设备',
          icon: 'pencil',
          title: `${device.hostname} · 重命名设备`,
          meta: device.status === 'online' ? '在线' : '离线',
          disabled: props.connection !== 'open',
          run: () => props.onRenameDevice?.(device.deviceId),
        })
      }
    }
    const needle = query.trim().toLowerCase()
    return needle === ''
      ? result
      : result.filter(item => `${item.title}${item.meta ?? ''}`.toLowerCase().includes(needle))
  }, [props, query])

  useEffect(() => {
    setIndex(current => (items.length === 0 ? 0 : Math.min(current, items.length - 1)))
  }, [items.length])

  const runItem = (item: PaletteItem | undefined): void => {
    if (item === undefined || item.disabled === true) return
    props.onClose()
    item.run()
  }

  let lastGroup: string | undefined
  return (
    <OverlayPortal>
      <div
        className="scrim pal-scrim"
        onMouseDown={event => {
          if (event.target === event.currentTarget) props.onClose()
        }}
      />
      <div className="pal" role="dialog" aria-modal="true" aria-label="命令面板">
        <input
          ref={inputRef}
          value={query}
          placeholder="搜索会话、设备，或输入命令…"
          aria-label="搜索"
          onChange={event => {
            setQuery(event.target.value)
            setIndex(0)
          }}
          onKeyDown={event => {
            if (items.length === 0) return
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setIndex(current => (current + 1) % items.length)
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              setIndex(current => (current - 1 + items.length) % items.length)
            } else if (event.key === 'Enter') {
              event.preventDefault()
              runItem(items[index])
            }
          }}
        />
        <div className="pl" role="listbox" aria-label="命令结果">
          {items.length === 0 ? (
            <p className="muted" style={{ padding: 10 }}>
              没有匹配的结果
            </p>
          ) : (
            items.map((item, itemIndex) => {
              const header = item.group !== lastGroup ? item.group : undefined
              lastGroup = item.group
              return (
                <div key={`${item.group}-${item.title}-${itemIndex}`}>
                  {header === undefined ? null : <div className="pg">{header}</div>}
                  <button
                    type="button"
                    className={`pi${itemIndex === index ? ' on' : ''}`}
                    role="option"
                    aria-selected={itemIndex === index}
                    aria-disabled={item.disabled === true ? true : undefined}
                    style={item.disabled === true ? { color: 'var(--faint)' } : undefined}
                    onMouseMove={() => setIndex(itemIndex)}
                    onClick={() => runItem(item)}
                  >
                    <Icon name={item.icon} />
                    <span className="grow">{item.title}</span>
                    {item.meta === undefined ? null : <small>{item.meta}</small>}
                    {item.shortcut === undefined ? null : <kbd>{item.shortcut}</kbd>}
                  </button>
                </div>
              )
            })
          )}
        </div>
      </div>
    </OverlayPortal>
  )
}
