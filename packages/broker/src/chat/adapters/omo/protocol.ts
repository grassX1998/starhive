import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

import type {
  ChatCatalogCommand,
  ChatCatalogMcp,
  ChatCatalogModel,
  ChatMode,
  ChatToolDetail,
  ModelEntry,
} from '@starhive/protocol'

import type { AdapterCatalog, SendPayload } from '../../contracts.js'
import { isRecord, nonNegativeInt, truncate } from '../shared/parse.js'
import { formatPrompt, readImageBlocks } from '../shared/prompt.js'

export const OMO_MODELS_FILENAME = 'models.json'
export const OMO_CONFIG_FILENAME = 'omo.jsonc'
export const OMO_INSTRUCTIONS_FILENAME = 'instructions.md'

export const OMO_REQUEST_TIMEOUT_MS = 30_000
export const OMO_SESSION_INIT_TIMEOUT_MS = 60_000
export const OMO_INTERRUPT_TIMEOUT_MS = 10_000
export const OMO_CLOSE_GRACE_MS = 2_000
export const OMO_SIGTERM_GRACE_MS = 1_000
export const OMO_STDERR_TAIL_CHARS = 4_096
export const OMO_QUEUE_PREVIEW_LIMIT = 500

export const OMO_MODES = ['read-only', 'auto', 'full-access'] as const

export const OMO_FEATURES = [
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
  'skills',
  'mentions',
  'mcpStatus',
  'export',
] as const

export interface OmoModelRef {
  provider: string
  modelId: string
}

export interface OmoModelState {
  models: ChatCatalogModel[]
  currentModel: string | undefined
  modelRefs: Map<string, OmoModelRef>
  runtimeModels: readonly ModelEntry[]
  defaultModel: string | undefined
}

export interface OmoActiveTurn {
  turnId: string
  text: string
  stopReason?: string
  errorMessage?: string
  abortedByUser: boolean
  startedEmitted?: boolean
  pendingDeliveredClientMessageId?: string
}

export interface OmoToolState {
  id: string
  name: string
  startedAt: number
  kind?: 'shell' | 'edit' | 'write' | 'read' | 'search' | 'web' | 'task'
  summary: string
  detail?: ChatToolDetail
}

export function isOmoMode(mode: string): mode is ChatMode {
  return (OMO_MODES as readonly string[]).includes(mode)
}

export function normalizeOmoMode(mode: string): ChatMode {
  return isOmoMode(mode) ? mode : 'full-access'
}

export function createOmoModelState(): OmoModelState {
  return {
    models: [],
    currentModel: undefined,
    modelRefs: new Map(),
    runtimeModels: [],
    defaultModel: undefined,
  }
}

export async function fileExistsNonEmpty(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

export async function buildOmoLaunchArgs(options: {
  configDir: string
  sessionDir?: string
  resumeFile?: string
}): Promise<{ args: string[]; hasModelsJson: boolean }> {
  const args = ['--mode', 'rpc']
  if (options.resumeFile !== undefined && options.resumeFile.length > 0) {
    args.push('--session', options.resumeFile)
  } else if (options.sessionDir !== undefined && options.sessionDir.length > 0) {
    args.push('--session-dir', options.sessionDir)
  }

  let hasModelsJson = false
  if (options.configDir.length > 0) {
    hasModelsJson = await fileExistsNonEmpty(join(options.configDir, OMO_MODELS_FILENAME))
    const instructionsPath = join(options.configDir, OMO_INSTRUCTIONS_FILENAME)
    if (await fileExistsNonEmpty(instructionsPath)) {
      args.push('--append-system-prompt', instructionsPath)
    }
  }
  return { args, hasModelsJson }
}

export function buildOmoSendText(payload: SendPayload): string {
  const text = formatPrompt(payload.text, payload.attachments ?? [], 'agy')
  if (payload.command === undefined) return text
  const parts = [`/${payload.command.name}`]
  if (payload.command.args !== undefined && payload.command.args.length > 0) {
    parts.push(payload.command.args)
  }
  if (text.length > 0) parts.push(text)
  return parts.join(' ').trim()
}

export async function buildOmoImages(
  payload: SendPayload,
): Promise<Array<{ type: 'image'; data: string; mimeType: string }>> {
  const blocks = await readImageBlocks(payload.attachments ?? [], 'acp')
  const images: Array<{ type: 'image'; data: string; mimeType: string }> = []
  for (const block of blocks) {
    if (
      isRecord(block) &&
      block.type === 'image' &&
      typeof block.data === 'string' &&
      typeof block.mimeType === 'string'
    ) {
      images.push({ type: 'image', data: block.data, mimeType: block.mimeType })
    }
  }
  return images
}

export function parseOmoAvailableModels(
  data: unknown,
  runtimeModels: readonly ModelEntry[],
  defaultModel: string | undefined,
): { models: ChatCatalogModel[]; modelRefs: Map<string, OmoModelRef> } {
  const rawModels = isRecord(data) && Array.isArray(data.models) ? data.models : []
  const seen = new Set<string>()
  const models: ChatCatalogModel[] = []
  const modelRefs = new Map<string, OmoModelRef>()

  const pushModel = (
    id: string,
    opts?: { label?: string; provider?: string; contextWindow?: number; thinking?: boolean },
  ): void => {
    const trimmed = id.trim().slice(0, 200)
    if (trimmed.length === 0 || seen.has(trimmed) || models.length >= 256) return
    seen.add(trimmed)
    models.push({
      id: trimmed,
      ...(opts?.label !== undefined && opts.label.trim().length > 0
        ? { label: opts.label.trim().slice(0, 200) }
        : {}),
      ...(opts?.contextWindow !== undefined && opts.contextWindow > 0
        ? { contextWindow: opts.contextWindow }
        : {}),
      ...(opts?.thinking !== undefined ? { thinking: opts.thinking } : {}),
      ...(defaultModel !== undefined && trimmed === defaultModel ? { default: true } : {}),
    })
    if (opts?.provider !== undefined && opts.provider.length > 0) {
      modelRefs.set(trimmed, { provider: opts.provider, modelId: trimmed })
      modelRefs.set(`${opts.provider}/${trimmed}`, { provider: opts.provider, modelId: trimmed })
    }
  }

  for (const item of rawModels) {
    if (!isRecord(item) || typeof item.id !== 'string') continue
    const provider = typeof item.provider === 'string' ? item.provider.trim() : ''
    const label = typeof item.name === 'string' ? item.name : undefined
    const contextWindow = typeof item.contextWindow === 'number' ? item.contextWindow : undefined
    const thinking = typeof item.reasoning === 'boolean' ? item.reasoning : undefined
    pushModel(item.id, {
      ...(label !== undefined ? { label } : {}),
      ...(provider.length > 0 ? { provider } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
    })
  }

  for (const entry of runtimeModels) {
    pushModel(entry.id, {
      ...(entry.label !== undefined ? { label: entry.label } : {}),
      ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
    })
  }

  return { models, modelRefs }
}

export function resolveOmoModelRef(
  state: OmoModelState,
  requestedModel: string,
): OmoModelRef | undefined {
  const trimmed = requestedModel.trim()
  if (trimmed.length === 0) return undefined
  const direct = state.modelRefs.get(trimmed)
  if (direct !== undefined) return direct
  const slash = trimmed.indexOf('/')
  if (slash > 0 && slash < trimmed.length - 1) {
    return {
      provider: trimmed.slice(0, slash),
      modelId: trimmed.slice(slash + 1),
    }
  }
  const firstRef = state.modelRefs.values().next().value as OmoModelRef | undefined
  if (firstRef !== undefined) {
    return { provider: firstRef.provider, modelId: trimmed }
  }
  return undefined
}

export function parseOmoCommands(data: unknown): ChatCatalogCommand[] {
  const raw = isRecord(data) && Array.isArray(data.commands) ? data.commands : []
  const out: ChatCatalogCommand[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== 'string') continue
    const name = item.name.trim().slice(0, 128)
    if (name.length === 0 || seen.has(name) || out.length >= 256) continue
    seen.add(name)
    out.push({
      name,
      ...(typeof item.description === 'string' && item.description.trim().length > 0
        ? { description: item.description.trim().slice(0, 500) }
        : {}),
    })
  }
  return out
}

export function buildOmoCatalogSnapshot(state: {
  commands: readonly ChatCatalogCommand[]
  models: readonly ChatCatalogModel[]
  mcpServers: readonly ChatCatalogMcp[]
  currentModel: string | undefined
  mode: ChatMode
}): AdapterCatalog {
  return {
    features: [...OMO_FEATURES],
    ...(state.commands.length > 0 ? { commands: state.commands.map(c => ({ ...c })) } : {}),
    models: state.models.map(m => ({ ...m })),
    ...(state.mcpServers.length > 0 ? { mcp: state.mcpServers.map(m => ({ ...m })) } : {}),
    ...(state.currentModel !== undefined
      ? { current: { model: state.currentModel, mode: state.mode } }
      : {}),
  }
}

export function extractOmoUsage(raw: unknown): {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
} | null {
  if (!isRecord(raw)) return null
  const inputTokens = nonNegativeInt(raw.input)
  const outputTokens = nonNegativeInt(raw.output)
  const cacheReadTokens = nonNegativeInt(raw.cacheRead)
  const cacheWriteTokens = nonNegativeInt(raw.cacheWrite)
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined
  ) {
    return null
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  }
}

export function classifyOmoTool(
  toolName: string,
  args: unknown,
): Pick<OmoToolState, 'kind' | 'summary' | 'detail'> {
  const lower = toolName.toLowerCase()
  const rec = isRecord(args) ? args : {}
  const str = (key: string): string | undefined =>
    typeof rec[key] === 'string' && rec[key].trim().length > 0 ? rec[key].trim() : undefined

  if (lower === 'bash' || lower === 'shell' || lower === 'run_command') {
    const command = str('command') ?? str('cmd')
    return {
      kind: 'shell',
      summary: truncate(command ?? toolName, 200),
      ...(command !== undefined ? { detail: { command: truncate(command, 4000) } } : {}),
    }
  }
  if (lower === 'read' || lower === 'read_file') {
    const filePath = str('path') ?? str('file_path') ?? str('filePath')
    return {
      kind: 'read',
      summary: truncate(filePath ?? toolName, 200),
      ...(filePath !== undefined ? { detail: { path: filePath } } : {}),
    }
  }
  if (lower === 'edit' || lower === 'edit_file') {
    const filePath = str('path') ?? str('file_path') ?? str('filePath')
    return {
      kind: 'edit',
      summary: truncate(filePath ?? toolName, 200),
      ...(filePath !== undefined ? { detail: { path: filePath } } : {}),
    }
  }
  if (lower === 'write' || lower === 'write_file') {
    const filePath = str('path') ?? str('file_path') ?? str('filePath')
    return {
      kind: 'write',
      summary: truncate(filePath ?? toolName, 200),
      ...(filePath !== undefined ? { detail: { path: filePath } } : {}),
    }
  }
  if (lower === 'grep' || lower === 'find' || lower === 'glob' || lower === 'search') {
    const pattern = str('pattern') ?? str('query')
    return {
      kind: 'search',
      summary: truncate(pattern ?? toolName, 200),
      ...(pattern !== undefined ? { detail: { pattern: truncate(pattern, 1000) } } : {}),
    }
  }
  return { summary: truncate(toolName, 200) }
}

export function formatOmoToolResult(result: unknown): string | undefined {
  if (typeof result === 'string') return truncate(result, 8_000)
  if (!isRecord(result)) return undefined
  if (Array.isArray(result.content)) {
    const texts = result.content
      .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.text === 'string')
      .map(item => item.text as string)
    if (texts.length > 0) return truncate(texts.join('\n'), 8_000)
  }
  if (typeof result.output === 'string') return truncate(result.output, 8_000)
  return undefined
}

interface PendingRpc {
  resolve: (data: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

/** Senpi / pi-mono 原生 NDJSON-RPC 传输层（`{ id, type }` 请求 ↔ `{ id, type: "response", success, data?, error? }`）。 */
export class OmoRpcClient {
  private stdin: Writable | null = null
  private readonly stdoutDecoder = new StringDecoder('utf8')
  private buffer = ''
  private closed = false
  private nextId = 0
  private readonly pending = new Map<string, PendingRpc>()

  constructor(
    private readonly onEvent: (event: Record<string, unknown>) => void,
    private readonly defaultTimeoutMs: number = OMO_REQUEST_TIMEOUT_MS,
  ) {}

  attach(stdin: Writable): void {
    this.stdin = stdin
  }

  markClosed(): void {
    this.closed = true
    this.stdin = null
  }

  writeRaw(payload: Record<string, unknown>): boolean {
    if (this.closed || this.stdin === null || this.stdin.destroyed) return false
    try {
      this.stdin.write(`${JSON.stringify(payload)}\n`)
      return true
    } catch {
      return false
    }
  }

  request(
    type: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = this.defaultTimeoutMs,
  ): Promise<unknown> {
    if (this.closed || this.stdin === null) {
      return Promise.reject(new Error(`omo rpc is closed (${type})`))
    }
    const id = `omo-${++this.nextId}`
    const line = JSON.stringify({ id, type, ...params })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`omo rpc timeout (${type}, ${timeoutMs}ms)`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.stdin!.write(`${line}\n`)
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  onStdout(chunk: Buffer): void {
    this.buffer += this.stdoutDecoder.write(chunk)
    this.drainStdoutLines()
  }

  flushStdout(): void {
    this.buffer += this.stdoutDecoder.end()
    this.drainStdoutLines()
    const rest = this.buffer.trim()
    this.buffer = ''
    if (rest.length > 0) this.handleLine(rest)
  }

  private drainStdoutLines(): void {
    let idx: number
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (line.length > 0) this.handleLine(line)
    }
  }

  rejectAll(error: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.reject(error)
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (!isRecord(parsed)) return
    if (parsed.type === 'response' && typeof parsed.id === 'string') {
      const entry = this.pending.get(parsed.id)
      if (entry === undefined) return
      clearTimeout(entry.timer)
      this.pending.delete(parsed.id)
      if (parsed.success === true) {
        entry.resolve(parsed.data)
      } else {
        const msg =
          typeof parsed.error === 'string' && parsed.error.length > 0
            ? parsed.error
            : `omo rpc ${String(parsed.command ?? 'command')} failed`
        entry.reject(new Error(msg))
      }
      return
    }
    this.onEvent(parsed)
  }
}
