/**
 * Device lifecycle card and OTA dialogs (WP13).
 *
 * Maintenance is allowed only when approved ∧ observed-ready ∧ OTA capability
 * ∧ free slot (AND). A business broker that is not active does not by itself
 * block a supervisor repair. Upgrade, rollback and uninstall have distinct
 * kind×phase paths; recovery states never offer a blind retry.
 *
 * @module @starhive/web/views/device/LifecycleOperations
 */
import { useEffect, useState } from 'react'
import type { StarhiveApi } from '../../api/client'
import type {
  DeploymentOperationView,
  DeviceV2View,
  ToolchainManifestView,
} from '../../api/types'
import { ErrorNotice } from './ErrorNotice'
import { Modal } from './Modal'
import { newRequestKey } from './common'
import { connectionFacts, type MaintenanceGate } from './device-facts'
import {
  cleanupCopy,
  isRecoveryBlocked,
  kindLabel,
  operationKind,
  phaseCopy,
  phaseProgress,
  type OtaKind,
} from './lifecycle'

export interface LifecycleOperationsProps {
  readonly api: StarhiveApi
  readonly device: DeviceV2View
  readonly operation: DeploymentOperationView | null
  readonly gate: MaintenanceGate
  readonly onChanged: () => void
  readonly onOperation: (operation: DeploymentOperationView) => void
  readonly onRefresh: () => void
  readonly onRequestRevoke: () => void
}

export function LifecycleOperations({
  api,
  device,
  operation,
  gate,
  onChanged,
  onOperation,
  onRefresh,
  onRequestRevoke,
}: LifecycleOperationsProps) {
  const [dialog, setDialog] = useState<'none' | OtaKind>('none')
  const kind: OtaKind | undefined =
    operation?.kind === 'install' ? 'upgrade' : operationKind(operation)
  const copy = operation === null ? null : phaseCopy(kind, operation.phase)
  const connection = connectionFacts(device, operation)
  const cleanup =
    operation?.kind === 'uninstall' &&
    (operation.state === 'awaiting_final_receipt' || operation.state === 'succeeded')
      ? cleanupCopy(operation.cleanupState)
      : undefined
  const registered = device.deployment.releaseDigest
  const canRollback = operation?.previousReleaseDigest !== undefined

  const start = (next: DeploymentOperationView): void => {
    setDialog('none')
    onOperation(next)
    onChanged()
  }

  return (
    <section className="sh-device-card" data-device-lifecycle>
      <div className="sh-device-lifecycle-head">
        <div>
          <p className="sh-device-eyebrow">DEVICE LIFECYCLE</p>
          <h2>{copy?.title ?? '版本与设备维护'}</h2>
        </div>
        <span className="sh-badge">
          {operation === null
            ? registered === undefined
              ? '未登记'
              : '登记版本'
            : operation.kind === 'install'
              ? '首次安装'
              : kind === undefined
                ? operation.kind
                : kindLabel(kind)}
        </span>
      </div>

      {operation === null ? (
        <>
          <div className="sh-device-lifecycle-version">
            <div>
              <strong className="sh-device-mono">
                {registered === undefined ? '未登记业务 current' : `release ${registered.slice(0, 16)}…`}
              </strong>
              <p>
                {connection.active
                  ? '业务当前 active · 登记摘要可查'
                  : '仅展示登记版本，不代表当前已激活或可用'}
              </p>
            </div>
            <div className="sh-device-dialog-actions">
              <button
                type="button"
                className="sh-button"
                data-device-upgrade
                disabled={!gate.allowed}
                title={gate.reason || '升级'}
                onClick={() => setDialog('upgrade')}
              >
                升级…
              </button>
              <button
                type="button"
                className="sh-button"
                data-device-rollback
                disabled={!gate.allowed || !canRollback}
                title={gate.reason || (canRollback ? '回滚' : '没有可回滚的已验证版本')}
                onClick={() => setDialog('rollback')}
              >
                回滚…
              </button>
              <button
                type="button"
                className="sh-button"
                data-device-uninstall
                disabled={!gate.allowed}
                title={gate.reason || '卸载'}
                onClick={() => setDialog('uninstall')}
              >
                卸载…
              </button>
            </div>
          </div>
          <p className="sh-device-grid-note" data-device-maintenance-reason>
            维护 · {gate.reason || '已批准 + 观测就绪 + OTA 能力 + 无槽位占用'}
          </p>
        </>
      ) : (
        <>
          <p className="sh-device-note" data-device-operation-copy>
            {copy?.copy}
          </p>
          {kind === undefined ? null : (
            <PhaseStrip kind={kind} phase={operation.phase} />
          )}
          {isRecoveryBlocked(operation) ? (
            <div className="sh-device-notice" data-device-recovery>
              <strong>需要人工处理，不提供盲目重试</strong>
              <p>维护操作仍锁定；请核对设备本地记录与实际进程。</p>
            </div>
          ) : null}
          {cleanup !== undefined ? (
            <div className="sh-device-notice" data-device-cleanup={cleanup.state}>
              <div className="sh-device-ticket-row">
                <strong>{cleanup.title}</strong>
                <span className="sh-badge">独立于卸载结果</span>
              </div>
              <p>{cleanup.copy}</p>
              <code className="sh-device-hint">cleanupState={cleanup.state}</code>
            </div>
          ) : null}
          <details className="sh-device-operation-details">
            <summary>操作标识与版本</summary>
            <dl className="sh-device-facts">
              <div className="sh-device-fact-row">
                <dt>operationId</dt>
                <dd className="sh-device-mono">{operation.id}</dd>
              </div>
              <div className="sh-device-fact-row">
                <dt>原始状态</dt>
                <dd className="sh-device-mono">
                  {operation.phase} / {operation.state}
                </dd>
              </div>
              <div className="sh-device-fact-row">
                <dt>目标 digest</dt>
                <dd className="sh-device-mono">
                  {operation.targetDigest ?? operation.releaseDigest ?? '不适用'}
                </dd>
              </div>
              <div className="sh-device-fact-row">
                <dt>登记 current</dt>
                <dd className="sh-device-mono">{registered ?? '已移除'}</dd>
              </div>
            </dl>
          </details>
          <div className="sh-device-dialog-actions">
            <button type="button" className="sh-link" data-device-refresh-operation onClick={onRefresh}>
              刷新操作状态（不重发 mutation）
            </button>
          </div>
        </>
      )}

      <div className="sh-device-revoke-row">
        <span className="sh-device-hint">授权操作独立于设备在线与维护能力</span>
        <button
          type="button"
          className="sh-link"
          data-device-revoke-entry
          onClick={onRequestRevoke}
        >
          撤销设备授权…
        </button>
      </div>

      {dialog === 'upgrade' ? (
        <UpgradeDialog
          api={api}
          device={device}
          currentDigest={registered}
          onClose={() => setDialog('none')}
          onStarted={start}
        />
      ) : null}
      {dialog === 'rollback' ? (
        <RollbackDialog
          api={api}
          device={device}
          targetDigest={operation?.previousReleaseDigest}
          currentDigest={registered}
          onClose={() => setDialog('none')}
          onStarted={start}
        />
      ) : null}
      {dialog === 'uninstall' ? (
        <UninstallDialog
          api={api}
          device={device}
          onClose={() => setDialog('none')}
          onStarted={start}
        />
      ) : null}
    </section>
  )
}

function PhaseStrip({ kind, phase }: { kind: OtaKind; phase: string }) {
  const { index, labels } = phaseProgress(kind, phase)
  if (index < 0) return null
  return (
    <div data-device-phase-strip>
      <div className="sh-device-phase-strip" aria-hidden="true">
        {labels.map((label, at) => (
          <span
            key={label}
            className={at < index ? 'done' : at === index ? 'now' : ''}
            data-phase-index={at}
          />
        ))}
      </div>
      <div className="sh-device-phase-labels">
        {labels.map((label, at) => (
          <span key={label} className={at === index ? 'now' : ''}>
            {label}
          </span>
        ))}
      </div>
    </div>
  )
}

function UpgradeDialog({
  api,
  device,
  currentDigest,
  onClose,
  onStarted,
}: {
  api: StarhiveApi
  device: DeviceV2View
  currentDigest?: string
  onClose: () => void
  onStarted: (operation: DeploymentOperationView) => void
}) {
  const [manifests, setManifests] = useState<readonly ToolchainManifestView[]>([])
  const [selected, setSelected] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)

  useEffect(() => {
    let cancelled = false
    void api
      .manifests()
      .then((result) => {
        if (cancelled) return
        setManifests(result.manifests)
        setSelected(result.manifests[0]?.id ?? '')
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(caught)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [api])

  const target = manifests.find((manifest) => manifest.id === selected)
  const empty = loading || manifests.length === 0

  return (
    <Modal
      title={`升级设备 · ${device.name}`}
      onClose={onClose}
      testId="upgrade"
      footer={
        <>
          <button type="button" className="sh-button" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="sh-button sh-button-primary"
            data-device-upgrade-confirm
            disabled={empty || busy}
            onClick={() => {
              if (target === undefined) return
              setBusy(true)
              setError(null)
              void api
                .deploymentsUpgrade({
                  requestKey: newRequestKey('upgrade'),
                  deviceId: device.id,
                  toolchainManifestId: target.id,
                })
                .then(onStarted)
                .catch((caught: unknown) => setError(caught))
                .finally(() => setBusy(false))
            }}
          >
            {busy ? '受理中…' : '确认升级'}
          </button>
        </>
      }
    >
      <p className="sh-device-note">
        维护由 supervisor 执行，不要求业务 broker 当前 active；必须已批准、维护就绪、支持 OTA
        且无操作占用。
      </p>
      <label className="sh-device-field">
        <span>目标 release</span>
        <select
          data-device-upgrade-target
          value={selected}
          disabled={empty || busy}
          onChange={(event) => setSelected(event.target.value)}
        >
          {manifests.length === 0 ? (
            <option value="">暂无兼容的已发布 release</option>
          ) : (
            manifests.map((manifest) => (
              <option key={manifest.id} value={manifest.id}>
                {manifest.id} · {manifest.releaseDigest.slice(0, 16)}…
              </option>
            ))
          )}
        </select>
      </label>
      {manifests.length === 0 && !loading ? (
        <div className="sh-device-notice" data-device-release-empty>
          <strong>暂无可升级版本</strong>
          <p>请先发布兼容 release，不允许手工输入任意下载地址。</p>
        </div>
      ) : (
        <dl className="sh-device-facts">
          <div className="sh-device-fact-row">
            <dt>当前登记摘要</dt>
            <dd className="sh-device-mono">{currentDigest ?? '未登记'}</dd>
          </div>
          <div className="sh-device-fact-row">
            <dt>目标摘要</dt>
            <dd className="sh-device-mono">{target?.releaseDigest ?? '—'}</dd>
          </div>
        </dl>
      )}
      {error !== null ? <ErrorNotice error={error} /> : null}
    </Modal>
  )
}

function RollbackDialog({
  api,
  device,
  targetDigest,
  currentDigest,
  onClose,
  onStarted,
}: {
  api: StarhiveApi
  device: DeviceV2View
  targetDigest?: string
  currentDigest?: string
  onClose: () => void
  onStarted: (operation: DeploymentOperationView) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  return (
    <Modal
      title={`回滚设备 · ${device.name}`}
      onClose={onClose}
      testId="rollback"
      footer={
        <>
          <button type="button" className="sh-button" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="sh-button sh-button-primary"
            data-device-rollback-confirm
            disabled={targetDigest === undefined || busy}
            onClick={() => {
              if (targetDigest === undefined) return
              setBusy(true)
              setError(null)
              void api
                .deploymentsRollback({
                  requestKey: newRequestKey('rollback'),
                  deviceId: device.id,
                  releaseDigest: targetDigest,
                })
                .then(onStarted)
                .catch((caught: unknown) => setError(caught))
                .finally(() => setBusy(false))
            }}
          >
            {busy ? '受理中…' : '确认回滚'}
          </button>
        </>
      }
    >
      <p className="sh-device-note">
        回退到上一已验证 release；完成以旧 digest 对应 broker active 为准，不写成升级完成。
      </p>
      <dl className="sh-device-facts">
        <div className="sh-device-fact-row">
          <dt>当前登记摘要</dt>
          <dd className="sh-device-mono">{currentDigest ?? '未登记'}</dd>
        </div>
        <div className="sh-device-fact-row">
          <dt>回滚目标</dt>
          <dd className="sh-device-mono">{targetDigest ?? '没有可回滚的已验证版本'}</dd>
        </div>
      </dl>
      <p className="sh-device-note">设备仍需检查数据兼容性，不能盲目回滚或重放 uncertain 任务。</p>
      {error !== null ? <ErrorNotice error={error} /> : null}
    </Modal>
  )
}

function UninstallDialog({
  api,
  device,
  onClose,
  onStarted,
}: {
  api: StarhiveApi
  device: DeviceV2View
  onClose: () => void
  onStarted: (operation: DeploymentOperationView) => void
}) {
  const [purge, setPurge] = useState(false)
  const [confirmName, setConfirmName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const blockedName = purge && confirmName !== device.name

  return (
    <Modal
      title={`卸载设备 · ${device.name}`}
      onClose={onClose}
      testId="uninstall"
      footer={
        <>
          <button type="button" className="sh-button" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="sh-button sh-button-primary"
            data-device-uninstall-confirm
            disabled={busy || blockedName}
            onClick={() => {
              setBusy(true)
              setError(null)
              void api
                .deploymentsUninstall({
                  requestKey: newRequestKey('uninstall'),
                  deviceId: device.id,
                  purge,
                })
                .then(onStarted)
                .catch((caught: unknown) => setError(caught))
                .finally(() => setBusy(false))
            }}
          >
            {busy ? '受理中…' : purge ? '确认卸载并清除数据' : '确认卸载，保留数据'}
          </button>
        </>
      }
    >
      <div className="sh-device-notice">
        <strong>默认保留数据与运行会话引用</strong>
        <p>
          停止 broker、移除业务启动入口；保留 state 与运行会话引用的 release，tmux 继续。
          workspace、用户 CLI 配置和外部 tmux 不在删除范围。
        </p>
      </div>
      <label className="sh-device-check">
        <input
          type="checkbox"
          data-device-uninstall-purge
          checked={purge}
          onChange={(event) => {
            setPurge(event.target.checked)
            setConfirmName('')
          }}
        />
        同时清除可删除的 broker 数据（purge）
      </label>
      {purge ? (
        <div className="sh-device-card" data-device-purge>
          <h3>不可逆删除 · 显式二次确认</h3>
          <p className="sh-device-note">
            控制面和设备都须实时确认无受管会话与引用；未知也必须拒绝。
          </p>
          <label className="sh-device-field">
            <span>再次确认：输入设备名 {device.name}</span>
            <input
              data-device-purge-name
              autoComplete="off"
              value={confirmName}
              onChange={(event) => setConfirmName(event.target.value)}
            />
          </label>
          <p className="sh-device-hint">
            提交后仍由服务端/设备重新检查；出现活跃受管会话或引用未知会被拒绝，且未删除数据。
          </p>
        </div>
      ) : null}
      <p className="sh-device-note">
        queued 表示等待卸载执行，不会展示版本激活步骤。设备断线不标记成功。
      </p>
      {error !== null ? <ErrorNotice error={error} /> : null}
    </Modal>
  )
}
