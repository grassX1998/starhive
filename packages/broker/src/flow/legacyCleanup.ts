import {
  isTargetInBotScope,
  type BotDefinition,
  type BotTagsRecord,
  type ScenarioFlow,
} from '@starhive/protocol'

export interface ActiveBotFlowEntry {
  bot: BotDefinition
  flow: ScenarioFlow
}

export interface ActiveBotFlowIndex {
  byId: Map<string, ActiveBotFlowEntry[]>
  byNormalizedName: Map<string, ActiveBotFlowEntry[]>
}

export interface LegacyHostFlowSupersedeMatch {
  botId: string
  flowId: string
  matchKind: 'id' | 'name'
}

/** 判定 Flow 是否为旧版 Cron 迁移产生的副本（`createdBy === 'cron_migration'` 或 ID 以 `cron_` 开头）。 */
export function isLegacyCronMigratedFlow(
  flow: Pick<ScenarioFlow, 'id' | 'createdBy'>,
): boolean {
  return flow.createdBy === 'cron_migration' || flow.id.startsWith('cron_')
}

/** 规范化 Flow 名称用于跨 Bot 同名去重比对。 */
export function normalizeFlowNameForDedupe(name: string): string {
  return name.trim().toLowerCase()
}

/** 提取 Flow 步骤或预检中的主项目路径（用于判断 Scenario Bot 领地覆盖）。 */
export function extractFlowProjectPath(flow: Pick<ScenarioFlow, 'preflight' | 'steps'>): string | undefined {
  const preTarget = flow.preflight?.target
  if (
    preTarget !== undefined &&
    typeof preTarget === 'object' &&
    'projectPath' in preTarget &&
    typeof preTarget.projectPath === 'string'
  ) {
    const trimmed = preTarget.projectPath.trim()
    if (trimmed.length > 0) return trimmed
  }
  for (const step of flow.steps) {
    if (
      step.kind === 'dispatch_task' &&
      typeof step.target === 'object' &&
      'projectPath' in step.target &&
      typeof step.target.projectPath === 'string'
    ) {
      const trimmed = step.target.projectPath.trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return undefined
}

/**
 * 为活跃（未归档）的非 Host Bot（`scenario` / `starhive`）预建 Flow ID 与规范化名称索引。
 * 已归档 Bot 或 `host` Bot 不计入接管方，避免误清理未迁移或无活跃接管方的旧 Flow。
 */
export function buildActiveBotFlowIndex(
  activeNonHostBots: readonly BotDefinition[],
  listFlows: (botId: string) => readonly ScenarioFlow[],
): ActiveBotFlowIndex {
  const byId = new Map<string, ActiveBotFlowEntry[]>()
  const byNormalizedName = new Map<string, ActiveBotFlowEntry[]>()

  for (const bot of activeNonHostBots) {
    if (bot.archived === true || bot.kind === 'host') continue
    for (const flow of listFlows(bot.id)) {
      const entry: ActiveBotFlowEntry = { bot, flow }
      const idBucket = byId.get(flow.id)
      if (idBucket !== undefined) idBucket.push(entry)
      else byId.set(flow.id, [entry])

      const normName = normalizeFlowNameForDedupe(flow.name)
      if (normName.length > 0) {
        const nameBucket = byNormalizedName.get(normName)
        if (nameBucket !== undefined) nameBucket.push(entry)
        else byNormalizedName.set(normName, [entry])
      }
    }
  }

  return { byId, byNormalizedName }
}

/**
 * 检查位于 `bot:host:<hostDeviceId>` 的遗留迁移 Flow 是否已被活跃非 Host Bot 接管：
 * 1. 仅对 `isLegacyCronMigratedFlow(flow)` 生效，绝不误判用户手工创建的非迁移 Flow；
 * 2. 优先按同 `flow.id` 匹配（例如 `cron_cron-xxx` 已迁入 Scenario Bot）；
 * 3. 其次按规范化同名匹配，且要求接管 Bot 宿主在同一设备或其领地覆盖该设备/项目，防止跨无关节点同名误伤。
 */
export function findSupersedingActiveBotForLegacyHostFlow(input: {
  flow: Pick<ScenarioFlow, 'id' | 'name' | 'createdBy' | 'preflight' | 'steps'>
  hostDeviceId: string
  index: ActiveBotFlowIndex
  tags?: BotTagsRecord
}): LegacyHostFlowSupersedeMatch | null {
  const { flow, hostDeviceId, index, tags } = input
  if (!isLegacyCronMigratedFlow(flow)) return null

  const idMatches = index.byId.get(flow.id)
  if (idMatches !== undefined && idMatches.length > 0) {
    const first = idMatches[0]!
    return { botId: first.bot.id, flowId: first.flow.id, matchKind: 'id' }
  }

  const normName = normalizeFlowNameForDedupe(flow.name)
  if (normName.length === 0) return null
  const nameMatches = index.byNormalizedName.get(normName)
  if (nameMatches === undefined || nameMatches.length === 0) return null

  const projectPath = extractFlowProjectPath(flow)
  for (const candidate of nameMatches) {
    const sameHost = candidate.bot.hostDeviceId === hostDeviceId
    const inScope = isTargetInBotScope(
      candidate.bot,
      {
        deviceId: hostDeviceId,
        ...(projectPath !== undefined ? { projectPath } : {}),
      },
      tags,
    )
    if (sameHost || inScope) {
      return { botId: candidate.bot.id, flowId: candidate.flow.id, matchKind: 'name' }
    }
  }

  return null
}

/** 构造调度引擎运行时防双跑检查器：若 `bot.kind === 'host'` 的旧迁移 Flow 已被活跃非 Host Bot 接管则跳过并去重打日志。 */
export function createSupersededHostFlowChecker(input: {
  activeNonHostBots: readonly BotDefinition[]
  listFlows: (botId: string) => readonly ScenarioFlow[]
  tags?: BotTagsRecord
  loggedKeys?: Set<string>
  onLog?: (message: string) => void
  onSuperseded?: (bot: BotDefinition, flow: ScenarioFlow, match: LegacyHostFlowSupersedeMatch) => void
}): (bot: BotDefinition, flow: ScenarioFlow) => boolean {
  const active = input.activeNonHostBots.filter(b => b.archived !== true && b.kind !== 'host')
  if (active.length === 0) return () => false
  const index = buildActiveBotFlowIndex(active, input.listFlows)
  return (bot, flow) => {
    if (bot.kind !== 'host') return false
    const match = findSupersedingActiveBotForLegacyHostFlow({
      flow,
      hostDeviceId: bot.hostDeviceId,
      index,
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
    })
    if (match === null) return false
    if (input.onLog !== undefined) {
      const logKey = `${bot.id}::${flow.id}::${match.botId}`
      if (input.loggedKeys === undefined || !input.loggedKeys.has(logKey)) {
        input.loggedKeys?.add(logKey)
        input.onLog(
          `skipping superseded legacy host flow ${bot.id}/${flow.id} -> ${match.botId}/${match.flowId} (${match.matchKind})`,
        )
      }
    }
    input.onSuperseded?.(bot, flow, match)
    return true
  }
}
