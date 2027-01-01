import {
  isBotUiWorkspacePath,
  isHiddenDeviceWorkspacePath,
  isMissionStageSatisfied,
  type ChatSummary,
  type MissionAcceptanceCriterion,
  type MissionPhase,
  type MissionProgress,
  type MissionStage,
  type MissionStageStatus,
  type MissionStageWorkspaceTarget,
  type MissionTimeGate,
  type MissionVerificationPolicy,
  type MissionVerifyTier,
} from '@starhive/protocol'

const BOILERPLATE_PREFIXES: readonly RegExp[] = [
  /^请先完整阅读[^\n。！!?？]*[。！!?？\n]*/i,
  /^请先阅读[^\n。！!?？]*[。！!?？\n]*/i,
  /^你正在执行[^\n。！!?？]*[。！!?？\n]*/i,
  /^背景[：:][^\n]*\n*/i,
  /^上下文[：:][^\n]*\n*/i,
  /^要求[：:][^\n]*\n*/i,
]

export interface ExtractedStageObjective {
  text: string
  source: 'description' | 'prompt_extracted'
}

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

/** 将 ISO 时间戳格式化为紧凑可读时间（MM-DD HH:mm）。 */
export function formatShortTimeLabel(iso?: string): string | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return null
  const d = new Date(ms)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

/** 格式化 `time_gate` 规则摘要（notBefore / allowedWindow / timezone / daysOfWeek）。 */
export function formatTimeGateRuleSummary(timeGate?: MissionTimeGate): string {
  if (timeGate === undefined) return '时间门禁'
  const parts: string[] = []
  if (timeGate.notBefore !== undefined) {
    parts.push(`不早于 ${formatShortTimeLabel(timeGate.notBefore) ?? timeGate.notBefore}`)
  }
  if (timeGate.allowedWindow !== undefined) {
    const win = timeGate.allowedWindow
    const hh = (h: number) => `${String(h).padStart(2, '0')}:00`
    const tz = win.timezone ?? 'UTC'
    const days =
      win.daysOfWeek !== undefined && win.daysOfWeek.length > 0
        ? `（${win.daysOfWeek.map(d => WEEKDAY_LABELS[d] ?? String(d)).join('、')}）`
        : ''
    parts.push(`窗口 ${hh(win.startHour)}–${hh(win.endHour)} ${tz}${days}`)
  }
  return parts.join(' · ') || '时间门禁'
}

/** 格式化 `time_gate` 节点的紧凑等待时间提示。 */
export function formatTimeGateWaitHint(
  stage: Pick<MissionStage, 'kind' | 'status' | 'timeGate' | 'waitingUntil'>,
): string | null {
  if (stage.kind !== 'time_gate') return null
  if (stage.status === 'completed') return '已放行'
  if (stage.status === 'skipped') return '已跳过'
  const untilLabel = formatShortTimeLabel(stage.waitingUntil)
  if (untilLabel !== null) return `等待至 ${untilLabel}`
  if (stage.timeGate !== undefined) return formatTimeGateRuleSummary(stage.timeGate)
  return '等待到点'
}

/** 格式化 `INPLACE_LOCKED` 退避阶段的紧凑等待提示。 */
export function formatInplaceBackoffHint(
  stage: Pick<MissionStage, 'status' | 'waitingHolderChatId' | 'waitingUntil'>,
): string | null {
  if (stage.status !== 'pending' || !stage.waitingHolderChatId) return null
  const retryLabel = formatShortTimeLabel(stage.waitingUntil)
  return retryLabel !== null
    ? `等待写锁释放（持锁 ${stage.waitingHolderChatId}），兜底重试 ${retryLabel}`
    : `等待写锁释放（持锁 ${stage.waitingHolderChatId}）`
}

/**
 * 提取阶段节点的简明任务目标：
 * - 优先使用 `stage.description`；
 * - 否则从 `stage.prompt` 智能清洗常见模板前缀与代码块，提取核心目标句。
 */
export function extractStageObjective(
  stage: Pick<MissionStage, 'title' | 'description' | 'prompt' | 'kind' | 'timeGate'>,
): ExtractedStageObjective {
  const desc = stage.description?.trim()
  if (desc !== undefined && desc.length > 0) {
    return { text: desc, source: 'description' }
  }
  if (stage.kind === 'time_gate') {
    const reason = stage.timeGate?.reason?.trim()
    return {
      text: reason && reason.length > 0 ? reason : formatTimeGateRuleSummary(stage.timeGate),
      source: 'prompt_extracted',
    }
  }
  let raw = (stage.prompt ?? '').replace(/\r\n/g, '\n').trim()
  raw = raw.replace(/```[\s\S]*?```/g, ' ').replace(/^#+\s*/gm, '')
  let changed = true
  while (changed) {
    changed = false
    for (const re of BOILERPLATE_PREFIXES) {
      const next = raw.replace(re, '').trim()
      if (next !== raw) {
        raw = next
        changed = true
      }
    }
  }
  const tagged = raw.match(/(?:本阶段目标|核心目标|目标|任务|核心改动)[：:]\s*([^\n]+)/)
  let candidate = tagged?.[1]
    ? tagged[1].trim()
    : raw
        .split(/\n+/)
        .map(s => s.replace(/^[-*•\d.]+\s*/, '').trim())
        .find(Boolean) ?? ''
  if (candidate.length > 96) {
    const cut = candidate.slice(0, 96)
    const punct = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('；'), cut.lastIndexOf('. '))
    candidate = punct > 32 ? cut.slice(0, punct + 1) : `${cut}…`
  }
  return { text: candidate || stage.title, source: 'prompt_extracted' }
}

/** 格式化阶段耗时（ISO 时间戳 -> `45s` / `18m` / `1h24m`）。 */
export function formatStageDuration(
  startedAt?: string,
  completedAt?: string,
  nowMs: number = Date.now(),
): string | null {
  if (!startedAt) return null
  const startMs = Date.parse(startedAt)
  if (Number.isNaN(startMs)) return null
  const parsedEnd = completedAt ? Date.parse(completedAt) : nowMs
  const endMs = Number.isNaN(parsedEnd) ? nowMs : parsedEnd
  const sec = Math.max(1, Math.round((endMs - startMs) / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m`
  return `${Math.floor(min / 60)}h${min % 60}m`
}

const MISSION_PHASE_LABELS: Record<MissionPhase, string> = {
  planning: '规划中', running: '执行中', waiting_trigger: '等待推进',
  waiting_decision: '待决策', paused: '已暂停', completed: '已完成', cancelled: '已取消',
}

export function missionPhaseLabel(phase: MissionPhase): string {
  return MISSION_PHASE_LABELS[phase]
}

const MISSION_STAGE_STATUS_LABELS: Record<MissionStageStatus, string> = {
  pending: '待派发', running: '执行中', pr_open: 'PR 已开', merged: '已合并',
  completed: '已完成', paused: '已暂停', failed: '失败', skipped: '已跳过',
}

export function missionStageStatusLabel(status: MissionStageStatus): string {
  return MISSION_STAGE_STATUS_LABELS[status]
}

export type SemanticTone = 'run' | 'ok' | 'warn' | 'err' | 'skip' | 'idle'

const STAGE_STATUS_TONES: Record<MissionStageStatus, SemanticTone> = {
  pending: 'idle', running: 'run', pr_open: 'run', merged: 'ok',
  completed: 'ok', paused: 'warn', failed: 'err', skipped: 'skip',
}

export function stageStatusTone(status: MissionStageStatus): SemanticTone {
  return STAGE_STATUS_TONES[status]
}

const MISSION_PHASE_TONES: Record<MissionPhase, SemanticTone> = {
  planning: 'idle', running: 'run', waiting_trigger: 'run',
  waiting_decision: 'warn', paused: 'warn', completed: 'ok', cancelled: 'idle',
}

export function missionPhaseTone(phase: MissionPhase): SemanticTone {
  return MISSION_PHASE_TONES[phase]
}

/** 格式化侧栏/列表用的 Mission 轻量进度徽标。 */
export function formatMissionBadge(progress: MissionProgress): {
  label: string
  tone: 'run' | 'ok' | 'warn' | 'err' | 'neutral'
} {
  const done = progress.doneStages ?? progress.doneMilestones
  const total = progress.totalStages ?? progress.totalMilestones
  const ratio = total > 0 ? `${done}/${total}` : ''
  if (progress.phase === 'completed') {
    return { label: ratio ? `Mission 完成 ${ratio}` : 'Mission 完成', tone: 'ok' }
  }
  if (progress.phase === 'cancelled') {
    return { label: 'Mission 已取消', tone: 'neutral' }
  }
  if ((progress.failedStages ?? 0) > 0) {
    return { label: ratio ? `Mission 失败 ${ratio}` : 'Mission 失败', tone: 'err' }
  }
  if (progress.phase === 'paused' || (progress.pausedStages ?? 0) > 0) {
    return { label: ratio ? `Mission 暂停 ${ratio}` : 'Mission 暂停', tone: 'warn' }
  }
  if (progress.phase === 'waiting_trigger') {
    return { label: ratio ? `等待触发 ${ratio}` : '等待触发', tone: 'run' }
  }
  if (progress.phase === 'running') {
    return { label: ratio ? `Mission ${ratio}` : 'Mission 执行中', tone: 'run' }
  }
  return { label: ratio ? `Mission ${ratio}` : 'Mission', tone: 'neutral' }
}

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

/** 选取默认聚焦的阶段（卡点 > 进行中 > 首阶段）。 */
export function pickFocusStageId(stages: readonly MissionStage[]): string | null {
  const blocker = stages.find(s => s.status === 'paused' || s.status === 'failed')
  if (blocker !== undefined) return blocker.id
  const active = stages.find(s => s.status === 'pr_open' || s.status === 'running')
  if (active !== undefined) return active.id
  return stages[0]?.id ?? null
}

export type StagePrTagInfo =
  | { kind: 'pr'; text: string; tone: 'merged' | 'open' | 'conflict' | 'neutral'; url?: string }
  | { kind: 'status'; text: string }

export function getStagePrTag(stage: MissionStage): StagePrTagInfo {
  const a = stage.artifacts
  if (a?.prNumber !== undefined) {
    const st = (a.prState ?? '').toUpperCase()
    const urlProp = a.prUrl ? { url: a.prUrl } : {}
    if (st === 'MERGED') {
      return { kind: 'pr', text: `#${a.prNumber}`, tone: 'merged', ...urlProp }
    }
    if (st === 'CONFLICT') {
      return { kind: 'pr', text: `#${a.prNumber} 冲突`, tone: 'conflict', ...urlProp }
    }
    if (st === 'OPEN') {
      return { kind: 'pr', text: `#${a.prNumber} Open`, tone: 'open', ...urlProp }
    }
    return { kind: 'pr', text: `#${a.prNumber}`, tone: 'neutral', ...urlProp }
  }
  return { kind: 'status', text: missionStageStatusLabel(stage.status) }
}

export type DagEdgeTone = 'idle' | 'ok' | 'run' | 'warn' | 'err'

export function computeDagEdgeStyle(
  upstream: MissionStage,
  stage: MissionStage,
): { tone: DagEdgeTone; flowing: boolean } {
  if (stage.status === 'running' || stage.status === 'pr_open') {
    return { tone: 'run', flowing: isMissionStageSatisfied(upstream) }
  }
  if (stage.status === 'paused' || upstream.status === 'paused') {
    return { tone: 'warn', flowing: false }
  }
  if (stage.status === 'failed' || upstream.status === 'failed') {
    return { tone: 'err', flowing: false }
  }
  if (isMissionStageSatisfied(upstream)) {
    return { tone: 'ok', flowing: false }
  }
  return { tone: 'idle', flowing: false }
}

export interface ComputedDagEdge {
  key: string
  d: string
  x2: number
  y2: number
  tone: DagEdgeTone
  flowing: boolean
  related: boolean
  dim: boolean
}

/** 测量画布内各阶段节点的 DOM 坐标并生成自上而下的 SVG 贝塞尔连线集合。 */
export function measureVerticalDagEdges(
  canvas: HTMLElement,
  stages: readonly MissionStage[],
  activeStageId: string | null,
): { width: number; height: number; edges: ComputedDagEdge[] } {
  const cRect = canvas.getBoundingClientRect()
  const width = Math.max(1, cRect.width)
  const height = Math.max(1, cRect.height)
  const nodeMap = new Map<string, { x: number; top: number; bottom: number }>()
  canvas.querySelectorAll<HTMLElement>('[data-stage-id]').forEach(el => {
    const id = el.dataset.stageId
    if (!id) return
    const r = el.getBoundingClientRect()
    nodeMap.set(id, {
      x: r.left - cRect.left + r.width / 2,
      top: r.top - cRect.top,
      bottom: r.bottom - cRect.top,
    })
  })
  const byId = new Map(stages.map(s => [s.id, s]))
  const edges: ComputedDagEdge[] = []
  for (const stage of stages) {
    const to = nodeMap.get(stage.id)
    if (!to) continue
    for (const depId of stage.dependsOn) {
      const from = nodeMap.get(depId)
      const upstream = byId.get(depId)
      if (!from || !upstream) continue
      const x1 = from.x
      const y1 = from.bottom + 1
      const x2 = to.x
      const y2 = to.top - 4
      const dy = Math.max(18, (y2 - y1) * 0.55)
      const d = `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`
      const { tone, flowing } = computeDagEdgeStyle(upstream, stage)
      const related = activeStageId !== null && (activeStageId === stage.id || activeStageId === depId)
      edges.push({
        key: `${depId}->${stage.id}`,
        d,
        x2,
        y2,
        tone,
        flowing,
        related,
        dim: activeStageId !== null && !related,
      })
    }
  }
  return { width, height, edges }
}

/** 汇集当前所有非归档会话 ID，供 MissionBoard 判断子任务是否仍在活跃会话列表中。 */
export function collectActiveChatIds(
  activeChats: readonly ChatSummary[],
  knownChats?: readonly ChatSummary[],
  allProjectChats?: Readonly<Record<string, readonly ChatSummary[]>>,
  allDeviceChats?: Readonly<Record<string, readonly ChatSummary[]>>,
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

export interface MissionDeliveredPrItem {
  stageId: string
  stageTitle: string
  prNumber: number
  prState?: string
  prUrl?: string
  merged: boolean
}

export interface MissionDeliverySummary {
  prs: MissionDeliveredPrItem[]
  mergedCount: number
  skippedCount: number
  completedCount: number
}

/** 纯基于阶段快照派生已完成 Mission 的交付 PR 清单与跳过统计。 */
export function collectMissionDeliverySummary(
  stages: readonly MissionStage[],
): MissionDeliverySummary {
  const prs: MissionDeliveredPrItem[] = []
  let mergedCount = 0
  let skippedCount = 0
  let completedCount = 0
  for (const stage of stages) {
    if (stage.status === 'merged') mergedCount += 1
    else if (stage.status === 'skipped') skippedCount += 1
    else if (stage.status === 'completed') completedCount += 1

    const prNumber = stage.artifacts?.prNumber
    if (prNumber !== undefined) {
      const prState = stage.artifacts?.prState
      const merged =
        stage.status === 'merged' || (prState ?? '').toUpperCase() === 'MERGED'
      prs.push({
        stageId: stage.id,
        stageTitle: stage.title,
        prNumber,
        ...(prState !== undefined ? { prState } : {}),
        ...(stage.artifacts?.prUrl !== undefined ? { prUrl: stage.artifacts.prUrl } : {}),
        merged,
      })
    }
  }
  return { prs, mergedCount, skippedCount, completedCount }
}

export interface MissionVerifyRtmSummary {
  total: number
  met: number
  unmet: number
  waived: number
}

export interface MissionVerifyBannerSummary {
  status: 'verified_pass' | 'skipped' | 'standard'
  tier?: MissionVerifyTier
  summary?: string
  p2Count: number
  p3Count: number
  infoCount: number
  nonBlockingCount: number
  skipReason?: string
  rtm?: MissionVerifyRtmSummary
}

/** 汇总 Mission 终态验收结论（用于 MissionCompletionBanner 区分验收通过/豁免验收/人工待验收）。 */
export function collectMissionVerifySummary(
  stages: readonly MissionStage[],
  verificationPolicy?: MissionVerificationPolicy,
  acceptanceCriteria?: readonly MissionAcceptanceCriterion[],
): MissionVerifyBannerSummary {
  if (verificationPolicy?.mode === 'skip') {
    return {
      status: 'skipped',
      p2Count: 0,
      p3Count: 0,
      infoCount: 0,
      nonBlockingCount: 0,
      ...(verificationPolicy.skipReason !== undefined
        ? { skipReason: verificationPolicy.skipReason }
        : {}),
    }
  }
  const verifyStage = [...stages]
    .reverse()
    .find(s => s.kind === 'verify' && s.artifacts?.verifyResult !== undefined)
  const vr = verifyStage?.artifacts?.verifyResult
  if (vr !== undefined && vr.verdict === 'pass') {
    let p2Count = 0
    let p3Count = 0
    let infoCount = 0
    for (const f of vr.findings) {
      if (f.severity === 'P2') p2Count += 1
      else if (f.severity === 'P3') p3Count += 1
      else if (f.severity === 'info') infoCount += 1
    }
    const nonBlockingCount = p2Count + p3Count + infoCount
    const criteriaResults = vr.criteriaResults ?? []
    const total = Math.max(acceptanceCriteria?.length ?? 0, criteriaResults.length)
    let rtm: MissionVerifyRtmSummary | undefined
    if (total > 0) {
      let met = 0
      let unmet = 0
      let waived = 0
      for (const r of criteriaResults) {
        if (r.status === 'met') met += 1
        else if (r.status === 'unmet') unmet += 1
        else if (r.status === 'waived') waived += 1
      }
      rtm = { total, met, unmet, waived }
    }
    return {
      status: 'verified_pass',
      tier: vr.tier,
      summary: vr.summary,
      p2Count,
      p3Count,
      infoCount,
      nonBlockingCount,
      ...(rtm !== undefined ? { rtm } : {}),
    }
  }
  return { status: 'standard', p2Count: 0, p3Count: 0, infoCount: 0, nonBlockingCount: 0 }
}

export type StageWorkspaceBadgeTone = 'project' | 'deviceWs' | 'botUi'

export interface StageWorkspaceBadge {
  label: string
  tone: StageWorkspaceBadgeTone
  title: string
}

function projectDisplayName(projectPath: string): string {
  const normalized = projectPath.replace(/[\\/]+$/, '')
  const idx = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  const base = idx >= 0 ? normalized.slice(idx + 1) : normalized
  return base || '业务项目'
}

/** 归一化解析阶段的工作区目标（优先显式字段，兼容历史账本路径识别）。 */
export function resolveStageWorkspaceTarget(
  stage: Pick<MissionStage, 'workspaceTarget' | 'projectPath'>,
): MissionStageWorkspaceTarget {
  if (stage.workspaceTarget !== undefined) return stage.workspaceTarget
  if (isBotUiWorkspacePath(stage.projectPath)) return 'bot_ui'
  if (isHiddenDeviceWorkspacePath(stage.projectPath)) return 'device_workspace'
  return 'project'
}

/** 判断当前 Mission 是否涉及多工作区类型或多业务项目。 */
export function isCrossWorkspaceMission(
  stages: readonly Pick<MissionStage, 'workspaceTarget' | 'projectPath' | 'kind'>[],
): boolean {
  const projectPaths = new Set<string>()
  for (const stage of stages) {
    if (stage.kind === 'time_gate') continue
    const target = resolveStageWorkspaceTarget(stage)
    if (target !== 'project') return true
    const normalized = stage.projectPath.replace(/[\\/]+$/, '')
    if (normalized) projectPaths.add(normalized)
  }
  return projectPaths.size > 1
}

/**
 * 返回阶段节点与抽屉的工作区徽标：
 * - `bot_ui` -> 「Bot UI」
 * - `device_workspace` -> 「设备工作区」
 * - `project` -> 仅跨工作区/多项目 Mission 展示紧凑项目名，单项目保持极简。
 */
export function getStageWorkspaceTargetBadge(
  stage: Pick<MissionStage, 'workspaceTarget' | 'projectPath'>,
  isCrossWorkspace: boolean,
): StageWorkspaceBadge | null {
  const target = resolveStageWorkspaceTarget(stage)
  if (target === 'bot_ui') {
    return { label: 'Bot UI', tone: 'botUi', title: 'Bot UI 工作区（归属 Bot 私有目录）' }
  }
  if (target === 'device_workspace') {
    return { label: '设备工作区', tone: 'deviceWs', title: '设备工作区（托管内部目录）' }
  }
  if (!isCrossWorkspace) return null
  const name = projectDisplayName(stage.projectPath)
  return { label: name, tone: 'project', title: `业务项目：${name}` }
}

/**
 * 安全脱敏的工作区位置展示文案：
 * 严禁在前端裸露 `<brokerRoot>/state/...` 或 `<brokerRoot>/bot-workspaces/...` 物理路径。
 */
export function formatStageWorkspaceLocation(
  stage: Pick<MissionStage, 'workspaceTarget' | 'projectPath'>,
): string {
  const target = resolveStageWorkspaceTarget(stage)
  if (target === 'bot_ui') return 'Bot UI 工作区（归属 Bot 私有目录）'
  if (target === 'device_workspace') return '设备工作区（托管内部目录）'
  if (isBotUiWorkspacePath(stage.projectPath)) return 'Bot UI 工作区（归属 Bot 私有目录）'
  if (isHiddenDeviceWorkspacePath(stage.projectPath)) return '设备工作区（托管内部目录）'
  return projectDisplayName(stage.projectPath)
}

/** 格式化阶段执行模式与推进策略（如 `inplace · completed`）。 */
export function formatStageExecutionMode(
  stage: Pick<MissionStage, 'workspaceTarget' | 'projectPath' | 'workspaceMode' | 'advanceOn' | 'kind'>,
): string {
  const target = resolveStageWorkspaceTarget(stage)
  const mode =
    stage.workspaceMode ??
    (stage.kind === 'verify'
      ? 'readonly'
      : target === 'device_workspace' || target === 'bot_ui'
        ? 'inplace'
        : 'worktree')
  return `${mode} · ${stage.advanceOn}`
}

/** 详情抽屉底部下钻按钮的语义文案。 */
export function getStageOpenTaskLabel(
  stage: Pick<MissionStage, 'workspaceTarget' | 'projectPath'>,
): string {
  const target = resolveStageWorkspaceTarget(stage)
  if (target === 'bot_ui') return '打开 Bot UI 会话'
  if (target === 'device_workspace') return '打开设备任务会话'
  return '打开子任务会话'
}
