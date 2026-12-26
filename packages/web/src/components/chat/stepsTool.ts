import type { ChatToolItem } from '../../state/chat/types'

export type StepEntryStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed'

export interface StepEntry {
  title: string
  status: StepEntryStatus
}

export interface ParsedStepsPayload {
  steps: StepEntry[]
  total: number
  doneCount: number
  failedCount: number
  skippedCount: number
  inProgressStep?: StepEntry
}

export function isStepsToolName(name: string): boolean {
  const normalized = name.trim().toLowerCase()
  return normalized === 'update_steps' || normalized.endsWith('__update_steps')
}

export function isStepsToolItem(item: Pick<ChatToolItem, 'name' | 'toolKind'>): boolean {
  return item.toolKind === 'steps' || isStepsToolName(item.name)
}

function normalizeStepStatus(raw: unknown): StepEntryStatus {
  if (typeof raw !== 'string') return 'pending'
  const lower = raw.trim().toLowerCase()
  if (lower === 'done' || lower === 'completed') return 'done'
  if (lower === 'in_progress' || lower === 'inprogress') return 'in_progress'
  if (lower === 'skipped' || lower === 'cancelled' || lower === 'canceled') return 'skipped'
  if (lower === 'failed' || lower === 'error') return 'failed'
  return 'pending'
}

/** 解析 `update_steps` 工具入参中的步骤清单，支持五态（pending/in_progress/done/skipped/failed）。 */
export function parseStepsPayload(input: string | undefined): ParsedStepsPayload | null {
  if (input === undefined || input.trim() === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(input)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const rawSteps = Array.isArray(record.steps) ? record.steps : null
  if (rawSteps === null) return null

  const steps: StepEntry[] = []
  for (const entry of rawSteps) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const obj = entry as Record<string, unknown>
    const rawTitle =
      typeof obj.title === 'string'
        ? obj.title
        : typeof obj.content === 'string'
          ? obj.content
          : typeof obj.text === 'string'
            ? obj.text
            : ''
    const title = rawTitle.trim()
    if (title === '') continue
    steps.push({ title, status: normalizeStepStatus(obj.status) })
  }
  if (steps.length === 0) return null

  let doneCount = 0
  let failedCount = 0
  let skippedCount = 0
  let inProgressStep: StepEntry | undefined
  for (const step of steps) {
    if (step.status === 'done') doneCount += 1
    else if (step.status === 'failed') failedCount += 1
    else if (step.status === 'skipped') skippedCount += 1
    else if (step.status === 'in_progress' && inProgressStep === undefined) {
      inProgressStep = step
    }
  }
  return {
    steps,
    total: steps.length,
    doneCount,
    failedCount,
    skippedCount,
    ...(inProgressStep !== undefined ? { inProgressStep } : {}),
  }
}

export function formatStepsSummary(
  parsed: ParsedStepsPayload | null,
  fallbackSummary: string,
): string {
  if (parsed === null) {
    const trimmed = fallbackSummary.trim()
    if (trimmed !== '' && trimmed.toLowerCase() !== 'update_steps' && trimmed !== '调用工具 update_steps') {
      return trimmed
    }
    return '执行步骤'
  }
  const head = `执行步骤 · ${parsed.doneCount}/${parsed.total}`
  if (parsed.inProgressStep !== undefined) {
    return `${head} · ${parsed.inProgressStep.title}`
  }
  if (parsed.failedCount > 0) {
    return `${head} · ${parsed.failedCount} 项失败`
  }
  if (parsed.doneCount === parsed.total) {
    return `${head} · 全部完成`
  }
  return head
}
