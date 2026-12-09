import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  MAX_HOST_MEMORY_CHARS,
  isTargetInBotScope,
  type BotDefinition,
  type EngineName,
  type HostAgentRemoteTaskCreateResponse,
} from '@starhive/protocol'

import { patchChatMeta, readChatMeta } from '../chat/log.js'
import type { HostRemotePeerPool } from '../hostAgent/remoteCluster.js'
import type { HostTaskBridge } from '../hostAgent/taskBridge.js'
import { atomicWriteFileSync, atomicWriteJsonSync } from '../shared/atomicFs.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceBotRegistryService } from './registry.js'

export interface BotInstanceMeta {
  botId: string
  lastSeq: number
  lastInteractionAt: number
  updatedAt: number
}

export interface BotDispatchTaskInput {
  botId: string
  targetDeviceId: string
  projectPath: string
  title: string
  prompt: string
  engine?: EngineName
  model?: string
  branch?: string
  baseRef?: string
  workspaceMode?: 'auto' | 'worktree' | 'inplace' | 'copy'
  allowSharedInplace?: boolean
  idempotencyKey?: string
  flowRunId?: string
}

export interface BotManagerDeps {
  brokerRoot: string
  selfDeviceId: string
  hostname: string
  registry: WorkspaceBotRegistryService
  getLocalTaskBridge: () => HostTaskBridge | null
  getPeerPool: () => HostRemotePeerPool | null
  now?: () => Date
}

function safeBotDirName(botId: string): string {
  const cleaned = botId.replace(/[^a-zA-Z0-9._-]/g, '_')
  const hash = createHash('sha256').update(botId).digest('hex').slice(0, 8)
  return `${cleaned.slice(0, 48)}-${hash}`
}

/**
 * 单宿主节点上的独立 Bot 本地持久化存储（`<brokerRoot>/state/bots/<botDir>/`）。
 */
export class BotInstanceStore {
  private readonly baseDir: string

  constructor(brokerRoot: string) {
    this.baseDir = join(brokerRoot, 'state', 'bots')
  }

  dirFor(botId: string): string {
    return join(this.baseDir, safeBotDirName(botId))
  }

  ensureMeta(botId: string, nowMs = Date.now()): BotInstanceMeta {
    const dir = this.dirFor(botId)
    const metaPath = join(dir, 'meta.json')
    if (existsSync(metaPath)) {
      try {
        const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<BotInstanceMeta>
        if (typeof parsed.botId === 'string' && typeof parsed.lastSeq === 'number') {
          return {
            botId: parsed.botId,
            lastSeq: parsed.lastSeq,
            lastInteractionAt: parsed.lastInteractionAt ?? nowMs,
            updatedAt: parsed.updatedAt ?? nowMs,
          }
        }
      } catch {
        // fallback to recreate
      }
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const initial: BotInstanceMeta = {
      botId,
      lastSeq: 0,
      lastInteractionAt: nowMs,
      updatedAt: nowMs,
    }
    atomicWriteJsonSync(metaPath, initial)
    return initial
  }

  touchInteraction(botId: string, nowMs = Date.now()): BotInstanceMeta {
    const current = this.ensureMeta(botId, nowMs)
    const next: BotInstanceMeta = {
      ...current,
      lastSeq: current.lastSeq + 1,
      lastInteractionAt: nowMs,
      updatedAt: nowMs,
    }
    atomicWriteJsonSync(join(this.dirFor(botId), 'meta.json'), next)
    return next
  }

  readMemory(botId: string): string {
    const p = join(this.dirFor(botId), 'memory.md')
    if (!existsSync(p)) return ''
    try {
      return readFileSync(p, 'utf8')
    } catch {
      return ''
    }
  }

  writeMemory(botId: string, content: string): string {
    const dir = this.dirFor(botId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const bounded = content.slice(0, MAX_HOST_MEMORY_CHARS)
    atomicWriteFileSync(join(dir, 'memory.md'), bounded)
    return bounded
  }
}

const INPLACE_CONFLICT_RE = /INPLACE_LOCKED:([^:]+):(.+)$/

/**
 * 多实例统一 Bot 管理器（承载本节点作为宿主的全部 `starhive` / `scenario` / `host` Bot）：
 * - 每个 Broker 仅加载并运行 `bot.hostDeviceId === selfDeviceId` 的活跃 Bot；
 * - 统一执行领地范围预检（`isTargetInBotScope`），并向本机或远端 Peer 透传 `callerBotId` / `callerBotName`；
 * - 发生重叠领地 `inplace` 写锁冲突时，自动解析占用方 Task 的 `orchestrator.botName` 便于排障与协作提示。
 */
export class BotManager {
  readonly store: BotInstanceStore
  private readonly now: () => Date

  constructor(private readonly deps: BotManagerDeps) {
    this.store = new BotInstanceStore(deps.brokerRoot)
    this.now = deps.now ?? (() => new Date())
  }

  /** 列出当前节点作为宿主承载的所有活跃 Bot。 */
  listHostedBots(): BotDefinition[] {
    return this.deps.registry
      .listBots({ includeBuiltinHosts: true, includeArchived: false })
      .filter(bot => bot.hostDeviceId === this.deps.selfDeviceId)
  }

  /** 解析并校验某个 Bot 是否由当前节点托管。 */
  requireHostedBot(botId: string): BotDefinition {
    const bot = this.deps.registry.getBot(botId)
    if (bot === undefined || bot.archived === true) {
      throw new BrokerRequestError('NOT_FOUND', `未找到活跃 Bot "${botId}"`)
    }
    if (bot.hostDeviceId !== this.deps.selfDeviceId) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `Bot "${botId}" 宿主为 "${bot.hostDeviceId}"，并非当前节点 "${this.deps.selfDeviceId}"`,
      )
    }
    return bot
  }

  readBotMemory(botId: string): string {
    this.requireHostedBot(botId)
    const local = this.store.readMemory(botId)
    if (local.length > 0) return local
    return this.deps.registry.readMemorySnapshot(botId)?.memory ?? ''
  }

  async writeBotMemory(botId: string, content: string): Promise<string> {
    this.requireHostedBot(botId)
    const saved = this.store.writeMemory(botId, content)
    if (this.deps.registry.canWrite()) {
      await this.deps.registry.writeMemorySnapshot(botId, saved)
    }
    return saved
  }

  /**
   * 以指定 Bot 身份在其领地内派发任务（支持本机与跨机受控横向派发），
   * 自动注入 `orchestrator.botId` / `orchestrator.botName`，并在 `inplace` 锁冲突时附带占用方 Bot 信息。
   */
  async dispatchTask(input: BotDispatchTaskInput): Promise<HostAgentRemoteTaskCreateResponse> {
    const bot = this.requireHostedBot(input.botId)
    const tags = this.deps.registry.readTagsRecord()
    const allowed = isTargetInBotScope(
      bot,
      { deviceId: input.targetDeviceId, projectPath: input.projectPath },
      tags,
    )
    if (!allowed) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `目标 (${input.targetDeviceId}:${input.projectPath}) 不在 Bot "${bot.name}" (${bot.id}) 领地范围内`,
      )
    }

    this.store.touchInteraction(bot.id, this.now().getTime())

    if (input.targetDeviceId === this.deps.selfDeviceId) {
      const bridge = this.deps.getLocalTaskBridge()
      if (bridge === null) {
        throw new BrokerRequestError('INTERNAL', 'local task bridge is not ready')
      }
      try {
        const created = await bridge.createTask({
          projectPath: input.projectPath,
          title: input.title,
          prompt: input.prompt,
          ...(input.engine !== undefined ? { engine: input.engine } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.branch !== undefined ? { branch: input.branch } : {}),
          ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
          ...(input.workspaceMode !== undefined ? { workspaceMode: input.workspaceMode } : {}),
          ...(input.allowSharedInplace === true ? { allowSharedInplace: true } : {}),
        })
        await patchChatMeta(this.deps.brokerRoot, created.chatId, {
          orchestrator: {
            deviceId: this.deps.selfDeviceId,
            hostId: bot.id,
            botId: bot.id,
            botName: bot.name,
            ...(input.flowRunId !== undefined ? { flowRunId: input.flowRunId } : {}),
            hostname: this.deps.hostname,
            boundAt: this.now().toISOString(),
          },
        })
        return {
          chatId: created.chatId,
          ...(created.branch !== undefined ? { branch: created.branch } : {}),
          projectPath: input.projectPath,
          ...(created.workspaceMode !== undefined ? { workspaceMode: created.workspaceMode } : {}),
        }
      } catch (error) {
        throw await this.enrichLocalInplaceConflictError(error)
      }
    }

    const pool = this.deps.getPeerPool()
    if (pool === null) {
      throw new BrokerRequestError('BROKER_DISCONNECTED', 'peer pool is unavailable for remote dispatch')
    }
    const res = await pool.request(input.targetDeviceId, 'hostAgent.remote.taskCreate', {
      projectPath: input.projectPath,
      title: input.title,
      prompt: input.prompt,
      ...(input.engine !== undefined ? { engine: input.engine } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.branch !== undefined ? { branch: input.branch } : {}),
      ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
      ...(input.workspaceMode !== undefined ? { workspaceMode: input.workspaceMode } : {}),
      ...(input.allowSharedInplace === true ? { allowSharedInplace: true } : {}),
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      callerHostId: bot.id,
      callerHostname: this.deps.hostname,
      callerBotId: bot.id,
      callerBotName: bot.name,
      ...(input.flowRunId !== undefined ? { flowRunId: input.flowRunId } : {}),
    })
    return res as HostAgentRemoteTaskCreateResponse
  }

  private async enrichLocalInplaceConflictError(error: unknown): Promise<unknown> {
    const msg = error instanceof Error ? error.message : String(error)
    const match = INPLACE_CONFLICT_RE.exec(msg)
    if (match === null) return error
    const holderChatId = match[1]?.trim()
    if (holderChatId === undefined || holderChatId.length === 0) return error
    const holderMeta = await readChatMeta(this.deps.brokerRoot, holderChatId).catch(() => null)
    const holderBotName = holderMeta?.orchestrator?.botName
    if (holderBotName === undefined) return error
    return new BrokerRequestError(
      'CONFLICT',
      `${msg}（当前由 Bot「${holderBotName}」占用写锁）`,
    )
  }
}
