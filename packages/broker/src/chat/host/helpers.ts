import { mkdir } from 'node:fs/promises'

import { MAX_CHAT_TEXT_CHARS, type ChatMessage, type ChatQuestion } from '@starhive/protocol'

import { classifyAdapterError } from '../adapters/shared/errors.js'
import type { AdapterHostApi, EngineRuntime, EngineStartOptions } from '../contracts.js'
import { ChatOpError } from '../errors.js'
import {
  chatPaths,
  ensureOpencodeFamilyDir,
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
  const { root, meta, state, runtime, signal, host, persistMetaInBarrier } = params
  let familyDir: string | undefined
  if (meta.engine === 'opencode') {
    const familyRoot = meta.familyRoot ?? meta.chatId
    if (meta.familyRoot === undefined) {
      meta.familyRoot = familyRoot
      await persistMetaInBarrier()
    }
    familyDir = await ensureOpencodeFamilyDir(root, familyRoot)
  }
  const planDir = chatPaths(root, meta.chatId).planDir
  await mkdir(planDir, { recursive: true, mode: 0o700 })
  return {
    chatId: meta.chatId,
    cwd: meta.cwd,
    mode: meta.mode,
    runtime,
    planDir,
    ...(meta.resumeId !== undefined ? { resumeId: meta.resumeId } : {}),
    ...(familyDir !== undefined ? { familyDir } : {}),
    ...(meta.forkFrom !== undefined ? { forkFrom: meta.forkFrom } : {}),
    ...(state.model?.model !== undefined ? { model: state.model.model } : {}),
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
