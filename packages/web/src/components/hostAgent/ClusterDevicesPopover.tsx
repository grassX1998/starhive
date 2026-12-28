import type { HostAgentDeviceOverview } from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import styles from './HostAgentView.module.css'

export interface ClusterDevicesPanelProps {
  devices: readonly HostAgentDeviceOverview[]
  onBack?: () => void
}

/** 集群在线节点态势列表面板（收纳于 `···` 菜单或独立浮层中展示）。 */
export function ClusterDevicesPanel({ devices, onBack }: ClusterDevicesPanelProps): ReactNode {
  const onlineCount = devices.filter(d => d.online).length
  return (
    <div className={styles.clusterDropdown} data-testid="host-agent-cluster-dropdown">
      <div className={styles.clusterDropdownHead}>
        {onBack !== undefined ? (
          <button
            type="button"
            className={styles.clusterBackBtn}
            data-testid="host-agent-cluster-back"
            onClick={onBack}
          >
            ‹ 返回
          </button>
        ) : null}
        <span>集群节点态势</span>
        <span className={styles.clusterHeadCount}>
          {onlineCount}/{devices.length} 在线
        </span>
      </div>
      {devices.map(dev => (
        <div key={dev.deviceId} className={styles.clusterRow}>
          <div className={styles.clusterRowMain}>
            <span
              className={`${styles.statusDot} ${dev.online ? styles.statusDotOnline : styles.statusDotOffline}`}
            />
            <span className={styles.clusterHost}>{dev.hostname}</span>
            {dev.isSelf ? <span className={styles.metaPill}>本机</span> : null}
            <span className={styles.metaPill}>{dev.role}</span>
          </div>
          <div className={styles.clusterRowMeta}>
            <span>项目 {dev.managedProjectsCount}</span>
            <span>活跃 {dev.activeTasksCount}</span>
            {dev.blockedDecisionsCount > 0 ? (
              <span className={styles.blockedText}>待决策 {dev.blockedDecisionsCount}</span>
            ) : null}
            {!dev.isSelf ? (
              <span>{dev.canDispatch ? '可调度' : dev.online ? '只读' : '离线'}</span>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  )
}

export interface ClusterDevicesPopoverProps {
  devices: readonly HostAgentDeviceOverview[]
}

export function ClusterDevicesPopover(props: ClusterDevicesPopoverProps): ReactNode {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  if (props.devices.length <= 1) return null
  const onlineCount = props.devices.filter(d => d.online).length

  return (
    <div className={styles.menuAnchor} ref={rootRef}>
      <button
        type="button"
        className={styles.clusterPill}
        data-testid="host-agent-cluster-pill"
        onClick={() => setOpen(v => !v)}
      >
        <span className={`${styles.statusDot} ${styles.statusDotOnline}`} />
        <span>
          集群 {onlineCount}/{props.devices.length} 在线 ▾
        </span>
      </button>
      {open ? <ClusterDevicesPanel devices={props.devices} /> : null}
    </div>
  )
}
