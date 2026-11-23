import { MAX_CHAT_TEXT_CHARS, type ChatMessage, type ChatQuestion } from '@starhive/protocol'

import { ChatOpError } from '../errors.js'
import { readChatLog, type ChatMeta } from '../log.js'

export function nowIso(): string {
  return new Date().toISOString()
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

/** 适配器 start 失败可带 `kind`（如 OpencodeStartError）；否则按引擎错误处理。 */
export function startErrorKind(error: unknown): 'auth' | 'network' | 'engine' {
  const kind = (error as { kind?: unknown } | null)?.kind
  return kind === 'auth' || kind === 'network' ? kind : 'engine'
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
