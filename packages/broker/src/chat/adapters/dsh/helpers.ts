import { execFile } from 'node:child_process'
import { mkdtemp, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  yamlQuotedString,
  type ChatCatalogCommand,
  type ChatCatalogMcp,
  type ChatCatalogModel,
  type ChatMode,
  type ModelEntry,
} from '@starhive/protocol'

import type { AdapterCatalog, EngineRuntime, EngineStartOptions, SendPayload } from '../../contracts.js'
import { isRecord } from '../shared/parse.js'
import { formatPrompt, readImageBlocks, resolveTaskAppendPrompt } from '../shared/prompt.js'

export const DSH_PATCH_FILENAME = 'starhive.patch.yml'
export const DSH_TASK_PROMPT_PATCH_FILENAME = 'starhive-task-prompt.patch.yml'
export const DSH_DEFAULT_PERSONA_PREFIX = 'You are a coding agent powered by the {{model}} model.'
export const DSH_MODEL_CONFIG_ID = 'model'

export const DSH_CLIENT_INFO = { name: 'starhive', version: '0.1.0' } as const
export const DSH_PROTOCOL_VERSION = 1
export const DSH_REQUEST_TIMEOUT_MS = 30_000
export const DSH_SESSION_INIT_TIMEOUT_MS = 90_000
export const DSH_INTERRUPT_TIMEOUT_MS = 10_000
export const DSH_CLOSE_GRACE_MS = 2_000
export const DSH_SIGTERM_GRACE_MS = 1_000
export const DSH_STDERR_TAIL_CHARS = 4_096
export const DSH_QUEUE_PREVIEW_LIMIT = 500

export const DSH_MODES = ['default', 'bypassPermissions'] as const

export const DSH_FEATURES = [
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
  'mcpStatus',
  'export',
] as const

const PROXY_ENV_KEYS = [
  'all_proxy',
  'ALL_PROXY',
  'http_proxy',
  'HTTP_PROXY',
  'https_proxy',
  'HTTPS_PROXY',
] as const

const SOCKS_PROXY_RE = /^socks(?:4a?|5h?)?:\/\//i
const WIN_CMD_EXT_RE = /\.(?:cmd|bat)$/i
const UNSAFE_WIN_ARG_CTRL_RE = /[\r\n\0]/

export interface DshActiveTurn {
  turnId: string
  text: string
  /** 当前轮发给 `session/prompt` 的原始载荷块（零副作用阶段原样重发）。 */
  promptBlocks: Array<Record<string, unknown>>
  /** 本轮是否已出现任何工具调用。 */
  hasToolActivity: boolean
  /** 本轮是否已输出过实质助手消息。 */
  hasEmittedAssistantMessage?: boolean
  promptGen: number
  /** 本轮已触发的自动重试/续跑次数。 */
  autoRetryCount: number
  /** 自动重试退避等待中的取消控制器；interrupt / steer / close 时立即中止。 */
  retryAbort?: AbortController
  /** steer 写入窗口内，旧世代若抢先结算则暂存结果，写入失败回退时补发收尾。 */
  steerWindow?: {
    prevGen: number
    outcome?: { result: unknown; error: Error | undefined }
  }
}

export interface DshSpawnSpec {
  command: string
  args: string[]
  windowsVerbatimArguments?: boolean
  detached: boolean
  useWindowsTreeKill: boolean
}

export function isDshMode(mode: string): mode is ChatMode {
  return (DSH_MODES as readonly string[]).includes(mode)
}

/** 历史残留的旧 dsh 模式（如 accept-edits / plan）保守回退为 default（逐项确认），避免静默提权。 */
export function normalizeDshMode(mode: string): ChatMode {
  return isDshMode(mode) ? mode : 'default'
}

/**
 * 剔除 `socks://` / `socks5://` / `socks5h://` / `socks4://` 形态的代理变量：
 * `dsh` 运行时拒绝 socks 协议代理；同时保留所有 HTTP(S) 代理与 `NO_PROXY` / `no_proxy`。
 */
export function stripSocksProxyEnv(env: NodeJS.ProcessEnv): void {
  for (const key of PROXY_ENV_KEYS) {
    const raw = env[key]
    if (typeof raw === 'string' && SOCKS_PROXY_RE.test(raw.trim())) {
      delete env[key]
    }
  }
}

function escapeWinCmdArg(arg: string): string {
  if (UNSAFE_WIN_ARG_CTRL_RE.test(arg)) {
    throw new Error('dsh spawn argument contains forbidden control characters')
  }
  const escapedQuotes = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')
  const quoted = `"${escapedQuotes}"`
  return quoted.replace(/%/g, '%%').replace(/!/g, '^!')
}

/**
 * 构造安全的子进程启动规格：
 * - Windows 下 `.cmd` / `.bat` 通过 `cmd.exe /d /s /c` + `windowsVerbatimArguments: true`
 *   启动（避免 `shell: true` 的参数注入风险，同时支持 npm 全局 `.cmd` shim）；
 * - 其他平台/可执行文件直接 spawn，POSIX 启用 `detached: true` 以便整组清理。
 */
export function resolveDshSpawnSpec(
  binPath: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  comspec?: string,
): DshSpawnSpec {
  if (platform === 'win32' && WIN_CMD_EXT_RE.test(binPath)) {
    const cmdExe =
      comspec !== undefined && comspec.trim().length > 0 ? comspec.trim() : 'cmd.exe'
    const fullLine = [binPath, ...args].map(escapeWinCmdArg).join(' ')
    return {
      command: cmdExe,
      args: ['/d', '/s', '/c', `"${fullLine}"`],
      windowsVerbatimArguments: true,
      detached: false,
      useWindowsTreeKill: true,
    }
  }
  return {
    command: binPath,
    args: [...args],
    detached: platform !== 'win32',
    useWindowsTreeKill: platform === 'win32',
  }
}

/** Windows 下使用 `taskkill /T /F /PID` 清理整个子进程树（忽略已退出错误）。 */
export function terminateWindowsProcessTree(pid: number | undefined): Promise<void> {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
    return Promise.resolve()
  }
  return new Promise(resolve => {
    execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { timeout: 5_000 }, () => resolve())
  })
}

/** 规避 `@deepseek-ai/dsh-system-prompt` 对 `{{...}}` 严格变量插值的误解析。 */
function escapeDshPromptInterpolation(text: string): string {
  return text.replace(/\{\{/g, '{ {')
}

/** 构造注入 Task 运行时提示词守卫的 DSH `system-prompt` 叠加 patch YAML。 */
export function renderDshTaskPromptPatchYaml(taskAppendPrompt: string): string {
  const safeSuffix = escapeDshPromptInterpolation(taskAppendPrompt)
  return [
    '- id: system-prompt',
    '  name: "@deepseek-ai/dsh-system-prompt"',
    '  config:',
    `    personaPrefix: ${yamlQuotedString(DSH_DEFAULT_PERSONA_PREFIX)}`,
    `    personaSuffix: ${yamlQuotedString(safeSuffix)}`,
    '',
  ].join('\n')
}

/** 在 Task 会话中按需创建临时目录并写出含运行时守卫与交付/记忆提示的 DSH patch 文件。 */
export async function prepareDshTaskPromptPatch(
  runtime: Pick<EngineRuntime, 'env' | 'taskDeliveryBrief' | 'taskProjectMemoryIndex'>,
  tempDir?: string,
): Promise<{ tempDir: string; patchPath: string } | undefined> {
  const taskAppendPrompt = resolveTaskAppendPrompt(runtime)
  if (taskAppendPrompt === undefined) return undefined
  const dir = tempDir ?? (await mkdtemp(join(tmpdir(), 'starhive-dsh-task-')))
  const patchPath = join(dir, DSH_TASK_PROMPT_PATCH_FILENAME)
  await writeFile(patchPath, renderDshTaskPromptPatchYaml(taskAppendPrompt), {
    encoding: 'utf8',
    mode: 0o600,
  })
  return { tempDir: dir, patchPath }
}

/** 根据配置目录中是否存在 `starhive.patch.yml` 及额外运行时 patch 构造 `dsh` 启动参数。 */
export async function buildDshArgs(
  configDir: string,
  extraPatchPaths: readonly string[] = [],
): Promise<string[]> {
  const args = ['--profile', 'acp']
  if (configDir.length > 0) {
    const patchPath = join(configDir, DSH_PATCH_FILENAME)
    const exists = await stat(patchPath).then(
      info => info.isFile() && info.size > 0,
      () => false,
    )
    if (exists) {
      args.push('--patch', patchPath)
    }
  }
  for (const extraPath of extraPatchPaths) {
    if (extraPath.length > 0) {
      args.push('--patch', extraPath)
    }
  }
  return args
}

export function buildDshSendText(payload: SendPayload): string {
  const nonImageAttachments = (payload.attachments ?? []).filter(item => item.kind !== 'image')
  const text = formatPrompt(payload.text, nonImageAttachments, 'agy')
  if (payload.command === undefined) return text
  const parts = [`/${payload.command.name}`]
  if (payload.command.args !== undefined && payload.command.args.length > 0) {
    parts.push(payload.command.args)
  }
  if (text.length > 0) parts.push(text)
  return parts.join(' ').trim()
}

export async function buildDshPromptBlocks(
  payload: SendPayload,
): Promise<Array<Record<string, unknown>>> {
  const blocks: Array<Record<string, unknown>> = []
  const text = buildDshSendText(payload)
  if (text.length > 0) blocks.push({ type: 'text', text })
  const images = await readImageBlocks(payload.attachments ?? [])
  for (const image of images) {
    blocks.push({ ...image })
  }
  return blocks
}

export interface DshModelState {
  models: ChatCatalogModel[]
  currentModel: string | undefined
  modelValues: Map<string, string>
  modelConfigId: string
  runtimeModels: readonly ModelEntry[]
  defaultModel: string | undefined
}

export interface ParsedDshModels {
  models: ChatCatalogModel[]
  currentModel: string | undefined
  modelValues: Map<string, string>
  modelConfigId: string
}

export function createDshModelState(): DshModelState {
  return {
    models: [],
    currentModel: undefined,
    modelValues: new Map(),
    modelConfigId: DSH_MODEL_CONFIG_ID,
    runtimeModels: [],
    defaultModel: undefined,
  }
}

export function decodeDshModelValue(
  raw: string,
): { provider?: string; modelId: string } | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        typeof parsed[0] === 'string' &&
        typeof parsed[1] === 'string'
      ) {
        const modelId = parsed[1].trim().slice(0, 200)
        if (modelId.length === 0) return undefined
        const provider = parsed[0].trim()
        return { ...(provider.length > 0 ? { provider } : {}), modelId }
      }
    } catch {
      // 非 JSON 元组时按普通模型 ID 解析
    }
  }
  return { modelId: trimmed.slice(0, 200) }
}

function findDshModelConfigOption(rawConfigOptions: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(rawConfigOptions)) return undefined
  return rawConfigOptions.find(
    (item): item is Record<string, unknown> =>
      isRecord(item) && (item.category === 'model' || item.id === DSH_MODEL_CONFIG_ID),
  )
}

export function parseDshConfigOptions(
  rawConfigOptions: unknown,
  runtimeModels?: readonly ModelEntry[],
  defaultModel?: string,
): ParsedDshModels {
  const modelOption = findDshModelConfigOption(rawConfigOptions)
  const optionItems: Array<Record<string, unknown>> = []
  if (modelOption !== undefined && Array.isArray(modelOption.options)) {
    for (const entry of modelOption.options) {
      if (!isRecord(entry)) continue
      if (Array.isArray(entry.options)) {
        for (const sub of entry.options) {
          if (isRecord(sub)) optionItems.push(sub)
        }
      } else if (typeof entry.value === 'string') {
        optionItems.push(entry)
      }
    }
  }

  const rawCurrentValue =
    modelOption !== undefined && typeof modelOption.currentValue === 'string'
      ? modelOption.currentValue
      : undefined
  const decodedCurrent =
    rawCurrentValue !== undefined ? decodeDshModelValue(rawCurrentValue) : undefined
  const currentModel = decodedCurrent?.modelId
  const currentProvider = decodedCurrent?.provider

  const seen = new Set<string>()
  const models: ChatCatalogModel[] = []
  const modelValues = new Map<string, string>()
  const preferredMatched = new Set<string>()

  const pushModel = (id: string, label?: string): void => {
    const trimmed = id.trim().slice(0, 200)
    if (trimmed.length === 0 || seen.has(trimmed) || models.length >= 256) return
    seen.add(trimmed)
    models.push({
      id: trimmed,
      ...(label !== undefined && label.trim().length > 0 ? { label: label.trim().slice(0, 200) } : {}),
      ...(defaultModel !== undefined && trimmed === defaultModel ? { default: true } : {}),
    })
  }

  for (const opt of optionItems) {
    if (typeof opt.value !== 'string') continue
    const decoded = decodeDshModelValue(opt.value)
    if (decoded === undefined) continue
    pushModel(decoded.modelId, typeof opt.name === 'string' ? opt.name : undefined)
    const isPreferredProvider =
      currentProvider !== undefined && decoded.provider === currentProvider
    if (isPreferredProvider && !preferredMatched.has(decoded.modelId)) {
      modelValues.set(decoded.modelId, opt.value)
      preferredMatched.add(decoded.modelId)
    } else if (!modelValues.has(decoded.modelId)) {
      modelValues.set(decoded.modelId, opt.value)
    }
  }

  for (const entry of runtimeModels ?? []) {
    pushModel(entry.id, entry.label)
  }

  if (currentModel !== undefined) {
    pushModel(currentModel)
    if (rawCurrentValue !== undefined) {
      modelValues.set(currentModel, rawCurrentValue)
    }
  }

  const modelConfigId =
    modelOption !== undefined &&
    typeof modelOption.id === 'string' &&
    modelOption.id.trim().length > 0
      ? modelOption.id
      : DSH_MODEL_CONFIG_ID

  return { models, currentModel, modelValues, modelConfigId }
}

export function parseDshSessionModels(
  result: unknown,
  runtimeModels?: readonly ModelEntry[],
  defaultModel?: string,
): ParsedDshModels {
  const rawConfigOptions = isRecord(result) ? result.configOptions : undefined
  return parseDshConfigOptions(rawConfigOptions, runtimeModels, defaultModel)
}

export function applyDshConfigOptions(
  state: DshModelState,
  rawConfigOptions: unknown,
): boolean {
  if (findDshModelConfigOption(rawConfigOptions) === undefined) return false
  const parsed = parseDshConfigOptions(rawConfigOptions, state.runtimeModels, state.defaultModel)
  state.models = parsed.models
  state.currentModel = parsed.currentModel
  state.modelValues = parsed.modelValues
  state.modelConfigId = parsed.modelConfigId
  return true
}

export function resolveDshModelValue(state: DshModelState, modelId: string): string {
  return state.modelValues.get(modelId) ?? modelId
}

export function buildDshCatalogSnapshot(state: {
  commands: readonly ChatCatalogCommand[]
  models: readonly ChatCatalogModel[]
  mcpServers: readonly ChatCatalogMcp[]
  currentModel: string | undefined
  mode: ChatMode
}): AdapterCatalog {
  return {
    features: [...DSH_FEATURES],
    ...(state.commands.length > 0 ? { commands: state.commands.map(c => ({ ...c })) } : {}),
    models: state.models.map(m => ({ ...m })),
    ...(state.mcpServers.length > 0 ? { mcp: state.mcpServers.map(m => ({ ...m })) } : {}),
    ...(state.currentModel !== undefined ? { current: { model: state.currentModel, mode: state.mode } } : {}),
  }
}

export function isDshAuthError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /auth|unauthori[sz]ed|api[_ -]?key|credential|401/i.test(message)
}

export function formatDshSessionParams(
  options: EngineStartOptions,
  resumeId?: string,
): Record<string, unknown> {
  const mcpServers = options.runtime.mcpServers ?? []
  const taskAppendPrompt = resolveTaskAppendPrompt(options.runtime)
  return {
    ...(resumeId !== undefined ? { sessionId: resumeId } : {}),
    cwd: options.cwd,
    mcpServers,
    ...(taskAppendPrompt !== undefined
      ? { _meta: { systemPrompt: { append: taskAppendPrompt } } }
      : {}),
  }
}
