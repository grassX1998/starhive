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
import { buildFlowControlTools } from './toolsFlow.js'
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
  options: { isRemoteDelegatedTurn?: boolean; includeCronTools?: boolean } = {},
): HostToolDefinition[] {
  const tools: HostToolDefinition[] = [
    {
      name: 'list_tasks',
      description: '列出本机或指定远端设备的活跃任务。',
      inputSchema: {
        type: 'object',
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
          projectPath: { type: 'string', description: '项目路径过滤' },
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
      description: '获取单个任务详情（结论、Plan、变更文件、失败 CI）。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
          chatId: { type: 'string' },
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
      description: '列出阻塞在问题卡或审批的子任务待决策项。',
      inputSchema: {
        type: 'object',
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
          projectPath: { type: 'string', description: '项目路径过滤' },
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
      description: '列出自动化提案。',
      inputSchema: {
        type: 'object',
        properties: {
          projectPath: { type: 'string' },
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
      description: '获取提案完整诊断与方案。',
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
    ...(options.includeCronTools === true
      ? ([
          {
            name: 'list_crons',
            description: '查看当前 Bot 归属的定时/事件任务与运行记录。',
            inputSchema: {
              type: 'object',
              properties: {
                projectPath: { type: 'string' },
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
            description: '新增或更新归属当前 Bot 的定时/事件任务。',
            inputSchema: {
              type: 'object',
              required: ['name', 'trigger', 'promptTemplate'],
              properties: {
                id: { type: 'string' },
                targetScope: {
                  type: 'object',
                  description: '{ kind:"project", projectPath } | { kind:"device" }',
                },
                projectPath: {
                  type: 'string',
                  description: '项目路径（与 targetScope 二选一）',
                },
                name: { type: 'string' },
                description: { type: 'string' },
                enabled: { type: 'boolean' },
                trigger: {
                  type: 'object',
                  description:
                    '{ kind:"schedule", expr, timezone? } | { kind:"event", on:"ci_failed"|"task_merged" }',
                },
                requireGitChangesSinceLastRun: { type: 'boolean' },
                mode: {
                  type: 'string',
                  enum: ['task', 'proposal', 'report_only'],
                  description: '默认 proposal',
                },
                engine: {
                  type: 'string',
                  enum: [...ENGINE_NAMES],
                  description: `默认 ${DEFAULT_ENGINE}`,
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
            description: '启停指定定时任务。',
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
            description: '删除指定定时任务。',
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
            description:
              '异步触发指定定时任务在后台执行并立刻返回，完成后会自动唤醒汇报；调用后请直接回复用户并结束本轮，禁止轮询等待。',
            inputSchema: {
              type: 'object',
              required: ['jobId'],
              properties: { jobId: { type: 'string' } },
              additionalProperties: false,
            },
            resultKind: 'mutation',
            allowInEventTurn: false,
            execute: async (input, ctx) => {
              if (backend.startCronNow === undefined && backend.runCronNow === undefined) {
                return { text: 'Cron 调度器尚未启用', isError: true }
              }
              const jobId = asString(input.jobId)
              if (!jobId) return { text: '缺少必填参数 jobId', isError: true }
              if (backend.startCronNow !== undefined) {
                const run = backend.startCronNow(jobId, scope)
                return {
                  text: JSON.stringify(
                    {
                      ok: run.status !== 'skipped',
                      accepted: run.status !== 'skipped',
                      async: true,
                      run,
                      message:
                        run.status === 'skipped'
                          ? run.gateReason ?? '任务已在运行中，跳过本次触发'
                          : '定时任务已在后台启动，完成后会自动唤醒汇报，请立即回复用户并结束本轮。',
                    },
                    null,
                    2,
                  ),
                }
              }
              const run = await backend.runCronNow!(jobId, scope, ctx.signal)
              return { text: JSON.stringify(run, null, 2) }
            },
          },
        ] satisfies HostToolDefinition[])
      : []),
    {
      name: 'get_memory',
      description: '读取全局或指定项目长期记忆。',
      inputSchema: {
        type: 'object',
        properties: {
          projectPath: { type: 'string', description: '项目路径（省略读全局）' },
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
      description: '更新全局或项目长期记忆（≤2KB）。',
      inputSchema: {
        type: 'object',
        required: ['content'],
        properties: {
          projectPath: { type: 'string', description: '项目路径（省略写全局）' },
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
      description: '折叠已完成区间 [startSeq..endSeq] 为摘要（1<=startSeq<=endSeq<当前seq，≥20字）。',
      inputSchema: {
        type: 'object',
        required: ['startSeq', 'endSeq', 'summary'],
        properties: {
          startSeq: { type: 'number' },
          endSeq: { type: 'number' },
          summary: { type: 'string', description: '关键结论、决策、ID 与未决事项' },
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
        const all = store.readAllTranscript(ctx.hostId)
        const result = readTranscriptHistory(all, start, end)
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

  tools.push(...buildAdminControlTools(backend))
  tools.push(...buildScopedControlTools(scope, backend, options))

  if (backend.listDevices !== undefined) {
    tools.push({
      name: 'list_devices',
      description: '列出集群计算节点状态、角色、引擎及任务统计。',
      inputSchema: {
        type: 'object',
        properties: {
          includeOffline: { type: 'boolean', description: '含离线节点（默认 true）' },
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
      description: '将需远端记忆/多步自治编排的需求委托给远端 Host Agent。',
      inputSchema: {
        type: 'object',
        required: ['deviceId', 'instruction'],
        properties: {
          deviceId: { type: 'string' },
          projectPath: { type: 'string', description: '聚焦项目路径' },
          instruction: { type: 'string', description: '自包含委托说明' },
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
  tools.push(...buildFlowControlTools(backend))
  tools.push(...buildTriggerControlTools(backend))
  tools.push(...buildMissionControlTools(backend))
  return tools
}
