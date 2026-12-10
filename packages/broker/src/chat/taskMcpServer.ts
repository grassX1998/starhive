import { randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'

import type { SubtaskIpcRequest, SubtaskIpcResponse } from './subtaskIpc.js'

const PROTOCOL_VERSION = '2024-11-05'

const TOOLS = [
  {
    name: 'list_projects',
    description: '列出集群已托管项目（nodeId/hostname/online/path）。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'create_subtask',
    description: '在目标项目创建并启动只读跨项目 Subtask（独立 worktree/分支）；同 idempotencyKey 幂等。',
    inputSchema: {
      type: 'object',
      required: ['projectPath', 'title', 'prompt'],
      properties: {
        nodeId: { type: 'string', description: '目标节点 ID（默认本机）' },
        projectPath: { type: 'string', description: '目标项目根目录绝对路径' },
        title: { type: 'string', description: '简短标题' },
        goal: { type: 'string', description: '目标摘要（默认同 title）' },
        prompt: { type: 'string', description: '自包含任务说明（背景、范围、契约、验证与完成标准）' },
        baseRef: { type: 'string', description: '基准分支（默认自动探测主分支）' },
        branch: { type: 'string', description: '目标分支名' },
        engine: {
          type: 'string',
          enum: ['agy', 'claude', 'codex', 'opencode'],
          description: '执行引擎（默认继承父任务）',
        },
        relation: {
          type: 'string',
          enum: ['subtask', 'blocks'],
          description: '关联类型（默认 subtask）',
        },
        idempotencyKey: { type: 'string', description: '幂等键' },
        autoNotifyParent: {
          type: 'boolean',
          description: '是否自动挂载生命周期事件唤醒父任务（默认 true：终态 pr_merged/archived + 异常态 delivery_paused/ci_failed/error/decision_needed）',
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
          description: '可选：自定义要监听的 Subtask 生命周期事件集合（覆盖默认双槽位事件集）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_subtasks',
    description: '查看当前父任务下属 Subtask 的运行态、分支、PR、CI 与合并状态。',
    inputSchema: {
      type: 'object',
      properties: {
        includeArchived: { type: 'boolean', description: '是否含已归档（默认 true）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_subtask_detail',
    description: '获取指定 Subtask 的精简详情（最新结论、Plan、变更文件与失败检查）。',
    inputSchema: {
      type: 'object',
      properties: {
        linkId: { type: 'string', description: '关联 ID（与 chatId 任选其一）' },
        chatId: { type: 'string', description: '对话 ID' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'send_to_subtask',
    description: '向指定 Subtask 转发纠偏或补充指令（支持运行中投递）。',
    inputSchema: {
      type: 'object',
      required: ['instruction'],
      properties: {
        linkId: { type: 'string', description: '关联 ID（与 chatId 任选其一）' },
        chatId: { type: 'string', description: '对话 ID' },
        instruction: { type: 'string', description: '纠偏或补充指令' },
        delivery: {
          type: 'string',
          enum: ['queue', 'steer', 'interrupt'],
          description: '运行中投递方式：queue(默认排队)|steer(插话，不支持则退化为 queue)|interrupt(打断)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'stop_subtask',
    description: '中断运行中的指定 Subtask（空闲或已归档时幂等返回）。',
    inputSchema: {
      type: 'object',
      properties: {
        linkId: { type: 'string', description: '关联 ID（与 chatId 任选其一）' },
        chatId: { type: 'string', description: '对话 ID' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'archive_subtask',
    description: '归档指定 Subtask 并清理其会话与 Worktree/分支。',
    inputSchema: {
      type: 'object',
      properties: {
        linkId: { type: 'string', description: '关联 ID（与 chatId 任选其一）' },
        chatId: { type: 'string', description: '对话 ID' },
        force: {
          type: 'boolean',
          description: '默认 false（校验合并门禁且拒绝归档运行中）；true 强制停止并删除未合并改动',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'schedule_self_wakeup',
    description:
      '为当前会话注册受控的异步自唤醒触发器（仅允许唤醒自身，单会话并发上限 2、累计上限 6 次）；用于释放会话等待发版/节点更新/延迟复验，替代 shell sleep 轮询。',
    inputSchema: {
      type: 'object',
      required: ['reason', 'prompt'],
      properties: {
        mode: {
          type: 'string',
          enum: ['timer', 'node_version'],
          description: '触发模式：timer（默认，按秒延迟自唤醒）| node_version（监听节点 Broker 版本升级后自动唤醒，支持超时兜底）',
        },
        delaySeconds: {
          type: 'number',
          description: 'timer 模式必填：延迟秒数（30 ~ 86400，最长 24 小时）',
        },
        nodeId: {
          type: 'string',
          description: 'node_version 模式可选：目标节点 ID（省略表示本机）',
        },
        expectedMinVersion: {
          type: 'string',
          description: 'node_version 模式可选：期望最低版本号（省略表示版本发生任意变化即唤醒）',
        },
        timeoutSeconds: {
          type: 'number',
          description: 'node_version 模式可选：超时兜底秒数（默认 900，范围 60 ~ 86400）',
        },
        reason: { type: 'string', description: '等待原因简述' },
        prompt: { type: 'string', description: '唤醒后交给自己的上下文与生产验证检查清单' },
        idempotencyKey: { type: 'string', description: '可选幂等键（同键挂起中时复用）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_self_wakeups',
    description: '列出当前会话挂起及最近的自唤醒触发器与剩余唤醒预算。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'cancel_self_wakeup',
    description: '取消当前会话挂起的自唤醒触发器（按 triggerId 精准取消，省略则取消当前会话全部挂起自唤醒）。',
    inputSchema: {
      type: 'object',
      properties: {
        triggerId: { type: 'string', description: '可选：要取消的自唤醒 triggerId' },
        reason: { type: 'string', description: '可选取消原因' },
      },
      additionalProperties: false,
    },
  },
] as const

const TOOL_NAMES: ReadonlySet<SubtaskIpcRequest['tool']> = new Set(TOOLS.map(tool => tool.name))

/** 判断当前 MCP 进程是否运行在跨项目 Subtask 上下文中。 */
export function isSubtaskContext(env: NodeJS.ProcessEnv): boolean {
  return typeof env.STARHIVE_SUBTASK_PARENT === 'string' && env.STARHIVE_SUBTASK_PARENT.trim().length > 0
}

/** 判断当前 MCP 进程是否运行在 Cron Scout 上下文中。 */
export function isCronScoutContext(env: NodeJS.ProcessEnv): boolean {
  return env.STARHIVE_CRON_SCOUT === '1'
}

/** 根据会话上下文过滤暴露给模型的 MCP 工具列表：Subtask 与 Cron Scout 隐藏全部跨项目编排工具。 */
export function visibleTaskMcpTools(env: NodeJS.ProcessEnv): readonly (typeof TOOLS)[number][] {
  return isSubtaskContext(env) || isCronScoutContext(env) ? [] : TOOLS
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
 * 由 broker 的 `task-mcp` 子命令启动，通过受限本机 IPC 转发跨项目 Subtask 工具调用。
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
  const visibleTools = visibleTaskMcpTools(env)

  const writeResponse = (msg: Record<string, unknown>): void => {
    stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
  }

  const rl = createInterface({ input: stdin, crlfDelay: Infinity })

  const handleMessage = async (req: JsonRpcRequest): Promise<void> => {
    const method = req.method
    if (method === undefined) return
    if (req.id === undefined) {
      // JSON-RPC notification（如 notifications/initialized），无需回复。
      return
    }

    if (method === 'initialize') {
      writeResponse({
        id: req.id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'starhive-tasks', version: '1.0.0' },
        },
      })
      return
    }

    if (method === 'ping') {
      writeResponse({ id: req.id, result: {} })
      return
    }

    if (method === 'tools/list') {
      writeResponse({ id: req.id, result: { tools: visibleTools } })
      return
    }

    if (method === 'tools/call') {
      if (subtaskContext || cronScoutContext) {
        writeResponse({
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
        writeResponse({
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
        writeResponse({
          id: req.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `unknown tool: ${name}` }],
          },
        })
        return
      }
      try {
        const result = await callSubtaskIpc(socketPath, token, name, args)
        writeResponse({
          id: req.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          },
        })
      } catch (error) {
        writeResponse({
          id: req.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
          },
        })
      }
      return
    }

    writeResponse({
      id: req.id,
      error: { code: -32601, message: `Method not found: ${method}` },
    })
  }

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
  return 0
}
