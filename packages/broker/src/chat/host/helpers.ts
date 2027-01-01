import { mkdir, stat } from 'node:fs/promises'

import { MAX_CHAT_TEXT_CHARS, type ChatMessage, type ChatQuestion } from '@starhive/protocol'

import { classifyAdapterError } from '../adapters/shared/errors.js'
import type { AdapterHostApi, EngineRuntime, EngineStartOptions } from '../contracts.js'
import { ChatOpError } from '../errors.js'
import {
  chatPaths,
  readChatLog,
  type ChatMeta,
  type ReconstructedChat,
} from '../log.js'

export function nowIso(): string {
  return new Date().toISOString()
}

export function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) {
      resolve()
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * V4 问题回答校验：未知 key、必答缺失、单选多选、allowOther 与重复值。
 * 不通过返回 BAD_REQUEST（该请求不被消费）。
 */
export function validateQuestionAnswers(
  questions: readonly ChatQuestion[],
  answers: Record<string, string[]>,
): Record<string, string[]> {
  const known = new Set(questions.map(question => question.key))
  for (const key of Object.keys(answers)) {
    if (!known.has(key)) throw new ChatOpError('BAD_REQUEST', `未知的问题 key：${key}`)
  }
  const normalized: Record<string, string[]> = {}
  for (const question of questions) {
    const values = answers[question.key]
    if (values === undefined || values.length === 0) {
      if (question.required) {
        throw new ChatOpError('BAD_REQUEST', `缺少必答问题：${question.key}`)
      }
      continue
    }
    if (new Set(values).size !== values.length) {
      throw new ChatOpError('BAD_REQUEST', `问题 ${question.key} 的答案重复`)
    }
    if (!question.multiSelect && values.length !== 1) {
      throw new ChatOpError('BAD_REQUEST', `问题 ${question.key} 只允许单选`)
    }
    const allowed = new Set(question.options.map(option => option.value))
    for (const value of values) {
      if (question.allowOther) continue
      if (!allowed.has(value)) {
        throw new ChatOpError('BAD_REQUEST', `问题 ${question.key} 的选项不存在：${value}`)
      }
    }
    normalized[question.key] = values
  }
  return normalized
}

/** 有界答案摘要（供重连后恢复「已回答」状态）。 */
export function summarizeQuestionAnswers(
  questions: readonly ChatQuestion[],
  answers: Record<string, string[]>,
): string {
  const parts: string[] = []
  for (const question of questions) {
    const values = answers[question.key]
    if (values === undefined || values.length === 0) continue
    parts.push(`${question.header ?? question.question}: ${values.join(', ')}`)
  }
  return parts.join('; ').slice(0, MAX_CHAT_TEXT_CHARS)
}

/** 工作目录不存在或非目录时抛出的启动错误：归类为 engine 且禁止被动重连自动重试。 */
export class MissingCwdStartError extends Error {
  readonly kind = 'engine' as const
  readonly nonRetryable = true as const
  readonly cwd: string

  constructor(cwd: string, reason = '工作目录不存在或已被删除') {
    super(`${reason}：${cwd}`)
    this.name = 'MissingCwdStartError'
    this.cwd = cwd
  }
}

export function isNonRetryableStartError(error: unknown): boolean {
  return (error as { nonRetryable?: unknown } | null)?.nonRetryable === true
}

/** 校验工作目录是否存在且为目录。 */
export async function isDirectoryExisting(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory()
  } catch {
    return false
  }
}

export interface AdapterStartFailureState {
  runtimeFingerprint: string
  errorSignature: string
  message: string
  nonRetryable: boolean
}

const RUNTIME_UNAVAILABLE_PREFIX = '引擎运行时不可用'
const MAX_RUNTIME_UNAVAILABLE_CHARS = 500

/** 格式化引擎运行时不可用文案；保留「引擎运行时不可用」前缀并截断脱敏后的详细原因。 */
export function formatRuntimeUnavailableMessage(detail?: string | null): string {
  if (typeof detail !== 'string') return RUNTIME_UNAVAILABLE_PREFIX
  const normalized = detail.replace(/\s+/g, ' ').trim()
  if (normalized.length === 0) return RUNTIME_UNAVAILABLE_PREFIX
  const full = `${RUNTIME_UNAVAILABLE_PREFIX}：${normalized}`
  if (full.length <= MAX_RUNTIME_UNAVAILABLE_CHARS) return full
  return `${full.slice(0, MAX_RUNTIME_UNAVAILABLE_CHARS - 1)}…`
}

export function runtimeUnavailableError(getReason?: () => string | null): ChatOpError {
  return new ChatOpError('SERVICE_UNAVAILABLE', formatRuntimeUnavailableMessage(getReason?.()))
}

/** 计算与引擎启动相关的 runtime 特征指纹，用于判断被动重连推送是否重复同一配置。 */
export function runtimeStartFingerprint(runtime: EngineRuntime): string {
  return JSON.stringify([
    runtime.engine,
    runtime.version,
    runtime.binPath,
    runtime.configDir,
    runtime.configRev,
    runtime.authMode ?? '',
    runtime.providerId ?? '',
    runtime.providerBaseUrl ?? '',
    runtime.providerProxyMode ?? '',
    runtime.providerProxyUrl ?? '',
    runtime.model ?? '',
  ])
}

/** 判断被动 runtime 推送是否应跳过自动启动（先前已因不可自动重试错误或相同 runtime 失败）。 */
export function shouldSkipPassiveAdapterStart(
  failure: AdapterStartFailureState | null,
  runtime: EngineRuntime,
): boolean {
  if (failure === null) return false
  if (failure.nonRetryable) return true
  return failure.runtimeFingerprint === runtimeStartFingerprint(runtime)
}

/** 归类适配器启动失败并判定是否与上次连续失败签名重复。 */
export function evaluateAdapterStartFailure(
  prev: AdapterStartFailureState | null,
  runtime: EngineRuntime,
  error: unknown,
): {
  next: AdapterStartFailureState
  kind: 'auth' | 'network' | 'engine'
  message: string
  duplicate: boolean
} {
  const kind = startErrorKind(error)
  const message = `引擎启动失败：${error instanceof Error ? error.message : String(error ?? '')}`
  const errorSignature = `${kind}\0${message}`
  return {
    next: {
      runtimeFingerprint: runtimeStartFingerprint(runtime),
      errorSignature,
      message,
      nonRetryable: isNonRetryableStartError(error),
    },
    kind,
    message,
    duplicate: prev?.errorSignature === errorSignature,
  }
}

/**
 * 注入给 agent-host 与引擎子进程的默认资源/并发护栏环境变量。
 * 仅在调用方与宿主环境均未显式覆写对应键时生效，避免并发单测/线程池打满宿主机。
 */
export const DEFAULT_AGENT_RUNTIME_GUARDRAIL_ENV: Readonly<Record<string, string>> = Object.freeze({
  STARHIVE_VITEST_MAX_WORKERS: '2',
  VITEST_MAX_WORKERS: '2',
  UV_THREADPOOL_SIZE: '4',
})

/**
 * 在不覆写已有显式值的前提下，向目标环境对象补齐默认运行环境护栏变量。
 * 若 `explicitEnv` 或 `inheritedEnv` 已设置非空值，则尊重既有配置。
 */
export function applyDefaultRuntimeGuardrailEnv(
  explicitEnv: Readonly<Record<string, string>> | undefined,
  inheritedEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const merged: Record<string, string> = { ...(explicitEnv ?? {}) }
  for (const [key, fallback] of Object.entries(DEFAULT_AGENT_RUNTIME_GUARDRAIL_ENV)) {
    const explicit = merged[key]
    if (typeof explicit === 'string' && explicit.trim().length > 0) continue
    const inherited = inheritedEnv[key]
    if (typeof inherited === 'string' && inherited.trim().length > 0) continue
    merged[key] = fallback
  }
  return merged
}

/**
 * 为 `tmux.createInternal`（agent-host 入口）构造默认护栏环境变量：
 * 宿主环境已显式设置的键透传其显式值，未设置时注入默认值。
 */
export function buildAgentHostGuardrailEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, fallback] of Object.entries(DEFAULT_AGENT_RUNTIME_GUARDRAIL_ENV)) {
    const existing = baseEnv[key]
    result[key] = typeof existing === 'string' && existing.trim().length > 0 ? existing : fallback
  }
  return result
}

/** 准备 adapter.start() 所需目录（planDir / opencode familyDir）与启动参数。 */
export async function prepareAdapterStartOptions(params: {
  root: string
  meta: ChatMeta
  state: ReconstructedChat
  runtime: EngineRuntime
  signal: AbortSignal
  host: AdapterHostApi
  persistMetaInBarrier: () => Promise<void>
}): Promise<EngineStartOptions> {
  const { root, meta, state, runtime, signal, host } = params
  let cwdStat: Awaited<ReturnType<typeof stat>>
  try {
    cwdStat = await stat(meta.cwd)
  } catch {
    throw new MissingCwdStartError(meta.cwd)
  }
  if (!cwdStat.isDirectory()) {
    throw new MissingCwdStartError(meta.cwd, '工作目录不是有效目录')
  }
  const planDir = chatPaths(root, meta.chatId).planDir
  await mkdir(planDir, { recursive: true, mode: 0o700 })
  const tainted = meta.sourceTrust === 'untrusted' || (meta.taintSources?.length ?? 0) > 0
  const guardedRuntime: EngineRuntime = {
    ...runtime,
    env: applyDefaultRuntimeGuardrailEnv(runtime.env),
  }
  return {
    chatId: meta.chatId,
    cwd: meta.cwd,
    mode: meta.mode,
    runtime: guardedRuntime,
    planDir,
    ...(meta.resumeId !== undefined ? { resumeId: meta.resumeId } : {}),
    ...(meta.forkFrom !== undefined ? { forkFrom: meta.forkFrom } : {}),
    ...(state.model?.model !== undefined ? { model: state.model.model } : {}),
    ...(meta.title !== undefined && meta.title.trim().length > 0 ? { initialTitle: meta.title } : {}),
    ...(tainted ? { tainted: true } : {}),
    signal,
    host,
  }
}

/** 适配器 start 失败优先采用显式 `kind`（如 AgyStartError / OpencodeStartError），否则按错误文本归类。 */
export function startErrorKind(error: unknown): 'auth' | 'network' | 'engine' {
  const kind = (error as { kind?: unknown } | null)?.kind
  if (kind === 'auth' || kind === 'network' || kind === 'engine') return kind
  const message = error instanceof Error ? error.message : String(error ?? '')
  return classifyAdapterError(message)
}

export function withoutEmpty<T extends object>(value: T): T {
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) result[key] = item
  }
  return result as T
}

export function renderFallbackExport(
  meta: ChatMeta,
  messages: readonly ChatMessage[],
  format: 'markdown' | 'json',
): { content: string; mime: string } {
  if (format === 'json') {
    return {
      content: JSON.stringify(
        {
          chatId: meta.chatId,
          engine: meta.engine,
          cwd: meta.cwd,
          title: meta.title,
          messages,
        },
        null,
        2,
      ),
      mime: 'application/json; charset=utf-8',
    }
  }
  const title = meta.title ?? meta.chatId
  const sections = [`# ${title}\n`]
  for (const message of messages) {
    const heading = message.role === 'user' ? '## 用户' : '## 助手'
    sections.push(`${heading}\n\n${message.text}\n`)
  }
  return { content: sections.join('\n'), mime: 'text/markdown; charset=utf-8' }
}

export async function collectChatLogDiff(
  root: string,
  chatId: string,
  scope: 'turn' | 'chat',
  messageId?: string,
): Promise<{ patch: string; added: number; removed: number; truncated?: boolean }> {
  const log = await readChatLog(root, chatId)
  let startSeq = 0
  let endSeq = Number.POSITIVE_INFINITY
  if (scope === 'turn') {
    const userEntries = log.events.filter(
      entry => entry.event.type === 'message' && entry.event.message.role === 'user',
    )
    if (messageId !== undefined) {
      const index = userEntries.findIndex(
        entry => entry.event.type === 'message' && entry.event.message.id === messageId,
      )
      if (index >= 0) {
        startSeq = userEntries[index]!.seq
        const next = userEntries[index + 1]
        if (next !== undefined) endSeq = next.seq
      }
    } else if (userEntries.length > 0) {
      startSeq = userEntries[userEntries.length - 1]!.seq
    }
  }
  const byPath = new Map<string, { added: number; removed: number; patch?: string }>()
  for (const entry of log.events) {
    if (entry.seq < startSeq || entry.seq >= endSeq) continue
    if (entry.event.type !== 'file_diff') continue
    byPath.set(entry.event.path, {
      added: entry.event.added,
      removed: entry.event.removed,
      ...(entry.event.patch !== undefined ? { patch: entry.event.patch } : {}),
    })
  }
  let added = 0
  let removed = 0
  const patches: string[] = []
  for (const [path, diff] of byPath) {
    added += diff.added
    removed += diff.removed
    if (diff.patch !== undefined && diff.patch.length > 0) {
      patches.push(`--- a/${path}\n+++ b/${path}\n${diff.patch}`)
    } else {
      patches.push(`--- a/${path}\n+++ b/${path}\n@@ +${diff.added} -${diff.removed} @@`)
    }
  }
  const rawPatch = patches.join('\n')
  const truncated = rawPatch.length > MAX_CHAT_TEXT_CHARS
  return {
    patch: rawPatch.slice(0, MAX_CHAT_TEXT_CHARS),
    added,
    removed,
    ...(truncated ? { truncated: true } : {}),
  }
}
