import type { DeviceSummary, WebProxyConfigTarget, WebProxyHealthResponse } from '@starhive/protocol'
import type { ReactNode } from 'react'

import styles from './ProxyTargetManagerModal.module.css'
import type { ProxyTargetFormDraft } from './proxyEmbedHelpers'

export interface ProxyTargetFormProps {
  mode: 'edit' | 'create'
  draft: ProxyTargetFormDraft
  selectedTarget: WebProxyConfigTarget | null
  isLocalReadOnly: boolean
  devices: readonly DeviceSummary[]
  existingGroups: readonly string[]
  formError: string | null
  statusMessage: string | null
  probeResult: WebProxyHealthResponse | null
  confirmDeleteId: string | null
  deleting: boolean
  onUpdateDraft: <K extends keyof ProxyTargetFormDraft>(key: K, value: ProxyTargetFormDraft[K]) => void
  onCancelDelete: () => void
  onConfirmDelete: () => void
}

/** 集群服务管理弹窗右侧表单区：涵盖寻址方式切换、展示/鉴权策略、只读本机提示、测活与删除确认。 */
export function ProxyTargetForm(props: ProxyTargetFormProps): ReactNode {
  const {
    mode,
    draft,
    selectedTarget,
    isLocalReadOnly,
    devices,
    existingGroups,
    formError,
    statusMessage,
    probeResult,
    confirmDeleteId,
    deleting,
    onUpdateDraft,
    onCancelDelete,
    onConfirmDelete,
  } = props

  const knownDeviceIds = new Set(devices.map(d => d.deviceId))
  const hasCustomDeviceId = draft.deviceId.trim().length > 0 && !knownDeviceIds.has(draft.deviceId.trim())

  return (
    <div className={styles.editorPane} data-testid="proxy-manager-form">
      {isLocalReadOnly ? (
        <div
          className={styles.readonlyNotice}
          role="note"
          data-testid="proxy-manager-local-readonly-notice"
        >
          该条目由本机 <code>node-config.json</code> 的 <code>web.proxyTargets</code> 覆写定义，优先级高于集群同步注册表，此处仅只读展示。如需修改或删除，请直接编辑本机配置文件。
        </div>
      ) : null}

      {selectedTarget !== null ? (
        <div className={styles.resolvedBox}>
          <span>当前解析端点：</span>
          {selectedTarget.resolvedTargetUrl !== undefined ? (
            <code className={styles.resolvedCode}>{selectedTarget.resolvedTargetUrl}</code>
          ) : (
            <span style={{ color: 'var(--danger, #ef4444)' }}>
              未解析（{selectedTarget.unresolvedReason ?? '目标设备离线或缺少 Tailnet IP'}）
            </span>
          )}
        </div>
      ) : null}

      <div className={styles.grid2}>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>服务 ID *</span>
          <input
            type="text"
            className={`${styles.input} ${styles.inputMono}`}
            placeholder="例如 magpie-main"
            data-testid="proxy-form-id"
            disabled={mode === 'edit' || isLocalReadOnly}
            value={draft.id}
            onChange={e => onUpdateDraft('id', e.target.value)}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>显示名称 *</span>
          <input
            type="text"
            className={styles.input}
            placeholder="例如 Magpie 监控"
            data-testid="proxy-form-label"
            disabled={isLocalReadOnly}
            value={draft.label}
            onChange={e => onUpdateDraft('label', e.target.value)}
          />
        </label>
      </div>

      <div className={styles.grid2}>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>服务类型</span>
          <select
            className={styles.select}
            data-testid="proxy-form-kind"
            disabled={isLocalReadOnly}
            value={draft.kind}
            onChange={e => onUpdateDraft('kind', e.target.value === 'dsh' ? 'dsh' : 'generic')}
          >
            <option value="generic">generic（通用内网 Web 服务）</option>
            <option value="dsh">dsh（DSH 实例，默认自动免密）</option>
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>分组</span>
          <input
            type="text"
            list="proxy-group-suggestions"
            className={styles.input}
            placeholder="例如 运维 / 监控 / 开发"
            data-testid="proxy-form-group"
            disabled={isLocalReadOnly}
            value={draft.group}
            onChange={e => onUpdateDraft('group', e.target.value)}
          />
          <datalist id="proxy-group-suggestions">
            {existingGroups.map(g => (
              <option key={g} value={g} />
            ))}
          </datalist>
        </label>
      </div>

      <div className={styles.grid3}>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>图标</span>
          <input
            type="text"
            className={styles.input}
            placeholder="🌐"
            maxLength={8}
            data-testid="proxy-form-icon"
            disabled={isLocalReadOnly}
            value={draft.icon}
            onChange={e => onUpdateDraft('icon', e.target.value)}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>排序</span>
          <input
            type="number"
            className={styles.input}
            data-testid="proxy-form-order"
            disabled={isLocalReadOnly}
            value={draft.order}
            onChange={e => onUpdateDraft('order', e.target.value)}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>简要说明</span>
          <input
            type="text"
            className={styles.input}
            placeholder="选填，展示在总览卡片与外跳页"
            maxLength={160}
            data-testid="proxy-form-description"
            disabled={isLocalReadOnly}
            value={draft.description}
            onChange={e => onUpdateDraft('description', e.target.value)}
          />
        </label>
      </div>

      <div className={styles.sectionBox}>
        <div className={styles.sectionHeader}>
          <span className={styles.sectionTitle}>上游寻址方式</span>
          <div className={styles.modeToggle} role="group" aria-label="寻址方式">
            <button
              type="button"
              className={`${styles.modeBtn}${draft.addressMode === 'device' ? ` ${styles.modeBtnActive}` : ''}`}
              data-testid="proxy-form-address-mode-device"
              disabled={isLocalReadOnly}
              onClick={() => onUpdateDraft('addressMode', 'device')}
            >
              集群设备动态绑定
            </button>
            <button
              type="button"
              className={`${styles.modeBtn}${draft.addressMode === 'url' ? ` ${styles.modeBtnActive}` : ''}`}
              data-testid="proxy-form-address-mode-url"
              disabled={isLocalReadOnly}
              onClick={() => onUpdateDraft('addressMode', 'url')}
            >
              私网 URL
            </button>
          </div>
        </div>

        {draft.addressMode === 'device' ? (
          <>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>目标设备 *</span>
              {devices.length > 0 ? (
                <select
                  className={styles.select}
                  data-testid="proxy-form-device-id"
                  disabled={isLocalReadOnly}
                  value={draft.deviceId}
                  onChange={e => onUpdateDraft('deviceId', e.target.value)}
                >
                  <option value="">请选择集群设备…</option>
                  {hasCustomDeviceId ? (
                    <option value={draft.deviceId}>{draft.deviceId}（未在当前设备列表）</option>
                  ) : null}
                  {devices.map(dev => (
                    <option key={dev.deviceId} value={dev.deviceId}>
                      {dev.hostname} ({dev.deviceId}) · {dev.tailnet?.ip ?? '无 Tailnet IP'} ·{' '}
                      {dev.status === 'online' ? '在线' : '离线'}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  className={`${styles.input} ${styles.inputMono}`}
                  placeholder="输入目标 deviceId"
                  data-testid="proxy-form-device-id"
                  disabled={isLocalReadOnly}
                  value={draft.deviceId}
                  onChange={e => onUpdateDraft('deviceId', e.target.value)}
                />
              )}
            </label>
            <div className={styles.grid3}>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>协议</span>
                <select
                  className={styles.select}
                  data-testid="proxy-form-device-protocol"
                  disabled={isLocalReadOnly}
                  value={draft.deviceProtocol}
                  onChange={e =>
                    onUpdateDraft('deviceProtocol', e.target.value === 'https' ? 'https' : 'http')
                  }
                >
                  <option value="http">http</option>
                  <option value="https">https</option>
                </select>
              </label>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>端口 *</span>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  className={styles.input}
                  data-testid="proxy-form-device-port"
                  disabled={isLocalReadOnly}
                  value={draft.devicePort}
                  onChange={e => onUpdateDraft('devicePort', e.target.value)}
                />
              </label>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>基础路径 basePath</span>
                <input
                  type="text"
                  className={`${styles.input} ${styles.inputMono}`}
                  placeholder="/"
                  data-testid="proxy-form-device-basepath"
                  disabled={isLocalReadOnly}
                  value={draft.deviceBasePath}
                  onChange={e => onUpdateDraft('deviceBasePath', e.target.value)}
                />
              </label>
            </div>
            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                data-testid="proxy-form-device-loopback"
                disabled={isLocalReadOnly}
                checked={draft.devicePreferLoopback}
                onChange={e => onUpdateDraft('devicePreferLoopback', e.target.checked)}
              />
              <span>目标即本机节点时优先回环（127.0.0.1）访问</span>
            </label>
          </>
        ) : (
          <label className={styles.field}>
            <span className={styles.fieldLabel}>私网目标 URL *</span>
            <input
              type="text"
              className={`${styles.input} ${styles.inputMono}`}
              placeholder="例如 http://127.0.0.1:8080 或 http://100.64.0.5:3000"
              data-testid="proxy-form-target-url"
              disabled={isLocalReadOnly}
              value={draft.targetUrl}
              onChange={e => onUpdateDraft('targetUrl', e.target.value)}
            />
            <span className={styles.fieldHint}>
              仅允许 localhost / 回环 / RFC1918 私网 / Tailscale 100.64.0.0/10 / IPv6 ULA 地址
            </span>
          </label>
        )}
      </div>

      <div className={styles.sectionBox}>
        <div className={styles.sectionTitle}>展示与鉴权策略</div>
        <div className={styles.grid2}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>嵌入模式 embedMode</span>
            <select
              className={styles.select}
              data-testid="proxy-form-embed-mode"
              disabled={isLocalReadOnly}
              value={draft.embedMode}
              onChange={e =>
                onUpdateDraft(
                  'embedMode',
                  e.target.value === 'external-only' ? 'external-only' : 'iframe',
                )
              }
            >
              <option value="iframe">iframe（同源内嵌）</option>
              <option value="external-only">external-only（仅外跳打开）</option>
            </select>
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>探活路径 healthPath</span>
            <input
              type="text"
              className={`${styles.input} ${styles.inputMono}`}
              placeholder="/"
              data-testid="proxy-form-health-path"
              disabled={isLocalReadOnly}
              value={draft.healthPath}
              onChange={e => onUpdateDraft('healthPath', e.target.value)}
            />
          </label>
        </div>

        <label className={styles.field}>
          <span className={styles.fieldLabel}>直连外跳 URL（directUrl，选填）</span>
          <input
            type="text"
            className={`${styles.input} ${styles.inputMono}`}
            placeholder="external-only 模式一键新窗口打开的目标地址（仅限内网/Tailnet URL）"
            data-testid="proxy-form-direct-url"
            disabled={isLocalReadOnly}
            value={draft.directUrl}
            onChange={e => onUpdateDraft('directUrl', e.target.value)}
          />
        </label>

        <label className={styles.checkboxRow}>
          <input
            type="checkbox"
            data-testid="proxy-form-allow-auth-header"
            disabled={isLocalReadOnly}
            checked={draft.allowUpstreamAuthorization}
            onChange={e => onUpdateDraft('allowUpstreamAuthorization', e.target.checked)}
          />
          <span>透传上游 Authorization 请求头（适配 Bearer / Basic 鉴权接口）</span>
        </label>

        <label className={styles.checkboxRow}>
          <input
            type="checkbox"
            data-testid="proxy-form-query-auth-enabled"
            disabled={isLocalReadOnly}
            checked={draft.queryAuthEnabled}
            onChange={e => onUpdateDraft('queryAuthEnabled', e.target.checked)}
          />
          <span>启用一次性 Query 参数授权弹窗（如 Magpie ?k= 或 DSH ?token=，绝不落盘）</span>
        </label>

        {draft.queryAuthEnabled ? (
          <div className={styles.grid3}>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>参数名 *</span>
              <input
                type="text"
                className={`${styles.input} ${styles.inputMono}`}
                placeholder="k"
                data-testid="proxy-form-query-auth-param"
                disabled={isLocalReadOnly}
                value={draft.queryAuthParam}
                onChange={e => onUpdateDraft('queryAuthParam', e.target.value)}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>按钮文案</span>
              <input
                type="text"
                className={styles.input}
                placeholder="密钥授权"
                data-testid="proxy-form-query-auth-label"
                disabled={isLocalReadOnly}
                value={draft.queryAuthLabel}
                onChange={e => onUpdateDraft('queryAuthLabel', e.target.value)}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>输入提示</span>
              <input
                type="text"
                className={styles.input}
                placeholder="输入一次性访问密钥"
                data-testid="proxy-form-query-auth-placeholder"
                disabled={isLocalReadOnly}
                value={draft.queryAuthPlaceholder}
                onChange={e => onUpdateDraft('queryAuthPlaceholder', e.target.value)}
              />
            </label>
          </div>
        ) : null}
      </div>

      {formError !== null ? (
        <div className={styles.errorBox} role="alert" data-testid="proxy-form-error">
          {formError}
        </div>
      ) : null}

      {statusMessage !== null ? (
        <div className={styles.resolvedBox} data-testid="proxy-form-status">
          {statusMessage}
        </div>
      ) : null}

      {probeResult !== null ? (
        <div
          className={`${styles.probeBox} ${
            !probeResult.online
              ? styles.probeOffline
              : probeResult.authRequired === true
                ? styles.probeAuth
                : styles.probeOnline
          }`}
          data-testid="proxy-form-probe-result"
        >
          <span>
            测活结果（{probeResult.id}）：
            {!probeResult.online
              ? `离线${probeResult.error !== undefined ? `（${probeResult.error}）` : ''}`
              : probeResult.authRequired === true
                ? `在线但需授权（HTTP ${probeResult.statusCode ?? 401} · ${probeResult.latencyMs}ms）`
                : `在线可达（HTTP ${probeResult.statusCode ?? 200} · ${probeResult.latencyMs}ms）`}
          </span>
        </div>
      ) : null}

      {confirmDeleteId !== null ? (
        <div className={styles.deleteConfirmBox} data-testid="proxy-form-delete-confirm">
          <span>确认从集群注册表中删除「{confirmDeleteId}」？此操作会同步到全部入域节点。</span>
          <div className={styles.footerGroup}>
            <button type="button" className="btn" disabled={deleting} onClick={onCancelDelete}>
              取消
            </button>
            <button
              type="button"
              className={`btn ${styles.dangerBtn}`}
              data-testid="proxy-form-delete-confirm-btn"
              disabled={deleting}
              onClick={onConfirmDelete}
            >
              {deleting ? '删除中…' : '确认删除'}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
