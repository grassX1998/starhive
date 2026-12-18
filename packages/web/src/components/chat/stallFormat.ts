import type { ChatStallLevel } from '@starhive/protocol'

export interface StallActivityFields {
  turnState?: string
  stallLevel?: ChatStallLevel
  runningSince?: string
  lastActivityAt?: string
  stalledSince?: string
  activeToolSummary?: string
  stallMutedTurnId?: string
}

/** 判定当前会话/任务是否处于运行态疑似卡死（warn 或 critical）。 */
export function isStallWarning(input: Pick<StallActivityFields, 'turnState' | 'stallLevel'>): boolean {
  return input.turnState === 'running' && (input.stallLevel === 'warn' || input.stallLevel === 'critical')
}

/** 判定当前会话是否应展示头部「疑似卡死」非阻塞提示横幅（未被当前轮静音）。 */
export function isStallBannerVisible(
  input: Pick<StallActivityFields, 'turnState' | 'stallLevel' | 'stallMutedTurnId'>,
): boolean {
  if (!isStallWarning(input)) return false
  return !(input.stallMutedTurnId !== undefined && input.stallMutedTurnId.length > 0)
}

/** 计算自最近实质性活跃以来的静默分钟数（有效时间戳且已静默时至少返回 1）。 */
export function computeSilentMinutes(
  input: Pick<StallActivityFields, 'lastActivityAt' | 'runningSince' | 'stalledSince'>,
  nowMs: number = Date.now(),
): number | undefined {
  const iso = input.lastActivityAt ?? input.runningSince ?? input.stalledSince
  if (iso === undefined) return undefined
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return undefined
  const diffMs = Math.max(0, nowMs - ts)
  return Math.max(1, Math.floor(diffMs / 60_000))
}

/** 构造侧边栏 tooltip 与任务卡片悬浮提示文案。 */
export function formatStallTooltip(
  input: Pick<StallActivityFields, 'lastActivityAt' | 'runningSince' | 'stalledSince' | 'activeToolSummary'>,
  nowMs: number = Date.now(),
): string {
  const mins = computeSilentMinutes(input, nowMs)
  const tool = input.activeToolSummary?.trim()
  const detail = tool !== undefined && tool.length > 0 ? `等待工具：${tool}` : '等待模型响应'
  if (mins === undefined) return `疑似卡死（${detail}）`
  return `疑似卡死 · 已静默 ${mins} 分钟（${detail}）`
}

/** 构造 Bot 状态板任务卡片紧凑警告徽章文案（如「已静默 8m」）。 */
export function formatStallBadgeLabel(
  input: Pick<StallActivityFields, 'lastActivityAt' | 'runningSince' | 'stalledSince'>,
  nowMs: number = Date.now(),
): string {
  const mins = computeSilentMinutes(input, nowMs)
  return mins === undefined ? '疑似卡死' : `已静默 ${mins}m`
}
