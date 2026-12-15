import {
  MEMORY_CORE_RULES_MAX_COUNT,
  MEMORY_CORE_RULE_MAX_CHARS,
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_LAYER0_TOTAL_MAX_BYTES,
  type BotKind,
  type MemoryScopeKind,
  type MemoryTopicMeta,
  type MemoryTopicOrigin,
} from '@starhive/protocol'

export interface ProjectMemoryOverview {
  projectPath: string
  topicSlugs: readonly string[]
  totalBytes: number
}

const ORIGIN_WEIGHT: Readonly<Record<MemoryTopicOrigin, number>> = {
  explicit: 0,
  mixed: 1,
  inferred: 2,
}

function oneLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/[\r\n]+/g, ' ').trim()
  return collapsed.length <= maxChars ? collapsed : `${collapsed.slice(0, Math.max(0, maxChars - 1))}…`
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  if (maxBytes <= 0) return ''
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return text.slice(0, low)
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)}KB`
  }
  return `${bytes}B`
}

/**
 * 确定性排序：优先按 origin 权重（explicit > mixed > inferred），同级按 slug 字母序。
 * 不含时间戳或 hits 计数，确保跨多轮对话字节 100% 稳定以吃满 Prompt Cache。
 */
export function sortTopicsDeterministically(topics: readonly MemoryTopicMeta[]): MemoryTopicMeta[] {
  return [...topics].sort((a, b) => {
    const originDiff = ORIGIN_WEIGHT[a.origin] - ORIGIN_WEIGHT[b.origin]
    if (originDiff !== 0) return originDiff
    return a.slug.localeCompare(b.slug)
  })
}

/**
 * 根据 coreRules 与 topics 确定性渲染单个作用域的 L0 `INDEX.md`。
 * 严格遵守作用域字节预算（global/bot ≤ 1536B, project ≤ 1024B），超出时自动折叠提示。
 */
export function renderScopeIndexMd(input: {
  scopeKind: MemoryScopeKind
  coreRules?: readonly string[]
  topics: readonly MemoryTopicMeta[]
  /** 可选：若调用方（如 Dreaming 引擎）已按衰减分预排序，设为 true 保留传入顺序。 */
  preserveOrder?: boolean
  maxBytes?: number
}): string {
  const maxBytes = input.maxBytes ?? MEMORY_INDEX_MAX_BYTES[input.scopeKind]
  const rules = (input.coreRules ?? [])
    .map(r => oneLine(r, MEMORY_CORE_RULE_MAX_CHARS))
    .filter(r => r.length > 0)
    .slice(0, MEMORY_CORE_RULES_MAX_COUNT)
  const orderedTopics =
    input.preserveOrder === true ? [...input.topics] : sortTopicsDeterministically(input.topics)

  if (rules.length === 0 && orderedTopics.length === 0) {
    return ''
  }

  const lines: string[] = []
  if (rules.length > 0) {
    lines.push('### 核心偏好')
    for (const rule of rules) {
      lines.push(`- ${rule}`)
    }
  }

  if (orderedTopics.length > 0) {
    if (lines.length > 0) lines.push('')
    lines.push('### 主题索引')

    const prefix = `${lines.join('\n')}\n`
    const overflowReserve = Buffer.byteLength(
      '\n（另有 99 个低频主题，可按需调用 memory_list 查看）',
      'utf8',
    )
    let current = prefix
    let included = 0

    for (let i = 0; i < orderedTopics.length; i += 1) {
      const topic = orderedTopics[i]!
      const summary = oneLine(topic.summary, 120)
      const line = `- \`${topic.slug}\` — ${oneLine(topic.title, 48)}: ${summary}`
      const candidate = `${current}${included > 0 ? '\n' : ''}${line}`
      const hasMoreAfter = i < orderedTopics.length - 1
      const effectiveLimit = hasMoreAfter ? maxBytes - overflowReserve : maxBytes

      if (Buffer.byteLength(candidate, 'utf8') <= effectiveLimit) {
        current = candidate
        included += 1
      } else {
        break
      }
    }

    const remaining = orderedTopics.length - included
    if (remaining > 0) {
      const notice = `（另有 ${remaining} 个低频主题，可按需调用 memory_list 查看）`
      const withNotice = `${current}${included > 0 ? '\n' : ''}${notice}`
      return truncateUtf8Bytes(withNotice, maxBytes).trimEnd()
    }
    return truncateUtf8Bytes(current, maxBytes).trimEnd()
  }

  return truncateUtf8Bytes(lines.join('\n'), maxBytes).trimEnd()
}

/**
 * 渲染本机托管项目的紧凑 1 行目录表（按路径字母序确定性排序，最多列 12 个项目）。
 */
export function renderProjectDirectoryLines(
  projects: readonly ProjectMemoryOverview[],
  maxProjects = 12,
): string {
  const nonEmpty = projects
    .filter(p => p.topicSlugs.length > 0)
    .sort((a, b) => a.projectPath.localeCompare(b.projectPath))
  if (nonEmpty.length === 0) return ''

  const visible = nonEmpty.slice(0, maxProjects)
  const lines = visible.map(p => {
    const slugs = [...p.topicSlugs].sort((a, b) => a.localeCompare(b)).join(', ')
    return `- project:${p.projectPath} (${p.topicSlugs.length} topics, ${formatByteSize(p.totalBytes)}): ${slugs}`
  })
  if (nonEmpty.length > maxProjects) {
    lines.push(`- （另有 ${nonEmpty.length - maxProjects} 个项目含长期记忆，可调用 memory_list 查看）`)
  }
  return lines.join('\n')
}

/**
 * 拼装 Layer 0 固定索引块（总硬上限 3072 bytes，零时间戳、零 hits，确保跨轮次字节 100% 稳定）：
 * 1. `global/INDEX.md`（≤ 1.5KB）
 * 2. 若为非 `host` Bot，附 `bots/<botId>/INDEX.md`（≤ 1.5KB）
 * 3. 本机托管项目的紧凑 1 行目录表
 */
export function buildLayer0MemoryProjection(input: {
  globalIndexMd: string
  botIndexMd?: string
  botKind?: BotKind
  projects?: readonly ProjectMemoryOverview[]
  maxTotalBytes?: number
}): string {
  const maxTotalBytes = input.maxTotalBytes ?? MEMORY_LAYER0_TOTAL_MAX_BYTES
  const sections: string[] = []

  const globalTrimmed = input.globalIndexMd.trim()
  if (globalTrimmed.length > 0) {
    const title =
      input.botKind === 'scenario'
        ? '## 全局长期记忆索引 (global · 只读)'
        : '## 全局长期记忆索引 (global)'
    sections.push(`${title}\n${truncateUtf8Bytes(globalTrimmed, MEMORY_INDEX_MAX_BYTES.global)}`)
  }

  const botTrimmed = (input.botIndexMd ?? '').trim()
  if (botTrimmed.length > 0 && input.botKind !== undefined && input.botKind !== 'host') {
    const title =
      input.botKind === 'starhive'
        ? '## Meta-Bot 专属记忆索引 (bot)'
        : '## Bot 专属记忆索引 (bot)'
    sections.push(`${title}\n${truncateUtf8Bytes(botTrimmed, MEMORY_INDEX_MAX_BYTES.bot)}`)
  }

  const projectLines = renderProjectDirectoryLines(input.projects ?? [])
  if (projectLines.length > 0) {
    sections.push(
      `## 托管项目记忆索引（按需调用 memory_read("project:<path>/<slug>") 探索）\n${projectLines}`,
    )
  }

  if (sections.length === 0) return ''
  return truncateUtf8Bytes(sections.join('\n\n'), maxTotalBytes).trimEnd()
}
