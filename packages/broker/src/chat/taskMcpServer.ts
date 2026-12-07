import { randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'

import type { SubtaskIpcRequest, SubtaskIpcResponse } from './subtaskIpc.js'

const PROTOCOL_VERSION = '2024-11-05'

const TOOLS = [
  {
    name: 'list_projects',
    description: '列出当前 Starhive 集群中全部已托管项目（含 nodeId、hostname、online 与路径），用于定位跨项目 Subtask 的目标项目。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'create_subtask',
    description:
      '在指定目标项目创建严格只读的跨项目 Subtask（独立 Git worktree 与分支）并启动执行。同一 idempotencyKey 保证幂等不重复创建。',
    inputSchema: {
      type: 'object',
      required: ['projectPath', 'title', 'prompt'],
      properties: {
        nodeId: { type: 'string', description: '目标节点 ID（省略时默认当前本机节点）' },
        projectPath: { type: 'string', description: '目标项目根目录绝对路径' },
        title: { type: 'string', description: '子任务简短标题' },
        goal: { type: 'string', description: '子任务委派目标摘要（省略时沿用 title）' },
        prompt: {
          type: 'string',
          description: '发送给目标项目 Agent 的自包含任务说明（背景、契约边界、验证要求、完成标准）',
        },
        baseRef: { type: 'string', description: '可选：目标仓库基准分支（省略自动探测主分支）' },
        branch: { type: 'string', description: '可选：目标分支名' },
        engine: {
          type: 'string',
          enum: ['agy', 'claude', 'codex', 'opencode'],
          description: '可选：执行引擎（默认继承父任务引擎）',
        },
        relation: {
          type: 'string',
          enum: ['subtask', 'blocks'],
          description: '关联类型（默认 subtask）',
        },
        idempotencyKey: { type: 'string', description: '可选：幂等键，避免重试创建重复 worktree' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_subtasks',
    description: '查看当前父 Task 下属全部跨项目 Subtask 的实时运行状态、分支、PR、CI 与合并状态。',
    inputSchema: {
      type: 'object',
      properties: {
        includeArchived: {
          type: 'boolean',
          description: '可选：是否包含已归档的 Subtask（默认 true；传 false 仅看未归档子任务）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_subtask_detail',
    description: '按需获取指定 Subtask 的精简详情（最新助手结论、Plan 进度、变更文件与失败检查），避免上下文膨胀。',
    inputSchema: {
      type: 'object',
      properties: {
        linkId: { type: 'string', description: 'Subtask 关联 ID（linkId 与 chatId 至少填一个）' },
        chatId: { type: 'string', description: 'Subtask 对话 ID' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'send_to_subtask',
    description:
      '向归属于当前父任务的严格只读 Subtask 转发纠偏或补充指令。支持在子任务运行中（running）直接投递，不再因生成中而拒绝。',
    inputSchema: {
      type: 'object',
      required: ['instruction'],
      properties: {
        linkId: { type: 'string', description: 'Subtask 关联 ID（linkId 与 chatId 至少填一个）' },
        chatId: { type: 'string', description: 'Subtask 对话 ID' },
        instruction: { type: 'string', description: '转发给 Subtask 的具体调整或补充说明' },
        delivery: {
          type: 'string',
          enum: ['queue', 'steer', 'interrupt'],
          description:
            '可选：子任务运行中时的投递方式。queue=排队等当前轮完成后执行（默认，全引擎支持）；steer=当前轮中原地插话纠偏（不支持 steer 的引擎自动回退为 queue）；interrupt=立即打断当前轮并执行新指令。空闲时直接发送。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'stop_subtask',
    description: '停止/中断归属于当前父任务且正在运行的跨项目 Subtask（若已空闲或已归档则幂等返回）。',
    inputSchema: {
      type: 'object',
      properties: {
        linkId: { type: 'string', description: 'Subtask 关联 ID（linkId 与 chatId 至少填一个）' },
        chatId: { type: 'string', description: 'Subtask 对话 ID' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'archive_subtask',
    description:
      '归档并回收归属于当前父任务的跨项目 Subtask（关闭会话、清理关联终端与隔离 Worktree/分支）。默认 force=false 会校验合并门禁且拒绝归档运行中的子任务；传 force=true 可直接停止运行中的子任务并强制放弃未合并改动完成归档。',
    inputSchema: {
      type: 'object',
      properties: {
        linkId: { type: 'string', description: 'Subtask 关联 ID（linkId 与 chatId 至少填一个）' },
        chatId: { type: 'string', description: 'Subtask 对话 ID' },
        force: {
          type: 'boolean',
          description:
            '可选：默认 false（走安全合并门禁）；传 true 将停止运行中的子任务并强制删除未合并 Worktree 与分支（不可恢复）。',
        },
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

/** 根据会话上下文过滤暴露给模型的 MCP 工具列表：Subtask 隐藏全部跨项目编排工具。 */
export function visibleTaskMcpTools(env: NodeJS.ProcessEnv): readonly (typeof TOOLS)[number][] {
  return isSubtaskContext(env) ? [] : TOOLS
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
      if (subtaskContext) {
        writeResponse({
          id: req.id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: '当前会话为跨项目 Subtask（STARHIVE_SUBTASK_PARENT 已设置），禁止调用 starhive-tasks 工具',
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
