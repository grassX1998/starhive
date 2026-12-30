import {
  DEFAULT_ENGINE,
  STARHIVE_BOT_ID,
  isHiddenSystemWorkspacePath,
  isMissionProgressRunning,
  isTaskOwnedByBot,
  listActiveScenarioBotIdsFromBots,
  type BotDefinition,
  type BotKind,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentReplyContext,
  type HostAgentSummary,
  type HostAgentTaskConfirmation,
  type HostAgentTaskDigest,
  type Project,
  type SessionInfo,
} from '@starhive/protocol'
import { chatOwnerProject, projectForCwd } from '../state/projects'

import {
  buildTaskReplyContext,
  classifyConfirmationQuickAction,
  type ConfirmationQuickAction,
} from '../components/hostAgent/HostAgentConfirmationActions'
import {
  countBadgeAttentionItems,
  type UnifiedAttentionItem,
} from '../components/sidebar/taskQueue'

export interface HostAttentionExplicitItem {
  item: HostAgentTaskConfirmation
  action: Extract<ConfirmationQuickAction, { kind: 'explicit' }>
}

export interface HostAttentionPrefillItem {
  item: HostAgentTaskConfirmation
  action: Extract<ConfirmationQuickAction, { kind: 'plan_prefill_fallback' }>
}

export interface HostAttentionBatchClassification {
  explicit: HostAttentionExplicitItem[]
  prefill: HostAttentionPrefillItem[]
  blockedCount: number
}

/**
 * 严格复用 `classifyConfirmationQuickAction` 的 Fail-Closed 批量分类：
 * - `tainted === true`、不可推荐分类、`high/critical` 级别 `plan_approval` 一律归入 `blockedCount`，绝不暴露直发；
 * - 无显式 `recommendedAction` 的普通 `plan_approval` 仅归入 `prefill`，绝不盲发。
 */
export function classifyHostAttentionBatchAction(
  confirmations: readonly HostAgentTaskConfirmation[] | undefined,
): HostAttentionBatchClassification {
  const explicit: HostAttentionExplicitItem[] = []
  const prefill: HostAttentionPrefillItem[] = []
  let blockedCount = 0
  for (const item of confirmations ?? []) {
    if (item.state !== 'pending') continue
    const action = classifyConfirmationQuickAction(item)
    if (action.kind === 'explicit') {
      explicit.push({ item, action })
    } else if (action.kind === 'plan_prefill_fallback') {
      prefill.push({ item, action })
    } else {
      blockedCount += 1
    }
  }
  return { explicit, prefill, blockedCount }
}

export function countMobilePendingApprovals(
  chatsByDevice: Record<string, readonly ChatSummary[]>,
  unifiedAttention?: readonly UnifiedAttentionItem[],
): number {
  if (unifiedAttention !== undefined) {
    return countBadgeAttentionItems(unifiedAttention)
  }
  let total = 0
  for (const chats of Object.values(chatsByDevice)) {
    for (const c of chats) {
      if (!c.archived && (c.pendingApprovals ?? 0) > 0) total += 1
    }
  }
  return total
}

export function countMobileBotAttention(
  bots: readonly BotDefinition[],
  botSummaries: Readonly<Record<string, HostAgentSummary>>,
  offlineBotIds: ReadonlySet<string>,
): number {
  let total = 0
  for (const bot of bots) {
    if (bot.archived === true || offlineBotIds.has(bot.id)) continue
    const summary = botSummaries[bot.id]
    if (!summary) continue
    total += summary.pendingDecisionsCount + (summary.unconfirmedTasksCount ?? 0)
  }
  return total
}

export function blurFocusedInput(): boolean {
  const el = document.activeElement
  if (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement ||
    (el instanceof HTMLElement && el.isContentEditable)
  ) {
    el.blur()
    return true
  }
  return false
}

export interface MobileBotTaskStats {
  total: number
  activeCount: number
  runningCount: number
  pendingApprovalCount: number
}

export interface MobileBotListEntry {
  bot: BotDefinition
  offline: boolean
  summary: HostAgentSummary | undefined
  taskStats: MobileBotTaskStats
  botPendingCount: number
  urgentCount: number
  lastInteractionMs: number
}

function parseBotTimeMs(...values: Array<string | number | undefined>): number {
  for (const raw of values) {
    if (typeof raw === 'number') {
      if (Number.isFinite(raw) && raw > 0) return raw
      continue
    }
    if (!raw) continue
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function isStarhiveBot(bot: Pick<BotDefinition, 'id' | 'kind'>): boolean {
  return bot.id === STARHIVE_BOT_ID || bot.kind === 'starhive'
}

/**
 * 移动端 Bot 固定默认排序（严禁按运行态、待审批/待确认数、未读数、活跃时间或在线态动态重排）：
 * 1. `bot:starhive` 主助手始终固定首位；
 * 2. 其余 Scenario Bot 按 `createdAt` 升序 → 名称字典序 → `id` 字典序稳定排列；
 * 3. 动态状态仅保留在 `MobileBotListEntry` 的角标/运行态/离线字段中，供 Rail 视觉提示展示，绝不影响图标位置。
 */
export function sortMobileBots(params: {
  bots: readonly BotDefinition[]
  botSummaries: Readonly<Record<string, HostAgentSummary>>
  offlineBotIds: ReadonlySet<string>
  chatsByDevice?: Record<string, readonly ChatSummary[]>
}): MobileBotListEntry[] {
  const { bots, botSummaries, offlineBotIds, chatsByDevice } = params
  const entries: MobileBotListEntry[] = []

  for (const bot of bots) {
    if (bot.archived === true) continue
    const offline = offlineBotIds.has(bot.id)
    const summary = botSummaries[bot.id]
    const botPendingCount = offline
      ? 0
      : (summary?.pendingDecisionsCount ?? 0) + (summary?.unconfirmedTasksCount ?? 0)
    const taskStats =
      chatsByDevice !== undefined
        ? summarizeMobileBotTasks(filterMobileChatsForBot(chatsByDevice, bot, bots))
        : { total: 0, activeCount: 0, runningCount: 0, pendingApprovalCount: 0 }
    const urgentCount = botPendingCount + taskStats.pendingApprovalCount
    const lastInteractionMs = parseBotTimeMs(summary?.updatedAt, bot.updatedAt)
    entries.push({
      bot,
      offline,
      summary,
      taskStats,
      botPendingCount,
      urgentCount,
      lastInteractionMs,
    })
  }

  return entries.sort((a, b) => {
    const aStar = isStarhiveBot(a.bot)
    const bStar = isStarhiveBot(b.bot)
    if (aStar !== bStar) return aStar ? -1 : 1
    if (a.bot.createdAt !== b.bot.createdAt) {
      return a.bot.createdAt - b.bot.createdAt
    }
    const nameDiff = a.bot.name.localeCompare(b.bot.name)
    if (nameDiff !== 0) return nameDiff
    return a.bot.id.localeCompare(b.bot.id)
  })
}

/**
 * 移动端 Bot 任务归属判定：
 * - 复用 `@starhive/protocol` 的 `isTaskOwnedByBot` 与活跃 Scenario Bot 集合；
 * - 严格排除跨项目 Subtask（`parentTask !== undefined`）与独立 Mission，避免混入 `bot:starhive`；
 * - `activeScenarioBotIds` 缺省（`allBots` 冷启动尚未就绪）时禁止将 `bot:scn_*` 兜底归类到 `bot:starhive`。
 */
export function isMobileChatOwnedByBot(
  chat: Pick<ChatSummary, 'orchestrator' | 'parentTask'>,
  botId: string,
  botKind: BotKind,
  activeScenarioBotIds?: ReadonlySet<string>,
): boolean {
  if (chat.parentTask !== undefined) return false
  return isTaskOwnedByBot(chat.orchestrator, {
    botId,
    botKind,
    ...(activeScenarioBotIds !== undefined
      ? { listActiveScenarioBotIds: () => activeScenarioBotIds }
      : {}),
  })
}

function normalizeBoardTurnState(raw: string): ChatSummary['turnState'] {
  if (raw === 'idle' || raw === 'running' || raw === 'interrupted' || raw === 'unknown') {
    return raw
  }
  return 'idle'
}

function buildFallbackChatSummaryFromBoardDigest(digest: HostAgentTaskDigest): ChatSummary {
  const summary: ChatSummary = {
    chatId: digest.chatId,
    engine: digest.engine,
    cwd: digest.projectPath,
    projectPath: digest.projectPath,
    mode: 'default',
    kind: 'task',
    turnState: normalizeBoardTurnState(digest.turnState),
    pendingApprovals: digest.blockedKind !== undefined ? 1 : 0,
    lastSeq: 0,
    title: digest.title,
    createdAt: digest.updatedAt,
    updatedAt: digest.updatedAt,
  }
  if (digest.orchestrator !== undefined) summary.orchestrator = digest.orchestrator
  if (digest.taskKind !== undefined) summary.taskKind = digest.taskKind
  if (digest.taskIntent !== undefined) summary.taskIntent = digest.taskIntent
  if (digest.recyclePolicy !== undefined) summary.recyclePolicy = digest.recyclePolicy
  if (digest.deliveryMode !== undefined) summary.deliveryMode = digest.deliveryMode
  if (digest.autoRecycleAt !== undefined) summary.autoRecycleAt = digest.autoRecycleAt
  if (digest.recycleStalled !== undefined) summary.recycleStalled = digest.recycleStalled
  if (digest.managedMissionId !== undefined) summary.managedMissionId = digest.managedMissionId
  if (digest.missionProgress !== undefined) summary.missionProgress = digest.missionProgress
  if (digest.stallLevel !== undefined) summary.stallLevel = digest.stallLevel
  if (digest.stalledSince !== undefined) summary.stalledSince = digest.stalledSince
  if (digest.runningSubagents !== undefined) summary.runningSubagents = digest.runningSubagents
  if (digest.runningBgTasks !== undefined) summary.runningBgTasks = digest.runningBgTasks
  return summary
}

/**
 * 将 Bot 实时状态板 `session.board?.activeTasks` 合入移动端 `chatsByDevice`：
 * - 已有同 `chatId` 但缺 `orchestrator`（如远端 Broker 尚未升级重启）时补齐 `orchestrator`；
 * - 尚未出现在 `chatsByDevice` 的归属活跃任务构造轻量 `ChatSummary` 合入目标设备（缺省 `deviceId` 回落 `bot.hostDeviceId`），
 *   确保移动端「任务」Tab 与桌面端状态板口径一致。
 */
export function mergeBotBoardTasksIntoMobileChats(
  chatsByDevice: Record<string, readonly ChatSummary[]>,
  boardTasks: readonly HostAgentTaskDigest[] | undefined,
  bot: Pick<BotDefinition, 'id' | 'kind' | 'hostDeviceId'> | undefined,
  allBots: readonly Pick<BotDefinition, 'id' | 'kind' | 'archived'>[],
): Record<string, readonly ChatSummary[]> {
  if (bot === undefined || boardTasks === undefined || boardTasks.length === 0) {
    return chatsByDevice
  }
  const activeScenarioBotIds =
    allBots.length > 0 ? listActiveScenarioBotIdsFromBots(allBots) : undefined
  const ownedTasks = boardTasks.filter(task =>
    isMobileChatOwnedByBot({ orchestrator: task.orchestrator }, bot.id, bot.kind, activeScenarioBotIds),
  )
  if (ownedTasks.length === 0) return chatsByDevice

  const merged: Record<string, ChatSummary[]> = {}
  const existingByChatId = new Map<string, { deviceId: string; index: number }>()
  for (const [deviceId, list] of Object.entries(chatsByDevice)) {
    const copy = [...list]
    merged[deviceId] = copy
    for (let i = 0; i < copy.length; i += 1) {
      const item = copy[i]!
      if (!existingByChatId.has(item.chatId)) {
        existingByChatId.set(item.chatId, { deviceId, index: i })
      }
    }
  }

  let changed = false
  for (const digest of ownedTasks) {
    const hit = existingByChatId.get(digest.chatId)
    if (hit !== undefined) {
      const list = merged[hit.deviceId]!
      const existing = list[hit.index]!
      let next: ChatSummary | null = null
      if (existing.orchestrator === undefined && digest.orchestrator !== undefined) {
        next = { ...(next ?? existing), orchestrator: digest.orchestrator }
      }
      if (existing.managedMissionId === undefined && digest.managedMissionId !== undefined) {
        next = { ...(next ?? existing), managedMissionId: digest.managedMissionId }
      }
      if (existing.taskKind === undefined && digest.taskKind !== undefined) {
        next = { ...(next ?? existing), taskKind: digest.taskKind }
      }
      if (digest.missionProgress !== undefined) {
        next = { ...(next ?? existing), missionProgress: digest.missionProgress }
      }
      if (next !== null) {
        list[hit.index] = next
        changed = true
      }
      continue
    }
    const targetDeviceId = digest.deviceId ?? bot.hostDeviceId
    if (!targetDeviceId) continue
    const list = merged[targetDeviceId] ?? []
    merged[targetDeviceId] = list
    existingByChatId.set(digest.chatId, { deviceId: targetDeviceId, index: list.length })
    list.push(buildFallbackChatSummaryFromBoardDigest(digest))
    changed = true
  }

  for (const digest of ownedTasks) {
    const planId = digest.ownerPlanChatId
    if (planId === undefined || planId === digest.chatId) continue
    const planHit = existingByChatId.get(planId)
    if (planHit === undefined) continue
    const list = merged[planHit.deviceId]!
    const planChat = list[planHit.index]!
    if (planChat.managedMissionId === undefined) {
      list[planHit.index] = { ...planChat, managedMissionId: digest.chatId }
      changed = true
    }
  }

  return changed ? merged : chatsByDevice
}

/** 按指定 Bot 过滤移动端各设备未归档任务列表。 */
export function filterMobileChatsForBot(
  chatsByDevice: Record<string, readonly ChatSummary[]>,
  bot: Pick<BotDefinition, 'id' | 'kind'> | undefined,
  allBots: readonly Pick<BotDefinition, 'id' | 'kind' | 'archived'>[],
): Record<string, readonly ChatSummary[]> {
  if (bot === undefined) return {}
  const activeScenarioBotIds =
    allBots.length > 0 ? listActiveScenarioBotIdsFromBots(allBots) : undefined
  const filtered: Record<string, ChatSummary[]> = {}
  for (const [deviceId, chats] of Object.entries(chatsByDevice)) {
    const matched = chats.filter(
      chat => !chat.archived && isMobileChatOwnedByBot(chat, bot.id, bot.kind, activeScenarioBotIds),
    )
    if (matched.length > 0) {
      filtered[deviceId] = matched
    }
  }
  return filtered
}

/**
 * 汇总移动端归属某 Bot 的顶层任务统计（用于顶栏、Bot 列表卡片与概览角标联动）：
 * - 统一执行「合并 Plan↔Mission + 折叠归属活跃 Mission 的阶段子任务」；
 * - `activeCount` 对齐合并后的顶层未归档活跃任务总数（与任务列表「全部 (N)」和桌面端「活跃任务（N）」一致）；
 * - `runningCount` 纳入 `isMissionProgressRunning(missionProgress)` 与后台子任务运行态；
 * - `pendingApprovalCount` 合并 Plan / Mission / 阶段子任务的待审批态。
 */
export function summarizeMobileBotTasks(
  chatsByDevice: Record<string, readonly ChatSummary[]>,
): MobileBotTaskStats {
  const uniqueChats: ChatSummary[] = []
  const seenChatIds = new Set<string>()
  const missionById = new Map<string, ChatSummary>()
  for (const chats of Object.values(chatsByDevice)) {
    for (const chat of chats) {
      if (chat.archived || seenChatIds.has(chat.chatId)) continue
      seenChatIds.add(chat.chatId)
      uniqueChats.push(chat)
      if (chat.taskKind === 'orchestrator' || chat.missionProgress !== undefined) {
        missionById.set(chat.chatId, chat)
      }
    }
  }

  const boundMissionByPlanId = new Map<string, ChatSummary>()
  const mergedMissionIds = new Set<string>()
  for (const chat of uniqueChats) {
    if (chat.managedMissionId !== undefined && chat.managedMissionId !== chat.chatId) {
      const m = missionById.get(chat.managedMissionId)
      if (m !== undefined) {
        boundMissionByPlanId.set(chat.chatId, m)
        mergedMissionIds.add(m.chatId)
      }
    }
  }

  const childrenByMissionId = new Map<string, ChatSummary[]>()
  const topLevelChats: ChatSummary[] = []
  for (const chat of uniqueChats) {
    if (mergedMissionIds.has(chat.chatId)) continue
    const parentId = chat.orchestrator?.parentTaskId
    if (parentId !== undefined && parentId !== chat.chatId && missionById.has(parentId)) {
      const bucket = childrenByMissionId.get(parentId)
      if (bucket !== undefined) bucket.push(chat)
      else childrenByMissionId.set(parentId, [chat])
    } else {
      topLevelChats.push(chat)
    }
  }

  let runningCount = 0
  let pendingApprovalCount = 0
  for (const chat of topLevelChats) {
    const boundMission = boundMissionByPlanId.get(chat.chatId)
    const effectiveMissionId = boundMission?.chatId ?? chat.chatId
    const children = childrenByMissionId.get(effectiveMissionId) ?? []
    const hasPending =
      (chat.pendingApprovals ?? 0) > 0 ||
      (boundMission !== undefined && (boundMission.pendingApprovals ?? 0) > 0) ||
      children.some(c => (c.pendingApprovals ?? 0) > 0)
    if (hasPending) pendingApprovalCount += 1

    const missionProgress = boundMission?.missionProgress ?? chat.missionProgress
    const isMission =
      boundMission !== undefined ||
      chat.taskKind === 'orchestrator' ||
      chat.missionProgress !== undefined
    const chatOwnRunning =
      chat.turnState === 'running' ||
      (chat.runningSubagents ?? 0) > 0 ||
      (chat.runningBgTasks ?? 0) > 0
    let isRunning = false
    if (isMission) {
      const pausedOrFailed =
        missionProgress !== undefined &&
        (missionProgress.phase === 'paused' ||
          missionProgress.phase === 'waiting_decision' ||
          (missionProgress.failedStages ?? 0) > 0)
      if (!pausedOrFailed) {
        isRunning =
          isMissionProgressRunning(missionProgress) ||
          (boundMission !== undefined && chatOwnRunning)
      }
    } else {
      isRunning = chatOwnRunning
    }
    if (isRunning) runningCount += 1
  }

  const total = topLevelChats.length
  return { total, activeCount: total, runningCount, pendingApprovalCount }
}

/** 格式化移动端详情页顶栏副标题，自动屏蔽内部状态目录（如 `<root>/state/chats/<chatId>`）防裸 ID 泄露。 */
export function formatMobileChatSubtitle(deviceHostname: string, projectPath?: string): string {
  const trimmed = projectPath?.trim()
  if (
    !trimmed ||
    isHiddenSystemWorkspacePath(trimmed) ||
    /(?:^|[\\/])state[\\/]chats(?:[\\/]|$)/.test(trimmed)
  ) {
    return deviceHostname
  }
  const base = trimmed.split(/[\\/]/).filter(Boolean).pop()
  return base ? `${deviceHostname} · ${base}` : deviceHostname
}

export type MobileTaskRouteHint = Partial<
  Pick<ChatSummary, 'title' | 'taskKind' | 'projectPath' | 'missionProgress' | 'managedMissionId' | 'workspace'>
>

export function resolveMobileTaskRoute(params: {
  chatsByDevice: Record<string, readonly ChatSummary[]>
  devices: readonly DeviceSummary[]
  chatId: string
  projectPath?: string
  deviceId?: string
  hint?: MobileTaskRouteHint
}): { deviceId: string; chat: ChatSummary } | null {
  const { chatsByDevice, devices, chatId, projectPath, deviceId, hint } = params
  const entries = Object.entries(chatsByDevice)
  const hit =
    (deviceId !== undefined
      ? entries.find(([d]) => d === deviceId)?.[1].find(c => c.chatId === chatId)
      : undefined) ?? entries.flatMap(([, list]) => list).find(c => c.chatId === chatId)
  if (hit !== undefined) {
    const ownerDev = entries.find(([, list]) => list.includes(hit))?.[0] ?? deviceId ?? ''
    const merged: ChatSummary = {
      ...hit,
      ...(hit.taskKind === undefined && hint?.taskKind !== undefined ? { taskKind: hint.taskKind } : {}),
      ...(hit.missionProgress === undefined && hint?.missionProgress !== undefined ? { missionProgress: hint.missionProgress } : {}),
      ...(hit.projectPath === undefined && (hint?.projectPath ?? projectPath) !== undefined
        ? { projectPath: hint?.projectPath ?? projectPath }
        : {}),
    }
    return { deviceId: ownerDev, chat: merged }
  }
  const fallbackDeviceId = deviceId ?? devices[0]?.deviceId
  if (fallbackDeviceId === undefined) return null
  const home = devices.find(d => d.deviceId === fallbackDeviceId)?.home ?? '~'
  const nowIso = new Date().toISOString()
  const resolvedProjectPath = hint?.projectPath ?? projectPath
  return {
    deviceId: fallbackDeviceId,
    chat: {
      chatId,
      engine: DEFAULT_ENGINE,
      cwd: resolvedProjectPath ?? home,
      ...(resolvedProjectPath !== undefined ? { projectPath: resolvedProjectPath } : {}),
      mode: 'default',
      kind: 'task',
      ...(hint?.taskKind !== undefined ? { taskKind: hint.taskKind } : {}),
      ...(hint?.missionProgress !== undefined ? { missionProgress: hint.missionProgress } : {}),
      ...(hint?.managedMissionId !== undefined ? { managedMissionId: hint.managedMissionId } : {}),
      ...(hint?.workspace !== undefined ? { workspace: hint.workspace } : {}),
      turnState: 'running',
      pendingApprovals: 0,
      lastSeq: 0,
      title: hint?.title?.trim() || (hint?.taskKind === 'orchestrator' ? 'Mission 推进图' : '调研 Task'),
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  }
}

/**
 * 解析移动端任务卡片的归属 Bot（用于急件抽屉 / 项目详情跨入口长按引用跳转）：
 * - 优先匹配活跃（未归档）Scenario Bot；
 * - 无主手动任务或独立 Mission 兜底返回活跃 Starhive Bot ID（默认 `bot:starhive`）。
 */
export function resolveMobileTaskOwnerBotId(
  chat: Pick<ChatSummary, 'orchestrator' | 'parentTask'>,
  bots: readonly Pick<BotDefinition, 'id' | 'kind' | 'archived'>[],
): string {
  const activeScenarioBotIds = bots.length > 0 ? listActiveScenarioBotIdsFromBots(bots) : undefined
  for (const bot of bots) {
    if (bot.archived === true || isStarhiveBot(bot)) continue
    if (isMobileChatOwnedByBot(chat, bot.id, bot.kind, activeScenarioBotIds)) {
      return bot.id
    }
  }
  const starhive = bots.find(b => b.archived !== true && isStarhiveBot(b))
  return starhive?.id ?? STARHIVE_BOT_ID
}

/** 从移动端任务卡片（ChatSummary / Digest）统一构造无伪造 seq 的引用回复上下文。 */
export function buildMobileChatReplyContext(params: {
  chat: Pick<ChatSummary, 'chatId' | 'title' | 'engine' | 'cwd' | 'projectPath'>
  device?: Pick<DeviceSummary, 'deviceId' | 'hostname'>
  deviceId?: string
  confirmation?: HostAgentTaskConfirmation
  blockedSummary?: string
  branch?: string
  titleOverride?: string
}): HostAgentReplyContext {
  const { chat, device, deviceId, confirmation, blockedSummary, branch, titleOverride } = params
  const title = titleOverride?.trim() || chat.title?.trim() || `${chat.engine} 对话`
  const resolvedDeviceId = device?.deviceId ?? deviceId
  return buildTaskReplyContext(
    {
      chatId: chat.chatId,
      title,
      projectPath: chat.projectPath ?? chat.cwd,
      ...(branch !== undefined ? { branch } : {}),
      ...(resolvedDeviceId !== undefined ? { deviceId: resolvedDeviceId } : {}),
      ...(device?.hostname !== undefined ? { deviceHostname: device.hostname } : {}),
      ...(blockedSummary !== undefined ? { blockedSummary } : {}),
    },
    confirmation,
  )
}

const MOBILE_ACTIVE_BOT_STORAGE_KEY = 'starhive.mobile.activeBotId'

export function readStoredMobileActiveBotId(): string | undefined {
  try {
    const val = window.localStorage.getItem(MOBILE_ACTIVE_BOT_STORAGE_KEY)?.trim()
    return val ? val : undefined
  } catch {
    return undefined
  }
}

export function writeStoredMobileActiveBotId(botId: string): void {
  try {
    window.localStorage.setItem(MOBILE_ACTIVE_BOT_STORAGE_KEY, botId)
  } catch {
    // 忽略隐私模式或存储受限
  }
}

/** 过滤归属于指定托管项目的移动端未归档任务与终端会话。 */
export function filterProjectScopedMobileData(params: {
  project: Project
  projects: readonly Project[]
  device: DeviceSummary | undefined
  chats: readonly ChatSummary[]
  sessions: readonly SessionInfo[]
}): { projChats: ChatSummary[]; projSessions: SessionInfo[] } {
  const { project, projects, device, chats, sessions } = params
  const projChats = chats.filter(
    c =>
      !c.archived &&
      chatOwnerProject(projects, project.deviceId, c, device?.home)?.path === project.path,
  )
  const taskWorktreePaths = new Set(projChats.filter(c => c.kind === 'task').map(c => c.cwd))
  const projSessions = sessions.filter(
    s =>
      projectForCwd(projects, project.deviceId, s.cwd, device?.home)?.path === project.path ||
      taskWorktreePaths.has(s.cwd),
  )
  return { projChats, projSessions }
}
