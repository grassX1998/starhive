import type { ChatSummary, MissionStage, MissionStageStatus } from '@starhive/protocol'

export type MissionVisualStatus = MissionStageStatus | 'draft'

export type MissionBadgeTone = 'ok' | 'run' | 'draft' | 'err' | 'warn' | 'neutral'

export interface MissionDagColumn {
  idx: number
  x: number
  y: number
  w: number
  h: number
  count: number
}

export interface MissionDagNodePosition {
  x: number
  y: number
  w: number
  h: number
  colIdx: number
  rowIdx: number
}

export interface MissionDagEdge {
  id: string
  from: string
  to: string
  x1: number
  y1: number
  x2: number
  y2: number
  colSpan: number
  sourceStatus: MissionStageStatus
  targetStatus: MissionStageStatus
}

export interface MissionDagLayout {
  layers: MissionStage[][]
  columns: MissionDagColumn[]
  positions: Map<string, MissionDagNodePosition>
  edges: MissionDagEdge[]
  totalW: number
  totalH: number
}

export interface MissionDependencyChain {
  relatedNodes: Set<string>
  activeEdges: Set<string>
  upstreamCount: number
  downstreamCount: number
}

const NODE_W = 244
const NODE_H = 58
const COL_HEADER_H = 26
const COL_PAD_TOP = 8
const COL_PAD_BOTTOM = 10
const ROW_GAP = 16
const COL_GAP = 76

/** 按依赖关系对阶段做拓扑分层（Level 0 = 入口阶段，Level k = max(上游层级) + 1）。 */
export function computeMissionStageLevels(stages: readonly MissionStage[]): MissionStage[][] {
  if (stages.length === 0) return []
  const byId = new Map<string, MissionStage>()
  for (const s of stages) byId.set(s.id, s)
  const memo = new Map<string, number>()
  const visiting = new Set<string>()
  const depthOf = (id: string): number => {
    const cached = memo.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return 0
    visiting.add(id)
    const stage = byId.get(id)
    let depth = 0
    if (stage !== undefined) {
      for (const depId of stage.dependsOn) {
        if (byId.has(depId)) {
          depth = Math.max(depth, depthOf(depId) + 1)
        }
      }
    }
    visiting.delete(id)
    memo.set(id, depth)
    return depth
  }
  const layers = new Map<number, MissionStage[]>()
  for (const stage of stages) {
    const level = depthOf(stage.id)
    const bucket = layers.get(level) ?? []
    bucket.push(stage)
    layers.set(level, bucket)
  }
  return [...layers.entries()].sort((a, b) => a[0] - b[0]).map(([, list]) => list)
}

export function effectiveVisualStatus(stage: MissionStage): MissionVisualStatus {
  if (stage.status === 'pr_open' && stage.artifacts?.prDraft === true) {
    return 'draft'
  }
  return stage.status
}

export function missionVisualStatusLabel(visualStatus: MissionVisualStatus): string {
  switch (visualStatus) {
    case 'pending':
      return '待派发'
    case 'running':
      return '运行中'
    case 'pr_open':
      return 'PR 已开'
    case 'draft':
      return 'Draft PR'
    case 'merged':
      return '已合并'
    case 'completed':
      return '已完成'
    case 'paused':
      return '已暂停'
    case 'failed':
      return '失败'
    case 'skipped':
      return '已跳过'
  }
}

export function stageNodeBadge(stage: MissionStage): { text: string; tone: MissionBadgeTone } {
  const vs = effectiveVisualStatus(stage)
  const art = stage.artifacts
  if (art?.prNumber !== undefined) {
    if (vs === 'merged') return { text: `PR #${art.prNumber} · 已合并`, tone: 'ok' }
    if (vs === 'draft') return { text: `PR #${art.prNumber} · Draft`, tone: 'draft' }
    if (vs === 'failed') return { text: `PR #${art.prNumber} · CI 失败`, tone: 'err' }
    return { text: `PR #${art.prNumber} · Open`, tone: 'run' }
  }
  const toneMap: Record<MissionVisualStatus, MissionBadgeTone> = {
    merged: 'ok',
    completed: 'ok',
    running: 'run',
    pr_open: 'run',
    draft: 'draft',
    failed: 'err',
    paused: 'warn',
    skipped: 'neutral',
    pending: 'neutral',
  }
  return { text: missionVisualStatusLabel(vs), tone: toneMap[vs] }
}

export function formatStageDuration(stage: MissionStage, nowMs?: number): string {
  if (!stage.startedAt) return '—'
  const start = Date.parse(stage.startedAt)
  if (Number.isNaN(start)) return '—'
  const end = stage.completedAt ? Date.parse(stage.completedAt) : (nowMs ?? Date.now())
  if (Number.isNaN(end) || end < start) return '—'
  const totalSec = Math.max(0, Math.floor((end - start) / 1000))
  const hours = Math.floor(totalSec / 3600)
  const minutes = Math.floor((totalSec % 3600) / 60)
  const seconds = totalSec % 60
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`
  return `${seconds}s`
}

export function formatStageTimeShort(iso: string | undefined): string | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return null
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 计算 GitHub Actions 紧凑胶囊风横向 DAG 坐标与贝塞尔连线端点。 */
export function computeMissionDagLayout(stages: readonly MissionStage[]): MissionDagLayout {
  const layers = computeMissionStageLevels(stages)
  const byId = new Map<string, MissionStage>(stages.map(s => [s.id, s]))

  const maxRows = Math.max(1, ...layers.map(l => l.length))
  const maxColumnContentH = maxRows * NODE_H + (maxRows - 1) * ROW_GAP
  const totalColH = COL_HEADER_H + COL_PAD_TOP + maxColumnContentH + COL_PAD_BOTTOM

  const columns: MissionDagColumn[] = []
  const positions = new Map<string, MissionDagNodePosition>()

  layers.forEach((layerStages, colIdx) => {
    const colX = colIdx * (NODE_W + COL_GAP)
    const layerH = layerStages.length * NODE_H + (layerStages.length - 1) * ROW_GAP
    const startY = COL_HEADER_H + COL_PAD_TOP + Math.round((maxColumnContentH - layerH) / 2)

    columns.push({
      idx: colIdx,
      x: colX,
      y: 0,
      w: NODE_W,
      h: totalColH,
      count: layerStages.length,
    })

    layerStages.forEach((stage, rowIdx) => {
      positions.set(stage.id, {
        x: colX,
        y: startY + rowIdx * (NODE_H + ROW_GAP),
        w: NODE_W,
        h: NODE_H,
        colIdx,
        rowIdx,
      })
    })
  })

  const totalW = layers.length * NODE_W + Math.max(0, layers.length - 1) * COL_GAP
  const totalH = totalColH

  const edges: MissionDagEdge[] = []
  for (const stage of stages) {
    const target = positions.get(stage.id)
    if (!target) continue
    for (const depId of stage.dependsOn) {
      const source = positions.get(depId)
      if (!source) continue
      const depStage = byId.get(depId)
      edges.push({
        id: `${depId}->${stage.id}`,
        from: depId,
        to: stage.id,
        x1: source.x + source.w,
        y1: source.y + source.h / 2,
        x2: target.x,
        y2: target.y + target.h / 2,
        colSpan: target.colIdx - source.colIdx,
        sourceStatus: depStage ? depStage.status : 'pending',
        targetStatus: stage.status,
      })
    }
  }

  return { layers, columns, positions, edges, totalW, totalH }
}

/** 构造平滑三次贝塞尔连线路径；跨列且接近水平时轻微向上弯曲避免穿透中间节点。 */
export function buildDagEdgePath(edge: MissionDagEdge): string {
  const dx = Math.max(36, (edge.x2 - edge.x1) * 0.48)
  if (edge.colSpan > 1 && Math.abs(edge.y1 - edge.y2) < 28) {
    const lift = -38
    return `M ${edge.x1} ${edge.y1} C ${edge.x1 + dx} ${edge.y1 + lift}, ${edge.x2 - dx} ${edge.y2 + lift}, ${edge.x2} ${edge.y2}`
  }
  return `M ${edge.x1} ${edge.y1} C ${edge.x1 + dx} ${edge.y1}, ${edge.x2 - dx} ${edge.y2}, ${edge.x2} ${edge.y2}`
}

/** 计算指定节点的全链路上下游依赖节点集合与边集合，用于 Hover / 选中高亮。 */
export function getMissionDependencyChain(
  stages: readonly MissionStage[],
  rootId: string,
): MissionDependencyChain {
  const byId = new Map<string, MissionStage>(stages.map(s => [s.id, s]))
  const downstream = new Map<string, string[]>(stages.map(s => [s.id, []]))
  for (const s of stages) {
    for (const dep of s.dependsOn) {
      downstream.get(dep)?.push(s.id)
    }
  }

  const ancestors = new Set<string>()
  const descendants = new Set<string>()
  const activeEdges = new Set<string>()

  const walkUp = (id: string): void => {
    const node = byId.get(id)
    if (!node) return
    for (const dep of node.dependsOn) {
      if (!byId.has(dep)) continue
      activeEdges.add(`${dep}->${id}`)
      if (!ancestors.has(dep)) {
        ancestors.add(dep)
        walkUp(dep)
      }
    }
  }

  const walkDown = (id: string): void => {
    for (const child of downstream.get(id) ?? []) {
      activeEdges.add(`${id}->${child}`)
      if (!descendants.has(child)) {
        descendants.add(child)
        walkDown(child)
      }
    }
  }

  walkUp(rootId)
  walkDown(rootId)

  return {
    relatedNodes: new Set<string>([rootId, ...ancestors, ...descendants]),
    activeEdges,
    upstreamCount: ancestors.size,
    downstreamCount: descendants.size,
  }
}

/** 汇集当前所有非归档会话 ID，供 MissionBoard 判断子任务是否仍在活跃会话列表中。 */
export function collectActiveChatIds(
  activeChats: readonly ChatSummary[],
  knownChats?: readonly ChatSummary[],
  allProjectChats?: Record<string, ChatSummary[]>,
  allDeviceChats?: Record<string, ChatSummary[]>,
): Set<string> {
  const ids = new Set<string>()
  for (const c of activeChats) ids.add(c.chatId)
  if (knownChats !== undefined) {
    for (const c of knownChats) if (c.archived !== true) ids.add(c.chatId)
  }
  if (allProjectChats !== undefined) {
    for (const list of Object.values(allProjectChats)) {
      for (const c of list) if (c.archived !== true) ids.add(c.chatId)
    }
  }
  if (allDeviceChats !== undefined) {
    for (const list of Object.values(allDeviceChats)) {
      for (const c of list) if (c.archived !== true) ids.add(c.chatId)
    }
  }
  return ids
}
