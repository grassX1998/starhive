import type {
  TailnetPolicyDriftKind,
  TailnetPolicyValidateResponse,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import { Icon } from '../../icons'
import { Modal } from '../Modal'
import { buildLineDiff } from './networkHelpers'

export interface PublishModalProps {
  validation: TailnetPolicyValidateResponse | null
  validating: boolean
  publishing: boolean
  driftDetected: boolean
  driftKind?: TailnetPolicyDriftKind
  losslessReady?: boolean
  conflictError?: boolean
  refreshingConflict?: boolean
  error: string | null
  onRefreshConflict?: () => void
  onClose: () => void
  onConfirm: (message: string, forceOverrideDrift: boolean) => void
}

export function PublishModal(props: PublishModalProps): ReactNode {
  const {
    validation,
    validating,
    publishing,
    driftDetected,
    driftKind,
    losslessReady = false,
    conflictError = false,
    refreshingConflict = false,
    error,
  } = props
  const defaultMsg =
    validation?.changes[0] !== undefined
      ? validation.changes[0].replace(/^[+~-]\s*/, '')
      : losslessReady
        ? '无损纳管 Headscale 现网策略 (v1)'
        : '更新域内网络策略'
  const [message, setMessage] = useState(defaultMsg)
  const [overrideDrift, setOverrideDrift] = useState(false)

  useEffect(() => {
    setOverrideDrift(false)
  }, [driftDetected, losslessReady, driftKind])

  const diffLines =
    validation !== null
      ? buildLineDiff(validation.previousCompiledPolicy, validation.compiledPolicy)
      : []

  const requireOverrideCheckbox = driftDetected && !losslessReady

  const canConfirm =
    !validating &&
    !publishing &&
    !refreshingConflict &&
    validation !== null &&
    validation.valid &&
    (!requireOverrideCheckbox || overrideDrift)

  return (
    <Modal label="预检并发布网络策略" className="npv-publish-dlg" onClose={props.onClose}>
      <div className="dh">
        <h2>预检并发布网络策略</h2>
        <button type="button" className="ib" onClick={props.onClose} aria-label="关闭">
          <Icon name="x" />
        </button>
      </div>
      <div className="db">
        {validating ? (
          <div className="note info" role="status">
            <span className="spin" aria-hidden="true" />
            <div>正在执行静态基线校验与 Headscale policy/check 运行时预检…</div>
          </div>
        ) : null}

        {error !== null ? (
          <div className="note err" role="alert" style={{ marginBottom: 12 }}>
            <Icon name="warn" />
            <div style={{ flex: 1 }}>
              <div>{error}</div>
              {conflictError && props.onRefreshConflict !== undefined ? (
                <div style={{ marginTop: 8 }}>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={refreshingConflict || publishing}
                    onClick={props.onRefreshConflict}
                  >
                    <Icon name="refresh" />
                    {refreshingConflict ? '正在刷新现网状态…' : '刷新现网状态并重新核对'}
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {validation !== null ? (
          <>
            <div className="npv-card">
              <div className="npv-card-h">
                <h3>安全门禁检查</h3>
                <span className="spacer" />
                <span className={`npv-badge ${validation.valid ? 'ok' : 'err'}`}>
                  {validation.valid ? '全部通过' : '存在拦截项'}
                </span>
              </div>
              <div className="npv-card-b" style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                {validation.gates.map(gate => (
                  <div key={gate.id} style={{ fontSize: 12.5 }}>
                    <span
                      style={{
                        color: gate.ok ? 'var(--ok)' : 'var(--err)',
                        fontWeight: 700,
                        marginRight: 6,
                      }}
                    >
                      {gate.ok ? '✓' : '✕'}
                    </span>
                    <b>{gate.title}</b>：{gate.detail}
                  </div>
                ))}
              </div>
            </div>

            {validation.warnings.length > 0 ? (
              <div className="note warn" style={{ marginBottom: 12 }}>
                <Icon name="warn" />
                <div>
                  {validation.warnings.map((w, i) => (
                    <div key={i}>{w}</div>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="npv-card">
              <div className="npv-card-h">
                <h3>本次变更摘要</h3>
                <span className="spacer" />
                <span className="small muted">{validation.changes.length} 项</span>
              </div>
              <div className="npv-card-b" style={{ fontSize: 12.5 }}>
                {validation.changes.length === 0 ? (
                  <span className="muted">无结构化模型差异（仅重新编译下发与收敛基线）</span>
                ) : (
                  validation.changes.map((c, idx) => (
                    <div key={idx} style={{ padding: '2px 0' }}>
                      {c}
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="npv-card">
              <div className="npv-card-h">
                <h3>编译产物 Diff（下发至 Headscale）</h3>
                <span className="spacer" />
                <span className="small muted mono">policy.json</span>
              </div>
              <div className="npv-diff">
                {diffLines.length === 0 ? (
                  <div className="npv-diff-line ctx">
                    （仅节点标签或路由审批变化，ACL 规则文本无差异）
                  </div>
                ) : (
                  diffLines.map((line, idx) => (
                    <div key={idx} className={`npv-diff-line ${line.kind}`}>
                      {line.text}
                    </div>
                  ))
                )}
              </div>
            </div>

            {driftDetected && losslessReady ? (
              <div className="note info" role="status" style={{ marginBottom: 12 }}>
                <Icon name="info" />
                <div>
                  <b>已就绪 · 无损首次纳管</b>：当前草稿已完整覆盖 Headscale
                  现网全部未纳管规则与标签，可直接纳管并发布为 <b>v1</b>，无需勾选强制覆盖。
                </div>
              </div>
            ) : null}

            {requireOverrideCheckbox ? (
              <div className="note err" style={{ marginBottom: 12 }}>
                <Icon name="warn" />
                <div>
                  <div>
                    {driftKind === 'unparseable_live_policy'
                      ? 'Headscale 现网策略无法解析为标准 JSON（Fail-Closed 保护）。勾选下方确认以当前编译产物强制覆盖线上：'
                      : driftKind === 'unmanaged_live_policy'
                        ? '当前草稿尚未完整覆盖 Headscale 现网未纳管规则。建议先返回一键导入，或勾选下方确认以当前编译产物覆盖线上：'
                        : '检测到 Headscale 实际策略存在外部漂移。勾选下方确认以 Starhive 策略覆盖线上：'}
                  </div>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginTop: 6 }}>
                    <input
                      type="checkbox"
                      checked={overrideDrift}
                      onChange={e => setOverrideDrift(e.target.checked)}
                    />
                    我已确认差异，以当前编译产物覆盖 Headscale 策略
                  </label>
                </div>
              </div>
            ) : null}

            <div className="npv-field">
              <label htmlFor="npv-publish-msg">发布说明（记入审计历史）</label>
              <input
                id="npv-publish-msg"
                type="text"
                value={message}
                placeholder="简要说明本次策略变更原因"
                onChange={e => setMessage(e.target.value)}
              />
            </div>
          </>
        ) : null}
      </div>
      <div className="df">
        <span className="small muted" style={{ marginRight: 'auto' }}>
          发布后立即热下发至所有在线节点，无需重启服务
        </span>
        <button type="button" className="btn" onClick={props.onClose} disabled={publishing}>
          取消
        </button>
        <button
          type="button"
          className="btn pri"
          disabled={!canConfirm}
          onClick={() =>
            props.onConfirm(message.trim() || defaultMsg, requireOverrideCheckbox ? overrideDrift : false)
          }
        >
          {publishing
            ? '发布中…'
            : driftDetected && losslessReady
              ? '无损纳管并发布 v1'
              : '确认发布到 Headscale'}
        </button>
      </div>
    </Modal>
  )
}
