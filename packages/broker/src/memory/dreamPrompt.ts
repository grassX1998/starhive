import {
  MEMORY_DREAM_MAX_OPS,
  MEMORY_DREAM_TOPIC_BODY_MAX_BYTES,
  memoryDreamPatchSchema,
  type HostAgentTranscriptEntry,
  type MemoryDreamPatch,
  type MemoryInboxEntry,
  type MemoryScopeKind,
  type MemoryTopicMeta,
  type MemoryTopicRecord,
} from '@starhive/protocol'

import { formatMemoryUri, type MemoryScopeRef } from './paths.js'
import { isTaintedInboxEntry, isTaintedTranscriptEntry, sanitizeMemoryText } from './sanitize.js'

export const MAX_DREAM_INGEST_CHARS = 12_000
export const MAX_DREAM_RELATED_TOPICS = 4

export interface DreamCompressionSpanInput {
  startSeq: number
  endSeq: number
  summary: string
}

export interface DreamArchiveDigestInput {
  kind: string
  at: string
  refId?: string
  projectPath?: string
  line: string
}

export interface DreamPromptScopeSnapshot {
  scope: MemoryScopeRef
  indexMd: string
  topics: readonly MemoryTopicMeta[]
  readTopic: (slug: string) => MemoryTopicRecord | null
}

export const DREAM_SYSTEM_PROMPT = `你是 Starhive 后台无感长期记忆巩固引擎（Dreaming）。
你的任务是从脱敏后的增量对话、显式/隐式笔记和已完成任务摘要中，提炼真正具有跨会话长期复用价值的稳定知识，并输出严格 JSON Patch。

硬性红线：
1. 宁缺毋滥：闲聊、一次性 bug 排查过程、临时报错栈、PR/Issue 编号、临时状态变更，一律忽略；若无长期价值，输出 {"noop": true, "ops": [], "dreamSummary": "无新增长期记忆"}。
2. 覆盖旧矛盾（Supersede）：若新事实推翻旧规则（路径变更、架构迁移、用户改变偏好），直接用 upsert_topic 覆写对应 topic，严禁新旧并存。
3. 禁止元告警：严禁写入"记忆为空""建议复盘"等系统自指描述。
4. 绝对日期归一化：将"昨天/上周/最近"按给定当前日期归一化为 YYYY-MM-DD。
5. 严格容量约束：单次 ops 不超过 ${MEMORY_DREAM_MAX_OPS} 条，单条 body 不超过 ${MEMORY_DREAM_TOPIC_BODY_MAX_BYTES} 字节，slug 必须匹配 ^[a-z0-9][a-z0-9-]{1,47}$。
6. 权限边界：仅向允许写入的作用域输出 ops；严禁输出任何密钥、Token、密码或私密路径。

输出格式（仅输出合法 JSON，不要附带额外解释）：
{
  "noop": false,
  "coreRules": ["可选：仅当核心偏好发生变化时返回，最多5条，每条<=120字"],
  "ops": [
    {
      "op": "upsert_topic",
      "scope": "global" | "bot" | "project",
      "projectPath": "仅当 scope=project 时必填，必须来自允许的项目列表",
      "slug": "kebab-case-slug",
      "title": "简短标题",
      "summary": "一句话摘要（<=120字）",
      "origin": "explicit" | "inferred" | "mixed",
      "confidence": 0.9,
      "ttlDays": null,
      "body": "简洁 Markdown 要点正文"
    },
    {
      "op": "delete_topic",
      "scope": "global" | "bot" | "project",
      "projectPath": "仅当 scope=project 时必填",
      "slug": "obsolete-slug",
      "reason": "淘汰原因"
    }
  ],
  "dreamSummary": "本次巩固简述（<=200字）"
}`

function formatTranscriptEntryForDream(entry: HostAgentTranscriptEntry): string {
  if (entry.kind === 'user') {
    return `[seq:${entry.seq} user] ${sanitizeMemoryText(entry.text).slice(0, 800)}`
  }
  if (entry.kind === 'assistant') {
    const text = sanitizeMemoryText(entry.text).slice(0, 800)
    return text.length > 0 ? `[seq:${entry.seq} assistant] ${text}` : ''
  }
  if (entry.kind === 'system_event') {
    return `[seq:${entry.seq} event:${entry.source}] ${sanitizeMemoryText(entry.summary).slice(0, 300)}`
  }
  return ''
}

/**
 * Phase 1 增量线索拼装：
 * - 物理剔除所有 tainted transcript 条目与 inbox 条目；
 * - 优先使用已覆盖该 seq 区间的 DCP `compressions.json` 摘要，未覆盖部分取脱敏原文；
 * - 总字符严格控制在 `MAX_DREAM_INGEST_CHARS`（12,000 字符）以内。
 */
export function buildDreamIngestClues(input: {
  entries: readonly HostAgentTranscriptEntry[]
  compressions: readonly DreamCompressionSpanInput[]
  inboxEntries: ReadonlyArray<{ scope: MemoryScopeRef; entry: MemoryInboxEntry }>
  archiveDigests: readonly DreamArchiveDigestInput[]
  afterTranscriptSeq: number
  afterDigestAt?: string
  maxChars?: number
}): {
  text: string
  filteredTaintedCount: number
  cleanInteractionCount: number
  cleanInboxCount: number
  cleanDigestCount: number
} {
  const maxChars = input.maxChars ?? MAX_DREAM_INGEST_CHARS
  const sections: string[] = []
  let filteredTaintedCount = 0
  let cleanInboxCount = 0
  let cleanDigestCount = 0
  let cleanInteractionCount = 0

  // 1. 优先保留 L2 inbox（显式笔记最高优先级）
  const inboxLines: string[] = []
  for (const item of input.inboxEntries) {
    if (isTaintedInboxEntry(item.entry)) {
      filteredTaintedCount += 1
      continue
    }
    cleanInboxCount += 1
    const scopeLabel =
      item.scope.kind === 'project'
        ? `project:${item.scope.projectPath}`
        : item.scope.kind
    const tag = item.entry.explicit ? '[EXPLICIT]' : '[NOTE]'
    const hint = item.entry.topicHint ? ` (hint:${item.entry.topicHint})` : ''
    inboxLines.push(`- ${tag}[${scopeLabel}]${hint} ${sanitizeMemoryText(item.entry.content)}`)
  }
  if (inboxLines.length > 0) {
    sections.push(`### 前台记忆笔记 (L2 Inbox)\n${inboxLines.join('\n')}`)
  }

  // 2. Task 归档里程碑摘要（仅取 kind === 'task'）
  const afterDigestMs = input.afterDigestAt ? Date.parse(input.afterDigestAt) : Number.NEGATIVE_INFINITY
  const digestLines: string[] = []
  for (const digest of input.archiveDigests) {
    if (digest.kind !== 'task') continue
    const ts = Date.parse(digest.at)
    if (Number.isFinite(afterDigestMs) && Number.isFinite(ts) && ts <= afterDigestMs) continue
    const cleanSummary = sanitizeMemoryText(digest.line)
    if (cleanSummary.trim().length === 0) continue
    cleanDigestCount += 1
    const proj = digest.projectPath ? ` [${digest.projectPath}]` : ''
    digestLines.push(`- (${digest.at.slice(0, 10)})${proj} ${cleanSummary.slice(0, 400)}`)
  }
  if (digestLines.length > 0) {
    sections.push(`### 已完成任务里程碑\n${digestLines.join('\n')}`)
  }

  // 3. 增量 transcript（过滤 tainted 后，优先复用 DCP 摘要）
  const newEntries = input.entries.filter(e => e.seq > input.afterTranscriptSeq)
  const taintedSeqs = new Set<number>()
  const cleanEntries: HostAgentTranscriptEntry[] = []
  for (const entry of newEntries) {
    if (isTaintedTranscriptEntry(entry)) {
      taintedSeqs.add(entry.seq)
      filteredTaintedCount += 1
      continue
    }
    cleanEntries.push(entry)
    if (entry.kind === 'user' || entry.kind === 'assistant') {
      cleanInteractionCount += 1
    }
  }

  const transcriptLines: string[] = []
  const coveredSeqs = new Set<number>()
  const relevantSpans = input.compressions
    .filter(span => span.endSeq > input.afterTranscriptSeq)
    .sort((a, b) => a.startSeq - b.startSeq)

  for (const span of relevantSpans) {
    let spanTainted = false
    for (const seq of taintedSeqs) {
      if (seq >= span.startSeq && seq <= span.endSeq) {
        spanTainted = true
        break
      }
    }
    if (spanTainted) continue
    const summary = sanitizeMemoryText(span.summary).trim()
    if (summary.length === 0) continue
    transcriptLines.push(`[DCP摘要 seq:${span.startSeq}-${span.endSeq}] ${summary.slice(0, 1200)}`)
    for (const entry of cleanEntries) {
      if (entry.seq >= span.startSeq && entry.seq <= span.endSeq) {
        coveredSeqs.add(entry.seq)
      }
    }
  }

  for (const entry of cleanEntries) {
    if (coveredSeqs.has(entry.seq)) continue
    const formatted = formatTranscriptEntryForDream(entry)
    if (formatted.length > 0) transcriptLines.push(formatted)
  }

  if (transcriptLines.length > 0) {
    sections.push(`### 增量对话线索\n${transcriptLines.join('\n')}`)
  }

  const joined = sections.join('\n\n')
  const text = joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 16)}\n[...已截断]`
  return {
    text,
    filteredTaintedCount,
    cleanInteractionCount,
    cleanInboxCount,
    cleanDigestCount,
  }
}

function extractKeywords(text: string): Set<string> {
  const matches = text.toLowerCase().match(/[a-z0-9_-]{3,}|[\u4e00-\u9fa5]{2,}/g) ?? []
  return new Set(matches.slice(0, 200))
}

function scoreTopicRelevance(topic: MemoryTopicMeta, keywords: ReadonlySet<string>): number {
  if (keywords.size === 0) return 0
  const haystack = `${topic.slug} ${topic.title} ${topic.summary}`.toLowerCase()
  let hits = 0
  for (const kw of keywords) {
    if (haystack.includes(kw)) hits += 1
  }
  return hits
}

/**
 * 组装 Phase 2 的 User Prompt：
 * - 当前绝对日期；
 * - 允许写入的作用域及项目列表；
 * - 现有 `INDEX.md` + 全部 topic 目录摘要 + 最多 4 个高相关 topic 完整正文；
 * - Phase 1 脱敏增量线索。
 */
export function buildDreamUserPrompt(input: {
  todayIsoDate: string
  writableScopes: readonly MemoryScopeKind[]
  writableProjects: readonly string[]
  snapshots: readonly DreamPromptScopeSnapshot[]
  ingestText: string
}): string {
  const parts: string[] = [
    `当前日期：${input.todayIsoDate}`,
    `允许写入的作用域：${input.writableScopes.join(', ')}`,
  ]
  if (input.writableProjects.length > 0) {
    parts.push(`允许写入的托管项目：\n${input.writableProjects.map(p => `- ${p}`).join('\n')}`)
  }

  const keywords = extractKeywords(input.ingestText)
  const relatedCandidates: Array<{
    uri: string
    relevance: number
    read: () => MemoryTopicRecord | null
  }> = []

  const catalogLines: string[] = []
  for (const snap of input.snapshots) {
    const scopeLabel =
      snap.scope.kind === 'project' ? `project:${snap.scope.projectPath}` : snap.scope.kind
    if (snap.indexMd.trim().length > 0) {
      catalogLines.push(`#### [${scopeLabel}] INDEX.md\n${snap.indexMd.trim()}`)
    }
    if (snap.topics.length > 0) {
      const list = snap.topics
        .map(t => {
          const uri = formatMemoryUri(snap.scope, t.slug)
          const relevance = scoreTopicRelevance(t, keywords)
          if (relevance > 0) {
            relatedCandidates.push({
              uri,
              relevance,
              read: () => snap.readTopic(t.slug),
            })
          }
          return `- ${uri} (${t.origin}, ${t.updatedAt}): ${t.title} — ${t.summary}`
        })
        .join('\n')
      catalogLines.push(`#### [${scopeLabel}] 现有主题目录\n${list}`)
    }
  }

  if (catalogLines.length > 0) {
    parts.push(`## 当前记忆状态\n${catalogLines.join('\n\n')}`)
  }

  const topRelated = relatedCandidates
    .sort((a, b) => b.relevance - a.relevance || a.uri.localeCompare(b.uri))
    .slice(0, MAX_DREAM_RELATED_TOPICS)
  if (topRelated.length > 0) {
    const relatedBlocks: string[] = []
    for (const item of topRelated) {
      const full = item.read()
      if (full === null) continue
      relatedBlocks.push(
        `#### ${item.uri} (${full.title})\n${sanitizeMemoryText(full.body).slice(0, 2000)}`,
      )
    }
    if (relatedBlocks.length > 0) {
      parts.push(`## 高度相关的现有主题正文（供合并/覆写参考）\n${relatedBlocks.join('\n\n')}`)
    }
  }

  parts.push(`## 增量线索\n${input.ingestText}`)
  return parts.join('\n\n')
}

/** 从 LLM 原始输出中提取 JSON 并通过 `memoryDreamPatchSchema` 严格校验。 */
export function parseDreamPatchResponse(
  rawText: string,
): { ok: true; patch: MemoryDreamPatch } | { ok: false; error: string } {
  const trimmed = rawText.trim()
  if (trimmed.length === 0) {
    return { ok: false, error: 'empty_response' }
  }
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  let jsonCandidate = fenceMatch?.[1]?.trim() ?? trimmed
  if (!jsonCandidate.startsWith('{')) {
    const start = jsonCandidate.indexOf('{')
    const end = jsonCandidate.lastIndexOf('}')
    if (start >= 0 && end > start) {
      jsonCandidate = jsonCandidate.slice(start, end + 1)
    }
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(jsonCandidate)
  } catch (err) {
    return { ok: false, error: `invalid_json: ${String(err)}` }
  }
  const validated = memoryDreamPatchSchema.safeParse(parsedJson)
  if (!validated.success) {
    return {
      ok: false,
      error: validated.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '),
    }
  }
  return { ok: true, patch: validated.data }
}
