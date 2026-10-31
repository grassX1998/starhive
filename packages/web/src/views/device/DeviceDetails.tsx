/**
 * Device details dialog (WP13).
 *
 * Identity, registered versions, sample freshness and gateway path are shown
 * side by side. All SSH target/host-key/credential surfaces were removed; the
 * mTLS SPKI remains the approval fingerprint.
 *
 * @module @starhive/web/views/device/DeviceDetails
 */
import type { StarhiveApi } from '../../api/client'
import type { DeploymentOperationView, DeviceV2View } from '../../api/types'
import { Modal } from './Modal'
import { FingerprintBlock, PendingApprovalPanel } from './DeviceApproval'
import {
  connectionFacts,
  heartbeatLabel,
  identityLabel,
  maintenanceGate,
  sampleLabelFor,
  type MaintenanceGate,
} from './device-facts'
import { authLabel, formatBytes, formatPercent, latestMetrics, metricsLabel, modelLabel } from './common'

export interface DeviceDetailsProps {
  readonly api: StarhiveApi
  readonly device: DeviceV2View
  readonly operation: DeploymentOperationView | null
  readonly gatewayAddress: string
  readonly onClose: () => void
  readonly onChanged: () => void
  readonly onRequestRevoke: () => void
}

export function DeviceDetails({
  api,
  device,
  operation,
  gatewayAddress,
  onClose,
  onChanged,
  onRequestRevoke,
}: DeviceDetailsProps) {
  const connection = connectionFacts(device, operation)
  const gate: MaintenanceGate = maintenanceGate(device, operation)
  const metrics = latestMetrics(device)

  return (
    <Modal title={`设备详情 · ${device.name}`} onClose={onClose} testId="details" wide>
      <div className="sh-device-details-badges">
        <span className="sh-badge" data-device-detail-identity>
          身份 · {identityLabel(device.approval.state)}
        </span>
        <span className="sh-badge" data-device-detail-connection>
          连接 · {connection.label}
        </span>
        <span className="sh-badge">样本 · {sampleLabelFor(device, operation)}</span>
      </div>

      {device.approval.state === 'pending' ? (
        <PendingApprovalPanel
          api={api}
          device={device}
          operation={operation}
          onChanged={onChanged}
        />
      ) : null}

      <div className="sh-device-two-col">
        <section className="sh-device-identity-card">
          <h3>设备身份 · mTLS SPKI</h3>
          <p className="sh-device-note">来自控制面登记，用于审批核对</p>
          <FingerprintBlock value={device.identity.spkiSha256} />
          <details className="sh-device-operation-details">
            <summary>身份版本与审批记录</summary>
            <dl className="sh-device-facts">
              <div className="sh-device-fact-row">
                <dt>identityGeneration</dt>
                <dd className="sh-device-mono">
                  {device.identityGeneration === undefined
                    ? '—（尚未持有设备私钥）'
                    : device.identityGeneration}
                </dd>
              </div>
              <div className="sh-device-fact-row">
                <dt>approval revision</dt>
                <dd className="sh-device-mono">{device.approval.revision}</dd>
              </div>
              <div className="sh-device-fact-row">
                <dt>enrollmentId</dt>
                <dd className="sh-device-mono">{device.approval.enrollmentId}</dd>
              </div>
              <div className="sh-device-fact-row">
                <dt>申请 / 决定</dt>
                <dd>
                  {device.approval.requestedAt}
                  {device.approval.decidedAt === undefined
                    ? ''
                    : ` · ${device.approval.decidedAt}`}
                </dd>
              </div>
              <div className="sh-device-fact-row">
                <dt>证书序列</dt>
                <dd className="sh-device-mono">{device.identity.serial ?? '—'}</dd>
              </div>
              <div className="sh-device-fact-row">
                <dt>证书到期</dt>
                <dd className="sh-device-mono">{device.identity.notAfter ?? '—'}</dd>
              </div>
            </dl>
          </details>
        </section>

        <section className="sh-device-identity-card">
          <h3>登记版本与经由路径</h3>
          <p className="sh-device-note">登记 current 不等于当前业务已激活</p>
          <dl className="sh-device-facts">
            <div className="sh-device-fact-row">
              <dt>current</dt>
              <dd className="sh-device-mono">{device.deployment.releaseDigest ?? '未登记'}</dd>
            </div>
            <div className="sh-device-fact-row">
              <dt>previous</dt>
              <dd className="sh-device-mono">
                {operation?.previousReleaseDigest ?? '未由当前操作投影'}
              </dd>
            </div>
            <div className="sh-device-fact-row">
              <dt>最后业务心跳</dt>
              <dd>{heartbeatLabel(device)}</dd>
            </div>
            <div className="sh-device-fact-row">
              <dt>经由 gateway</dt>
              <dd className="sh-device-mono">{gatewayAddress || '未配置'}</dd>
            </div>
            <div className="sh-device-fact-row">
              <dt>维护连接</dt>
              <dd>{gate.reason || '已批准 + 观测就绪 + OTA 能力 + 无槽位占用'}</dd>
            </div>
            <div className="sh-device-fact-row">
              <dt>部署操作</dt>
              <dd className="sh-device-mono">
                {operation === null
                  ? '—'
                  : `${operation.kind} · ${operation.state} / ${operation.phase}`}
              </dd>
            </div>
          </dl>
        </section>
      </div>

      <h3>指标与工具</h3>
      <dl className="sh-device-facts">
        <div className="sh-device-fact-row">
          <dt>指标</dt>
          <dd>
            {metricsLabel(device.metrics)}
            {metrics === null ? null : (
              <>
                <br />
                CPU {formatPercent(metrics.cpu.usedPercent)} · 内存{' '}
                {formatBytes(metrics.memory.usedBytes)}/{formatBytes(metrics.memory.totalBytes)} · 磁盘{' '}
                {formatBytes(metrics.disk.usedBytes)}/{formatBytes(metrics.disk.totalBytes)}
              </>
            )}
          </dd>
        </div>
        <div className="sh-device-fact-row">
          <dt>工具链</dt>
          <dd>
            {device.tools.length === 0
              ? '—'
              : device.tools.map((tool) => (
                  <div key={tool.kind} className="sh-device-mono">
                    {tool.kind} {tool.version ?? ''} · {tool.installed ? '已安装' : '未安装'} ·{' '}
                    {authLabel(tool, connection.active)} · {modelLabel(tool)}
                  </div>
                ))}
          </dd>
        </div>
      </dl>

      <p className="sh-device-grid-note">
        身份指纹与版本摘要分列；不保留设备 SSH host key，也不以版本摘要作为身份指纹。
      </p>

      {device.approval.state === 'approved' ? (
        <div className="sh-device-notice">
          <strong>设备授权管理</strong>
          <p>
            撤销是控制面的授权操作；离线设备也可撤销，不要求 maintenance-ready。撤销不等于拒绝
            pending 申请或卸载。
          </p>
          <button type="button" className="sh-button" data-device-revoke-open onClick={onRequestRevoke}>
            撤销设备授权…
          </button>
        </div>
      ) : null}
      {device.approval.state === 'rejected' || device.approval.state === 'revoked' ? (
        <div className="sh-device-notice">
          <strong>{identityLabel(device.approval.state)}</strong>
          <p>
            {device.approval.state === 'rejected'
              ? '拒绝只处理待审批申请。'
              : '控制面已阻断此身份的后续业务准入；不要求设备在线。'}
            不代表已卸载本地文件或终止已有 tmux 进程。
          </p>
        </div>
      ) : null}
    </Modal>
  )
}
