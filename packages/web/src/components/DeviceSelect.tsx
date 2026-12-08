import type { DeviceSummary } from '@starhive/protocol'
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'

import { Icon } from '../icons'
import { FloatingMenu, type FloatingAnchor } from '../layout'
import { DeviceIcon } from './DeviceIcon'
import styles from './DeviceSelect.module.css'

export interface DeviceSelectProps {
  devices: readonly DeviceSummary[]
  value: string | undefined
  onChange: (deviceId: string) => void
  /** 字段标签，默认「目标设备」。 */
  label?: string
  /** 返回某台设备不可选时的状态文案；返回 undefined 表示可选。默认仅检查在线状态。 */
  disabledReason?: (device: DeviceSummary) => string | undefined
  /** 设备总数超过该阈值时显示搜索框，默认 5。 */
  searchThreshold?: number
  /** 无已选设备时的占位文案。 */
  placeholder?: string
}

/** 仅当存在同名 hostname 时，为重名设备计算最短可区分的 deviceId 尾缀。 */
export function buildDeviceDisambiguators(
  devices: readonly Pick<DeviceSummary, 'deviceId' | 'hostname'>[],
): Map<string, string> {
  const groups = new Map<string, Pick<DeviceSummary, 'deviceId' | 'hostname'>[]>()
  for (const device of devices) {
    const key = device.hostname.trim().toLowerCase()
    const list = groups.get(key)
    if (list === undefined) groups.set(key, [device])
    else list.push(device)
  }

  const result = new Map<string, string>()
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const lengths = [4, 6, 8]
    let resolved = false
    for (const len of lengths) {
      const candidates = group.map(item =>
        item.deviceId.length <= len ? item.deviceId : item.deviceId.slice(-len),
      )
      if (new Set(candidates).size === group.length) {
        group.forEach((item, index) => {
          result.set(item.deviceId, candidates[index] ?? item.deviceId)
        })
        resolved = true
        break
      }
    }
    if (!resolved) {
      for (const item of group) {
        result.set(item.deviceId, item.deviceId)
      }
    }
  }
  return result
}

function defaultDisabledReason(device: DeviceSummary): string | undefined {
  return device.status === 'online' ? undefined : '离线'
}

function linkModeLabel(device: DeviceSummary): { text: string; local: boolean } | undefined {
  if (device.linkMode === 'local') return { text: '本机', local: true }
  if (device.linkMode === 'direct' || device.linkMode === 'relay') {
    return { text: '远端', local: false }
  }
  return undefined
}

interface DeviceRow {
  device: DeviceSummary
  disabledText: string | undefined
  shortId: string | undefined
  linkBadge: { text: string; local: boolean } | undefined
}

/** 单行可搜索设备选择器：解决多设备换行堆叠与同名设备不可区分问题。 */
export function DeviceSelect(props: DeviceSelectProps): ReactNode {
  const {
    devices,
    value,
    onChange,
    label = '目标设备',
    disabledReason = defaultDisabledReason,
    searchThreshold = 5,
    placeholder = '没有可用的设备',
  } = props

  const triggerId = useId()
  const listboxId = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([])

  const [open, setOpen] = useState(false)
  const [anchor, setAnchor] = useState<FloatingAnchor | null>(null)
  const [menuWidth, setMenuWidth] = useState<number | undefined>(undefined)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(-1)

  const disambiguators = useMemo(() => buildDeviceDisambiguators(devices), [devices])

  const allRows = useMemo<DeviceRow[]>(() => {
    const available: DeviceRow[] = []
    const unavailable: DeviceRow[] = []
    for (const device of devices) {
      const disabledText = disabledReason(device)
      const row: DeviceRow = {
        device,
        disabledText,
        shortId: disambiguators.get(device.deviceId),
        linkBadge: linkModeLabel(device),
      }
      if (disabledText === undefined) available.push(row)
      else unavailable.push(row)
    }
    return [...available, ...unavailable]
  }, [devices, disabledReason, disambiguators])

  const showSearch = devices.length > searchThreshold
  const normalizedQuery = query.trim().toLowerCase()

  const filteredRows = useMemo(() => {
    if (!showSearch || normalizedQuery === '') return allRows
    return allRows.filter(row => {
      const host = row.device.hostname.toLowerCase()
      const id = row.device.deviceId.toLowerCase()
      return host.includes(normalizedQuery) || id.includes(normalizedQuery)
    })
  }, [allRows, normalizedQuery, showSearch])

  const firstUnavailableIndex = useMemo(
    () => filteredRows.findIndex(row => row.disabledText !== undefined),
    [filteredRows],
  )

  const selectedRow = useMemo(
    () => allRows.find(row => row.device.deviceId === value),
    [allRows, value],
  )

  const close = useCallback((restoreFocus = false): void => {
    setOpen(false)
    setQuery('')
    setActiveIndex(-1)
    if (restoreFocus) {
      queueMicrotask(() => triggerRef.current?.focus())
    }
  }, [])

  const openMenu = useCallback((): void => {
    const trigger = triggerRef.current
    if (trigger === null) return
    const rect = trigger.getBoundingClientRect()
    setAnchor({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom })
    setMenuWidth(rect.width > 0 ? rect.width : undefined)
    setQuery('')
    const currentIndex = allRows.findIndex(
      row => row.device.deviceId === value && row.disabledText === undefined,
    )
    const fallbackIndex = allRows.findIndex(row => row.disabledText === undefined)
    setActiveIndex(currentIndex >= 0 ? currentIndex : fallbackIndex)
    setOpen(true)
  }, [allRows, value])

  const toggleMenu = (): void => {
    if (open) close(false)
    else openMenu()
  }

  const selectDevice = useCallback(
    (deviceId: string): void => {
      onChange(deviceId)
      close(true)
    },
    [close, onChange],
  )

  // 展开后若有搜索框则自动聚焦搜索框；同时截获捕获阶段 Escape 防止误关外层 Modal。
  useEffect(() => {
    if (!open) return
    if (showSearch) {
      queueMicrotask(() => searchInputRef.current?.focus())
    }
    const handleCaptureKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close(true)
      }
    }
    // 在 window 捕获阶段截获 Escape，优先于 document 级全局快捷键与 Modal 监听，避免关闭外层弹窗。
    window.addEventListener('keydown', handleCaptureKey, true)
    return () => {
      window.removeEventListener('keydown', handleCaptureKey, true)
    }
  }, [close, open, showSearch])

  // 搜索词变化后，将高亮项修正为当前列表中的第一个可选设备。
  useEffect(() => {
    if (!open) return
    setActiveIndex(prev => {
      if (prev >= 0 && prev < filteredRows.length && filteredRows[prev]?.disabledText === undefined) {
        return prev
      }
      return filteredRows.findIndex(row => row.disabledText === undefined)
    })
  }, [filteredRows, open])

  // 键盘移动高亮项时确保滚动到可视区。
  useEffect(() => {
    if (!open || activeIndex < 0) return
    optionRefs.current[activeIndex]?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex, open])

  const moveActive = (delta: 1 | -1): void => {
    if (filteredRows.length === 0) return
    const total = filteredRows.length
    let cursor = activeIndex < 0 ? (delta === 1 ? -1 : 0) : activeIndex
    for (let step = 0; step < total; step += 1) {
      cursor = (cursor + delta + total) % total
      if (filteredRows[cursor]?.disabledText === undefined) {
        setActiveIndex(cursor)
        return
      }
    }
  }

  const handleNavigationKey = (event: ReactKeyboardEvent): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (!open) openMenu()
      else moveActive(1)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) openMenu()
      else moveActive(-1)
      return
    }
    if (event.key === 'Enter' && open) {
      const active = activeIndex >= 0 ? filteredRows[activeIndex] : undefined
      if (active !== undefined && active.disabledText === undefined) {
        event.preventDefault()
        selectDevice(active.device.deviceId)
      }
    }
  }

  return (
    <div className={styles.field}>
      <label className={styles.label} htmlFor={triggerId}>
        {label}
      </label>
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        className={`${styles.trigger}${open ? ` ${styles.triggerOpen}` : ''}`}
        onClick={toggleMenu}
        onKeyDown={handleNavigationKey}
      >
        {selectedRow === undefined ? (
          <span className={styles.placeholder}>{placeholder}</span>
        ) : (
          <>
            <DeviceIcon
              device={selectedRow.device}
              status={selectedRow.disabledText === undefined ? 'online' : 'offline'}
              surface="card"
              size="sm"
            />
            <span className={styles.main}>
              <span className={styles.hostname}>{selectedRow.device.hostname}</span>
              {selectedRow.shortId === undefined ? null : (
                <span className={styles.shortId}>· {selectedRow.shortId}</span>
              )}
            </span>
            {selectedRow.linkBadge === undefined ? null : (
              <span
                className={`${styles.badge}${selectedRow.linkBadge.local ? ` ${styles.badgeLocal}` : ''}`}
              >
                {selectedRow.linkBadge.text}
              </span>
            )}
          </>
        )}
        <Icon
          name="chev"
          className={`${styles.chev}${open ? ` ${styles.chevOpen}` : ''}`}
        />
      </button>

      <FloatingMenu
        open={open}
        anchor={anchor}
        anchorEl={triggerRef.current}
        width={menuWidth}
        estimatedWidth={menuWidth ?? 360}
        estimatedHeight={280}
        role="dialog"
        label={label}
        className={styles.popover}
        onClose={() => close(false)}
      >
        {showSearch ? (
          <div className={styles.searchWrap}>
            <Icon name="search" className={styles.searchIcon} />
            <input
              ref={searchInputRef}
              type="text"
              className={styles.searchInput}
              value={query}
              aria-label="搜索设备"
              placeholder="搜索设备名称或 ID…"
              autoComplete="off"
              spellCheck={false}
              onChange={event => setQuery(event.target.value)}
              onKeyDown={handleNavigationKey}
            />
          </div>
        ) : null}
        <div id={listboxId} role="listbox" aria-label={label} className={styles.list}>
          {filteredRows.length === 0 ? (
            <div className={styles.empty} role="status">
              未找到匹配的设备
            </div>
          ) : (
            filteredRows.map((row, index) => {
              const isSelected = row.device.deviceId === value
              const isDisabled = row.disabledText !== undefined
              const isActive = !isDisabled && index === activeIndex
              const showDivider = firstUnavailableIndex > 0 && index === firstUnavailableIndex
              const optionClass = [
                styles.option,
                isSelected ? styles.optionSelected : '',
                isActive && !isSelected ? styles.optionActive : '',
              ]
                .filter(Boolean)
                .join(' ')

              return (
                <div key={row.device.deviceId}>
                  {showDivider ? <div className={styles.divider} role="separator" /> : null}
                  <button
                    ref={node => {
                      optionRefs.current[index] = node
                    }}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={isDisabled}
                    title={row.disabledText}
                    className={optionClass}
                    onMouseEnter={() => {
                      if (!isDisabled) setActiveIndex(index)
                    }}
                    onClick={() => {
                      if (!isDisabled) selectDevice(row.device.deviceId)
                    }}
                  >
                    <DeviceIcon
                      device={row.device}
                      status={isDisabled ? 'offline' : 'online'}
                      surface="card"
                      size="sm"
                    />
                    <span className={styles.main}>
                      <span className={styles.hostname}>{row.device.hostname}</span>
                      {row.shortId === undefined ? null : (
                        <span className={styles.shortId}>· {row.shortId}</span>
                      )}
                    </span>
                    {row.linkBadge === undefined ? null : (
                      <span
                        className={`${styles.badge}${row.linkBadge.local ? ` ${styles.badgeLocal}` : ''}`}
                      >
                        {row.linkBadge.text}
                      </span>
                    )}
                    {row.disabledText === undefined ? null : (
                      <span className={styles.badgeDisabled}>{row.disabledText}</span>
                    )}
                    <span className={styles.check} aria-hidden="true">
                      {isSelected ? <Icon name="check" /> : null}
                    </span>
                  </button>
                </div>
              )
            })
          )}
        </div>
      </FloatingMenu>
    </div>
  )
}
