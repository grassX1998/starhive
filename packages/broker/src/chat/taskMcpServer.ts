import { randomUUID } from 'node:crypto'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'

import { ENGINE_NAMES } from '@starhive/protocol'

import type { SubtaskIpcRequest, SubtaskIpcResponse } from './subtaskIpc.js'

const PROTOCOL_VERSION = '2024-11-05'

const TOOLS = [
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

const PLAN_MISSION_TOOLS = [
  {
    name: 'propose_mission',
    description:
      '为当前 Plan Task 提议多阶段 Mission（仅当任务当前意图为 plan 时可调用；存在有效用户授权令牌时原子创建并启动，否则强制 phase=planning 等待用户审阅启动）。',
    inputSchema: {
      type: 'object',
      required: ['goal', 'stages'],
      properties: {
        goal: { type: 'string', description: '长程编排总体目标' },
        title: { type: 'string', description: '短标题（默认取 goal 前 80 字）' },
        projectPath: { type: 'string', description: '主项目路径（默认当前项目）' },
        stages: {
          type: 'array',
          description: 'DAG 阶段数组（1..32 项，支持串行与并行扇出/扇入）',
          items: {
            type: 'object',
            required: ['id', 'title', 'prompt', 'projectPath'],
            properties: {
              id: { type: 'string' },
              kind: {
                type: 'string',
                enum: ['execute', 'verify'],
                description: '阶段类型：execute（默认实施阶段）或 verify（终态只读验收阶段）',
              },
              title: { type: 'string' },
              description: { type: 'string', description: '简洁的一句话阶段目标说明（≤300字）' },
              prompt: { type: 'string' },
              projectPath: { type: 'string' },
              dependsOn: { type: 'array', items: { type: 'string' } },
              advanceOn: { type: 'string', enum: ['pr_merged', 'completed'] },
              deliveryOverride: { type: 'object' },
              baseRef: { type: 'string' },
              branch: { type: 'string' },
              engine: { type: 'string' },
              model: { type: 'string' },
              workspaceMode: { type: 'string', enum: ['auto', 'worktree', 'inplace', 'copy'] },
              deviceId: { type: 'string' },
            },
          },
        },
        deliveryOverride: { type: 'object', description: 'Mission 级默认 PR 交付策略覆盖' },
        verificationPolicy: {
          type: 'object',
          description:
            '可选：自动测试验收策略 {mode?: "auto"|"skip", skipReason?: string, depth?: "auto"|"standard"|"e2e", onFail?: "pause"|"auto_fix", maxFixRounds?: number}（mode="skip" 时必须提供非空 skipReason，且跳过验收的 Mission 禁止短宽限期自动归档）',
          properties: {
            mode: { type: 'string', enum: ['auto', 'skip'] },
            skipReason: { type: 'string' },
            depth: { type: 'string', enum: ['auto', 'standard', 'e2e'] },
            onFail: { type: 'string', enum: ['pause', 'auto_fix'] },
            maxFixRounds: { type: 'number' },
          },
          additionalProperties: false,
        },
        maxStageFailures: { type: 'number', description: '单阶段连续失败熔断阈值（1-2，默认 2）' },
        budget: { type: 'object', description: '预算护栏 {maxChildTasks<=12, maxAutoTurns<=10, autoAdvanceEnabled?, expiresAt?}' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_managed_mission',
    description: '查询当前 Plan Task 绑定的 Mission 账本、阶段进度与关联触发器（仅当任务当前意图为 plan 时可调用）。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'update_mission_stages',
    description:
      '动态修订当前 Plan Task 绑定的 Mission 阶段拓扑（仅当任务当前意图为 plan 时可调用；仅允许在 planning / paused 态修改 pending / failed 阶段或增删未执行阶段，严禁篡改已运行/已合并阶段）。',
    inputSchema: {
      type: 'object',
      required: ['stages'],
      properties: {
        missionChatId: { type: 'string', description: '可选：目标 Mission ID（默认取当前绑定 Mission，不匹配将越权拒绝）' },
        reason: { type: 'string', description: '本次改图原因说明' },
        stages: {
          type: 'array',
          description: '完整目标 DAG 阶段数组（1..32 项；所有非 pending/failed 阶段必须原样保留）',
          items: {
            type: 'object',
            required: ['id', 'title', 'prompt', 'projectPath'],
            properties: {
              id: { type: 'string' },
              kind: { type: 'string', enum: ['execute', 'verify'] },
              title: { type: 'string' },
              description: { type: 'string' },
              prompt: { type: 'string' },
              projectPath: { type: 'string' },
              dependsOn: { type: 'array', items: { type: 'string' } },
              advanceOn: { type: 'string', enum: ['pr_merged', 'completed'] },
              deliveryOverride: { type: 'object' },
              baseRef: { type: 'string' },
              branch: { type: 'string' },
              engine: { type: 'string' },
              model: { type: 'string' },
              workspaceMode: { type: 'string', enum: ['auto', 'worktree', 'inplace', 'copy'] },
              deviceId: { type: 'string' },
            },
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'control_mission',
    description:
      '对当前 Plan Task 绑定的 Mission 执行受控监护操作（仅当任务当前意图为 plan 时可调用；支持 pause / resume[仅 paused 态] / skip_stage[仅 paused 态] / rerun_verify[原子跳过未完成 verify-fix-* 并重跑验收] / escalate[向 HostAgent 上报需人工决策]；严禁 start 或 cancel）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        missionChatId: { type: 'string', description: '可选：目标 Mission ID（默认取当前绑定 Mission，不匹配将越权拒绝）' },
        action: {
          type: 'string',
          enum: ['pause', 'resume', 'skip_stage', 'rerun_verify', 'escalate'],
          description: '受控控制动作',
        },
        reason: { type: 'string', description: '暂停/跳过/上报人工决策的原因说明（escalate 必填）' },
        stageId: { type: 'string', description: 'skip_stage 必填；resume / escalate 可选指定阶段 ID' },
        retryFailedStages: {
          type: 'boolean',
          description: 'resume 时是否重置并重试失败阶段（默认 true）',
        },
        recommendation: {
          type: 'string',
          description: 'escalate 时附带的建议方案（如建议跳过/取消/修改高危路径）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'request_workspace_promotion',
    description:
      '向用户发送工作区晋升确认卡（仅当任务当前意图为 explore 或 plan 时可调用；申请 inplace → worktree/copy/inplace-write；仅弹确认卡，不经用户确认绝不创建分支或解除只读）。',
    inputSchema: {
      type: 'object',
      required: ['reason'],
      properties: {
        targetMode: {
          type: 'string',
          enum: ['worktree', 'copy', 'inplace-write'],
          description: '目标工作区模式（缺省按项目 VCS 与副本阈值自动推导）',
        },
        reason: { type: 'string', description: '向用户说明为何需要晋升为可写隔离工作区' },
        baseRef: { type: 'string', description: '建议的基准分支' },
        branch: { type: 'string', description: '建议的新分支名' },
        suggestedMessage: { type: 'string', description: '晋升后建议立即执行的交接说明' },
      },
      additionalProperties: false,
    },
  },
] as const

const ALL_TOOLS = [...TOOLS, ...PLAN_MISSION_TOOLS] as const
const PLAN_TOOL_NAMES: ReadonlySet<string> = new Set(PLAN_MISSION_TOOLS.map(tool => tool.name))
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
 * 判断当前 MCP 进程是否运行在支持 `task.setIntent` 热切换为 `plan` 的顶层 Task 上下文中：
 * - 排除永不可成为顶层 Plan Task 的受限上下文（Subtask / Cron Scout / Mission Stage / Orchestrator）及普通非 Task 会话；
 * - 对所有顶层 Task（`explore` / `plan` / `execute` / `ops`）启动时即开放 `PLAN_MISSION_TOOLS`，
 *   避免 `explore → plan` 热切换后因静态环境变量或第三方引擎缓存 `tools/list` 丢失 Plan 工具集；
 *   实时 `taskIntent === 'plan'` 鉴权统一交由 Broker IPC 侧基于最新 `ChatMeta` 强制执行。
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

/** 判断当前 MCP 进程启动期环境变量是否标记为顶层 Plan Task 上下文。 */
export function isPlanTaskContext(env: NodeJS.ProcessEnv): boolean {
  return env.STARHIVE_TASK_INTENT === 'plan' && isTopLevelTaskContext(env)
}

/** 根据会话上下文过滤暴露给模型的 MCP 工具列表：Subtask 与 Cron Scout 隐藏全部工具；支持热切换的顶层 Task 暴露 Plan 工具集（实时意图鉴权由 Broker 执行）。 */
export function visibleTaskMcpTools(env: NodeJS.ProcessEnv): readonly (typeof ALL_TOOLS)[number][] {
  if (isSubtaskContext(env) || isCronScoutContext(env)) return []
  return isTopLevelTaskContext(env) ? ALL_TOOLS : TOOLS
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
      if (PLAN_TOOL_NAMES.has(name) && !isTopLevelTaskContext(env)) {
        writeResponse({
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
