import { randomBytes } from 'node:crypto'

import {
  SCENARIO_BOT_ID_PREFIX,
  STARHIVE_BOT_ID,
  WORKSPACE_BOTS_REGISTRY_KEY,
  botMemoryBundleV2Schema,
  botMemoryNs2Key,
  botMemorySnapshotSchema,
  botRegistryRecordSchema,
  botUpsertInputSchema,
  createGenesisStarhiveBot,
  type BotDefinition,
  type BotMemoryBundleV2,
  type BotMemorySnapshot,
  type BotRegistryRecord,
  type BotUpsertInput,
  type EngineName,
} from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'

export interface ListBotsOptions {
  /** 是否包含已归档的 Bot（默认 false）。 */
  includeArchived?: boolean
}

function generateScenarioBotId(): string {
  return `${SCENARIO_BOT_ID_PREFIX}${randomBytes(6).toString('hex')}`
}

/**
 * Workspace NS2 Bot 注册表同步服务：
 * - 权威存储：`bots.registry`、`bots.memory.<botId>`；
 * - 写入门禁：活跃入域成员可写并自动 Eager Push 至全网；
 * - 自动创世：Root 节点上按需幂等补齐 `bot:starhive`（全局唯一，不可删除或迁出 Root）。
 */
export class WorkspaceBotRegistryService {
  private readonly now: () => number

  constructor(
    private readonly workspace: WorkspaceRuntime,
    options?: { now?: () => number },
  ) {
    this.now = options?.now ?? (() => Date.now())
  }

  canWrite(): boolean {
    return this.workspace.canWrite
  }

  isTrustedDevice(deviceId: string): boolean {
    return this.workspace.isMember(deviceId)
  }

  private assertCanWrite(): void {
    if (!this.workspace.canWrite) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        '当前节点不是活跃入域成员，无权修改 Bot 注册表',
      )
    }
  }

  readRegistryRecord(): BotRegistryRecord {
    const raw = this.workspace.getConfig<unknown>(WORKSPACE_BOTS_REGISTRY_KEY)
    if (raw === undefined) return { version: 1, bots: {} }
    const parsed = botRegistryRecordSchema.safeParse(raw)
    return parsed.success ? parsed.data : { version: 1, bots: {} }
  }

  /** 若当前节点为 Root 且 NS2 尚未写入 `bot:starhive`，自动幂等初始化创世 Meta-Bot。 */
  async ensureGenesisStarhiveBot(): Promise<BotDefinition | null> {
    const record = this.readRegistryRecord()
    const existing = record.bots[STARHIVE_BOT_ID]
    if (existing !== undefined) return existing
    if (this.workspace.role !== 'root') return null
    const genesis = createGenesisStarhiveBot(this.workspace.deviceId, this.now())
    await this.workspace.putConfig(WORKSPACE_BOTS_REGISTRY_KEY, {
      version: 1,
      bots: {
        ...record.bots,
        [STARHIVE_BOT_ID]: genesis,
      },
    } satisfies BotRegistryRecord)
    return genesis
  }

  getBot(botId: string): BotDefinition | undefined {
    const record = this.readRegistryRecord()
    return record.bots[botId]
  }

  listBots(options?: ListBotsOptions): BotDefinition[] {
    const includeArchived = options?.includeArchived ?? false
    const record = this.readRegistryRecord()
    const result: BotDefinition[] = []

    for (const bot of Object.values(record.bots)) {
      if (!includeArchived && bot.archived === true) continue
      result.push(bot)
    }

    return result
  }

  async upsertBot(rawInput: BotUpsertInput): Promise<BotDefinition> {
    this.assertCanWrite()
    const input = botUpsertInputSchema.parse(rawInput)
    const record = this.readRegistryRecord()
    const id = input.id ?? generateScenarioBotId()
    const prev = record.bots[id]

    if (id === STARHIVE_BOT_ID || input.kind === 'starhive') {
      if (id !== STARHIVE_BOT_ID) {
        throw new BrokerRequestError('BAD_REQUEST', 'starhive 类型 Bot 全局唯一，ID 必须为 bot:starhive')
      }
      if (input.archived === true) {
        throw new BrokerRequestError('BAD_REQUEST', '创世总控 Starhive Bot 不可归档或删除')
      }
      const rootMember = this.workspace.listMembers().find(m => !m.revoked && m.role === 'root')
      if (rootMember !== undefined && input.hostDeviceId !== rootMember.deviceId) {
        throw new BrokerRequestError(
          'BAD_REQUEST',
          `创世总控 Starhive Bot 必须宿主于 Root 节点 (${rootMember.deviceId})`,
        )
      }
    }

    const activeHost = this.workspace.getActiveMemberInfo(input.hostDeviceId)
    if (activeHost === undefined) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `宿主设备 "${input.hostDeviceId}" 不存在或已被吊销`,
      )
    }

    const nowMs = this.now()
    const nextDefaultEngine =
      input.defaultEngine === null
        ? undefined
        : input.defaultEngine ?? prev?.defaultEngine
    const nextModel =
      input.modelSelection === null
        ? undefined
        : input.modelSelection ?? prev?.modelSelection

    const next: BotDefinition = {
      id,
      kind: prev?.kind ?? input.kind,
      name: input.name,
      ...(input.avatar !== undefined
        ? { avatar: input.avatar }
        : prev?.avatar !== undefined
          ? { avatar: prev.avatar }
          : {}),
      description: input.description ?? prev?.description ?? '',
      personaPrompt: input.personaPrompt ?? prev?.personaPrompt ?? '',
      hostDeviceId: input.hostDeviceId,
      ...(nextDefaultEngine !== undefined ? { defaultEngine: nextDefaultEngine } : {}),
      ...(nextModel !== undefined ? { modelSelection: nextModel } : {}),
      attentionPolicy: input.attentionPolicy ?? prev?.attentionPolicy ?? {
        notifyMinSeverity: 'high',
        autoHandleRoutine: true,
      },
      ...(input.telemetrySubscriptions !== undefined
        ? { telemetrySubscriptions: [...new Set(input.telemetrySubscriptions)] }
        : prev?.telemetrySubscriptions !== undefined
          ? { telemetrySubscriptions: prev.telemetrySubscriptions }
          : {}),
      ...(input.pinned !== undefined
        ? { pinned: input.pinned }
        : prev?.pinned !== undefined
          ? { pinned: prev.pinned }
          : {}),
      ...(input.archived !== undefined
        ? { archived: input.archived }
        : prev?.archived !== undefined
          ? { archived: prev.archived }
          : {}),
      createdAt: prev?.createdAt ?? nowMs,
      updatedAt: nowMs,
    }

    await this.workspace.putConfig(WORKSPACE_BOTS_REGISTRY_KEY, {
      version: 1,
      bots: {
        ...record.bots,
        [id]: next,
      },
    } satisfies BotRegistryRecord)
    return next
  }

  async archiveBot(botId: string): Promise<BotDefinition> {
    this.assertCanWrite()
    if (botId === STARHIVE_BOT_ID) {
      throw new BrokerRequestError('BAD_REQUEST', '创世总控 Starhive Bot 不可归档')
    }
    const record = this.readRegistryRecord()
    const existing = record.bots[botId]
    if (existing === undefined) {
      throw new BrokerRequestError('NOT_FOUND', `未找到 Bot "${botId}"`)
    }
    const archived: BotDefinition = {
      ...existing,
      archived: true,
      updatedAt: this.now(),
    }
    await this.workspace.putConfig(WORKSPACE_BOTS_REGISTRY_KEY, {
      version: 1,
      bots: {
        ...record.bots,
        [botId]: archived,
      },
    } satisfies BotRegistryRecord)
    return archived
  }

  /** 快速设置指定 Bot 的默认 Agent 执行引擎（放行 `bot:starhive` 与所有活跃 `scenario` Bot；`null` 恢复跟随全局默认）。 */
  async setDefaultEngine(botId: string, defaultEngine: EngineName | null): Promise<BotDefinition> {
    this.assertCanWrite()
    const record = this.readRegistryRecord()
    const existing = record.bots[botId]
    if (existing === undefined || existing.archived === true) {
      throw new BrokerRequestError('NOT_FOUND', `未找到活跃 Bot "${botId}"`)
    }
    const next: BotDefinition = {
      ...existing,
      updatedAt: this.now(),
    }
    if (defaultEngine === null) {
      delete next.defaultEngine
    } else {
      next.defaultEngine = defaultEngine
    }
    await this.workspace.putConfig(WORKSPACE_BOTS_REGISTRY_KEY, {
      version: 1,
      bots: {
        ...record.bots,
        [botId]: next,
      },
    } satisfies BotRegistryRecord)
    return next
  }

  readMemorySnapshot(botId: string): BotMemorySnapshot | undefined {
    const raw = this.workspace.getConfig<unknown>(botMemoryNs2Key(botId))
    if (raw === undefined) return undefined
    const parsed = botMemorySnapshotSchema.safeParse(raw)
    return parsed.success ? parsed.data : undefined
  }

  async writeMemorySnapshot(
    botId: string,
    input: BotMemoryBundleV2 | string,
  ): Promise<BotMemorySnapshot> {
    this.assertCanWrite()
    if (typeof input !== 'string') {
      const bundle = botMemoryBundleV2Schema.parse({
        ...input,
        botId,
        updatedAt: this.now(),
      })
      await this.workspace.putConfig(botMemoryNs2Key(botId), bundle)
      return bundle
    }
    const snapshot: BotMemorySnapshot = {
      version: 1,
      botId,
      memory: input.slice(0, 4096),
      updatedAt: this.now(),
    }
    await this.workspace.putConfig(botMemoryNs2Key(botId), snapshot)
    return snapshot
  }
}
