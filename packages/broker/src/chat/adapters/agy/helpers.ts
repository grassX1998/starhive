import { mkdir, readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  CHAT_ATTACHMENT_DIR,
  metaString,
  parseFrontmatter,
  type ChatCatalogMcp,
  type ChatCatalogSkill,
  type ChatMention,
  type ChatMode,
  type ChatQuestion,
  type ChatToolDetail,
  type ChatToolStatus,
} from '@starhive/protocol'

import { AGY_FORCE_FILE_STORAGE_ENV } from '../../../shared/agyAuth.js'
import type { AcpMcpServer, SendPayload } from '../../contracts.js'
import { isRecord, stringField } from '../shared/parse.js'
import {
  formatPrompt,
  readImageBlocks,
  resolveTaskDeliveryBrief,
  resolveTaskInplaceBranchWarning,
  resolveTaskNonGitWorkspaceNote,
  resolveTaskProjectMemoryBrief,
} from '../shared/prompt.js'
export { parseAgyTranscriptEntries, readAgyChildHistory } from './childHistory.js'

export const AGY_ARGS = ['acp']
export const CLIENT_INFO = { name: 'starhive', version: '0.1.0' } as const
export const PROTOCOL_VERSION = 1
export const REQUEST_TIMEOUT_MS = 30_000
/** `session/new` / `session/resume` 涉及上游鉴权、模型目录拉取与 MCP 启动，给予更宽裕超时。 */
export const SESSION_INIT_TIMEOUT_MS = 90_000
export const INTERRUPT_TIMEOUT_MS = 10_000
/** 分级中断第二阶段硬超时（毫秒）：避免多子代理慢清理略超 10s 即强杀整个 agy acp 进程。 */
export const INTERRUPT_HARD_TIMEOUT_MS = 20_000
export const CLOSE_GRACE_MS = 2_000
export const SIGTERM_GRACE_MS = 1_000
export const STDERR_TAIL_CHARS = 4_096
export const SUMMARY_LIMIT = 200
export const OUTPUT_LIMIT = 256 * 1024
export const DIFF_LINE_LIMIT = 2_000
export const DIFF_CONTEXT_LINES = 3
export const MAX_DIFF_PATCH_CHARS = 8_192

/** 已公布的原生模式（A6）；`auto` 需要 OS 终端沙箱，不公布。 */
export const AGY_NATIVE_MODES = ['default', 'accept-edits', 'plan'] as const
/**
 * 公开的模式集合：原生三项 + 适配层 `bypassPermissions`（引擎无此模式，不发
 * `session/set_mode`，由本适配器对 `session/request_permission` 直接回 allow，
 * 等价 CLI `--dangerously-skip-permissions`）。
 */
export const AGY_MODES = [...AGY_NATIVE_MODES, 'bypassPermissions'] as const
/** A6+：公布的能力（完整覆盖 ACP 命令、Skills、Mentions、问题卡、队列/插话与中断、思考时长、计划清单、压缩、MCP 状态、子代理历史与导出）。 */
export const AGY_FEATURES = [
  'usage',
  'toolOutput',
  'reasoningEnd',
  'interrupt',
  'setModel',
  'steer',
  'queue',
  'queueCancel',
  'commands',
  'question',
  'todo',
  'skills',
  'mentions',
  'compact',
  'mcpStatus',
  'subagents',
  'childHistory',
  'stopTask',
  'export',
] as const
export const QUEUE_PREVIEW_LIMIT = 500
/** 首个非空白字符 `/` 前插入的零宽空格：agy 不再把它当作命令展开（实测）。 */
export const AGY_SLASH_ESCAPE = '\u200b'

export interface PendingPermission {
  id: string | number
  allowOptionId: string | undefined
  rejectOptionId: string | undefined
}

export interface AgyPendingQuestion {
  toolCallId: string
  questions: ChatQuestion[]
}

export interface ToolState {
  name: string
  kind: string
  title: string
  rawInput: Record<string, unknown>
  path: string | undefined
  /** 工具首次出现时间（用于计算 durationMs）。 */
  startedAt: number
  /** 若为子代理工具，指向父 `invoke_subagent` 的工具 ID。 */
  parentId?: string
  /** 若为子代理工具，指向其子会话 ID。 */
  childConvId?: string
  /** `send_message` 工具是否已记录过唤醒子代理的基线（避免后续更新重复触发）。 */
  sentMessageToChild?: boolean
  /** 已上报的状态（同状态的重复 update 不再发 tool_call）。 */
  reported: ChatToolStatus | undefined
}

export interface ActiveTurn {
  turnId: string
  text: string
  /** 当前轮发给 `session/prompt` 的原始载荷块（冷启动零输出失败时原样重发，绝不用续跑词）。 */
  promptBlocks: unknown[]
  /** 本轮是否已出现任何工具调用（用于界定零副作用启动阶段）。 */
  hasToolActivity: boolean
  /** 本轮是否已向上游/用户输出过实质助手消息（用于界定零副作用启动阶段）。 */
  hasEmittedAssistantMessage?: boolean
  /** 当前负责本轮收尾的最新 session/prompt 世代号；每次 steer 或自动续跑接管递增。 */
  promptGen: number
  /** 本轮已触发的自动重试/续跑次数。 */
  autoRetryCount: number
  /** 是否为 agy 后台 Reactive Wakeup 触发的合成 Turn（无对应 session/prompt 请求）。 */
  syntheticWakeup?: boolean
  /** 自动续跑退避等待中的取消控制器；interrupt / steer / close 时立即中止。 */
  retryAbort?: AbortController
  /** steer 写入窗口内，旧世代若抢先结算则暂存结果，写入失败回退时补发收尾。 */
  steerWindow?: {
    prevGen: number
    outcome?: { result: unknown; error: Error | undefined }
  }
}

export interface DiffSummary {
  path: string
  added: number
  removed: number
  patch: string
}

export interface ToolPresentation {
  summary: string
  kind?: string
  detail?: ChatToolDetail
}

export function isAgyMode(mode: string): mode is ChatMode {
  return (AGY_MODES as readonly string[]).includes(mode)
}

/** 是否为 agy 引擎原生模式（可经 `session/set_mode` 下发；bypassPermissions 不是）。 */
export function isAgyNativeMode(mode: string): mode is ChatMode {
  return (AGY_NATIVE_MODES as readonly string[]).includes(mode)
}

export function modeOf(result: unknown): string | undefined {
  if (!isRecord(result) || !isRecord(result.modes)) return undefined
  return typeof result.modes.currentModeId === 'string' ? result.modes.currentModeId : undefined
}

export function supportsSystemPromptAppend(init: unknown): boolean {
  if (!isRecord(init) || !isRecord(init.agentCapabilities)) return false
  const meta = init.agentCapabilities._meta
  if (!isRecord(meta) || !isRecord(meta.antigravity)) return false
  const systemPrompt = meta.antigravity.systemPrompt
  return isRecord(systemPrompt) && systemPrompt.append === true
}

/**
 * 普通 prompt 的首个非空白字符为 `/` 时，在它前面插入 U+200B：agy 会忽略前导空白后展开命令
 * （`/plan`、`/compact`…绕过类型化 op，V5/A5），零宽空格让它按纯文本送达。
 */
export function escapeLeadingSlash(text: string): string {
  return text.replace(/^(\s*)\//, `$1${AGY_SLASH_ESCAPE}/`)
}

/** 格式化 @提及（文件路径与可选行范围）为清晰上下文引用。 */
export function formatAgyMentions(mentions: readonly ChatMention[] | undefined): string {
  if (mentions === undefined || mentions.length === 0) return ''
  const lines = mentions.map(item => {
    const range =
      item.startLine !== undefined
        ? `:${item.startLine}${item.endLine !== undefined ? `-${item.endLine}` : ''}`
        : ''
    return `- @${item.path}${range}`
  })
  return `引用的文件上下文：\n${lines.join('\n')}`
}

/** 组装发给 ACP `session/prompt` 的正文：显式命令保留前导 `/`，普通 prompt 转义前导 `/`。 */
export function buildAgySendText(payload: SendPayload): string {
  const nonImageAttachments = (payload.attachments ?? []).filter(item => item.kind !== 'image')
  const mentionBlock = formatAgyMentions(payload.mentions)
  if (payload.command !== undefined) {
    const rawName = payload.command.name.replace(/^\/+/, '')
    const args = payload.command.args?.trim()
    const commandLine = `/${rawName}${args !== undefined && args.length > 0 ? ` ${args}` : ''}`
    const withAttachments = formatPrompt(commandLine, nonImageAttachments, 'agy')
    return mentionBlock.length > 0 ? `${withAttachments}\n\n${mentionBlock}` : withAttachments
  }
  const withAttachments = formatPrompt(payload.text, nonImageAttachments, 'agy')
  const combined =
    mentionBlock.length > 0
      ? withAttachments.length > 0
        ? `${withAttachments}\n\n${mentionBlock}`
        : mentionBlock
      : withAttachments
  return escapeLeadingSlash(combined)
}

/** 从隔离配置目录 `<configDir>/.agents/skills/<name>/SKILL.md` 扫描已下发的 Skills。 */
export async function scanAgyDirectorySkills(configDir: string): Promise<ChatCatalogSkill[]> {
  if (configDir.length === 0) return []
  const skillsDir = join(configDir, '.agents', 'skills')
  let entries
  try {
    entries = await readdir(skillsDir, { withFileTypes: true })
  } catch {
    return []
  }
  const skills: ChatCatalogSkill[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    try {
      const content = await readFile(join(skillsDir, entry.name, 'SKILL.md'), 'utf8')
      const { meta } = parseFrontmatter(content)
      const parsedName = metaString(meta, 'name')?.trim()
      const parsedDesc = metaString(meta, 'description')?.trim()
      const name = parsedName !== undefined && parsedName.length > 0 ? parsedName : entry.name
      const description =
        parsedDesc !== undefined && parsedDesc.length > 0 ? parsedDesc : undefined
      skills.push({
        name: name.slice(0, 128),
        ...(description !== undefined ? { description: description.slice(0, 2000) } : {}),
        source: 'global',
      })
      if (skills.length >= 256) break
    } catch {
      // 跳过无 SKILL.md 的目录
    }
  }
  return skills
}

/** 将会话注入的 ACP MCP 配置转为 catalog.mcp 状态列表。 */
export function buildAgyMcpCatalog(servers: readonly AcpMcpServer[] | undefined): ChatCatalogMcp[] {
  if (servers === undefined || servers.length === 0) return []
  return servers.slice(0, 256).map(server => ({
    name: server.name.slice(0, 128),
    state: 'connected' as const,
  }))
}

/** 从 invoke_subagent 的工具输出中提取子会话 conversationId（用作 childRef）。 */
export function extractAgySubagentRef(rawOutput: unknown, outputText: string | undefined): string | undefined {
  if (isRecord(rawOutput)) {
    const direct =
      stringField(rawOutput.conversationId) ??
      stringField(rawOutput.conversation_id) ??
      stringField(rawOutput.sessionId)
    if (direct !== undefined && /^[A-Za-z0-9_-]{8,128}$/.test(direct)) return direct
  }
  if (outputText !== undefined && outputText.length > 0) {
    const match =
      /(?:conversationId|conversation_id|conversation:\/\/)["']?\s*[:=]?\s*["']?([0-9a-f-]{16,64}|[A-Za-z0-9_-]{12,64})/i.exec(
        outputText,
      )
    if (match?.[1] !== undefined) return match[1]
  }
  return undefined
}

export function composeAgyInstructions(
  base: string | undefined,
  planDir: string | undefined,
  taskEnv?: Readonly<Record<string, string>>,
  taskDeliveryBrief?: string,
  taskProjectMemoryIndex?: string,
): string {
  const parts: string[] = []
  if (base !== undefined && base.length > 0) {
    parts.push(base)
  }
  if (planDir !== undefined && planDir.length > 0) {
    parts.push(`当前 Starhive 会话共享计划目录（STARHIVE_PLAN_DIR）：${planDir}`)
  }
  if (taskEnv?.STARHIVE_TASK_MODE === '1') {
    const wsMode = taskEnv.STARHIVE_TASK_WORKSPACE_MODE ?? 'worktree'
    const taskIntent = taskEnv.STARHIVE_TASK_INTENT
    const deliveryMode = taskEnv.STARHIVE_TASK_DELIVERY_MODE
    const branch = taskEnv.STARHIVE_TASK_BRANCH ?? ''
    const baseBranch = taskEnv.STARHIVE_TASK_BASE_BRANCH ?? ''
    if (taskIntent === 'explore') {
      parts.push(
        `当前为 Starhive 只读调研 Task 会话（STARHIVE_TASK_MODE=1，STARHIVE_TASK_INTENT=explore，只读模式；请仅调研分析并输出结论，禁止修改交付、执行 push 或创建 PR；如需单阶段落地修改，可调用 request_workspace_promotion 申请隔离工作区晋升）。`,
      )
    } else if (taskIntent === 'ops') {
      parts.push(
        `当前为 Starhive 设备运维 Task 会话（STARHIVE_TASK_MODE=1，STARHIVE_TASK_INTENT=ops，无 PR 或本地合并流程；请专注完成设备运维/诊断并汇报结果，切勿执行 git push 或创建 PR）。`,
      )
    } else if (taskIntent === 'plan') {
      parts.push(
        `当前为 Starhive 方案设计 Task 会话（STARHIVE_TASK_MODE=1，STARHIVE_TASK_INTENT=plan，无 PR 或本地合并流程；请完成调研与方案设计，禁止执行 push 或创建 PR；方案定稿后单阶段可调用 request_workspace_promotion 申请隔离工作区晋升，多阶段可调用 propose_mission 提议 Mission 并使用 get_managed_mission / update_mission_stages / control_mission 持续监护）。`,
      )
    } else if (wsMode !== 'worktree' || deliveryMode === 'none') {
      const nonGitNote = resolveTaskNonGitWorkspaceNote(taskEnv)
      if (nonGitNote !== undefined) {
        parts.push(nonGitNote)
      } else {
        const modeLabel = wsMode === 'copy' ? '受控副本隔离 Task' : '非 Git 主目录 Task'
        parts.push(
          `当前为 Starhive ${modeLabel} 会话（STARHIVE_TASK_MODE=1，无 Git 远端与 PR 流程；请专注完成任务与本地验证，切勿执行 git push 或创建 PR）。`,
        )
      }
    } else if (deliveryMode === 'local-merge') {
      parts.push(
        `当前为 Starhive 纯本地 Git Worktree 会话（STARHIVE_TASK_MODE=1，分支：${branch} → ${baseBranch}，无远端仓库；请完成本地提交与验证，由用户或控制面本地合并交付，切勿执行 push 或创建 PR）。`,
      )
    } else if (taskEnv.STARHIVE_TASK_SCM_BOUND === '0') {
      parts.push(
        `当前为 Starhive Task Worktree 会话（STARHIVE_TASK_MODE=1，分支：${branch} → ${baseBranch}，已检测到远端仓库但尚未在 Starhive 绑定对应 SCM 账号/令牌；请勿按纯本地无远端仓库处理，在「设置 → 远端仓库」绑定账号后即可使用 \`starhive-task\` 推送/建 PR 与自动合并）。`,
      )
    } else {
      const policyMode = taskEnv.STARHIVE_TASK_DELIVERY_POLICY_MODE
      const promptFlag = taskEnv.STARHIVE_TASK_DELIVERY_PROMPT === '1' ? '开启' : '关闭'
      const policySummary =
        taskIntent === 'plan'
          ? '意图阶段：plan（方案设计阶段，交付策略暂挂为 manual，允许写计划文档、禁止直交 PR；等待热切为 execute 后再交付）'
          : policyMode === 'autopilot'
            ? '交付策略：autopilot（免审批直交，仅外部触发命中高危路径时降级 Draft）'
            : policyMode === 'manual'
              ? '交付策略：manual（仅汇报完成，不自动建 PR）'
              : `收尾交付确认：${promptFlag}`
      parts.push(
        `当前为 Starhive Task Worktree 会话（STARHIVE_TASK_MODE=1，分支：${branch} → ${baseBranch}，${policySummary}）。`,
      )
      const deliveryBrief = resolveTaskDeliveryBrief({
        env: taskEnv,
        ...(taskDeliveryBrief !== undefined ? { taskDeliveryBrief } : {}),
      })
      if (deliveryBrief !== undefined) parts.push(deliveryBrief)
    }
    const branchWarning = resolveTaskInplaceBranchWarning(taskEnv)
    if (branchWarning !== undefined) parts.push(branchWarning)
    const projectMemoryBrief = resolveTaskProjectMemoryBrief({
      env: taskEnv,
      ...(taskProjectMemoryIndex !== undefined ? { taskProjectMemoryIndex } : {}),
    })
    if (projectMemoryBrief !== undefined) parts.push(projectMemoryBrief)
  }
  return parts.join('\n\n')
}

export class AgyStartError extends Error {
  readonly kind: 'auth' | 'network' | 'engine'

  constructor(kind: 'auth' | 'network' | 'engine', message: string) {
    super(message)
    this.name = 'AgyStartError'
    this.kind = kind
  }
}

/** 判定 agy ACP 启动阶段错误是否为未认证（如 JSON-RPC `-32000: Authentication required`）。 */
export function isAgyAuthRequiredError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /(?:JSON-RPC\s+-32000\b.*authentication\s+required|\bauthentication\s+required\b)/i.test(
    message,
  )
}

/** 生成面向用户的 Antigravity 未登录 / macOS 钥匙串不可达修复指引。 */
export function formatAgyAuthRequiredError(
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'darwin') {
    return (
      'Antigravity 未登录或后台服务无法访问 macOS 登录钥匙串：' +
      '请在「设置 → Agent 配置 → Antigravity」中对该设备重新点击「网页登录」，' +
      `或在设备终端执行 \`${AGY_FORCE_FILE_STORAGE_ENV}=1 agy acp --login\` 写入文件凭据后重试。`
    )
  }
  return (
    'Antigravity 尚未登录或凭据已失效：' +
    '请在「设置 → Agent 配置 → Antigravity」中对该设备完成登录，' +
    '或在设备终端执行 `agy acp --login` 后重试。'
  )
}

/** RPC 超时时附带脱敏后的子进程 stderr 尾部摘要，便于排查代理/网络等启动故障。 */
export function formatAgyRpcTimeoutError(
  error: unknown,
  stderrTail: string,
  redact: (text: string) => string,
): Error {
  const err = error instanceof Error ? error : new Error(String(error ?? 'unknown error'))
  if (!err.message.endsWith(' 超时')) return err
  const detail = stderrTail.trim()
  if (detail.length === 0) return err
  return new Error(redact(`${err.message}：${detail.slice(-1000)}`))
}

/**
 * 计算 agy 启动参数与会话初始化需放行的附加目录：
 * - 隔离配置目录 `configDir`（若非空）；
 * - 本机用户上传附件缓存目录 `~/.cache/starhive/chat-attachments`（保障只读读取通用附件，绝不放开 `<root>/state/`）。
 */
export function resolveAgyAdditionalDirs(
  configDir: string,
  home: string = homedir(),
): string[] {
  const dirs: string[] = []
  const pushUnique = (dir: string): void => {
    const trimmed = dir.trim()
    if (trimmed.length === 0) return
    const normalized = resolve(trimmed)
    if (!dirs.includes(normalized)) dirs.push(normalized)
  }
  if (configDir.trim().length > 0) pushUnique(configDir)
  pushUnique(resolve(home, CHAT_ATTACHMENT_DIR))
  return dirs
}

/** 确保本机附件缓存目录存在并构造 `agy acp --add-dir ...` 启动参数列表。 */
export async function buildAgyLaunchArgs(
  configDir: string,
  home: string = homedir(),
): Promise<string[]> {
  const attachmentDir = resolve(home, CHAT_ATTACHMENT_DIR)
  await mkdir(attachmentDir, { recursive: true, mode: 0o700 }).catch(() => undefined)
  const args = [...AGY_ARGS]
  for (const dir of resolveAgyAdditionalDirs(configDir, home)) {
    args.push('--add-dir', dir)
  }
  return args
}

/** 构造 ACP `session/new` 与 `session/resume` 的 `additionalDirectories` 字段。 */
export function buildAgyAdditionalDirsParam(
  configDir: string,
  env?: Readonly<Record<string, string>>,
): { additionalDirectories?: string[] } {
  const home = env?.HOME ?? process.env.HOME ?? homedir()
  const dirs = resolveAgyAdditionalDirs(configDir, home)
  return dirs.length > 0 ? { additionalDirectories: dirs } : {}
}

/** 构造 ACP `session/prompt` 载荷块（文本 + 图片附件），空载荷抛错。 */
export async function buildAgyPromptBlocks(payload: SendPayload): Promise<unknown[]> {
  const attachments = payload.attachments ?? []
  const prompt: unknown[] = []
  const text = buildAgySendText(payload)
  if (text.length > 0) prompt.push({ type: 'text', text })
  prompt.push(...(await readImageBlocks(attachments)))
  if (prompt.length === 0) throw new Error('agy prompt is empty')
  return prompt
}

const AGY_BG_OUTPUT_RE =
  /running in the background|running as a background task|command is still running|backgrounded|已转入后台运行/i
const AGY_BG_TASK_ID_RE = /(?:TaskId|task_id|taskId)["']?\s*[:=]\s*["']?([A-Za-z0-9_.:-]{2,128})/i

function truncateText(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, Math.max(1, limit - 1))}…` : text
}

/** 识别 agy 长程后台原语（run_workflow / swarm / schedule）的展示文案与类别。 */
export function bgPrimitivePresentation(state: ToolState): ToolPresentation | null {
  const lower = state.name.toLowerCase()
  const input = state.rawInput
  if (lower === 'run_workflow') {
    const desc =
      stringField(input.Description) ??
      stringField(input.description) ??
      stringField(input.ScriptPath) ??
      (state.title.length > 0 ? state.title : '后台工作流')
    return { summary: truncateText(`运行工作流 ${desc}`, SUMMARY_LIMIT), kind: 'workflow' }
  }
  if (lower === 'swarm') {
    const action = (stringField(input.action) ?? '').toLowerCase()
    const name = stringField(input.name) ?? stringField(input.title)
    if (action === 'add') {
      return {
        summary: truncateText(name !== undefined ? `启动协作代理 ${name}` : '启动协作代理', SUMMARY_LIMIT),
        kind: 'swarm',
      }
    }
    if (action === 'kill') {
      return {
        summary: truncateText(name !== undefined ? `终止协作代理 ${name}` : '终止协作代理', SUMMARY_LIMIT),
        kind: 'swarm',
      }
    }
    return {
      summary: truncateText(state.title.length > 0 ? state.title : `协作群组 ${action || 'swarm'}`, SUMMARY_LIMIT),
      kind: 'swarm',
    }
  }
  if (lower === 'schedule') {
    const cron = stringField(input.CronExpression) ?? stringField(input.cronExpression)
    const duration =
      typeof input.DurationSeconds === 'number' && Number.isFinite(input.DurationSeconds)
        ? `${input.DurationSeconds}s`
        : undefined
    const prompt = stringField(input.Prompt) ?? stringField(input.prompt)
    const desc = cron ?? duration ?? prompt ?? (state.title.length > 0 ? state.title : '定时任务')
    return { summary: truncateText(`定时任务 ${desc}`, SUMMARY_LIMIT), kind: 'schedule' }
  }
  return null
}

/** 提取 agy 后台原语（run_command / run_workflow / schedule）返回的后台 TaskId。 */
export function extractAgyBgTaskId(rawOutput: unknown, output: string | undefined): string | undefined {
  if (isRecord(rawOutput)) {
    const direct =
      stringField(rawOutput.taskId) ??
      stringField(rawOutput.task_id) ??
      stringField(rawOutput.TaskId) ??
      stringField(rawOutput.id)
    if (direct !== undefined && /^[A-Za-z0-9_.:-]{2,128}$/.test(direct)) return direct
  }
  if (output !== undefined && output.length > 0) {
    const match = AGY_BG_TASK_ID_RE.exec(output)
    if (match?.[1] !== undefined) return match[1]
  }
  return undefined
}

/**
 * 判定 ACP `completed` 工具调用是否为仍在后台持续运行的 agy 异步原语：
 * - `schedule`：定时器/Cron 启动即返回；
 * - `swarm`（`action: 'add'`）：派发后台协作 worker 即返回；
 * - `run_workflow`：未设/0 `WaitMsBeforeAsync` 或输出显式标明转入后台；
 * - `run_command`：`IsDaemon`/`run_in_background`/`background` 或超 `WaitMsBeforeAsync` 转后台（无 exit_code 且含后台标记/taskId）。
 */
export function isAgyAsyncBgLaunch(
  state: ToolState,
  rawOutput: unknown,
  output: string | undefined,
): boolean {
  const lower = state.name.toLowerCase()
  const input = state.rawInput
  const rec = isRecord(rawOutput) ? rawOutput : undefined
  const hasExitCode = rec !== undefined && typeof rec.exit_code === 'number'
  const rawBgFlag =
    rec !== undefined &&
    (rec.background === true ||
      rec.is_background === true ||
      rec.running === true ||
      rec.status === 'running')
  const hasBgOutput = output !== undefined && AGY_BG_OUTPUT_RE.test(output)
  const bgTaskId = extractAgyBgTaskId(rawOutput, output)

  if (lower === 'schedule') return true
  if (lower === 'swarm') {
    const action = (stringField(input.action) ?? '').toLowerCase()
    return action === 'add'
  }
  if (lower === 'run_workflow') {
    if (rawBgFlag || hasBgOutput || bgTaskId !== undefined) return true
    const waitMs =
      typeof input.WaitMsBeforeAsync === 'number' && Number.isFinite(input.WaitMsBeforeAsync)
        ? input.WaitMsBeforeAsync
        : 0
    return waitMs <= 0
  }
  if (lower === 'run_command' || state.kind === 'execute') {
    if (input.IsDaemon === true || input.run_in_background === true || input.background === true) {
      return !hasExitCode
    }
    if (hasExitCode) return false
    return rawBgFlag || hasBgOutput || bgTaskId !== undefined
  }
  return false
}
