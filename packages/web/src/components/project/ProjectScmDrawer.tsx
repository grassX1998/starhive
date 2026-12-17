import {
  BUILTIN_HIGH_RISK_PATHS,
  resolveEffectiveDeliveryPolicy,
  type NodeDeliveryDefaults,
  type ProjectDeliveryMode,
} from '@starhive/protocol'
import { useEffect, useState, type FormEvent, type ReactNode } from 'react'

import type { GitRemoteInfoResponse, ProjectScmConfig, ScmAccountSummary } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { PROJECT_SCM_UI } from '../../copy'
import { Icon } from '../../icons'
import { Button } from '../../ui'
import { Modal } from '../Modal'
import { NodeDeliveryDefaultsCard } from './NodeDeliveryDefaultsCard'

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
  const [eventAutonomy, setEventAutonomy] = useState<'l0' | 'off'>('l0')
  const [deliveryMode, setDeliveryMode] = useState<ProjectDeliveryMode | 'inherit'>('inherit')
  const [nodeDeliveryDefaults, setNodeDeliveryDefaults] = useState<NodeDeliveryDefaults | undefined>(undefined)
  const [nodeDeliveryOpen, setNodeDeliveryOpen] = useState(false)
  const [autoMerge, setAutoMerge] = useState(true)
  const [autoFixCi, setAutoFixCi] = useState(true)
  const [autoFixConflict, setAutoFixConflict] = useState(true)
  const [highRiskPathsText, setHighRiskPathsText] = useState('')
  const [defaultMergeMethod, setDefaultMergeMethod] = useState<'squash' | 'merge' | 'rebase'>('squash')
  const [allowBrokerFallbackMerge, setAllowBrokerFallbackMerge] = useState(true)
  const [conflictStrategy, setConflictStrategy] = useState<'merge' | 'rebase'>('merge')
  const [maxCiFixRounds, setMaxCiFixRounds] = useState(6)
  const [maxConflictRounds, setMaxConflictRounds] = useState(5)

  const [isGitRepo, setIsGitRepo] = useState(true)
  const [vcsKind, setVcsKind] = useState<'git-remote' | 'git-local' | 'git-empty' | 'non-git'>(
    'git-remote',
  )
  const [defaultTaskMode, setDefaultTaskMode] = useState<'inplace' | 'copy'>('inplace')
  const [symlinkIgnoredDeps, setSymlinkIgnoredDeps] = useState(false)
  const [autoApplyCopy, setAutoApplyCopy] = useState(false)
  const [gitInitBusy, setGitInitBusy] = useState(false)
  const [reloadRev, setReloadRev] = useState(0)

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
        setIsGitRepo(projRes.isGitRepo !== false)
        setVcsKind(
          projRes.vcsKind ??
            (projRes.isGitRepo === false
              ? 'non-git'
              : projRes.detected.remotes.length > 0
                ? 'git-remote'
                : 'git-local'),
        )
        setAccounts(accRes.accounts)
        setRemoteName(projRes.config.remoteName)
        setAccountId(projRes.config.accountId ?? '')
        setPreferHttpsWithToken(projRes.config.preferHttpsWithToken === true)
        setDefaultBranch(projRes.config.defaultBranch ?? projRes.detected.defaultBranch ?? '')
        setWorktreeIncludeText((projRes.config.worktreeInclude ?? []).join('\n'))
        setSetupCommand(projRes.config.setupCommand ?? '')
        setDefaultTaskMode(projRes.config.defaultTaskMode === 'copy' ? 'copy' : 'inplace')
        setSymlinkIgnoredDeps(projRes.config.symlinkIgnoredDeps === true)
        setAutoApplyCopy(projRes.config.autoApplyCopy === true)
        setCiMonitorEnabled(projRes.config.ciMonitorEnabled)
        setEventAutonomy(projRes.config.eventAutonomy === 'off' ? 'off' : 'l0')
        const dd = projRes.config.deliveryDefaults
        const nd = projRes.nodeDeliveryDefaults
        setNodeDeliveryDefaults(nd)
        setDeliveryMode(dd?.mode ?? 'inherit')
        setAutoMerge(dd?.autoMerge ?? nd?.autoMerge ?? true)
        setAutoFixCi(dd?.autoFixCi ?? nd?.autoFixCi ?? true)
        setAutoFixConflict(dd?.autoFixConflict ?? nd?.autoFixConflict ?? true)
        setHighRiskPathsText((dd?.highRiskPaths ?? []).join('\n'))
        setDefaultMergeMethod(dd?.defaultMergeMethod ?? nd?.defaultMergeMethod ?? 'squash')
        setAllowBrokerFallbackMerge((dd?.allowBrokerFallbackMerge ?? nd?.allowBrokerFallbackMerge) !== false)
        setConflictStrategy(dd?.conflictStrategy ?? nd?.conflictStrategy ?? 'merge')
        setMaxCiFixRounds(dd?.maxCiFixRounds ?? nd?.maxCiFixRounds ?? 6)
        setMaxConflictRounds(dd?.maxConflictRounds ?? nd?.maxConflictRounds ?? 5)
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
  }, [deviceId, online, projectPath, uiConnection, reloadRev])

  const effectiveDelivery = resolveEffectiveDeliveryPolicy(
    deliveryMode === 'inherit' ? undefined : { mode: deliveryMode },
    undefined,
    nodeDeliveryDefaults,
  )
  const effectiveModeLabel =
    effectiveDelivery.mode === 'autopilot'
      ? PROJECT_SCM_UI.deliveryModeAutopilot
      : effectiveDelivery.mode === 'manual'
        ? PROJECT_SCM_UI.deliveryModeManual
        : PROJECT_SCM_UI.deliveryModePrompt

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (uiConnection === null) return
    const patterns = worktreeIncludeText
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
    const highRiskPaths = [
      ...new Set(
        highRiskPathsText
          .split('\n')
          .map(line => line.trim())
          .filter(Boolean),
      ),
    ]
    const trimmedBranch = defaultBranch.trim()
    const trimmedSetup = setupCommand.trim()
    const config: ProjectScmConfig = !isGitRepo
      ? {
          remoteName: 'origin',
          ciMonitorEnabled: false,
          defaultTaskMode,
          ...(symlinkIgnoredDeps ? { symlinkIgnoredDeps: true } : {}),
          ...(autoApplyCopy ? { autoApplyCopy: true } : {}),
          ...(trimmedSetup !== '' ? { setupCommand: trimmedSetup } : {}),
          ...(eventAutonomy === 'off' ? { eventAutonomy: 'off' as const } : {}),
          ...(highRiskPaths.length > 0 ? { deliveryDefaults: { highRiskPaths } } : {}),
        }
      : {
          remoteName: remoteName.trim() || 'origin',
          ...(accountId !== '' ? { accountId } : {}),
          ...(preferHttpsWithToken ? { preferHttpsWithToken: true } : {}),
          ...(trimmedBranch !== '' ? { defaultBranch: trimmedBranch } : {}),
          ...(patterns.length > 0 ? { worktreeInclude: patterns } : {}),
          ...(trimmedSetup !== '' ? { setupCommand: trimmedSetup } : {}),
          ciMonitorEnabled: detected.remotes.length > 0 ? ciMonitorEnabled : true,
          ...(eventAutonomy === 'off' ? { eventAutonomy: 'off' as const } : {}),
          deliveryDefaults: {
            ...(deliveryMode !== 'inherit' ? { mode: deliveryMode } : {}),
            ...(effectiveDelivery.mode === 'autopilot' ? { autoMerge, autoFixCi, autoFixConflict } : {}),
            ...(highRiskPaths.length > 0 ? { highRiskPaths } : {}),
            defaultMergeMethod,
            allowBrokerFallbackMerge,
            conflictStrategy,
            maxCiFixRounds: Math.max(0, Math.min(10, Math.trunc(maxCiFixRounds))),
            maxConflictRounds: Math.max(0, Math.min(10, Math.trunc(maxConflictRounds))),
          },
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
              <div className="scm-detect-box" data-testid="project-settings-vcs-box">
                <div className="scm-detect-head">
                  <span className="small muted">
                    {!isGitRepo ? '目录形态：非 Git 普通目录' : PROJECT_SCM_UI.detectedTitle}
                  </span>
                  {isGitRepo && detected.defaultBranch !== undefined ? (
                    <span className="scm-badge">
                      {PROJECT_SCM_UI.defaultBranchBadge(detected.defaultBranch)}
                    </span>
                  ) : null}
                  {vcsKind === 'git-local' ? <span className="scm-badge">纯本地 Git</span> : null}
                  {vcsKind === 'git-empty' ? <span className="scm-badge">空 Git 仓库</span> : null}
                </div>
                {!isGitRepo ? (
                  <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <span className="muted small">
                      当前目录未初始化 Git，支持主目录任务与受控副本模式；初始化后可解锁 Worktree 并行。
                    </span>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={!canWrite || !online || gitInitBusy || uiConnection === null}
                      data-testid="drawer-git-init-btn"
                      onClick={() => {
                        if (uiConnection === null) return
                        setGitInitBusy(true)
                        void uiConnection
                          .projectGitInit(deviceId, { projectPath, createInitialCommit: true })
                          .then(() => {
                            props.onToast?.('已初始化 Git 仓库并创建初始提交')
                            setReloadRev(v => v + 1)
                          })
                          .catch(err => setError(errorText(err)))
                          .finally(() => setGitInitBusy(false))
                      }}
                    >
                      {gitInitBusy ? '初始化中…' : '初始化 Git 仓库'}
                    </button>
                  </div>
                ) : detected.remotes.length === 0 ? (
                  <p className="muted small" style={{ margin: '4px 0 0' }}>
                    当前仓库未配置 Git remote（纯本地模式）。如需启用 PR 与 CI 托管，请先在仓库中添加 remote。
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

              {!isGitRepo ? (
                <>
                  <label className="scm-field">
                    <span>非 Git 默认 Task 隔离模式</span>
                    <select className="input" value={defaultTaskMode} onChange={e => setDefaultTaskMode(e.target.value === 'copy' ? 'copy' : 'inplace')}>
                      <option value="inplace">原地主目录执行（默认，带独占写锁与快照回滚）</option>
                      <option value="copy">受控副本隔离（小中型目录 ≤ 2000 文件 / 200 MiB）</option>
                    </select>
                  </label>
                  <label className="scm-check">
                    <input type="checkbox" checked={symlinkIgnoredDeps} data-testid="nongit-symlink-ignored-deps" onChange={e => setSymlinkIgnoredDeps(e.target.checked)} />
                    <span className="small">副本软链忽略依赖（为 node_modules / .venv 等顶层忽略目录建只读软链，加速副本准备）</span>
                  </label>
                  <label className="scm-check">
                    <input type="checkbox" checked={autoApplyCopy} data-testid="nongit-auto-apply-copy" onChange={e => setAutoApplyCopy(e.target.checked)} />
                    <span className="small">无冲突自动回写主目录（副本任务完成后若主目录无外部修改冲突，自动回写）</span>
                  </label>
                </>
              ) : null}

              {isGitRepo && detected.remotes.length > 0 ? (
                <div className="scm-form-grid">
                  <label className="scm-field">
                    <span>{PROJECT_SCM_UI.remoteNameLabel}</span>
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
              ) : isGitRepo ? (
                <label className="scm-field">
                  <span>{PROJECT_SCM_UI.defaultBranchLabel}</span>
                  <input
                    className="input"
                    placeholder={PROJECT_SCM_UI.defaultBranchPlaceholder}
                    value={defaultBranch}
                    onChange={event => setDefaultBranch(event.target.value)}
                  />
                </label>
              ) : null}

              {isGitRepo && detected.remotes.length > 0 ? (
                <>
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
                </>
              ) : null}

              {isGitRepo ? (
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
              ) : null}

              <label className="scm-field">
                <span>{PROJECT_SCM_UI.setupCommandLabel}</span>
                <input
                  className="input mono"
                  placeholder={PROJECT_SCM_UI.setupCommandPlaceholder}
                  value={setupCommand}
                  onChange={event => setSetupCommand(event.target.value)}
                />
              </label>

              <label className="scm-field">
                <span>后台事件自动核查（L0 只读）</span>
                <select
                  className="input"
                  value={eventAutonomy}
                  data-testid="project-event-autonomy-select"
                  onChange={event => setEventAutonomy(event.target.value === 'off' ? 'off' : 'l0')}
                >
                  <option value="l0">开启（仅 L0 只读核查，默认）</option>
                  <option value="off">关闭（高危项目禁用后台自动派发）</option>
                </select>
              </label>

              {isGitRepo && detected.remotes.length > 0 ? (
                <>
                  <label className="scm-check">
                    <input
                      type="checkbox"
                      checked={ciMonitorEnabled}
                      onChange={event => setCiMonitorEnabled(event.target.checked)}
                    />
                    <span className="small">{PROJECT_SCM_UI.ciMonitorLabel}</span>
                  </label>

                  <div
                    className="scm-detect-box"
                    data-testid="project-delivery-section"
                    style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
                  >
                    <div className="scm-field-row">
                      <span className="small muted">{PROJECT_SCM_UI.deliverySectionTitle}</span>
                      <button
                        type="button"
                        className="scm-link-btn"
                        data-testid="toggle-node-delivery-btn"
                        onClick={() => setNodeDeliveryOpen(v => !v)}
                      >
                        {nodeDeliveryOpen ? '收起节点默认' : PROJECT_SCM_UI.nodeDeliveryOpenBtn}
                      </button>
                    </div>
                    <div
                      className="scm-detect-head"
                      data-testid="delivery-inheritance-badge"
                      style={{ flexWrap: 'wrap', gap: 6 }}
                    >
                      <span className="scm-badge">
                        当前生效：{effectiveModeLabel}（来自{PROJECT_SCM_UI.deliverySourceLabel(effectiveDelivery.modeSource)}）
                      </span>
                      <span className="small muted" data-testid="delivery-inheritance-chain">
                        {PROJECT_SCM_UI.deliveryInheritanceChain}
                      </span>
                    </div>
                    {nodeDeliveryOpen ? (
                      <NodeDeliveryDefaultsCard
                        deviceId={deviceId}
                        online={online}
                        canWrite={canWrite}
                        uiConnection={uiConnection}
                        initialDefaults={nodeDeliveryDefaults}
                        onSaved={next => setNodeDeliveryDefaults(next)}
                        {...(props.onToast !== undefined ? { onToast: props.onToast } : {})}
                      />
                    ) : null}
                    <div className="scm-field">
                      <span>{PROJECT_SCM_UI.deliveryModeLabel}</span>
                      <div
                        className="scm-mode-seg"
                        role="radiogroup"
                        aria-label={PROJECT_SCM_UI.deliveryModeLabel}
                      >
                        {(
                          [
                            ['inherit', PROJECT_SCM_UI.deliveryModeInherit],
                            ['autopilot', PROJECT_SCM_UI.deliveryModeAutopilot],
                            ['prompt', PROJECT_SCM_UI.deliveryModePrompt],
                            ['manual', PROJECT_SCM_UI.deliveryModeManual],
                          ] as const
                        ).map(([val, label]) => (
                          <button
                            key={val}
                            type="button"
                            role="radio"
                            aria-checked={deliveryMode === val}
                            data-testid={`delivery-mode-${val}`}
                            className={`scm-mode-btn${deliveryMode === val ? ' on' : ''}`}
                            onClick={() => setDeliveryMode(val)}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <span className="small muted">
                        {effectiveDelivery.mode === 'autopilot'
                          ? PROJECT_SCM_UI.deliveryModeAutopilotDesc
                          : effectiveDelivery.mode === 'manual'
                            ? PROJECT_SCM_UI.deliveryModeManualDesc
                            : PROJECT_SCM_UI.deliveryModePromptDesc}
                      </span>
                    </div>

                    {effectiveDelivery.mode === 'autopilot' ? (
                      <div className="scm-autopilot-box" data-testid="delivery-autopilot-options">
                        <label className="scm-check">
                          <input
                            type="checkbox"
                            data-testid="delivery-auto-merge"
                            checked={autoMerge}
                            onChange={event => setAutoMerge(event.target.checked)}
                          />
                          <span className="small">{PROJECT_SCM_UI.deliveryAutoMergeLabel}</span>
                        </label>
                        <label className="scm-check">
                          <input
                            type="checkbox"
                            data-testid="delivery-auto-fix-ci"
                            checked={autoFixCi}
                            onChange={event => setAutoFixCi(event.target.checked)}
                          />
                          <span className="small">{PROJECT_SCM_UI.deliveryAutoFixCiLabel}</span>
                        </label>
                        <label className="scm-check">
                          <input
                            type="checkbox"
                            data-testid="delivery-auto-fix-conflict"
                            checked={autoFixConflict}
                            onChange={event => setAutoFixConflict(event.target.checked)}
                          />
                          <span className="small">{PROJECT_SCM_UI.deliveryAutoFixConflictLabel}</span>
                        </label>
                        <label className="scm-field">
                          <span>{PROJECT_SCM_UI.deliveryHighRiskPathsLabel}</span>
                          <textarea
                            className="input mono"
                            rows={2}
                            data-testid="delivery-high-risk-paths"
                            placeholder={PROJECT_SCM_UI.deliveryHighRiskPathsPlaceholder}
                            value={highRiskPathsText}
                            onChange={event => setHighRiskPathsText(event.target.value)}
                          />
                        </label>
                        <div className="scm-builtin-risk-hint small" data-testid="delivery-builtin-high-risk-hint">
                          <Icon name="warn" />
                          <span>{PROJECT_SCM_UI.deliveryBuiltinHighRiskHint(BUILTIN_HIGH_RISK_PATHS.length)}</span>
                        </div>
                      </div>
                    ) : null}
                    <div className="scm-form-grid">
                      <label className="scm-field">
                        <span>{PROJECT_SCM_UI.defaultMergeMethodLabel}</span>
                        <select
                          className="input"
                          value={defaultMergeMethod}
                          onChange={event =>
                            setDefaultMergeMethod(event.target.value as 'squash' | 'merge' | 'rebase')
                          }
                        >
                          <option value="squash">{PROJECT_SCM_UI.mergeMethodSquash}</option>
                          <option value="merge">{PROJECT_SCM_UI.mergeMethodMerge}</option>
                          <option value="rebase">{PROJECT_SCM_UI.mergeMethodRebase}</option>
                        </select>
                      </label>
                      <label className="scm-field">
                        <span>{PROJECT_SCM_UI.conflictStrategyLabel}</span>
                        <select
                          className="input"
                          value={conflictStrategy}
                          onChange={event =>
                            setConflictStrategy(event.target.value as 'merge' | 'rebase')
                          }
                        >
                          <option value="merge">{PROJECT_SCM_UI.conflictStrategyMerge}</option>
                          <option value="rebase">{PROJECT_SCM_UI.conflictStrategyRebase}</option>
                        </select>
                      </label>
                    </div>
                    <label className="scm-check">
                      <input
                        type="checkbox"
                        checked={allowBrokerFallbackMerge}
                        onChange={event => setAllowBrokerFallbackMerge(event.target.checked)}
                      />
                      <span className="small">{PROJECT_SCM_UI.allowFallbackMergeLabel}</span>
                    </label>
                    <div className="scm-form-grid">
                      <label className="scm-field">
                        <span>{PROJECT_SCM_UI.maxCiFixRoundsLabel}</span>
                        <input
                          type="number"
                          min={0}
                          max={10}
                          className="input"
                          value={maxCiFixRounds}
                          onChange={event => setMaxCiFixRounds(Number(event.target.value) || 0)}
                        />
                      </label>
                      <label className="scm-field">
                        <span>{PROJECT_SCM_UI.maxConflictRoundsLabel}</span>
                        <input
                          type="number"
                          min={0}
                          max={10}
                          className="input"
                          value={maxConflictRounds}
                          onChange={event => setMaxConflictRounds(Number(event.target.value) || 0)}
                        />
                      </label>
                    </div>
                  </div>
                </>
              ) : null}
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
