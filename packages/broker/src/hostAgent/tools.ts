import {
  DEFAULT_ENGINE,
  ENGINE_NAMES,
  cronTriggerSchema,
  hostAgentScopeSchema,
  type HostAgentScope,
  type ProposalStatus,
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
import { DEVICE_HOST_ID, normalizeProjectPath } from './storeHelpers.js'
import { buildAdminControlTools } from './toolsAdmin.js'
import { buildBotCollaborationTools } from './toolsBots.js'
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
  options: { isRemoteDelegatedTurn?: boolean } = {},
): HostToolDefinition[] {
  const tools: HostToolDefinition[] = [
    {
      name: 'list_tasks',
      description:
        '列出本机（含已追踪远端任务）或指定远端设备的活跃任务与待决策状态（可按 deviceId / projectPath 筛选）。',
      inputSchema: {
        type: 'object',
        properties: {
          deviceId: { type: 'string', description: '可选：目标设备 ID，省略表示本机（含已追踪远端任务）' },
          projectPath: { type: 'string', description: '可选：按项目路径过滤' },
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async input => {
        const deviceId = asString(input.deviceId)
        const projectPath = asString(input.projectPath)
        const board = await backend.getStateBoard(scope, projectPath, deviceId)
        return { text: JSON.stringify(board.activeTasks, null, 2) }
      },
    },
    {
      name: 'get_task_detail',
      description: '按需获取本机或指定远端设备单个任务的最新结论、Plan 进度、变更文件与失败 CI 检查。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string', description: '可选：目标远端设备 ID，省略表示本机' },
          chatId: { type: 'string', description: '任务 chatId' },
        },
        additionalProperties: false,
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: async input => {
        const deviceId = asString(input.deviceId)
        const chatId = asString(input.chatId)
        if (chatId === undefined) return { text: '缺少必填参数 chatId', isError: true }
        const detail = await backend.getTaskDetail(chatId, scope, deviceId)
        return { text: JSON.stringify(detail, null, 2) }
      },
    },
    {
      name: 'list_pending_decisions',
      description:
        '列出本机（含已追踪远端任务）或指定远端设备当前阻塞在 ask_question 或 approval 的子任务问题与可选项。',
      inputSchema: {
        type: 'object',
        properties: {
          deviceId: { type: 'string', description: '可选：目标设备 ID，省略表示本机' },
          projectPath: { type: 'string', description: '可选：按项目路径过滤' },
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async input => {
        const deviceId = asString(input.deviceId)
        const projectPath = asString(input.projectPath)
        const board = await backend.getStateBoard(scope, projectPath, deviceId)
        return { text: JSON.stringify(board.pendingDecisions, null, 2) }
      },
    },
    {
      name: 'list_proposals',
      description: '列出本机自动化提案（Proposal），可按 projectPath 与 status 过滤。',
      inputSchema: {
        type: 'object',
        properties: {
          projectPath: { type: 'string', description: '可选：按项目路径过滤' },
          status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'dispatched'] },
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async input => {
        const st = asString(input.status) as ProposalStatus | undefined
        const projectPath = asString(input.projectPath)
        const list = backend.listProposals(scope, st, projectPath)
        const compact = list.map(p => ({
          id: p.id,
          scope: p.scope,
          status: p.status,
          severity: p.severity,
          category: p.category,
          title: p.title,
          summary: p.summary,
          affectedFiles: p.affectedFiles,
        }))
        return { text: JSON.stringify(compact, null, 2) }
      },
    },
    {
      name: 'get_proposal',
      description: '读取指定提案的完整诊断上下文、修改方案与验证计划。',
      inputSchema: {
        type: 'object',
        required: ['proposalId'],
        properties: { proposalId: { type: 'string' } },
        additionalProperties: false,
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: async input => {
        const proposalId = asString(input.proposalId)
        if (proposalId === undefined) return { text: '缺少必填参数 proposalId', isError: true }
        const prop = backend.getProposal(scope, proposalId)
        if (prop === null) return { text: `未找到提案 ${proposalId}`, isError: true }
        return { text: JSON.stringify(prop, null, 2) }
      },
    },
    {
      name: 'list_crons',
      description: '查看当前 Bot 归属的全部或指定项目的定时/事件触发任务与最近触发记录。',
      inputSchema: {
        type: 'object',
        properties: {
          projectPath: { type: 'string', description: '可选：按项目路径过滤' },
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async input => {
        const projectPath = asString(input.projectPath)
        const data = backend.listCrons(scope, projectPath)
        return { text: JSON.stringify(data, null, 2) }
      },
    },
    {
      name: 'upsert_cron',
      description:
        '新增或更新归属当前 Bot 的定时/事件触发任务（可通过 targetScope 或 projectPath 指定托管项目或设备级，按引擎默认可读写权限执行，支持 task / proposal / report_only 模式）。',
      inputSchema: {
        type: 'object',
        required: ['name', 'trigger', 'promptTemplate'],
        properties: {
          id: { type: 'string' },
          targetScope: {
            type: 'object',
            description: '{ kind:"project", projectPath } 或 { kind:"device" }',
          },
          projectPath: {
            type: 'string',
            description: '快捷参数：指定项目级定时任务的目标托管项目绝对路径（与 targetScope 二选一）',
          },
          name: { type: 'string' },
          description: { type: 'string' },
          enabled: { type: 'boolean' },
          trigger: {
            type: 'object',
            description:
              '{ kind:"schedule", expr:"0 3 * * *", timezone? } 或 { kind:"event", on:"ci_failed"|"task_merged" }',
          },
          requireGitChangesSinceLastRun: { type: 'boolean' },
          mode: {
            type: 'string',
            enum: ['task', 'proposal', 'report_only'],
            description: '产出模式：task（直接执行任务）、proposal（沉淀提案待确认，默认）、report_only（仅汇报摘要）',
          },
          engine: {
            type: 'string',
            enum: [...ENGINE_NAMES],
            description: `可选：执行引擎（省略时默认 ${DEFAULT_ENGINE}）`,
          },
          model: { type: 'string' },
          promptTemplate: { type: 'string' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        if (backend.upsertCron === undefined) {
          return { text: 'Cron 调度器尚未启用', isError: true }
        }
        const name = asString(input.name)
        const parsedEngine = asEngine(input.engine)
        if (input.engine !== undefined && parsedEngine === undefined) {
          return { text: '参数无效：engine 必须为合法引擎名', isError: true }
        }
        const promptTemplate = asString(input.promptTemplate)
        const parsedTrigger = cronTriggerSchema.safeParse(input.trigger)
        if (!name || !promptTemplate || !parsedTrigger.success) {
          return { text: '参数无效：请提供合法的 name/trigger/promptTemplate', isError: true }
        }

        let targetScope: HostAgentScope = scope
        if (input.targetScope !== undefined) {
          const parsedScope = hostAgentScopeSchema.safeParse(input.targetScope)
          if (!parsedScope.success) {
            return { text: '参数无效：targetScope 必须为 device 或合法 project scope', isError: true }
          }
          targetScope = parsedScope.data
        } else if (asString(input.projectPath) !== undefined) {
          targetScope = { kind: 'project', projectPath: normalizeProjectPath(asString(input.projectPath)!) }
        }

        const existingId = asString(input.id)
        const existingJob =
          existingId !== undefined
            ? backend.listCrons(scope).jobs.find(item => item.id === existingId)
            : undefined
        if (existingJob !== undefined && input.targetScope === undefined && input.projectPath === undefined) {
          targetScope = existingJob.scope
        }
        const engine = parsedEngine ?? existingJob?.action.engine ?? DEFAULT_ENGINE
        const nextGate = {
          ...(existingJob?.gate ?? {}),
          requireGitChangesSinceLastRun:
            typeof input.requireGitChangesSinceLastRun === 'boolean'
              ? input.requireGitChangesSinceLastRun
              : (existingJob?.gate?.requireGitChangesSinceLastRun ?? true),
        }
        const job = backend.upsertCron(
          {
            ...(existingId !== undefined ? { id: existingId } : {}),
            scope: targetScope,
            name,
            ...(asString(input.description) !== undefined
              ? { description: asString(input.description) }
              : {}),
            enabled: typeof input.enabled === 'boolean' ? input.enabled : true,
            trigger: parsedTrigger.data,
            gate: nextGate,
            action: {
              mode:
                input.mode === 'report_only' || input.mode === 'task' || input.mode === 'proposal'
                  ? input.mode
                  : (existingJob?.action.mode ?? 'proposal'),
              engine,
              ...(asString(input.model) !== undefined ? { model: asString(input.model) } : {}),
              promptTemplate,
            },
          },
          scope,
        )
        return { text: JSON.stringify(job, null, 2) }
      },
    },
    {
      name: 'toggle_cron',
      description: '启用或暂停当前 Bot 归属的指定定时任务。',
      inputSchema: {
        type: 'object',
        required: ['jobId', 'enabled'],
        properties: { jobId: { type: 'string' }, enabled: { type: 'boolean' } },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        if (backend.toggleCron === undefined) return { text: 'Cron 调度器尚未启用', isError: true }
        const jobId = asString(input.jobId)
        if (!jobId || typeof input.enabled !== 'boolean') {
          return { text: '缺少必填参数 jobId/enabled', isError: true }
        }
        const job = backend.toggleCron(jobId, input.enabled, scope)
        return { text: JSON.stringify(job, null, 2) }
      },
    },
    {
      name: 'delete_cron',
      description: '删除当前 Bot 归属的指定定时任务。',
      inputSchema: {
        type: 'object',
        required: ['jobId'],
        properties: { jobId: { type: 'string' } },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        if (backend.deleteCron === undefined) return { text: 'Cron 调度器尚未启用', isError: true }
        const jobId = asString(input.jobId)
        if (!jobId) return { text: '缺少必填参数 jobId', isError: true }
        backend.deleteCron(jobId, scope)
        return { text: JSON.stringify({ ok: true, deletedJobId: jobId }) }
      },
    },
    {
      name: 'run_cron_now',
      description: '手动立即触发一次当前 Bot 归属的指定定时任务。',
      inputSchema: {
        type: 'object',
        required: ['jobId'],
        properties: { jobId: { type: 'string' } },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async (input, ctx) => {
        if (backend.runCronNow === undefined) return { text: 'Cron 调度器尚未启用', isError: true }
        const jobId = asString(input.jobId)
        if (!jobId) return { text: '缺少必填参数 jobId', isError: true }
        const run = await backend.runCronNow(jobId, scope, ctx.signal)
        return { text: JSON.stringify(run, null, 2) }
      },
    },
    {
      name: 'get_memory',
      description: '读取设备全局长期记忆（省略 projectPath）或指定托管项目的专属记忆。',
      inputSchema: {
        type: 'object',
        properties: {
          projectPath: { type: 'string', description: '可选：要读取的项目路径；省略读设备全局 memory.md' },
        },
        additionalProperties: false,
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: async input => {
        const projectPath = asString(input.projectPath)
        const content = backend.getMemory(projectPath)
        return {
          text:
            content.length > 0
              ? content
              : projectPath !== undefined
                ? `项目 ${projectPath} 尚未配置专属长期记忆`
                : '设备全局 memory.md 当前为空',
        }
      },
    },
    {
      name: 'update_memory',
      description:
        '更新长期记忆（≤2KB）：省略 projectPath 更新设备全局 memory.md，传入 projectPath 更新该项目专属记忆。',
      inputSchema: {
        type: 'object',
        required: ['content'],
        properties: {
          projectPath: { type: 'string', description: '可选：目标托管项目路径；省略更新设备全局记忆' },
          content: { type: 'string' },
        },
        additionalProperties: false,
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: true,
      execute: async input => {
        const content = typeof input.content === 'string' ? input.content : ''
        const projectPath = asString(input.projectPath)
        const saved = await backend.updateMemory(scope, content, projectPath)
        const label = projectPath !== undefined ? `项目记忆 (${projectPath})` : '设备全局 memory.md'
        return { text: `已更新${label}（${saved.length} 字符）` }
      },
    },
    {
      name: 'compress_history',
      description:
        'DCP 区间压缩：将已完成阶段的消息区间 [startSeq..endSeq] 折叠为高密度技术摘要（必须满足 1 <= startSeq <= endSeq < 当前轮次 seq，摘要至少 20 字）。',
      inputSchema: {
        type: 'object',
        required: ['startSeq', 'endSeq', 'summary'],
        properties: {
          startSeq: { type: 'number', description: '起始消息序号（见历史消息 [seq:N] 标记）' },
          endSeq: { type: 'number', description: '结束消息序号（必须严格小于当前轮次 seq）' },
          summary: { type: 'string', description: '包含关键结论、决策、ID 与未决事项的高密度摘要' },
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
        if (start < 1 || end < start) {
          return {
            text: `参数无效：要求 startSeq >= 1 且 endSeq >= startSeq（收到 [${start}..${end}]）`,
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
          const meta = store.readMeta(ctx.hostId)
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
      description: '按消息序号区间 [startSeq..endSeq] 从磁盘完整 transcript 读取被折叠/压缩的原始对话明细。',
      inputSchema: {
        type: 'object',
        required: ['startSeq', 'endSeq'],
        properties: {
          startSeq: { type: 'number', description: '起始消息序号（>= 1）' },
          endSeq: { type: 'number', description: '结束消息序号（>= startSeq）' },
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
        const all = store.readAllTranscript(ctx.hostId)
        const result = readTranscriptHistory(all, start, end)
        return { text: JSON.stringify(result, null, 2) }
      },
    },
    {
      name: 'search_history',
      description:
        '按关键词（支持中文子串与多词相关性打分，覆盖正文与工具调用，及可选 projectPath）从磁盘 transcript 与迁移归档检索精简命中片段。',
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string' },
          projectPath: { type: 'string', description: '可选：限定按项目路径过滤' },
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

  tools.push(...buildAdminControlTools(backend))
  tools.push(...buildScopedControlTools(scope, backend, options))

  if (backend.listDevices !== undefined) {
    tools.push({
      name: 'list_devices',
      description:
        '列出当前集群内所有计算节点（含本机与远端）的在线态、角色权限、支持引擎及活跃/阻塞任务数。',
      inputSchema: {
        type: 'object',
        properties: {
          includeOffline: { type: 'boolean', description: '是否包含离线设备，默认 true' },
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

  if (options.isRemoteDelegatedTurn !== true && backend.delegateToRemoteHost !== undefined) {
    tools.push({
      name: 'delegate_to_remote_host',
      description:
        '将需要结合远端项目记忆/提案闭环的复杂编排需求委托给远端设备的单机 Host Agent 自治执行（简单查状态/创任务/停任务优先直接用带 deviceId 的 Task 工具）。',
      inputSchema: {
        type: 'object',
        required: ['deviceId', 'instruction'],
        properties: {
          deviceId: { type: 'string', description: '目标远端设备 ID' },
          projectPath: {
            type: 'string',
            description: '可选：聚焦远端指定托管项目路径作为委托上下文',
          },
          instruction: { type: 'string', description: '清晰的自包含委托需求说明' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async (input, ctx) => {
        const deviceId = asString(input.deviceId)
        const instruction = asString(input.instruction)
        if (!deviceId || !instruction) {
          return { text: '缺少必填参数 deviceId/instruction', isError: true }
        }
        const projectPath = asString(input.projectPath)
        const res = await backend.delegateToRemoteHost!(
          {
            deviceId,
            ...(projectPath !== undefined ? { projectPath } : {}),
            instruction,
          },
          ctx.signal,
        )
        return {
          text: JSON.stringify(res, null, 2),
          ...(res.ok ? {} : { isError: true }),
        }
      },
    })
  }

  tools.push(...buildBotCollaborationTools(backend, options))
  tools.push(...buildTriggerControlTools(backend))
  return tools
}
