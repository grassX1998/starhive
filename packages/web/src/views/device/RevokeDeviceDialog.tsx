/**
 * Revoke an approved device authorization (WP13).
 *
 * Revoke is a control-plane authorization action: it works offline and does not
 * depend on maintenance readiness. A revision conflict never optimistically
 * marks the device revoked; the user refreshes and confirms again.
 *
 * @module @starhive/web/views/device/RevokeDeviceDialog
 */
import { useEffect, useState } from 'react'
import type { StarhiveApi } from '../../api/client'
import type { DeviceV2View } from '../../api/types'
import { ErrorNotice } from './ErrorNotice'
import { Modal } from './Modal'
import { newRequestKey } from './common'
import { connectionFacts, identityLabel } from './device-facts'

export function RevokeDeviceDialog({
  api,
  device,
  onClose,
  onChanged,
}: {
  api: StarhiveApi
  device: DeviceV2View
  onClose: () => void
  onChanged: () => void
}) {
  const [expectedRevision, setExpectedRevision] = useState(device.approval.revision)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [conflict, setConflict] = useState(
    device.approval.state === 'approved' ? null : '只有 approved 设备使用撤销授权；pending 请使用拒绝申请。',
  )
  const connection = connectionFacts(device)

  useEffect(() => {
    if (device.approval.state !== 'approved') {
      setConflict(`权威身份为 ${identityLabel(device.approval.state)}，未执行撤销。`)
      setReason('')
      return
    }
    if (device.approval.revision === expectedRevision) return
    setConflict('审批版本已变化，未执行撤销。请刷新并重新确认原因和目标。')
    setReason('')
    setError(null)
  }, [device.approval.revision, device.approval.state, expectedRevision])

  const refreshAndConfirm = (): void => {
    setExpectedRevision(device.approval.revision)
    setReason('')
    setConflict(null)
    setError(null)
  }

  const confirm = async (): Promise<void> => {
    if (busy || conflict !== null || reason.trim().length === 0) return
    setBusy(true)
    setError(null)
    try {
      const result = await api.devicesRevoke({
        requestKey: newRequestKey('revoke'),
        deviceId: device.id,
        expectedRevision,
        reason: reason.trim(),
      })
      onChanged()
      if (result.approval.state !== 'revoked') {
        setExpectedRevision(result.approval.revision)
        setReason('')
        setConflict(`权威状态为 ${identityLabel(result.approval.state)}，未标记为已撤销。`)
        return
      }
      onClose()
    } catch (caught) {
      setError(caught)
      setConflict('未确认撤销成功；不会乐观标记 revoked。')
      setReason('')
      onChanged()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={`撤销设备授权 · ${device.name}`}
      onClose={onClose}
      testId="revoke"
      initialFocus="[data-device-revoke-cancel]"
      footer={
        <>
          <button
            type="button"
            className="sh-button"
            data-device-revoke-cancel
            onClick={onClose}
          >
            取消，保留授权
          </button>
          <button
            type="button"
            className="sh-button sh-button-primary"
            data-device-revoke-confirm
            disabled={busy || conflict !== null || reason.trim().length === 0}
            onClick={() => void confirm()}
          >
            {busy ? '提交中…' : '确认撤销设备授权'}
          </button>
        </>
      }
    >
      <p className="sh-device-note">
        将撤销此设备在控制面的授权，阻断后续业务准入。
        {device.online ? '' : ' 设备当前离线，仍可提交撤销。'}
        这不会卸载远端文件、删除数据或终止已有 tmux 进程。
      </p>
      <dl className="sh-device-facts">
        <div className="sh-device-fact-row">
          <dt>当前身份</dt>
          <dd>{identityLabel(device.approval.state)}</dd>
        </div>
        <div className="sh-device-fact-row">
          <dt>当前连接</dt>
          <dd>{connection.label}</dd>
        </div>
        <div className="sh-device-fact-row">
          <dt>核对版本</dt>
          <dd className="sh-device-mono">审批版本 {expectedRevision}</dd>
        </div>
      </dl>

      {conflict !== null ? (
        <div className="sh-device-errorbox" role="alert" data-device-revoke-conflict>
          <strong>审批信息已变化，未执行撤销</strong>
          <p>{conflict}</p>
          <button type="button" className="sh-link" onClick={refreshAndConfirm}>
            刷新并重新确认
          </button>
        </div>
      ) : null}

      <label className="sh-device-field">
        <span>撤销原因（必填）</span>
        <input
          data-device-revoke-reason
          maxLength={300}
          value={reason}
          disabled={conflict !== null || busy}
          onChange={(event) => setReason(event.target.value)}
        />
      </label>
      <details className="sh-device-operation-details">
        <summary>提交依据</summary>
        <code className="sh-device-hint">
          expectedRevision={expectedRevision} · deviceId={device.id}
        </code>
        <p className="sh-device-note">失败不乐观标记 revoked；结果以服务端返回为准。</p>
      </details>
      {error !== null ? <ErrorNotice error={error} /> : null}
    </Modal>
  )
}
