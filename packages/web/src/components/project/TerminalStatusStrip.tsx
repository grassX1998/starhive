import type { DeviceSummary } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { APP_UI } from '../../copy'
import type { TerminalTab } from '../../state/appState'
import { Icon } from '../../icons'

export interface TerminalStatusStripProps {
  tab: TerminalTab
  connectionOpen: boolean
  device: DeviceSummary | undefined
  onReconnect: () => void
  onClose: () => void
}

/**
 * 终端状态条：重连中 / 断线 / 输出过快 / 会话结束。
 *
 * 与 v1 `App.renderStrip` 行为一致：slow/error/gone 只等用户操作，不自动重试。
 */
export function TerminalStatusStrip(props: TerminalStatusStripProps): ReactNode {
  const { tab, connectionOpen, device } = props
  if (!connectionOpen) {
    return (
      <div className="strip" role="status">
        <span className="spin" aria-hidden="true" />
        重连中…
        <span className="grow" />
      </div>
    )
  }
  const reconnectDisabled = device?.status !== 'online'
  if (tab.status === 'slow') {
    return (
      <div className="strip err" role="alert">
        <Icon name="alert" />
        输出过快，连接已断开
        <span className="grow" />
        <button
          type="button"
          className="btn sm"
          disabled={reconnectDisabled}
          onClick={props.onReconnect}
        >
          重新连接
        </button>
      </div>
    )
  }
  if (tab.status === 'error') {
    return (
      <div className="strip err" role="alert">
        <Icon name="alert" />
        连接出错
        <span className="grow" />
        <button
          type="button"
          className="btn sm"
          disabled={reconnectDisabled}
          onClick={props.onReconnect}
        >
          重新连接
        </button>
      </div>
    )
  }
  if (tab.status === 'gone') {
    return (
      <div className="strip" role="status">
        <Icon name="info" />
        {APP_UI.terminalEndedNotice}
        <span className="grow" />
        <button type="button" className="btn sm" onClick={props.onClose}>
          {APP_UI.closeTab}
        </button>
      </div>
    )
  }
  if (tab.status === 'offline') {
    return (
      <div className="strip" role="status">
        <span className="dot off" aria-hidden="true" />
        {tab.notice ?? `${device?.hostname ?? '设备'} 已离线，恢复后会自动重连`}
        <span className="grow" />
      </div>
    )
  }
  if (tab.status === 'reconnecting' || tab.status === 'connecting') {
    return (
      <div className="strip" role="status">
        <span className="spin" aria-hidden="true" />
        {tab.notice ?? (tab.status === 'connecting' ? '正在连接…' : '重连中…')}
        <span className="grow" />
      </div>
    )
  }
  return null
}
