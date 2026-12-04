import type { HostAgentScope } from '@starhive/protocol'

import {
  asEngine,
  asNonEmptyStringRecord,
  asString,
  type HostToolsBackend,
} from './toolsShared.js'
import type { HostToolDefinition } from './types.js'

/** 构建按作用域区分的控制面工具（项目级 Task/提案/决策工具，或设备级跨项目委派工具）。 */
export function buildScopedControlTools(
  scope: HostAgentScope,
  backend: HostToolsBackend,
): HostToolDefinition[] {
  if (scope.kind === 'device') {
    return [
      {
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
      },
    ]
  }

  return [
    {
      name: 'create_task',
      description:
        '在当前项目创建 Task 并派发给指定 Coding 引擎执行（Git 仓库自动使用隔离 Worktree，非 Git 目录使用主目录任务或受控副本）。',
      inputSchema: {
        type: 'object',
        required: ['title', 'prompt'],
        properties: {
          title: { type: 'string' },
          prompt: { type: 'string', description: '自包含的任务背景、契约、验证与完成标准' },
          engine: { type: 'string', enum: ['claude', 'codex', 'agy', 'opencode'] },
          branch: { type: 'string', description: '仅 Git 仓库生效：自定义任务分支名' },
          baseRef: { type: 'string', description: '仅 Git 仓库生效：基准分支或引用' },
          workspaceMode: {
            type: 'string',
            enum: ['auto', 'worktree', 'inplace', 'copy'],
            description: '工作区模式（默认 auto 自动适配 Git / 非 Git 目录）',
          },
          allowSharedInplace: {
            type: 'boolean',
            description: '仅非 Git 原地模式生效：显式跳过独占写锁并发运行',
          },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        const title = asString(input.title)
        const prompt = asString(input.prompt)
        if (!title || !prompt) return { text: '缺少必填参数 title/prompt', isError: true }
        const wsMode =
          input.workspaceMode === 'auto' ||
          input.workspaceMode === 'worktree' ||
          input.workspaceMode === 'inplace' ||
          input.workspaceMode === 'copy'
            ? input.workspaceMode
            : undefined
        const res = await backend.createTask({
          projectPath: scope.projectPath,
          title,
          prompt,
          ...(asEngine(input.engine) !== undefined ? { engine: asEngine(input.engine) } : {}),
          ...(asString(input.branch) !== undefined ? { branch: asString(input.branch) } : {}),
          ...(asString(input.baseRef) !== undefined ? { baseRef: asString(input.baseRef) } : {}),
          ...(wsMode !== undefined ? { workspaceMode: wsMode } : {}),
          ...(input.allowSharedInplace === true ? { allowSharedInplace: true } : {}),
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
      description:
        '安全归档并回收已完成 Task（Worktree 任务检查合并门禁，非 Git 任务释放写锁并保留改动；后台事件仅允许自动归档已合并 Worktree Task）。',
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
    ...(backend.mergeTaskLocal !== undefined
      ? [
          {
            name: 'merge_task_local',
            description:
              '将纯本地 Git 或 Worktree Task 的分支本地合并回基准分支（默认 ff-only，可选 merge/squash 与合并后自动归档）。',
            inputSchema: {
              type: 'object' as const,
              required: ['chatId'],
              properties: {
                chatId: { type: 'string' },
                strategy: { type: 'string', enum: ['ff-only', 'merge', 'squash'] },
                autoArchive: { type: 'boolean' },
              },
              additionalProperties: false,
            },
            resultKind: 'mutation' as const,
            allowInEventTurn: false as const,
            execute: async (input: Record<string, unknown>) => {
              const chatId = asString(input.chatId)
              if (!chatId) return { text: '缺少必填参数 chatId', isError: true }
              const strategy =
                input.strategy === 'ff-only' ||
                input.strategy === 'merge' ||
                input.strategy === 'squash'
                  ? input.strategy
                  : undefined
              const res = await backend.mergeTaskLocal!({
                chatId,
                scope,
                ...(strategy !== undefined ? { strategy } : {}),
                ...(input.autoArchive === true ? { autoArchive: true } : {}),
              })
              return { text: JSON.stringify(res, null, 2) }
            },
          },
        ]
      : []),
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
          answers: {
            type: 'object',
            description: '按问题 key 映射答案（字符串或字符串数组，支持多题与多选）',
          },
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
        if (kind === 'approval') {
          const decision =
            input.decision === 'once' || input.decision === 'session' || input.decision === 'reject'
              ? input.decision
              : undefined
          if (decision === undefined) {
            return {
              text: '参数无效：审批决策 decision 必须显式指定为 once / session / reject 之一',
              isError: true,
            }
          }
          const res = await backend.answerDecision({
            chatId,
            scope,
            kind,
            requestId,
            decision,
            ...(asString(input.note) !== undefined ? { note: asString(input.note) } : {}),
          })
          return { text: JSON.stringify(res) }
        }
        const answers = asNonEmptyStringRecord(input.answers)
        if (answers === undefined) {
          return {
            text: '参数无效：回答问题时 answers 必须为非空字符串键值对象',
            isError: true,
          }
        }
        const res = await backend.answerDecision({
          chatId,
          scope,
          kind,
          requestId,
          answers,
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
  ]
}
