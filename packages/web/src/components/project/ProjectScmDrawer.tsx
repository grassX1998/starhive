import { useEffect, useState, type FormEvent, type ReactNode } from 'react'

import type {
  GitRemoteInfoResponse,
  ProjectScmConfig,
  ScmAccountSummary,
  UiConnection,
} from '../../conn/UiConnection'
import { PROJECT_SCM_UI } from '../../copy'
import { Icon } from '../../icons'
import { Button } from '../../ui'
import { Modal } from '../Modal'

export interface ProjectScmDrawerProps {
  deviceId: string
  projectPath: string
  projectName: string
  online: boolean
  canWrite: boolean
  uiConnection: UiConnection | null
  onClose: () => void
  onOpenScmSettings: () => void
  onToast?: (message: string) => void
  onSaved?: () => void
}

function errorText(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'message' in err) {
    return String((err as { message: unknown }).message) || '操作失败'
  }
  return '操作失败'
}

export function ProjectScmDrawer(props: ProjectScmDrawerProps): ReactNode {
  const { deviceId, projectPath, projectName, online, canWrite, uiConnection } = props
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [detected, setDetected] = useState<GitRemoteInfoResponse>({ remotes: [] })
  const [accounts, setAccounts] = useState<ScmAccountSummary[]>([])

  const [remoteName, setRemoteName] = useState('origin')
  const [accountId, setAccountId] = useState('')
  const [preferHttpsWithToken, setPreferHttpsWithToken] = useState(false)
  const [defaultBranch, setDefaultBranch] = useState('')
  const [worktreeIncludeText, setWorktreeIncludeText] = useState('')
  const [setupCommand, setSetupCommand] = useState('')
  const [ciMonitorEnabled, setCiMonitorEnabled] = useState(true)

  useEffect(() => {
    let active = true
    if (uiConnection === null || !online) {
      setLoading(false)
      return () => {
        active = false
      }
    }
    setLoading(true)
    setError(null)
    void Promise.all([
      uiConnection.scm.projectGet(deviceId, projectPath),
      uiConnection.scm.accountList(deviceId),
    ])
      .then(([projRes, accRes]) => {
        if (!active) return
        setDetected(projRes.detected)
        setAccounts(accRes.accounts)
        setRemoteName(projRes.config.remoteName)
        setAccountId(projRes.config.accountId ?? '')
        setPreferHttpsWithToken(projRes.config.preferHttpsWithToken === true)
        setDefaultBranch(projRes.config.defaultBranch ?? projRes.detected.defaultBranch ?? '')
        setWorktreeIncludeText((projRes.config.worktreeInclude ?? []).join('\n'))
        setSetupCommand(projRes.config.setupCommand ?? '')
        setCiMonitorEnabled(projRes.config.ciMonitorEnabled)
      })
      .catch(failure => {
        if (active) setError(errorText(failure))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [deviceId, online, projectPath, uiConnection])

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (uiConnection === null) return
    const patterns = worktreeIncludeText
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
    const trimmedBranch = defaultBranch.trim()
    const trimmedSetup = setupCommand.trim()
    const config: ProjectScmConfig = {
      remoteName: remoteName.trim() || 'origin',
      ...(accountId !== '' ? { accountId } : {}),
      ...(preferHttpsWithToken ? { preferHttpsWithToken: true } : {}),
      ...(trimmedBranch !== '' ? { defaultBranch: trimmedBranch } : {}),
      ...(patterns.length > 0 ? { worktreeInclude: patterns } : {}),
      ...(trimmedSetup !== '' ? { setupCommand: trimmedSetup } : {}),
      ciMonitorEnabled,
    }
    setSaving(true)
    setError(null)
    try {
      await uiConnection.scm.projectPut(deviceId, projectPath, config)
      props.onToast?.(PROJECT_SCM_UI.savedToast)
      props.onSaved?.()
      props.onClose()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal label={PROJECT_SCM_UI.title} onClose={props.onClose}>
      <form onSubmit={event => void submit(event)}>
        <div className="dh">
          <div>
            <h2>
              {PROJECT_SCM_UI.title} · {projectName}
            </h2>
            <p className="muted small mono" style={{ margin: '4px 0 0' }}>
              {PROJECT_SCM_UI.subtitle(projectPath)}
            </p>
          </div>
        </div>
        <div className="db" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {error === null ? null : (
            <div className="note err" role="alert">
              <Icon name="alert" />
              <div>{error}</div>
            </div>
          )}

          {loading ? (
            <p className="muted small">{PROJECT_SCM_UI.loading}</p>
          ) : (
            <>
              <div className="scm-detect-box">
                <div className="scm-detect-head">
                  <span className="small muted">{PROJECT_SCM_UI.detectedTitle}</span>
                  {detected.defaultBranch !== undefined ? (
                    <span className="scm-badge">
                      {PROJECT_SCM_UI.defaultBranchBadge(detected.defaultBranch)}
                    </span>
                  ) : null}
                </div>
                {detected.remotes.length === 0 ? (
                  <p className="muted small" style={{ margin: '4px 0 0' }}>
                    {PROJECT_SCM_UI.noRemotes}
                  </p>
                ) : (
                  <ul className="scm-remote-list">
                    {detected.remotes.map(item => (
                      <li key={item.name} className="small mono">
                        <strong>{item.name}</strong> ({item.transport.toUpperCase()}
                        {item.provider !== undefined ? ` · ${item.provider}` : ''}) →{' '}
                        {item.ownerRepo ?? item.url}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="scm-form-grid">
                <label className="scm-field">
                  <span>{PROJECT_SCM_UI.remoteNameLabel}</span>
                  {detected.remotes.length > 0 ? (
                    <select
                      className="input"
                      value={remoteName}
                      onChange={event => setRemoteName(event.target.value)}
                    >
                      {detected.remotes.map(item => (
                        <option key={item.name} value={item.name}>
                          {item.name} ({item.ownerRepo ?? item.host ?? item.transport})
                        </option>
                      ))}
                      {!detected.remotes.some(item => item.name === remoteName) ? (
                        <option value={remoteName}>{remoteName}</option>
                      ) : null}
                    </select>
                  ) : (
                    <input
                      className="input"
                      value={remoteName}
                      onChange={event => setRemoteName(event.target.value)}
                    />
                  )}
                </label>

                <label className="scm-field">
                  <span>{PROJECT_SCM_UI.defaultBranchLabel}</span>
                  <input
                    className="input"
                    placeholder={PROJECT_SCM_UI.defaultBranchPlaceholder}
                    value={defaultBranch}
                    onChange={event => setDefaultBranch(event.target.value)}
                  />
                </label>
              </div>

              <div className="scm-field">
                <div className="scm-field-row">
                  <span>{PROJECT_SCM_UI.accountLabel}</span>
                  <button
                    type="button"
                    className="scm-link-btn"
                    onClick={() => {
                      props.onClose()
                      props.onOpenScmSettings()
                    }}
                  >
                    {PROJECT_SCM_UI.manageAccountsBtn}
                  </button>
                </div>
                <select
                  className="input"
                  value={accountId}
                  onChange={event => setAccountId(event.target.value)}
                >
                  <option value="">{PROJECT_SCM_UI.accountAutoMatch}</option>
                  {accounts.map(acc => (
                    <option key={acc.accountId} value={acc.accountId}>
                      [{acc.provider}] {acc.name} ({acc.host}
                      {acc.username !== undefined ? ` · @${acc.username}` : ''})
                    </option>
                  ))}
                </select>
              </div>

              <label className="scm-check">
                <input
                  type="checkbox"
                  checked={preferHttpsWithToken}
                  onChange={event => setPreferHttpsWithToken(event.target.checked)}
                />
                <span className="small">{PROJECT_SCM_UI.preferHttpsLabel}</span>
              </label>

              <label className="scm-field">
                <span>{PROJECT_SCM_UI.worktreeIncludeLabel}</span>
                <textarea
                  className="input mono"
                  rows={3}
                  placeholder={PROJECT_SCM_UI.worktreeIncludePlaceholder}
                  value={worktreeIncludeText}
                  onChange={event => setWorktreeIncludeText(event.target.value)}
                />
              </label>

              <label className="scm-field">
                <span>{PROJECT_SCM_UI.setupCommandLabel}</span>
                <input
                  className="input mono"
                  placeholder={PROJECT_SCM_UI.setupCommandPlaceholder}
                  value={setupCommand}
                  onChange={event => setSetupCommand(event.target.value)}
                />
              </label>

              <label className="scm-check">
                <input
                  type="checkbox"
                  checked={ciMonitorEnabled}
                  onChange={event => setCiMonitorEnabled(event.target.checked)}
                />
                <span className="small">{PROJECT_SCM_UI.ciMonitorLabel}</span>
              </label>
            </>
          )}
        </div>
        <div className="df">
          <Button onClick={props.onClose}>{PROJECT_SCM_UI.cancelBtn}</Button>
          <Button
            variant="primary"
            type="submit"
            disabled={loading || saving || !canWrite || !online || uiConnection === null}
          >
            {saving ? PROJECT_SCM_UI.savingBtn : PROJECT_SCM_UI.saveBtn}
          </Button>
        </div>
      </form>
    </Modal>
  )
}
