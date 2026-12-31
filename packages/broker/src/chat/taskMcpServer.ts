import { randomUUID } from 'node:crypto'
import { connect, type Socket } from 'node:net'
import { createInterface } from 'node:readline'

import { ENGINE_NAMES } from '@starhive/protocol'

import type { SubtaskIpcRequest, SubtaskIpcResponse } from './subtaskIpc.js'
import { PLAN_MISSION_TOOLS, PLAN_TOOL_NAMES } from './taskMcpPlanTools.js'

export { PLAN_MISSION_TOOLS }

const PROTOCOL_VERSION = '2024-11-05'
const INTENT_RECONNECT_DELAY_MS = 1_000

export const BASE_TASK_MCP_TOOLS = [
  {
    name: 'list_projects',
    description: '列出集群已托管项目。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'create_subtask',
    description: '在目标项目创建只读跨项目 Subtask（独立 worktree；同 idempotencyKey 幂等）。',
    inputSchema: {
      type: 'object',
      required: ['projectPath', 'title', 'prompt'],
      properties: {
        nodeId: { type: 'string', description: '目标节点 ID（默认本机）' },
        projectPath: { type: 'string', description: '项目绝对路径' },
        title: { type: 'string', description: '标题' },
        goal: { type: 'string', description: '目标摘要（默认同 title）' },
        prompt: { type: 'string', description: '自包含任务说明与验证标准' },
        baseRef: { type: 'string', description: '基准分支' },
        branch: { type: 'string', description: '目标分支' },
        engine: {
          type: 'string',
          enum: [...ENGINE_NAMES],
          description: '执行引擎（默认继承）',
        },
        relation: {
          type: 'string',
          enum: ['subtask', 'blocks'],
          description: '关联类型（默认 subtask）',
        },
        idempotencyKey: { type: 'string', description: '幂等键' },
        autoNotifyParent: {
          type: 'boolean',
          description: '自动挂载生命周期事件唤醒父任务（默认 true）',
        },
        notifyOn: {
          type: 'array',
          items: {
            type: 'string',
            enum: [
              'completed',
              'pr_merged',
              'ci_passed',
              'ci_failed',
              'error',
              'decision_needed',
              'delivery_paused',
              'archived',
            ],
          },
          description: '自定义监听事件集合',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_subtasks',
    description: '查看下属 Subtask 运行态、分支、PR/CI 与合并状态。',
    inputSchema: {
      type: 'object',
      properties: {
        includeArchived: { type: 'boolean', description: '含已归档（默认 true）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_subtask_detail',
    description: '获取 Subtask 详情（结论、Plan、变更文件、失败检查）。',
    inputSchema: {
      type: 'object',
      properties: {
        linkId: { type: 'string', description: '关联 ID（与 chatId 二选一）' },
        chatId: { type: 'string', description: '对话 ID' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'send_to_subtask',
    description: '向 Subtask 发送纠偏或补充指令。',
    inputSchema: {
      type: 'object',
      required: ['instruction'],
      properties: {
        linkId: { type: 'string', description: '关联 ID（与 chatId 二选一）' },
        chatId: { type: 'string', description: '对话 ID' },
        instruction: { type: 'string', description: '指令内容' },
        delivery: {
          type: 'string',
          enum: ['queue', 'steer', 'interrupt'],
          description: '投递方式（默认 queue）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'stop_subtask',
    description: '中断运行中的 Subtask（幂等）。',
    inputSchema: {
      type: 'object',
      properties: {
        linkId: { type: 'string', description: '关联 ID（与 chatId 二选一）' },
        chatId: { type: 'string', description: '对话 ID' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'archive_subtask',
    description: '归档 Subtask 并清理 Worktree/分支。',
    inputSchema: {
      type: 'object',
      properties: {
        linkId: { type: 'string', description: '关联 ID（与 chatId 二选一）' },
        chatId: { type: 'string', description: '对话 ID' },
        force: {
          type: 'boolean',
          description: 'false 校验合并门禁；true 强停并删未合并改动',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'schedule_self_wakeup',
    description: '注册本会话异步自唤醒（并发 ≤2、累计 ≤6），替代 sleep 轮询。',
    inputSchema: {
      type: 'object',
      required: ['reason', 'prompt'],
      properties: {
        mode: {
          type: 'string',
          enum: ['timer', 'node_version'],
          description: 'timer(默认) | node_version(监听节点升级)',
        },
        delaySeconds: {
          type: 'number',
          description: 'timer 必填：30~86400 秒',
        },
        nodeId: {
          type: 'string',
          description: 'node_version 目标节点 ID（默认本机）',
        },
        expectedMinVersion: {
          type: 'string',
          description: '期望最低版本（省略则任意升级即唤醒）',
        },
        timeoutSeconds: {
          type: 'number',
          description: 'node_version 超时兜底秒数（默认 900，60~86400）',
        },
        reason: { type: 'string', description: '等待原因' },
        prompt: { type: 'string', description: '唤醒后上下文与检查清单' },
        idempotencyKey: { type: 'string', description: '幂等键' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_self_wakeups',
    description: '列出当前会话自唤醒触发器与剩余预算。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'cancel_self_wakeup',
    description: '取消本会话挂起自唤醒（省略 triggerId 则全部取消）。',
    inputSchema: {
      type: 'object',
      properties: {
        triggerId: { type: 'string', description: '触发器 ID' },
        reason: { type: 'string', description: '取消原因' },
      },
      additionalProperties: false,
    },
  },
] as const

const ALL_TOOLS = [...BASE_TASK_MCP_TOOLS, ...PLAN_MISSION_TOOLS] as const
const TOOL_NAMES: ReadonlySet<SubtaskIpcRequest['tool']> = new Set(ALL_TOOLS.map(tool => tool.name))

/** 判断当前 MCP 进程是否运行在跨项目 Subtask 上下文中。 */
export function isSubtaskContext(env: NodeJS.ProcessEnv): boolean {
  return typeof env.STARHIVE_SUBTASK_PARENT === 'string' && env.STARHIVE_SUBTASK_PARENT.trim().length > 0
}

/** 判断当前 MCP 进程是否运行在 Cron Scout 上下文中。 */
export function isCronScoutContext(env: NodeJS.ProcessEnv): boolean {
  return env.STARHIVE_CRON_SCOUT === '1'
}

/** 判断当前 MCP 进程是否运行在 Mission 阶段子任务上下文中。 */
export function isMissionStageContext(env: NodeJS.ProcessEnv): boolean {
  return typeof env.STARHIVE_MISSION_ID === 'string' && env.STARHIVE_MISSION_ID.trim().length > 0
}

/** 判断当前 MCP 进程是否运行在 Orchestrator 任务上下文中。 */
export function isOrchestratorContext(env: NodeJS.ProcessEnv): boolean {
  return env.STARHIVE_TASK_KIND === 'orchestrator'
}

/**
 * 判断当前 MCP 进程是否运行在支持 `task.setIntent` 热切换的顶层 Task 上下文中：
 * 排除永不可成为顶层 Plan Task 的受限上下文（Subtask / Cron Scout / Mission Stage / Orchestrator）及普通非 Task 会话。
 */
export function isTopLevelTaskContext(env: NodeJS.ProcessEnv): boolean {
  const hasTaskMarker =
    env.STARHIVE_TASK_MODE === '1' ||
    (typeof env.STARHIVE_TASK_INTENT === 'string' && env.STARHIVE_TASK_INTENT.trim().length > 0)
  return (
    hasTaskMarker &&
    !isOrchestratorContext(env) &&
    !isSubtaskContext(env) &&
    !isCronScoutContext(env) &&
    !isMissionStageContext(env)
  )
}

/** 判断给定任务意图是否需要暴露 `PLAN_MISSION_TOOLS`（仅 `explore` 与 `plan`）。 */
export function isPlanToolsVisibleIntent(intent: string | undefined): boolean {
  return intent === 'explore' || intent === 'plan'
}

/** 判断当前 MCP 进程启动期环境变量是否标记为顶层 Plan Task 上下文。 */
export function isPlanTaskContext(env: NodeJS.ProcessEnv): boolean {
  return env.STARHIVE_TASK_INTENT === 'plan' && isTopLevelTaskContext(env)
}

/**
 * 根据会话上下文与实时意图过滤暴露给模型的 MCP 工具列表：
 * - Subtask 与 Cron Scout 隐藏全部工具；
 * - 顶层 Task 仅在 `explore` / `plan` 意图下暴露 5 个 `PLAN_MISSION_TOOLS`，`execute` / `ops` 编码与运维任务条件隐藏以节省 Prompt Token；
 * - 热切意图时经 IPC 推送实时刷新并通过 `notifications/tools/list_changed` 通知客户端。
 */
export function visibleTaskMcpTools(
  env: NodeJS.ProcessEnv,
  currentIntent?: string,
): readonly (typeof ALL_TOOLS)[number][] {
  if (isSubtaskContext(env) || isCronScoutContext(env)) return []
  const effectiveIntent = currentIntent ?? env.STARHIVE_TASK_INTENT
  return isTopLevelTaskContext(env) && isPlanToolsVisibleIntent(effectiveIntent)
    ? ALL_TOOLS
    : BASE_TASK_MCP_TOOLS
}

function isSubtaskIpcTool(name: string): name is SubtaskIpcRequest['tool'] {
  return TOOL_NAMES.has(name as SubtaskIpcRequest['tool'])
}

export function callSubtaskIpc(
  socketPath: string,
  token: string,
  tool: SubtaskIpcRequest['tool'],
  args: Record<string, unknown>,
  timeoutMs = 120_000,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = randomUUID()
    const socket = connect(socketPath)
    let settled = false
    let buffer = ''

    const finish = (err: Error | null, value?: unknown): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (err !== null) reject(err)
      else resolve(value)
    }

    const timer = setTimeout(() => {
      finish(new Error(`starhive-tasks IPC timeout after ${timeoutMs}ms`))
    }, timeoutMs)

    socket.on('error', error => finish(error))
    socket.on('connect', () => {
      const req: SubtaskIpcRequest = { id, token, tool, args }
      socket.write(`${JSON.stringify(req)}\n`)
    })
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8')
      const idx = buffer.indexOf('\n')
      if (idx < 0) return
      const line = buffer.slice(0, idx).trim()
      try {
        const res = JSON.parse(line) as SubtaskIpcResponse
        if (!res.ok) finish(new Error(res.error ?? 'starhive-tasks tool failed'))
        else finish(null, res.result)
      } catch (error) {
        finish(error as Error)
      }
    })
    socket.on('end', () => {
      if (!settled) finish(new Error('starhive-tasks IPC closed unexpectedly'))
    })
  })
}

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

/**
 * 极简无外部依赖的 stdio MCP Server（JSON-RPC 2.0 newline-delimited），
 * 由 broker 的 `task-mcp` 子命令启动，通过受限本机 IPC 转发跨项目 Subtask 与 Plan Mission 工具调用，
 * 并订阅 Broker 意图变更推送以按需发射 `notifications/tools/list_changed`。
 */
export async function runTaskMcpServer(
  env: NodeJS.ProcessEnv = process.env,
  io: {
    stdin?: NodeJS.ReadableStream
    stdout?: { write(chunk: string): unknown }
  } = {},
): Promise<number> {
  const stdin = io.stdin ?? process.stdin
  const stdout = io.stdout ?? process.stdout
  const subtaskContext = isSubtaskContext(env)
  const cronScoutContext = isCronScoutContext(env)
  let currentIntent = env.STARHIVE_TASK_INTENT
  let closed = false

  const writeMessage = (msg: Record<string, unknown>): void => {
    if (closed) return
    stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
  }

  const applyIntentUpdate = (nextIntent: string): void => {
    const prevPlanVisible = isPlanToolsVisibleIntent(currentIntent)
    const nextPlanVisible = isPlanToolsVisibleIntent(nextIntent)
    currentIntent = nextIntent
    if (prevPlanVisible !== nextPlanVisible) {
      writeMessage({ method: 'notifications/tools/list_changed' })
    }
  }

  const intentState: { socket: Socket | null; reconnectTimer: NodeJS.Timeout | null } = {
    socket: null,
    reconnectTimer: null,
  }

  const connectIntentSubscription = (): void => {
    const socketPath = env.STARHIVE_TASK_IPC
    const token = env.STARHIVE_TASK_TOKEN
    if (
      closed ||
      subtaskContext ||
      cronScoutContext ||
      !isTopLevelTaskContext(env) ||
      socketPath === undefined ||
      socketPath.length === 0 ||
      token === undefined ||
      token.length === 0
    ) {
      return
    }
    const sock = connect(socketPath)
    sock.unref?.()
    intentState.socket = sock
    let buf = ''
    const scheduleReconnect = (): void => {
      if (intentState.socket === sock) intentState.socket = null
      if (closed || intentState.reconnectTimer !== null) return
      intentState.reconnectTimer = setTimeout(() => {
        intentState.reconnectTimer = null
        connectIntentSubscription()
      }, INTENT_RECONNECT_DELAY_MS)
      intentState.reconnectTimer.unref?.()
    }
    sock.on('connect', () => {
      if (closed) {
        sock.destroy()
        return
      }
      sock.write(`${JSON.stringify({ op: 'subscribe_intent', token })}\n`)
    })
    sock.on('data', chunk => {
      buf += chunk.toString('utf8')
      let idx = buf.indexOf('\n')
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        idx = buf.indexOf('\n')
        if (line.length === 0) continue
        try {
          const msg = JSON.parse(line) as { type?: unknown; taskIntent?: unknown }
          if (msg.type === 'intent_changed' && typeof msg.taskIntent === 'string') {
            applyIntentUpdate(msg.taskIntent)
          }
        } catch {
          // 忽略非 JSON 推送行
        }
      }
    })
    sock.on('error', () => {
      if (!sock.destroyed) sock.destroy()
    })
    sock.on('close', scheduleReconnect)
  }

  connectIntentSubscription()

  const rl = createInterface({ input: stdin, crlfDelay: Infinity })

  const handleMessage = async (req: JsonRpcRequest): Promise<void> => {
    const method = req.method
    if (method === undefined) return
    if (req.id === undefined) {
      // JSON-RPC notification（如 notifications/initialized），无需回复。
      return
    }

    if (method === 'initialize') {
      writeMessage({
        id: req.id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'starhive-tasks', version: '1.0.0' },
        },
      })
      return
    }

    if (method === 'ping') {
      writeMessage({ id: req.id, result: {} })
      return
    }

    if (method === 'tools/list') {
      writeMessage({ id: req.id, result: { tools: visibleTaskMcpTools(env, currentIntent) } })
      return
    }

    if (method === 'tools/call') {
      if (subtaskContext || cronScoutContext) {
        writeMessage({
          id: req.id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: subtaskContext
                  ? '当前会话为跨项目 Subtask（STARHIVE_SUBTASK_PARENT 已设置），禁止调用 starhive-tasks 工具'
                  : '当前会话为 Cron Scout（STARHIVE_CRON_SCOUT=1），禁止调用 starhive-tasks 工具',
              },
            ],
          },
        })
        return
      }
      const socketPath = env.STARHIVE_TASK_IPC
      const token = env.STARHIVE_TASK_TOKEN
      if (socketPath === undefined || socketPath.length === 0 || token === undefined || token.length === 0) {
        writeMessage({
          id: req.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: '当前会话未配置 STARHIVE_TASK_IPC / STARHIVE_TASK_TOKEN' }],
          },
        })
        return
      }
      const name = typeof req.params?.name === 'string' ? req.params.name : ''
      const args =
        typeof req.params?.arguments === 'object' && req.params.arguments !== null
          ? (req.params.arguments as Record<string, unknown>)
          : {}
      if (!isSubtaskIpcTool(name)) {
        writeMessage({
          id: req.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `unknown tool: ${name}` }],
          },
        })
        return
      }
      if (PLAN_TOOL_NAMES.has(name) && !isTopLevelTaskContext(env)) {
        writeMessage({
          id: req.id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: `工具 ${name} 仅对顶层 Task（非 Subtask / Cron Scout / Mission Stage / Orchestrator）开放`,
              },
            ],
          },
        })
        return
      }
      try {
        const result = await callSubtaskIpc(socketPath, token, name, args)
        writeMessage({
          id: req.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          },
        })
      } catch (error) {
        writeMessage({
          id: req.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
          },
        })
      }
      return
    }

    writeMessage({
      id: req.id,
      error: { code: -32601, message: `Method not found: ${method}` },
    })
  }

  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim()
      if (line.length === 0) continue
      try {
        const parsed = JSON.parse(line) as JsonRpcRequest
        await handleMessage(parsed)
      } catch {
        // 忽略非 JSON 行
      }
    }
  } finally {
    closed = true
    if (intentState.reconnectTimer !== null) {
      clearTimeout(intentState.reconnectTimer)
      intentState.reconnectTimer = null
    }
    if (intentState.socket !== null) {
      intentState.socket.destroy()
      intentState.socket = null
    }
  }
  return 0
}
