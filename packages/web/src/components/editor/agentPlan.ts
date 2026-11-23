import type { ChatItem, ChatToolItem } from '../../state/chatStore'

export interface AgentPlanSummary {
  toolId: string
  title: string
  steps: string[]
  status: ChatToolItem['status']
  filePath?: string
}

export interface AgentPlanArtifact {
  path: string
  name: string
  summary?: string
  /** 当产物标记 RequestFeedback 且之后没有更新的用户回复时为 true。 */
  awaitingFeedback: boolean
  toolId: string
}

export interface ExtractedAgentPlan {
  latestPlan?: AgentPlanSummary
  artifacts: AgentPlanArtifact[]
}

const PLAN_TOOL_NAMES = new Set(['exit_plan_mode', 'exitplanmode', 'update_plan'])
const DOC_TOOL_NAMES = new Set(['write_file', 'edit_file', 'write', 'edit', 'create_file'])
const CLAUDE_PLAN_PATH_RE = /(?:^|\/)\.claude\/plans\/[^/]+\.md$/i
const BRAIN_ARTIFACT_PATH_RE = /(?:^|\/)brain\/[^/]+\/[^/]+\.md$/i
const MAX_PLAN_STEPS = 6
const MAX_ARTIFACTS = 6
const MAX_STEP_CHARS = 120

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseInputJson(input: string | undefined): Record<string, unknown> | null {
  if (input === undefined || input.length === 0) return null
  try {
    const parsed: unknown = JSON.parse(input)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function stringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function cleanStepText(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(?:\d+[.)]|[-*+])\s+/, '')
    .replace(/^\[[ xX/\-]?\]\s*/, '')
    .replace(/^\*\*([^*]+)\*\*/, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length <= MAX_STEP_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_STEP_CHARS - 1)}…`
}

function extractPlanMarkdownSummary(
  toolId: string,
  status: ChatToolItem['status'],
  markdown: string | undefined,
  filePath: string | undefined,
): AgentPlanSummary {
  if (markdown === undefined || markdown.trim().length === 0) {
    return {
      toolId,
      title: '执行计划',
      steps: [],
      status,
      ...(filePath === undefined ? {} : { filePath }),
    }
  }

  const lines = markdown.split(/\r?\n/)
  let title: string | undefined
  const h2Steps: string[] = []
  const h3Steps: string[] = []
  const listSteps: string[] = []

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue

    const h1Match = /^#\s+(.+)$/.exec(trimmed)
    if (h1Match?.[1] !== undefined) {
      title ??= cleanStepText(h1Match[1])
      continue
    }

    const h2Match = /^##\s+(.+)$/.exec(trimmed)
    if (h2Match?.[1] !== undefined) {
      const cleaned = cleanStepText(h2Match[1])
      if (cleaned.length > 0) {
        title ??= cleaned
        h2Steps.push(cleaned)
      }
      continue
    }

    const h3Match = /^###\s+(.+)$/.exec(trimmed)
    if (h3Match?.[1] !== undefined) {
      const cleaned = cleanStepText(h3Match[1])
      if (cleaned.length > 0) h3Steps.push(cleaned)
      continue
    }

    const listMatch = /^(?:\d+[.)]|[-*+]\s+\[[ xX/\-]?\])\s+(.+)$/.exec(trimmed)
    if (listMatch?.[1] !== undefined) {
      const cleaned = cleanStepText(listMatch[1])
      if (cleaned.length > 0) listSteps.push(cleaned)
    }
  }

  if (title === undefined) {
    const firstNonEmpty = lines.map(line => cleanStepText(line)).find(line => line.length > 0)
    title = firstNonEmpty ?? '执行计划'
  }

  const primaryH2 = h2Steps.filter(step => !/^(?:re-plan if|回退|pitfalls to watch|scope guard)/i.test(step))
  const chosenH2 = primaryH2.length > 0 ? primaryH2 : h2Steps
  const stepsSource =
    chosenH2.length > 0 ? chosenH2 : h3Steps.length > 0 ? h3Steps : listSteps

  return {
    toolId,
    title,
    steps: stepsSource.slice(0, MAX_PLAN_STEPS),
    status,
    ...(filePath === undefined ? {} : { filePath }),
  }
}

function fileNameOf(path: string): string {
  const normalized = path.replace(/\/+$/, '')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}

interface TrackedArtifact {
  path: string
  name: string
  summary?: string
  requestFeedback: boolean
  itemIndex: number
  toolId: string
}

/**
 * 从对话消息流抽取最新的结构化执行计划（如 Antigravity `exit_plan_mode` / Codex `update_plan`）
 * 与用户可见的计划/设计文档产物（`ArtifactMetadata.UserFacing`、`.claude/plans` 与 `brain` 下的 Markdown 文档）。
 */
export function extractAgentPlan(items: readonly ChatItem[]): ExtractedAgentPlan {
  let lastUserIndex = -1
  let latestPlan: AgentPlanSummary | undefined
  const artifactMap = new Map<string, TrackedArtifact>()

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!
    if (item.kind === 'user') {
      lastUserIndex = index
      continue
    }
    if (item.kind !== 'tool' || item.parentId !== undefined) continue

    const normalizedName = item.name.toLowerCase().replace(/[^a-z0-9_]/g, '')
    if (PLAN_TOOL_NAMES.has(normalizedName)) {
      const parsed = parseInputJson(item.input)
      const markdown =
        parsed === null ? undefined : stringField(parsed, ['plan', 'Plan', 'content'])
      const filePath =
        parsed === null ? undefined : stringField(parsed, ['filePath', 'file_path', 'path', 'Path'])
      latestPlan = extractPlanMarkdownSummary(item.toolId, item.status, markdown, filePath)
      continue
    }

    if (!DOC_TOOL_NAMES.has(normalizedName)) continue
    const parsed = parseInputJson(item.input)
    const detailPath =
      item.detail !== undefined && 'path' in item.detail && typeof item.detail.path === 'string'
        ? item.detail.path
        : undefined
    const path =
      (parsed === null ? undefined : stringField(parsed, ['Path', 'path', 'file_path', 'TargetFile'])) ??
      detailPath
    if (path === undefined || !/\.md$/i.test(path) || path.includes('/scratch/')) continue

    const rawMeta = parsed?.['ArtifactMetadata']
    const meta = isRecord(rawMeta) ? rawMeta : undefined
    const isExplicitNonUserFacing = meta !== undefined && meta['UserFacing'] === false
    if (isExplicitNonUserFacing) continue

    const isUserFacingMeta = meta !== undefined && meta['UserFacing'] === true
    const isConventionDoc = CLAUDE_PLAN_PATH_RE.test(path) || BRAIN_ARTIFACT_PATH_RE.test(path)
    if (!isUserFacingMeta && !isConventionDoc) continue

    const existing = artifactMap.get(path)
    const summaryText =
      meta !== undefined ? stringField(meta, ['Summary']) : existing?.summary
    const requestFeedback =
      meta !== undefined && typeof meta['RequestFeedback'] === 'boolean'
        ? meta['RequestFeedback'] === true
        : (existing?.requestFeedback ?? false)

    artifactMap.set(path, {
      path,
      name: fileNameOf(path),
      ...(summaryText === undefined ? {} : { summary: summaryText }),
      requestFeedback,
      itemIndex: index,
      toolId: item.toolId,
    })
  }

  const artifacts: AgentPlanArtifact[] = [...artifactMap.values()]
    .sort((a, b) => b.itemIndex - a.itemIndex)
    .slice(0, MAX_ARTIFACTS)
    .map(entry => ({
      path: entry.path,
      name: entry.name,
      ...(entry.summary === undefined ? {} : { summary: entry.summary }),
      awaitingFeedback: entry.requestFeedback && entry.itemIndex > lastUserIndex,
      toolId: entry.toolId,
    }))

  return {
    ...(latestPlan === undefined ? {} : { latestPlan }),
    artifacts,
  }
}
