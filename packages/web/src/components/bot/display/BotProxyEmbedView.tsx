import {
  toForwardCompatibleSchema,
  webProxyBatchHealthResponseSchema,
  webProxyHealthResponseSchema,
  webProxyTargetsResponseSchema,
  type BotUiPageDefinition,
  type DeviceSummary,
  type WebProxyHealthResponse,
  type WebProxyPublicTarget,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'

import { detectHostKind, getClientBridge } from '../../../lib/clientBridge'
import styles from './BotProxyEmbedView.module.css'
import { ProxyOverviewGrid } from './ProxyOverviewGrid'
import {
  ProxyEmbedToolbar,
  ProxyExternalOnlyCard,
  ProxyQueryAuthModal,
  type ProxyViewMode,
} from './ProxyStagePanels'
import { ProxyTargetManagerModal } from './ProxyTargetManagerModal'
import {
  ALL_GROUPS_VALUE,
  describeTargetHealth,
  extractProxyGroups,
  resolveEffectiveQueryAuth,
  targetGroupName,
} from './proxyEmbedHelpers'

export interface BotProxyEmbedViewProps {
  botId: string
  page: BotUiPageDefinition
  hidden?: boolean
  canWrite?: boolean
  devices?: readonly DeviceSummary[]
  compact?: boolean
  onBackToOverview?: () => void
}

function storageKeyFor(botId: string, pageId: string): string {
  return `starhive.proxyEmbed.lastTarget.${botId}.${pageId}`
}

function readStoredTargetId(botId: string, pageId: string): string | null {
  try {
    return window.localStorage.getItem(storageKeyFor(botId, pageId))
  } catch {
    return null
  }
}

function writeStoredTargetId(botId: string, pageId: string, targetId: string): void {
  try {
    window.localStorage.setItem(storageKeyFor(botId, pageId), targetId)
  } catch {
    // ignore storage quota or privacy mode errors
  }
}

/**
 * 宿主层受控白名单反代嵌入视图（用于 `kind: 'proxy-embed'` 的 Bot UI 页面）：
 * - 对接 `/api/proxy/targets` 与 `/api/proxy/targets/health`，支持「服务总览（按 group 分组卡片墙）」与「内嵌视图」切换；
 * - 通用一次性 queryAuth 弹窗（按 `queryAuth.param` 如 `?k=` 或 DSH `?token=` 动态拼接，提交后立即清空绝不落盘）；
 * - 支持 `embedMode === 'external-only'` 外跳兜底卡片、Web 同源安全提示与集群服务管理弹窗入口。
 */
export function BotProxyEmbedView(props: BotProxyEmbedViewProps): ReactNode {
  const {
    botId,
    page,
    hidden = false,
    canWrite = false,
    devices = [],
    compact = false,
    onBackToOverview,
  } = props
  const isDesktop = detectHostKind() === 'desktop'
  const [desktopProxyOrigin, setDesktopProxyOrigin] = useState<string | null>(null)
  const [loadingProxyOrigin, setLoadingProxyOrigin] = useState(isDesktop)
  const [serverTargets, setServerTargets] = useState<WebProxyPublicTarget[]>([])
  const [loadingTargets, setLoadingTargets] = useState(true)
  const [targetsError, setTargetsError] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<ProxyViewMode>('embed')
  const [selectedGroup, setSelectedGroup] = useState<string>(ALL_GROUPS_VALUE)
  const [selectedId, setSelectedId] = useState<string | null>(() => readStoredTargetId(botId, page.id))
  const [healthMap, setHealthMap] = useState<Record<string, WebProxyHealthResponse>>({})
  const [batchCheckedAt, setBatchCheckedAt] = useState<string | null>(null)
  const [probingHealth, setProbingHealth] = useState(false)
  const [probingAll, setProbingAll] = useState(false)
  const [iframeSrc, setIframeSrc] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [forceLoadWhenOffline, setForceLoadWhenOffline] = useState(false)

  const [authModalTargetId, setAuthModalTargetId] = useState<string | null>(null)
  const [tokenInput, setTokenInput] = useState('')
  const [managerOpen, setManagerOpen] = useState(false)
  const tokenInputRef = useRef<HTMLInputElement | null>(null)
  const pendingAuthReprobeRef = useRef(false)
  const iframeLoadCountRef = useRef(0)

  const fetchDesktopProxyOrigin = useCallback(async () => {
    const bridge = getClientBridge()
    if (bridge.kind !== 'desktop') {
      setDesktopProxyOrigin(null)
      setLoadingProxyOrigin(false)
      return
    }
    setLoadingProxyOrigin(true)
    try {
      setDesktopProxyOrigin(await bridge.resolveProxyOrigin())
    } catch {
      setDesktopProxyOrigin(null)
    } finally {
      setLoadingProxyOrigin(false)
    }
  }, [])

  useEffect(() => {
    if (!isDesktop) return
    void fetchDesktopProxyOrigin()
  }, [fetchDesktopProxyOrigin, isDesktop])

  const resolveProxyUrl = useCallback(
    (mountPath: string, query?: string): string | null => {
      if (isDesktop) {
        if (desktopProxyOrigin === null) return null
        return `${desktopProxyOrigin}${mountPath}${query ?? ''}`
      }
      return `${mountPath}${query ?? ''}`
    },
    [desktopProxyOrigin, isDesktop],
  )

  const fetchTargets = useCallback(async () => {
    setLoadingTargets(true)
    setTargetsError(null)
    try {
      const res = await fetch('/api/proxy/targets', {
        method: 'GET',
        credentials: 'include',
        headers: { accept: 'application/json' },
      })
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`)
      }
      const parsed = toForwardCompatibleSchema(webProxyTargetsResponseSchema).parse(await res.json())
      setServerTargets(parsed.targets)
    } catch (err) {
      setTargetsError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingTargets(false)
    }
  }, [])

  const fetchBatchHealth = useCallback(async () => {
    setProbingAll(true)
    try {
      const res = await fetch('/api/proxy/targets/health', {
        method: 'GET',
        credentials: 'include',
        headers: { accept: 'application/json' },
      })
      if (!res.ok) return
      const parsed = toForwardCompatibleSchema(webProxyBatchHealthResponseSchema).parse(await res.json())
      setHealthMap(prev => {
        const next = { ...prev }
        for (const item of parsed.results) {
          next[item.id] = item
        }
        return next
      })
      setBatchCheckedAt(parsed.checkedAt)
    } catch {
      // 忽略批量探活不可用（单目标探活会继续兜底）
    } finally {
      setProbingAll(false)
    }
  }, [])

  useEffect(() => {
    void fetchTargets()
    void fetchBatchHealth()
  }, [fetchBatchHealth, fetchTargets])

  const availableTargets = useMemo(() => {
    const allowedIds = page.proxyTargets
    if (allowedIds === undefined || allowedIds.length === 0) return serverTargets
    const byId = new Map(serverTargets.map(t => [t.id, t]))
    const ordered: WebProxyPublicTarget[] = []
    for (const id of allowedIds) {
      const found = byId.get(id)
      if (found !== undefined) ordered.push(found)
    }
    return ordered
  }, [page.proxyTargets, serverTargets])

  const groups = useMemo(() => extractProxyGroups(availableTargets), [availableTargets])

  useEffect(() => {
    if (selectedGroup !== ALL_GROUPS_VALUE && !groups.includes(selectedGroup)) {
      setSelectedGroup(ALL_GROUPS_VALUE)
    }
  }, [groups, selectedGroup])

  const filteredTargets = useMemo(() => {
    if (selectedGroup === ALL_GROUPS_VALUE) return availableTargets
    return availableTargets.filter(t => targetGroupName(t) === selectedGroup)
  }, [availableTargets, selectedGroup])

  const activeTarget = useMemo(() => {
    if (filteredTargets.length === 0) return null
    if (selectedId !== null) {
      const found = filteredTargets.find(t => t.id === selectedId)
      if (found !== undefined) return found
    }
    return filteredTargets[0] ?? null
  }, [filteredTargets, selectedId])

  useEffect(() => {
    if (activeTarget === null) {
      setIframeSrc(null)
      return
    }
    if (selectedId !== activeTarget.id) {
      setSelectedId(activeTarget.id)
    }
    writeStoredTargetId(botId, page.id, activeTarget.id)
    setForceLoadWhenOffline(false)
    iframeLoadCountRef.current = 0
    pendingAuthReprobeRef.current = false
    if (activeTarget.embedMode === 'external-only' || activeTarget.resolved === false) {
      setIframeSrc(null)
    } else {
      setIframeSrc(resolveProxyUrl(activeTarget.mountPath))
    }
  }, [activeTarget, botId, page.id, resolveProxyUrl, selectedId])

  const probeHealth = useCallback(async (targetId: string) => {
    setProbingHealth(true)
    try {
      const res = await fetch(`/api/proxy/targets/${encodeURIComponent(targetId)}/health`, {
        method: 'GET',
        credentials: 'include',
        headers: { accept: 'application/json' },
      })
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`)
      }
      const parsed = toForwardCompatibleSchema(webProxyHealthResponseSchema).parse(await res.json())
      setHealthMap(prev => ({ ...prev, [targetId]: parsed }))
    } catch (err) {
      setHealthMap(prev => ({
        ...prev,
        [targetId]: {
          id: targetId,
          online: false,
          latencyMs: 0,
          checkedAt: new Date().toISOString(),
          error: err instanceof Error ? err.message : String(err),
        },
      }))
    } finally {
      setProbingHealth(false)
    }
  }, [])

  useEffect(() => {
    if (activeTarget === null) return
    void probeHealth(activeTarget.id)
  }, [activeTarget, probeHealth])

  const authModalTarget = useMemo(
    () =>
      authModalTargetId === null
        ? null
        : availableTargets.find(t => t.id === authModalTargetId) ?? null,
    [authModalTargetId, availableTargets],
  )
  const authModalConfig = useMemo(
    () => resolveEffectiveQueryAuth(authModalTarget),
    [authModalTarget],
  )

  useEffect(() => {
    if (authModalTarget !== null) {
      tokenInputRef.current?.focus()
    }
  }, [authModalTarget])

  const openTargetExternal = useCallback(
    (target: WebProxyPublicTarget, preferDirect: boolean, query?: string) => {
      if (preferDirect && target.directUrl !== undefined) {
        const suffix = query ?? ''
        const sep = target.directUrl.includes('?') ? '&' : '?'
        const url =
          suffix.length > 0 ? `${target.directUrl}${sep}${suffix.replace(/^\?/, '')}` : target.directUrl
        void getClientBridge().openExternal(url)
        return
      }
      const fullUrl = resolveProxyUrl(target.mountPath, query)
      if (fullUrl === null) return
      void getClientBridge().openExternal(fullUrl)
    },
    [resolveProxyUrl],
  )

  const handleRefresh = useCallback(() => {
    if (isDesktop && desktopProxyOrigin === null) {
      void fetchDesktopProxyOrigin()
    }
    if (viewMode === 'overview') {
      void fetchTargets()
      void fetchBatchHealth()
      return
    }
    if (activeTarget === null) {
      void fetchTargets()
      void fetchBatchHealth()
      return
    }
    if (activeTarget.embedMode !== 'external-only' && activeTarget.resolved !== false) {
      setIframeSrc(resolveProxyUrl(activeTarget.mountPath))
      setReloadNonce(n => n + 1)
    }
    void probeHealth(activeTarget.id)
  }, [
    activeTarget,
    desktopProxyOrigin,
    fetchBatchHealth,
    fetchDesktopProxyOrigin,
    fetchTargets,
    isDesktop,
    probeHealth,
    resolveProxyUrl,
    viewMode,
  ])

  const handleOpenInNewTab = useCallback(() => {
    if (activeTarget === null) return
    openTargetExternal(activeTarget, activeTarget.embedMode === 'external-only')
  }, [activeTarget, openTargetExternal])

  const handleSubmitToken = useCallback(
    (e: FormEvent) => {
      e.preventDefault()
      if (authModalTarget === null || authModalConfig === null) return
      const trimmed = tokenInput.trim()
      if (trimmed === '') return
      const query = `?${encodeURIComponent(authModalConfig.param)}=${encodeURIComponent(trimmed)}`
      // 仅内存态一次性拼接导航，提交后立即清空输入状态，绝不落盘
      setTokenInput('')
      setAuthModalTargetId(null)
      if (authModalTarget.embedMode === 'external-only') {
        openTargetExternal(authModalTarget, false, query)
        return
      }
      const fullUrl = resolveProxyUrl(authModalTarget.mountPath, query)
      if (fullUrl === null) return
      if (selectedId !== authModalTarget.id) {
        setSelectedId(authModalTarget.id)
      }
      setViewMode('embed')
      pendingAuthReprobeRef.current = true
      setIframeSrc(fullUrl)
      setReloadNonce(n => n + 1)
      setForceLoadWhenOffline(true)
    },
    [authModalConfig, authModalTarget, openTargetExternal, resolveProxyUrl, selectedId, tokenInput],
  )

  const handleIframeLoad = useCallback(() => {
    if (activeTarget === null) return
    const prevLoads = iframeLoadCountRef.current
    iframeLoadCountRef.current = prevLoads + 1
    const activeH = healthMap[activeTarget.id]
    if (pendingAuthReprobeRef.current) {
      pendingAuthReprobeRef.current = false
      void probeHealth(activeTarget.id)
      return
    }
    if (prevLoads > 0 && activeH?.authRequired === true) {
      void probeHealth(activeTarget.id)
    }
  }, [activeTarget, healthMap, probeHealth])

  const handleManagerTargetsChanged = useCallback(
    (focusTargetId?: string) => {
      if (focusTargetId !== undefined) {
        setSelectedId(focusTargetId)
      }
      void fetchTargets()
      void fetchBatchHealth()
    },
    [fetchBatchHealth, fetchTargets],
  )

  const activeHealth = activeTarget !== null ? (healthMap[activeTarget.id] ?? null) : null
  const isOffline = activeHealth !== null && !activeHealth.online
  const activeQueryAuth = useMemo(() => resolveEffectiveQueryAuth(activeTarget), [activeTarget])
  const healthDesc = describeTargetHealth(activeTarget, activeHealth, probingHealth)
  const canOpenProxy = !isDesktop || desktopProxyOrigin !== null

  const baseDot = styles.dot ?? ''
  const dotClass =
    healthDesc.tone === 'online'
      ? `${baseDot} ${styles.dotOnline ?? ''}`
      : healthDesc.tone === 'auth'
        ? `${baseDot} ${styles.dotAuth ?? ''}`
        : healthDesc.tone === 'offline'
          ? `${baseDot} ${styles.dotOffline ?? ''}`
          : baseDot

  return (
    <div
      className={`${styles.container}${compact ? ` ${styles.compact}` : ''}`}
      data-testid={`bot-proxy-embed-${page.id}`}
      data-compact={compact ? 'true' : undefined}
      style={hidden ? { display: 'none' } : undefined}
    >
      <ProxyEmbedToolbar
        viewMode={viewMode}
        groups={groups}
        selectedGroup={selectedGroup}
        filteredTargets={filteredTargets}
        activeTarget={activeTarget}
        activeHealth={activeHealth}
        activeQueryAuth={activeQueryAuth}
        dotClass={dotClass}
        healthLabel={healthDesc.label}
        canOpenProxy={canOpenProxy}
        canWrite={canWrite}
        onSelectViewMode={nextMode => {
          setViewMode(nextMode)
          if (nextMode === 'overview') void fetchBatchHealth()
        }}
        onSelectGroup={setSelectedGroup}
        onSelectTargetId={id => {
          setSelectedId(id)
          setViewMode('embed')
        }}
        onRefresh={handleRefresh}
        onOpenAuthModal={() => {
          if (activeTarget !== null) setAuthModalTargetId(activeTarget.id)
        }}
        onOpenInNewTab={handleOpenInNewTab}
        onOpenManager={() => setManagerOpen(true)}
      />

      {!isDesktop ? (
        <div
          className={styles.trustNotice}
          role="note"
          data-testid="proxy-embed-same-origin-notice"
        >
          <span>安全提示：Web 端内嵌页与主站同源，仅应登记受信任内网服务。</span>
        </div>
      ) : null}

      <div className={styles.stage}>
        {loadingTargets ? (
          <div className={styles.stateCard} data-testid="proxy-embed-loading">
            <div className={styles.stateTitle}>正在加载白名单实例…</div>
          </div>
        ) : targetsError !== null ? (
          <div className={styles.stateCard} data-testid="proxy-embed-error">
            <div className={styles.stateTitle}>加载反代白名单失败</div>
            <div className={styles.stateDesc}>{targetsError}</div>
            <div className={styles.stateActions}>
              <button type="button" className={styles.actionBtn} onClick={() => void fetchTargets()}>
                重试
              </button>
              {onBackToOverview !== undefined ? (
                <button type="button" className={styles.actionBtn} onClick={onBackToOverview}>
                  切回概览
                </button>
              ) : null}
            </div>
          </div>
        ) : availableTargets.length === 0 ? (
          <div className={styles.stateCard} data-testid="proxy-embed-empty">
            <div className={styles.stateTitle}>未匹配到服务端白名单实例</div>
            <div className={styles.stateDesc}>
              可通过「管理服务」登记集群服务，或在节点配置文件 node-config.json 的 web.proxyTargets 中登记受信任的内网实例。
            </div>
            <div className={styles.stateActions}>
              {canWrite ? (
                <button
                  type="button"
                  className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
                  onClick={() => setManagerOpen(true)}
                >
                  管理服务
                </button>
              ) : null}
              <button type="button" className={styles.actionBtn} onClick={() => void fetchTargets()}>
                重新加载
              </button>
              {onBackToOverview !== undefined ? (
                <button type="button" className={styles.actionBtn} onClick={onBackToOverview}>
                  切回概览
                </button>
              ) : null}
            </div>
          </div>
        ) : viewMode === 'overview' ? (
          <ProxyOverviewGrid
            targets={filteredTargets}
            groups={groups}
            selectedGroup={selectedGroup}
            onSelectGroup={setSelectedGroup}
            activeTargetId={activeTarget?.id ?? null}
            healthMap={healthMap}
            batchCheckedAt={batchCheckedAt}
            probingAll={probingAll}
            canOpenProxy={canOpenProxy}
            canWrite={canWrite}
            onRefreshAllHealth={() => void fetchBatchHealth()}
            onSelectTarget={target => {
              setSelectedId(target.id)
              setViewMode('embed')
            }}
            onOpenExternal={target => openTargetExternal(target, target.embedMode === 'external-only')}
            onRequestAuth={target => setAuthModalTargetId(target.id)}
            {...(canWrite ? { onOpenManager: () => setManagerOpen(true) } : {})}
          />
        ) : activeTarget === null ? null : activeTarget.embedMode === 'external-only' ? (
          <ProxyExternalOnlyCard
            target={activeTarget}
            dotClass={dotClass}
            healthLabel={healthDesc.label}
            canOpenProxy={canOpenProxy}
            onProbeHealth={() => void probeHealth(activeTarget.id)}
            onOpenDirect={() => openTargetExternal(activeTarget, true)}
            onOpenProxy={() => openTargetExternal(activeTarget, false)}
          />
        ) : activeTarget.resolved === false ? (
          <div className={styles.stateCard} data-testid="proxy-embed-unresolved">
            <div className={styles.stateTitle}>实例「{activeTarget.label}」节点端点暂未解析</div>
            <div className={styles.stateDesc}>
              目标集群设备当前离线或尚未上报可用 Tailnet IP，待节点恢复在线后将自动解析。
            </div>
            <div className={styles.stateActions}>
              <button
                type="button"
                className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
                onClick={() => void fetchTargets()}
              >
                刷新状态
              </button>
              {canWrite ? (
                <button
                  type="button"
                  className={styles.actionBtn}
                  onClick={() => setManagerOpen(true)}
                >
                  管理服务
                </button>
              ) : null}
            </div>
          </div>
        ) : isOffline && !forceLoadWhenOffline ? (
          <div className={styles.stateCard} data-testid="proxy-embed-offline">
            <div className={styles.stateTitle}>实例「{activeTarget.label}」当前不可达</div>
            <div className={styles.stateDesc}>
              {activeHealth.error ?? '健康探活未响应，请确认目标节点上的服务已启动且网络连通。'}
            </div>
            <div className={styles.stateActions}>
              <button
                type="button"
                className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
                onClick={() => void probeHealth(activeTarget.id)}
              >
                重新检测
              </button>
              <button
                type="button"
                className={styles.actionBtn}
                onClick={() => setForceLoadWhenOffline(true)}
              >
                仍尝试加载
              </button>
            </div>
          </div>
        ) : isDesktop && loadingProxyOrigin ? (
          <div className={styles.stateCard} data-testid="proxy-embed-tunnel-loading">
            <div className={styles.stateTitle}>正在连接桌面端本地反代隧道…</div>
          </div>
        ) : isDesktop && desktopProxyOrigin === null ? (
          <div className={styles.stateCard} data-testid="proxy-embed-tunnel-unavailable">
            <div className={styles.stateTitle}>桌面端反代隧道尚未就绪</div>
            <div className={styles.stateDesc}>请等待本地后端连接完成后重试。</div>
            <div className={styles.stateActions}>
              <button
                type="button"
                className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
                onClick={() => void fetchDesktopProxyOrigin()}
              >
                重试连接
              </button>
            </div>
          </div>
        ) : iframeSrc !== null ? (
          <iframe
            key={`${activeTarget.id}-${reloadNonce}`}
            className={styles.iframe}
            src={iframeSrc}
            title={`${page.title} - ${activeTarget.label}`}
            allow={isDesktop ? 'local-network-access' : undefined}
            data-testid="proxy-embed-iframe"
            onLoad={handleIframeLoad}
          />
        ) : null}

        {authModalTarget !== null && authModalConfig !== null ? (
          <ProxyQueryAuthModal
            target={authModalTarget}
            config={authModalConfig}
            value={tokenInput}
            inputRef={tokenInputRef}
            onChange={setTokenInput}
            onSubmit={handleSubmitToken}
            onCancel={() => {
              setTokenInput('')
              setAuthModalTargetId(null)
            }}
          />
        ) : null}
      </div>

      {canWrite ? (
        <ProxyTargetManagerModal
          open={managerOpen}
          devices={devices}
          initialTargetId={activeTarget?.id ?? null}
          onClose={() => setManagerOpen(false)}
          onTargetsChanged={handleManagerTargetsChanged}
        />
      ) : null}
    </div>
  )
}
