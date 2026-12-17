import { randomBytes } from 'node:crypto'

import {
  SCENARIO_BOT_ID_PREFIX,
  STARHIVE_BOT_ID,
  WORKSPACE_BOTS_REGISTRY_KEY,
  WORKSPACE_BOTS_TAGS_KEY,
  botMemoryBundleV2Schema,
  botMemoryNs2Key,
  botMemorySnapshotSchema,
  botProjectTagKey,
  botRegistryRecordSchema,
  botTagsRecordSchema,
  botUpsertInputSchema,
  createBuiltinHostBot,
  createGenesisStarhiveBot,
  parseHostBotDeviceId,
  type BotDefinition,
  type BotMemoryBundleV2,
  type BotMemorySnapshot,
  type BotRegistryRecord,
  type BotTagsRecord,
  type BotUpsertInput,
} from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'

export interface ListBotsOptions {
  /** 是否自动投影集群成员对应的内置单机 `host` Bot（默认 true）。 */
  includeBuiltinHosts?: boolean
  /** 是否包含已归档的 Bot（默认 false）。 */
  includeArchived?: boolean
}

function generateScenarioBotId(): string {
  return `${SCENARIO_BOT_ID_PREFIX}${randomBytes(6).toString('hex')}`
}

/**
 * Workspace NS2 Bot 注册表与标签同步服务：
 * - 权威存储：`bots.registry`、`bots.tags`、`bots.memory.<botId>`；
 * - 写入门禁：仅 `root` / `trusted` 管理节点可写并自动 Eager Push 至全网；`untrusted` 节点只读；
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
    return this.workspace.isTrusted
  }

  isTrustedDevice(deviceId: string): boolean {
    return this.workspace.isTrustedRole(deviceId)
  }

  private assertCanWrite(): void {
    if (!this.workspace.isTrusted) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        '当前节点非管理角色（untrusted），仅 Root / Trusted 管理节点可修改 Bot 注册表与标签',
      )
    }
  }

  readRegistryRecord(): BotRegistryRecord {
    const raw = this.workspace.getConfig<unknown>(WORKSPACE_BOTS_REGISTRY_KEY)
    if (raw === undefined) return { version: 1, bots: {} }
    const parsed = botRegistryRecordSchema.safeParse(raw)
    return parsed.success ? parsed.data : { version: 1, bots: {} }
  }

  readTagsRecord(): BotTagsRecord {
    const raw = this.workspace.getConfig<unknown>(WORKSPACE_BOTS_TAGS_KEY)
    if (raw === undefined) return { version: 1, deviceTags: {}, projectTags: {} }
    const parsed = botTagsRecordSchema.safeParse(raw)
    return parsed.success ? parsed.data : { version: 1, deviceTags: {}, projectTags: {} }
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
    const stored = record.bots[botId]
    if (stored !== undefined) return stored
    const hostDevId = parseHostBotDeviceId(botId)
    if (hostDevId === null) return undefined
    const member = this.workspace.getActiveMemberInfo(hostDevId)
    if (member === undefined) return undefined
    return createBuiltinHostBot(hostDevId, member.label, this.now())
  }

  listBots(options?: ListBotsOptions): BotDefinition[] {
    const includeBuiltinHosts = options?.includeBuiltinHosts ?? true
    const includeArchived = options?.includeArchived ?? false
    const record = this.readRegistryRecord()
    const map = new Map<string, BotDefinition>()

    for (const bot of Object.values(record.bots)) {
      if (!includeArchived && bot.archived === true) continue
      map.set(bot.id, bot)
    }

    if (includeBuiltinHosts) {
      const nowMs = this.now()
      for (const member of this.workspace.listMembers()) {
        if (member.revoked) continue
        const built = createBuiltinHostBot(member.deviceId, member.label, nowMs)
        if (!map.has(built.id)) {
          map.set(built.id, built)
        }
      }
    }

    return [...map.values()]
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

    if (input.kind === 'host') {
      const parsedHost = parseHostBotDeviceId(id)
      if (parsedHost === null || parsedHost !== input.hostDeviceId) {
        throw new BrokerRequestError(
          'BAD_REQUEST',
          'host 类型 Bot 的 ID 必须为 bot:host:<hostDeviceId> 且宿主为该设备自身',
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
      scope: input.scope,
      hostDeviceId: input.hostDeviceId,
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
    if (parseHostBotDeviceId(botId) !== null) {
      throw new BrokerRequestError('BAD_REQUEST', '单机内置 Host Bot 不可归档')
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

  async setDeviceTags(deviceId: string, tags: string[]): Promise<BotTagsRecord> {
    this.assertCanWrite()
    const record = this.readTagsRecord()
    const cleaned = [...new Set(tags.map(t => t.trim()).filter(Boolean))]
    const nextDeviceTags = { ...record.deviceTags }
    if (cleaned.length === 0) {
      delete nextDeviceTags[deviceId]
    } else {
      nextDeviceTags[deviceId] = cleaned
    }
    const next: BotTagsRecord = {
      version: 1,
      deviceTags: nextDeviceTags,
      projectTags: record.projectTags,
    }
    await this.workspace.putConfig(WORKSPACE_BOTS_TAGS_KEY, next)
    return next
  }

  async setProjectTags(deviceId: string, projectPath: string, tags: string[]): Promise<BotTagsRecord> {
    this.assertCanWrite()
    const record = this.readTagsRecord()
    const key = botProjectTagKey(deviceId, projectPath)
    const cleaned = [...new Set(tags.map(t => t.trim()).filter(Boolean))]
    const nextProjectTags = { ...record.projectTags }
    if (cleaned.length === 0) {
      delete nextProjectTags[key]
    } else {
      nextProjectTags[key] = cleaned
    }
    const next: BotTagsRecord = {
      version: 1,
      deviceTags: record.deviceTags,
      projectTags: nextProjectTags,
    }
    await this.workspace.putConfig(WORKSPACE_BOTS_TAGS_KEY, next)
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
