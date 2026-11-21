import type { DeviceSummary, SessionInfo, SessionKind } from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import {
  KIND_DESCRIPTION,
  KIND_LABEL,
  SESSION_KIND_ORDER,
  sessionDisplayName,
  sessionDisplayNames,
  sessionKindAvailable,
  sessionKindMissingText,
  type ConnectionPhase,
} from '../copy'
import { Icon } from '../icons'
import { isMac } from '../hooks/useHotkeys'

const MOD = isMac() ? '⌘' : 'Ctrl+'
const ALT = isMac() ? '⌥' : 'Alt+'

export interface EmptyStateProps {
  devices: DeviceSummary[]
  sessions: Record<string, SessionInfo[]>
  connection: ConnectionPhase
  canWrite: boolean
  sidebarVisible: boolean
  creatingKind: SessionKind | null
  creatingDeviceId: string | null
  cwdForDevice: (deviceId: string) => string
  onSelectDevice: (deviceId: string) => void
  onOpenSession: (deviceId: string, session: SessionInfo) => void
  onCreate: (deviceId: string, kind: SessionKind) => void
  onAddDevice: () => void
  onShowSidebar: () => void
  onMoreOptions: (deviceId: string) => void
}

/** 空状态即「开始一个会话」：三张类型卡片点一下就创建并打开终端。 */
export function EmptyState(props: EmptyStateProps): ReactNode {
  const online = props.devices.filter(device => device.status === 'online')
  const [selected, setSelected] = useState<string | undefined>(online[0]?.deviceId)

  useEffect(() => {
    if (selected !== undefined && online.some(device => device.deviceId === selected)) return
    setSelected(online[0]?.deviceId)
  }, [online, selected])

  const device = props.devices.find(item => item.deviceId === selected)
  const canCreate = props.canWrite && device !== undefined && device.status === 'online'
  const cwd = selected === undefined ? '' : props.cwdForDevice(selected)
  const recent: Array<{ device: DeviceSummary; session: SessionInfo; label: string }> = []
  for (const item of props.devices) {
    if (item.status !== 'online') continue
    const list = props.sessions[item.deviceId] ?? []
    const labels = sessionDisplayNames(list)
    for (const session of list) {
      recent.push({
        device: item,
        session,
        label: labels.get(session.name) ?? sessionDisplayName(session),
      })
    }
  }

  return (
    <div className="empty">
      <div className="ew">
        {props.sidebarVisible ? null : (
          <button
            type="button"
            className="btn sm"
            style={{ marginBottom: 16 }}
            onClick={props.onShowSidebar}
          >
            <Icon name="side" />
            显示侧边栏
          </button>
        )}
        <h2>开始一个会话</h2>
        <div className="sub">
          {online.length > 0 ? (
            <>
              在{' '}
              <select
                className="sel2"
                aria-label="设备"
                value={selected ?? ''}
                onChange={event => {
                  setSelected(event.target.value)
                  props.onSelectDevice(event.target.value)
                }}
              >
                {online.map(item => (
                  <option key={item.deviceId} value={item.deviceId}>
                    {item.hostname}
                  </option>
                ))}
              </select>{' '}
              的 <code style={{ fontFamily: 'var(--mono)' }}>{cwd || '设备主目录'}</code> 中打开
            </>
          ) : props.connection !== 'open' ? (
            '正在重新连接，稍候…'
          ) : (
            '当前没有在线设备，先添加一台吧'
          )}
        </div>
        <div className="kinds">
          {SESSION_KIND_ORDER.map((kind, index) => {
            const busy =
              props.creatingKind === kind && props.creatingDeviceId === selected && props.creatingKind !== null
            const unavailable = !sessionKindAvailable(device, kind)
            const unavailableText = unavailable ? sessionKindMissingText(kind) : undefined
            return (
              <button
                key={kind}
                type="button"
                className="kind"
                disabled={!canCreate || props.creatingKind !== null || cwd === '' || unavailable}
                aria-label={kind === 'shell' ? '新建终端' : `新建 ${KIND_LABEL[kind]} 会话`}
                title={unavailableText}
                onClick={() => {
                  if (selected !== undefined) props.onCreate(selected, kind)
                }}
              >
                <span className="kic">{busy ? <span className="spin" /> : <Icon name={kind} />}</span>
                <b>{KIND_LABEL[kind]}</b>
                <span>{unavailableText ?? KIND_DESCRIPTION[kind]}</span>
              </button>
            )
          })}
        </div>
        {online.length === 0 && props.connection === 'open' ? (
          <button
            type="button"
            className="btn pri"
            style={{ marginTop: 16 }}
            disabled={!props.canWrite}
            onClick={props.onAddDevice}
          >
            <Icon name="plus" />
            添加设备
          </button>
        ) : null}

        {recent.length > 0 ? (
          <div className="recent">
            <h3>继续已有会话</h3>
            {recent.slice(0, 4).map(({ device: item, session, label }) => (
              <button
                key={`${item.deviceId}\u0000${session.name}`}
                type="button"
                className="rl"
                title={`${label} · ${item.hostname} · ${session.cwd}`}
                onClick={() => props.onOpenSession(item.deviceId, session)}
              >
                <Icon name={session.kind} />
                {label}
                <span className="m">{item.hostname}</span>
              </button>
            ))}
          </div>
        ) : null}

        <div className="hints">
          <span>
            <kbd>{MOD}K</kbd> 搜索与命令
          </span>
          <span>
            <kbd>{ALT}T</kbd> 新建终端
          </span>
          <span>
            <kbd>{ALT}J</kbd> 运行命令
          </span>
          <span>
            更改目录：
            <button
              type="button"
              className="linkbtn"
              onClick={() => {
                if (selected !== undefined) props.onMoreOptions(selected)
              }}
            >
              更多选项
            </button>
          </span>
        </div>
      </div>
    </div>
  )
}
