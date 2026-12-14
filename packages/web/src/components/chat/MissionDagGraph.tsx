import type { MissionStage } from '@starhive/protocol'
import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'

import {
  buildDagEdgePath,
  computeMissionDagLayout,
  effectiveVisualStatus,
  formatStageDuration,
  getMissionDependencyChain,
  stageNodeBadge,
  type MissionBadgeTone,
  type MissionVisualStatus,
} from './missionDagLayout'
import styles from './MissionDagGraph.module.css'
import { MissionStatusIcon } from './MissionStatusIcon'

export interface MissionDagGraphProps {
  stages: readonly MissionStage[]
  selectedStageId: string | null
  onSelectStage: (stageId: string) => void
  onClearSelection?: () => void
}

const BADGE_CLASS: Record<MissionBadgeTone, string> = {
  ok: styles.badgeOk ?? '',
  run: styles.badgeRun ?? '',
  draft: styles.badgeDraft ?? '',
  err: styles.badgeErr ?? '',
  warn: styles.badgeWarn ?? '',
  neutral: styles.badgeNeutral ?? '',
}

const LEGEND_ITEMS: ReadonlyArray<{ status: MissionVisualStatus; label: string }> = [
  { status: 'merged', label: '已合并/完成' },
  { status: 'running', label: '运行中' },
  { status: 'pr_open', label: 'PR 已开' },
  { status: 'draft', label: 'Draft' },
  { status: 'failed', label: '失败' },
  { status: 'skipped', label: '已跳过' },
  { status: 'pending', label: '待派发' },
]

function nodeStatusClass(vs: MissionVisualStatus): string {
  switch (vs) {
    case 'failed':
      return styles.statusFailed ?? ''
    case 'running':
      return styles.statusRunning ?? ''
    case 'skipped':
      return styles.statusSkipped ?? ''
    case 'pending':
      return styles.statusPending ?? ''
    default:
      return ''
  }
}

export function MissionDagGraph({
  stages,
  selectedStageId,
  onSelectStage,
  onClearSelection,
}: MissionDagGraphProps): ReactNode {
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const [hoveredStageId, setHoveredStageId] = useState<string | null>(null)
  const [zoom, setZoom] = useState(1)

  const layout = useMemo(() => computeMissionDagLayout(stages), [stages])
  const outgoingSet = useMemo(() => new Set(layout.edges.map(e => e.from)), [layout.edges])

  const focusId = hoveredStageId ?? selectedStageId
  const chain = useMemo(
    () => (focusId !== null ? getMissionDependencyChain(stages, focusId) : null),
    [stages, focusId],
  )
  const hoveredStage = useMemo(
    () => (hoveredStageId !== null ? stages.find(s => s.id === hoveredStageId) : undefined),
    [stages, hoveredStageId],
  )

  const handleFitCanvas = useCallback((): void => {
    const viewport = viewportRef.current
    if (viewport === null || layout.totalW <= 0 || layout.totalH <= 0) {
      setZoom(1)
      return
    }
    const availW = Math.max(240, viewport.clientWidth - 64)
    const availH = Math.max(180, viewport.clientHeight - 86)
    const scale = Math.min(availW / layout.totalW, availH / layout.totalH)
    const clamped = Math.max(0.55, Math.min(1.05, Math.round(scale * 20) / 20))
    setZoom(clamped)
  }, [layout.totalH, layout.totalW])

  if (layout.layers.length === 0) {
    return (
      <div className={styles.dagShell} data-testid="mission-dag-graph">
        <div className={styles.empty}>当前 Mission 尚未定义多阶段 DAG。</div>
      </div>
    )
  }

  return (
    <div className={styles.dagShell} data-testid="mission-dag-graph">
      {hoveredStage !== undefined && chain !== null ? (
        <div className={styles.chainHint} data-testid="mission-dag-chain-hint" role="status">
          {hoveredStage.title} — 上游依赖 {chain.upstreamCount} · 下游影响 {chain.downstreamCount}
        </div>
      ) : null}

      <div
        ref={viewportRef}
        className={styles.canvasViewport}
        onClick={() => onClearSelection?.()}
      >
        <div
          className={styles.canvasScaleBox}
          style={{
            width: Math.round(layout.totalW * zoom) + 64,
            height: Math.round(layout.totalH * zoom) + 82,
          }}
        >
          <div className={styles.canvasInner} style={{ transform: `scale(${zoom})` }}>
            <div
              className={styles.dagStage}
              data-testid="mission-dag-layers"
              style={{ width: layout.totalW, height: layout.totalH }}
            >
              {layout.columns.map(col => {
                const colTitle =
                  col.idx === 0
                    ? '第 1 阶段 · 入口'
                    : col.idx === layout.columns.length - 1 && layout.columns.length > 1
                      ? `第 ${col.idx + 1} 阶段 · 汇聚`
                      : `第 ${col.idx + 1} 阶段`
                const parallelLabel = col.count > 1 ? `并行 ${col.count}` : '1 项'
                return (
                  <div
                    key={col.idx}
                    className={styles.dagColBg}
                    data-testid={`mission-dag-layer-${col.idx}`}
                    style={{ left: col.x, top: col.y, width: col.w, height: col.h }}
                  >
                    <div className={styles.dagColHead}>
                      <span>{colTitle}</span>
                      <span className={styles.colCount}>{parallelLabel}</span>
                    </div>
                  </div>
                )
              })}

              <svg
                className={styles.dagSvg}
                width={layout.totalW}
                height={layout.totalH}
                aria-hidden="true"
                data-testid="mission-dag-edges"
              >
                {layout.edges.map(edge => {
                  const isHighlighted = chain !== null && chain.activeEdges.has(edge.id)
                  const isDimmed = chain !== null && !isHighlighted
                  let stateCls = ''
                  if (edge.sourceStatus === 'failed' || edge.targetStatus === 'failed') {
                    stateCls = styles.edgeErr ?? ''
                  } else if (edge.targetStatus === 'running' || edge.targetStatus === 'pr_open') {
                    stateCls = styles.edgeActive ?? ''
                  } else if (
                    edge.sourceStatus === 'merged' ||
                    edge.sourceStatus === 'completed' ||
                    edge.sourceStatus === 'skipped'
                  ) {
                    stateCls = styles.edgeDone ?? ''
                  }
                  const cls = [
                    styles.dagEdge,
                    stateCls,
                    isHighlighted ? styles.edgeHighlighted : '',
                    isDimmed ? styles.edgeDimmed : '',
                  ]
                    .filter(Boolean)
                    .join(' ')
                  return (
                    <path
                      key={edge.id}
                      className={cls}
                      data-testid={`mission-dag-edge-${edge.from}->${edge.to}`}
                      data-highlighted={isHighlighted ? 'true' : 'false'}
                      data-dimmed={isDimmed ? 'true' : 'false'}
                      d={buildDagEdgePath(edge)}
                    />
                  )
                })}
              </svg>

              {stages.map(stage => {
                const pos = layout.positions.get(stage.id)
                if (pos === undefined) return null
                const vs = effectiveVisualStatus(stage)
                const badge = stageNodeBadge(stage)
                const isSelected = selectedStageId === stage.id
                const isRelated = chain !== null && chain.relatedNodes.has(stage.id)
                const isHighlighted = focusId !== null && isRelated && !isSelected
                const isDimmed = chain !== null && !isRelated
                const hasIn = stage.dependsOn.length > 0
                const hasOut = outgoingSet.has(stage.id)
                const duration = formatStageDuration(stage)

                const cls = [
                  styles.dagNode,
                  nodeStatusClass(vs),
                  isSelected ? styles.dagNodeSelected : '',
                  isHighlighted ? styles.dagNodeHighlighted : '',
                  isDimmed ? styles.dagNodeDimmed : '',
                ]
                  .filter(Boolean)
                  .join(' ')

                return (
                  <button
                    key={stage.id}
                    type="button"
                    className={cls}
                    data-testid={`mission-stage-${stage.id}`}
                    data-visual-status={vs}
                    data-selected={isSelected ? 'true' : 'false'}
                    data-highlighted={isHighlighted ? 'true' : 'false'}
                    data-dimmed={isDimmed ? 'true' : 'false'}
                    style={{ left: pos.x, top: pos.y, width: pos.w, height: pos.h }}
                    title={stage.title}
                    aria-pressed={isSelected}
                    onMouseEnter={() => setHoveredStageId(stage.id)}
                    onMouseLeave={() =>
                      setHoveredStageId(prev => (prev === stage.id ? null : prev))
                    }
                    onClick={ev => {
                      ev.stopPropagation()
                      onSelectStage(stage.id)
                    }}
                  >
                    {hasIn ? (
                      <span
                        className={`${styles.nodePort} ${styles.nodePortIn}`}
                        aria-hidden="true"
                      />
                    ) : null}
                    {hasOut ? (
                      <span
                        className={`${styles.nodePort} ${styles.nodePortOut}`}
                        aria-hidden="true"
                      />
                    ) : null}
                    <span className={styles.nodeIcon}>
                      <MissionStatusIcon status={vs} />
                    </span>
                    <span className={styles.nodeBody}>
                      <span className={styles.nodeTitle}>{stage.title}</span>
                      <span className={styles.nodeSub}>
                        <span className={`${styles.nodeBadge} ${BADGE_CLASS[badge.tone]}`}>
                          {badge.text}
                        </span>
                        <span className={styles.nodeDur}>{duration}</span>
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      </div>

      <div className={styles.canvasHud} aria-label="图例">
        {LEGEND_ITEMS.map(item => (
          <span key={item.status} className={styles.legendItem}>
            <MissionStatusIcon status={item.status} size={14} />
            <span>{item.label}</span>
          </span>
        ))}
      </div>

      <div className={styles.zoomHud} aria-label="缩放控制">
        <button
          type="button"
          className={styles.zoomBtn}
          data-testid="mission-dag-zoom-out"
          title="缩小"
          onClick={() => setZoom(z => Math.max(0.5, Math.round((z - 0.1) * 10) / 10))}
        >
          −
        </button>
        <span className={styles.zoomVal} data-testid="mission-dag-zoom-val">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          className={styles.zoomBtn}
          data-testid="mission-dag-zoom-in"
          title="放大"
          onClick={() => setZoom(z => Math.min(1.5, Math.round((z + 0.1) * 10) / 10))}
        >
          +
        </button>
        <button
          type="button"
          className={styles.zoomBtn}
          data-testid="mission-dag-zoom-fit"
          title="自适应画布"
          onClick={handleFitCanvas}
        >
          自适应
        </button>
      </div>
    </div>
  )
}
