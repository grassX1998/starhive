import type { WebProxyHealthResponse, WebProxyPublicTarget } from '@starhive/protocol'
import type { ReactNode } from 'react'

import styles from './BotProxyEmbedView.module.css'
import {
  ALL_GROUPS_VALUE,
  describeTargetHealth,
  groupProxyTargets,
  resolveEffectiveQueryAuth,
} from './proxyEmbedHelpers'

export interface ProxyOverviewGridProps {
  targets: readonly WebProxyPublicTarget[]
  groups: readonly string[]
  selectedGroup: string
  onSelectGroup: (group: string) => void
  activeTargetId: string | null
  healthMap: Readonly<Record<string, WebProxyHealthResponse>>
  batchCheckedAt: string | null
  probingAll: boolean
  canOpenProxy: boolean
  canWrite: boolean
  onRefreshAllHealth: () => void
  onSelectTarget: (target: WebProxyPublicTarget) => void
  onOpenExternal: (target: WebProxyPublicTarget) => void
  onRequestAuth: (target: WebProxyPublicTarget) => void
  onOpenManager?: () => void
}

/**
 * 集群反代「服务总览」视图：
 * - 顶部展示批量在线状态统计、最近探活时间与一键重探按钮；
 * - 按 `group` 分组展示服务卡片墙，支持直接切入内嵌页、外跳打开与需授权快捷入口。
 */
export function ProxyOverviewGrid(props: ProxyOverviewGridProps): ReactNode {
  const {
    targets,
    groups,
    selectedGroup,
    onSelectGroup,
    activeTargetId,
    healthMap,
    batchCheckedAt,
    probingAll,
    canOpenProxy,
    canWrite,
    onRefreshAllHealth,
    onSelectTarget,
    onOpenExternal,
    onRequestAuth,
    onOpenManager,
  } = props

  let onlineCount = 0
  let authCount = 0
  let offlineCount = 0
  for (const target of targets) {
    const h = healthMap[target.id] ?? null
    if (target.resolved === false || (h !== null && !h.online)) {
      offlineCount += 1
    } else if (h !== null && h.online) {
      if (h.authRequired === true) authCount += 1
      else onlineCount += 1
    }
  }

  const grouped = groupProxyTargets(targets)

  return (
    <div className={styles.overviewWrap} data-testid="proxy-embed-overview">
      <div
        className={styles.overviewHeader}
        data-starhive-no-swipe="true"
        data-swipe-ignore="true"
      >
        <div className={styles.overviewStats} data-testid="proxy-overview-stats">
          <span className={styles.statChip}>共 {targets.length} 项</span>
          <span className={`${styles.statChip} ${styles.statChipOnline}`}>
            <span className={`${styles.dot} ${styles.dotOnline}`} aria-hidden="true" />
            在线 {onlineCount}
          </span>
          {authCount > 0 ? (
            <span className={`${styles.statChip} ${styles.statChipAuth}`}>
              <span className={`${styles.dot} ${styles.dotAuth}`} aria-hidden="true" />
              需授权 {authCount}
            </span>
          ) : null}
          {offlineCount > 0 ? (
            <span className={`${styles.statChip} ${styles.statChipOffline}`}>
              <span className={`${styles.dot} ${styles.dotOffline}`} aria-hidden="true" />
              异常/离线 {offlineCount}
            </span>
          ) : null}
          {batchCheckedAt !== null ? (
            <span className={styles.statTime}>
              上次检测 {new Date(batchCheckedAt).toLocaleTimeString()}
            </span>
          ) : null}
        </div>
        <div className={styles.overviewHeaderActions}>
          <button
            type="button"
            className={styles.actionBtn}
            data-testid="proxy-overview-probe-all-btn"
            disabled={probingAll}
            onClick={onRefreshAllHealth}
          >
            {probingAll ? '检测中…' : '批量探活'}
          </button>
          {canWrite && onOpenManager !== undefined ? (
            <button
              type="button"
              className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
              data-testid="proxy-overview-manage-btn"
              onClick={onOpenManager}
            >
              管理服务
            </button>
          ) : null}
        </div>
      </div>

      {groups.length > 0 ? (
        <div
          className={styles.groupPills}
          role="tablist"
          aria-label="服务分组筛选"
          data-testid="proxy-overview-group-pills"
          data-starhive-no-swipe="true"
          data-swipe-ignore="true"
        >
          <button
            type="button"
            role="tab"
            aria-selected={selectedGroup === ALL_GROUPS_VALUE}
            className={`${styles.groupPill}${selectedGroup === ALL_GROUPS_VALUE ? ` ${styles.groupPillActive}` : ''}`}
            data-testid="proxy-overview-group-all"
            onClick={() => onSelectGroup(ALL_GROUPS_VALUE)}
          >
            全部
          </button>
          {groups.map(group => {
            const active = selectedGroup === group
            return (
              <button
                key={group}
                type="button"
                role="tab"
                aria-selected={active}
                className={`${styles.groupPill}${active ? ` ${styles.groupPillActive}` : ''}`}
                data-testid={`proxy-overview-group-${group}`}
                onClick={() => onSelectGroup(group)}
              >
                {group}
              </button>
            )
          })}
        </div>
      ) : null}

      <div className={styles.overviewBody} data-testid="proxy-embed-overview-grid">
        {grouped.map(section => (
          <section
            key={section.group}
            className={styles.groupSection}
            data-testid={`proxy-overview-section-${section.group}`}
          >
            <div className={styles.groupHeading}>
              <span>{section.group}</span>
              <span className={styles.groupCount}>{section.targets.length}</span>
            </div>
            <div className={styles.cardGrid}>
              {section.targets.map(target => {
                const health = healthMap[target.id] ?? null
                const status = describeTargetHealth(target, health, probingAll)
                const authCfg = resolveEffectiveQueryAuth(target)
                const isActive = target.id === activeTargetId
                const isExternalOnly = target.embedMode === 'external-only'
                const dotCls =
                  status.tone === 'online'
                    ? `${styles.dot} ${styles.dotOnline}`
                    : status.tone === 'auth'
                      ? `${styles.dot} ${styles.dotAuth}`
                      : status.tone === 'offline'
                        ? `${styles.dot} ${styles.dotOffline}`
                        : styles.dot

                return (
                  <div
                    key={target.id}
                    className={`${styles.serviceCard}${isActive ? ` ${styles.serviceCardActive}` : ''}`}
                    data-testid={`proxy-overview-card-${target.id}`}
                  >
                    <div className={styles.serviceCardTop}>
                      <div className={styles.serviceCardTitleRow}>
                        <span className={styles.serviceIcon} aria-hidden="true">
                          {target.icon ?? (target.kind === 'dsh' ? '🖥️' : '🌐')}
                        </span>
                        <div className={styles.serviceCardNameWrap}>
                          <div className={styles.serviceCardName}>{target.label}</div>
                          <div className={styles.serviceCardId}>{target.id}</div>
                        </div>
                      </div>
                      <div className={styles.serviceBadges}>
                        {target.source === 'local' ? (
                          <span className={`${styles.miniTag} ${styles.miniTagLocal}`}>本机覆写</span>
                        ) : target.source === 'cluster' ? (
                          <span className={styles.miniTag}>集群</span>
                        ) : null}
                        {isExternalOnly ? (
                          <span className={`${styles.miniTag} ${styles.miniTagExternal}`}>仅外跳</span>
                        ) : null}
                      </div>
                    </div>

                    {target.description !== undefined ? (
                      <div className={styles.serviceCardDesc}>{target.description}</div>
                    ) : null}

                    <div className={styles.serviceCardMeta}>
                      <span
                        className={styles.serviceHealthText}
                        data-testid={`proxy-overview-card-health-${target.id}`}
                      >
                        <span className={dotCls} aria-hidden="true" />
                        <span>{status.label}</span>
                      </span>
                    </div>

                    <div className={styles.serviceCardActions}>
                      <button
                        type="button"
                        className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
                        data-testid={`proxy-overview-open-${target.id}`}
                        onClick={() => onSelectTarget(target)}
                      >
                        {isExternalOnly ? '查看详情' : '打开视图'}
                      </button>
                      {authCfg !== null && health?.authRequired === true ? (
                        <button
                          type="button"
                          className={`${styles.actionBtn} ${styles.actionBtnAuthAttention}`}
                          data-testid={`proxy-overview-auth-${target.id}`}
                          disabled={!canOpenProxy}
                          onClick={() => onRequestAuth(target)}
                        >
                          {authCfg.label}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={styles.actionBtn}
                        data-testid={`proxy-overview-external-${target.id}`}
                        disabled={!canOpenProxy && target.directUrl === undefined}
                        onClick={() => onOpenExternal(target)}
                      >
                        新窗口
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          </section>
        ))}
      </div>
    </div>
  )
}
