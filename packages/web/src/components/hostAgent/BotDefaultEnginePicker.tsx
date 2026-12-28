import {
  DEFAULT_ENGINE,
  engineStatusOf,
  type DeviceSummary,
  type EngineName,
} from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { Icon } from '../../icons'
import { getWebAgentPlugin, WEB_AGENT_PLUGINS } from '../agent/plugins/registry'
import styles from './HostAgentView.module.css'

export interface BotDefaultEnginePickerProps {
  botId: string
  defaultEngine?: EngineName
  hostDeviceId: string
  devices: readonly DeviceSummary[]
  canWrite: boolean
  disabled?: boolean
  onSelectEngine: (engine: EngineName | null) => Promise<void>
}

interface EngineAvailability {
  tier: 'host' | 'cluster' | 'missing'
  chipText: string
  subText: string
}

function resolveEngineAvailability(
  engine: EngineName,
  hostDeviceId: string,
  devices: readonly DeviceSummary[],
): EngineAvailability {
  const hostDevice = devices.find(d => d.deviceId === hostDeviceId)
  const hostEntry = engineStatusOf(hostDevice?.engines, engine)
  const totalDevices = devices.length
  const readyDevices = devices.filter(d => engineStatusOf(d.engines, engine)?.status === 'ready')

  if (hostEntry?.status === 'ready') {
    const ver = hostEntry.activeVersion?.trim()
    const chipText = ver && ver.length > 0 ? (ver.startsWith('v') ? ver : `v${ver}`) : '已就绪'
    const subText =
      totalDevices > 1
        ? `当前宿主就绪 · 集群 ${readyDevices.length}/${totalDevices} 节点可用`
        : '当前宿主已就绪'
    return { tier: 'host', chipText, subText }
  }

  if (readyDevices.length > 0) {
    return {
      tier: 'cluster',
      chipText: `${readyDevices.length}/${totalDevices} 节点可用`,
      subText: '当前宿主未安装，仅集群其他节点就绪',
    }
  }

  return {
    tier: 'missing',
    chipText: '未安装',
    subText: '全集群暂未安装，可在设置 → Agent 引擎安装',
  }
}

export function BotDefaultEnginePicker({
  defaultEngine,
  hostDeviceId,
  devices,
  canWrite,
  disabled,
  onSelectEngine,
}: BotDefaultEnginePickerProps): ReactNode {
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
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

  const effectiveEngine: EngineName = defaultEngine ?? DEFAULT_ENGINE
  const effectivePlugin = getWebAgentPlugin(effectiveEngine)
  const defaultPlugin = getWebAgentPlugin(DEFAULT_ENGINE)
  const effectiveAvail = resolveEngineAvailability(effectiveEngine, hostDeviceId, devices)
  const isFollowingDefault = defaultEngine === undefined

  const fullLabel = isFollowingDefault
    ? `默认 · ${defaultPlugin.descriptor.shortLabel ?? defaultPlugin.descriptor.id}`
    : effectivePlugin.descriptor.label
  const shortLabel = isFollowingDefault
    ? `默认 · ${defaultPlugin.descriptor.id}`
    : (effectivePlugin.descriptor.shortLabel ?? effectivePlugin.descriptor.id)

  const handlePick = async (next: EngineName | null): Promise<void> => {
    if (saving || !canWrite) return
    setSaving(true)
    try {
      await onSelectEngine(next)
      setOpen(false)
    } finally {
      setSaving(false)
    }
  }

  const defaultAvail = resolveEngineAvailability(DEFAULT_ENGINE, hostDeviceId, devices)

  return (
    <div className={styles.menuAnchor} ref={rootRef}>
      <button
        type="button"
        className={`${styles.enginePill} ${open ? styles.enginePillOpen : ''}`}
        data-testid="bot-default-engine-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`默认执行引擎：${fullLabel}`}
        title={`当前默认执行引擎：${fullLabel}（${effectiveAvail.subText}）`}
        disabled={disabled === true || saving}
        onClick={() => setOpen(v => !v)}
      >
        <Icon name={effectivePlugin.icon} />
        <span className={styles.enginePillLabelFull}>{fullLabel}</span>
        <span className={styles.enginePillLabelShort}>{shortLabel}</span>
        {effectiveAvail.tier !== 'host' ? (
          <span
            className={`${styles.statusDot} ${
              effectiveAvail.tier === 'cluster' ? styles.statusDotWarn : styles.statusDotOffline
            }`}
          />
        ) : null}
        <span className={styles.enginePillChev} aria-hidden="true">▾</span>
      </button>

      {open ? (
        <div
          className={styles.enginePopover}
          role="menu"
          data-testid="bot-default-engine-menu"
        >
          <div className={styles.enginePopoverHead}>
            <strong>Bot 默认执行引擎</strong>
            <span>全集群同步</span>
          </div>

          <button
            type="button"
            role="menuitemradio"
            aria-checked={isFollowingDefault}
            disabled={!canWrite || saving}
            className={`${styles.engineOption} ${isFollowingDefault ? styles.engineOptionSelected : ''}`}
            data-testid="bot-default-engine-option-default"
            onClick={() => void handlePick(null)}
          >
            <div className={styles.engineOptionLeft}>
              <Icon name={defaultPlugin.icon} />
              <div className={styles.engineOptionMeta}>
                <div className={styles.engineOptionTitle}>
                  <span>跟随全局默认</span>
                  {isFollowingDefault ? <span className={styles.engineOptionCheck}>✓</span> : null}
                </div>
                <div className={styles.engineOptionSub}>
                  自动使用全局默认 ({defaultPlugin.descriptor.label})
                </div>
              </div>
            </div>
            <span
              className={`${styles.engineChip} ${
                defaultAvail.tier === 'host'
                  ? styles.engineChipOk
                  : defaultAvail.tier === 'cluster'
                    ? styles.engineChipWarn
                    : styles.engineChipOff
              }`}
            >
              {defaultAvail.chipText}
            </span>
          </button>

          <div className={styles.popoverDivider} />

          {WEB_AGENT_PLUGINS.map(plugin => {
            const id = plugin.descriptor.id
            const selected = defaultEngine === id
            const avail = resolveEngineAvailability(id, hostDeviceId, devices)
            return (
              <button
                key={id}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                disabled={!canWrite || saving}
                className={`${styles.engineOption} ${selected ? styles.engineOptionSelected : ''}`}
                data-testid={`bot-default-engine-option-${id}`}
                onClick={() => void handlePick(id)}
              >
                <div className={styles.engineOptionLeft}>
                  <Icon name={plugin.icon} />
                  <div className={styles.engineOptionMeta}>
                    <div className={styles.engineOptionTitle}>
                      <span>{plugin.descriptor.label}</span>
                      {selected ? <span className={styles.engineOptionCheck}>✓</span> : null}
                    </div>
                    <div className={styles.engineOptionSub}>{avail.subText}</div>
                  </div>
                </div>
                <span
                  className={`${styles.engineChip} ${
                    avail.tier === 'host'
                      ? styles.engineChipOk
                      : avail.tier === 'cluster'
                        ? styles.engineChipWarn
                        : styles.engineChipOff
                  }`}
                >
                  {avail.chipText}
                </span>
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
