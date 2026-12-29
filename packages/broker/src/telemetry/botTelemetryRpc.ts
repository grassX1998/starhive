import {
  botTelemetryDismissPayloadSchema,
  botTelemetryListPayloadSchema,
  botTelemetryPromoteToPlanPayloadSchema,
  type BotDefinition,
  type BotRpcAction,
  type BotTelemetryDismissResponse,
  type BotTelemetryListResponse,
  type BotTelemetryPromoteToPlanResponse,
} from '@starhive/protocol'

import { parseBotRpcPayload } from '../bot/rpcValidation.js'
import { materializeFindingToPlanTask } from '../flow/findingDispatch.js'
import { deviceWorkspacePathFor, ensureDeviceWorkspace } from '../hostAgent/deviceWorkspace.js'
import { BrokerRequestError } from '../shared/errors.js'
import { FindingDedupeStore, scopeKeyForProjectPath } from './findingDedupeStore.js'
import { TelemetryFindingInboxStore, inboxItemToFinding } from './findingInboxStore.js'
import type { TelemetryLocalBotTarget } from './phase2Runner.js'

export interface BotTelemetryRpcDeps {
  brokerRoot: string
  inboxStore: TelemetryFindingInboxStore
  dedupeStore: FindingDedupeStore
  resolveLocalBotTarget: (botId: string) => TelemetryLocalBotTarget | null
  resolveDeviceWorkspace?: () => Promise<string>
  now?: () => Date
}

/**
 * 托管 Bot 控制面遥测 RPC 处理器（`bot.rpc` actions：`telemetry.list` / `telemetry.promoteToPlan` / `telemetry.dismiss`）：
 * - `telemetry.list`：查询归属 Bot 的 Tier 1 聚合观测项；
 * - `telemetry.promoteToPlan`：人工确认将 Tier 1 观测项一键升级为归属 Bot 的只读 Plan Task（保留 `sourceTrust`/`taintSources`）；
 * - `telemetry.dismiss`：写入归属 Bot 宿主 `FindingDedupeStore` 永久忽略指纹并清理观测项，实现一处忽略、全网静默。
 */
export class BotTelemetryRpcHandler {
  private readonly now: () => Date

  constructor(private readonly deps: BotTelemetryRpcDeps) {
    this.now = deps.now ?? (() => new Date())
  }

  async dispatch(
    bot: BotDefinition,
    action: BotRpcAction,
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    switch (action) {
      case 'telemetry.list': {
        const parsed = parseBotRpcPayload(botTelemetryListPayloadSchema, payload, action)
        const res: BotTelemetryListResponse = this.deps.inboxStore.list(bot.id, {
          ...(parsed.includePromoted !== undefined ? { includePromoted: parsed.includePromoted } : {}),
        })
        return res
      }
      case 'telemetry.promoteToPlan': {
        return this.promoteToPlan(bot, payload)
      }
      case 'telemetry.dismiss': {
        return this.dismiss(bot, payload)
      }
      default:
        throw new BrokerRequestError('BAD_REQUEST', `unsupported telemetry action: ${action}`)
    }
  }

  private async promoteToPlan(
    bot: BotDefinition,
    payload: Record<string, unknown>,
  ): Promise<BotTelemetryPromoteToPlanResponse> {
    const parsed = parseBotRpcPayload(
      botTelemetryPromoteToPlanPayloadSchema,
      payload,
      'telemetry.promoteToPlan',
    )
    const item = this.deps.inboxStore.get(bot.id, parsed.fingerprint)
    if (item === undefined) {
      throw new BrokerRequestError('NOT_FOUND', `未找到遥测观测项 "${parsed.fingerprint}"`)
    }
    const localTarget = this.deps.resolveLocalBotTarget(bot.id)
    if (localTarget === null) {
      throw new BrokerRequestError('INTERNAL', `Bot "${bot.id}" 运行时暂不可用`)
    }

    const nowIso = this.now().toISOString()
    const isPlatformOrInfra = item.domain === 'platform_engine' || item.domain === 'infra_ops'
    const resolvedProjectPath =
      parsed.projectPath ??
      (!isPlatformOrInfra && item.projectPaths.length > 0 ? item.projectPaths[0] : undefined)
    const targetProjectPath =
      resolvedProjectPath ??
      (this.deps.resolveDeviceWorkspace !== undefined
        ? await this.deps.resolveDeviceWorkspace()
        : await ensureDeviceWorkspace(this.deps.brokerRoot).catch(() =>
            deviceWorkspacePathFor(this.deps.brokerRoot),
          ))

      const hasTaint =
        item.sourceTrust === 'untrusted' ||
        (item.taintSources !== undefined && item.taintSources.length > 0)
    const res = await materializeFindingToPlanTask({
      brokerRoot: this.deps.brokerRoot,
      projectPath: targetProjectPath,
      finding: inboxItemToFinding(item),
      dedupeStore: this.deps.dedupeStore,
      createTask: localTarget.createTask,
      confirmations: localTarget.confirmations,
      sourceLabel: '遥测聚合观测升级',
      sourceTrust: item.sourceTrust,
      ...(hasTaint ? { taintSources: item.taintSources, triggerOrigin: 'external' as const } : {}),
      nowIso,
    })

    if (res.skipped === 'dismissed') {
      this.deps.inboxStore.remove(bot.id, item.fingerprint, nowIso)
      throw new BrokerRequestError('CONFLICT', `指纹 "${res.fingerprint}" 已被永久忽略，无法升级为 Plan Task`)
    }

    const updated =
      this.deps.inboxStore.markPromoted(bot.id, item.fingerprint, res.chatId, nowIso) ?? {
        ...item,
        promotedChatId: res.chatId,
        promotedAt: nowIso,
      }
    localTarget.onPlanTaskMutated?.()

    return {
      item: updated,
      chatId: res.chatId,
      reused: res.reused,
      projectPath: res.projectPath,
    }
  }

  private dismiss(
    bot: BotDefinition,
    payload: Record<string, unknown>,
  ): BotTelemetryDismissResponse {
    const parsed = parseBotRpcPayload(botTelemetryDismissPayloadSchema, payload, 'telemetry.dismiss')
    const nowIso = this.now().toISOString()
    const item = this.deps.inboxStore.get(bot.id, parsed.fingerprint)
    const isPlatformOrInfra =
      item === undefined || item.domain === 'platform_engine' || item.domain === 'infra_ops'
    const scopeKey = scopeKeyForProjectPath(
      !isPlatformOrInfra && item.projectPaths.length === 1 ? item.projectPaths[0] : undefined,
    )
    const record = this.deps.dedupeStore.recordDismissed({
      scopeKey,
      fingerprint: parsed.fingerprint,
      ...(item !== undefined ? { category: item.category } : {}),
      title:
        item !== undefined
          ? `[遥测聚类] ${item.category}/${item.signalKind} (${item.targetKey})`
          : parsed.fingerprint,
      ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
      dismissedAt: nowIso,
    })
    this.deps.inboxStore.remove(bot.id, parsed.fingerprint, nowIso)
    return {
      dismissed: true,
      fingerprint: record.fingerprint,
    }
  }
}
