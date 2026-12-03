import {
  cronTriggerSchema,
  type CronJob,
  type CronJobUpsertInput,
  type CronRunRecord,
  type EngineName,
  type HostAgentScope,
  type HostAgentStateBoard,
  type HostProposal,
  type ProposalStatus,
} from '@starhive/protocol'

import { searchTranscriptHistory } from './contextPruner.js'
import type { HostAgentStore } from './store.js'
import type { HostToolDefinition } from './types.js'

export interface HostToolsBackend {
  getStateBoard(scope: HostAgentScope): Promise<HostAgentStateBoard>
  getTaskDetail(chatId: string, scope: HostAgentScope): Promise<Record<string, unknown>>
  createTask(input: {
    projectPath: string
    title: string
    prompt: string
    engine?: EngineName
    branch?: string
    baseRef?: string
  }): Promise<{ chatId: string; branch?: string }>
  sendToTask(input: {
    chatId: string
    scope: HostAgentScope
    text: string
    delivery?: 'queue' | 'steer' | 'interrupt'
  }): Promise<{ ok: boolean }>
  stopTask(chatId: string, scope: HostAgentScope): Promise<{ ok: boolean }>
  archiveTask(
    chatId: string,
    scope: HostAgentScope,
    force: boolean,
    origin: 'user' | 'event',
  ): Promise<{ ok: boolean; reason?: string }>
  answerDecision(input: {
    chatId: string
    scope: HostAgentScope
    kind: 'question' | 'approval'
    requestId: string
    decision?: 'once' | 'session' | 'reject'
    answers?: Record<string, string>
    note?: string
  }): Promise<{ ok: boolean }>
  listProposals(scope: HostAgentScope, status?: ProposalStatus): HostProposal[]
  getProposal(scope: HostAgentScope, proposalId: string): HostProposal | null
  approveProposal(input: {
    scope: HostAgentScope
    proposalId: string
    userNote?: string
    engine?: EngineName
    model?: string
  }): Promise<{ proposal: HostProposal; taskChatId: string }>
  rejectProposal(input: {
    scope: HostAgentScope
    proposalId: string
    reason?: string
    dismissPermanently?: boolean
  }): Promise<HostProposal>
  listCrons(scope: HostAgentScope): { jobs: CronJob[]; recentRuns: CronRunRecord[] }
  upsertCron?(input: CronJobUpsertInput, callerScope: HostAgentScope): CronJob
  toggleCron?(jobId: string, enabled: boolean, callerScope: HostAgentScope): CronJob
  deleteCron?(jobId: string, callerScope: HostAgentScope): void
  runCronNow?(jobId: string, callerScope: HostAgentScope): Promise<CronRunRecord>
  delegateToProjectHost?(
    projectPath: string,
    instruction: string,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; text: string }>
  updateMemory(scope: HostAgentScope, content: string): Promise<string>
  compressHistory(hostId: string, startSeq: number, endSeq: number, summary: string): { spans: number }
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asEngine(value: unknown): EngineName | undefined {
  return value === 'claude' || value === 'codex' || value === 'agy' || value === 'opencode'
    ? value
    : undefined
}

/**
 * 构建物理隔离的控制面工具集（零文件读写、零 Shell）。
 */
export function buildHostControlTools(
  scope: HostAgentScope,
  store: HostAgentStore,
  backend: HostToolsBackend,
): HostToolDefinition[] {
  const tools: HostToolDefinition[] = [
    {
      name: 'list_tasks',
      description: '列出当前作用域下的活跃任务与待决策状态（通常直接看实时状态板即可）。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async () => {
        const board = await backend.getStateBoard(scope)
        return { text: JSON.stringify(board.activeTasks, null, 2) }
      },
    },
    {
      name: 'get_task_detail',
      description: '按需获取单个任务的最新结论、Plan 进度、变更文件与失败 CI 检查。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: { chatId: { type: 'string', description: '任务 chatId' } },
        additionalProperties: false,
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: async input => {
        const chatId = asString(input.chatId)
        if (chatId === undefined) return { text: '缺少必填参数 chatId', isError: true }
        const detail = await backend.getTaskDetail(chatId, scope)
        return { text: JSON.stringify(detail, null, 2) }
      },
    },
    {
      name: 'list_pending_decisions',
      description: '列出当前阻塞在 ask_question 或 approval 的子任务问题与可选项。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async () => {
        const board = await backend.getStateBoard(scope)
        return { text: JSON.stringify(board.pendingDecisions, null, 2) }
      },
    },
    {
      name: 'list_proposals',
      description: '列出当前作用域的自动化提案（Proposal），可按 status 过滤。',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'dispatched'] },
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async input => {
        const st = asString(input.status) as ProposalStatus | undefined
        const list = backend.listProposals(scope, st)
        const compact = list.map(p => ({
          id: p.id,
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
      description: '查看当前作用域的定时/事件触发任务与最近触发记录。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async () => {
        const data = backend.listCrons(scope)
        return { text: JSON.stringify(data, null, 2) }
      },
    },
    {
      name: 'upsert_cron',
      description: '新增或更新当前作用域的定时/事件触发巡检任务（默认 proposal 模式，调研出方案后等你确认）。',
      inputSchema: {
        type: 'object',
        required: ['name', 'trigger', 'engine', 'promptTemplate'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
          enabled: { type: 'boolean' },
          trigger: {
            type: 'object',
            description:
              '{ kind:"schedule", expr:"0 3 * * *", timezone? } 或 { kind:"event", on:"git_push"|"ci_failed"|"task_merged" }',
          },
          requireGitChangesSinceLastRun: { type: 'boolean' },
          mode: { type: 'string', enum: ['proposal', 'report_only'] },
          engine: { type: 'string', enum: ['claude', 'codex', 'agy', 'opencode'] },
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
        const engine = asEngine(input.engine)
        const promptTemplate = asString(input.promptTemplate)
        const parsedTrigger = cronTriggerSchema.safeParse(input.trigger)
        if (!name || !engine || !promptTemplate || !parsedTrigger.success) {
          return { text: '参数无效：请提供合法的 name/trigger/engine/promptTemplate', isError: true }
        }
        const job = backend.upsertCron(
          {
            ...(asString(input.id) !== undefined ? { id: asString(input.id) } : {}),
            scope,
            name,
            ...(asString(input.description) !== undefined
              ? { description: asString(input.description) }
              : {}),
            enabled: typeof input.enabled === 'boolean' ? input.enabled : true,
            trigger: parsedTrigger.data,
            gate: {
              requireGitChangesSinceLastRun:
                typeof input.requireGitChangesSinceLastRun === 'boolean'
                  ? input.requireGitChangesSinceLastRun
                  : true,
            },
            action: {
              mode: input.mode === 'report_only' ? 'report_only' : 'proposal',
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
      description: '启用或暂停当前作用域内的指定定时任务。',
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
      description: '删除当前作用域内的指定定时任务。',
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
      description: '手动立即触发一次当前作用域内的指定定时任务。',
      inputSchema: {
        type: 'object',
        required: ['jobId'],
        properties: { jobId: { type: 'string' } },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        if (backend.runCronNow === undefined) return { text: 'Cron 调度器尚未启用', isError: true }
        const jobId = asString(input.jobId)
        if (!jobId) return { text: '缺少必填参数 jobId', isError: true }
        const run = await backend.runCronNow(jobId, scope)
        return { text: JSON.stringify(run, null, 2) }
      },
    },
    {
      name: 'update_memory',
      description: '更新长期记忆 memory.md（≤2KB，仅记录用户明确偏好、架构红线与协作约定）。',
      inputSchema: {
        type: 'object',
        required: ['content'],
        properties: { content: { type: 'string' } },
        additionalProperties: false,
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: true,
      execute: async input => {
        const content = typeof input.content === 'string' ? input.content : ''
        const saved = await backend.updateMemory(scope, content)
        return { text: `已更新 memory.md（${saved.length} 字符）` }
      },
    },
    {
      name: 'compress_history',
      description: 'DCP 区间压缩：将已完成阶段的消息区间 [startSeq..endSeq] 折叠为高密度技术摘要。',
      inputSchema: {
        type: 'object',
        required: ['startSeq', 'endSeq', 'summary'],
        properties: {
          startSeq: { type: 'number' },
          endSeq: { type: 'number' },
          summary: { type: 'string' },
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
        const res = backend.compressHistory(
          ctx.hostId,
          Math.floor(startSeq),
          Math.floor(endSeq),
          summary,
        )
        return { text: `已折叠区间 [${startSeq}..${endSeq}]，当前共 ${res.spans} 段压缩摘要` }
      },
    },
    {
      name: 'search_history',
      description: '按关键词从完整磁盘 transcript 检索已被裁剪或压缩的早期细节。',
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string' },
          limit: { type: 'number' },
        },
        additionalProperties: false,
      },
      resultKind: 'detail',
      allowInEventTurn: true,
      execute: async (input, ctx) => {
        const query = asString(input.query) ?? ''
        const limit = asNumber(input.limit) ?? 8
        const all = store.readAllTranscript(ctx.hostId)
        const hits = searchTranscriptHistory(all, query, limit)
        return { text: JSON.stringify(hits, null, 2) }
      },
    },
  ]

  if (scope.kind === 'project') {
    tools.push(
      {
        name: 'create_task',
        description: '在当前项目创建隔离 Git Worktree Task 并派发给指定 Coding 引擎执行。',
        inputSchema: {
          type: 'object',
          required: ['title', 'prompt'],
          properties: {
            title: { type: 'string' },
            prompt: { type: 'string', description: '自包含的任务背景、契约、验证与完成标准' },
            engine: { type: 'string', enum: ['claude', 'codex', 'agy', 'opencode'] },
            branch: { type: 'string' },
            baseRef: { type: 'string' },
          },
          additionalProperties: false,
        },
        resultKind: 'mutation',
        allowInEventTurn: false,
        execute: async input => {
          const title = asString(input.title)
          const prompt = asString(input.prompt)
          if (!title || !prompt) return { text: '缺少必填参数 title/prompt', isError: true }
          const res = await backend.createTask({
            projectPath: scope.projectPath,
            title,
            prompt,
            ...(asEngine(input.engine) !== undefined ? { engine: asEngine(input.engine) } : {}),
            ...(asString(input.branch) !== undefined ? { branch: asString(input.branch) } : {}),
            ...(asString(input.baseRef) !== undefined ? { baseRef: asString(input.baseRef) } : {}),
          })
          return { text: JSON.stringify(res, null, 2) }
        },
      },
      {
        name: 'send_to_task',
        description: '向当前项目的指定任务发送补充指令或纠偏。',
        inputSchema: {
          type: 'object',
          required: ['chatId', 'text'],
          properties: {
            chatId: { type: 'string' },
            text: { type: 'string' },
            delivery: { type: 'string', enum: ['queue', 'steer', 'interrupt'] },
          },
          additionalProperties: false,
        },
        resultKind: 'mutation',
        allowInEventTurn: false,
        execute: async input => {
          const chatId = asString(input.chatId)
          const text = asString(input.text)
          if (!chatId || !text) return { text: '缺少必填参数 chatId/text', isError: true }
          const delivery =
            input.delivery === 'steer' || input.delivery === 'interrupt' || input.delivery === 'queue'
              ? input.delivery
              : 'queue'
          const res = await backend.sendToTask({ chatId, scope, text, delivery })
          return { text: JSON.stringify(res) }
        },
      },
      {
        name: 'stop_task',
        description: '中断正在运行的任务。',
        inputSchema: {
          type: 'object',
          required: ['chatId'],
          properties: { chatId: { type: 'string' } },
          additionalProperties: false,
        },
        resultKind: 'mutation',
        allowInEventTurn: false,
        execute: async input => {
          const chatId = asString(input.chatId)
          if (!chatId) return { text: '缺少必填参数 chatId', isError: true }
          const res = await backend.stopTask(chatId, scope)
          return { text: JSON.stringify(res) }
        },
      },
      {
        name: 'archive_task',
        description: '安全归档并回收已完成合并的隔离 Worktree Task（后台事件仅允许 force=false 安全归档）。',
        inputSchema: {
          type: 'object',
          required: ['chatId'],
          properties: { chatId: { type: 'string' }, force: { type: 'boolean' } },
          additionalProperties: false,
        },
        resultKind: 'safe_mutation',
        allowInEventTurn: true,
        execute: async (input, ctx) => {
          const chatId = asString(input.chatId)
          if (!chatId) return { text: '缺少必填参数 chatId', isError: true }
          const force = input.force === true
          if (force && ctx.origin === 'event') {
            return { text: '权限拒绝：后台事件 Turn 不允许强制归档（force=true）', isError: true }
          }
          const res = await backend.archiveTask(chatId, scope, force, ctx.origin)
          return { text: JSON.stringify(res), ...(res.ok ? {} : { isError: true }) }
        },
      },
      {
        name: 'answer_task_decision',
        description: '将用户对阻塞任务的拍板决定代为提交给对应子任务（审批决策值：once/session/reject）。',
        inputSchema: {
          type: 'object',
          required: ['chatId', 'kind', 'requestId'],
          properties: {
            chatId: { type: 'string' },
            kind: { type: 'string', enum: ['question', 'approval'] },
            requestId: { type: 'string' },
            decision: { type: 'string', enum: ['once', 'session', 'reject'] },
            answers: { type: 'object', additionalProperties: { type: 'string' } },
            note: { type: 'string' },
          },
          additionalProperties: false,
        },
        resultKind: 'mutation',
        allowInEventTurn: false,
        execute: async input => {
          const chatId = asString(input.chatId)
          const requestId = asString(input.requestId)
          const kind =
            input.kind === 'approval' ? 'approval' : input.kind === 'question' ? 'question' : null
          if (!chatId || !requestId || kind === null) {
            return { text: '缺少必填参数 chatId/kind/requestId', isError: true }
          }
          const decision =
            input.decision === 'once' || input.decision === 'session' || input.decision === 'reject'
              ? input.decision
              : undefined
          const res = await backend.answerDecision({
            chatId,
            scope,
            kind,
            requestId,
            ...(decision !== undefined ? { decision } : {}),
            ...(input.answers !== undefined &&
            typeof input.answers === 'object' &&
            !Array.isArray(input.answers)
              ? { answers: input.answers as Record<string, string> }
              : {}),
            ...(asString(input.note) !== undefined ? { note: asString(input.note) } : {}),
          })
          return { text: JSON.stringify(res) }
        },
      },
      {
        name: 'approve_proposal',
        description: '用户确认提案后，携带完整诊断上下文与方案派发正式隔离 Worktree 执行任务。',
        inputSchema: {
          type: 'object',
          required: ['proposalId'],
          properties: {
            proposalId: { type: 'string' },
            userNote: { type: 'string' },
            engine: { type: 'string', enum: ['claude', 'codex', 'agy', 'opencode'] },
            model: { type: 'string' },
          },
          additionalProperties: false,
        },
        resultKind: 'mutation',
        allowInEventTurn: false,
        execute: async input => {
          const proposalId = asString(input.proposalId)
          if (!proposalId) return { text: '缺少必填参数 proposalId', isError: true }
          const res = await backend.approveProposal({
            scope,
            proposalId,
            ...(asString(input.userNote) !== undefined ? { userNote: asString(input.userNote) } : {}),
            ...(asEngine(input.engine) !== undefined ? { engine: asEngine(input.engine) } : {}),
            ...(asString(input.model) !== undefined ? { model: asString(input.model) } : {}),
          })
          return { text: JSON.stringify({ proposalId: res.proposal.id, taskChatId: res.taskChatId }) }
        },
      },
      {
        name: 'reject_proposal',
        description: '驳回提案，默认将指纹写入项目忽略清单防止后续夜间巡检重复提出。',
        inputSchema: {
          type: 'object',
          required: ['proposalId'],
          properties: {
            proposalId: { type: 'string' },
            reason: { type: 'string' },
            dismissPermanently: { type: 'boolean' },
          },
          additionalProperties: false,
        },
        resultKind: 'mutation',
        allowInEventTurn: false,
        execute: async input => {
          const proposalId = asString(input.proposalId)
          if (!proposalId) return { text: '缺少必填参数 proposalId', isError: true }
          const updated = await backend.rejectProposal({
            scope,
            proposalId,
            ...(asString(input.reason) !== undefined ? { reason: asString(input.reason) } : {}),
            dismissPermanently: input.dismissPermanently !== false,
          })
          return { text: JSON.stringify({ proposalId: updated.id, status: updated.status }) }
        },
      },
    )
  } else {
    tools.push({
      name: 'delegate_to_project_host',
      description: '将针对特定托管项目的用户指令委派给该项目的 Project Host Agent 并返回其答复。',
      inputSchema: {
        type: 'object',
        required: ['projectPath', 'instruction'],
        properties: {
          projectPath: { type: 'string' },
          instruction: { type: 'string' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async (input, ctx) => {
        if (backend.delegateToProjectHost === undefined) {
          return { text: '未启用跨项目委派', isError: true }
        }
        const projectPath = asString(input.projectPath)
        const instruction = asString(input.instruction)
        if (!projectPath || !instruction) {
          return { text: '缺少必填参数 projectPath/instruction', isError: true }
        }
        const res = await backend.delegateToProjectHost(projectPath, instruction, ctx.signal)
        return { text: res.text, ...(res.ok ? {} : { isError: true }) }
      },
    })
  }

  return tools
}
