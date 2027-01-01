import type {
  BrokerEvtBody,
  EngineName,
  HostAgentPendingDecision,
  HostAgentTaskDigest,
  TaskKind,
  TaskRemoteStatus,
} from '@starhive/protocol'
import type { HostControlEvent } from './eventBus.js'

const MAX_REPORTED_DECISION_KEYS = 32

export interface TrackedRemoteTask {
  deviceId: string
  deviceHostname?: string
  chatId: string
  projectPath: string
  title: string
  engine?: EngineName
  taskKind?: TaskKind
  managedMissionId?: string
  ownerPlanChatId?: string
  relation: 'owner' | 'watched'
  createdAt: string
  updatedAt: string
  lastTurnState?: string
  lastError?: string
  lastRemoteSignature?: string
  /** 已上报过 task.decision_needed 的未决决策去重键（`${kind}:${requestId}`），跨重连/热重启防重复唤醒。 */
  reportedDecisionKeys?: string[]
}

export function decisionKey(
  kind: 'question' | 'approval' | 'promotion',
  requestId: string,
): string {
  return `${kind}:${requestId}`
}

function normalizeReportedDecisionKeys(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item === 'string' && item.length > 0 && item.length <= 256) seen.add(item)
  }
  const list = [...seen]
  return list.length === 0 ? undefined : list.slice(-MAX_REPORTED_DECISION_KEYS)
}

export function markDecisionReported(entry: TrackedRemoteTask, key: string): boolean {
  const list = entry.reportedDecisionKeys ?? []
  if (list.includes(key)) return false
  entry.reportedDecisionKeys = [...list, key].slice(-MAX_REPORTED_DECISION_KEYS)
  return true
}

export function clearDecisionReported(entry: TrackedRemoteTask, key: string): boolean {
  const list = entry.reportedDecisionKeys
  if (list === undefined || !list.includes(key)) return false
  const next = list.filter(k => k !== key)
  if (next.length === 0) delete entry.reportedDecisionKeys
  else entry.reportedDecisionKeys = next
  return true
}

export function pruneReportedDecisions(
  entry: TrackedRemoteTask,
  activeKeys: ReadonlySet<string> | undefined,
): boolean {
  const list = entry.reportedDecisionKeys
  if (list === undefined || list.length === 0) return false
  const next = activeKeys === undefined ? [] : list.filter(k => activeKeys.has(k))
  if (next.length === list.length) return false
  if (next.length === 0) delete entry.reportedDecisionKeys
  else entry.reportedDecisionKeys = next
  return true
}

export function buildActiveDecisionKeysByChat(
  decisions: readonly HostAgentPendingDecision[],
): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>()
  for (const dec of decisions) {
    const set = map.get(dec.chatId) ?? new Set<string>()
    set.add(decisionKey(dec.kind, dec.requestId))
    map.set(dec.chatId, set)
  }
  return map
}

function asNonEmptyString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined
}

function asTaskKind(val: unknown): TaskKind | undefined {
  return val === 'execution' || val === 'orchestrator' ? val : undefined
}

export function parseTrackedRemoteTask(raw: unknown, nowIso: string): TrackedRemoteTask | null {
  if (raw === null || typeof raw !== 'object') return null
  const rec = raw as Partial<TrackedRemoteTask>
  if (
    typeof rec.deviceId !== 'string' ||
    rec.deviceId.length === 0 ||
    typeof rec.chatId !== 'string' ||
    rec.chatId.length === 0 ||
    typeof rec.projectPath !== 'string' ||
    rec.projectPath.length === 0
  ) {
    return null
  }
  const taskKind = asTaskKind(rec.taskKind)
  const managedMissionId = asNonEmptyString(rec.managedMissionId)
  const ownerPlanChatId = asNonEmptyString(rec.ownerPlanChatId)
  const reportedDecisionKeys = normalizeReportedDecisionKeys(rec.reportedDecisionKeys)
  return {
    deviceId: rec.deviceId,
    ...(typeof rec.deviceHostname === 'string' ? { deviceHostname: rec.deviceHostname } : {}),
    chatId: rec.chatId,
    projectPath: rec.projectPath,
    title: typeof rec.title === 'string' && rec.title.length > 0 ? rec.title : rec.chatId,
    ...(rec.engine !== undefined ? { engine: rec.engine } : {}),
    ...(taskKind !== undefined ? { taskKind } : {}),
    ...(managedMissionId !== undefined ? { managedMissionId } : {}),
    ...(ownerPlanChatId !== undefined ? { ownerPlanChatId } : {}),
    relation: rec.relation === 'watched' ? 'watched' : 'owner',
    createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : nowIso,
    updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : nowIso,
    ...(typeof rec.lastTurnState === 'string' ? { lastTurnState: rec.lastTurnState } : {}),
    ...(typeof rec.lastError === 'string' ? { lastError: rec.lastError } : {}),
    ...(typeof rec.lastRemoteSignature === 'string' ? { lastRemoteSignature: rec.lastRemoteSignature } : {}),
    ...(reportedDecisionKeys !== undefined ? { reportedDecisionKeys } : {}),
  }
}

/** 将远端状态板摘要中的元数据与 Plan↔Mission 绑定字段同步写回持久化条目；返回是否有持久化字段变更。 */
export function syncTrackedEntryFromDigest(
  entry: TrackedRemoteTask,
  digest: HostAgentTaskDigest,
  hostname: string,
): boolean {
  let changed = false
  if (entry.title !== digest.title) {
    entry.title = digest.title
    changed = true
  }
  if (digest.projectPath && entry.projectPath !== digest.projectPath) {
    entry.projectPath = digest.projectPath
    changed = true
  }
  if (entry.deviceHostname !== hostname) {
    entry.deviceHostname = hostname
    changed = true
  }
  if (entry.engine !== digest.engine) {
    entry.engine = digest.engine
    changed = true
  }
  if (entry.updatedAt !== digest.updatedAt) {
    entry.updatedAt = digest.updatedAt
  }
  const nextTaskKind =
    digest.taskKind ?? (digest.missionProgress !== undefined ? 'orchestrator' : undefined)
  if (nextTaskKind !== entry.taskKind) {
    if (nextTaskKind !== undefined) entry.taskKind = nextTaskKind
    else delete entry.taskKind
    changed = true
  }
  const nextManagedMissionId = asNonEmptyString(digest.managedMissionId)
  if (nextManagedMissionId !== entry.managedMissionId) {
    if (nextManagedMissionId !== undefined) entry.managedMissionId = nextManagedMissionId
    else delete entry.managedMissionId
    changed = true
  }
  const nextOwnerPlanChatId = asNonEmptyString(digest.ownerPlanChatId)
  if (nextOwnerPlanChatId !== entry.ownerPlanChatId) {
    if (nextOwnerPlanChatId !== undefined) entry.ownerPlanChatId = nextOwnerPlanChatId
    else delete entry.ownerPlanChatId
    changed = true
  }
  return changed
}

/** 根据远端摘要构造自动同批纳入追踪的 `relation: 'owner'` 持久化条目。 */
export function createTrackedEntryFromDigest(
  deviceId: string,
  hostname: string,
  digest: HostAgentTaskDigest,
  nowIso: string,
): TrackedRemoteTask {
  const taskKind =
    digest.taskKind ?? (digest.missionProgress !== undefined ? 'orchestrator' : undefined)
  const managedMissionId = asNonEmptyString(digest.managedMissionId)
  const ownerPlanChatId = asNonEmptyString(digest.ownerPlanChatId)
  return {
    deviceId,
    deviceHostname: hostname,
    chatId: digest.chatId,
    projectPath: digest.projectPath,
    title: digest.title.length > 0 ? digest.title : digest.chatId,
    engine: digest.engine,
    ...(taskKind !== undefined ? { taskKind } : {}),
    ...(managedMissionId !== undefined ? { managedMissionId } : {}),
    ...(ownerPlanChatId !== undefined ? { ownerPlanChatId } : {}),
    relation: 'owner',
    lastTurnState: digest.turnState,
    createdAt: nowIso,
    updatedAt: digest.updatedAt || nowIso,
  }
}

/** 构造远端节点离线或超时时的兜底任务摘要（保真输出 taskKind / managedMissionId / ownerPlanChatId）。 */
export function buildOfflineFallbackDigest(
  deviceId: string,
  fallbackHost: string,
  item: TrackedRemoteTask,
  defaultEngine: EngineName,
): HostAgentTaskDigest {
  return {
    chatId: item.chatId,
    title: item.title,
    engine: item.engine ?? defaultEngine,
    projectPath: item.projectPath,
    turnState: 'offline',
    ...(item.taskKind !== undefined ? { taskKind: item.taskKind } : {}),
    ...(item.managedMissionId !== undefined ? { managedMissionId: item.managedMissionId } : {}),
    ...(item.ownerPlanChatId !== undefined ? { ownerPlanChatId: item.ownerPlanChatId } : {}),
    deviceId,
    deviceHostname: item.deviceHostname ?? fallbackHost,
    isRemote: true,
    updatedAt: item.updatedAt,
  }
}

/**
 * 双向发现已追踪 `relation === 'owner'` 远端任务的关联任务 ID（Plan -> managedMissionId / Mission -> ownerPlanChatId）：
 * - 已出现在首轮 `boardTasks` 中的关联任务记入 `inBatch`，可直接同批登记并合入板面；
 * - 未在首轮出现且未命中已归档缓存的关联任务记入 `missingIds`，供调用方单次同批补拉。
 */
export function collectLinkedOwnerRemoteIds(
  ownerTasks: readonly HostAgentTaskDigest[],
  boardById: ReadonlyMap<string, HostAgentTaskDigest>,
  isTrackedOwner: (chatId: string) => boolean,
  isKnownArchived: (chatId: string) => boolean,
): { inBatch: HostAgentTaskDigest[]; missingIds: string[] } {
  const inBatch: HostAgentTaskDigest[] = []
  const inBatchSeen = new Set<string>()
  const missingIds: string[] = []
  const missingSeen = new Set<string>()

  const inspectLinked = (sourceChatId: string, rawLinkedId: string | undefined): void => {
    const linkedId = asNonEmptyString(rawLinkedId)
    if (linkedId === undefined || linkedId === sourceChatId || isTrackedOwner(linkedId)) return
    const hit = boardById.get(linkedId)
    if (hit !== undefined) {
      if (!inBatchSeen.has(linkedId)) {
        inBatchSeen.add(linkedId)
        inBatch.push(hit)
      }
      return
    }
    if (!isKnownArchived(linkedId) && !missingSeen.has(linkedId)) {
      missingSeen.add(linkedId)
      missingIds.push(linkedId)
    }
  }

  for (const task of ownerTasks) {
    inspectLinked(task.chatId, task.managedMissionId)
    inspectLinked(task.chatId, task.ownerPlanChatId)
  }

  return { inBatch, missingIds }
}

/** 将远端 `chat.event` 翻译为本地高信号 HostControlEvent，并同步更新追踪条目的错误/回合态。 */
export function translateRemoteChatControlEvent(
  deviceId: string,
  hostLabel: string,
  entry: TrackedRemoteTask,
  body: BrokerEvtBody<'chat.event'>,
  at: string,
): { event?: HostControlEvent; shouldSave: boolean; invalidateOwnerBoard?: boolean } {
  const ev = body.event
  if (
    ev.type === 'question_res' ||
    ev.type === 'approval_res' ||
    ev.type === 'workspace_promotion_res'
  ) {
    const kind =
      ev.type === 'approval_res'
        ? 'approval'
        : ev.type === 'workspace_promotion_res'
          ? 'promotion'
          : 'question'
    const key = decisionKey(kind, ev.requestId)
    if (clearDecisionReported(entry, key)) {
      entry.updatedAt = at
      return { shouldSave: true, invalidateOwnerBoard: entry.relation === 'owner' }
    }
    return { shouldSave: false, invalidateOwnerBoard: entry.relation === 'owner' }
  }
  if (ev.type === 'workspace_promoted') {
    const prev = entry.reportedDecisionKeys ?? []
    const next = prev.filter(k => !k.startsWith('promotion:'))
    const changed = next.length !== prev.length
    if (changed) {
      if (next.length === 0) delete entry.reportedDecisionKeys
      else entry.reportedDecisionKeys = next
      entry.updatedAt = at
    }
    return { shouldSave: changed, invalidateOwnerBoard: entry.relation === 'owner' }
  }
  if (
    ev.type !== 'turn_state' &&
    ev.type !== 'error' &&
    ev.type !== 'question_req' &&
    ev.type !== 'approval_req' &&
    ev.type !== 'workspace_promotion_req'
  ) {
    return { shouldSave: false }
  }
  if (ev.type === 'turn_state' && ev.state !== 'idle' && ev.state !== 'interrupted') {
    if (entry.lastTurnState !== ev.state) {
      entry.lastTurnState = ev.state
      return { shouldSave: false, invalidateOwnerBoard: entry.relation === 'owner' }
    }
    return { shouldSave: false }
  }

  entry.deviceHostname = hostLabel
  entry.updatedAt = at
  const base = {
    scope: { kind: 'device' as const },
    projectPath: entry.projectPath,
    chatId: entry.chatId,
    taskTitle: entry.title,
    deviceId,
    deviceHostname: hostLabel,
    at,
  }
  if (ev.type === 'question_req') {
    if (!markDecisionReported(entry, decisionKey('question', ev.requestId))) {
      return { shouldSave: false }
    }
    const qText = ev.questions[0]?.question ?? '子任务提出了一个问题'
    return {
      shouldSave: true,
      event: {
        ...base,
        source: 'task.decision_needed',
        requestId: ev.requestId,
        summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) 需要你决策（question:${ev.requestId}）：${qText.slice(0, 220)}`,
        dedupeKey: `rem-q:${deviceId}:${entry.chatId}:${ev.requestId}`,
      },
    }
  }
  if (ev.type === 'approval_req') {
    if (!markDecisionReported(entry, decisionKey('approval', ev.requestId))) {
      return { shouldSave: false }
    }
    return {
      shouldSave: true,
      event: {
        ...base,
        source: 'task.decision_needed',
        requestId: ev.requestId,
        summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) 等待审批（approval:${ev.requestId}）：${ev.tool} ${ev.summary ?? ''}`.slice(0, 300),
        dedupeKey: `rem-ap:${deviceId}:${entry.chatId}:${ev.requestId}`,
      },
    }
  }
  if (ev.type === 'workspace_promotion_req') {
    if (!markDecisionReported(entry, decisionKey('promotion', ev.requestId))) {
      return { shouldSave: false }
    }
    return {
      shouldSave: true,
      invalidateOwnerBoard: entry.relation === 'owner',
      event: {
        ...base,
        source: 'task.decision_needed',
        requestId: ev.requestId,
        summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) 申请晋升工作区（promotion:${ev.requestId}）：${ev.reason.slice(0, 220)}`,
        dedupeKey: `rem-prom:${deviceId}:${entry.chatId}:${ev.requestId}`,
      },
    }
  }
  if (ev.type === 'error') {
    entry.lastError = ev.message.slice(0, 220)
    return {
      shouldSave: true,
      event: {
        ...base,
        source: 'task.error',
        summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) 发生错误：${ev.message.slice(0, 220)}`,
        dedupeKey: `rem-err:${deviceId}:${entry.chatId}:${body.seq}`,
      },
    }
  }
  entry.lastTurnState = ev.state
  if (ev.state === 'idle') delete entry.lastError
  if (ev.state === 'idle' && entry.reportedDecisionKeys?.some(k => k.startsWith('promotion:')) === true) {
    return { shouldSave: true, invalidateOwnerBoard: entry.relation === 'owner' }
  }
  return {
    shouldSave: true,
    event: {
      ...base,
      source: 'task.completed',
      summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) 已进入 ${ev.state}（reason=${ev.reason ?? 'done'}）`,
      dedupeKey: `rem-end:${deviceId}:${entry.chatId}:${body.seq}`,
    },
  }
}

/** 将远端 `task.remoteStatus` 变化翻译为本地 HostControlEvent。 */
export function translateRemoteStatusControlEvent(
  deviceId: string,
  hostLabel: string,
  entry: TrackedRemoteTask,
  status: TaskRemoteStatus,
  at: string,
): HostControlEvent | undefined {
  const prState = status.pr?.state ?? 'none'
  const ciState = status.ci?.state ?? 'none'
  const deliveryPhase = status.delivery?.phase ?? 'none'
  const base = {
    scope: { kind: 'device' as const },
    projectPath: entry.projectPath,
    chatId: entry.chatId,
    taskTitle: entry.title,
    deviceId,
    deviceHostname: hostLabel,
    at,
  }
  if (prState === 'merged') {
    return {
      ...base,
      source: 'task.pr_merged',
      summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) PR#${status.pr?.number ?? '?'} 已合并，可按规则安全归档回收 Worktree`,
      dedupeKey: `rem-merged:${deviceId}:${entry.chatId}`,
    }
  }
  if (deliveryPhase === 'paused') {
    const reason = status.delivery?.pausedReason ?? '需要人工介入'
    return {
      ...base,
      source: 'task.delivery_paused',
      summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) 自动交付已暂停：${reason}`,
      dedupeKey: `rem-paused:${deviceId}:${entry.chatId}:${reason}`,
    }
  }
  if (ciState === 'failed') {
    return {
      ...base,
      source: 'task.ci_failed',
      summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) PR#${status.pr?.number ?? '?'} CI 检查失败`,
      dedupeKey: `rem-ci:${deviceId}:${entry.chatId}:${status.headSha ?? status.syncedAt}`,
    }
  }
  return undefined
}

/** 根据重连对账返回的远端摘要，更新 `lastRemoteSignature`/`lastTurnState` 并按需生成补发控制事件。 */
export function applyReconcileDigestTransition(
  deviceId: string,
  hostLabel: string,
  entry: TrackedRemoteTask,
  remoteDigest: HostAgentTaskDigest,
  nowIso: string,
): { dirty: boolean; event?: HostControlEvent } {
  const sig = `${remoteDigest.prState ?? 'none'}|${remoteDigest.ciState ?? 'none'}|${remoteDigest.deliveryPhase ?? 'none'}`
  if (remoteDigest.prState === 'merged' && entry.lastRemoteSignature !== sig) {
    entry.lastRemoteSignature = sig
    return {
      dirty: true,
      event: {
        scope: { kind: 'device' },
        projectPath: entry.projectPath,
        chatId: entry.chatId,
        taskTitle: entry.title,
        deviceId,
        deviceHostname: hostLabel,
        source: 'task.pr_merged',
        summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) PR#${remoteDigest.prNumber ?? '?'} 已合并（重连对账发现）`,
        dedupeKey: `rem-merged:${deviceId}:${entry.chatId}`,
        at: nowIso,
      },
    }
  }
  if (entry.lastTurnState !== remoteDigest.turnState) {
    const prevTurnState = entry.lastTurnState
    entry.lastTurnState = remoteDigest.turnState
    if (
      prevTurnState === 'running' &&
      (remoteDigest.turnState === 'idle' || remoteDigest.turnState === 'interrupted') &&
      remoteDigest.blockedKind === undefined
    ) {
      return {
        dirty: true,
        event: {
          scope: { kind: 'device' },
          projectPath: entry.projectPath,
          chatId: entry.chatId,
          taskTitle: entry.title,
          deviceId,
          deviceHostname: hostLabel,
          source: 'task.completed',
          summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) 已进入 ${remoteDigest.turnState}（重连对账发现）`,
          dedupeKey: `rem-reconcile-end:${deviceId}:${entry.chatId}:${remoteDigest.updatedAt}`,
          at: nowIso,
        },
      }
    }
    return { dirty: true }
  }
  return { dirty: false }
}

export function buildReconcileDecisionControlEvent(
  deviceId: string,
  hostLabel: string,
  dec: HostAgentPendingDecision,
  nowIso: string,
): HostControlEvent {
  return {
    scope: { kind: 'device' },
    projectPath: dec.projectPath,
    chatId: dec.chatId,
    taskTitle: dec.taskTitle,
    ...(dec.branch !== undefined ? { branch: dec.branch } : {}),
    deviceId,
    deviceHostname: hostLabel,
    source: 'task.decision_needed',
    requestId: dec.requestId,
    summary: `[${hostLabel}|${deviceId}] 任务「${dec.taskTitle}」(${dec.chatId}) 等待决策（${dec.kind}:${dec.requestId}）：${dec.summary.slice(0, 200)}`,
    dedupeKey: `rem-${dec.kind === 'approval' ? 'ap' : dec.kind === 'promotion' ? 'prom' : 'q'}:${deviceId}:${dec.chatId}:${dec.requestId}`,
    at: nowIso,
  }
}

export function buildMissedArchivedControlEvent(
  entry: TrackedRemoteTask,
  hostLabel: string,
  at: string,
): HostControlEvent | undefined {
  if (
    entry.relation !== 'owner' ||
    entry.lastTurnState === 'idle' ||
    entry.lastTurnState === 'interrupted'
  ) {
    return undefined
  }
  return {
    scope: { kind: 'device' },
    projectPath: entry.projectPath,
    chatId: entry.chatId,
    taskTitle: entry.title,
    deviceId: entry.deviceId,
    deviceHostname: hostLabel,
    source: 'task.completed',
    summary: `[${hostLabel}|${entry.deviceId}] 任务「${entry.title}」(${entry.chatId}) 已在目标节点结束并归档（对账补发，请查看任务详情并向用户汇报）`,
    dedupeKey: `rem-archived-end:${entry.deviceId}:${entry.chatId}`,
    at,
  }
}
