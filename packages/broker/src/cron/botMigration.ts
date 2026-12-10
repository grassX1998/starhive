import {
  STARHIVE_BOT_ID,
  isTargetInBotScope,
  normalizeBotProjectPath,
  type BotDefinition,
  type BotTagsRecord,
  type CronJob,
} from '@starhive/protocol'

function matchesDeviceLevelBot(
  bot: BotDefinition,
  selfDeviceId: string,
  tags?: Pick<BotTagsRecord, 'deviceTags' | 'projectTags'>,
): number {
  const { scope } = bot
  if (scope.mode === 'cluster') return 10
  if (scope.mode === 'host') return 0
  if (scope.deviceIds?.includes(selfDeviceId) === true) return 50
  if (scope.tags !== undefined && scope.tags.length > 0 && tags !== undefined) {
    const devTags = tags.deviceTags[selfDeviceId]
    if (devTags !== undefined && scope.tags.some(t => devTags.includes(t))) {
      return 20
    }
  }
  return 0
}

function matchesProjectLevelBot(
  bot: BotDefinition,
  selfDeviceId: string,
  projectPath: string,
  tags?: Pick<BotTagsRecord, 'deviceTags' | 'projectTags'>,
): number {
  if (!isTargetInBotScope(bot, { deviceId: selfDeviceId, projectPath }, tags)) return 0
  const normPath = normalizeBotProjectPath(projectPath)
  const exactProject =
    bot.scope.mode === 'scoped' &&
    bot.scope.projects?.some(
      p => p.deviceId === selfDeviceId && normalizeBotProjectPath(p.projectPath) === normPath,
    ) === true
  if (exactProject) return 50
  if (bot.scope.mode === 'scoped' && bot.scope.deviceIds?.includes(selfDeviceId) === true) {
    return 30
  }
  return 10
}

/**
 * 为存量未归属（无 `botId` 或 `bot:host:*`）的 Cron 任务匹配归属 Scenario Bot：
 * - 按 `job.scope`（项目路径 / 设备级）匹配活跃的 `scenario` Bot；
 * - 优先宿主在本机且精确声明目标项目的 Scenario Bot；
 * - 未匹配到任何 Scenario Bot 时，兜底归属创世总控 `bot:starhive`。
 */
export function resolveLegacyCronOwnerBotId(
  job: CronJob,
  selfDeviceId: string,
  bots: readonly BotDefinition[],
  tags?: Pick<BotTagsRecord, 'deviceTags' | 'projectTags'>,
): string {
  const candidates: Array<{ bot: BotDefinition; score: number }> = []
  for (const bot of bots) {
    if (bot.kind !== 'scenario' || bot.archived === true) continue
    const baseScore =
      job.scope.kind === 'project'
        ? matchesProjectLevelBot(bot, selfDeviceId, job.scope.projectPath, tags)
        : matchesDeviceLevelBot(bot, selfDeviceId, tags)
    if (baseScore <= 0) continue
    const hostBonus = bot.hostDeviceId === selfDeviceId ? 100 : 0
    candidates.push({ bot, score: baseScore + hostBonus })
  }
  if (candidates.length === 0) return STARHIVE_BOT_ID
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (a.bot.createdAt !== b.bot.createdAt) return a.bot.createdAt - b.bot.createdAt
    return a.bot.id.localeCompare(b.bot.id)
  })
  return candidates[0]!.bot.id
}
