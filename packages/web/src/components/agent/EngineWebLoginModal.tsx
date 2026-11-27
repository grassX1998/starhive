import {
  getAgentPlugin,
  type ChatEngine,
  type DeviceSummary,
  type EngineLoginMethod,
  type EngineLoginSessionSnapshot,
  type EngineName,
  type EngineStatusMap,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'

import { Icon } from '../../icons'
import { Modal } from '../Modal'
import { humanError } from '../shell/appHelpers'
import type { AgentConfigApi } from './agentApi'

export interface EngineWebLoginModalProps {
  api: AgentConfigApi
  device: DeviceSummary
  engine: EngineName
  onClose: () => void
  onToast: (message: string) => void
  onSucceeded: (engines?: EngineStatusMap) => void
  onFallbackTerminal?: (deviceId: string, engine: ChatEngine, cmd: string) => Promise<void>
}

interface LoginMethodOption {
  value: EngineLoginMethod
  label: string
}

function methodOptionsFor(engine: EngineName): readonly LoginMethodOption[] {
  switch (engine) {
    case 'codex':
      return [
        { value: 'device', label: '设备码网页登录（推荐）' },
        { value: 'browser', label: '浏览器回调登录' },
      ]
    case 'claude':
      return [
        { value: 'claudeai', label: 'Claude 订阅账号' },
        { value: 'console', label: 'Anthropic Console' },
      ]
    case 'opencode':
      return [
        { value: 'opencode', label: 'OpenCode 账号' },
        { value: 'openai', label: 'ChatGPT / OpenAI' },
      ]
    case 'agy':
      return []
  }
}

function defaultMethodFor(engine: EngineName): EngineLoginMethod {
  switch (engine) {
    case 'codex':
      return 'device'
    case 'claude':
      return 'claudeai'
    case 'opencode':
      return 'opencode'
    case 'agy':
      return 'google'
  }
}

export function EngineWebLoginModal(props: EngineWebLoginModalProps): ReactNode {
  const { api, device, engine, onClose, onToast, onSucceeded, onFallbackTerminal } = props
  const descriptor = getAgentPlugin(engine)
  const methodOptions = methodOptionsFor(engine)

  const [method, setMethod] = useState<EngineLoginMethod>(() => defaultMethodFor(engine))
  const [session, setSession] = useState<EngineLoginSessionSnapshot | null>(null)
  const [startError, setStartError] = useState<string | null>(null)
  const [inputValue, setInputValue] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [popupBlocked, setPopupBlocked] = useState(false)
  const [attemptSeq, setAttemptSeq] = useState(0)

  const activeSessionIdRef = useRef<string | null>(null)
  const autoOpenedUrlRef = useRef<string | null>(null)
  const succeededNotifiedRef = useRef(false)
  const onSucceededRef = useRef(onSucceeded)
  onSucceededRef.current = onSucceeded

  const cancelActiveSession = useCallback((): void => {
    const id = activeSessionIdRef.current
    if (id === null) return
    activeSessionIdRef.current = null
    void api.cancelDeviceEngineLogin?.(device.deviceId, id).catch(() => undefined)
  }, [api, device.deviceId])

  useEffect(() => {
    let cancelled = false
    setSession(null)
    setStartError(null)
    setInputValue('')
    setSubmitting(false)
    setPopupBlocked(false)
    autoOpenedUrlRef.current = null
    succeededNotifiedRef.current = false

    const startLogin = api.startDeviceEngineLogin
    if (startLogin === undefined) {
      setStartError('当前环境暂不支持网页登录接口')
      return
    }

    void startLogin
      .call(api, device.deviceId, engine, { method })
      .then(res => {
        if (cancelled) {
          void api.cancelDeviceEngineLogin?.(device.deviceId, res.session.sessionId).catch(() => undefined)
          return
        }
        activeSessionIdRef.current = res.session.sessionId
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
  }, [api, cancelActiveSession, device.deviceId, engine, method, attemptSeq])

  // 拿到授权链接后，对不需要先记设备码的流程自动尝试弹出网页（若被浏览器拦截则提示点按钮打开）。
  useEffect(() => {
    const url = session?.authUrl
    if (url === undefined || session?.status !== 'awaiting_browser') return
    if (autoOpenedUrlRef.current === url) return
    // 设备码模式（Codex device-auth / OpenCode account）让用户先看清验证码或点「复制验证码并打开登录网页」，避免误切走标签页。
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
        activeSessionIdRef.current = null
        if (!succeededNotifiedRef.current) {
          succeededNotifiedRef.current = true
          onSucceededRef.current(undefined)
        }
      } else {
        activeSessionIdRef.current = null
      }
      return
    }

    const pollLogin = api.pollDeviceEngineLogin
    if (pollLogin === undefined) return
    let stopped = false

    const timer = setInterval(() => {
      void pollLogin
        .call(api, device.deviceId, sessionId)
        .then(res => {
          if (stopped) return
          setSession(res.session)
          if (res.session.status === 'succeeded') {
            activeSessionIdRef.current = null
            if (!succeededNotifiedRef.current) {
              succeededNotifiedRef.current = true
              onSucceededRef.current(res.engines)
            }
          } else if (res.session.status === 'failed' || res.session.status === 'cancelled') {
            activeSessionIdRef.current = null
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
  }, [api, device.deviceId, session?.sessionId, session?.status])

  const copyText = (text: string, message: string): void => {
    const write = navigator.clipboard?.writeText(text)
    if (write === undefined) {
      onToast('复制失败，请手动选中复制')
      return
    }
    void write.then(
      () => onToast(message),
      () => onToast('复制失败，请手动选中复制'),
    )
  }

  const openAuthPage = (copyCodeFirst: boolean): void => {
    if (session?.authUrl === undefined) return
    if (copyCodeFirst && session.userCode !== undefined) {
      void navigator.clipboard?.writeText(session.userCode).catch(() => undefined)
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
    const submitLogin = api.submitDeviceEngineLogin
    if (submitLogin === undefined) return
    setSubmitting(true)
    try {
      const res = await submitLogin.call(api, device.deviceId, session.sessionId, {
        input: trimmed,
      })
      setSession(res.session)
      setInputValue('')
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
      void onFallbackTerminal(device.deviceId, engine as ChatEngine, cmd)
    }
  }

  const status = session?.status
  const isTerminal = status === 'succeeded' || status === 'failed' || status === 'cancelled'
  const showStarting = startError === null && (session === null || status === 'starting')

  return (
    <Modal label={`${descriptor.label} 网页登录`} className="login-dlg" onClose={handleClose}>
      <div className="dh">
        <Icon name={engine} />
        <h2>{`${descriptor.label} 网页登录`}</h2>
        <span className="pill na">{device.hostname}</span>
        <button type="button" className="ib" aria-label="关闭" onClick={handleClose}>
          <Icon name="x" />
        </button>
      </div>

      <div className="db">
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
              <span>{session?.message ?? `正在 ${device.hostname} 上启动 ${descriptor.label} 登录流程…`}</span>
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
                ? `已在 ${device.hostname} 检测到账号：${session.auth.account}`
                : `已在 ${device.hostname} 检测到官方登录凭据，状态表已同步刷新。`}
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
      </div>

      <div className="df">
        {onFallbackTerminal !== undefined &&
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
        <button
          type="button"
          className={`btn${isTerminal && status === 'succeeded' ? ' pri' : ''}`}
          onClick={handleClose}
        >
          {status === 'succeeded' ? '完成' : '取消'}
        </button>
      </div>
    </Modal>
  )
}
