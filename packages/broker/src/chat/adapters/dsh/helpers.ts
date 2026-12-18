import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'

import type {
  ChatCatalogCommand,
  ChatCatalogMcp,
  ChatCatalogModel,
  ChatMode,
  ModelEntry,
} from '@starhive/protocol'

import type { AdapterCatalog, EngineStartOptions, SendPayload } from '../../contracts.js'
import { isRecord } from '../shared/parse.js'
import { formatPrompt, readImageBlocks } from '../shared/prompt.js'

export const DSH_PATCH_FILENAME = 'starhive.patch.yml'

export const DSH_CLIENT_INFO = { name: 'starhive', version: '0.1.0' } as const
export const DSH_PROTOCOL_VERSION = 1
export const DSH_REQUEST_TIMEOUT_MS = 30_000
export const DSH_SESSION_INIT_TIMEOUT_MS = 90_000
export const DSH_INTERRUPT_TIMEOUT_MS = 10_000
export const DSH_CLOSE_GRACE_MS = 2_000
export const DSH_SIGTERM_GRACE_MS = 1_000
export const DSH_STDERR_TAIL_CHARS = 4_096
export const DSH_QUEUE_PREVIEW_LIMIT = 500

export const DSH_NATIVE_MODES = ['default', 'accept-edits', 'plan'] as const
export const DSH_MODES = [...DSH_NATIVE_MODES, 'bypassPermissions'] as const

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
  promptGen: number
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

export function isDshNativeMode(mode: string): mode is ChatMode {
  return (DSH_NATIVE_MODES as readonly string[]).includes(mode)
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

/** 根据配置目录中是否存在 `starhive.patch.yml` 构造 `dsh` 启动参数。 */
export async function buildDshArgs(configDir: string): Promise<string[]> {
  const args = ['--profile', 'acp']
  if (configDir.length === 0) return args
  const patchPath = join(configDir, DSH_PATCH_FILENAME)
  const exists = await stat(patchPath).then(
    info => info.isFile() && info.size > 0,
    () => false,
  )
  if (exists) {
    args.push('--patch', patchPath)
  }
  return args
}

export function buildDshSendText(payload: SendPayload): string {
  const text = formatPrompt(payload.text, payload.attachments ?? [], 'agy')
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
  const images = await readImageBlocks(payload.attachments ?? [], 'acp')
  for (const image of images) {
    blocks.push(image as Record<string, unknown>)
  }
  return blocks
}

export function parseDshSessionModels(
  result: unknown,
  runtimeModels?: readonly ModelEntry[],
  defaultModel?: string,
): { models: ChatCatalogModel[]; currentModel: string | undefined } {
  const record = isRecord(result) ? result : {}
  const rawModels = isRecord(record.models) ? record.models : {}
  const available = Array.isArray(rawModels.availableModels)
    ? rawModels.availableModels.filter(isRecord)
    : []
  const seen = new Set<string>()
  const models: ChatCatalogModel[] = []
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
  for (const entry of available) {
    if (typeof entry.modelId === 'string') {
      pushModel(entry.modelId, typeof entry.name === 'string' ? entry.name : undefined)
    }
  }
  for (const entry of runtimeModels ?? []) {
    pushModel(entry.id, entry.label)
  }
  let currentModel: string | undefined
  if (typeof rawModels.currentModelId === 'string' && rawModels.currentModelId.length > 0) {
    currentModel = rawModels.currentModelId.slice(0, 200)
    pushModel(currentModel)
  }
  return { models, currentModel }
}

export function parseDshMode(result: unknown): string | undefined {
  if (!isRecord(result) || !isRecord(result.modes)) return undefined
  return typeof result.modes.currentModeId === 'string' ? result.modes.currentModeId : undefined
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
  return {
    ...(resumeId !== undefined ? { sessionId: resumeId } : {}),
    cwd: options.cwd,
    mcpServers,
  }
}
