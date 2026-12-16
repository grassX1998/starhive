import type { DeviceSummary } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'

import type { ScmAccountSummary, ScmAccountTestResponse, ScmProvider, ScmProxyMode } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { SCM_SETTINGS_UI } from '../../copy'
import { Icon } from '../../icons'
import { Button } from '../../ui'
import { NodeDeliveryDefaultsCard } from '../project/NodeDeliveryDefaultsCard'

export interface SettingsScmPaneProps {
  devices: DeviceSummary[]
  uiConnection?: UiConnection | null
  canWrite: boolean
  onToast?: (message: string) => void
}

function defaultHostFor(provider: ScmProvider): string {
  return provider === 'github' ? 'github.com' : 'gitlab.com'
}

function formatError(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'message' in err) {
    const msg = String((err as { message: unknown }).message)
    if (msg.length > 0) return msg
  }
  return '请求失败'
}

export function SettingsScmPane({
  devices,
  uiConnection = null,
  canWrite,
  onToast,
}: SettingsScmPaneProps): ReactNode {
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(
    () => devices.find(item => item.status === 'online')?.deviceId ?? devices[0]?.deviceId ?? '',
  )
  const [accounts, setAccounts] = useState<ScmAccountSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [testResults, setTestResults] = useState<Record<string, ScmAccountTestResponse>>({})
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  const [formOpen, setFormOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [provider, setProvider] = useState<ScmProvider>('github')
  const [name, setName] = useState('')
  const [host, setHost] = useState('github.com')
  const [apiBaseUrl, setApiBaseUrl] = useState('')
  const [token, setToken] = useState('')
  const [proxyMode, setProxyMode] = useState<ScmProxyMode>('auto')
  const [syncDeviceIds, setSyncDeviceIds] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    if (devices.length === 0) {
      setSelectedDeviceId('')
      return
    }
    if (!devices.some(d => d.deviceId === selectedDeviceId)) {
      setSelectedDeviceId(
        devices.find(item => item.status === 'online')?.deviceId ?? devices[0]?.deviceId ?? '',
      )
    }
  }, [devices, selectedDeviceId])

  const selectedDevice = devices.find(item => item.deviceId === selectedDeviceId)
  const selectedOnline = selectedDevice?.status === 'online'
  const otherOnlineDevices = useMemo(
    () => devices.filter(item => item.status === 'online' && item.deviceId !== selectedDeviceId),
    [devices, selectedDeviceId],
  )

  const loadAccounts = useCallback(async (): Promise<void> => {
    if (uiConnection === null || selectedDeviceId === '' || !selectedOnline) {
      setAccounts([])
      return
    }
    setLoading(true)
    setError(null)
    try {
      const res = await uiConnection.scm.accountList(selectedDeviceId)
      setAccounts(res.accounts)
    } catch (failure) {
      setAccounts([])
      setError(formatError(failure))
    } finally {
      setLoading(false)
    }
  }, [selectedDeviceId, selectedOnline, uiConnection])

  useEffect(() => {
    void loadAccounts()
    setConfirmDeleteId(null)
    setTestResults({})
    setFormOpen(false)
  }, [loadAccounts])

  const openCreateForm = (): void => {
    setEditingId(null)
    setProvider('github')
    setName('')
    setHost('github.com')
    setApiBaseUrl('')
    setToken('')
    setProxyMode('auto')
    setSyncDeviceIds([])
    setFormError(null)
    setFormOpen(true)
  }

  const openEditForm = (acc: ScmAccountSummary): void => {
    setEditingId(acc.accountId)
    setProvider(acc.provider)
    setName(acc.name)
    setHost(acc.host)
    setApiBaseUrl(acc.apiBaseUrl)
    setToken('')
    setProxyMode(acc.proxyMode)
    setSyncDeviceIds([])
    setFormError(null)
    setFormOpen(true)
  }

  const toggleSyncDevice = (deviceId: string): void => {
    setSyncDeviceIds(prev =>
      prev.includes(deviceId) ? prev.filter(id => id !== deviceId) : [...prev, deviceId],
    )
  }

  const submitForm = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (uiConnection === null || selectedDeviceId === '') return
    const trimmedName = name.trim()
    const trimmedHost = host.trim()
    const trimmedApi = apiBaseUrl.trim()
    const trimmedToken = token.trim()
    if (trimmedName.length === 0 || trimmedHost.length === 0) {
      setFormError('请填写账号别名与 Host')
      return
    }
    if (editingId === null && trimmedToken.length === 0) {
      setFormError('新增账号必须填写访问令牌（PAT）')
      return
    }
    setSaving(true)
    setFormError(null)
    try {
      const primaryPayload = {
        ...(editingId !== null ? { accountId: editingId } : {}),
        provider,
        name: trimmedName,
        host: trimmedHost,
        ...(trimmedApi.length > 0 ? { apiBaseUrl: trimmedApi } : {}),
        ...(trimmedToken.length > 0 ? { token: trimmedToken } : {}),
        proxyMode,
      }
      await uiConnection.scm.accountPut(selectedDeviceId, primaryPayload)
      let okCount = 1
      let totalCount = 1
      if (trimmedToken.length > 0 && syncDeviceIds.length > 0) {
        totalCount += syncDeviceIds.length
        const syncPayload = {
          provider,
          name: trimmedName,
          host: trimmedHost,
          ...(trimmedApi.length > 0 ? { apiBaseUrl: trimmedApi } : {}),
          token: trimmedToken,
          proxyMode,
        }
        const results = await Promise.allSettled(
          syncDeviceIds.map(devId => uiConnection.scm.accountPut(devId, syncPayload)),
        )
        okCount += results.filter(item => item.status === 'fulfilled').length
      }
      onToast?.(SCM_SETTINGS_UI.savedToast(okCount, totalCount))
      setFormOpen(false)
      setToken('')
      await loadAccounts()
    } catch (failure) {
      setFormError(formatError(failure))
    } finally {
      setSaving(false)
    }
  }

  const runTest = async (accountId: string): Promise<void> => {
    if (uiConnection === null || selectedDeviceId === '') return
    setTestingId(accountId)
    try {
      const result = await uiConnection.scm.accountTest(selectedDeviceId, accountId)
      setTestResults(prev => ({ ...prev, [accountId]: result }))
      if (result.ok) await loadAccounts()
    } catch (failure) {
      setTestResults(prev => ({
        ...prev,
        [accountId]: { ok: false, error: formatError(failure) },
      }))
    } finally {
      setTestingId(null)
    }
  }

  const runDelete = async (accountId: string): Promise<void> => {
    if (uiConnection === null || selectedDeviceId === '') return
    try {
      await uiConnection.scm.accountDelete(selectedDeviceId, accountId)
      setConfirmDeleteId(null)
      onToast?.(SCM_SETTINGS_UI.deletedToast)
      await loadAccounts()
    } catch (failure) {
      setError(formatError(failure))
    }
  }

  return (
    <div className="scm-pane">
      <div className="scm-pane-head">
        <div>
          <h3>{SCM_SETTINGS_UI.title}</h3>
          <p className="muted small" style={{ margin: '4px 0 0' }}>
            {SCM_SETTINGS_UI.subtitle}
          </p>
        </div>
        <Button
          size="sm"
          variant="primary"
          disabled={!canWrite || !selectedOnline || uiConnection === null}
          onClick={openCreateForm}
        >
          <Icon name="plus" />
          {SCM_SETTINGS_UI.addBtn}
        </Button>
      </div>

      {devices.length === 0 ? (
        <div className="grp" style={{ marginTop: 14 }}>
          <div className="gi">
            <div className="l muted small">{SCM_SETTINGS_UI.noDevices}</div>
          </div>
        </div>
      ) : (
        <>
          <div className="scm-dev-pick">
            <label className="small muted" htmlFor="scm-dev-select">
              {SCM_SETTINGS_UI.deviceLabel}
            </label>
            <select
              id="scm-dev-select"
              className="input"
              value={selectedDeviceId}
              onChange={event => setSelectedDeviceId(event.target.value)}
            >
              {devices.map(dev => (
                <option key={dev.deviceId} value={dev.deviceId}>
                  {dev.hostname}
                  {dev.status === 'online' ? '' : `（${SCM_SETTINGS_UI.offlineBadge}）`}
                </option>
              ))}
            </select>
          </div>

          {error === null ? null : (
            <div className="note err" role="alert" style={{ marginTop: 10 }}>
              <Icon name="alert" />
              <div>{error}</div>
            </div>
          )}

          {formOpen ? (
            <form className="scm-acc-form grp" onSubmit={event => void submitForm(event)}>
              <div className="scm-acc-form-title">
                {editingId === null ? SCM_SETTINGS_UI.formAddTitle : SCM_SETTINGS_UI.formEditTitle}
              </div>
              <div className="scm-form-grid">
                <label className="scm-field">
                  <span>{SCM_SETTINGS_UI.providerLabel}</span>
                  <select
                    className="input"
                    value={provider}
                    onChange={event => {
                      const next = event.target.value as ScmProvider
                      setProvider(next)
                      if (host === 'github.com' || host === 'gitlab.com' || host === '') {
                        setHost(defaultHostFor(next))
                      }
                    }}
                  >
                    <option value="github">{SCM_SETTINGS_UI.providerGithub}</option>
                    <option value="gitlab">{SCM_SETTINGS_UI.providerGitlab}</option>
                  </select>
                </label>
                <label className="scm-field">
                  <span>{SCM_SETTINGS_UI.nameLabel}</span>
                  <input
                    className="input"
                    placeholder={SCM_SETTINGS_UI.namePlaceholder}
                    value={name}
                    onChange={event => setName(event.target.value)}
                  />
                </label>
                <label className="scm-field">
                  <span>{SCM_SETTINGS_UI.hostLabel}</span>
                  <input
                    className="input"
                    placeholder={SCM_SETTINGS_UI.hostPlaceholder}
                    value={host}
                    onChange={event => setHost(event.target.value)}
                  />
                </label>
                <label className="scm-field">
                  <span>{SCM_SETTINGS_UI.proxyModeLabel}</span>
                  <select
                    className="input"
                    value={proxyMode}
                    onChange={event => setProxyMode(event.target.value as ScmProxyMode)}
                  >
                    <option value="auto">{SCM_SETTINGS_UI.proxyAuto}</option>
                    <option value="direct">{SCM_SETTINGS_UI.proxyDirect}</option>
                    <option value="proxy">{SCM_SETTINGS_UI.proxyForce}</option>
                  </select>
                </label>
              </div>
              <label className="scm-field">
                <span>{SCM_SETTINGS_UI.apiBaseLabel}</span>
                <input
                  className="input"
                  placeholder={SCM_SETTINGS_UI.apiBasePlaceholder}
                  value={apiBaseUrl}
                  onChange={event => setApiBaseUrl(event.target.value)}
                />
              </label>
              <label className="scm-field">
                <span>{SCM_SETTINGS_UI.tokenLabel}</span>
                <input
                  type="password"
                  className="input"
                  autoComplete="new-password"
                  placeholder={
                    editingId === null
                      ? SCM_SETTINGS_UI.tokenRequiredPlaceholder
                      : SCM_SETTINGS_UI.tokenEditPlaceholder
                  }
                  value={token}
                  onChange={event => setToken(event.target.value)}
                />
              </label>
              {otherOnlineDevices.length > 0 &&
              (editingId === null || token.trim().length > 0) ? (
                <div className="scm-sync-box">
                  <div className="small muted">{SCM_SETTINGS_UI.syncDevicesLabel}</div>
                  <div className="scm-sync-list">
                    {otherOnlineDevices.map(dev => (
                      <label key={dev.deviceId} className="scm-check">
                        <input
                          type="checkbox"
                          checked={syncDeviceIds.includes(dev.deviceId)}
                          onChange={() => toggleSyncDevice(dev.deviceId)}
                        />
                        <span>{dev.hostname}</span>
                      </label>
                    ))}
                  </div>
                </div>
              ) : null}
              {formError === null ? null : (
                <div className="note err" role="alert">
                  <Icon name="alert" />
                  <div>{formError}</div>
                </div>
              )}
              <div className="scm-form-actions">
                <Button size="sm" onClick={() => setFormOpen(false)}>
                  {SCM_SETTINGS_UI.cancelBtn}
                </Button>
                <Button size="sm" variant="primary" type="submit" disabled={saving}>
                  {saving ? SCM_SETTINGS_UI.savingBtn : SCM_SETTINGS_UI.saveBtn}
                </Button>
              </div>
            </form>
          ) : null}

          <div style={{ marginTop: 12 }}>
            <NodeDeliveryDefaultsCard
              deviceId={selectedDeviceId}
              online={selectedOnline}
              canWrite={canWrite}
              uiConnection={uiConnection}
              autoLoad
              {...(onToast !== undefined ? { onToast } : {})}
            />
          </div>

          <div className="grp" style={{ marginTop: 12 }}>
            {loading ? (
              <div className="gi">
                <div className="l muted small">{SCM_SETTINGS_UI.loading}</div>
              </div>
            ) : accounts.length === 0 ? (
              <div className="gi">
                <div className="l muted small">{SCM_SETTINGS_UI.noAccounts}</div>
              </div>
            ) : (
              accounts.map(acc => {
                const test = testResults[acc.accountId]
                const proxyText =
                  acc.proxyMode === 'direct'
                    ? '直连'
                    : acc.proxyMode === 'proxy'
                      ? '强制代理'
                      : '自动代理'
                return (
                  <div key={acc.accountId} className="gi scm-acc-row">
                    <div className="l">
                      <div className="scm-acc-title">
                        <span className="scm-badge">{acc.provider === 'github' ? 'GitHub' : 'GitLab'}</span>
                        <strong>{acc.name}</strong>
                        {acc.username !== undefined ? (
                          <span className="muted small">@{acc.username}</span>
                        ) : null}
                      </div>
                      <small className="mono">
                        {acc.host} · {acc.tokenSet ? (acc.tokenHint ?? '已设置') : SCM_SETTINGS_UI.tokenNotSet} ·{' '}
                        {proxyText}
                      </small>
                      {test === undefined ? null : (
                        <small className={test.ok ? 'scm-test-ok' : 'scm-test-err'}>
                          {test.ok
                            ? SCM_SETTINGS_UI.testSuccess(
                                test.username ?? acc.username ?? acc.name,
                                test.latencyMs,
                                test.scopes,
                              )
                            : SCM_SETTINGS_UI.testFailed(test.error ?? '未知错误')}
                        </small>
                      )}
                    </div>
                    <div className="scm-acc-actions">
                      {confirmDeleteId === acc.accountId ? (
                        <>
                          <span className="small muted">{SCM_SETTINGS_UI.deleteConfirm}</span>
                          <Button
                            size="sm"
                            variant="danger"
                            onClick={() => void runDelete(acc.accountId)}
                          >
                            {SCM_SETTINGS_UI.confirmDeleteBtn}
                          </Button>
                          <Button size="sm" onClick={() => setConfirmDeleteId(null)}>
                            {SCM_SETTINGS_UI.cancelBtn}
                          </Button>
                        </>
                      ) : (
                        <>
                          <Button
                            size="sm"
                            disabled={!selectedOnline || testingId === acc.accountId}
                            onClick={() => void runTest(acc.accountId)}
                          >
                            {testingId === acc.accountId
                              ? SCM_SETTINGS_UI.testingBtn
                              : SCM_SETTINGS_UI.testBtn}
                          </Button>
                          <Button
                            size="sm"
                            disabled={!canWrite || !selectedOnline}
                            onClick={() => openEditForm(acc)}
                          >
                            {SCM_SETTINGS_UI.editBtn}
                          </Button>
                          <Button
                            size="sm"
                            variant="danger"
                            disabled={!canWrite || !selectedOnline}
                            onClick={() => setConfirmDeleteId(acc.accountId)}
                          >
                            {SCM_SETTINGS_UI.deleteBtn}
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </>
      )}
    </div>
  )
}
