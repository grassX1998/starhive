import {
  TASK_REOPEN_RECYCLE_POLICIES,
  type HostAgentScope,
  type TaskReopenRecyclePolicy,
} from '@starhive/protocol'

import {
  readTranscriptHistory,
  searchTranscriptHistorySnippets,
  type HistorySearchHit,
} from './historyRecall.js'
import {
  MIN_COMPRESSION_SUMMARY_CHARS,
  findCoveringSpan,
  findOverlappingSpans,
} from './spanSummarizer.js'
import type { HostAgentStore } from './store.js'
import { DEVICE_HOST_ID } from './storeHelpers.js'
import { buildAdminControlTools } from './toolsAdmin.js'
import { buildBotCollaborationTools } from './toolsBots.js'
import { buildBotUiTools } from './toolsBotUi.js'
import { buildIdeaControlTools } from './toolsIdeas.js'
import { buildFlowControlTools } from './toolsFlow.js'
import { buildMemoryExploreTools } from './toolsMemory.js'
import { buildMissionControlTools } from './toolsMission.js'
import { buildScopedControlTools } from './toolsScoped.js'
import { buildTriggerControlTools } from './toolsTriggers.js'
import { asEngine, asNumber, asString, type HostToolsBackend } from './toolsShared.js'
import type { HostToolDefinition } from './types.js'

export type { HostToolsBackend } from './toolsShared.js'

/**
 * 构建物理隔离的单机 Host Agent 控制面工具集（零文件读写、零 Shell）。
 */
export function buildHostControlTools(
  scope: HostAgentScope,
  store: HostAgentStore,
  backend: HostToolsBackend,
  options: { isRemoteDelegatedTurn?: boolean; includeFlowTools?: boolean } = {},
): HostToolDefinition[] {
  const snapshotSections = ['tasks', 'pending_decisions', 'crons', 'overview']
  const tools: HostToolDefinition[] = [
    {
      name: 'get_state_snapshot',
      description: '查询控制面实时快照（tasks / pending_decisions / crons / overview）。',
      inputSchema: {
        type: 'object',
        required: ['section'],
        properties: {
          section: { type: 'string', enum: snapshotSections },
          deviceId: { type: 'string' },
          projectPath: { type: 'string' },
          includeRecentArchived: {
            type: 'boolean',
            description: '仅 tasks：含近 24h 自动回收任务',
          },
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async (input, ctx) => {
        const section = asString(input.section)
        const deviceId = asString(input.deviceId)
        const projectPath = asString(input.projectPath)
        const includeRecentArchived = input.includeRecentArchived === true
        if (section === 'tasks') {
          const board = await backend.getStateBoard(scope, projectPath, deviceId)
          if (includeRecentArchived) {
            return {
              text: JSON.stringify(
                {
                  activeTasks: board.activeTasks,
                  recentAutoArchived: board.recentAutoArchived ?? [],
                },
                null,
                2,
              ),
            }
          }
          return { text: JSON.stringify(board.activeTasks, null, 2) }
        }
        if (section === 'pending_decisions') {
          const board = await backend.getStateBoard(scope, projectPath, deviceId)
          return { text: JSON.stringify(board.pendingDecisions, null, 2) }
        }
        if (section === 'crons') {
          const res = backend.listCrons(scope, projectPath)
          return { text: JSON.stringify(res, null, 2) }
        }
        if (section === 'overview') {
          const board = await backend.getStateBoard(scope, projectPath, deviceId)
          const archiveDigests = store.readArchiveDigests(ctx.hostId).slice(-20)
          const pendingTriggers = backend.triggers?.listTriggers({ status: 'active', limit: 10 }).triggers
          const deviceWorkspace = backend.getDeviceWorkspaceView?.()
          return {
            text: JSON.stringify(
              {
                generatedAt: board.generatedAt,
                projectOverviews: board.projectOverviews ?? [],
                clusterDevices: board.clusterDevices ?? [],
                activeTasksCount: board.activeTasks.length,
                pendingDecisionsCount: board.pendingDecisions.length,
                pendingTaskConfirmations: board.pendingTaskConfirmations ?? [],
                recentAutoArchived: board.recentAutoArchived ?? [],
                archiveDigests,
                ...(pendingTriggers !== undefined ? { pendingTriggers } : {}),
                ...(deviceWorkspace !== undefined ? { deviceWorkspace } : {}),
              },
              null,
              2,
            ),
          }
        }
        return {
          text: `参数无效：section 必须为 ${snapshotSections.join(' | ')}`,
          isError: true,
        }
      },
    },
    {
      name: 'get_task_detail',
      description: '获取任务详情（结论/Plan/变更/CI）；超长正文用 textOffset 续页（可同轮并行≤4个偏移）。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string' },
          chatId: { type: 'string' },
          textOffset: { type: 'number', description: '正文偏移（>0仅返回续页正文与元数据）' },
          textMaxChars: { type: 'number', description: '单页上限（续页默认10000，上限11000）' },
        },
        additionalProperties: false,
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: async input => {
        const deviceId = asString(input.deviceId)
        const chatId = asString(input.chatId)
        if (chatId === undefined) return { text: '缺少必填参数 chatId', isError: true }
        const textOffset = asNumber(input.textOffset)
        const textMaxChars = asNumber(input.textMaxChars)
        const textOptions =
          textOffset !== undefined || textMaxChars !== undefined
            ? {
                ...(textOffset !== undefined ? { textOffset } : {}),
                ...(textMaxChars !== undefined ? { textMaxChars } : {}),
              }
            : undefined
        const detail = await backend.getTaskDetail(chatId, scope, deviceId, textOptions)
        return { text: JSON.stringify(detail, null, 2) }
      },
    },
    ...(options.includeFlowTools === true && backend.executeFlowTool !== undefined
      ? buildFlowControlTools(backend, options)
      : []),
    ...buildMemoryExploreTools(backend),
    {
      name: 'compress_history',
      description: '折叠区间 [startSeq..endSeq] 为摘要（≥20字，endSeq<当前seq）。',
      inputSchema: {
        type: 'object',
        required: ['startSeq', 'endSeq', 'summary'],
        properties: {
          startSeq: { type: 'number' },
          endSeq: { type: 'number' },
          summary: { type: 'string', description: '结论、决策、ID与未决事项' },
        },
        additionalProperties: false,
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: true,
      execute: async (input, ctx) => {
        const startSeq = asNumber(input.startSeq)
        const endSeq = asNumber(input.endSeq)
        const summary = asString(input.summary)
        if (startSeq === undefined || endSeq === undefined || summary === undefined) {
          return { text: '缺少必填参数 startSeq/endSeq/summary', isError: true }
        }
        const start = Math.floor(startSeq)
        const end = Math.floor(endSeq)
        const meta = store.readMeta(ctx.hostId)
        const minStartSeq = (meta?.contextStartSeq ?? 0) + 1
        if (start < minStartSeq || end < start) {
          return {
            text: `参数无效：要求 startSeq >= ${minStartSeq} 且 endSeq >= startSeq（收到 [${start}..${end}]）`,
            isError: true,
          }
        }
        if (ctx.currentSeq !== undefined && end >= ctx.currentSeq) {
          return {
            text: `参数无效：endSeq (${end}) 必须严格小于当前轮序号 (${ctx.currentSeq})，禁止压缩当前或未来消息`,
            isError: true,
          }
        }
        if (ctx.currentSeq === undefined) {
          if (meta !== null && end > meta.lastSeq) {
            return {
              text: `参数无效：endSeq (${end}) 超过已有最大消息序号 (${meta.lastSeq})`,
              isError: true,
            }
          }
        }
        if (summary.length < MIN_COMPRESSION_SUMMARY_CHARS) {
          return {
            text: `摘要过短：至少需要 ${MIN_COMPRESSION_SUMMARY_CHARS} 个字符，请包含关键结论、决策与未决事项（当前 ${summary.length} 字符）`,
            isError: true,
          }
        }
        const existingSpans = store.readCompressions(ctx.hostId)
        const covering = findCoveringSpan(existingSpans, start, end)
        if (covering !== undefined) {
          return {
            text: `重复压缩已跳过：区间 [${start}..${end}] 已被现有压缩段 [${covering.startSeq}..${covering.endSeq}] 完全覆盖`,
            isError: true,
          }
        }
        const overlapping = findOverlappingSpans(existingSpans, start, end)
        const res = backend.compressHistory(ctx.hostId, start, end, summary)
        if (overlapping.length > 0) {
          const overlapDesc = overlapping.map(s => `[${s.startSeq}..${s.endSeq}]`).join('、')
          return {
            text: `已折叠区间 [${start}..${end}]（注意：与已有压缩段 ${overlapDesc} 存在重叠并已合并），当前共 ${res.spans} 段压缩摘要`,
          }
        }
        return { text: `已折叠区间 [${start}..${end}]，当前共 ${res.spans} 段压缩摘要` }
      },
    },
    {
      name: 'read_history',
      description: '按 [startSeq..endSeq] 读取原始对话明细。',
      inputSchema: {
        type: 'object',
        required: ['startSeq', 'endSeq'],
        properties: {
          startSeq: { type: 'number' },
          endSeq: { type: 'number' },
        },
        additionalProperties: false,
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: async (input, ctx) => {
        const startSeq = asNumber(input.startSeq)
        const endSeq = asNumber(input.endSeq)
        if (startSeq === undefined || endSeq === undefined) {
          return { text: '缺少必填参数 startSeq/endSeq', isError: true }
        }
        const start = Math.floor(startSeq)
        const end = Math.floor(endSeq)
        if (start < 1 || end < start) {
          return {
            text: `参数无效：要求 1 <= startSeq <= endSeq（收到 [${start}..${end}]）`,
            isError: true,
          }
        }
        const rangeEntries = store.readTranscriptRange(ctx.hostId, start, end)
        const result = readTranscriptHistory(rangeEntries, start, end)
        return { text: JSON.stringify(result, null, 2) }
      },
    },
    {
      name: 'search_history',
      description: '按关键词检索历史对话与归档片段。',
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string' },
          projectPath: { type: 'string' },
          limit: { type: 'number' },
        },
        additionalProperties: false,
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: async (input, ctx) => {
        const query = asString(input.query) ?? ''
        const projectPath = asString(input.projectPath)
        const limit = asNumber(input.limit) ?? 8
        const all = store.readAllTranscript(ctx.hostId)
        const hits = searchTranscriptHistorySnippets(all, query, limit, projectPath)
        if (hits.length >= limit || ctx.hostId !== DEVICE_HOST_ID) {
          return { text: JSON.stringify(hits, null, 2) }
        }
        const remaining = Math.max(0, limit - hits.length)
        const legacyHits: Array<{ legacyProject?: string; hit: HistorySearchHit }> = []
        for (const arch of store.readLegacyProjectTranscripts(projectPath)) {
          if (legacyHits.length >= remaining) break
          const found = searchTranscriptHistorySnippets(
            arch.entries,
            query,
            remaining - legacyHits.length,
          )
          for (const hit of found) {
            legacyHits.push({
              ...(arch.projectPath !== undefined ? { legacyProject: arch.projectPath } : {}),
              hit,
            })
          }
        }
        if (legacyHits.length === 0) return { text: JSON.stringify(hits, null, 2) }
        return { text: JSON.stringify({ hits, legacyArchiveHits: legacyHits }, null, 2) }
      },
    },
  ]

  const turnL0Counter = { used: 0 }
  tools.push(...buildAdminControlTools(backend, options))
  tools.push(...buildScopedControlTools(scope, backend, { ...options, turnL0Counter }))

  if (backend.listDevices !== undefined) {
    tools.push({
      name: 'list_devices',
      description: '列出集群节点状态、角色、引擎、资源与任务统计。',
      inputSchema: {
        type: 'object',
        properties: {
          includeOffline: { type: 'boolean', description: '默认 true' },
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async input => {
        const includeOffline = input.includeOffline !== false
        const devices = await backend.listDevices!(includeOffline)
        return { text: JSON.stringify(devices, null, 2) }
      },
    })
  }

  if (backend.reopenTask !== undefined) {
    tools.push({
      name: 'reopen_task',
      description: '恢复已归档原地任务（explore/plan/inplace），默认回收策略切 manual。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string' },
          chatId: { type: 'string' },
          recyclePolicy: {
            type: 'string',
            enum: [...TASK_REOPEN_RECYCLE_POLICIES],
            description: '默认 manual',
          },
        },
        additionalProperties: false,
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: false,
      execute: async input => {
        const deviceId = asString(input.deviceId)
        if (options.isRemoteDelegatedTurn === true && deviceId !== undefined) {
          return {
            text: '权限拒绝：当前正处于跨设备被委托执行上下文中，禁止再次发起跨设备写操作（防环保护）',
            isError: true,
          }
        }
        const chatId = asString(input.chatId)
        if (!chatId) return { text: '缺少必填参数 chatId', isError: true }
        const rawPolicy = asString(input.recyclePolicy)
        const recyclePolicy: TaskReopenRecyclePolicy | undefined =
          rawPolicy === 'manual' || rawPolicy === 'on_idle_grace' ? rawPolicy : undefined
        const res = await backend.reopenTask!({
          chatId,
          scope,
          ...(recyclePolicy !== undefined ? { recyclePolicy } : {}),
          ...(deviceId !== undefined ? { deviceId } : {}),
        })
        return { text: JSON.stringify(res), ...(res.ok ? {} : { isError: true }) }
      },
    })
  }

  tools.push(...buildBotCollaborationTools(backend, options))
  tools.push(...buildTriggerControlTools(backend))
  tools.push(...buildMissionControlTools(backend, { turnL0Counter }))
  tools.push(...buildBotUiTools(backend))
  tools.push(...buildIdeaControlTools(backend, options))
  return tools
}
