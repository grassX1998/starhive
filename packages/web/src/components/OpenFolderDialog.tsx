import type { DeviceSummary } from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

import { ConnectionError, type FsEntry } from '../conn/UiConnection'
import {
  DEVICE_NEEDS_UPDATE_TEXT,
  FOLDER_UI,
  basename,
  deviceCapAvailable,
  folderEntryUnavailableText,
} from '../copy'
import { Icon } from '../icons'
import { DeviceIcon } from './DeviceIcon'
import { Modal } from './Modal'

export interface OpenFolderDialogProps {
  devices: DeviceSummary[]
  initialDeviceId?: string
  cwdForDevice: (deviceId: string) => string
  homeForDevice: (deviceId: string) => string
  listDirectory: (deviceId: string, path: string) => Promise<FsEntry[]>
  error?: string
  onClose: () => void
  onOpen: (deviceId: string, path: string) => void
}

function defaultDevice(devices: DeviceSummary[], preferred?: string): string | undefined {
  if (preferred !== undefined) {
    const device = devices.find(item => item.deviceId === preferred)
    if (device !== undefined && device.status === 'online' && deviceCapAvailable(device, 'fs')) {
      return device.deviceId
    }
  }
  return devices.find(device => device.status === 'online' && deviceCapAvailable(device, 'fs'))
    ?.deviceId
}

/** 去掉末尾斜杠（根目录保持 `/`）。 */
function trimTrailingSlash(path: string): string {
  if (path === '/') return path
  const trimmed = path.replace(/\/+$/, '')
  return trimmed === '' ? '/' : trimmed
}

function parentPath(path: string): string {
  const trimmed = trimTrailingSlash(path)
  if (trimmed === '/') return '/'
  const index = trimmed.lastIndexOf('/')
  return index <= 0 ? '/' : trimmed.slice(0, index)
}

function joinPath(base: string, name: string): string {
  const trimmed = trimTrailingSlash(base)
  return trimmed === '/' ? `/${name}` : `${trimmed}/${name}`
}

/** `~` / `~/x` 按设备 home 展开；其余原样返回。 */
function expandHomePath(value: string, home: string): string {
  const trimmed = value.trim()
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/')) {
    const base = trimTrailingSlash(home)
    return `${base}/${trimmed.slice(2)}`
  }
  return trimmed
}

interface Crumb {
  label: string
  path: string
}

/** 面包屑：home 前缀显示为 `~`，其余从根目录逐级展开。 */
function breadcrumbs(path: string, home: string): Crumb[] {
  const target = trimTrailingSlash(path)
  if (target === '/') return [{ label: '/', path: '/' }]
  const homePath = trimTrailingSlash(home)
  if (
    homePath !== '/' &&
    homePath !== '' &&
    (target === homePath || target.startsWith(`${homePath}/`))
  ) {
    const rest = target
      .slice(homePath.length)
      .split('/')
      .filter(segment => segment !== '')
    const crumbs: Crumb[] = [{ label: '~', path: homePath }]
    let current = homePath
    for (const segment of rest) {
      current = `${current}/${segment}`
      crumbs.push({ label: segment, path: current })
    }
    return crumbs
  }
  const crumbs: Crumb[] = [{ label: '/', path: '/' }]
  let current = ''
  for (const segment of target.split('/').filter(item => item !== '')) {
    current = `${current}/${segment}`
    crumbs.push({ label: segment, path: current })
  }
  return crumbs
}

function browseErrorText(error: unknown): string {
  if (error instanceof ConnectionError) {
    if (error.code === 'NOT_FOUND') return FOLDER_UI.notFound
    if (/权限|EACCES|EPERM/.test(error.message)) return FOLDER_UI.noPermission
  }
  return FOLDER_UI.readFailed
}

/** 「打开文件夹」：设备选择 + 路径输入 + 逐级目录浏览。 */
export function OpenFolderDialog(props: OpenFolderDialogProps): ReactNode {
  const initial = defaultDevice(props.devices, props.initialDeviceId)
  const initialPath = (id: string): string => props.cwdForDevice(id) || props.homeForDevice(id)
  const [deviceId, setDeviceId] = useState<string | undefined>(initial)
  const [path, setPath] = useState(initial === undefined ? '' : initialPath(initial))
  const [listingPath, setListingPath] = useState(initial === undefined ? '' : initialPath(initial))
  const [entries, setEntries] = useState<FsEntry[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [browseError, setBrowseError] = useState<string | undefined>(undefined)
  const [showHidden, setShowHidden] = useState(false)
  const requestSeq = useRef(0)
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const mounted = useRef(true)
  const crumbRef = useRef<HTMLDivElement>(null)

  const device = props.devices.find(item => item.deviceId === deviceId)
  const unavailable = device === undefined ? FOLDER_UI.noDevice : folderEntryUnavailableText(device, 'open')
  const home = deviceId === undefined ? '' : props.homeForDevice(deviceId)
  const openPath = expandHomePath(path, home)
  const canOpen = unavailable === undefined && deviceId !== undefined && openPath !== ''

  const clearDebounce = (): void => {
    if (debounceTimer.current !== undefined) {
      clearTimeout(debounceTimer.current)
      debounceTimer.current = undefined
    }
  }

  const load = useCallback(
    (targetDevice: string, targetPath: string): void => {
      const seq = ++requestSeq.current
      setLoading(true)
      setBrowseError(undefined)
      void props
        .listDirectory(targetDevice, targetPath)
        .then(list => {
          if (!mounted.current || seq !== requestSeq.current) return
          setEntries(list)
          setListingPath(targetPath)
          setLoading(false)
        })
        .catch((error: unknown) => {
          if (!mounted.current || seq !== requestSeq.current) return
          setEntries(null)
          setListingPath(targetPath)
          setBrowseError(browseErrorText(error))
          setLoading(false)
        })
    },
    [props.listDirectory],
  )

  useEffect(() => {
    mounted.current = true
    if (initial !== undefined) load(initial, initialPath(initial))
    return () => {
      mounted.current = false
      clearDebounce()
    }
    // 只在打开弹窗时列一次初始目录；设备切换由芯片点击显式重列。
  }, [])

  // 路径较深时面包屑横向溢出，始终滚到末尾让当前文件夹可见。
  useEffect(() => {
    const node = crumbRef.current
    if (node !== null) node.scrollLeft = node.scrollWidth
  }, [listingPath])

  const enter = (targetDevice: string, targetPath: string): void => {
    clearDebounce()
    setPath(targetPath)
    load(targetDevice, targetPath)
  }

  const changeDevice = (nextDevice: string): void => {
    if (nextDevice === deviceId) return
    clearDebounce()
    setDeviceId(nextDevice)
    setShowHidden(false)
    setEntries(null)
    setBrowseError(undefined)
    enter(nextDevice, initialPath(nextDevice))
  }

  const onPathChange = (value: string): void => {
    setPath(value)
    clearDebounce()
    if (deviceId === undefined) return
    const targetDevice = deviceId
    debounceTimer.current = setTimeout(() => {
      debounceTimer.current = undefined
      const expanded = expandHomePath(value, props.homeForDevice(targetDevice))
      if (!expanded.startsWith('/')) return
      load(targetDevice, expanded)
    }, 300)
  }

  const visibleEntries = (entries ?? []).filter(
    entry =>
      (entry.type === 'dir' || entry.type === 'symlink') &&
      (showHidden || !entry.name.startsWith('.')),
  )

  const submitLabel =
    openPath === ''
      ? FOLDER_UI.submit
      : openPath === '/'
        ? FOLDER_UI.submitRoot
        : FOLDER_UI.submitNamed(basename(openPath))

  const submit = (): void => {
    if (!canOpen || deviceId === undefined) return
    props.onOpen(deviceId, openPath)
  }

  return (
    <Modal label={FOLDER_UI.title} onClose={props.onClose}>
      <div className="dh">
        <h2>{FOLDER_UI.title}</h2>
        <button type="button" className="ib" onClick={props.onClose} aria-label={FOLDER_UI.close}>
          <Icon name="x" />
        </button>
      </div>
      <div className="db">
        <div className="chips" role="radiogroup" aria-label={FOLDER_UI.device}>
          {props.devices.map(item => {
            const disabled = item.status !== 'online' || !deviceCapAvailable(item, 'fs')
            return (
              <button
                key={item.deviceId}
                type="button"
                className={`chip${item.deviceId === deviceId ? ' on' : ''}`}
                role="radio"
                aria-checked={item.deviceId === deviceId}
                disabled={disabled}
                title={disabled ? (item.status !== 'online' ? FOLDER_UI.noDevice : FOLDER_UI.outdated) : undefined}
                onClick={() => changeDevice(item.deviceId)}
              >
                <DeviceIcon
                  device={item}
                  status={disabled ? 'offline' : 'online'}
                  surface="card"
                  size="sm"
                />
                {item.hostname}
              </button>
            )
          })}
        </div>
        <label className="field">
          <span>{FOLDER_UI.pathLabel}</span>
          <input
            className="input"
            style={{ fontFamily: 'var(--mono)' }}
            value={path}
            aria-label={FOLDER_UI.pathAria}
            data-autofocus
            autoComplete="off"
            spellCheck={false}
            placeholder={deviceId === undefined ? '' : props.homeForDevice(deviceId)}
            onChange={event => onPathChange(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter') submit()
            }}
          />
        </label>
        {unavailable === undefined ? null : (
          <div className="note warn" role="status">
            <Icon name="warn" />
            <div>{unavailable === DEVICE_NEEDS_UPDATE_TEXT ? FOLDER_UI.outdated : unavailable}</div>
          </div>
        )}
        {deviceId === undefined ? null : (
          <div className="fbrowse" aria-label={FOLDER_UI.browseAria}>
            <div className="fcrumb">
              <div className="fcrumb-path" ref={crumbRef} aria-label={FOLDER_UI.breadcrumbAria}>
                {breadcrumbs(listingPath === '' ? path : listingPath, home).map((crumb, index) => (
                  <span key={crumb.path} className="fcrumb-item">
                    {index > 0 ? <span className="fcrumb-sep">/</span> : null}
                    <button
                      type="button"
                      className="fcrumb-link"
                      onClick={() => enter(deviceId, crumb.path)}
                    >
                      {crumb.label}
                    </button>
                  </span>
                ))}
              </div>
              <button
                type="button"
                className="btn sm"
                disabled={home === ''}
                onClick={() => enter(deviceId, home)}
              >
                {FOLDER_UI.home}
              </button>
              <button
                type="button"
                className={`btn sm${showHidden ? ' on' : ''}`}
                aria-pressed={showHidden}
                onClick={() => setShowHidden(value => !value)}
              >
                {FOLDER_UI.showHidden}
              </button>
            </div>
            <div className="fbrowse-list">
              {loading ? (
                <div className="fbrowse-status" role="status">
                  {FOLDER_UI.loading}
                </div>
              ) : browseError === undefined ? (
                <>
                  {listingPath === '/' ? null : (
                    <button
                      type="button"
                      className="ft-row frow"
                      onClick={() => enter(deviceId, parentPath(listingPath))}
                    >
                      <Icon name="up" className="ft-icon" />
                      <span className="ft-name">{FOLDER_UI.parent}</span>
                    </button>
                  )}
                  {visibleEntries.map(entry => (
                    <button
                      key={`${entry.type}\u0000${entry.name}`}
                      type="button"
                      className="ft-row frow"
                      onClick={() => enter(deviceId, joinPath(listingPath, entry.name))}
                    >
                      <Icon name="folder" className="ft-icon" />
                      <span className="ft-name">{entry.name}</span>
                    </button>
                  ))}
                  {visibleEntries.length === 0 ? (
                    <div className="fbrowse-status" role="status">
                      {FOLDER_UI.empty}
                    </div>
                  ) : null}
                </>
              ) : (
                <div className="fbrowse-status err" role="status">
                  {browseError}
                </div>
              )}
            </div>
          </div>
        )}
        {props.error === undefined ? null : (
          <div className="note err" role="alert">
            <Icon name="alert" />
            <div>{props.error}</div>
          </div>
        )}
        <p className="muted small" style={{ margin: '12px 0 0' }}>
          {FOLDER_UI.hint}
        </p>
      </div>
      <div className="df">
        <button type="button" className="btn" onClick={props.onClose}>
          {FOLDER_UI.cancel}
        </button>
        <button type="button" className="btn pri" disabled={!canOpen} onClick={submit}>
          <Icon name="folder" />
          {submitLabel}
        </button>
      </div>
    </Modal>
  )
}
