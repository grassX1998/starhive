import {
  DEFAULT_TASK_TRIGGER_GRACE_SECONDS, MIN_TASK_TRIGGER_DELAY_SECONDS, taskTriggerConditionSchema,
  taskTriggerTargetKey, type TaskTriggerAction, type TaskTriggerBaseline, type TaskTriggerCategory,
  type TaskTriggerCondition, type TaskTriggerEvent, type TaskTriggerRecord,
  type TaskTriggerSourceSnapshot, type TaskTriggerTargetRef,
} from '@starhive/protocol'

import type { Logger } from '../log.js'
import { formatHeadTailText } from '../shared/textSlice.js'
import { triggerWakeSecurityFields, type TaskTriggerStore } from './triggerStore.js'
import type { HostTurnOrigin } from './types.js'

const MAX_RENDERED_CONTEXT_CHARS = 4_000

export interface TaskTriggerSignal {
  deviceId?: string
  chatId: string
  event: TaskTriggerEvent
  at?: string
}

export interface TaskTriggerWakeEvent {
  triggerId: string
  triggerName: string
  summary: string
  instruction: string
  severity: 'low' | 'medium' | 'high'
  chainId: string
  chainDepth: number
  taintSources?: readonly string[]
  autoChainDepth?: number
  chatId?: string
  deviceId?: string
}

export interface TaskTriggerDirectActionMeta {
  readonly triggerId: string
  readonly triggerName: string
  readonly createdOrigin: 'user' | 'event'
  readonly snapshots: readonly TaskTriggerSourceSnapshot[]
  readonly nodeVersionPrefix?: string
}

export interface TaskTriggerDirectActionResult {
  affectedChatId?: string
  summary: string
  /** 可重试错误（如 CHAT_BUSY）返回退避秒数，由引擎转入 delayed 重试。 */
  retryAfterSeconds?: number
  /** 直接动作成功后的轻量 Bot 汇报（如 promote_task 自动晋升完成）。 */
  notifyBot?: {
    summary: string
    instruction: string
    severity?: 'low' | 'medium' | 'high'
  }
}

export interface TaskTriggerEngineDeps {
  store: TaskTriggerStore
  getTaskDetail: (chatId: string, deviceId?: string) => Promise<Record<string, unknown>>
  executeDirectAction: (
    action: Exclude<TaskTriggerAction, { kind: 'wake_bot' | 'wake_orchestrator' }>,
    renderedText: string,
    meta?: TaskTriggerDirectActionMeta,
  ) => Promise<TaskTriggerDirectActionResult>
  publishWakeEvent: (ev: TaskTriggerWakeEvent) => void
  /** 可选：触发器创建/更新/状态流转/触发/取消/过期后通知最新列表。 */
  onChanged?: (triggers: TaskTriggerRecord[]) => void
  /** 可选：读取本机或指定远端节点当前运行的 Broker 版本号（供 node_version 触发器 0-Token 检测）。 */
  getNodeVersion?: (nodeId?: string) => string | null
  /** 可选：当触发器引用远端任务目标时自动登记 RemoteTaskTracker 实时追踪；终态且无活跃引用时释放。 */
  onRemoteTargetReferenced?: (target: { deviceId: string; chatId: string; projectPath?: string; title?: string }) => void
  onRemoteTargetReleased?: (target: { deviceId: string; chatId: string }) => void
  now?: () => Date
  tickIntervalMs?: number
  reconcileIntervalMs?: number
  maxFiresPerMinute?: number
  transientRetryDelaysSec?: readonly number[]
  logger?: Logger
}

export interface UpsertTaskTriggerInput {
  triggerId?: string
  name: string
  when:
    | {
        kind: 'timer'
        delaySeconds?: number
        delayMinutes?: number
        at?: string
        misfirePolicy?: 'fire_if_within_grace' | 'fire_immediately' | 'skip_and_notify'
        graceSeconds?: number
      }
    | {
        kind: 'task_event'
        target: TaskTriggerTargetRef
        on: TaskTriggerEvent[]
        afterDelaySeconds?: number
      }
    | {
        kind: 'task_barrier'
        targets: TaskTriggerTargetRef[]
        on: TaskTriggerEvent[]
        mode?: 'all' | 'any'
        afterDelaySeconds?: number
      }
    | {
        kind: 'node_version'
        nodeId?: string
        baselineVersion?: string
        expectedMinVersion?: string
      }
  then: TaskTriggerAction
  expiresInHours?: number
  expiresInSeconds?: number
  onExpire?: 'silent' | 'wake_bot' | 'send_to_task'
  idempotencyKey?: string
  ownerChatId?: string
  category?: TaskTriggerCategory
  subtaskLinkId?: string
}

export interface UpsertTaskTriggerContext {
  origin: HostTurnOrigin
  triggerChainId?: string
  triggerDepth?: number
  taintSources?: readonly string[]
  autoChainDepth?: number
}

function asStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined
}

function asNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function asRec(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined
}

export function isNotFoundTaskDetailError(error: unknown): boolean {
  if (error !== null && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'NOT_FOUND') {
    return true
  }
  const msg = error instanceof Error ? error.message : String(error)
  return /NOT_FOUND|未找到任务|不存在/.test(msg)
}

export function formatTaskDetailPollError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/\s+/g, ' ').trim().slice(0, 240)
}

export function extractBaselineFromDetail(
  detail: Record<string, unknown>,
  nowIso: string,
): TaskTriggerBaseline {
  const remote = asRec(detail.remoteStatus)
  const pr = asRec(remote?.pr)
  const ci = asRec(remote?.ci)
  const delivery = asRec(detail.delivery) ?? asRec(remote?.delivery)
  const lastSeq = asNum(detail.lastSeq)
  const turnState = asStr(detail.turnState)
  const prState = asStr(pr?.state)
  const ciState = asStr(ci?.state)
  const deliveryPhase = asStr(delivery?.phase)
  const appliedCopyAt = asStr(detail.appliedCopyAt) ?? asStr(asRec(detail.workspace)?.appliedCopyAt)
  const archived = typeof detail.archived === 'boolean' ? detail.archived : undefined
  return {
    ...(lastSeq !== undefined ? { lastSeq } : {}),
    ...(turnState !== undefined ? { turnState } : {}),
    ...(prState !== undefined ? { prState } : {}),
    ...(ciState !== undefined ? { ciState } : {}),
    ...(deliveryPhase !== undefined ? { deliveryPhase } : {}),
    ...(appliedCopyAt !== undefined ? { appliedCopyAt } : {}),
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
  const deliveryObj = asRec(detail.delivery) ?? asRec(remote?.delivery)
  const prNum = asNum(prObj?.number)
  const prState = asStr(prObj?.state)
  const prUrl = asStr(prObj?.url)
  const ciState = asStr(ciObj?.state)
  const deliveryPhase = asStr(deliveryObj?.phase)
  const pausedReason = asStr(deliveryObj?.pausedReason)
  const conflictRounds = asNum(deliveryObj?.conflictRounds)
  const ciFixRounds = asNum(deliveryObj?.ciFixRounds)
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
    ...(deliveryPhase !== undefined
      ? {
          delivery: {
            phase: deliveryPhase,
            ...(pausedReason !== undefined ? { pausedReason: pausedReason.slice(0, 400) } : {}),
            ...(conflictRounds !== undefined ? { conflictRounds } : {}),
            ...(ciFixRounds !== undefined ? { ciFixRounds } : {}),
          },
        }
      : {}),
    ...(rawSummary !== undefined ? { lastAssistantText: formatHeadTailText(rawSummary, 1500).text } : {}),
    ...(changedRaw !== undefined && changedRaw.length > 0 ? { changedFiles: changedRaw } : {}),
  }
}

export function formatSnapshotBlock(snapshots: readonly TaskTriggerSourceSnapshot[]): string {
  if (snapshots.length === 0) return ''
  const summaryBudget =
    snapshots.length <= 1 ? 1500 : Math.max(400, Math.min(1500, Math.floor(2400 / snapshots.length)))
  const parts = snapshots.map(snap => {
    const lines: string[] = [
      `- 任务：${snap.title} (${snap.deviceId !== undefined ? `${snap.deviceId}:` : ''}${snap.chatId}) | 事件：${snap.event}`,
    ]
    if (snap.branch !== undefined) lines.push(`  分支：${snap.branch}`)
    if (snap.pr !== undefined) {
      lines.push(`  PR：#${snap.pr.number} (${snap.pr.state})${snap.pr.url ? ` ${snap.pr.url}` : ''}`)
    }
    if (snap.ci !== undefined) lines.push(`  CI：${snap.ci.state}`)
    if (snap.delivery !== undefined) {
      const rounds: string[] = []
      if (snap.delivery.conflictRounds !== undefined) {
        rounds.push(`conflictRounds=${snap.delivery.conflictRounds}`)
      }
      if (snap.delivery.ciFixRounds !== undefined) {
        rounds.push(`ciFixRounds=${snap.delivery.ciFixRounds}`)
      }
      const suffix = rounds.length > 0 ? ` (${rounds.join(', ')})` : ''
      const reason = snap.delivery.pausedReason ? ` — ${snap.delivery.pausedReason}` : ''
      lines.push(`  交付托管：${snap.delivery.phase}${suffix}${reason}`)
    }
    if (snap.changedFiles !== undefined && snap.changedFiles.length > 0) {
      lines.push(`  变更文件：${snap.changedFiles.slice(0, 15).join(', ')}`)
    }
    if (snap.lastAssistantText !== undefined) {
      lines.push(`  最新结论：${formatHeadTailText(snap.lastAssistantText, summaryBudget).text}`)
    }
    return lines.join('\n')
  })
  const full = `【上游任务联动上下文】\n${parts.join('\n\n')}`
  return full.length > MAX_RENDERED_CONTEXT_CHARS
    ? formatHeadTailText(full, MAX_RENDERED_CONTEXT_CHARS).text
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
  const delivery = asRec(detail.delivery) ?? asRec(remote?.delivery)
  const prState = asStr(pr?.state)
  const ciState = asStr(ci?.state)
  const deliveryPhase = asStr(delivery?.phase)
  const turnState = asStr(detail.turnState)
  const lastSeq = asNum(detail.lastSeq)
  const appliedCopyAt = asStr(detail.appliedCopyAt) ?? asStr(asRec(detail.workspace)?.appliedCopyAt)
  const archived = detail.archived === true

  for (const ev of events) {
    if (ev === 'pr_merged' && prState === 'merged' && baseline?.prState !== 'merged') return ev
    if (ev === 'ci_passed' && ciState === 'passed' && baseline?.ciState !== 'passed') return ev
    if (ev === 'ci_failed' && ciState === 'failed' && baseline?.ciState !== 'failed') return ev
    if (ev === 'delivery_paused' && deliveryPhase === 'paused' && baseline?.deliveryPhase !== 'paused') {
      return ev
    }
    if (ev === 'copy_applied' && appliedCopyAt !== undefined && appliedCopyAt !== baseline?.appliedCopyAt) return ev
    if (ev === 'archived' && archived && baseline?.archived !== true) return ev
    if (ev === 'completed' && turnState === 'idle') {
      const hasBgOrDecision =
        (asNum(detail.runningSubagents) ?? 0) > 0 || (asNum(detail.runningBgTasks) ?? 0) > 0 || detail.hasPendingDecision === true ||
        (Array.isArray(detail.pendingQuestions) && detail.pendingQuestions.length > 0) || (Array.isArray(detail.pendingApprovals) && detail.pendingApprovals.length > 0)
      if (!hasBgOrDecision) {
        const seqAdvanced = lastSeq !== undefined && baseline?.lastSeq !== undefined && lastSeq > baseline.lastSeq
        if (seqAdvanced || baseline?.turnState === 'running') return ev
      }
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

function parseSemverParts(version: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (m === null) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

/** 比较版本号：返回 >0 表示 a > b，0 表示相等，<0 表示 a < b；非标准 semver 返回 null。 */
export function compareSemverish(a: string, b: string): number | null {
  const pa = parseSemverParts(a)
  const pb = parseSemverParts(b)
  if (pa === null || pb === null) return null
  for (let i = 0; i < 3; i += 1) {
    if (pa[i]! !== pb[i]!) return pa[i]! - pb[i]!
  }
  return 0
}

/** 判断节点版本是否已满足 node_version 触发条件。 */
export function hasNodeVersionAdvanced(
  cond: { baselineVersion: string; expectedMinVersion?: string },
  currentVersion: string | null | undefined,
): boolean {
  if (typeof currentVersion !== 'string') return false
  const cur = currentVersion.trim()
  if (cur.length === 0) return false
  if (cond.expectedMinVersion !== undefined) {
    const cmp = compareSemverish(cur, cond.expectedMinVersion)
    if (cmp !== null) return cmp >= 0
    return cur === cond.expectedMinVersion.trim()
  }
  return cur !== cond.baselineVersion.trim()
}

/** 构造 node_version 自唤醒命中/超时时的结构化上下文前缀。 */
export function formatNodeVersionWakePrefix(input: {
  nodeId?: string
  baselineVersion: string
  currentVersion?: string | null
  expectedMinVersion?: string
  timedOut?: boolean
  reason?: string
}): string {
  const nodeLabel = input.nodeId ?? '本机节点'
  const lines = [
    input.timedOut === true
      ? '[Starhive 自唤醒通知 · 节点版本等待超时]'
      : '[Starhive 自唤醒通知 · 节点版本已更新]',
    `- 目标节点：${nodeLabel}`,
    `- 基线版本：${input.baselineVersion}`,
    `- 当前版本：${input.currentVersion ?? '未知（节点可能离线）'}`,
  ]
  if (input.expectedMinVersion !== undefined) {
    lines.push(`- 期望最低版本：${input.expectedMinVersion}`)
  }
  if (input.reason !== undefined) {
    lines.push(`- 说明：${input.reason}`)
  }
  return lines.join('\n')
}

export function renderDirectActionText(
  action: Exclude<TaskTriggerAction, { kind: 'wake_bot' | 'wake_orchestrator' }>,
  snapshots: readonly TaskTriggerSourceSnapshot[],
  nodeVersionPrefix?: string,
): string {
  const rawText =
    action.kind === 'send_to_task'
      ? action.text
      : action.kind === 'create_task'
        ? action.prompt
        : action.kind === 'restart_task'
          ? (action.prompt ?? '请继续并重新执行当前任务。')
          : ''
  if (rawText.length === 0) return ''
  const includeCtx =
    action.kind === 'send_to_task' ||
    action.kind === 'create_task' ||
    action.kind === 'restart_task'
      ? action.includeSourceContext
      : false
  const body = renderTriggerText(rawText, snapshots, includeCtx)
  return nodeVersionPrefix !== undefined && nodeVersionPrefix.length > 0
    ? `${nodeVersionPrefix}\n\n${body}`
    : body
}

export function detectUpstreamPrClosedUnmerged(
  events: readonly TaskTriggerEvent[],
  detail: Record<string, unknown>,
  baseline?: TaskTriggerBaseline,
): string | null {
  if (!events.includes('pr_merged')) return null
  const onlyPrLifecycle = events.every(
    ev => ev === 'pr_merged' || ev === 'ci_passed' || ev === 'ci_failed',
  )
  if (!onlyPrLifecycle) return null
  if (detail.mergedLocally === true) return null
  const remote = asRec(detail.remoteStatus)
  const pr = asRec(remote?.pr)
  const prState = asStr(pr?.state)
  if (prState !== 'closed' || baseline?.prState === 'closed') return null
  const prNum = asNum(pr?.number)
  const title = asStr(detail.title)
  const prTag = prNum !== undefined ? `PR #${prNum}` : '上游 PR'
  const titleTag = title !== undefined ? `「${title}」` : ''
  return `${titleTag}${prTag} 已关闭且未合并，pr_merged 条件已无法满足，提前终止触发器`
}

export function renderPromoteTaskTexts(
  action: Extract<TaskTriggerAction, { kind: 'promote_task' }>,
  snapshots: readonly TaskTriggerSourceSnapshot[],
  nodeVersionPrefix?: string,
): { handoffNotes?: string; message?: string } {
  const prefix = nodeVersionPrefix !== undefined && nodeVersionPrefix.length > 0 ? `${nodeVersionPrefix}\n\n` : ''
  let handoffNotes: string | undefined
  let message: string | undefined
  if (action.handoffNotes !== undefined) {
    handoffNotes = `${prefix}${renderTriggerText(action.handoffNotes, snapshots, action.includeSourceContext)}`
    if (action.message !== undefined) {
      message = renderTriggerText(action.message, snapshots, false)
    }
  } else if (action.message !== undefined) {
    message = `${prefix}${renderTriggerText(action.message, snapshots, action.includeSourceContext)}`
  } else if (action.includeSourceContext && snapshots.length > 0) {
    const block = formatSnapshotBlock(snapshots)
    if (block.length > 0) handoffNotes = `${prefix}${block}`
  }
  return {
    ...(handoffNotes !== undefined ? { handoffNotes } : {}),
    ...(message !== undefined ? { message } : {}),
  }
}

export function buildDirectActionFailureWakeEvent(
  trigger: TaskTriggerRecord,
  errMsg: string,
  snapshots: readonly TaskTriggerSourceSnapshot[],
): TaskTriggerWakeEvent {
  const targetChatId =
    'target' in trigger.then
      ? trigger.then.target.chatId
      : snapshots[0]?.chatId
  const targetDeviceId =
    'target' in trigger.then
      ? trigger.then.target.deviceId
      : snapshots[0]?.deviceId
  const conciseErr = errMsg.slice(0, 400)
  return {
    triggerId: trigger.id, triggerName: trigger.name,
    summary: `触发器「${trigger.name}」执行 ${trigger.then.kind} 失败：${conciseErr}`,
    instruction: `触发器「${trigger.name}」（动作 ${trigger.then.kind}${targetChatId ? `，目标 ${targetChatId}` : ''}）后台执行失败：${conciseErr}。请向用户说明失败原因并提出下一步处理建议。`,
    severity: 'high', chainId: trigger.chainId, chainDepth: trigger.chainDepth,
    ...triggerWakeSecurityFields(trigger),
    ...(targetChatId !== undefined ? { chatId: targetChatId } : {}),
    ...(targetDeviceId !== undefined ? { deviceId: targetDeviceId } : {}),
  }
}

export function buildUpstreamPrClosedWakeEvent(
  trigger: TaskTriggerRecord,
  reason: string,
  target: TaskTriggerTargetRef,
): TaskTriggerWakeEvent {
  return {
    triggerId: trigger.id, triggerName: trigger.name,
    summary: `触发器「${trigger.name}」已提前终止：${reason}`,
    instruction: `触发器「${trigger.name}」监听的上游任务 ${target.chatId} 的 PR 已关闭且未合并（${reason}），已自动取消该触发器，请告知用户并确认后续安排。`,
    severity: 'medium', chainId: trigger.chainId, chainDepth: trigger.chainDepth,
    ...triggerWakeSecurityFields(trigger),
    chatId: target.chatId,
    ...(target.deviceId !== undefined ? { deviceId: target.deviceId } : {}),
  }
}

export interface TaskDetailFetchResult {
  detail: Record<string, unknown> | null
  error?: string
  notFound?: boolean
}

export async function normalizeTriggerCondition(
  when: UpsertTaskTriggerInput['when'],
  nowDate: Date,
  deps: {
    fetchTaskDetail: (target: TaskTriggerTargetRef) => Promise<TaskDetailFetchResult>
    trackRemoteTarget?: (target: TaskTriggerTargetRef, detail: Record<string, unknown> | null) => void
    getNodeVersion?: (nodeId?: string) => string | null
  },
): Promise<{ when: TaskTriggerCondition; baselineWarning?: string }> {
  if (when.kind === 'timer') return { when: normalizeTimerCondition(when, nowDate) }
  if (when.kind === 'node_version') {
    const baseline = when.baselineVersion ?? deps.getNodeVersion?.(when.nodeId) ?? 'unknown'
    return {
      when: taskTriggerConditionSchema.parse({
        kind: 'node_version',
        ...(when.nodeId !== undefined ? { nodeId: when.nodeId } : {}),
        baselineVersion: baseline,
        ...(when.expectedMinVersion !== undefined ? { expectedMinVersion: when.expectedMinVersion } : {}),
      }),
    }
  }
  const nowIso = nowDate.toISOString()
  if (when.kind === 'task_event') {
    const res = await deps.fetchTaskDetail(when.target)
    deps.trackRemoteTarget?.(when.target, res.detail)
    const baseline = res.detail !== null ? extractBaselineFromDetail(res.detail, nowIso) : undefined
    return {
      when: taskTriggerConditionSchema.parse({
        kind: 'task_event', target: when.target, on: when.on,
        ...(when.afterDelaySeconds !== undefined ? { afterDelaySeconds: when.afterDelaySeconds } : {}),
        ...(baseline !== undefined ? { baseline } : {}),
      }),
      ...(res.error !== undefined ? { baselineWarning: `暂未能拉取目标任务基线（${res.error}），已登记追踪并将继续后台轮询。` } : {}),
    }
  }
  const baselines: Record<string, TaskTriggerBaseline> = {}
  const errors: string[] = []
  for (const target of when.targets) {
    const res = await deps.fetchTaskDetail(target)
    deps.trackRemoteTarget?.(target, res.detail)
    if (res.detail !== null) baselines[taskTriggerTargetKey(target)] = extractBaselineFromDetail(res.detail, nowIso)
    else if (res.error !== undefined) errors.push(`${target.chatId}: ${res.error}`)
  }
  return {
    when: taskTriggerConditionSchema.parse({
      kind: 'task_barrier', targets: when.targets, on: when.on, mode: when.mode ?? 'all',
      ...(when.afterDelaySeconds !== undefined ? { afterDelaySeconds: when.afterDelaySeconds } : {}),
      ...(Object.keys(baselines).length > 0 ? { baselines } : {}),
      satisfied: {},
    }),
    ...(errors.length > 0 ? { baselineWarning: `部分目标任务基线暂未就绪（${errors.join('；')}），将继续后台轮询。` } : {}),
  }
}

export function buildExpiredSendText(
  trigger: TaskTriggerRecord,
  reason: string,
  currentNodeVersion?: string | null,
): string {
  const baseText = trigger.then.kind === 'send_to_task' ? trigger.then.text : ''
  if (trigger.when.kind === 'node_version') {
    const prefix = formatNodeVersionWakePrefix({
      ...(trigger.when.nodeId !== undefined ? { nodeId: trigger.when.nodeId } : {}),
      baselineVersion: trigger.when.baselineVersion,
      ...(currentNodeVersion !== undefined ? { currentVersion: currentNodeVersion } : {}),
      ...(trigger.when.expectedMinVersion !== undefined
        ? { expectedMinVersion: trigger.when.expectedMinVersion }
        : {}),
      timedOut: true,
      reason,
    })
    return `${prefix}\n\n${baseText}`
  }
  return `[Starhive 自唤醒通知 · 触发器已超时]\n- 名称：${trigger.name}\n- 原因：${reason}\n\n${baseText}`
}
