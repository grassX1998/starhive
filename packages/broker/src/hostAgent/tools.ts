import {
  TASK_REOPEN_RECYCLE_POLICIES,
  type HostAgentDeviceOverview,
  type HostAgentScope,
  type TaskReopenRecyclePolicy,
} from '@starhive/protocol'

import { safeSliceHead, safeSliceTail } from '../shared/textSlice.js'

import { evaluateCompressHistoryGuard } from './compressionPolicy.js'
import { readTranscriptHistory } from './historyRecall.js'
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

export const DEFAULT_TOOL_TASK_DETAIL_TEXT_MAX_CHARS = 1_800
export const MAX_STATE_SNAPSHOT_CHARS = 6_000

/** 将 get_task_detail 返回值投影为无损紧凑视图（默认头尾摘要 ≤ 1,800 字、省略空数组与冗余重复路径）。 */
export function compactTaskDetailForTool(
  raw: Record<string, unknown>,
  options?: { includeFullOutput?: boolean; isExplicitSlice?: boolean },
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw }
  if (Array.isArray(out.pendingQuestions) && out.pendingQuestions.length === 0) {
    delete out.pendingQuestions
  }
  if (Array.isArray(out.pendingApprovals) && out.pendingApprovals.length === 0) {
    delete out.pendingApprovals
  }

  const projectPath = typeof out.projectPath === 'string' ? out.projectPath : undefined
  const branch = typeof out.branch === 'string' ? out.branch : undefined
  const baseRef = typeof out.baseRef === 'string' ? out.baseRef : undefined

  const workspaceObj =
    out.workspace !== null && typeof out.workspace === 'object' && !Array.isArray(out.workspace)
      ? { ...(out.workspace as Record<string, unknown>) }
      : null
  const worktreeObj =
    out.worktree !== null && typeof out.worktree === 'object' && !Array.isArray(out.worktree)
      ? { ...(out.worktree as Record<string, unknown>) }
      : null

  if (workspaceObj !== null) {
    if (projectPath !== undefined && workspaceObj.path === projectPath) delete workspaceObj.path
    if (branch !== undefined && workspaceObj.branch === branch) delete workspaceObj.branch
    if (baseRef !== undefined && workspaceObj.baseBranch === baseRef) delete workspaceObj.baseBranch
    if (Object.keys(workspaceObj).length === 0) delete out.workspace
    else out.workspace = workspaceObj
  }
  if (worktreeObj !== null) {
    if (projectPath !== undefined && (worktreeObj.repoPath === projectPath || worktreeObj.path === projectPath)) {
      delete worktreeObj.repoPath
      if (worktreeObj.path === projectPath) delete worktreeObj.path
    }
    if (workspaceObj !== null && worktreeObj.path !== undefined && worktreeObj.path === workspaceObj.path) {
      delete worktreeObj.path
    }
    if (branch !== undefined && worktreeObj.branch === branch) delete worktreeObj.branch
    if (baseRef !== undefined && worktreeObj.baseBranch === baseRef) delete worktreeObj.baseBranch
    if (Object.keys(worktreeObj).length === 0) delete out.worktree
    else out.worktree = worktreeObj
  }

  const includeFullOutput = options?.includeFullOutput === true
  const isExplicitSlice = options?.isExplicitSlice === true
  if (
    !includeFullOutput &&
    !isExplicitSlice &&
    typeof out.lastAssistantText === 'string' &&
    out.lastAssistantText.length > DEFAULT_TOOL_TASK_DETAIL_TEXT_MAX_CHARS
  ) {
    const rawText = out.lastAssistantText
    const prevMeta =
      out.lastAssistantTextMeta !== null &&
      typeof out.lastAssistantTextMeta === 'object' &&
      !Array.isArray(out.lastAssistantTextMeta)
        ? (out.lastAssistantTextMeta as Record<string, unknown>)
        : undefined
    const totalChars =
      typeof prevMeta?.totalChars === 'number' && prevMeta.totalChars >= rawText.length
        ? prevMeta.totalChars
        : rawText.length
    const makeMarker = (omitted: number): string =>
      `\n…[省略 ${omitted} 字，共 ${totalChars} 字；传 includeFullOutput=true 或 textOffset 取全量]…\n`
    const budget = Math.max(200, DEFAULT_TOOL_TASK_DETAIL_TEXT_MAX_CHARS - makeMarker(totalChars).length)
    const headPart = safeSliceHead(rawText, Math.floor(budget * 0.5))
    const tailPart = safeSliceTail(rawText, budget - headPart.length)
    const omitted = Math.max(0, totalChars - headPart.length - tailPart.length)
    const compactText = `${headPart}${makeMarker(omitted)}${tailPart}`
    out.lastAssistantText = compactText
    out.lastAssistantTextMeta = {
      ...(prevMeta ?? {}),
      totalChars,
      returnedChars: compactText.length,
      truncated: true,
      mode: 'head_tail',
      omittedChars: omitted,
      nextOffset: headPart.length,
    }
  }

  return out
}

/** 将集群节点概览投影为紧凑视图（默认省略嵌套 metrics 明细，保留精简负载标量摘要）。 */
export function compactDeviceOverviewForTool(
  device: HostAgentDeviceOverview,
  includeMetrics = false,
): Record<string, unknown> {
  if (includeMetrics || device.metrics === undefined) {
    return device as unknown as Record<string, unknown>
  }
  const { metrics, ...rest } = device
  const memPct =
    metrics.mem.totalBytes > 0 ? Math.round((metrics.mem.usedBytes / metrics.mem.totalBytes) * 100) : 0
  const diskPct =
    metrics.disk.totalBytes > 0 ? Math.round((metrics.disk.usedBytes / metrics.disk.totalBytes) * 100) : 0
  return {
    ...rest,
    metricsSummary: {
      ...(metrics.cpuPercent !== undefined ? { cpuPct: Math.round(metrics.cpuPercent) } : {}),
      load1: Number(metrics.cpuLoad.load1.toFixed(2)),
      memPct,
      diskPct,
    },
  }
}

/** 将集群节点概览投影为 overview 快照专用紧凑视图（复用 compactDeviceOverviewForTool 去重 metrics 明细，并省略可经 list_devices 按需拉取的 os/arch/tailnet/engines）。 */
export function compactDeviceForOverviewSnapshot(
  device: HostAgentDeviceOverview,
): Record<string, unknown> {
  const compact = compactDeviceOverviewForTool(device, false)
  return {
    deviceId: compact.deviceId,
    hostname: compact.hostname,
    ...(compact.isSelf === true ? { isSelf: true } : {}),
    online: compact.online,
    role: compact.role,
    canDispatch: compact.canDispatch,
    ...(compact.terminalReady !== undefined ? { terminalReady: compact.terminalReady } : {}),
    ...(compact.supportsRemoteHost === false ? { supportsRemoteHost: false } : {}),
    managedProjectsCount: compact.managedProjectsCount,
    activeTasksCount: compact.activeTasksCount,
    blockedDecisionsCount: compact.blockedDecisionsCount,
    ...(compact.metricsSummary !== undefined ? { metricsSummary: compact.metricsSummary } : {}),
  }
}

/** 将 get_state_snapshot 载荷序列化为紧凑 JSON 并收敛至 <= 6,000 字符。 */
export function serializeStateSnapshotCompact(payload: unknown): string {
  const full = JSON.stringify(payload)
  if (full.length <= MAX_STATE_SNAPSHOT_CHARS) return full
  const kept = safeSliceHead(full, MAX_STATE_SNAPSHOT_CHARS - 64)
  return `${kept}\n…[快照已截断，总长度 ${full.length} 字符]`
}

/**
 * 构建物理隔离的单机 Host Agent 控制面工具集（零文件读写、零 Shell）。
 */
export function buildHostControlTools(
  scope: HostAgentScope,
  store: HostAgentStore,
  backend: HostToolsBackend,
  options: { isRemoteDelegatedTurn?: boolean; includeFlowTools?: boolean; now?: () => Date } = {},
): HostToolDefinition[] {
  const snapshotSections = ['tasks', 'pending_decisions', 'crons', 'overview']
  const tools: HostToolDefinition[] = [
    {
      name: 'get_state_snapshot',
      description: 'Query snapshot (tasks|pending_decisions|crons|overview).',
      inputSchema: {
        type: 'object',
        required: ['section'],
        properties: {
          section: { type: 'string', enum: snapshotSections },
          deviceId: { type: 'string' },
          projectPath: { type: 'string' },
          includeRecentArchived: {
            type: 'boolean',
            description: 'tasks: +24h archived',
          },
        },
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
              text: serializeStateSnapshotCompact({
                activeTasks: board.activeTasks,
                recentAutoArchived: board.recentAutoArchived ?? [],
              }),
            }
          }
          return { text: serializeStateSnapshotCompact(board.activeTasks) }
        }
        if (section === 'pending_decisions') {
          const board = await backend.getStateBoard(scope, projectPath, deviceId)
          return { text: serializeStateSnapshotCompact(board.pendingDecisions) }
        }
        if (section === 'crons') {
          const res = backend.listCrons(scope, projectPath)
          return { text: serializeStateSnapshotCompact(res) }
        }
        if (section === 'overview') {
          const board = await backend.getStateBoard(scope, projectPath, deviceId)
          const archiveDigests = store.readArchiveDigests(ctx.hostId).slice(-20)
          const pendingTriggers = backend.triggers?.listTriggers({ status: 'active', limit: 10 }).triggers
          const deviceWorkspace = backend.getDeviceWorkspaceView?.()
          return {
            text: serializeStateSnapshotCompact({
              generatedAt: board.generatedAt,
              activeTasksCount: board.activeTasks.length,
              pendingDecisionsCount: board.pendingDecisions.length,
              projectOverviews: board.projectOverviews ?? [],
              clusterDevices: (board.clusterDevices ?? []).map(compactDeviceForOverviewSnapshot),
              pendingTaskConfirmations: board.pendingTaskConfirmations ?? [],
              recentAutoArchived: board.recentAutoArchived ?? [],
              archiveDigests,
              ...(pendingTriggers !== undefined ? { pendingTriggers } : {}),
              ...(deviceWorkspace !== undefined ? { deviceWorkspace } : {}),
            }),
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
      description: 'Get task detail/CI; compact by default (includeFullOutput or textOffset for more).',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string' },
          chatId: { type: 'string' },
          includeFullOutput: { type: 'boolean' },
          textOffset: { type: 'number', description: '>0 slice only' },
          textMaxChars: { type: 'number', description: 'max 8000' },
        },
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: async input => {
        const deviceId = asString(input.deviceId)
        const chatId = asString(input.chatId)
        if (chatId === undefined) return { text: '缺少必填参数 chatId', isError: true }
        const includeFullOutput = input.includeFullOutput === true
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
        const compacted = compactTaskDetailForTool(detail, {
          includeFullOutput,
          isExplicitSlice: textOptions !== undefined,
        })
        return { text: JSON.stringify(compacted) }
      },
    },
    ...(options.includeFlowTools === true && backend.executeFlowTool !== undefined
      ? buildFlowControlTools(backend, options)
      : []),
    ...buildMemoryExploreTools(backend),
    {
      name: 'compress_history',
      description: 'Fold [startSeq..endSeq] (>=20 chars, endSeq<current).',
      inputSchema: {
        type: 'object',
        required: ['startSeq', 'endSeq', 'summary'],
        properties: {
          startSeq: { type: 'number' },
          endSeq: { type: 'number' },
          summary: { type: 'string' },
        },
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
        const guard = evaluateCompressHistoryGuard({
          startSeq: start,
          endSeq: end,
          nowMs: (options.now?.() ?? new Date()).getTime(),
          diagnostics:
            typeof store.readCacheDiagnostics === 'function'
              ? store.readCacheDiagnostics(ctx.hostId)
              : null,
          meta,
        })
        if (!guard.allowed) {
          return { text: guard.reason ?? 'compress_history 被护栏拦截', isError: true }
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
      description: 'Read transcript [startSeq..endSeq].',
      inputSchema: {
        type: 'object',
        required: ['startSeq', 'endSeq'],
        properties: {
          startSeq: { type: 'number' },
          endSeq: { type: 'number' },
        },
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
        return { text: JSON.stringify(result) }
      },
    },
    {
      name: 'search_history',
      description: 'Search history/archive by keyword.',
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string' },
          projectPath: { type: 'string' },
          limit: { type: 'number' },
        },
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: async (input, ctx) => {
        const query = asString(input.query) ?? ''
        const projectPath = asString(input.projectPath)
        const limit = asNumber(input.limit) ?? 8
        const hits = store.searchTranscriptSnippets(ctx.hostId, query, {
          limit,
          ...(projectPath !== undefined ? { projectPath } : {}),
        })
        if (hits.length >= limit || ctx.hostId !== DEVICE_HOST_ID) {
          return { text: JSON.stringify(hits) }
        }
        const remaining = Math.max(0, limit - hits.length)
        const legacyHits = store.searchLegacyProjectTranscriptSnippets(query, remaining, projectPath)
        if (legacyHits.length === 0) return { text: JSON.stringify(hits) }
        return { text: JSON.stringify({ hits, legacyArchiveHits: legacyHits }) }
      },
    },
  ]

  const turnL0Counter = { used: 0 }
  tools.push(...buildAdminControlTools(backend, options))
  tools.push(...buildScopedControlTools(scope, backend, { ...options, turnL0Counter }))

  if (backend.listDevices !== undefined) {
    tools.push({
      name: 'list_devices',
      description: 'List cluster devices, status, engines & metrics.',
      inputSchema: {
        type: 'object',
        properties: {
          includeOffline: { type: 'boolean' },
          includeMetrics: { type: 'boolean' },
        },
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async input => {
        const includeOffline = input.includeOffline !== false
        const includeMetrics = input.includeMetrics === true
        const devices = await backend.listDevices!(includeOffline)
        return {
          text: JSON.stringify(
            devices.map(d => compactDeviceOverviewForTool(d, includeMetrics)),
          ),
        }
      },
    })
  }

  if (backend.reopenTask !== undefined) {
    tools.push({
      name: 'reopen_task',
      description: 'Reopen archived explore/plan task (default manual).',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string' },
          chatId: { type: 'string' },
          recyclePolicy: {
            type: 'string',
            enum: [...TASK_REOPEN_RECYCLE_POLICIES],
          },
        },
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
