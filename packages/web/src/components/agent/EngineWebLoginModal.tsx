import {
  getAgentPlugin,
  type AccountShareScope,
  type ChatEngine,
  type DeviceSummary,
  type EngineLoginMethod,
  type EngineLoginSessionSnapshot,
  type EngineName,
  type EngineStatusMap,
  type SubscriptionAccountConfig,
  type SubscriptionAccountEngine,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'

import { Icon } from '../../icons'
import { Modal } from '../Modal'
import { copyTextToClipboard } from '../../lib/clipboard'
import { humanError } from '../../lib/errors'
import { AccountLoginSetupForm, type LoginMethodOption } from './AccountLoginSetupForm'
import type { AgentConfigApi } from './agentApi'

export interface AccountPoolLoginConfig {
  engine: SubscriptionAccountEngine
  devices: readonly DeviceSummary[]
  initialHostDeviceId?: string
  existingAccount?: SubscriptionAccountConfig
  onAccountSaved?: (account: SubscriptionAccountConfig) => void
}

export interface EngineWebLoginModalProps {
  api: AgentConfigApi
  device: DeviceSummary
  engine: EngineName
  accountPool?: AccountPoolLoginConfig
  onClose: () => void
  onToast: (message: string) => void
  onSucceeded: (engines?: EngineStatusMap) => void
  onFallbackTerminal?: (deviceId: string, engine: ChatEngine, cmd: string) => Promise<void>
}

function methodOptionsFor(engine: EngineName): readonly LoginMethodOption[] {
  switch (engine) {
    case 'codex':
      return [
        { value: 'device', label: '设备码网页登录（推荐）' },
        { value: 'browser', label: '浏览器回调登录' },
      ]
    case 'agy':
    case 'dsh':
      return []
  }
}

function defaultMethodFor(engine: EngineName): EngineLoginMethod {
  switch (engine) {
    case 'codex':
      return 'device'
    case 'agy':
      return 'google'
    case 'dsh':
      return 'browser'
  }
}

export function EngineWebLoginModal(props: EngineWebLoginModalProps): ReactNode {
  const { api, device, engine, accountPool, onClose, onToast, onSucceeded, onFallbackTerminal } = props
  const descriptor = getAgentPlugin(engine)
  const methodOptions = methodOptionsFor(engine)

  const onlineDevices =
    accountPool !== undefined
      ? accountPool.devices.filter(d => d.status === 'online')
      : [device]
  const [hostDeviceId, setHostDeviceId] = useState<string>(
    () =>
      accountPool?.existingAccount?.hostDeviceId ??
      accountPool?.initialHostDeviceId ??
      onlineDevices[0]?.deviceId ??
      device.deviceId,
  )
  const activeHostDevice =
    onlineDevices.find(d => d.deviceId === hostDeviceId) ??
    accountPool?.devices.find(d => d.deviceId === hostDeviceId) ??
    device

  const [accountLabel, setAccountLabel] = useState(
    () => accountPool?.existingAccount?.label ?? '',
  )
  const [shareMode, setShareMode] = useState<'all' | 'custom'>(() =>
    accountPool?.existingAccount !== undefined && accountPool.existingAccount.sharedTo !== 'all'
      ? 'custom'
      : 'all',
  )
  const [selectedPeers, setSelectedPeers] = useState<string[]>(() => {
    const existing = accountPool?.existingAccount
    if (existing !== undefined && existing.sharedTo !== 'all') {
      return existing.sharedTo.filter(id => id !== existing.hostDeviceId)
    }
    return []
  })
  // 新增账号模式先让用户确认宿主机/标签/共享范围后再点击「开始网页登录」；重登或传统设备登录直接启动。
  const [loginStarted, setLoginStarted] = useState(
    () => accountPool === undefined || accountPool.existingAccount !== undefined,
  )

  const [method, setMethod] = useState<EngineLoginMethod>(() => defaultMethodFor(engine))
  const [activeAccountId, setActiveAccountId] = useState<string | undefined>(
    () => accountPool?.existingAccount?.id,
  )
  const [session, setSession] = useState<EngineLoginSessionSnapshot | null>(null)
  const [startError, setStartError] = useState<string | null>(null)
  const [inputValue, setInputValue] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [popupBlocked, setPopupBlocked] = useState(false)
  const [attemptSeq, setAttemptSeq] = useState(0)

  const activeSessionRef = useRef<{ sessionId: string; hostDeviceId: string } | null>(null)
  const autoOpenedUrlRef = useRef<string | null>(null)
  const succeededNotifiedRef = useRef(false)
  const onSucceededRef = useRef(onSucceeded)
  onSucceededRef.current = onSucceeded
  const onAccountSavedRef = useRef(accountPool?.onAccountSaved)
  onAccountSavedRef.current = accountPool?.onAccountSaved

  const effectiveSharedTo: AccountShareScope = shareMode === 'all' ? 'all' : selectedPeers

  const cancelActiveSession = useCallback((): void => {
    const active = activeSessionRef.current
    if (active === null) return
    activeSessionRef.current = null
    if (accountPool !== undefined && api.cancelAccountLogin !== undefined) {
      void api
        .cancelAccountLogin({ hostDeviceId: active.hostDeviceId, sessionId: active.sessionId })
        .catch(() => undefined)
      return
    }
    void api.cancelDeviceEngineLogin?.(active.hostDeviceId, active.sessionId).catch(() => undefined)
  }, [accountPool, api])

  useEffect(() => {
    if (!loginStarted) return
    let cancelled = false
    setSession(null)
    setStartError(null)
    setInputValue('')
    setSubmitting(false)
    setPopupBlocked(false)
    autoOpenedUrlRef.current = null
    succeededNotifiedRef.current = false

    const startPromise =
      accountPool !== undefined
        ? api.startAccountLogin !== undefined
          ? api
              .startAccountLogin({
                hostDeviceId: activeHostDevice.deviceId,
                engine: accountPool.engine,
                method,
                ...(accountPool.existingAccount !== undefined
                  ? { accountId: accountPool.existingAccount.id }
                  : {}),
                ...(accountLabel.trim().length > 0 ? { label: accountLabel.trim() } : {}),
                sharedTo: effectiveSharedTo,
              })
              .then(res => ({ session: res.session, accountId: res.accountId }))
          : Promise.reject(new Error('当前环境暂不支持账号池登录接口'))
        : api.startDeviceEngineLogin !== undefined
          ? api
              .startDeviceEngineLogin(activeHostDevice.deviceId, engine, { method })
              .then(res => ({ session: res.session, accountId: undefined }))
          : Promise.reject(new Error('当前环境暂不支持网页登录接口'))

    void startPromise
      .then(res => {
        if (cancelled) {
          if (accountPool !== undefined && api.cancelAccountLogin !== undefined) {
            void api
              .cancelAccountLogin({
                hostDeviceId: activeHostDevice.deviceId,
                sessionId: res.session.sessionId,
              })
              .catch(() => undefined)
          } else {
            void api
              .cancelDeviceEngineLogin?.(activeHostDevice.deviceId, res.session.sessionId)
              .catch(() => undefined)
          }
          return
        }
        activeSessionRef.current = {
          sessionId: res.session.sessionId,
          hostDeviceId: activeHostDevice.deviceId,
        }
        if (res.accountId !== undefined) setActiveAccountId(res.accountId)
        setSession(res.session)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setStartError(humanError(error))
      })

    return () => {
      cancelled = true
      cancelActiveSession()
    }
  }, [loginStarted, api, activeHostDevice.deviceId, engine, method, attemptSeq])

  // 拿到授权链接后，对不需要先记设备码的流程自动尝试弹出网页。
  useEffect(() => {
    const url = session?.authUrl
    if (url === undefined || session?.status !== 'awaiting_browser') return
    if (autoOpenedUrlRef.current === url) return
    if (session.userCode !== undefined && !session.needsInput) return
    autoOpenedUrlRef.current = url
    try {
      const opened = window.open(url, '_blank', 'noopener,noreferrer')
      if (opened === null) setPopupBlocked(true)
    } catch {
      setPopupBlocked(true)
    }
  }, [session?.authUrl, session?.needsInput, session?.status, session?.userCode])

  // 轮询登录进度直至终态。
  useEffect(() => {
    const sessionId = session?.sessionId
    const status = session?.status
    if (sessionId === undefined || status === undefined) return
    if (status === 'succeeded' || status === 'failed' || status === 'cancelled') {
      if (status === 'succeeded') {
        activeSessionRef.current = null
        if (!succeededNotifiedRef.current) {
          succeededNotifiedRef.current = true
          onSucceededRef.current(undefined)
        }
      } else {
        activeSessionRef.current = null
      }
      return
    }

    let stopped = false
    const timer = setInterval(() => {
      const pollPromise =
        accountPool !== undefined && activeAccountId !== undefined && api.pollAccountLogin !== undefined
          ? api.pollAccountLogin({
              hostDeviceId: activeHostDevice.deviceId,
              sessionId,
              accountId: activeAccountId,
              engine: accountPool.engine,
              ...(accountLabel.trim().length > 0 ? { label: accountLabel.trim() } : {}),
              sharedTo: effectiveSharedTo,
            })
          : api.pollDeviceEngineLogin?.(activeHostDevice.deviceId, sessionId)
      if (pollPromise === undefined) return
      void pollPromise
        .then(res => {
          if (stopped) return
          setSession(res.session)
          if (res.session.status === 'succeeded') {
            activeSessionRef.current = null
            if (!succeededNotifiedRef.current) {
              succeededNotifiedRef.current = true
              const savedAccount =
                'account' in res && res.account !== undefined
                  ? (res.account as SubscriptionAccountConfig)
                  : undefined
              if (savedAccount !== undefined) {
                onAccountSavedRef.current?.(savedAccount)
              }
              onSucceededRef.current(res.engines)
            }
          } else if (res.session.status === 'failed' || res.session.status === 'cancelled') {
            activeSessionRef.current = null
          }
        })
        .catch(() => {
          // 网络抖动时下轮重试
        })
    }, 1_100)

    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [api, activeHostDevice.deviceId, activeAccountId, session?.sessionId, session?.status])

  const copyText = (text: string, message: string): void => {
    void copyTextToClipboard(text).then(ok => {
      onToast(ok ? message : '复制失败，请手动选中复制')
    })
  }

  const openAuthPage = (copyCodeFirst: boolean): void => {
    if (session?.authUrl === undefined) return
    if (copyCodeFirst && session.userCode !== undefined) {
      void copyTextToClipboard(session.userCode)
      onToast(`已复制验证码 ${session.userCode}，正在打开登录网页`)
    }
    setPopupBlocked(false)
    window.open(session.authUrl, '_blank', 'noopener,noreferrer')
  }

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (session === null || submitting) return
    const trimmed = inputValue.trim()
    if (trimmed.length === 0) return
    setSubmitting(true)
    try {
      const res =
        accountPool !== undefined && api.submitAccountLogin !== undefined
          ? await api.submitAccountLogin({
              hostDeviceId: activeHostDevice.deviceId,
              sessionId: session.sessionId,
              input: trimmed,
            })
          : api.submitDeviceEngineLogin !== undefined
            ? await api.submitDeviceEngineLogin(activeHostDevice.deviceId, session.sessionId, {
                input: trimmed,
              })
            : null
      if (res !== null) {
        setSession(res.session)
        setInputValue('')
      }
    } catch (error) {
      onToast(`提交失败：${humanError(error)}`)
    } finally {
      setSubmitting(false)
    }
  }

  const handleClose = (): void => {
    cancelActiveSession()
    onClose()
  }

  const handleFallbackTerminal = (): void => {
    const cmd = descriptor.auth.loginCommand
    cancelActiveSession()
    onClose()
    if (cmd !== undefined && onFallbackTerminal !== undefined) {
      void onFallbackTerminal(activeHostDevice.deviceId, engine as ChatEngine, cmd)
    }
  }

  const status = session?.status
  const isTerminal = status === 'succeeded' || status === 'failed' || status === 'cancelled'
  const showStarting = loginStarted && startError === null && (session === null || status === 'starting')
  const modalTitle =
    accountPool !== undefined
      ? accountPool.existingAccount !== undefined
        ? `重新登录 · ${accountPool.existingAccount.label}`
        : `添加 ${descriptor.label} 订阅账号`
      : `${descriptor.label} 网页登录`

  return (
    <Modal label={modalTitle} className="login-dlg" onClose={handleClose}>
      <div className="dh">
        <Icon name={engine} />
        <h2>{modalTitle}</h2>
        <span className="pill na">{activeHostDevice.hostname}</span>
        <button type="button" className="ib" aria-label="关闭" onClick={handleClose}>
          <Icon name="x" />
        </button>
      </div>

      <div className="db">
        {!loginStarted && accountPool !== undefined ? (
          <AccountLoginSetupForm
            engine={accountPool.engine}
            onlineDevices={onlineDevices}
            allDevices={accountPool.devices}
            hostDeviceId={activeHostDevice.deviceId}
            accountLabel={accountLabel}
            shareMode={shareMode}
            selectedPeers={selectedPeers}
            method={method}
            methodOptions={methodOptions}
            onHostDeviceChange={setHostDeviceId}
            onAccountLabelChange={setAccountLabel}
            onShareModeChange={setShareMode}
            onTogglePeer={deviceId =>
              setSelectedPeers(prev =>
                prev.includes(deviceId) ? prev.filter(id => id !== deviceId) : [...prev, deviceId],
              )
            }
            onMethodChange={setMethod}
          />
        ) : (
          <>
            {methodOptions.length > 1 ? (
              <div className="login-methods" role="tablist" aria-label="登录方式">
                {methodOptions.map(opt => (
                  <button
                    key={opt.value}
                    type="button"
                    role="tab"
                    aria-selected={method === opt.value}
                    className={`chip${method === opt.value ? ' on' : ''}`}
                    disabled={submitting || status === 'succeeded'}
                    onClick={() => {
                      if (method !== opt.value) setMethod(opt.value)
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            ) : null}

            {startError !== null ? (
              <div className="login-box err">
                <div className="login-box-hd">
                  <Icon name="warn" />
                  <span>无法启动网页登录</span>
                </div>
                <p className="login-box-desc">{startError}</p>
                <div className="login-actions">
                  <button
                    type="button"
                    className="btn sm pri"
                    onClick={() => setAttemptSeq(seq => seq + 1)}
                  >
                    <Icon name="refresh" />
                    重试
                  </button>
                </div>
              </div>
            ) : showStarting ? (
              <div className="login-box">
                <div className="login-box-hd">
                  <span className="spin" />
                  <span>
                    {session?.message ??
                      `正在 ${activeHostDevice.hostname} 上启动 ${descriptor.label} 登录流程…`}
                  </span>
                </div>
                <p className="login-box-desc muted">
                  正在获取官方 OAuth 授权链接，通常需要 1–3 秒。
                </p>
              </div>
            ) : status === 'succeeded' ? (
              <div className="login-box ok">
                <div className="login-box-hd">
                  <Icon name="check" />
                  <span>{`${descriptor.label} 登录成功`}</span>
                </div>
                <p className="login-box-desc">
                  {session?.auth?.account !== undefined
                    ? `已在 ${activeHostDevice.hostname} 完成账号登录：${session.auth.account}`
                    : `已在 ${activeHostDevice.hostname} 检测到官方登录凭据，账号池已同步刷新。`}
                </p>
              </div>
            ) : status === 'failed' || status === 'cancelled' ? (
              <div className="login-box err">
                <div className="login-box-hd">
                  <Icon name="warn" />
                  <span>{status === 'cancelled' ? '登录已取消' : '登录失败'}</span>
                </div>
                <p className="login-box-desc">{session?.error ?? session?.message ?? '请重试'}</p>
                <div className="login-actions">
                  <button
                    type="button"
                    className="btn sm pri"
                    onClick={() => setAttemptSeq(seq => seq + 1)}
                  >
                    <Icon name="refresh" />
                    重新登录
                  </button>
                  {engine === 'codex' && method === 'device' ? (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setMethod('browser')}
                    >
                      切换为浏览器回调登录
                    </button>
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="login-flow">
                {session?.message !== undefined ? (
                  <p className="login-hint">{session.message}</p>
                ) : null}

                {session?.userCode !== undefined ? (
                  <div className="login-code-card">
                    <span className="muted small">一次性设备验证码</span>
                    <div className="login-code-row">
                      <code className="login-code mono">{session.userCode}</code>
                      <button
                        type="button"
                        className="btn sm ghost"
                        onClick={() => copyText(session.userCode!, '已复制一次性验证码')}
                      >
                        <Icon name="copy" />
                        复制验证码
                      </button>
                    </div>
                  </div>
                ) : null}

                {session?.authUrl !== undefined ? (
                  <div className="login-url-card">
                    <div className="login-actions">
                      <button
                        type="button"
                        className="btn pri"
                        data-autofocus
                        onClick={() => openAuthPage(session.userCode !== undefined)}
                      >
                        <Icon name="external" />
                        {session.userCode !== undefined ? '复制验证码并打开登录网页' : '打开登录网页'}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => copyText(session.authUrl!, '已复制登录链接')}
                      >
                        <Icon name="copy" />
                        复制链接
                      </button>
                    </div>
                    {popupBlocked ? (
                      <p className="login-popup-note muted small">
                        浏览器拦截了自动弹窗，请点击上方「打开登录网页」继续。
                      </p>
                    ) : null}
                    <div className="login-url-preview mono" title={session.authUrl}>
                      {session.authUrl}
                    </div>
                  </div>
                ) : null}

                {session?.needsInput ? (
                  <form className="login-submit-form" onSubmit={event => void handleSubmit(event)}>
                    <label className="field">
                      <span>完成网页授权后回填授权码或回调链接</span>
                      <div className="login-submit-row">
                        <input
                          type="text"
                          className="inp mono"
                          value={inputValue}
                          disabled={submitting || status === 'submitting'}
                          placeholder={session.inputHint ?? '粘贴授权码或回调 URL'}
                          onChange={event => setInputValue(event.target.value)}
                        />
                        <button
                          type="submit"
                          className="btn pri"
                          disabled={
                            submitting || status === 'submitting' || inputValue.trim().length === 0
                          }
                        >
                          {submitting || status === 'submitting' ? (
                            <>
                              <span className="spin" />
                              验证中…
                            </>
                          ) : (
                            '提交授权'
                          )}
                        </button>
                      </div>
                    </label>
                  </form>
                ) : (
                  <div className="login-wait-bar">
                    <span className="spin" />
                    <span>等待浏览器完成授权，完成后会自动同步登录态…</span>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>

      <div className="df">
        {accountPool === undefined &&
        onFallbackTerminal !== undefined &&
        descriptor.auth.loginCommand !== undefined &&
        status !== 'succeeded' ? (
          <button
            type="button"
            className="btn sm ghost"
            style={{ marginRight: 'auto' }}
            onClick={handleFallbackTerminal}
          >
            <Icon name="shell" />
            改用终端登录
          </button>
        ) : null}

        {!loginStarted && accountPool !== undefined ? (
          <>
            <button type="button" className="btn" onClick={handleClose}>
              取消
            </button>
            <button
              type="button"
              className="btn pri"
              data-testid="account-login-start-btn"
              disabled={onlineDevices.length === 0}
              onClick={() => setLoginStarted(true)}
            >
              <Icon name="globe" />
              开始网页登录
            </button>
          </>
        ) : (
          <button
            type="button"
            className={`btn${isTerminal && status === 'succeeded' ? ' pri' : ''}`}
            onClick={handleClose}
          >
            {status === 'succeeded' ? '完成' : '取消'}
          </button>
        )}
      </div>
    </Modal>
  )
}
