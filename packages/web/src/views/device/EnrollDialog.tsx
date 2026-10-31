/**
 * Enrolment + deployment progress (DESIGN-v2 §部署审批; demo v1 §注册).
 *
 * The product surface registers a target with IP, port and username; the
 * password is optional. Leaving it blank selects key authentication: control
 * connects with its own default SSH identity, so passwordless access must
 * already be configured. A preconfigured `sshTargetRef` selector is
 * deliberately gone: the control contract rejects it. The deployment operation
 * is held independently of the dialog: closing never cancels it, and retry is
 * an explicit new operation. A typed password lives only in component state,
 * is cleared as soon as a request starts, and is never put anywhere else.
 *
 * @module @starhive/web/views/device/EnrollDialog
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { StarhiveApi } from '../../api/client'
import { StarhiveApiError } from '../../api/client'
import type { DeploymentOperationView } from '../../api/types'
import { errorCodeOf, newRequestKey, sshTargetLabel } from './common'
import { ErrorNotice } from './ErrorNotice'
import { Modal } from './Modal'

export interface EnrollDialogProps {
  readonly api: StarhiveApi
  readonly onClose: () => void
  readonly onEnrolled: () => void
  /** Opens the device an idempotent replay/occupied slot points at. */
  readonly onOpenDevice?: (deviceId: string) => void
}

const PHASES = [
  { id: 'probing', label: '探测目标' },
  { id: 'staging', label: '准备部署文件' },
  { id: 'verifying', label: '校验部署文件' },
  { id: 'installing', label: '安装组件' },
  { id: 'activating', label: '激活部署' },
  { id: 'awaiting_connection', label: '等待设备连接' },
] as const

const PHASE_ORDER: readonly string[] = [
  'queued',
  'probing',
  'staging',
  'verifying',
  'installing',
  'activating',
  'awaiting_connection',
]

type FieldId = 'host' | 'port' | 'username' | 'password'

type FieldErrors = Partial<Record<FieldId, string>>

function isIpv4(value: string): boolean {
  const parts = value.split('.')
  if (parts.length !== 4) return false
  return parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)
}

function isIpv6(value: string): boolean {
  if (!value.includes(':') || value.includes('%')) return false
  try {
    const url = new URL(`http://[${value}]/`)
    return url.hostname.length > 0
  } catch {
    return false
  }
}

/** Port 1–65535 as an integer; the contract default remains 22. */
function isPort(value: string): boolean {
  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65_535
}

/** Mirrors the control contract allowlist (leading dash never reaches argv). */
function isUsername(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/.test(value)
}

function isPassword(value: string): boolean {
  // Empty means key auth; only a typed password must satisfy the contract.
  return value.length <= 4096 && !/[\0\r\n]/.test(value)
}

/** Display target when the optional display name is left empty. */
function displayTarget(host: string, port: string, username: string): string {
  return sshTargetLabel({ host: host.trim(), port: Number(port), username })
}

function phaseState(
  operation: DeploymentOperationView,
  phase: string,
): 'pending' | 'running' | 'succeeded' | 'failed' {
  const step = operation.steps.find((item) => item.name === phase)
  if (step !== undefined) {
    if (step.state === 'failed') return 'failed'
    if (step.state === 'succeeded') return 'succeeded'
    if (step.state === 'running') return 'running'
  }
  const current = operation.phase ?? ''
  const currentIndex = PHASE_ORDER.indexOf(current)
  const index = PHASE_ORDER.indexOf(phase)
  if (currentIndex === -1) return 'pending'
  if (index < currentIndex) return 'succeeded'
  if (index === currentIndex) return 'running'
  return 'pending'
}

export function EnrollDialog({ api, onClose, onEnrolled, onOpenDevice }: EnrollDialogProps) {
  const [host, setHost] = useState('')
  const [port, setPort] = useState('22')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [errors, setErrors] = useState<FieldErrors>({})
  const [operationId, setOperationId] = useState<string | null>(null)
  const [operation, setOperation] = useState<DeploymentOperationView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [retrying, setRetrying] = useState(false)
  const timerRef = useRef<number | undefined>(undefined)
  const fieldRefs = {
    host: useRef<HTMLInputElement | null>(null),
    port: useRef<HTMLInputElement | null>(null),
    username: useRef<HTMLInputElement | null>(null),
    password: useRef<HTMLInputElement | null>(null),
  }

  const close = (): void => {
    setPassword('')
    setError(null)
    onClose()
  }

  useEffect(() => {
    if (operationId === null) return
    let cancelled = false
    const tick = async (): Promise<void> => {
      try {
        const next = await api.deploymentsGet(operationId)
        if (cancelled) return
        setOperation(next)
        onEnrolled()
        if (next.state === 'failed' || next.state === 'succeeded' || next.state === 'awaiting_connection') {
          return
        }
        timerRef.current = window.setTimeout(() => void tick(), 700)
      } catch (caught) {
        if (cancelled) return
        setError(caught)
      }
    }
    void tick()
    return () => {
      cancelled = true
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
    }
  }, [api, operationId, onEnrolled])

  const validate = (): boolean => {
    const next: FieldErrors = {}
    if (!isIpv4(host.trim()) && !isIpv6(host.trim())) {
      next.host = '请输入有效的 IPv4 或 IPv6 地址。'
    }
    if (!isPort(port)) next.port = '端口须为 1–65535 的整数。'
    if (!isUsername(username)) {
      next.username = '用户名需以字母或下划线开头，仅含字母、数字、点、下划线、短横线，1–32 位。'
    }
    if (!isPassword(password)) next.password = '密码不能超过 4096 个字符，且不能包含 NUL、CR、LF。'
    setErrors(next)
    const order: readonly FieldId[] = ['host', 'port', 'username', 'password']
    const first = order.find((field) => next[field] !== undefined)
    if (first !== undefined) fieldRefs[first].current?.focus()
    return first === undefined
  }

  const submit = async (): Promise<void> => {
    if (busy || operationId !== null) return
    if (!validate()) return
    setBusy(true)
    setError(null)
    // Clear the input and state before awaiting; failure never refills it.
    const submittedPassword = password
    setPassword('')
    try {
      const result = await api.devicesEnroll({
        requestKey: newRequestKey('enroll'),
        host: host.trim(),
        port: Number(port),
        username,
        // Empty means key auth: omit the field so the contract selects 'key'.
        ...(submittedPassword.length === 0 ? {} : { password: submittedPassword }),
        // Optional in the form; when omitted the SSH target label is the name.
        name: name.trim().length === 0 ? displayTarget(host, port, username) : name.trim(),
      })
      setOperationId(result.operationId)
      onEnrolled()
    } catch (caught) {
      setError(caught)
    } finally {
      setBusy(false)
    }
  }

  const retry = async (): Promise<void> => {
    if (operation === null) return
    setRetrying(true)
    setError(null)
    try {
      // Retry creates a new operation id; keep polling the returned one.
      const next = await api.deploymentsRetry(operation.id, newRequestKey('retry'))
      setOperation(next)
      setOperationId(next.id)
      onEnrolled()
    } catch (caught) {
      setError(caught)
    } finally {
      setRetrying(false)
    }
  }

  const errorCode = error === null ? null : errorCodeOf(error)
  const errorDeviceId =
    error instanceof StarhiveApiError &&
    errorCode === 'TARGET_ALREADY_REGISTERED' &&
    typeof error.details.deviceId === 'string'
      ? error.details.deviceId
      : undefined

  const terminal =
    operation !== null &&
    (operation.state === 'failed' ||
      operation.state === 'succeeded' ||
      operation.state === 'awaiting_connection')

  const field = (
    id: FieldId,
    label: string,
    hint: string,
    input: ReactNode,
  ): ReactNode => {
    const message = errors[id]
    return (
      <div className="sh-device-field">
        <label htmlFor={`device-enroll-${id}`}>{label}</label>
        {input}
        <span className="sh-device-hint" id={`device-enroll-${id}-hint`}>
          {hint}
        </span>
        <span
          className="sh-device-validation"
          id={`device-enroll-${id}-error`}
          aria-live="polite"
        >
          {message ?? ''}
        </span>
      </div>
    )
  }

  return (
    <Modal
      title="注册设备"
      onClose={close}
      testId="enroll"
      wide
      footer={
        <>
          <button type="button" className="sh-button" onClick={close}>
            {operationId === null ? '取消' : '关闭（部署继续）'}
          </button>
          {operation?.state === 'failed' ? (
            <button
              type="button"
              className="sh-button"
              data-device-deploy-retry
              disabled={retrying}
              onClick={() => void retry()}
            >
              {retrying ? '重试中…' : '重试（先 probe）'}
            </button>
          ) : null}
          <button
            type="button"
            className="sh-button sh-button-primary"
            data-device-enroll-submit
            disabled={busy || operationId !== null}
            onClick={() => void submit()}
          >
            {busy ? '提交中…' : '注册并开始部署'}
          </button>
        </>
      }
    >
      {operationId === null ? (
        <>
          <p className="sh-device-note">
            填写目标设备的 SSH 连接信息，注册并开始部署。首次连接记录 SSH 主机密钥（TOFU）。
          </p>
          <form
            className="sh-device-enroll-form"
            noValidate
            onSubmit={(event) => {
              event.preventDefault()
              void submit()
            }}
          >
            <div className="sh-device-formgrid">
              {field(
                'host',
                'IP 地址',
                '支持 IPv4 / IPv6 字面地址，不填域名。',
                <input
                  id="device-enroll-host"
                  ref={fieldRefs.host}
                  data-device-enroll-host
                  value={host}
                  disabled={busy}
                  placeholder="192.0.2.24"
                  autoComplete="off"
                  aria-invalid={errors.host === undefined ? undefined : true}
                  aria-describedby="device-enroll-host-hint device-enroll-host-error"
                  onChange={(event) => setHost(event.target.value)}
                />,
              )}
              {field(
                'port',
                '端口',
                '1–65535，默认 22。',
                <input
                  id="device-enroll-port"
                  ref={fieldRefs.port}
                  data-device-enroll-port
                  value={port}
                  disabled={busy}
                  inputMode="numeric"
                  aria-invalid={errors.port === undefined ? undefined : true}
                  aria-describedby="device-enroll-port-hint device-enroll-port-error"
                  onChange={(event) => setPort(event.target.value)}
                />,
              )}
            </div>
            {field(
              'username',
              '用户名',
              '字母或下划线开头，仅含字母、数字、点、下划线、短横线；1–32 位。',
              <input
                id="device-enroll-username"
                ref={fieldRefs.username}
                data-device-enroll-username
                value={username}
                disabled={busy}
                placeholder="deploy"
                autoComplete="username"
                maxLength={32}
                aria-invalid={errors.username === undefined ? undefined : true}
                aria-describedby="device-enroll-username-hint device-enroll-username-error"
                onChange={(event) => setUsername(event.target.value)}
              />,
            )}
            {field(
              'password',
              '密码（可选）',
              busy
                ? '密码已提交，输入框已清空。'
                : '留空则使用本机 SSH 密钥免密连接（需已配置）。',
              <input
                id="device-enroll-password"
                ref={fieldRefs.password}
                data-device-enroll-password
                type="password"
                autoComplete="new-password"
                value={password}
                disabled={busy}
                placeholder="留空使用本机 SSH 密钥"
                aria-invalid={errors.password === undefined ? undefined : true}
                aria-describedby="device-enroll-password-hint device-enroll-password-error"
                onChange={(event) => setPassword(event.target.value)}
              />,
            )}
            <div className="sh-device-field">
              <label htmlFor="device-enroll-name">
                显示名 <span className="sh-device-hint">可选</span>
              </label>
              <input
                id="device-enroll-name"
                data-device-enroll-name
                value={name}
                disabled={busy}
                maxLength={128}
                placeholder="留空时使用 SSH 目标作为显示名"
                onChange={(event) => setName(event.target.value)}
              />
              <span className="sh-device-hint" id="device-enroll-name-hint">
                留空时使用 {host.trim().length === 0 ? 'SSH 目标' : displayTarget(host, port, username)}。
              </span>
            </div>
            <p className="sh-device-note">
              安装完成后设备仍需连接并获得批准；审批通过且连接 active 后才具备工作区与终端能力。
            </p>
          </form>
        </>
      ) : (
        <>
          <p className="sh-device-note" data-device-deploy-state>
            部署操作 <span className="sh-device-mono">{operationId}</span>
            {operation === null ? ' · 等待状态…' : ` · ${operation.state}${operation.phase === undefined ? '' : ` / ${operation.phase}`}`}
          </p>
          <ol className="sh-device-steps" data-device-deploy-steps>
            {PHASES.map((phase) => {
              const state = operation === null ? 'pending' : phaseState(operation, phase.id)
              return (
                <li key={phase.id} className={state} data-device-deploy-phase={phase.id} data-state={state}>
                  <span className="sh-device-step-number" aria-hidden="true" />
                  <span>
                    {phase.label}
                    <code>{phase.id}</code>
                  </span>
                  <small>{state === 'succeeded' ? '完成' : state === 'failed' ? '失败' : state === 'running' ? '进行中' : '等待'}</small>
                </li>
              )
            })}
          </ol>
          {operation?.state === 'awaiting_connection' || operation?.state === 'succeeded' ? (
            <p className="sh-device-notice" data-device-deploy-awaiting>
              安装完成，正在等待设备连接；之后仍需在右侧 pending 分区核对指纹并批准。
            </p>
          ) : null}
          {operation?.error !== undefined ? (
            <div data-device-deploy-error>
              <ErrorNotice code={operation.error.code} />
            </div>
          ) : null}
          {terminal && operation?.state !== 'failed' ? null : (
            <p className="sh-device-note">关闭对话框不会取消部署；可回到设备列查看状态。</p>
          )}
        </>
      )}
      {error !== null ? (
        <div data-device-enroll-error>
          <ErrorNotice
            error={error}
            action={
              errorDeviceId === undefined ? undefined : (
                <button
                  type="button"
                  className="sh-button"
                  data-device-enroll-open-existing
                  onClick={() => {
                    setError(null)
                    onOpenDevice?.(errorDeviceId)
                  }}
                >
                  查看已有设备
                </button>
              )
            }
          />
        </div>
      ) : null}
    </Modal>
  )
}
