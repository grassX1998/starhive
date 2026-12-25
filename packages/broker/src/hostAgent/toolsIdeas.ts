import {
  BOT_IDEA_NOTES_MAX_CHARS,
  BOT_IDEA_PRIORITIES,
  BOT_IDEA_STATUSES,
  BOT_IDEA_TITLE_MAX_CHARS,
  type BotIdeaItem,
  type BotIdeaPriority,
  type BotIdeaStatus,
  type BotIdeasUpsertPayload,
  type EventTurnAutonomyMode,
} from '@starhive/protocol'

import type { BotIdeaStore } from '../bot/ideaStore.js'
import type { HostToolDefinition, HostToolExecutionContext } from './types.js'

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 单轮 event Turn 最多允许自动创建 Idea 的条数。 */
export const MAX_EVENT_IDEA_CREATES_PER_TURN = 2
/** 单个 Bot 过去 1 小时滑动窗口内最多允许在 event Turn 自动创建 Idea 的条数。 */
export const MAX_EVENT_IDEA_CREATES_PER_BOT_HOUR = 5
export const IDEA_EVENT_CREATE_WINDOW_MS = 60 * 60 * 1000

const DEFAULT_LIST_LIMIT = 50
const MAX_LIST_LIMIT = 200
const UPDATABLE_IDEA_STATUSES = ['backlog', 'archived'] as const
type UpdatableIdeaStatus = (typeof UPDATABLE_IDEA_STATUSES)[number]

/** 按 BotIdeaStore 实例隔离的独立轻量每小时计数器，避免在 HostAgentManager 增加额外状态字段。 */
const eventCreateTimestampsByStore = new WeakMap<BotIdeaStore, Map<string, number[]>>()

function getStoreBuckets(store: BotIdeaStore): Map<string, number[]> {
  let map = eventCreateTimestampsByStore.get(store)
  if (map === undefined) {
    map = new Map<string, number[]>()
    eventCreateTimestampsByStore.set(store, map)
  }
  return map
}

export interface HostIdeasToolsBridge {
  list(): { ideas: BotIdeaItem[]; updatedAt: number }
  get(ideaId: string): BotIdeaItem | undefined
  upsert(input: BotIdeasUpsertPayload): Promise<{ idea: BotIdeaItem; ideas: BotIdeaItem[] }>
  delete(ideaId: string): Promise<{ deleted: boolean; ideas: BotIdeaItem[] }>
  markPromoted(
    ideaId: string,
    link: { chatId: string; deviceId?: string },
  ): Promise<BotIdeaItem | null>
  getHourlyEventCreateCount(): number
  recordEventCreate(): void
}

export interface CreateHostIdeasBridgeDeps {
  store: BotIdeaStore
  botId: string
  now?: () => number
}

export function createHostIdeasBridge(deps: CreateHostIdeasBridgeDeps): HostIdeasToolsBridge {
  const { store, botId } = deps
  const now = deps.now ?? (() => Date.now())
  const buckets = getStoreBuckets(store)

  return {
    list: () => store.list(botId),
    get: ideaId => store.get(botId, ideaId),
    upsert: input => store.upsert(botId, input),
    delete: ideaId => store.delete(botId, ideaId),
    markPromoted: (ideaId, link) => store.markPromoted(botId, ideaId, link),
    getHourlyEventCreateCount: () => {
      const nowMs = now()
      const list = buckets.get(botId)
      if (list === undefined) return 0
      const active = list.filter(ts => nowMs - ts < IDEA_EVENT_CREATE_WINDOW_MS)
      if (active.length === 0) {
        buckets.delete(botId)
        return 0
      }
      if (active.length !== list.length) buckets.set(botId, active)
      return active.length
    },
    recordEventCreate: () => {
      const nowMs = now()
      const list = buckets.get(botId) ?? []
      const active = list.filter(ts => nowMs - ts < IDEA_EVENT_CREATE_WINDOW_MS)
      active.push(nowMs)
      buckets.set(botId, active)
    },
  }
}

export interface ProjectedIdeaItem {
  id: string
  title: string
  notes?: string
  priority: BotIdeaPriority
  status: BotIdeaStatus
  projectPath?: string
  deviceId?: string
  linkedTaskChatId?: string
  linkedTaskDeviceId?: string
  imageCount: number
  promotingAt?: number
  promotedAt?: number
  createdAt: number
  updatedAt: number
}

export function normalizeIdeaTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase()
}

function isInboxStatus(status: BotIdeaStatus): boolean {
  return status === 'backlog' || status === 'promoting'
}

function projectIdea(item: BotIdeaItem): ProjectedIdeaItem {
  return {
    id: item.id,
    title: item.title,
    ...(item.notes !== undefined ? { notes: item.notes } : {}),
    priority: item.priority,
    status: item.status,
    ...(item.projectPath !== undefined ? { projectPath: item.projectPath } : {}),
    ...(item.deviceId !== undefined ? { deviceId: item.deviceId } : {}),
    ...(item.linkedTaskChatId !== undefined ? { linkedTaskChatId: item.linkedTaskChatId } : {}),
    ...(item.linkedTaskDeviceId !== undefined
      ? { linkedTaskDeviceId: item.linkedTaskDeviceId }
      : {}),
    imageCount: item.images?.length ?? 0,
    ...(item.promotingAt !== undefined ? { promotingAt: item.promotingAt } : {}),
    ...(item.promotedAt !== undefined ? { promotedAt: item.promotedAt } : {}),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }
}

function asPriority(value: unknown): BotIdeaPriority | undefined {
  return typeof value === 'string' && (BOT_IDEA_PRIORITIES as readonly string[]).includes(value)
    ? (value as BotIdeaPriority)
    : undefined
}

function asStatus(value: unknown): BotIdeaStatus | undefined {
  return typeof value === 'string' && (BOT_IDEA_STATUSES as readonly string[]).includes(value)
    ? (value as BotIdeaStatus)
    : undefined
}

function asUpdatableStatus(value: unknown): UpdatableIdeaStatus | undefined {
  return value === 'backlog' || value === 'archived' ? value : undefined
}

function guardRemoteDelegatedWrite(
  isRemoteDelegatedTurn: boolean,
): { text: string; isError: true } | null {
  if (!isRemoteDelegatedTurn) return null
  return {
    text: '权限拒绝：当前正处于远端受托执行上下文中，禁止修改当前 Bot 的 Idea List',
    isError: true,
  }
}

function guardStrictUserIdeaMutation(
  ctx: HostToolExecutionContext,
  isRemoteDelegatedTurn: boolean,
): { text: string; isError: true } | null {
  const remoteDenied = guardRemoteDelegatedWrite(isRemoteDelegatedTurn)
  if (remoteDenied !== null) return remoteDenied
  if (ctx.origin !== 'user') {
    return {
      text: '权限拒绝：update_idea / delete_idea 仅允许在用户直连对话轮次（origin="user"）执行，后台事件轮次禁止修改或删除 Idea',
      isError: true,
    }
  }
  if ((ctx.taintSources?.length ?? 0) > 0) {
    return {
      text: `安全拦截：当前轮次携带外部不可信污点来源（${ctx.taintSources!.join(', ')}），禁止修改或删除 Idea`,
      isError: true,
    }
  }
  return null
}

function formatError(err: unknown): { text: string; isError: true } {
  return { text: err instanceof Error ? err.message : String(err), isError: true }
}

function findInboxDuplicate(ideas: readonly BotIdeaItem[], title: string): BotIdeaItem | undefined {
  const norm = normalizeIdeaTitle(title)
  return ideas.find(item => isInboxStatus(item.status) && normalizeIdeaTitle(item.title) === norm)
}

/**
 * 构建当前 Bot 的 4 个精简 Idea List 控制面工具：
 * - `list_ideas`（只读快照，user/event 均放行，图片仅返回 imageCount）
 * - `create_idea`（user 零污点放行；event 须满足零污点 + eventAutonomy≠off + 频率护栏 + inbox 标题去重）
 * - `update_idea` / `delete_idea`（严格 user 零污点放行，禁止伪造 promoting/promoted，透传保留 images）
 */
export function buildIdeaControlTools(
  backend: {
    ideas?: HostIdeasToolsBridge
    eventAutonomy?: { getBotAutonomy(): EventTurnAutonomyMode }
  },
  options: { isRemoteDelegatedTurn?: boolean } = {},
): HostToolDefinition[] {
  if (backend.ideas === undefined) return []
  const bridge = backend.ideas
  const isRemoteDelegated = options.isRemoteDelegatedTurn === true
  let turnEventCreates = 0

  return [
    {
      name: 'list_ideas',
      description:
        '查询当前 Bot 的 Idea List 条目（按视图/状态/优先级/项目/关键词过滤；图片仅返回 imageCount）。',
      inputSchema: {
        type: 'object',
        properties: {
          view: {
            type: 'string',
            enum: ['inbox', 'history', 'all'],
            description: '视图分组：inbox(backlog|promoting) | history(promoted|archived) | all（默认 all）',
          },
          status: {
            type: 'string',
            enum: [...BOT_IDEA_STATUSES],
            description: '可选：按精确状态过滤（优先于 view）',
          },
          priority: {
            type: 'string',
            enum: [...BOT_IDEA_PRIORITIES],
            description: '可选：按优先级过滤',
          },
          projectPath: { type: 'string', description: '可选：按关联项目路径过滤' },
          query: { type: 'string', description: '可选：按标题/备注关键词不区分大小写检索' },
          limit: { type: 'number', description: `可选：返回条数上限（默认 ${DEFAULT_LIST_LIMIT}，最大 ${MAX_LIST_LIMIT}）` },
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async input => {
        try {
          const { ideas, updatedAt } = bridge.list()
          const rawStatus = input.status
          const status = rawStatus !== undefined ? asStatus(rawStatus) : undefined
          if (rawStatus !== undefined && status === undefined) {
            return { text: `参数无效：status 必须为 ${BOT_IDEA_STATUSES.join(' | ')}`, isError: true }
          }
          const rawPriority = input.priority
          const priority = rawPriority !== undefined ? asPriority(rawPriority) : undefined
          if (rawPriority !== undefined && priority === undefined) {
            return {
              text: `参数无效：priority 必须为 ${BOT_IDEA_PRIORITIES.join(' | ')}`,
              isError: true,
            }
          }
          const view =
            input.view === 'inbox' || input.view === 'history' || input.view === 'all'
              ? input.view
              : 'all'
          const projectPath = asString(input.projectPath)
          const query = asString(input.query)?.toLowerCase()
          const rawLimit = asNumber(input.limit)
          const limit =
            rawLimit !== undefined
              ? Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(rawLimit)))
              : DEFAULT_LIST_LIMIT

          let filtered = ideas
          if (status !== undefined) {
            filtered = filtered.filter(item => item.status === status)
          } else if (view === 'inbox') {
            filtered = filtered.filter(item => isInboxStatus(item.status))
          } else if (view === 'history') {
            filtered = filtered.filter(item => !isInboxStatus(item.status))
          }
          if (priority !== undefined) {
            filtered = filtered.filter(item => item.priority === priority)
          }
          if (projectPath !== undefined) {
            filtered = filtered.filter(item => item.projectPath === projectPath)
          }
          if (query !== undefined) {
            filtered = filtered.filter(
              item =>
                item.title.toLowerCase().includes(query) ||
                (item.notes?.toLowerCase().includes(query) ?? false),
            )
          }

          const inboxCount = ideas.filter(item => isInboxStatus(item.status)).length
          const sliced = filtered.slice(0, limit).map(projectIdea)
          return {
            text: JSON.stringify(
              {
                total: ideas.length,
                inboxCount,
                historyCount: ideas.length - inboxCount,
                matched: filtered.length,
                returned: sliced.length,
                updatedAt,
                ideas: sliced,
              },
              null,
              2,
            ),
          }
        } catch (err) {
          return formatError(err)
        }
      },
    },
    {
      name: 'create_idea',
      description:
        '向当前 Bot 的 Idea List 新增一条无自动触发条件的静态 backlog 待办（默认按 inbox 标题去重；后台 event Turn 须满足零污点、未关闭自治与频率上限）。注意：凡带上游任务/PR 合并/定时自动接力依赖的动作，严禁仅存入 Idea List，须改用 upsert_task_trigger（task_event / task_barrier / timer）。',
      inputSchema: {
        type: 'object',
        required: ['title'],
        properties: {
          title: { type: 'string', description: `待办/想法标题（≤${BOT_IDEA_TITLE_MAX_CHARS} 字）` },
          notes: { type: 'string', description: `可选补充说明（≤${BOT_IDEA_NOTES_MAX_CHARS} 字）` },
          priority: {
            type: 'string',
            enum: [...BOT_IDEA_PRIORITIES],
            description: '可选优先级：p0 | p1（默认）| p2',
          },
          projectPath: { type: 'string', description: '可选关联托管项目绝对路径' },
          deviceId: { type: 'string', description: '可选目标设备 ID' },
          allowDuplicate: {
            type: 'boolean',
            description: '仅 user Turn 生效：true 时跳过 inbox 标题去重强制新建',
          },
        },
        additionalProperties: false,
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: true,
      execute: async (input, ctx) => {
        const remoteDenied = guardRemoteDelegatedWrite(isRemoteDelegated)
        if (remoteDenied !== null) return remoteDenied

        if ((ctx.taintSources?.length ?? 0) > 0) {
          return {
            text: `安全拦截：当前轮次携带外部不可信/CI 失败污点来源（${ctx.taintSources!.join(', ')}），禁止写入 Idea List`,
            isError: true,
          }
        }

        const title = asString(input.title)
        if (title === undefined) return { text: '缺少必填参数 title', isError: true }
        if (title.length > BOT_IDEA_TITLE_MAX_CHARS) {
          return { text: `title 超过最大长度限制（${BOT_IDEA_TITLE_MAX_CHARS} 字）`, isError: true }
        }
        const notes = asString(input.notes)
        if (notes !== undefined && notes.length > BOT_IDEA_NOTES_MAX_CHARS) {
          return { text: `notes 超过最大长度限制（${BOT_IDEA_NOTES_MAX_CHARS} 字）`, isError: true }
        }
        const rawPriority = input.priority
        const priority = rawPriority !== undefined ? asPriority(rawPriority) : undefined
        if (rawPriority !== undefined && priority === undefined) {
          return {
            text: `参数无效：priority 必须为 ${BOT_IDEA_PRIORITIES.join(' | ')}`,
            isError: true,
          }
        }
        const projectPath = asString(input.projectPath)
        const deviceId = asString(input.deviceId)

        if (ctx.origin === 'event') {
          if (backend.eventAutonomy?.getBotAutonomy() === 'off') {
            return {
              text: '策略拦截：当前 Bot 已关闭后台事件自动处理（eventAutonomy=off），禁止在 event Turn 自动写入 Idea',
              isError: true,
            }
          }
          const existing = findInboxDuplicate(bridge.list().ideas, title)
          if (existing !== undefined) {
            return {
              text: JSON.stringify(
                { duplicate: true, existingIdea: projectIdea(existing) },
                null,
                2,
              ),
            }
          }
          if (turnEventCreates >= MAX_EVENT_IDEA_CREATES_PER_TURN) {
            return {
              text: `预算拦截：本轮后台事件 Turn 已达 Idea 自动创建上限（${turnEventCreates}/${MAX_EVENT_IDEA_CREATES_PER_TURN}）`,
              isError: true,
            }
          }
          const hourlyUsed = bridge.getHourlyEventCreateCount()
          if (hourlyUsed >= MAX_EVENT_IDEA_CREATES_PER_BOT_HOUR) {
            return {
              text: `预算拦截：当前 Bot 过去 1 小时内已达后台事件 Idea 自动创建上限（${hourlyUsed}/${MAX_EVENT_IDEA_CREATES_PER_BOT_HOUR}）`,
              isError: true,
            }
          }
          try {
            const { idea } = await bridge.upsert({
              title,
              ...(notes !== undefined ? { notes } : {}),
              ...(priority !== undefined ? { priority } : {}),
              ...(projectPath !== undefined ? { projectPath } : {}),
              ...(deviceId !== undefined ? { deviceId } : {}),
            })
            turnEventCreates += 1
            bridge.recordEventCreate()
            return {
              text: JSON.stringify({ created: true, idea: projectIdea(idea) }, null, 2),
              autoHandled: true,
            }
          } catch (err) {
            return formatError(err)
          }
        }

        if (input.allowDuplicate !== true) {
          const existing = findInboxDuplicate(bridge.list().ideas, title)
          if (existing !== undefined) {
            return {
              text: JSON.stringify(
                {
                  duplicate: true,
                  message:
                    'inbox 中已存在相同标题的 Idea，未重复创建；如确需新建请传 allowDuplicate=true',
                  existingIdea: projectIdea(existing),
                },
                null,
                2,
              ),
            }
          }
        }

        try {
          const { idea } = await bridge.upsert({
            title,
            ...(notes !== undefined ? { notes } : {}),
            ...(priority !== undefined ? { priority } : {}),
            ...(projectPath !== undefined ? { projectPath } : {}),
            ...(deviceId !== undefined ? { deviceId } : {}),
          })
          return { text: JSON.stringify({ created: true, idea: projectIdea(idea) }, null, 2) }
        } catch (err) {
          return formatError(err)
        }
      },
    },
    {
      name: 'update_idea',
      description:
        '更新当前 Bot 的单条 Idea（标题/备注/优先级/backlog|archived/关联项目；保留原有图片，禁止伪造 promoting/promoted）。',
      inputSchema: {
        type: 'object',
        required: ['ideaId'],
        properties: {
          ideaId: { type: 'string', description: '待更新的 Idea ID' },
          title: { type: 'string', description: `可选：新标题（≤${BOT_IDEA_TITLE_MAX_CHARS} 字）` },
          notes: {
            type: 'string',
            description: `可选：新备注（≤${BOT_IDEA_NOTES_MAX_CHARS} 字；传空字符串清空）`,
          },
          priority: { type: 'string', enum: [...BOT_IDEA_PRIORITIES] },
          status: {
            type: 'string',
            enum: [...UPDATABLE_IDEA_STATUSES],
            description: '仅允许 backlog | archived（promoting/promoted 由转任务流程自动维护）',
          },
          projectPath: { type: 'string', description: '可选：新项目路径（传空字符串清空）' },
          deviceId: { type: 'string', description: '可选：新设备 ID（传空字符串清空）' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async (input, ctx) => {
        const denied = guardStrictUserIdeaMutation(ctx, isRemoteDelegated)
        if (denied !== null) return denied

        const ideaId = asString(input.ideaId)
        if (ideaId === undefined) return { text: '缺少必填参数 ideaId', isError: true }

        const payload: BotIdeasUpsertPayload = { id: ideaId }
        let hasChange = false

        if (input.title !== undefined) {
          const title = asString(input.title)
          if (title === undefined) return { text: '参数无效：title 不能为空', isError: true }
          if (title.length > BOT_IDEA_TITLE_MAX_CHARS) {
            return { text: `title 超过最大长度限制（${BOT_IDEA_TITLE_MAX_CHARS} 字）`, isError: true }
          }
          payload.title = title
          hasChange = true
        }
        if (input.notes !== undefined) {
          if (input.notes === null || (typeof input.notes === 'string' && input.notes.trim().length === 0)) {
            payload.notes = null
            hasChange = true
          } else if (typeof input.notes === 'string') {
            const notes = input.notes.trim()
            if (notes.length > BOT_IDEA_NOTES_MAX_CHARS) {
              return { text: `notes 超过最大长度限制（${BOT_IDEA_NOTES_MAX_CHARS} 字）`, isError: true }
            }
            payload.notes = notes
            hasChange = true
          } else {
            return { text: '参数无效：notes 必须为字符串', isError: true }
          }
        }
        if (input.priority !== undefined) {
          const priority = asPriority(input.priority)
          if (priority === undefined) {
            return {
              text: `参数无效：priority 必须为 ${BOT_IDEA_PRIORITIES.join(' | ')}`,
              isError: true,
            }
          }
          payload.priority = priority
          hasChange = true
        }
        if (input.status !== undefined) {
          const status = asUpdatableStatus(input.status)
          if (status === undefined) {
            return {
              text: '参数无效：update_idea 仅允许将 status 设为 backlog 或 archived，禁止伪造 promoting/promoted 状态',
              isError: true,
            }
          }
          payload.status = status
          hasChange = true
        }
        if (input.projectPath !== undefined) {
          if (input.projectPath === null || (typeof input.projectPath === 'string' && input.projectPath.trim().length === 0)) {
            payload.projectPath = null
            hasChange = true
          } else if (typeof input.projectPath === 'string') {
            payload.projectPath = input.projectPath.trim()
            hasChange = true
          } else {
            return { text: '参数无效：projectPath 必须为字符串', isError: true }
          }
        }
        if (input.deviceId !== undefined) {
          if (input.deviceId === null || (typeof input.deviceId === 'string' && input.deviceId.trim().length === 0)) {
            payload.deviceId = null
            hasChange = true
          } else if (typeof input.deviceId === 'string') {
            payload.deviceId = input.deviceId.trim()
            hasChange = true
          } else {
            return { text: '参数无效：deviceId 必须为字符串', isError: true }
          }
        }

        if (!hasChange) {
          return {
            text: '参数无效：请至少提供一个待更新字段（title/notes/priority/status/projectPath/deviceId）',
            isError: true,
          }
        }

        try {
          const { idea } = await bridge.upsert(payload)
          return { text: JSON.stringify({ updated: true, idea: projectIdea(idea) }, null, 2) }
        } catch (err) {
          return formatError(err)
        }
      },
    },
    {
      name: 'delete_idea',
      description: '删除当前 Bot 的单条 Idea List 条目（仅限用户直连对话轮次）。',
      inputSchema: {
        type: 'object',
        required: ['ideaId'],
        properties: {
          ideaId: { type: 'string', description: '待删除的 Idea ID' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async (input, ctx) => {
        const denied = guardStrictUserIdeaMutation(ctx, isRemoteDelegated)
        if (denied !== null) return denied

        const ideaId = asString(input.ideaId)
        if (ideaId === undefined) return { text: '缺少必填参数 ideaId', isError: true }

        try {
          const res = await bridge.delete(ideaId)
          if (!res.deleted) {
            return { text: `未找到 Idea "${ideaId}"`, isError: true }
          }
          return { text: JSON.stringify({ deleted: true, ideaId }, null, 2) }
        } catch (err) {
          return formatError(err)
        }
      },
    },
  ]
}
