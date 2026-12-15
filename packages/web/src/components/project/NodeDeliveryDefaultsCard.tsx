import type { NodeDeliveryDefaults, ProjectDeliveryMode } from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { PROJECT_SCM_UI } from '../../copy'
import { Button } from '../../ui'

export interface NodeDeliveryDefaultsCardProps {
  deviceId: string
  online: boolean
  canWrite: boolean
  uiConnection: UiConnection | null
  initialDefaults?: NodeDeliveryDefaults | undefined
  autoLoad?: boolean
  onSaved?: (next: NodeDeliveryDefaults | undefined) => void
  onToast?: (message: string) => void
}

type NodeModeChoice = 'global' | ProjectDeliveryMode

export function NodeDeliveryDefaultsCard(props: NodeDeliveryDefaultsCardProps): ReactNode {
  const { deviceId, online, canWrite, uiConnection, initialDefaults, autoLoad = false } = props
  const [choice, setChoice] = useState<NodeModeChoice>(initialDefaults?.mode ?? 'global')
  const [loadedDefaults, setLoadedDefaults] = useState<NodeDeliveryDefaults | undefined>(
    initialDefaults,
  )
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!autoLoad) {
      setLoadedDefaults(initialDefaults)
      setChoice(initialDefaults?.mode ?? 'global')
      return
    }
    if (
      uiConnection === null ||
      deviceId === '' ||
      !online ||
      typeof uiConnection.scm.nodeDeliveryGet !== 'function'
    ) {
      setLoadedDefaults(undefined)
      setChoice('global')
      return
    }
    let active = true
    setLoading(true)
    setError(null)
    void uiConnection.scm
      .nodeDeliveryGet(deviceId)
      .then(res => {
        if (!active) return
        setLoadedDefaults(res.deliveryDefaults)
        setChoice(res.deliveryDefaults?.mode ?? 'global')
      })
      .catch(err => {
        if (!active) return
        setError(err instanceof Error ? err.message : '读取节点默认交付策略失败')
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [autoLoad, deviceId, initialDefaults, online, uiConnection])

  const currentSavedChoice: NodeModeChoice = loadedDefaults?.mode ?? 'global'
  const dirty = choice !== currentSavedChoice

  const save = async (): Promise<void> => {
    if (uiConnection === null || deviceId === '') return
    setSaving(true)
    setError(null)
    try {
      const nextPayload: NodeDeliveryDefaults | undefined =
        choice === 'global'
          ? (() => {
              if (loadedDefaults === undefined) return undefined
              const { mode: _removed, ...rest } = loadedDefaults
              return Object.keys(rest).length > 0 ? rest : undefined
            })()
          : { ...(loadedDefaults ?? {}), mode: choice }
      const res = await uiConnection.scm.nodeDeliveryPut(deviceId, nextPayload)
      setLoadedDefaults(res.deliveryDefaults)
      setChoice(res.deliveryDefaults?.mode ?? 'global')
      props.onSaved?.(res.deliveryDefaults)
      props.onToast?.(PROJECT_SCM_UI.nodeDeliverySavedToast)
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存节点默认交付策略失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="scm-detect-box"
      data-testid="node-delivery-defaults-card"
      style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
    >
      <div className="scm-field-row">
        <span className="small">
          <strong>{PROJECT_SCM_UI.nodeDeliveryTitle}</strong>
        </span>
        <Button
          size="sm"
          variant={dirty ? 'primary' : 'default'}
          data-testid="node-delivery-save-btn"
          disabled={!canWrite || !online || loading || saving || !dirty || uiConnection === null}
          onClick={() => void save()}
        >
          {saving ? PROJECT_SCM_UI.nodeDeliverySavingBtn : PROJECT_SCM_UI.nodeDeliverySaveBtn}
        </Button>
      </div>
      <span className="small muted">{PROJECT_SCM_UI.nodeDeliverySubtitle}</span>
      {error !== null ? (
        <span className="small" style={{ color: 'var(--err)' }} role="alert">
          {error}
        </span>
      ) : null}
      <div
        className="scm-mode-seg"
        role="radiogroup"
        aria-label={PROJECT_SCM_UI.nodeDeliveryTitle}
      >
        {(
          [
            ['global', PROJECT_SCM_UI.nodeDeliveryInheritGlobal],
            ['autopilot', PROJECT_SCM_UI.deliveryModeAutopilot],
            ['prompt', PROJECT_SCM_UI.deliveryModePrompt],
            ['manual', PROJECT_SCM_UI.deliveryModeManual],
          ] as const
        ).map(([val, label]) => (
          <button
            key={val}
            type="button"
            role="radio"
            aria-checked={choice === val}
            data-testid={`node-delivery-mode-${val}`}
            disabled={!canWrite || !online || loading || saving}
            className={`scm-mode-btn${choice === val ? ' on' : ''}`}
            onClick={() => setChoice(val)}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  )
}
