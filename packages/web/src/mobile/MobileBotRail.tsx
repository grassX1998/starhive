import type { BotDefinition } from '@starhive/protocol'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { getClientBridge } from '../lib/clientBridge'
import type { MobileBotListEntry } from './mobileShellHelpers'
import {
  useVerticalBotRailSwipe,
  type VerticalBotRailVisualFrame,
} from './useVerticalBotRailSwipe'

export interface MobileBotRailProps {
  entries: readonly MobileBotListEntry[]
  activeBotId: string | undefined
  urgentBadgeCount: number
  hasSoftUrgent: boolean
  onlineDeviceCount: number
  totalDeviceCount: number
  onSelectBot: (botId: string) => void
  onOpenUrgentInbox: () => void
  onOpenNodesDrawer: () => void
  onOpenSettings: () => void
}

const DEFAULT_ITEM_HEIGHT = 40
const DEFAULT_RAIL_PITCH = 48
const DEFAULT_BASE_TOP = 2
const HAPTIC_THROTTLE_MS = 35
const PILL_EDGE_PADDING_PX = 28

interface RailLayoutMetrics {
  baseTop: number
  pitch: number
  listTop: number
  railHeight: number
  scrollTop: number
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min
  if (value > max) return max
  return value
}

function railBotLabel(bot: BotDefinition): string {
  const avatar = bot.avatar?.trim()
  if (avatar) return avatar
  if (bot.kind === 'starhive') return '✦'
  const first = Array.from(bot.name.trim())[0]
  return first ? first.toUpperCase() : '🤖'
}

function formatBadgeCount(count: number): string {
  return count > 99 ? '99+' : String(count)
}

/**
 * 移动端常驻 52px 左侧 Bot Icon Rail：
 * - 上部纵向展示所有活跃 Bot 图标/首字母、单轨 1:1 GPU 合成高亮滑块与左侧蓝条、运行态呼吸脉冲环与待办角标；
 * - 未溢出时整栏支持无滚动竞争的纵向跟手滑切，溢出时图标区完全让步原生滚动、底部空白区继续支持滑切；
 * - 拖拽期间通过 rAF 直接驱动滑块与跟手预览胶囊 `translate3d`，零重渲染、零回流、35ms 轻震节流；
 * - 底部固定整合「🔔 急件抽屉」「🖥️ 节点/项目/终端抽屉」「⚙️ 设置」入口，与滑切区严格隔离。
 */
export function MobileBotRail(props: MobileBotRailProps): ReactNode {
  const {
    entries,
    activeBotId,
    urgentBadgeCount,
    hasSoftUrgent,
    onlineDeviceCount,
    totalDeviceCount,
    onSelectBot,
    onOpenUrgentInbox,
    onOpenNodesDrawer,
    onOpenSettings,
  } = props

  const railRef = useRef<HTMLElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const spacerRef = useRef<HTMLDivElement>(null)
  const indicatorRef = useRef<HTMLDivElement>(null)
  const pillRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const lastHapticAtRef = useRef(0)
  const [isOverflowed, setIsOverflowed] = useState(false)
  const isOverflowedRef = useRef(false)
  isOverflowedRef.current = isOverflowed

  const metricsRef = useRef<RailLayoutMetrics>({
    baseTop: DEFAULT_BASE_TOP,
    pitch: DEFAULT_RAIL_PITCH,
    listTop: 8,
    railHeight: 400,
    scrollTop: 0,
  })

  const bridge = useMemo(() => getClientBridge(), [])
  const botIds = useMemo(() => entries.map(entry => entry.bot.id), [entries])

  const triggerLightHaptic = useCallback((): void => {
    const now = Date.now()
    if (now - lastHapticAtRef.current < HAPTIC_THROTTLE_MS) return
    lastHapticAtRef.current = now
    bridge.haptic('light')
  }, [bridge])

  const measureLayoutMetrics = useCallback((): RailLayoutMetrics => {
    const first = itemRefs.current[0]
    const second = itemRefs.current[1]
    const listEl = listRef.current
    const railEl = railRef.current

    const baseTop = first !== null && first !== undefined ? first.offsetTop : DEFAULT_BASE_TOP
    let pitch = DEFAULT_RAIL_PITCH
    if (first !== null && first !== undefined && second !== null && second !== undefined) {
      const delta = second.offsetTop - first.offsetTop
      if (delta >= 24 && delta <= 96) pitch = delta
    }
    const listTop = listEl !== null ? listEl.offsetTop : 8
    const scrollTop = listEl !== null ? listEl.scrollTop : 0
    const railHeight = railEl !== null && railEl.clientHeight > 0 ? railEl.clientHeight : 400

    const next: RailLayoutMetrics = { baseTop, pitch, listTop, railHeight, scrollTop }
    metricsRef.current = next
    return next
  }, [])

  const applyVisualPosition = useCallback((visualIndex: number, overscrollY: number): void => {
    const metrics = metricsRef.current
    const indicatorY = Math.round((metrics.baseTop + visualIndex * metrics.pitch) * 10) / 10
    if (indicatorRef.current !== null) {
      indicatorRef.current.style.transform = `translate3d(0, ${indicatorY}px, 0)`
    }
    if (listRef.current !== null) {
      listRef.current.style.transform =
        overscrollY !== 0 ? `translate3d(0, ${overscrollY}px, 0)` : ''
    }
    if (pillRef.current !== null) {
      const rawPillY =
        metrics.listTop + indicatorY + DEFAULT_ITEM_HEIGHT / 2 - metrics.scrollTop + overscrollY
      const maxPillY = Math.max(PILL_EDGE_PADDING_PX, metrics.railHeight - PILL_EDGE_PADDING_PX)
      const clampedPillY = Math.round(clamp(rawPillY, PILL_EDGE_PADDING_PX, maxPillY) * 10) / 10
      pillRef.current.style.transform = `translate3d(0, ${clampedPillY}px, 0) translateY(-50%)`
    }
  }, [])

  const handleVisualFrame = useCallback(
    (frame: VerticalBotRailVisualFrame): void => {
      applyVisualPosition(frame.visualIndex, frame.overscrollY)
    },
    [applyVisualPosition],
  )

  const { dragging, previewBotId, shouldSuppressClick, bind } = useVerticalBotRailSwipe({
    botIds,
    activeBotId,
    onSelectBot,
    listRef,
    spacerRef,
    onStepPreview: triggerLightHaptic,
    onBoundaryHit: triggerLightHaptic,
    onVisualFrame: handleVisualFrame,
  })

  // 仅在 touchstart 时同步采样 1 次布局几何，move 全程 0 次回流
  const wrappedBind = useMemo(
    () => ({
      ...bind,
      onTouchStart: (event: Parameters<typeof bind.onTouchStart>[0]) => {
        measureLayoutMetrics()
        bind.onTouchStart(event)
      },
    }),
    [bind, measureLayoutMetrics],
  )

  // 通过 ResizeObserver + entries.length 动态维护溢出态，驱动 CSS touch-action
  useEffect(() => {
    const listEl = listRef.current
    if (listEl === null) return
    const syncOverflow = (): void => {
      const next = listEl.scrollHeight > listEl.clientHeight + 1
      setIsOverflowed(prev => (prev === next ? prev : next))
      measureLayoutMetrics()
    }
    syncOverflow()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(syncOverflow)
    observer.observe(listEl)
    if (railRef.current !== null) observer.observe(railRef.current)
    return () => observer.disconnect()
  }, [entries.length, measureLayoutMetrics])

  const displayActiveBotId = previewBotId ?? activeBotId
  const activeIndex = useMemo(
    () => (displayActiveBotId !== undefined ? botIds.indexOf(displayActiveBotId) : -1),
    [botIds, displayActiveBotId],
  )

  // 非拖拽态（点击切换 / 外部状态更新 / 列表长度变化）平滑对齐单轨滑块到目标图标
  useLayoutEffect(() => {
    if (dragging || activeIndex < 0) return
    measureLayoutMetrics()
    applyVisualPosition(activeIndex, 0)
  }, [activeIndex, applyVisualPosition, dragging, entries.length, measureLayoutMetrics])

  // 仅在溢出态才按需滚入视口，复用按钮 ref 数组避免每次 querySelectorAll
  useEffect(() => {
    if (previewBotId === null || !isOverflowedRef.current) return
    const idx = botIds.indexOf(previewBotId)
    if (idx < 0) return
    itemRefs.current[idx]?.scrollIntoView?.({ block: 'nearest' })
  }, [botIds, previewBotId])

  const previewEntry =
    dragging && previewBotId !== null
      ? entries.find(entry => entry.bot.id === previewBotId)
      : undefined
  const lastShownEntryRef = useRef<MobileBotListEntry | undefined>(undefined)
  if (previewEntry !== undefined) {
    lastShownEntryRef.current = previewEntry
  }
  const pillEntry = previewEntry ?? lastShownEntryRef.current
  const pillVisible = previewEntry !== undefined

  return (
    <aside
      ref={railRef}
      className="m-bot-rail"
      aria-label="Bot 快捷切换栏"
      data-testid="mobile-bot-rail"
      data-swipe-dragging={dragging ? 'true' : undefined}
      data-preview-bot={previewBotId ?? undefined}
    >
      <div
        ref={listRef}
        className={`m-rail-bots${dragging ? ' dragging' : ''}`}
        role="tablist"
        aria-orientation="vertical"
        aria-label="场景助手列表"
        data-testid="mobile-rail-bots"
        data-overflowed={isOverflowed ? 'true' : 'false'}
        {...wrappedBind}
      >
        {entries.length > 0 && activeIndex >= 0 ? (
          <div
            ref={indicatorRef}
            className="m-rail-active-indicator"
            data-testid="mobile-rail-active-indicator"
            aria-hidden="true"
          />
        ) : null}

        {entries.map(({ bot, offline, summary, taskStats, botPendingCount, urgentCount }, index) => {
          const active = bot.id === displayActiveBotId
          const running =
            !offline && (summary?.turnState === 'running' || taskStats.runningCount > 0)
          const label = railBotLabel(bot)
          const isEmojiOrSymbol = label.length > 1 || bot.kind === 'starhive' || Boolean(bot.avatar?.trim())

          return (
            <button
              key={bot.id}
              ref={el => {
                itemRefs.current[index] = el
              }}
              type="button"
              role="tab"
              aria-selected={active}
              aria-label={`${bot.name}${offline ? '（离线）' : running ? '（运行中）' : ''}${urgentCount > 0 ? `，${urgentCount} 项待办` : ''}`}
              title={bot.name}
              className={`m-rail-item${active ? ' active' : ''}${offline ? ' offline' : ''}`}
              data-bot-id={bot.id}
              data-testid={`mobile-rail-bot-${bot.id}`}
              data-active={active ? 'true' : undefined}
              data-offline={offline ? 'true' : undefined}
              onClick={() => {
                if (shouldSuppressClick()) return
                onSelectBot(bot.id)
              }}
            >
              <span className={isEmojiOrSymbol ? 'm-rail-glyph' : 'm-rail-initial'} aria-hidden="true">
                {label}
              </span>
              {running ? (
                <span
                  className="m-rail-pulse"
                  data-testid={`mobile-rail-pulse-${bot.id}`}
                  aria-hidden="true"
                />
              ) : null}
              {urgentCount > 0 ? (
                <span
                  className={`m-rail-badge${botPendingCount > 0 ? '' : ' warn'}`}
                  data-testid={`mobile-rail-badge-${bot.id}`}
                >
                  {formatBadgeCount(urgentCount)}
                </span>
              ) : null}
            </button>
          )
        })}

        <div
          ref={spacerRef}
          className="m-rail-swipe-spacer"
          data-testid="mobile-rail-swipe-spacer"
          aria-hidden="true"
        >
          {entries.length > 1 ? <span className="m-rail-swipe-grip" /> : null}
        </div>
      </div>

      <div
        ref={pillRef}
        className={`m-rail-swipe-pill${pillVisible ? ' visible' : ''}`}
        role="status"
        aria-live="polite"
        aria-hidden={!pillVisible}
        data-visible={pillVisible ? 'true' : 'false'}
        data-testid={pillVisible ? 'mobile-rail-swipe-pill' : 'mobile-rail-swipe-pill-hidden'}
      >
        <span className="m-rail-swipe-pill-icon" aria-hidden="true">
          {pillEntry !== undefined ? railBotLabel(pillEntry.bot) : ''}
        </span>
        <span className="m-rail-swipe-pill-name">
          {pillEntry !== undefined ? pillEntry.bot.name : ''}
        </span>
      </div>

      <div className="m-rail-divider" aria-hidden="true" />

      <div className="m-rail-utils">
        <button
          type="button"
          className={`m-rail-util${urgentBadgeCount > 0 ? ' has-alert' : ''}`}
          aria-label={urgentBadgeCount > 0 ? `急件待办（${urgentBadgeCount} 项）` : '急件待办'}
          title="急件待办"
          data-testid="mobile-open-urgent-inbox-btn"
          onClick={onOpenUrgentInbox}
        >
          <span aria-hidden="true">🔔</span>
          {urgentBadgeCount > 0 ? (
            <span className="m-rail-badge" data-testid="mobile-urgent-inbox-badge">
              {formatBadgeCount(urgentBadgeCount)}
            </span>
          ) : hasSoftUrgent ? (
            <span
              className="m-rail-soft-dot"
              data-testid="mobile-urgent-inbox-soft-dot"
              aria-hidden="true"
            />
          ) : null}
        </button>

        <button
          type="button"
          className="m-rail-util"
          aria-label={`节点与项目（在线 ${onlineDeviceCount}/${totalDeviceCount}）`}
          title={`节点与项目（在线 ${onlineDeviceCount}/${totalDeviceCount}）`}
          data-testid="mobile-rail-nodes-btn"
          onClick={onOpenNodesDrawer}
        >
          <span aria-hidden="true">🖥️</span>
        </button>

        <button
          type="button"
          className="m-rail-util"
          aria-label="设置"
          title="设置"
          data-testid="mobile-open-settings-btn"
          onClick={onOpenSettings}
        >
          <span aria-hidden="true">⚙️</span>
        </button>
      </div>
    </aside>
  )
}
