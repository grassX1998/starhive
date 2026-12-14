import {
  fenceUntrustedContent,
  sanitizeUntrustedText,
  UNTRUSTED_DATA_NOTICE,
} from '../shared/untrustedFence.js'

export type SpecLoopDeliveryMode = 'draft_pr' | 'autopilot'

export const DEFAULT_SPEC_LOOP_DELIVERY_MODE: SpecLoopDeliveryMode = 'draft_pr'

export interface ProjectSpecLoopPolicy {
  /**
   * 项目级显式交付模式；未配置时始终回落至 `'draft_pr'`。
   * 仅当项目级显式配置为 `'autopilot'` 时才允许自动合并升档。
   */
  deliveryMode?: SpecLoopDeliveryMode
}

export interface ResolvedSpecLoopDeliveryMode {
  mode: SpecLoopDeliveryMode
  createDraftPr: boolean
  autoMerge: boolean
  downgradedFromAutopilot: boolean
  reason: string
}

/**
 * 严格落实交付姿态：
 * - 默认 `'draft_pr'`（自动建 Worktree、实现、验通并提 Draft PR，由人审阅后 Ready/合并）；
 * - 仅在项目级显式配置 `deliveryMode: 'autopilot'` 时允许升档为 `'autopilot'`；
 * - 若调用方请求 `'autopilot'` 但项目未显式授权，安全降级为 `'draft_pr'`。
 */
export function resolveSpecLoopDeliveryMode(input?: {
  requestedMode?: SpecLoopDeliveryMode
  projectPolicy?: ProjectSpecLoopPolicy
}): ResolvedSpecLoopDeliveryMode {
  const projectExplicitAutopilot = input?.projectPolicy?.deliveryMode === 'autopilot'
  const requested = input?.requestedMode

  if (requested === 'draft_pr') {
    return {
      mode: 'draft_pr',
      createDraftPr: true,
      autoMerge: false,
      downgradedFromAutopilot: false,
      reason: 'explicitly requested draft_pr',
    }
  }

  if (requested === 'autopilot') {
    if (projectExplicitAutopilot) {
      return {
        mode: 'autopilot',
        createDraftPr: false,
        autoMerge: true,
        downgradedFromAutopilot: false,
        reason: 'project explicitly opted into autopilot',
      }
    }
    return {
      mode: 'draft_pr',
      createDraftPr: true,
      autoMerge: false,
      downgradedFromAutopilot: true,
      reason: 'autopilot requires explicit project-level opt-in; downgraded to draft_pr',
    }
  }

  if (projectExplicitAutopilot) {
    return {
      mode: 'autopilot',
      createDraftPr: false,
      autoMerge: true,
      downgradedFromAutopilot: false,
      reason: 'inherited explicit project-level autopilot policy',
    }
  }

  return {
    mode: DEFAULT_SPEC_LOOP_DELIVERY_MODE,
    createDraftPr: true,
    autoMerge: false,
    downgradedFromAutopilot: false,
    reason: 'default draft_pr delivery posture',
  }
}

export interface InFlightTaskSnapshot {
  chatId: string
  title: string
  status?: string
  branch?: string
  specItemId?: string
  fingerprint?: string
}

export interface SpecWorkItem {
  id: string
  title: string
  summary: string
  branchHint?: string
  fingerprint?: string
}

export type DedupeMatchReason =
  | 'active_task_id'
  | 'active_task_branch'
  | 'active_task_title'
  | 'active_branch'
  | 'completed_item'
  | 'duplicate_candidate'

export interface SkippedWorkItem {
  item: SpecWorkItem
  matchedBy: DedupeMatchReason
  matchedRef: string
}

export interface InFlightDedupeResult {
  accepted: SpecWorkItem[]
  skipped: SkippedWorkItem[]
}

const NON_WORD_RE = /[^\p{L}\p{N}]+/gu

export function normalizeWorkKey(raw: string): string {
  return sanitizeUntrustedText(raw, { singleLine: true, maxChars: 240 })
    .toLowerCase()
    .replace(NON_WORD_RE, '-')
    .replace(/^-+|-+$/g, '')
}

function extractTokens(raw: string): Set<string> {
  const cleaned = sanitizeUntrustedText(raw, { singleLine: true, maxChars: 240 }).toLowerCase()
  const parts = cleaned.split(NON_WORD_RE).filter(part => part.length >= 2)
  return new Set(parts)
}

function hasHighTokenOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size < 2 || b.size < 2) return false
  let overlap = 0
  for (const token of a) {
    if (b.has(token)) overlap += 1
  }
  const minSize = Math.min(a.size, b.size)
  return overlap / minSize >= 0.8
}

function branchMatchesItem(branch: string, item: SpecWorkItem): boolean {
  const normBranch = normalizeWorkKey(branch)
  if (normBranch.length === 0) return false
  const idKey = normalizeWorkKey(item.id)
  if (idKey.length >= 3 && (normBranch === idKey || normBranch.includes(idKey))) {
    return true
  }
  if (item.branchHint !== undefined) {
    const hintKey = normalizeWorkKey(item.branchHint)
    if (hintKey.length > 0 && normBranch === hintKey) return true
  }
  const titleKey = normalizeWorkKey(item.title)
  if (titleKey.length >= 6 && normBranch.includes(titleKey)) {
    return true
  }
  return false
}

/**
 * In-Flight 双向去重：
 * 1. 正向对照当前项目活跃 Task（specItemId / fingerprint / branch / title）与活跃分支清单；
 * 2. 反向对照已完成工作项集合与同批候选工作项，避免重复派发同类工作。
 */
export function dedupeSpecWorkItems(input: {
  candidates: readonly SpecWorkItem[]
  inFlightTasks: readonly InFlightTaskSnapshot[]
  activeBranches: readonly string[]
  completedKeys?: ReadonlySet<string>
}): InFlightDedupeResult {
  const accepted: SpecWorkItem[] = []
  const skipped: SkippedWorkItem[] = []
  const seenCandidateKeys = new Set<string>()
  const completedKeys = input.completedKeys ?? new Set<string>()

  const taskMeta = input.inFlightTasks.map(task => ({
    task,
    idKey: task.specItemId !== undefined ? normalizeWorkKey(task.specItemId) : '',
    fpKey: task.fingerprint !== undefined ? normalizeWorkKey(task.fingerprint) : '',
    titleKey: normalizeWorkKey(task.title),
    titleTokens: extractTokens(task.title),
    branchKey: task.branch !== undefined ? normalizeWorkKey(task.branch) : '',
  }))

  for (const item of input.candidates) {
    const itemIdKey = normalizeWorkKey(item.id)
    const itemFpKey = item.fingerprint !== undefined ? normalizeWorkKey(item.fingerprint) : ''
    const itemTitleKey = normalizeWorkKey(item.title)
    const itemTokens = extractTokens(item.title)
    const itemBranchKey = item.branchHint !== undefined ? normalizeWorkKey(item.branchHint) : ''

    if (
      (itemIdKey.length > 0 && completedKeys.has(itemIdKey)) ||
      (itemFpKey.length > 0 && completedKeys.has(itemFpKey)) ||
      (itemTitleKey.length > 0 && completedKeys.has(itemTitleKey))
    ) {
      skipped.push({ item, matchedBy: 'completed_item', matchedRef: item.id })
      continue
    }

    const candidateSig = itemFpKey || itemIdKey || itemTitleKey
    if (candidateSig.length > 0 && seenCandidateKeys.has(candidateSig)) {
      skipped.push({ item, matchedBy: 'duplicate_candidate', matchedRef: candidateSig })
      continue
    }

    let matched: { matchedBy: DedupeMatchReason; matchedRef: string } | null = null
    for (const entry of taskMeta) {
      if (
        (itemIdKey.length > 0 && entry.idKey.length > 0 && itemIdKey === entry.idKey) ||
        (itemFpKey.length > 0 && entry.fpKey.length > 0 && itemFpKey === entry.fpKey)
      ) {
        matched = { matchedBy: 'active_task_id', matchedRef: entry.task.chatId }
        break
      }
      if (
        entry.branchKey.length > 0 &&
        ((itemBranchKey.length > 0 && entry.branchKey === itemBranchKey) ||
          branchMatchesItem(entry.task.branch!, item))
      ) {
        matched = { matchedBy: 'active_task_branch', matchedRef: entry.task.branch! }
        break
      }
      if (
        (itemTitleKey.length > 0 && itemTitleKey === entry.titleKey) ||
        hasHighTokenOverlap(itemTokens, entry.titleTokens)
      ) {
        matched = { matchedBy: 'active_task_title', matchedRef: entry.task.chatId }
        break
      }
    }

    if (matched === null) {
      for (const branch of input.activeBranches) {
        if (branchMatchesItem(branch, item)) {
          matched = { matchedBy: 'active_branch', matchedRef: branch }
          break
        }
      }
    }

    if (matched !== null) {
      skipped.push({ item, ...matched })
      continue
    }

    if (candidateSig.length > 0) seenCandidateKeys.add(candidateSig)
    accepted.push(item)
  }

  return { accepted, skipped }
}

export interface SpecIterationDigest {
  iteration: number
  dispatchedIds: string[]
  skippedIds: string[]
  summary: string
}

export interface ConsolidatePlanInput {
  planText: string
  history: readonly SpecIterationDigest[]
  maxPlanChars?: number
  maxHistoryEntries?: number
}

export interface ConsolidatePlanResult {
  planText: string
  history: SpecIterationDigest[]
  compressed: boolean
  droppedHistoryCount: number
}

export const DEFAULT_MAX_PLAN_CHARS = 6_000
export const DEFAULT_MAX_HISTORY_ENTRIES = 6

/**
 * 超长计划与轮次历史的有界压缩（consolidate）：
 * - 折叠早期迭代历史，仅保留最近 `maxHistoryEntries` 条完整摘要；
 * - 对超长计划正文执行确定性头尾保留裁剪，确保下一轮 fresh-context 提示词严格有界。
 */
export function consolidateSpecPlan(input: ConsolidatePlanInput): ConsolidatePlanResult {
  const maxPlanChars = Math.max(256, Math.trunc(input.maxPlanChars ?? DEFAULT_MAX_PLAN_CHARS))
  const maxHistoryEntries = Math.max(
    1,
    Math.trunc(input.maxHistoryEntries ?? DEFAULT_MAX_HISTORY_ENTRIES),
  )

  let compressed = false
  let droppedHistoryCount = 0
  let nextHistory: SpecIterationDigest[] = input.history.map(h => ({
    iteration: h.iteration,
    dispatchedIds: [...h.dispatchedIds],
    skippedIds: [...h.skippedIds],
    summary: sanitizeUntrustedText(h.summary, { maxChars: 600 }),
  }))

  if (nextHistory.length > maxHistoryEntries) {
    droppedHistoryCount = nextHistory.length - maxHistoryEntries + 1
    const folded = nextHistory.slice(0, droppedHistoryCount)
    const recent = nextHistory.slice(droppedHistoryCount)
    const foldedIds = folded.flatMap(entry => entry.dispatchedIds).slice(0, 20)
    const foldedSummary = `[已折叠前 ${droppedHistoryCount} 轮摘要] 派发项: ${
      foldedIds.length > 0 ? foldedIds.join(', ') : '无'
    }`
    nextHistory = [
      {
        iteration: folded[folded.length - 1]!.iteration,
        dispatchedIds: foldedIds,
        skippedIds: [],
        summary: foldedSummary,
      },
      ...recent,
    ]
    compressed = true
  }

  let planText = sanitizeUntrustedText(input.planText)
  if (planText.length > maxPlanChars) {
    const marker = '\n\n...[plan consolidated: middle section truncated]...\n\n'
    const budget = Math.max(0, maxPlanChars - marker.length)
    const headLen = Math.floor(budget * 0.6)
    const tailLen = budget - headLen
    planText = `${planText.slice(0, headLen)}${marker}${planText.slice(planText.length - tailLen)}`
    compressed = true
  }

  return {
    planText,
    history: nextHistory,
    compressed,
    droppedHistoryCount,
  }
}

export function formatInFlightInventory(
  inFlightTasks: readonly InFlightTaskSnapshot[],
  activeBranches: readonly string[],
): string {
  const taskLines =
    inFlightTasks.length === 0
      ? ['- (none)']
      : inFlightTasks.slice(0, 50).map(t => {
          const title = sanitizeUntrustedText(t.title, { singleLine: true, maxChars: 140 })
          const branch =
            t.branch !== undefined
              ? ` branch=${sanitizeUntrustedText(t.branch, { singleLine: true, maxChars: 80 })}`
              : ''
          const itemId =
            t.specItemId !== undefined
              ? ` item=${sanitizeUntrustedText(t.specItemId, { singleLine: true, maxChars: 64 })}`
              : ''
          return `- [${sanitizeUntrustedText(t.chatId, { singleLine: true, maxChars: 64 })}]${itemId}${branch} ${title}`
        })

  const branchLines =
    activeBranches.length === 0
      ? ['- (none)']
      : activeBranches
          .slice(0, 80)
          .map(b => `- ${sanitizeUntrustedText(b, { singleLine: true, maxChars: 100 })}`)

  return `Active Tasks:\n${taskLines.join('\n')}\n\nActive Branches:\n${branchLines.join('\n')}`
}

export function buildFreshPlanPrompt(input: {
  specId: string
  iteration: number
  specContent: string
  currentPlan: string
  inFlightTasks: readonly InFlightTaskSnapshot[]
  activeBranches: readonly string[]
  history: readonly SpecIterationDigest[]
  delivery: ResolvedSpecLoopDeliveryMode
}): string {
  const fencedSpec = fenceUntrustedContent(input.specContent, {
    source: 'repo_file',
    label: `spec:${input.specId}`,
    maxChars: 8_000,
    includeNotice: false,
  })
  const fencedPlan = fenceUntrustedContent(input.currentPlan, {
    source: 'flow_output',
    label: `plan:iter-${input.iteration}`,
    maxChars: 6_000,
    includeNotice: false,
  })
  const fencedInFlight = fenceUntrustedContent(
    formatInFlightInventory(input.inFlightTasks, input.activeBranches),
    {
      source: 'external_text',
      label: 'in_flight_inventory',
      maxChars: 4_000,
      includeNotice: false,
    },
  )
  const historyText =
    input.history.length === 0
      ? '(first iteration)'
      : input.history
          .map(h => `Iter ${h.iteration}: dispatched=[${h.dispatchedIds.join(',')}] ${h.summary}`)
          .join('\n')
  const fencedHistory = fenceUntrustedContent(historyText, {
    source: 'flow_output',
    label: 'iteration_history',
    maxChars: 3_000,
    includeNotice: false,
  })

  return [
    `[Spec-Loop PLAN · Fresh Context · Iteration ${input.iteration}]`,
    `Delivery posture: ${input.delivery.mode} (createDraftPr=${String(input.delivery.createDraftPr)}, autoMerge=${String(input.delivery.autoMerge)}).`,
    'Rules:',
    '1. Do NOT dispatch work already covered by Active Tasks or Active Branches.',
    '2. Propose only concrete, independent next work items suitable for isolated worktree execution.',
    '',
    UNTRUSTED_DATA_NOTICE,
    '',
    'Spec:',
    fencedSpec,
    '',
    'Current Plan:',
    fencedPlan,
    '',
    'In-Flight Inventory:',
    fencedInFlight,
    '',
    'Recent Iteration History:',
    fencedHistory,
  ].join('\n')
}

export function buildFreshBuildPrompt(input: {
  specId: string
  iteration: number
  item: SpecWorkItem
  currentPlan: string
  delivery: ResolvedSpecLoopDeliveryMode
}): string {
  const fencedItem = fenceUntrustedContent(`${input.item.title}\n\n${input.item.summary}`, {
    source: 'flow_output',
    label: `work_item:${input.item.id}`,
    maxChars: 4_000,
    includeNotice: false,
  })
  const fencedPlan = fenceUntrustedContent(input.currentPlan, {
    source: 'flow_output',
    label: `plan:iter-${input.iteration}`,
    maxChars: 4_000,
    includeNotice: false,
  })
  const deliveryRule =
    input.delivery.mode === 'autopilot'
      ? 'Delivery mode is autopilot (project explicitly opted in): verify, push, create PR, and allow auto-merge.'
      : 'Delivery mode is draft_pr (default): work in isolated worktree, verify, push, and create a Draft PR only. Do NOT mark Ready or auto-merge.'

  return [
    `[Spec-Loop BUILD · Fresh Context · Iteration ${input.iteration} · Item ${sanitizeUntrustedText(input.item.id, { singleLine: true, maxChars: 64 })}]`,
    deliveryRule,
    '',
    UNTRUSTED_DATA_NOTICE,
    '',
    'Target Work Item:',
    fencedItem,
    '',
    'Plan Context:',
    fencedPlan,
  ].join('\n')
}
