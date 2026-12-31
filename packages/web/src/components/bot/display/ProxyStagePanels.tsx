import type { WebProxyHealthResponse, WebProxyPublicTarget } from '@starhive/protocol'
import type { FormEvent, ReactNode, RefObject } from 'react'

import styles from './BotProxyEmbedView.module.css'
import { ALL_GROUPS_VALUE, type EffectiveQueryAuthConfig } from './proxyEmbedHelpers'

export type ProxyViewMode = 'embed' | 'overview'

export interface ProxyEmbedToolbarProps {
  viewMode: ProxyViewMode
  groups: readonly string[]
  selectedGroup: string
  filteredTargets: readonly WebProxyPublicTarget[]
  activeTarget: WebProxyPublicTarget | null
  activeHealth: WebProxyHealthResponse | null
  activeQueryAuth: EffectiveQueryAuthConfig | null
  dotClass: string
  healthLabel: string
  canOpenProxy: boolean
  canWrite: boolean
  onSelectViewMode: (mode: ProxyViewMode) => void
  onSelectGroup: (group: string) => void
  onSelectTargetId: (id: string) => void
  onRefresh: () => void
  onOpenAuthModal: () => void
  onOpenInNewTab: () => void
  onOpenManager: () => void
}

/** 顶部控制条：视图切换、分组筛选、目标实例下拉、探活状态、刷新、通用授权、新标签页与服务管理入口。 */
export function ProxyEmbedToolbar(props: ProxyEmbedToolbarProps): ReactNode {
  const {
    viewMode,
    groups,
    selectedGroup,
    filteredTargets,
    activeTarget,
    activeHealth,
    activeQueryAuth,
    dotClass,
    healthLabel,
    canOpenProxy,
    canWrite,
    onSelectViewMode,
    onSelectGroup,
    onSelectTargetId,
    onRefresh,
    onOpenAuthModal,
    onOpenInNewTab,
    onOpenManager,
  } = props
  const isAutoAuth = activeTarget?.autoAuth === true

  return (
    <div
      className={styles.toolbar}
      data-testid="proxy-embed-toolbar"
      data-starhive-no-swipe="true"
      data-swipe-ignore="true"
    >
      <div className={styles.toolbarLeft} data-testid="proxy-embed-toolbar-left">
        <div className={styles.modeSwitch} role="group" aria-label="视图切换">
          <button
            type="button"
            className={`${styles.modeSwitchBtn}${viewMode === 'embed' ? ` ${styles.modeSwitchBtnActive}` : ''}`}
            data-testid="proxy-embed-mode-embed"
            onClick={() => onSelectViewMode('embed')}
          >
            内嵌视图
          </button>
          <button
            type="button"
            className={`${styles.modeSwitchBtn}${viewMode === 'overview' ? ` ${styles.modeSwitchBtnActive}` : ''}`}
            data-testid="proxy-embed-mode-overview"
            onClick={() => onSelectViewMode('overview')}
          >
            服务总览
          </button>
        </div>

        {groups.length > 0 ? (
          <select
            className={`${styles.select} ${styles.groupSelect}`}
            aria-label="选择服务分组"
            data-testid="proxy-embed-group-select"
            value={selectedGroup}
            onChange={e => onSelectGroup(e.target.value)}
          >
            <option value={ALL_GROUPS_VALUE}>全部分组</option>
            {groups.map(group => (
              <option key={group} value={group}>
                {group}
              </option>
            ))}
          </select>
        ) : null}

        <select
          className={styles.select}
          aria-label="选择反代实例"
          data-testid="proxy-embed-target-select"
          value={activeTarget?.id ?? ''}
          disabled={filteredTargets.length === 0}
          onChange={e => onSelectTargetId(e.target.value)}
        >
          {filteredTargets.length === 0 ? (
            <option value="">无可用白名单实例</option>
          ) : (
            filteredTargets.map(t => (
              <option key={t.id} value={t.id}>
                {t.icon ? `${t.icon} ` : ''}
                {t.label}
              </option>
            ))
          )}
        </select>

        {activeTarget !== null && viewMode === 'embed' ? (
          <span className={styles.healthBadge} data-testid="proxy-embed-health-badge">
            <span className={dotClass} aria-hidden="true" />
            <span>{healthLabel}</span>
          </span>
        ) : null}
      </div>

      <div className={styles.toolbarRight} data-testid="proxy-embed-toolbar-right">
        <button
          type="button"
          className={styles.actionBtn}
          data-testid="proxy-embed-refresh-btn"
          onClick={onRefresh}
        >
          刷新
        </button>
        {activeTarget !== null && activeQueryAuth !== null ? (
          <button
            type="button"
            className={`${styles.actionBtn} ${
              activeHealth?.authRequired === true
                ? styles.actionBtnAuthAttention
                : isAutoAuth
                  ? ''
                  : styles.actionBtnPrimary
            }`.trim()}
            data-testid="proxy-embed-token-btn"
            data-auth-required={activeHealth?.authRequired === true ? 'true' : undefined}
            data-auto-auth={isAutoAuth ? 'true' : undefined}
            disabled={!canOpenProxy}
            onClick={onOpenAuthModal}
          >
            {activeHealth?.authRequired === true
              ? activeQueryAuth.isDshDefault
                ? '需 Token 授权'
                : `需${activeQueryAuth.label}`
              : activeQueryAuth.label}
          </button>
        ) : null}
        <button
          type="button"
          className={styles.actionBtn}
          data-testid="proxy-embed-open-tab-btn"
          disabled={activeTarget === null || (!canOpenProxy && activeTarget.directUrl === undefined)}
          onClick={onOpenInNewTab}
        >
          新标签页打开
        </button>
        {canWrite ? (
          <button
            type="button"
            className={styles.actionBtn}
            data-testid="proxy-embed-manage-btn"
            onClick={onOpenManager}
          >
            管理服务
          </button>
        ) : null}
      </div>
    </div>
  )
}

export interface ProxyExternalOnlyCardProps {
  target: WebProxyPublicTarget
  dotClass: string
  healthLabel: string
  canOpenProxy: boolean
  onProbeHealth: () => void
  onOpenDirect: () => void
  onOpenProxy: () => void
}

/** `embedMode === 'external-only'` 兜底展示卡片：展示元信息、在线探活与一键外跳，绝不渲染白屏 iframe。 */
export function ProxyExternalOnlyCard(props: ProxyExternalOnlyCardProps): ReactNode {
  const { target, dotClass, healthLabel, canOpenProxy, onProbeHealth, onOpenDirect, onOpenProxy } = props
  return (
    <div
      className={`${styles.stateCard} ${styles.externalCard}`}
      data-testid="proxy-embed-external-only"
    >
      <div className={styles.externalHeader}>
        <div className={styles.stateTitle}>
          {target.icon ? `${target.icon} ` : '🌐 '}
          {target.label}
        </div>
        <div className={styles.serviceBadges}>
          {target.group !== undefined ? <span className={styles.miniTag}>{target.group}</span> : null}
          <span className={`${styles.miniTag} ${styles.miniTagExternal}`}>仅外跳</span>
        </div>
      </div>
      {target.description !== undefined ? (
        <div className={styles.stateDesc}>{target.description}</div>
      ) : null}
      <div className={styles.stateDesc}>
        该服务配置为 <code>external-only</code>（仅外跳打开），避免对根路径写死静态资源的 SPA 渲染白屏 iframe。
      </div>
      <div className={styles.externalMetaRow}>
        <span className={styles.healthBadge}>
          <span className={dotClass} aria-hidden="true" />
          <span>{healthLabel}</span>
        </span>
        <button type="button" className={styles.actionBtn} onClick={onProbeHealth}>
          重新探活
        </button>
      </div>
      <div className={styles.externalUrlPreview}>{target.directUrl ?? target.mountPath}</div>
      <div className={styles.stateActions}>
        {target.directUrl !== undefined ? (
          <>
            <button
              type="button"
              className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
              data-testid="proxy-embed-external-open-direct"
              onClick={onOpenDirect}
            >
              新窗口打开直连地址
            </button>
            <button
              type="button"
              className={styles.actionBtn}
              data-testid="proxy-embed-external-open-proxy"
              disabled={!canOpenProxy || target.resolved === false}
              onClick={onOpenProxy}
            >
              通过反代路径打开
            </button>
          </>
        ) : (
          <button
            type="button"
            className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
            data-testid="proxy-embed-external-open-proxy"
            disabled={!canOpenProxy || target.resolved === false}
            onClick={onOpenProxy}
          >
            新窗口打开服务
          </button>
        )}
      </div>
    </div>
  )
}

export interface ProxyQueryAuthModalProps {
  target: WebProxyPublicTarget
  config: EffectiveQueryAuthConfig
  value: string
  inputRef: RefObject<HTMLInputElement>
  onChange: (value: string) => void
  onSubmit: (e: FormEvent) => void
  onCancel: () => void
}

/** 通用一次性 Query 参数授权弹窗（支持 `?k=` / `?token=` 等，提交后立即清空内存态，绝不落盘）。 */
export function ProxyQueryAuthModal(props: ProxyQueryAuthModalProps): ReactNode {
  const { target, config, value, inputRef, onChange, onSubmit, onCancel } = props
  return (
    <div
      className={styles.modalBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={config.label}
      data-testid="proxy-embed-token-modal"
    >
      <form className={styles.modalCard} onSubmit={onSubmit}>
        <div className={styles.modalTitle}>
          为「{target.label}」输入{config.isDshDefault ? ' Launch Token' : ` ${config.label}`}
        </div>
        <div className={styles.modalHint}>
          {target.autoAuth === true
            ? `服务端已启用自动免密授权；若自动签发未生效，可在此粘贴参数（?${config.param}=）兜底授权，提交后立即清空，绝不落盘。`
            : `凭据仅用于本次以 ?${config.param}= 方式向目标服务完成一次性授权，提交后立即清空内存态，绝不落盘。`}
        </div>
        <input
          ref={inputRef}
          type="password"
          autoComplete="off"
          className={styles.tokenInput}
          placeholder={config.placeholder}
          data-testid="proxy-embed-token-input"
          value={value}
          onChange={e => onChange(e.target.value)}
        />
        <div className={styles.modalActions}>
          <button type="button" className={styles.actionBtn} onClick={onCancel}>
            取消
          </button>
          <button
            type="submit"
            className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
            data-testid="proxy-embed-token-submit"
            disabled={value.trim() === ''}
          >
            授权并加载
          </button>
        </div>
      </form>
    </div>
  )
}
