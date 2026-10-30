/**
 * Enrolment + deployment progress (DESIGN-v2 §部署审批; oracle-plan §9.2).
 *
 * The deployment operation is held independently of the dialog: closing the
 * modal does not cancel it, and reopening the device list shows the pending
 * row after the operation reaches awaiting_connection. Retry is an explicit
 * new operation; no stage is skipped locally.
 *
 * @module @starhive/web/views/device/EnrollDialog
 */
import { useEffect, useRef, useState } from 'react'
import type { StarhiveApi } from '../../api/client'
import type {
  DeploymentOperationView,
  SshTargetsView,
  ToolchainManifestsView,
} from '../../api/types'
import { describeError, newRequestKey } from './common'
import { Modal } from './Modal'

export interface EnrollDialogProps {
  readonly api: StarhiveApi
  readonly onClose: () => void
  readonly onEnrolled: () => void
}

const PHASES = [
  { id: 'probing', label: 'probe' },
  { id: 'staging', label: 'staging' },
  { id: 'verifying', label: 'verifying' },
  { id: 'installing', label: 'installing' },
  { id: 'activating', label: 'activating' },
  { id: 'awaiting_connection', label: 'connecting' },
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

export function EnrollDialog({ api, onClose, onEnrolled }: EnrollDialogProps) {
  const [targets, setTargets] = useState<SshTargetsView | null>(null)
  const [manifests, setManifests] = useState<ToolchainManifestsView | null>(null)
  const [targetRef, setTargetRef] = useState('')
  const [name, setName] = useState('')
  const [manifestId, setManifestId] = useState('')
  const [operationId, setOperationId] = useState<string | null>(null)
  const [operation, setOperation] = useState<DeploymentOperationView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [retrying, setRetrying] = useState(false)
  const timerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    void Promise.all([
      api.sshTargets().catch(() => ({ targets: [] })),
      api.manifests().catch(() => ({ manifests: [], defaultId: '' })),
    ]).then(([targetView, manifestView]) => {
      if (cancelled) return
      setTargets(targetView)
      setManifests(manifestView)
      const first = targetView.targets[0]
      if (first !== undefined) {
        setTargetRef(first.ref)
        if (name.length === 0) setName(first.name)
      }
      setManifestId(manifestView.defaultId)
    })
    return () => {
      cancelled = true
    }
    // One-shot load per dialog.
  }, [api])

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
        setError(describeError(caught))
      }
    }
    void tick()
    return () => {
      cancelled = true
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
    }
  }, [api, operationId, onEnrolled])

  const submit = async (): Promise<void> => {
    if (targetRef.length === 0 || name.trim().length === 0) return
    setBusy(true)
    setError(null)
    try {
      const result = await api.devicesEnroll({
        requestKey: newRequestKey('enroll'),
        sshTargetRef: targetRef,
        name: name.trim(),
        ...(manifestId.length === 0 ? {} : { toolchainManifestId: manifestId }),
      })
      setOperationId(result.operationId)
      onEnrolled()
    } catch (caught) {
      setError(describeError(caught))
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
      setError(describeError(caught))
    } finally {
      setRetrying(false)
    }
  }

  const terminal =
    operation !== null &&
    (operation.state === 'failed' ||
      operation.state === 'succeeded' ||
      operation.state === 'awaiting_connection')

  return (
    <Modal
      title="注册设备"
      onClose={onClose}
      testId="enroll"
      wide
      footer={
        <>
          <button type="button" className="sh-button" onClick={onClose}>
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
            disabled={busy || operationId !== null || targets === null || targetRef.length === 0}
            onClick={() => void submit()}
          >
            {busy ? '提交中…' : '开始部署'}
          </button>
        </>
      }
    >
      {operationId === null ? (
        <>
          <label className="sh-field">
            <span>SSH 目标（仅允许配置内的目标）</span>
            <select
              data-device-enroll-target
              value={targetRef}
              onChange={(event) => {
                setTargetRef(event.target.value)
                const target = targets?.targets.find((item) => item.ref === event.target.value)
                if (target !== undefined) setName(target.name)
              }}
            >
              {(targets?.targets ?? []).map((target) => (
                <option key={target.ref} value={target.ref}>
                  {target.name} · {target.user}@{target.host}:{target.port}
                </option>
              ))}
            </select>
          </label>
          <label className="sh-field">
            <span>展示名称</span>
            <input
              data-device-enroll-name
              value={name}
              maxLength={128}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如 glu"
            />
          </label>
          <label className="sh-field">
            <span>工具链清单</span>
            <select
              data-device-enroll-manifest
              value={manifestId}
              onChange={(event) => setManifestId(event.target.value)}
            >
              {(manifests?.manifests ?? []).map((manifest) => (
                <option key={manifest.id} value={manifest.id}>
                  {manifest.id} · {manifest.itemCount} 项
                </option>
              ))}
              {(manifests?.manifests.length ?? 0) === 0 ? (
                <option value="">默认工具链</option>
              ) : null}
            </select>
          </label>
          <p className="sh-device-note">
            部署成功后仍显示待审批；审批通过且连接 active 后才具备工作区与终端能力。
          </p>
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
                  <span>{phase.label}</span>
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
            <p className="sh-device-error" data-device-deploy-error>
              {operation.error.code}: {operation.error.message}
              {operation.error.retryable === true ? '（可重试）' : ''}
            </p>
          ) : null}
          {terminal && operation?.state !== 'failed' ? null : (
            <p className="sh-device-note">关闭对话框不会取消部署；可回到设备列查看状态。</p>
          )}
        </>
      )}
      {error !== null ? (
        <p className="sh-device-error" data-device-enroll-error>
          {error}
        </p>
      ) : null}
    </Modal>
  )
}
