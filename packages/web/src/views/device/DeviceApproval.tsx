/**
 * Pending identity approval (WP13).
 *
 * Installation, identity approval and business activation are three separate
 * facts. A successful approve does not install files and does not make the
 * device active. With no authoritative SPKI both approval and copy are
 * disabled, and the copy function also guards the empty value.
 *
 * @module @starhive/web/views/device/DeviceApproval
 */
import { useEffect, useRef, useState } from 'react'
import type { StarhiveApi } from '../../api/client'
import type { DeploymentOperationView, DeviceV2View } from '../../api/types'
import { ErrorNotice } from './ErrorNotice'
import { Modal } from './Modal'
import { newRequestKey } from './common'
import {
  canApprovePending,
  connectionFacts,
  identityLabel,
  installLabel,
  installStage,
  pendingRegistrationFacts,
  selfReportedFacts,
} from './device-facts'

export interface FingerprintBlockProps {
  readonly value: string | undefined
  readonly label?: string
  readonly disabled?: boolean
}

export function FingerprintBlock({ value, label, disabled }: FingerprintBlockProps) {
  const [copied, setCopied] = useState<'copied' | 'manual' | null>(null)
  const missing = value === undefined || value.length === 0
  const copy = async (): Promise<void> => {
    if (value === undefined || value.length === 0) return
    try {
      if (navigator.clipboard === undefined) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(value)
      setCopied('copied')
    } catch {
      setCopied('manual')
    }
  }

  return (
    <div className="sh-device-fingerprint-block" data-device-spki>
      <code className="sh-device-fingerprint" title={value ?? '缺失'}>
        {missing ? '尚未取得权威 SPKI' : value}
      </code>
      <button
        type="button"
        className="sh-link"
        data-device-copy-spki
        disabled={missing || disabled === true}
        onClick={() => void copy()}
      >
        {copied === 'copied' ? '已复制完整指纹' : '复制完整指纹'}
      </button>
      {copied === 'manual' ? (
        <p className="sh-device-hint" data-device-copy-manual>
          浏览器未允许自动复制，请选中完整指纹手动复制。
        </p>
      ) : null}
    </div>
  )
}

export function PendingApprovalPanel({
  api,
  device,
  operation,
  onChanged,
}: {
  api: StarhiveApi
  device: DeviceV2View
  operation?: DeploymentOperationView | null
  onChanged: () => void
}) {
  const [checked, setChecked] = useState(false)
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [seenRevision, setSeenRevision] = useState(device.approval.revision)
  const [rejectOpen, setRejectOpen] = useState(false)
  const selfChangedRef = useRef(false)

  useEffect(() => {
    if (device.approval.revision === seenRevision) return
    setSeenRevision(device.approval.revision)
    setChecked(false)
    if (selfChangedRef.current) {
      selfChangedRef.current = false
      return
    }
    setNotice('审批信息已变化，请重新核对 expectedRevision 与权威指纹；旧勾选已清除。')
  }, [device.approval.revision, seenRevision])

  const spki = device.identity.spkiSha256
  const stage = installStage(device, operation)
  const connection = connectionFacts(device, operation)
  const registration = pendingRegistrationFacts(device, operation)

  const approve = async (): Promise<void> => {
    if (spki === undefined || busy !== null) return
    setBusy('approve')
    setError(null)
    setNotice(null)
    try {
      const result = await api.devicesApprove({
        requestKey: newRequestKey('approve'),
        deviceId: device.id,
        expectedRevision: device.approval.revision,
        expectedFingerprint: spki,
      })
      selfChangedRef.current = true
      setChecked(false)
      setNotice('已批准；提交只改变身份授权，安装未因此完成，业务仍需等待 active。')
      onChanged()
    } catch (caught) {
      setError(caught)
      setChecked(false)
      onChanged()
    } finally {
      setBusy(null)
    }
  }

  const reject = async (reason: string): Promise<unknown | null> => {
    setBusy('reject')
    setError(null)
    try {
      const result = await api.devicesReject({
        requestKey: newRequestKey('reject'),
        deviceId: device.id,
        expectedRevision: device.approval.revision,
        reason,
      })
      selfChangedRef.current = true
      setRejectOpen(false)
      setNotice('申请已拒绝；不代表已卸载本地文件或终止已有进程。')
      onChanged()
      return null
    } catch (caught) {
      onChanged()
      return caught
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="sh-device-card" data-device-pending-panel>
      <div className="sh-device-lifecycle-head">
        <div>
          <p className="sh-device-eyebrow">
            待审批 / {device.name}
          </p>
          <h2 data-device-pending-heading>
            {registration.heading}
          </h2>
        </div>
        <span className="sh-badge" data-device-identity-badge>
          {identityLabel(device.approval.state)}
        </span>
      </div>

      <div className="sh-device-steps-three">
        <div className="sh-device-step-card">
          <span className="sh-device-eyebrow">01 · INSTALL</span>
          <strong>{installLabel(stage)}</strong>
          <small>
            {stage === 'failed'
              ? '需核对安装失败原因'
              : stage === 'installing'
                ? '正在安装初始 release'
                : stage === 'installed'
                  ? '仅文件安装阶段完成'
                  : '等待安装事实'}
          </small>
        </div>
        <div className="sh-device-step-card">
          <span className="sh-device-eyebrow">02 · APPROVAL</span>
          <strong>等待人工批准</strong>
          <small>核对权威设备指纹</small>
        </div>
        <div className="sh-device-step-card">
          <span className="sh-device-eyebrow">03 · ACTIVE</span>
          <strong>{connection.active ? '业务已激活' : '业务未激活'}</strong>
          <small>工作区与终端不可用</small>
        </div>
      </div>

      <div className="sh-device-two-col">
        <section>
          <h3>设备自报信息</h3>
          <p className="sh-device-note">用于辨认，不作为批准依据</p>
          <dl className="sh-device-facts">
            {selfReportedFacts(device).map((fact) => (
              <div key={fact.label} className="sh-device-fact-row">
                <dt>{fact.label}</dt>
                <dd>{fact.value}</dd>
              </div>
            ))}
            <div className="sh-device-fact-row">
              <dt>初始化操作</dt>
              <dd className="sh-device-mono">
                {operation?.state ?? '未投影'}
                {operation?.kind === undefined ? '' : ` · ${operation.kind}`}
              </dd>
            </div>
          </dl>
        </section>
        <section>
          <h3>权威设备指纹 · mTLS SPKI</h3>
          <p className="sh-device-note">与目标设备本地显示逐字核对</p>
          <FingerprintBlock value={spki} />
        </section>
      </div>

      {stage === 'failed' ? (
        <div className="sh-device-errorbox" data-device-install-failed>
          <strong>初始安装未完成</strong>
          <p>
            安装文件校验失败，身份申请仍保留。批准不能修复安装，不能绕过安装恢复或允许 pending
            执行 OTA。
          </p>
        </div>
      ) : null}
      {spki === undefined ? (
        <div
          className="sh-device-notice"
          data-device-spki-missing
          data-device-legacy={registration.legacy ? 'true' : 'false'}
        >
          <strong>{registration.fingerprintTitle}</strong>
          <p>{registration.fingerprintCopy}</p>
        </div>
      ) : null}

      <label className="sh-device-check">
        <input
          type="checkbox"
          data-device-approve-check
          checked={checked}
          disabled={registration.checkDisabled || busy !== null}
          onChange={(event) => setChecked(event.target.checked)}
        />
        我已核对目标设备本地 SPKI，与上方完全一致
      </label>
      <div className="sh-device-dialog-actions">
        <button
          type="button"
          className="sh-button"
          data-device-reject
          disabled={registration.rejectDisabled || busy !== null}
          onClick={() => setRejectOpen(true)}
        >
          拒绝申请…
        </button>
        <button
          type="button"
          className="sh-button sh-button-primary"
          data-device-approve
          disabled={!canApprovePending(registration, checked, busy !== null)}
          onClick={() => void approve()}
        >
          {busy === 'approve' ? '批准中…' : '批准此设备'}
        </button>
      </div>
      <p className="sh-device-grid-note">
        pending 是身份审批状态，不是安装完成标志；批准与 active 也不等同。
      </p>

      {notice !== null ? (
        <p className="sh-device-notice" data-device-approval-notice>
          {notice}
        </p>
      ) : null}
      {error !== null ? (
        <ErrorNotice
          error={error}
          testId="approval-error"
          action={
            <button type="button" className="sh-link" onClick={onChanged}>
              刷新并重新核对
            </button>
          }
        />
      ) : null}

      {rejectOpen ? (
        <RejectDialog
          device={device}
          busy={busy === 'reject'}
          onCancel={() => setRejectOpen(false)}
          onSubmit={reject}
        />
      ) : null}
    </section>
  )
}

function RejectDialog({
  device,
  busy,
  onCancel,
  onSubmit,
}: {
  device: DeviceV2View
  busy: boolean
  onCancel: () => void
  onSubmit: (reason: string) => Promise<unknown | null>
}) {
  const [reason, setReason] = useState('')
  const [error, setError] = useState<unknown>(null)

  return (
    <Modal
      title={`拒绝待审批申请 · ${device.name}`}
      onClose={onCancel}
      testId="reject"
      initialFocus="[data-device-reject-cancel]"
      footer={
        <>
          <button
            type="button"
            className="sh-button"
            data-device-reject-cancel
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className="sh-button"
            data-device-reject-confirm
            disabled={reason.trim().length === 0 || busy}
            onClick={() => {
              setError(null)
              void onSubmit(reason.trim()).then((failure) => {
                if (failure !== null) setError(failure)
              })
            }}
          >
            {busy ? '提交中…' : '确认拒绝申请'}
          </button>
        </>
      }
    >
      <p className="sh-device-note">
        仅拒绝 pending 申请；不会卸载文件或恢复已消费令牌。approved 设备请使用撤销授权。
      </p>
      <label className="sh-device-field">
        <span>拒绝原因（必填）</span>
        <input
          data-device-reject-reason
          value={reason}
          maxLength={300}
          onChange={(event) => setReason(event.target.value)}
        />
      </label>
      {error !== null ? <ErrorNotice error={error} /> : null}
    </Modal>
  )
}
