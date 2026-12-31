import {
  toForwardCompatibleSchema,
  webProxyConfigTargetsResponseSchema,
  webProxyHealthResponseSchema,
  webProxyTargetUpsertResponseSchema,
  type DeviceSummary,
  type WebProxyConfigTarget,
  type WebProxyHealthResponse,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { Icon } from '../../../icons'
import { detectHostKind } from '../../../lib/clientBridge'
import { Modal } from '../../Modal'
import { ProxyTargetForm } from './ProxyTargetForm'
import styles from './ProxyTargetManagerModal.module.css'
import {
  buildUpsertRequestFromDraft,
  createEmptyProxyTargetDraft,
  draftFromConfigTarget,
  extractApiErrorMessage,
  type ProxyTargetFormDraft,
} from './proxyEmbedHelpers'

export interface ProxyTargetManagerModalProps {
  open: boolean
  devices?: readonly DeviceSummary[]
  initialTargetId?: string | null
  onClose: () => void
  onTargetsChanged: (focusTargetId?: string) => void
}

/**
 * 集群反代服务管理弹窗（仅 `canWrite` 活跃成员可用）：
 * - 对接 `GET/PUT/DELETE /api/proxy/config/targets` 与单目标探活接口；
 * - 左侧展示已登记列表（明确标示本机 `node-config.json` 覆写只读项与集群同步项）；
 * - 右侧由 `ProxyTargetForm` 承接表单编辑、一键保存测活与删除确认。
 */
export function ProxyTargetManagerModal(props: ProxyTargetManagerModalProps): ReactNode {
  const { open, devices = [], initialTargetId = null, onClose, onTargetsChanged } = props
  const isDesktop = detectHostKind() === 'desktop'

  const initialTargetIdRef = useRef(initialTargetId)
  initialTargetIdRef.current = initialTargetId
  const defaultDeviceIdRef = useRef(devices[0]?.deviceId ?? '')
  defaultDeviceIdRef.current = devices[0]?.deviceId ?? ''

  const [targets, setTargets] = useState<WebProxyConfigTarget[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [mode, setMode] = useState<'edit' | 'create'>('create')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [draft, setDraft] = useState<ProxyTargetFormDraft>(() =>
    createEmptyProxyTargetDraft(devices[0]?.deviceId ?? ''),
  )
  const [saving, setSaving] = useState(false)
  const [probing, setProbing] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [probeResult, setProbeResult] = useState<WebProxyHealthResponse | null>(null)

  const selectedTarget = useMemo(
    () => (mode === 'edit' && selectedId !== null ? targets.find(t => t.id === selectedId) ?? null : null),
    [mode, selectedId, targets],
  )
  const isLocalReadOnly = selectedTarget?.source === 'local'

  const existingGroups = useMemo(() => {
    const set = new Set<string>()
    for (const item of targets) {
      if (item.group !== undefined && item.group.trim().length > 0) set.add(item.group.trim())
    }
    return [...set]
  }, [targets])

  const selectForEdit = useCallback((target: WebProxyConfigTarget) => {
    setMode('edit')
    setSelectedId(target.id)
    setDraft(draftFromConfigTarget(target))
    setFormError(null)
    setStatusMessage(null)
    setProbeResult(null)
    setConfirmDeleteId(null)
  }, [])

  const startCreateNew = useCallback(() => {
    setMode('create')
    setSelectedId(null)
    setDraft(createEmptyProxyTargetDraft(defaultDeviceIdRef.current))
    setFormError(null)
    setStatusMessage(null)
    setProbeResult(null)
    setConfirmDeleteId(null)
  }, [])

  const fetchConfigTargets = useCallback(async (preferId?: string | null) => {
    setLoading(true)
    setLoadError(null)
    try {
      const res = await fetch('/api/proxy/config/targets', {
        method: 'GET',
        credentials: 'include',
        headers: { accept: 'application/json' },
      })
      const json = (await res.json().catch(() => null)) as unknown
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(json, `加载配置失败（HTTP ${res.status}）`))
      }
      const parsed = toForwardCompatibleSchema(webProxyConfigTargetsResponseSchema).parse(json)
      setTargets(parsed.targets)
      const desiredId = preferId !== undefined ? preferId : initialTargetIdRef.current
      const matched =
        desiredId !== null && desiredId !== undefined
          ? parsed.targets.find(t => t.id === desiredId)
          : parsed.targets[0]
      if (matched !== undefined) {
        setMode('edit')
        setSelectedId(matched.id)
        setDraft(draftFromConfigTarget(matched))
      } else {
        setMode('create')
        setSelectedId(null)
        setDraft(createEmptyProxyTargetDraft(defaultDeviceIdRef.current))
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    setFormError(null)
    setStatusMessage(null)
    setProbeResult(null)
    setConfirmDeleteId(null)
    void fetchConfigTargets(initialTargetIdRef.current)
  }, [fetchConfigTargets, open])

  const probeTargetHealth = useCallback(async (targetId: string) => {
    setProbing(true)
    try {
      const res = await fetch(`/api/proxy/targets/${encodeURIComponent(targetId)}/health`, {
        method: 'GET',
        credentials: 'include',
        headers: { accept: 'application/json' },
      })
      const json = (await res.json().catch(() => null)) as unknown
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(json, `探活失败（HTTP ${res.status}）`))
      }
      setProbeResult(toForwardCompatibleSchema(webProxyHealthResponseSchema).parse(json))
    } catch (err) {
      setProbeResult({
        id: targetId,
        online: false,
        latencyMs: 0,
        checkedAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setProbing(false)
    }
  }, [])

  const handleSave = useCallback(
    async (probeAfterSave: boolean) => {
      if (isLocalReadOnly) return
      setFormError(null)
      setStatusMessage(null)
      setConfirmDeleteId(null)
      const built = buildUpsertRequestFromDraft(draft)
      if (!built.ok) {
        setFormError(built.error)
        return
      }
      setSaving(true)
      try {
        const res = await fetch(`/api/proxy/config/targets/${encodeURIComponent(built.id)}`, {
          method: 'PUT',
          credentials: 'include',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(built.body),
        })
        const json = (await res.json().catch(() => null)) as unknown
        if (!res.ok) {
          throw new Error(extractApiErrorMessage(json, `保存失败（HTTP ${res.status}）`))
        }
        const parsed = toForwardCompatibleSchema(webProxyTargetUpsertResponseSchema).parse(json)
        setStatusMessage(`已保存集群服务「${parsed.target.label}」`)
        await fetchConfigTargets(parsed.target.id)
        onTargetsChanged(parsed.target.id)
        if (probeAfterSave) {
          await probeTargetHealth(parsed.target.id)
        }
      } catch (err) {
        setFormError(err instanceof Error ? err.message : String(err))
      } finally {
        setSaving(false)
      }
    },
    [draft, fetchConfigTargets, isLocalReadOnly, onTargetsChanged, probeTargetHealth],
  )

  const handleConfirmDelete = useCallback(async () => {
    if (confirmDeleteId === null) return
    setDeleting(true)
    setFormError(null)
    setStatusMessage(null)
    try {
      const res = await fetch(`/api/proxy/config/targets/${encodeURIComponent(confirmDeleteId)}`, {
        method: 'DELETE',
        credentials: 'include',
        headers: { accept: 'application/json' },
      })
      const json = (await res.json().catch(() => null)) as unknown
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(json, `删除失败（HTTP ${res.status}）`))
      }
      const deletedId = confirmDeleteId
      setConfirmDeleteId(null)
      setProbeResult(null)
      setStatusMessage(`已删除集群服务「${deletedId}」`)
      await fetchConfigTargets(null)
      onTargetsChanged()
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err))
    } finally {
      setDeleting(false)
    }
  }, [confirmDeleteId, fetchConfigTargets, onTargetsChanged])

  const updateDraft = useCallback(
    <K extends keyof ProxyTargetFormDraft>(key: K, value: ProxyTargetFormDraft[K]) => {
      setDraft(prev => ({ ...prev, [key]: value }))
    },
    [],
  )

  if (!open) return null

  return (
    <Modal label="集群服务管理" className={styles.wideModal} onClose={onClose}>
      <div className="dh">
        <h2>集群服务管理</h2>
        <button type="button" className="ib" onClick={onClose} aria-label="关闭">
          <Icon name="x" />
        </button>
      </div>

      {!isDesktop ? (
        <div
          className={styles.securityNotice}
          role="note"
          data-testid="proxy-manager-same-origin-notice"
        >
          安全提示：Web 端内嵌页与主站同源，仅应登记受信任内网服务（不建议登记不可信外部或高危管理面板）。
        </div>
      ) : null}

      <div className={styles.body} data-testid="proxy-manager-modal">
        <aside className={styles.sidebar} data-testid="proxy-manager-list">
          <div className={styles.sidebarHeader}>
            <span className={styles.sidebarTitle}>已登记服务 ({targets.length})</span>
            <div className={styles.sidebarActions}>
              <button
                type="button"
                className={styles.smallBtn}
                disabled={loading}
                onClick={() => void fetchConfigTargets(selectedId)}
              >
                刷新
              </button>
              <button
                type="button"
                className={styles.smallBtn}
                data-testid="proxy-manager-add-btn"
                onClick={startCreateNew}
              >
                + 新增
              </button>
            </div>
          </div>

          <div className={styles.listScroll}>
            {loading && targets.length === 0 ? (
              <div className="muted small" style={{ padding: 10 }}>
                正在加载服务列表…
              </div>
            ) : loadError !== null ? (
              <div className={styles.errorBox} role="alert" data-testid="proxy-manager-load-error">
                {loadError}
              </div>
            ) : targets.length === 0 ? (
              <div className="muted small" style={{ padding: 10 }}>
                暂无已登记服务，点击「+ 新增」创建首个集群服务。
              </div>
            ) : (
              targets.map(item => {
                const active = mode === 'edit' && selectedId === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`${styles.listItem}${active ? ` ${styles.listItemActive}` : ''}`}
                    data-testid={`proxy-manager-item-${item.id}`}
                    onClick={() => selectForEdit(item)}
                  >
                    <div className={styles.listItemTop}>
                      <span className={styles.listItemLabel}>
                        {item.icon ? `${item.icon} ` : ''}
                        {item.label}
                      </span>
                      {item.source === 'local' ? (
                        <span
                          className={`${styles.badge} ${styles.badgeLocal}`}
                          data-testid={`proxy-manager-local-badge-${item.id}`}
                        >
                          本机覆写
                        </span>
                      ) : (
                        <span className={`${styles.badge} ${styles.badgeCluster}`}>集群</span>
                      )}
                    </div>
                    <div className={styles.listItemMeta}>
                      <span className={styles.listItemId}>{item.id}</span>
                      {item.group !== undefined ? <span>· {item.group}</span> : null}
                      {item.resolved === false ? (
                        <span className={`${styles.badge} ${styles.badgeWarn}`}>未解析</span>
                      ) : null}
                    </div>
                  </button>
                )
              })
            )}
          </div>
        </aside>

        <ProxyTargetForm
          mode={mode}
          draft={draft}
          selectedTarget={selectedTarget}
          isLocalReadOnly={isLocalReadOnly}
          devices={devices}
          existingGroups={existingGroups}
          formError={formError}
          statusMessage={statusMessage}
          probeResult={probeResult}
          confirmDeleteId={confirmDeleteId}
          deleting={deleting}
          onUpdateDraft={updateDraft}
          onCancelDelete={() => setConfirmDeleteId(null)}
          onConfirmDelete={() => void handleConfirmDelete()}
        />
      </div>

      <div className="df" style={{ padding: 0, borderTop: 0 }}>
        <div className={styles.footerBar} style={{ width: '100%' }}>
          <div className={styles.footerGroup}>
            {mode === 'edit' && selectedTarget !== null && !isLocalReadOnly ? (
              <button
                type="button"
                className={`btn ${styles.dangerBtn}`}
                data-testid="proxy-form-delete-btn"
                disabled={saving || deleting}
                onClick={() => setConfirmDeleteId(selectedTarget.id)}
              >
                删除服务
              </button>
            ) : null}
            {mode === 'edit' && selectedTarget !== null ? (
              <button
                type="button"
                className="btn"
                data-testid="proxy-form-probe-btn"
                disabled={probing || saving}
                onClick={() => void probeTargetHealth(selectedTarget.id)}
              >
                {probing ? '测活中…' : '立即测活'}
              </button>
            ) : null}
          </div>

          <div className={styles.footerGroup}>
            <button type="button" className="btn" onClick={onClose}>
              关闭
            </button>
            {!isLocalReadOnly ? (
              <>
                <button
                  type="button"
                  className="btn"
                  data-testid="proxy-form-save-btn"
                  disabled={saving || probing || deleting}
                  onClick={() => void handleSave(false)}
                >
                  {saving ? '保存中…' : '保存'}
                </button>
                <button
                  type="button"
                  className="btn pri"
                  data-testid="proxy-form-save-probe-btn"
                  disabled={saving || probing || deleting}
                  onClick={() => void handleSave(true)}
                >
                  {saving || probing ? '处理中…' : '保存并测活'}
                </button>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </Modal>
  )
}
