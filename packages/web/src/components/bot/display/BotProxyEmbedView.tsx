import {
  webProxyHealthResponseSchema,
  webProxyTargetsResponseSchema,
  type BotUiPageDefinition,
  type WebProxyHealthResponse,
  type WebProxyPublicTarget,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'

import styles from './BotProxyEmbedView.module.css'

export interface BotProxyEmbedViewProps {
  botId: string
  page: BotUiPageDefinition
  hidden?: boolean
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
 * - 仅允许加载服务端白名单 `/api/proxy/targets` 中登记的同源 `/proxy/<id>/` 目标；
 * - 提供顶部实例下拉切换、在线状态探活、刷新、一次性 Token 授权弹窗（绝不落盘）与新标签页兜底；
 * - 复用外层 `BotDisplayShell` 的 `hidden` 保活机制，切 Tab 不中断目标 WebSocket 会话。
 */
export function BotProxyEmbedView(props: BotProxyEmbedViewProps): ReactNode {
  const { botId, page, hidden = false, onBackToOverview } = props
  const isDesktop = typeof window !== 'undefined' && window.__STARHIVE_DESKTOP__ !== undefined
  const [desktopProxyOrigin, setDesktopProxyOrigin] = useState<string | null>(null)
  const [loadingProxyOrigin, setLoadingProxyOrigin] = useState(isDesktop)
  const [serverTargets, setServerTargets] = useState<WebProxyPublicTarget[]>([])
  const [loadingTargets, setLoadingTargets] = useState(true)
  const [targetsError, setTargetsError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(() => readStoredTargetId(botId, page.id))
  const [health, setHealth] = useState<WebProxyHealthResponse | null>(null)
  const [probingHealth, setProbingHealth] = useState(false)
  const [iframeSrc, setIframeSrc] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [forceLoadWhenOffline, setForceLoadWhenOffline] = useState(false)

  const [tokenModalOpen, setTokenModalOpen] = useState(false)
  const [tokenInput, setTokenInput] = useState('')
  const tokenInputRef = useRef<HTMLInputElement | null>(null)
  const pendingAuthReprobeRef = useRef(false)
  const iframeLoadCountRef = useRef(0)

  const fetchDesktopProxyOrigin = useCallback(async () => {
    const desktop = typeof window !== 'undefined' ? window.__STARHIVE_DESKTOP__ : undefined
    if (desktop === undefined) {
      setDesktopProxyOrigin(null)
      setLoadingProxyOrigin(false)
      return
    }
    setLoadingProxyOrigin(true)
    try {
      const info = await desktop.getBackendInfo()
      const origin = info.proxyOrigin?.trim()
      setDesktopProxyOrigin(origin && origin.length > 0 ? origin.replace(/\/$/, '') : null)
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
      const parsed = webProxyTargetsResponseSchema.parse(await res.json())
      setServerTargets(parsed.targets)
    } catch (err) {
      setTargetsError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingTargets(false)
    }
  }, [])

  useEffect(() => {
    void fetchTargets()
  }, [fetchTargets])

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

  const activeTarget = useMemo(() => {
    if (availableTargets.length === 0) return null
    if (selectedId !== null) {
      const found = availableTargets.find(t => t.id === selectedId)
      if (found !== undefined) return found
    }
    return availableTargets[0] ?? null
  }, [availableTargets, selectedId])

  useEffect(() => {
    if (activeTarget === null) return
    if (selectedId !== activeTarget.id) {
      setSelectedId(activeTarget.id)
    }
    writeStoredTargetId(botId, page.id, activeTarget.id)
    setForceLoadWhenOffline(false)
    iframeLoadCountRef.current = 0
    pendingAuthReprobeRef.current = false
    setIframeSrc(resolveProxyUrl(activeTarget.mountPath))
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
      const parsed = webProxyHealthResponseSchema.parse(await res.json())
      setHealth(parsed)
    } catch (err) {
      setHealth({
        id: targetId,
        online: false,
        latencyMs: 0,
        checkedAt: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setProbingHealth(false)
    }
  }, [])

  useEffect(() => {
    if (activeTarget === null) {
      setHealth(null)
      return
    }
    void probeHealth(activeTarget.id)
  }, [activeTarget, probeHealth])

  useEffect(() => {
    if (tokenModalOpen) {
      tokenInputRef.current?.focus()
    }
  }, [tokenModalOpen])

  const handleRefresh = useCallback(() => {
    if (isDesktop && desktopProxyOrigin === null) {
      void fetchDesktopProxyOrigin()
    }
    if (activeTarget === null) {
      void fetchTargets()
      return
    }
    setIframeSrc(resolveProxyUrl(activeTarget.mountPath))
    setReloadNonce(n => n + 1)
    void probeHealth(activeTarget.id)
  }, [activeTarget, desktopProxyOrigin, fetchDesktopProxyOrigin, fetchTargets, isDesktop, probeHealth, resolveProxyUrl])

  const handleOpenInNewTab = useCallback(() => {
    if (activeTarget === null) return
    const fullUrl = resolveProxyUrl(activeTarget.mountPath)
    if (fullUrl === null) return
    const desktop = typeof window !== 'undefined' ? window.__STARHIVE_DESKTOP__ : undefined
    if (desktop !== undefined) {
      void desktop.openExternal(fullUrl)
      return
    }
    window.open(fullUrl, '_blank', 'noopener')
  }, [activeTarget, resolveProxyUrl])

  const handleSubmitToken = useCallback(
    (e: FormEvent) => {
      e.preventDefault()
      if (activeTarget === null) return
      const trimmed = tokenInput.trim()
      if (trimmed === '') return
      const fullUrl = resolveProxyUrl(activeTarget.mountPath, `?token=${encodeURIComponent(trimmed)}`)
      if (fullUrl === null) return
      // 仅内存态一次性拼接导航，提交后立即清空输入状态，绝不落盘
      pendingAuthReprobeRef.current = true
      setIframeSrc(fullUrl)
      setReloadNonce(n => n + 1)
      setForceLoadWhenOffline(true)
      setTokenInput('')
      setTokenModalOpen(false)
    },
    [activeTarget, resolveProxyUrl, tokenInput],
  )

  const handleIframeLoad = useCallback(() => {
    if (activeTarget === null) return
    const prevLoads = iframeLoadCountRef.current
    iframeLoadCountRef.current = prevLoads + 1
    if (pendingAuthReprobeRef.current) {
      pendingAuthReprobeRef.current = false
      void probeHealth(activeTarget.id)
      return
    }
    if (prevLoads > 0 && health?.id === activeTarget.id && health.authRequired === true) {
      void probeHealth(activeTarget.id)
    }
  }, [activeTarget, health, probeHealth])

  const activeHealth = health !== null && activeTarget !== null && health.id === activeTarget.id ? health : null
  const isOffline = activeHealth !== null && !activeHealth.online
  const isAutoAuth = activeTarget?.autoAuth === true

  const dotClass =
    activeHealth === null
      ? styles.dot
      : !activeHealth.online
        ? `${styles.dot} ${styles.dotOffline}`
        : activeHealth.authRequired === true
          ? `${styles.dot} ${styles.dotAuth}`
          : `${styles.dot} ${styles.dotOnline}`

  const healthLabel =
    probingHealth && activeHealth === null
      ? '检测中…'
      : activeHealth === null
        ? '未检测'
        : !activeHealth.online
          ? '离线'
          : activeHealth.authRequired === true
            ? `在线（需授权 · ${activeHealth.latencyMs}ms）`
            : isAutoAuth
              ? `在线（自动免密 · ${activeHealth.latencyMs}ms）`
              : `在线 · ${activeHealth.latencyMs}ms`

  return (
    <div
      className={styles.container}
      data-testid={`bot-proxy-embed-${page.id}`}
      style={hidden ? { display: 'none' } : undefined}
    >
      <div className={styles.toolbar} data-testid="proxy-embed-toolbar">
        <div className={styles.toolbarLeft}>
          <select
            className={styles.select}
            aria-label="选择反代实例"
            data-testid="proxy-embed-target-select"
            value={activeTarget?.id ?? ''}
            disabled={availableTargets.length === 0}
            onChange={e => setSelectedId(e.target.value)}
          >
            {availableTargets.length === 0 ? (
              <option value="">无可用白名单实例</option>
            ) : (
              availableTargets.map(t => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))
            )}
          </select>

          {activeTarget !== null ? (
            <span className={styles.healthBadge} data-testid="proxy-embed-health-badge">
              <span className={dotClass} aria-hidden="true" />
              <span>{healthLabel}</span>
            </span>
          ) : null}
        </div>

        <div className={styles.toolbarRight}>
          <button
            type="button"
            className={styles.actionBtn}
            data-testid="proxy-embed-refresh-btn"
            onClick={handleRefresh}
          >
            刷新
          </button>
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
            disabled={activeTarget === null || (isDesktop && desktopProxyOrigin === null)}
            onClick={() => setTokenModalOpen(true)}
          >
            {activeHealth?.authRequired === true ? '需 Token 授权' : 'Token 授权'}
          </button>
          <button
            type="button"
            className={styles.actionBtn}
            data-testid="proxy-embed-open-tab-btn"
            disabled={activeTarget === null || (isDesktop && desktopProxyOrigin === null)}
            onClick={handleOpenInNewTab}
          >
            新标签页打开
          </button>
        </div>
      </div>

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
        ) : activeTarget === null ? (
          <div className={styles.stateCard} data-testid="proxy-embed-empty">
            <div className={styles.stateTitle}>未匹配到服务端白名单实例</div>
            <div className={styles.stateDesc}>
              请在节点配置文件 node-config.json 的 web.proxyTargets 中登记受信任的内网实例，并确保与页面声明的 proxyTargets ID 一致。
            </div>
            <div className={styles.stateActions}>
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

        {tokenModalOpen && activeTarget !== null ? (
          <div
            className={styles.modalBackdrop}
            role="dialog"
            aria-modal="true"
            aria-label="一次性 Token 授权"
            data-testid="proxy-embed-token-modal"
          >
            <form className={styles.modalCard} onSubmit={handleSubmitToken}>
              <div className={styles.modalTitle}>为「{activeTarget.label}」输入 Launch Token</div>
              <div className={styles.modalHint}>
                {isAutoAuth
                  ? '服务端已启用自动免密授权；若自动签发未生效（如目标节点离线或未配置 dsh 凭据），可在此粘贴 Launch Token 兜底换取会话 Cookie（提交后立即清空，绝不落盘）。'
                  : 'Token 仅用于本次向目标实例换取 HttpOnly 隔离会话 Cookie，提交后立即清空，不会保存在本地或配置文件中。'}
              </div>
              <input
                ref={tokenInputRef}
                type="password"
                autoComplete="off"
                className={styles.tokenInput}
                placeholder="粘贴 dsh 启动日志中的 launch token"
                data-testid="proxy-embed-token-input"
                value={tokenInput}
                onChange={e => setTokenInput(e.target.value)}
              />
              <div className={styles.modalActions}>
                <button
                  type="button"
                  className={styles.actionBtn}
                  onClick={() => {
                    setTokenInput('')
                    setTokenModalOpen(false)
                  }}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
                  data-testid="proxy-embed-token-submit"
                  disabled={tokenInput.trim() === ''}
                >
                  授权并加载
                </button>
              </div>
            </form>
          </div>
        ) : null}
      </div>
    </div>
  )
}
