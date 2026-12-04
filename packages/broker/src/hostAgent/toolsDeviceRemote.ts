import {
  TASK_CONFIRMATION_STATES,
  type HostAgentScope,
  type TaskConfirmationState,
} from '@starhive/protocol'

import {
  asEngine,
  asNonEmptyStringRecord,
  asString,
  type HostToolsBackend,
} from './toolsShared.js'
import type { HostToolDefinition } from './types.js'

function asConfirmationState(value: unknown): TaskConfirmationState | undefined {
  return typeof value === 'string' &&
    (TASK_CONFIRMATION_STATES as readonly string[]).includes(value)
    ? (value as TaskConfirmationState)
    : undefined
}

/** 构造本机/跨设备通用的任务人工确认状态设置工具。 */
export function buildTaskConfirmationStateTool(
  scope: HostAgentScope,
  backend: HostToolsBackend,
  allowDeviceId: boolean,
): HostToolDefinition {
  const properties: Record<string, unknown> = {
    chatId: { type: 'string', description: '目标任务 chatId' },
    state: {
      type: 'string',
      enum: [...TASK_CONFIRMATION_STATES],
      description:
        'none=常规无待确认 | awaiting_user_review=等待用户验收拍板 | user_confirmed=用户已确认可继续交付 | auto_delivery_paused=暂停自动交付',
    },
    note: { type: 'string', description: '可选状态说明或用户验收附注' },
  }
  if (allowDeviceId) {
    properties.deviceId = { type: 'string', description: '可选目标设备 ID，省略表示本机' }
  }
  return {
    name: 'set_task_confirmation_state',
    description: '更新任务的人工确认/验收状态（写入任务元数据并同步至状态板与卡片徽章）。',
    inputSchema: {
      type: 'object',
      required: ['chatId', 'state'],
      properties,
      additionalProperties: false,
    },
    resultKind: 'safe_mutation',
    allowInEventTurn: true,
    execute: async (input, ctx) => {
      const chatId = asString(input.chatId)
      const state = asConfirmationState(input.state)
      if (!chatId || state === undefined) {
        return { text: '缺少合法的 chatId 或 state 参数', isError: true }
      }
      if (ctx.origin === 'event' && state === 'user_confirmed') {
        return {
          text: '权限拒绝：后台事件 Turn 禁止将任务标记为 user_confirmed（必须由用户显式确认）',
          isError: true,
        }
      }
      const deviceId = allowDeviceId ? asString(input.deviceId) : undefined
      const note = asString(input.note)
      const res = await backend.setTaskConfirmationState({
        ...(deviceId !== undefined ? { deviceId } : {}),
        chatId,
        scope,
        state,
        ...(note !== undefined ? { note } : {}),
      })
      return { text: JSON.stringify(res, null, 2) }
    },
  }
}

/**
 * 构建 Device Host Agent（设备总控）专属控制面工具：
 * - 跨设备感知：`list_devices`、`list_projects`；
 * - 本机及跨设备直连 Task 操控（可选 `deviceId`）：`create_task`、`send_to_task`、`stop_task`、
 *   `archive_task`、`answer_task_decision`、`set_task_confirmation_state`；
 * - 混合委托：`delegate_to_project_host`（本机）、`delegate_to_remote_host`（远端设备/项目 Host）。
 *
 * 当处于被远程委托执行的 Turn（`isRemoteDelegatedTurn=true`）时，禁止再次跨设备写与二次远程委托以防环。
 */
export function buildDeviceControlTools(
  scope: HostAgentScope,
  backend: HostToolsBackend,
  options: { isRemoteDelegatedTurn?: boolean } = {},
): HostToolDefinition[] {
  const denyRemoteWrite = (deviceId: string | undefined): { text: string; isError: true } | null => {
    if (options.isRemoteDelegatedTurn === true && deviceId !== undefined) {
      return {
        text: '权限拒绝：当前正处于跨设备被委托执行上下文中，禁止再次发起跨设备写操作（防环保护）',
        isError: true,
      }
    }
    return null
  }

  const tools: HostToolDefinition[] = [
    {
      name: 'list_devices',
      description: '列出当前集群内所有计算节点（含本机与远端）的在线态、角色权限、支持引擎及活跃/阻塞任务数。',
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
        const devices = await backend.listDevices(includeOffline)
        return { text: JSON.stringify(devices, null, 2) }
      },
    },
    {
      name: 'list_projects',
      description:
        '列出本机、指定远端设备或全集群在线设备（deviceId="*"）的托管项目清单及各项目活跃任务/待决策数。',
      inputSchema: {
        type: 'object',
        properties: {
          deviceId: {
            type: 'string',
            description: '目标设备 ID；省略表示本机，传入 "*" 返回全部在线节点托管项目摘要',
          },
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async input => {
        const deviceId = asString(input.deviceId)
        const projects = await backend.listProjects(deviceId)
        return { text: JSON.stringify(projects, null, 2) }
      },
    },
    {
      name: 'create_task',
      description:
        '在本机或指定远端设备的托管项目上创建隔离 Git Worktree Task 并派发给指定 Coding 引擎执行。',
      inputSchema: {
        type: 'object',
        required: ['projectPath', 'title', 'prompt'],
        properties: {
          deviceId: { type: 'string', description: '可选目标设备 ID；省略表示本机' },
          projectPath: { type: 'string', description: '目标设备上的托管项目绝对路径' },
          title: { type: 'string' },
          prompt: { type: 'string', description: '自包含的任务背景、契约边界、验证要求与完成标准' },
          engine: { type: 'string', enum: ['claude', 'codex', 'agy', 'opencode'] },
          model: { type: 'string' },
          branch: { type: 'string' },
          baseRef: { type: 'string' },
          idempotencyKey: { type: 'string', description: '可选幂等键，避免重入创建重复 Worktree' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
        const projectPath = asString(input.projectPath)
        const title = asString(input.title)
        const prompt = asString(input.prompt)
        if (!projectPath || !title || !prompt) {
          return { text: '缺少必填参数 projectPath/title/prompt', isError: true }
        }
        const res = await backend.createTask({
          ...(deviceId !== undefined ? { deviceId } : {}),
          projectPath,
          title,
          prompt,
          ...(asEngine(input.engine) !== undefined ? { engine: asEngine(input.engine) } : {}),
          ...(asString(input.model) !== undefined ? { model: asString(input.model) } : {}),
          ...(asString(input.branch) !== undefined ? { branch: asString(input.branch) } : {}),
          ...(asString(input.baseRef) !== undefined ? { baseRef: asString(input.baseRef) } : {}),
          ...(asString(input.idempotencyKey) !== undefined
            ? { idempotencyKey: asString(input.idempotencyKey) }
            : {}),
        })
        return { text: JSON.stringify(res, null, 2) }
      },
    },
    {
      name: 'send_to_task',
      description: '向本机或指定远端设备的任务发送补充指令或纠偏。',
      inputSchema: {
        type: 'object',
        required: ['chatId', 'text'],
        properties: {
          deviceId: { type: 'string', description: '可选目标设备 ID；省略表示本机' },
          chatId: { type: 'string' },
          text: { type: 'string' },
          delivery: { type: 'string', enum: ['queue', 'steer', 'interrupt'] },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
        const chatId = asString(input.chatId)
        const text = asString(input.text)
        if (!chatId || !text) return { text: '缺少必填参数 chatId/text', isError: true }
        const delivery =
          input.delivery === 'steer' || input.delivery === 'interrupt' || input.delivery === 'queue'
            ? input.delivery
            : 'queue'
        const res = await backend.sendToTask({
          ...(deviceId !== undefined ? { deviceId } : {}),
          chatId,
          scope,
          text,
          delivery,
        })
        return { text: JSON.stringify(res) }
      },
    },
    {
      name: 'stop_task',
      description: '中断本机或指定远端设备正在运行的任务。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string', description: '可选目标设备 ID；省略表示本机' },
          chatId: { type: 'string' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
        const chatId = asString(input.chatId)
        if (!chatId) return { text: '缺少必填参数 chatId', isError: true }
        const res = await backend.stopTask(chatId, scope, deviceId)
        return { text: JSON.stringify(res) }
      },
    },
    {
      name: 'archive_task',
      description:
        '安全归档并回收本机或远端已完成合并的隔离 Worktree Task（后台事件仅允许对本总控发起的任务执行 force=false 安全归档）。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string', description: '可选目标设备 ID；省略表示本机' },
          chatId: { type: 'string' },
          force: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: true,
      execute: async (input, ctx) => {
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
        const chatId = asString(input.chatId)
        if (!chatId) return { text: '缺少必填参数 chatId', isError: true }
        const force = input.force === true
        if (force && ctx.origin === 'event') {
          return { text: '权限拒绝：后台事件 Turn 不允许强制归档（force=true）', isError: true }
        }
        const res = await backend.archiveTask(chatId, scope, force, ctx.origin, deviceId)
        return { text: JSON.stringify(res), ...(res.ok ? {} : { isError: true }) }
      },
    },
    {
      name: 'answer_task_decision',
      description:
        '将用户对本机或远端阻塞任务的拍板决定代为提交（审批决策值必须显式指定 once / session / reject）。',
      inputSchema: {
        type: 'object',
        required: ['chatId', 'kind', 'requestId'],
        properties: {
          deviceId: { type: 'string', description: '可选目标设备 ID；省略表示本机' },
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
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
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
            ...(deviceId !== undefined ? { deviceId } : {}),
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
          ...(deviceId !== undefined ? { deviceId } : {}),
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
    buildTaskConfirmationStateTool(scope, backend, true),
    {
      name: 'delegate_to_project_host',
      description: '将针对本机特定托管项目的用户指令委派给该项目的 Project Host Agent 并返回其答复。',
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

  if (options.isRemoteDelegatedTurn !== true) {
    tools.push({
      name: 'delegate_to_remote_host',
      description:
        '将需要结合远端项目记忆/提案闭环的复杂编排需求委托给远端设备的 Device 或 Project Host Agent 自治执行（简单查状态/创任务/停任务优先直接用带 deviceId 的 Task 工具）。',
      inputSchema: {
        type: 'object',
        required: ['deviceId', 'instruction'],
        properties: {
          deviceId: { type: 'string', description: '目标远端设备 ID' },
          projectPath: {
            type: 'string',
            description: '可选：指定远端托管项目路径则委托给该项目的 Project Host，省略则委托远端 Device Host',
          },
          instruction: { type: 'string', description: '清晰的自包含委托需求说明' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async (input, ctx) => {
        if (backend.delegateToRemoteHost === undefined) {
          return { text: '未启用跨设备远端 Host 委托', isError: true }
        }
        const deviceId = asString(input.deviceId)
        const instruction = asString(input.instruction)
        if (!deviceId || !instruction) {
          return { text: '缺少必填参数 deviceId/instruction', isError: true }
        }
        const projectPath = asString(input.projectPath)
        const res = await backend.delegateToRemoteHost(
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

  return tools
}
