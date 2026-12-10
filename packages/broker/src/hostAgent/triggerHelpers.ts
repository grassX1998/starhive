import {
  DEFAULT_TASK_TRIGGER_GRACE_SECONDS,
  MIN_TASK_TRIGGER_DELAY_SECONDS,
  taskTriggerConditionSchema,
  type TaskTriggerBaseline,
  type TaskTriggerCondition,
  type TaskTriggerEvent,
  type TaskTriggerSourceSnapshot,
  type TaskTriggerTargetRef,
} from '@starhive/protocol'

const MAX_RENDERED_CONTEXT_CHARS = 4_000

export interface TaskTriggerSignal {
  deviceId?: string
  chatId: string
  event: TaskTriggerEvent
  at?: string
}

function asStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined
}

function asNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function asRec(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : undefined
}

export function extractBaselineFromDetail(
  detail: Record<string, unknown>,
  nowIso: string,
): TaskTriggerBaseline {
  const remote = asRec(detail.remoteStatus)
  const pr = asRec(remote?.pr)
  const ci = asRec(remote?.ci)
  const delivery = asRec(detail.delivery)
  const lastSeq = asNum(detail.lastSeq)
  const turnState = asStr(detail.turnState)
  const prState = asStr(pr?.state)
  const ciState = asStr(ci?.state)
  const deliveryPhase = asStr(delivery?.phase)
  const archived = typeof detail.archived === 'boolean' ? detail.archived : undefined
  return {
    ...(lastSeq !== undefined ? { lastSeq } : {}),
    ...(turnState !== undefined ? { turnState } : {}),
    ...(prState !== undefined ? { prState } : {}),
    ...(ciState !== undefined ? { ciState } : {}),
    ...(deliveryPhase !== undefined ? { deliveryPhase } : {}),
    ...(archived !== undefined ? { archived } : {}),
    capturedAt: nowIso,
  }
}

export function buildSnapshotFromDetail(
  target: TaskTriggerTargetRef,
  event: TaskTriggerEvent,
  detail: Record<string, unknown>,
): TaskTriggerSourceSnapshot {
  const remote = asRec(detail.remoteStatus)
  const prObj = asRec(remote?.pr)
  const ciObj = asRec(remote?.ci)
  const prNum = asNum(prObj?.number)
  const prState = asStr(prObj?.state)
  const prUrl = asStr(prObj?.url)
  const ciState = asStr(ciObj?.state)
  const rawSummary = asStr(detail.lastAssistantText)
  const changedRaw = Array.isArray(detail.changedFiles)
    ? detail.changedFiles.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(0, 30)
    : undefined
  const title = asStr(detail.title) ?? target.chatId
  const projectPath = asStr(detail.projectPath)
  const branch = asStr(detail.branch)
  const baseRef = asStr(detail.baseRef)
  return {
    ...(target.deviceId !== undefined ? { deviceId: target.deviceId } : {}),
    chatId: target.chatId,
    title: title.slice(0, 200),
    ...(projectPath !== undefined ? { projectPath } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(baseRef !== undefined ? { baseRef } : {}),
    event,
    ...(prNum !== undefined && prState !== undefined
      ? { pr: { number: prNum, state: prState, ...(prUrl !== undefined ? { url: prUrl } : {}) } }
      : {}),
    ...(ciState !== undefined ? { ci: { state: ciState } } : {}),
    ...(rawSummary !== undefined ? { lastAssistantText: rawSummary.slice(0, 1500) } : {}),
    ...(changedRaw !== undefined && changedRaw.length > 0 ? { changedFiles: changedRaw } : {}),
  }
}

export function formatSnapshotBlock(snapshots: readonly TaskTriggerSourceSnapshot[]): string {
  if (snapshots.length === 0) return ''
  const parts = snapshots.map(snap => {
    const lines: string[] = [
      `- 任务：${snap.title} (${snap.deviceId !== undefined ? `${snap.deviceId}:` : ''}${snap.chatId}) | 事件：${snap.event}`,
    ]
    if (snap.branch !== undefined) lines.push(`  分支：${snap.branch}`)
    if (snap.pr !== undefined) {
      lines.push(`  PR：#${snap.pr.number} (${snap.pr.state})${snap.pr.url ? ` ${snap.pr.url}` : ''}`)
    }
    if (snap.ci !== undefined) lines.push(`  CI：${snap.ci.state}`)
    if (snap.changedFiles !== undefined && snap.changedFiles.length > 0) {
      lines.push(`  变更文件：${snap.changedFiles.slice(0, 15).join(', ')}`)
    }
    if (snap.lastAssistantText !== undefined) {
      lines.push(`  最新结论：${snap.lastAssistantText.slice(0, 600)}`)
    }
    return lines.join('\n')
  })
  const full = `【上游任务联动上下文】\n${parts.join('\n\n')}`
  return full.length > MAX_RENDERED_CONTEXT_CHARS
    ? `${full.slice(0, MAX_RENDERED_CONTEXT_CHARS - 20)}\n…(已截断)`
    : full
}

export function renderTriggerText(
  template: string,
  snapshots: readonly TaskTriggerSourceSnapshot[],
  includeSourceContext: boolean,
): string {
  const first = snapshots[0]
  const allBlock = formatSnapshotBlock(snapshots)
  const hasPlaceholder = /\{\{(source|sources)\.[a-zA-Z0-9_]+\}\}/.test(template)
  const replaced = template
    .replace(/\{\{source\.title\}\}/g, first?.title ?? '')
    .replace(/\{\{source\.chatId\}\}/g, first?.chatId ?? '')
    .replace(/\{\{source\.branch\}\}/g, first?.branch ?? '')
    .replace(/\{\{source\.event\}\}/g, first?.event ?? '')
    .replace(/\{\{source\.prUrl\}\}/g, first?.pr?.url ?? '')
    .replace(/\{\{source\.summary\}\}/g, first?.lastAssistantText ?? '')
    .replace(/\{\{sources\.all\}\}/g, allBlock)
  if (!includeSourceContext || snapshots.length === 0 || hasPlaceholder) {
    return replaced
  }
  return `${allBlock}\n\n${replaced}`
}

export function detectReconciledEvent(
  events: readonly TaskTriggerEvent[],
  detail: Record<string, unknown>,
  baseline?: TaskTriggerBaseline,
): TaskTriggerEvent | null {
  const remote = asRec(detail.remoteStatus)
  const pr = asRec(remote?.pr)
  const ci = asRec(remote?.ci)
  const delivery = asRec(detail.delivery)
  const prState = asStr(pr?.state)
  const ciState = asStr(ci?.state)
  const deliveryPhase = asStr(delivery?.phase)
  const turnState = asStr(detail.turnState)
  const lastSeq = asNum(detail.lastSeq)
  const archived = detail.archived === true

  for (const ev of events) {
    if (ev === 'pr_merged' && prState === 'merged' && baseline?.prState !== 'merged') return ev
    if (ev === 'ci_passed' && ciState === 'passed' && baseline?.ciState !== 'passed') return ev
    if (ev === 'ci_failed' && ciState === 'failed' && baseline?.ciState !== 'failed') return ev
    if (ev === 'delivery_paused' && deliveryPhase === 'paused' && baseline?.deliveryPhase !== 'paused') {
      return ev
    }
    if (ev === 'archived' && archived && baseline?.archived !== true) return ev
    if (ev === 'completed' && turnState === 'idle') {
      const seqAdvanced =
        lastSeq !== undefined && baseline?.lastSeq !== undefined && lastSeq > baseline.lastSeq
      const transitionedFromRunning = baseline?.turnState === 'running'
      if (seqAdvanced || transitionedFromRunning) return ev
    }
  }
  return null
}

export function matchesTriggerTarget(
  target: TaskTriggerTargetRef,
  signal: TaskTriggerSignal,
): boolean {
  if (target.chatId !== signal.chatId) return false
  if (target.deviceId !== undefined && signal.deviceId !== undefined) {
    return target.deviceId === signal.deviceId
  }
  return true
}

export function normalizeTimerCondition(
  when: {
    delaySeconds?: number
    delayMinutes?: number
    at?: string
    misfirePolicy?: 'fire_if_within_grace' | 'fire_immediately' | 'skip_and_notify'
    graceSeconds?: number
  },
  nowDate: Date,
): TaskTriggerCondition {
  let fireMs: number
  if (when.at !== undefined) {
    fireMs = Date.parse(when.at)
    if (!Number.isFinite(fireMs)) throw new Error(`无效的触发时间 at: ${when.at}`)
    if (fireMs < nowDate.getTime() + MIN_TASK_TRIGGER_DELAY_SECONDS * 1000) {
      throw new Error(`定时触发时间至少需晚于当前时间 ${MIN_TASK_TRIGGER_DELAY_SECONDS} 秒`)
    }
  } else {
    const delaySec =
      when.delaySeconds ??
      (when.delayMinutes !== undefined ? Math.round(when.delayMinutes * 60) : undefined)
    if (delaySec === undefined || !Number.isFinite(delaySec)) {
      throw new Error('timer 条件必须提供 delaySeconds、delayMinutes 或 at 之一')
    }
    if (delaySec < MIN_TASK_TRIGGER_DELAY_SECONDS) {
      throw new Error(`延迟时间至少为 ${MIN_TASK_TRIGGER_DELAY_SECONDS} 秒`)
    }
    fireMs = nowDate.getTime() + delaySec * 1000
  }
  return taskTriggerConditionSchema.parse({
    kind: 'timer',
    fireAt: new Date(fireMs).toISOString(),
    misfirePolicy: when.misfirePolicy ?? 'fire_if_within_grace',
    graceSeconds: when.graceSeconds ?? DEFAULT_TASK_TRIGGER_GRACE_SECONDS,
  })
}
