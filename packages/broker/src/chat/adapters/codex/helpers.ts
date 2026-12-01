import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import type {
  ChatCatalogCommand,
  ChatCatalogSkill,
  ChatMode,
  ChatQuestion,
} from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import { isRecord, nonNegativeInt } from '../shared/parse.js'

export const CODEX_APP_SERVER_ARGS = ['app-server', '--listen', 'stdio://']
export const CLIENT_INFO = { name: 'starhive', version: '0.1.0' } as const
export const REQUEST_TIMEOUT_MS = 15_000
export const SKILLS_TIMEOUT_MS = 3_000
export const CLOSE_GRACE_MS = 2_000
export const SIGTERM_GRACE_MS = 1_000
export const SECRET_MIN_LENGTH = 8
export const STDERR_TAIL_CHARS = 4_096
export const SUMMARY_LIMIT = 200

export const CODEX_FEATURES = [
  'commands',
  'skills',
  'compact',
  'compaction',
  'question',
  'todo',
  'usage',
  'toolOutput',
  'mentions',
  'subagents',
  'childHistory',
  'fork',
  'interrupt',
  'setModel',
  'reasoningEnd',
  'steer',
  'queue',
  'queueCancel',
  'mcpStatus',
  'mcpControl',
  'shell',
  'export',
  'stopTask',
] as const
export const CODEX_QUEUE_PREVIEW_LIMIT = 500
export const USER_INPUT_REQUEST = 'item/tool/requestUserInput'

export interface CodexPendingQuestion {
  id: string | number
  questions: ChatQuestion[]
  /** ChatQuestion.key → Codex 原生 question.id。 */
  keyToNativeId: Map<string, string>
}

export const CODEX_BUILTIN_COMMANDS: readonly ChatCatalogCommand[] = [
  { name: 'compact', description: '压缩当前对话上下文', source: 'builtin' },
  { name: 'review', description: '审查当前工作区改动或指定目标', source: 'builtin', args: '[说明或目标]' },
]

export interface CodexSkillEntry {
  name: string
  path: string
  description?: string
  source?: ChatCatalogSkill['source']
}

export const COMMAND_APPROVAL = 'item/commandExecution/requestApproval'
export const FILE_APPROVAL = 'item/fileChange/requestApproval'
export const LEGACY_EXEC_APPROVAL = 'execCommandApproval'
export const LEGACY_PATCH_APPROVAL = 'applyPatchApproval'

export interface ModeSettings {
  approvalPolicy: 'on-request' | 'never'
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  sandboxPolicy: Record<string, unknown>
}

/** 协议层三种 Codex 模式 → app-server 的审批策略与沙箱。 */
export const MODE_SETTINGS: Record<'read-only' | 'auto' | 'full-access', ModeSettings> = {
  'read-only': {
    approvalPolicy: 'on-request',
    sandbox: 'read-only',
    sandboxPolicy: { type: 'readOnly', networkAccess: false },
  },
  auto: {
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
  },
  'full-access': {
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
    sandboxPolicy: { type: 'dangerFullAccess' },
  },
}

export async function referencesModelCatalog(configDir: string): Promise<boolean> {
  try {
    const toml = await readFile(join(configDir, 'config.toml'), 'utf8')
    return /^\s*model_catalog_json\s*=/m.test(toml)
  } catch {
    return false
  }
}

export function modeSettings(mode: ChatMode): ModeSettings {
  if (mode === 'read-only' || mode === 'auto' || mode === 'full-access') {
    return MODE_SETTINGS[mode]
  }
  throw new Error(`mode ${mode} is not supported by codex`)
}

export interface CodexTokenBucket {
  inputTokens: number
  outputTokens: number
  thinkingTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
}

export interface CodexTokenUsageParsed {
  last?: CodexTokenBucket
  total?: CodexTokenBucket
  limitTokens?: number
}

function nonNegIntField(value: unknown): number {
  return nonNegativeInt(value) ?? 0
}

function parseTokenBucket(src: Record<string, unknown>): CodexTokenBucket {
  const inputTokens = nonNegIntField(src.inputTokens)
  const outputTokens = nonNegIntField(src.outputTokens)
  const thinkingTokens = nonNegIntField(src.reasoningOutputTokens)
  const cacheReadTokens = nonNegIntField(src.cachedInputTokens)
  const cacheWriteTokens = nonNegIntField(src.cacheWriteInputTokens)
  const rawTotal = nonNegIntField(src.totalTokens)
  const totalTokens =
    rawTotal > 0 ? rawTotal : inputTokens + outputTokens + thinkingTokens + cacheReadTokens + cacheWriteTokens
  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
  }
}

function parseRolloutTokenBucket(src: Record<string, unknown>): CodexTokenBucket {
  const inputTokens = nonNegIntField(src.input_tokens)
  const outputTokens = nonNegIntField(src.output_tokens)
  const thinkingTokens = nonNegIntField(src.reasoning_output_tokens)
  const cacheReadTokens = nonNegIntField(src.cached_input_tokens)
  const cacheWriteTokens = nonNegIntField(src.cache_write_input_tokens)
  const rawTotal = nonNegIntField(src.total_tokens)
  const totalTokens =
    rawTotal > 0 ? rawTotal : inputTokens + outputTokens + thinkingTokens + cacheReadTokens + cacheWriteTokens
  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
  }
}

export function zeroCodexTokenBucket(): CodexTokenBucket {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  }
}

/** 计算两个累计桶之间的本轮增量（按字段截断为 >= 0，防止异常倒退出现负数）。 */
export function diffCodexTokenBucket(
  current: CodexTokenBucket,
  previous: CodexTokenBucket,
): CodexTokenBucket {
  const inputTokens = Math.max(0, current.inputTokens - previous.inputTokens)
  const outputTokens = Math.max(0, current.outputTokens - previous.outputTokens)
  const thinkingTokens = Math.max(0, current.thinkingTokens - previous.thinkingTokens)
  const cacheReadTokens = Math.max(0, current.cacheReadTokens - previous.cacheReadTokens)
  const cacheWriteTokens = Math.max(0, current.cacheWriteTokens - previous.cacheWriteTokens)
  const rawTotal = Math.max(0, current.totalTokens - previous.totalTokens)
  const totalTokens =
    rawTotal > 0 ? rawTotal : inputTokens + outputTokens + thinkingTokens + cacheReadTokens + cacheWriteTokens
  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
  }
}

const MAX_CODEX_ROLLOUT_BYTES = 64 * 1024 * 1024

/**
 * 读取 Codex 子线程 rollout JSONL 中最新一条 `event_msg(token_count).info.total_token_usage`。
 * 当 app-server 未向客户端转发子线程 `thread/tokenUsage/updated` 通知时，用作兜底对账来源。
 */
export async function readCodexRolloutTokenUsage(
  rolloutPath: string,
): Promise<CodexTokenBucket | null> {
  if (rolloutPath.length === 0) return null
  try {
    const info = await stat(rolloutPath)
    if (!info.isFile() || info.size === 0 || info.size > MAX_CODEX_ROLLOUT_BYTES) return null
    const content = await readFile(rolloutPath, 'utf8')
    const lines = content.split('\n')
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]
      if (line === undefined || !line.includes('"token_count"')) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (!isRecord(parsed) || parsed.type !== 'event_msg') continue
      const payload = isRecord(parsed.payload) ? parsed.payload : null
      if (payload === null || payload.type !== 'token_count') continue
      const tokenInfo = isRecord(payload.info) ? payload.info : null
      const total = tokenInfo !== null && isRecord(tokenInfo.total_token_usage)
        ? tokenInfo.total_token_usage
        : null
      if (total === null) continue
      const bucket = parseRolloutTokenBucket(total)
      if (bucket.totalTokens > 0) return bucket
    }
    return null
  } catch {
    return null
  }
}

/** 计算单轮结算时的 usage 事件（与已提交累计桶做增量差值）。 */
export function buildCodexTurnUsageEvent(
  parsed: CodexTokenUsageParsed,
  committedTotal: CodexTokenBucket | null,
  model: string | undefined,
): { event?: Extract<AdapterEvent, { type: 'usage' }>; nextCommitted: CodexTokenBucket | null } {
  const turn =
    committedTotal !== null &&
    parsed.total !== undefined &&
    parsed.total.totalTokens >= committedTotal.totalTokens
      ? diffCodexTokenBucket(parsed.total, committedTotal)
      : (parsed.last ?? parsed.total)
  const usedTokens = (parsed.last ?? parsed.total)?.totalTokens
  const context =
    usedTokens !== undefined || parsed.limitTokens !== undefined
      ? {
          usedTokens: usedTokens ?? 0,
          ...(parsed.limitTokens !== undefined ? { limitTokens: parsed.limitTokens } : {}),
        }
      : undefined
  const event: Extract<AdapterEvent, { type: 'usage' }> | undefined =
    turn !== undefined && turn.totalTokens > 0
      ? {
          type: 'usage',
          turn,
          ...(context !== undefined ? { context } : {}),
          ...(model !== undefined ? { model } : {}),
        }
      : undefined
  return {
    ...(event !== undefined ? { event } : {}),
    nextCommitted: parsed.total ?? committedTotal,
  }
}

/**
 * 解析 Codex app-server `thread/tokenUsage/updated` 通知。
 * - `last` 对应最近一次请求；`total` 为线程累计。
 * - `cachedInputTokens` 按 prompt cache 命中映射为 `cacheReadTokens`；Codex 不提供 cacheWrite。
 */
export function parseCodexTokenUsage(params: unknown): CodexTokenUsageParsed | null {
  if (!isRecord(params)) return null
  const tokenUsage = isRecord(params.tokenUsage) ? params.tokenUsage : params
  const last = isRecord(tokenUsage.last) ? parseTokenBucket(tokenUsage.last) : undefined
  const total = isRecord(tokenUsage.total) ? parseTokenBucket(tokenUsage.total) : undefined
  if (last === undefined && total === undefined) return null

  const limitRaw = tokenUsage.modelContextWindow
  const limitTokens =
    typeof limitRaw === 'number' && Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.floor(limitRaw)
      : undefined

  return {
    ...(last !== undefined ? { last } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(limitTokens !== undefined ? { limitTokens } : {}),
  }
}
