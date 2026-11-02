/**
 * Gateway status card at the top of the device column (WP13).
 *
 * Process state, entry listeners and control-route backend checks are three
 * separate facts. A failed observation keeps the last known projection and
 * never claims a device is online.
 *
 * @module @starhive/web/views/device/GatewayStatus
 */
import { useCallback, useEffect, useState } from 'react'
import type { StarhiveApi } from '../../api/client'
import type { GatewayStatusView, GatewayView } from '../../api/types'
import { projectGateway, type GatewayProjection } from './gateway-state'

export function GatewayStatus({
  api,
  onProjection,
}: {
  api: StarhiveApi
  onProjection: (projection: GatewayProjection, gateway: GatewayView | null) => void
}) {
  const [gateway, setGateway] = useState<GatewayView | null>(null)
  const [status, setStatus] = useState<GatewayStatusView | null>(null)
  const [observationError, setObservationError] = useState(false)
  const [loading, setLoading] = useState(true)
  const [originTrusted, setOriginTrusted] = useState<boolean | undefined>(undefined)

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const list = await api.gatewaysList()
      setOriginTrusted(list.enrollmentOriginTrusted)
      const first = list.gateways[0] ?? null
      setGateway(first)
      if (first === null) {
        setStatus(null)
        setObservationError(false)
        return
      }
      try {
        const next = await api.gatewayStatus(first.id)
        setStatus(next)
        setObservationError(false)
      } catch {
        setStatus(null)
        setObservationError(true)
      }
    } catch {
      // Keep the last authoritative marker; a failed refresh is not evidence.
      setGateway(null)
      setStatus(null)
      setObservationError(true)
    } finally {
      setLoading(false)
    }
  }, [api])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => void refresh(), 15_000)
    return () => window.clearInterval(timer)
  }, [refresh])

  const projection: GatewayProjection = projectGateway({
    status,
    gateway,
    observationError,
    ...(originTrusted === undefined ? {} : { enrollmentOriginTrusted: originTrusted }),
  })

  useEffect(() => {
    onProjection(
      projectGateway({
        status,
        gateway,
        observationError,
        ...(originTrusted === undefined ? {} : { enrollmentOriginTrusted: originTrusted }),
      }),
      gateway,
    )
  }, [gateway, observationError, onProjection, originTrusted, status])

  return (
    <section
      className="sh-device-gateway"
      data-device-gateway
      data-device-gateway-health={projection.health}
    >
      <div className="sh-device-gateway-head">
        <div>
          <span className="sh-device-caption">本机 gateway</span>
          <strong>{gateway?.id ?? '尚未配置'}</strong>
        </div>
        <span className="sh-badge" data-device-gateway-process>
          {loading ? '载入中' : projection.process}
        </span>
      </div>
      {loading ? (
        <p className="sh-device-notice">正在读取 gateway 观测…</p>
      ) : (
        <>
          <dl className="sh-device-facts sh-device-gateway-facts">
            <dt>入口可达性</dt>
            <dd data-device-gateway-entry>{projection.entry}</dd>
            <dt>到 control 路由</dt>
            <dd data-device-gateway-route>{projection.route}</dd>
          </dl>
          {projection.entries.length > 0 ? (
            <p className="sh-device-gateway-entry sh-device-mono" data-device-gateway-address>
              {projection.entries.join(' · ')}
            </p>
          ) : null}
          <p className="sh-device-notice" data-device-gateway-copy>
            {projection.title === '本机 gateway' ? null : <strong>{projection.title} · </strong>}
            {projection.copy}
          </p>
          <div className="sh-device-gateway-foot">
            <span className="sh-device-mono">
              观测：{projection.observedAt ?? '未知'}
              {projection.health === 'unknown' ? '（可能已过期）' : ''}
            </span>
            <button type="button" className="sh-link" onClick={() => void refresh()}>
              刷新状态
            </button>
          </div>
        </>
      )}
    </section>
  )
}
