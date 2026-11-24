import type { ChatTurnState } from '@starhive/protocol'

import type { ChatItem, ChatToolItem } from '../../state/chatStore'

export interface AgentPlanStepItem {
  id?: string
  text: string
  status: 'pending' | 'in_progress' | 'completed'
}

export interface AgentPlanSummary {
  toolId: string
  title: string
  steps: string[]
  /** 有后续工具活动或运行中时，基于计划目标与工具调用自动追踪出的每步状态。 */
  stepItems?: AgentPlanStepItem[]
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

export interface ExtractAgentPlanOptions {
  turnState?: ChatTurnState
}

const PLAN_TOOL_NAMES = new Set(['exit_plan_mode', 'exitplanmode', 'update_plan'])
const DOC_TOOL_NAMES = new Set(['write_file', 'edit_file', 'write', 'edit', 'create_file'])
const MUTATE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'write',
  'edit',
  'create_file',
  'multiedit',
  'replace_file_content',
  'multi_replace_file_content',
])
const SHELL_TOOL_NAMES = new Set(['run_command', 'bash', 'shell', 'exec_command'])
const CLAUDE_PLAN_PATH_RE = /(?:^|\/)\.claude\/plans\/[^/]+\.md$/i
const BRAIN_ARTIFACT_PATH_RE = /(?:^|\/)brain\/[^/]+\/[^/]+\.md$/i
const META_HEADING_RE =
  /^(?:re-?plan\s+if|回退|pitfalls?\s+to\s+watch|scope\s+guard|注意事项|已知坑点|风险|约束与注意事项|前提与约束)/i
const STEP_HEADING_RE =
  /^(?:step|phase|stage|task|milestone|步骤|阶段|第[一二三四五六七八九十\d]+[步阶段章]|(?:\d+|[一二三四五六七八九十])[.、:：)\s])/i
const VERIFY_STEP_RE = /(?:验证|测试|单测|回归|lint|typecheck|build|test|check|部署|上线)/i
const VERIFY_CMD_RE = /\b(?:vitest|jest|pytest|typecheck|tsc|eslint|lint|build|test)\b/i
const FILE_EXT_RE =
  /\.(?:tsx?|jsx?|mjs|cjs|css|scss|less|json|md|py|go|rs|ya?ml|sh|html|sql|toml)$/i
const MAX_PLAN_STEPS = 12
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
    .replace(/#+\s*$/, '')
    .replace(/^(?:\d+[.)]|[-*+])\s+/, '')
    .replace(/^\[[ xX/\-]?\]\s*/, '')
    .replace(/^\*\*([^*]+)\*\*/, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length <= MAX_STEP_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_STEP_CHARS - 1)}…`
}

interface ParsedPlanSection {
  text: string
  bodyLines: string[]
}

interface ParsedPlanMarkdownResult {
  title: string
  sections: ParsedPlanSection[]
}

function parsePlanMarkdownSections(markdown: string | undefined): ParsedPlanMarkdownResult {
  if (markdown === undefined || markdown.trim().length === 0) {
    return { title: '执行计划', sections: [] }
  }

  const lines = markdown.split(/\r?\n/)
  let title: string | undefined
  const h2Sections: ParsedPlanSection[] = []
  const h3Sections: ParsedPlanSection[] = []
  const listSections: ParsedPlanSection[] = []
  let activeH2: ParsedPlanSection | null = null
  let activeH3: ParsedPlanSection | null = null
  let inFence = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      continue
    }
    if (inFence || trimmed.length === 0) continue

    const h1Match = /^#\s+(.+)$/.exec(trimmed)
    if (h1Match?.[1] !== undefined) {
      title ??= cleanStepText(h1Match[1])
      continue
    }

    const h2Match = /^##\s+(.+)$/.exec(trimmed)
    if (h2Match?.[1] !== undefined) {
      const cleaned = cleanStepText(h2Match[1])
      activeH3 = null
      if (cleaned.length > 0) {
        title ??= cleaned
        activeH2 = { text: cleaned, bodyLines: [] }
        h2Sections.push(activeH2)
      } else {
        activeH2 = null
      }
      continue
    }

    const h3Match = /^###\s+(.+)$/.exec(trimmed)
    if (h3Match?.[1] !== undefined) {
      const cleaned = cleanStepText(h3Match[1])
      if (cleaned.length > 0) {
        activeH3 = { text: cleaned, bodyLines: [] }
        h3Sections.push(activeH3)
      } else {
        activeH3 = null
      }
      continue
    }

    if (activeH2 !== null) activeH2.bodyLines.push(trimmed)
    if (activeH3 !== null) activeH3.bodyLines.push(trimmed)

    const listMatch = /^(?:\d+[.)]|[-*+]\s+\[[ xX/\-]?\])\s+(.+)$/.exec(trimmed)
    if (listMatch?.[1] !== undefined) {
      const cleaned = cleanStepText(listMatch[1])
      if (cleaned.length > 0) listSections.push({ text: cleaned, bodyLines: [trimmed] })
    }
  }

  if (title === undefined) {
    const firstNonEmpty = lines.map(line => cleanStepText(line)).find(line => line.length > 0)
    title = firstNonEmpty ?? '执行计划'
  }

  const primaryH2 = h2Sections.filter(section => !META_HEADING_RE.test(section.text))
  const stepLikeH2 = primaryH2.filter(section => STEP_HEADING_RE.test(section.text))
  const stepLikeH3 = h3Sections.filter(
    section => !META_HEADING_RE.test(section.text) && STEP_HEADING_RE.test(section.text),
  )

  const chosenSections =
    stepLikeH3.length >= 2 && stepLikeH2.length < 2
      ? stepLikeH3
      : primaryH2.length > 0
        ? primaryH2
        : h2Sections.length > 0
          ? h2Sections
          : h3Sections.length > 0
            ? h3Sections
            : listSections

  return {
    title,
    sections: chosenSections.slice(0, MAX_PLAN_STEPS),
  }
}

interface StepTargets {
  files: string[]
  dirs: string[]
  isVerify: boolean
}

function normalizePathToken(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/\/\*\*?$/, '/')
    .replace(/\*+$/, '')
    .toLowerCase()
}

function extractTargetsFromSection(section: ParsedPlanSection): StepTargets {
  const files = new Set<string>()
  const dirs = new Set<string>()
  const combined = [section.text, ...section.bodyLines].join('\n')

  const addCandidate = (rawToken: string): void => {
    const token = rawToken.trim().replace(/[),:;!?'"`]+$/, '').replace(/^['"`(]+/, '')
    if (token.length < 3 || token.includes(' ') || token.includes('://')) return
    const normalized = normalizePathToken(token)
    if (normalized.length < 3) return
    if (normalized.endsWith('/')) {
      const depth = normalized.split('/').filter(Boolean).length
      if (depth >= 2) dirs.add(normalized)
      return
    }
    if (FILE_EXT_RE.test(normalized)) {
      files.add(normalized)
    }
  }

  for (const match of combined.matchAll(/`([^`\n]{2,200})`/g)) {
    const inner = match[1]
    if (inner !== undefined) addCandidate(inner)
  }

  return {
    files: [...files],
    dirs: [...dirs],
    isVerify: VERIFY_STEP_RE.test(section.text),
  }
}

function extractMutationPath(item: ChatItem): string | undefined {
  if (item.kind === 'diff') return item.path
  if (item.kind !== 'tool') return undefined
  const normalizedName = item.name.toLowerCase().replace(/[^a-z0-9_]/g, '')
  if (!MUTATE_TOOL_NAMES.has(normalizedName)) return undefined
  if (item.detail !== undefined && 'path' in item.detail && typeof item.detail.path === 'string') {
    return item.detail.path
  }
  const parsed = parseInputJson(item.input)
  return parsed === null
    ? undefined
    : stringField(parsed, ['Path', 'path', 'file_path', 'TargetFile'])
}

function extractShellCommand(item: ChatItem): string | undefined {
  if (item.kind !== 'tool') return undefined
  const normalizedName = item.name.toLowerCase().replace(/[^a-z0-9_]/g, '')
  if (item.toolKind !== 'shell' && !SHELL_TOOL_NAMES.has(normalizedName)) return undefined
  if (
    item.detail !== undefined &&
    'command' in item.detail &&
    typeof item.detail.command === 'string'
  ) {
    return item.detail.command
  }
  const parsed = parseInputJson(item.input)
  return parsed === null
    ? undefined
    : stringField(parsed, ['CommandLine', 'command', 'cmd'])
}

function fileMatchesTarget(normalizedPath: string, target: string): boolean {
  return normalizedPath === target || normalizedPath.endsWith(`/${target}`)
}

function dirMatchesTarget(normalizedPath: string, dirTarget: string): boolean {
  return normalizedPath.startsWith(dirTarget) || normalizedPath.includes(`/${dirTarget}`)
}

function inferStepItems(
  sections: readonly ParsedPlanSection[],
  items: readonly ChatItem[],
  planItemIndex: number,
  planStatus: ChatToolItem['status'],
  turnState: ChatTurnState | undefined,
): AgentPlanStepItem[] | undefined {
  if (sections.length === 0) return undefined

  const targetsByStep = sections.map(extractTargetsFromSection)
  const touchedTargets = sections.map(() => new Set<string>())
  const lastActivity = sections.map(() => -1)
  let anyMatched = false
  let hasSubsequentTool = false

  for (let idx = planItemIndex + 1; idx < items.length; idx += 1) {
    const item = items[idx]!
    if (item.kind === 'tool') hasSubsequentTool = true

    const mutatedPath = extractMutationPath(item)
    if (mutatedPath !== undefined) {
      const normalized = mutatedPath.replace(/\\/g, '/').toLowerCase()
      // 先尝试精确文件匹配；无精确匹配时再落回目录前缀匹配，避免宽泛目录误伤其他步骤。
      let exactMatched = false
      for (let s = 0; s < targetsByStep.length; s += 1) {
        for (const target of targetsByStep[s]!.files) {
          if (fileMatchesTarget(normalized, target)) {
            touchedTargets[s]!.add(target)
            lastActivity[s] = idx
            exactMatched = true
            anyMatched = true
          }
        }
      }
      if (!exactMatched) {
        for (let s = 0; s < targetsByStep.length; s += 1) {
          for (const dir of targetsByStep[s]!.dirs) {
            if (dirMatchesTarget(normalized, dir)) {
              touchedTargets[s]!.add(dir)
              lastActivity[s] = idx
              anyMatched = true
            }
          }
        }
      }
      continue
    }

    const command = extractShellCommand(item)
    if (command !== undefined && VERIFY_CMD_RE.test(command)) {
      const verifyStepIdx = targetsByStep.findIndex(target => target.isVerify)
      if (verifyStepIdx >= 0 && anyMatched) {
        touchedTargets[verifyStepIdx]!.add('__verify__')
        lastActivity[verifyStepIdx] = idx
      }
    }
  }

  if (!anyMatched) {
    if (turnState === 'running' && planStatus === 'succeeded') {
      return sections.map((section, idx) => ({
        text: section.text,
        status: idx === 0 ? 'in_progress' : 'pending',
      }))
    }
    if (hasSubsequentTool && planStatus === 'succeeded') {
      return sections.map((section, idx) => ({
        text: section.text,
        status: idx === 0 ? 'in_progress' : 'pending',
      }))
    }
    return undefined
  }

  let activeIdx = -1
  let maxActivity = -1
  for (let s = 0; s < lastActivity.length; s += 1) {
    const activity = lastActivity[s]!
    if (activity >= maxActivity && activity >= 0) {
      maxActivity = activity
      activeIdx = s
    }
  }

  return sections.map((section, idx) => {
    const touched = touchedTargets[idx]!.size
    const targetCount = targetsByStep[idx]!.files.length + targetsByStep[idx]!.dirs.length
    if (idx < activeIdx) {
      if (touched > 0 || targetCount === 0) {
        return { text: section.text, status: 'completed' }
      }
      return { text: section.text, status: 'pending' }
    }
    if (idx === activeIdx) {
      if (turnState === 'running') {
        return { text: section.text, status: 'in_progress' }
      }
      const allTargetsTouched = targetCount > 0 && touched >= targetCount
      const isFinalStep = idx === sections.length - 1
      return {
        text: section.text,
        status: isFinalStep || allTargetsTouched ? 'completed' : 'in_progress',
      }
    }
    if (touched > 0) {
      const allTargetsTouched = targetCount > 0 && touched >= targetCount
      return {
        text: section.text,
        status: turnState !== 'running' && allTargetsTouched ? 'completed' : 'in_progress',
      }
    }
    return { text: section.text, status: 'pending' }
  })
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
export function extractAgentPlan(
  items: readonly ChatItem[],
  options?: ExtractAgentPlanOptions,
): ExtractedAgentPlan {
  let lastUserIndex = -1
  let latestPlanMatch:
    | {
        itemIndex: number
        toolId: string
        status: ChatToolItem['status']
        markdown?: string
        filePath?: string
      }
    | undefined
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
      latestPlanMatch = {
        itemIndex: index,
        toolId: item.toolId,
        status: item.status,
        ...(markdown === undefined ? {} : { markdown }),
        ...(filePath === undefined ? {} : { filePath }),
      }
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

  let latestPlan: AgentPlanSummary | undefined
  if (latestPlanMatch !== undefined) {
    const parsedPlan = parsePlanMarkdownSections(latestPlanMatch.markdown)
    const stepItems = inferStepItems(
      parsedPlan.sections,
      items,
      latestPlanMatch.itemIndex,
      latestPlanMatch.status,
      options?.turnState,
    )
    latestPlan = {
      toolId: latestPlanMatch.toolId,
      title: parsedPlan.title,
      steps: parsedPlan.sections.map(section => section.text),
      ...(stepItems === undefined ? {} : { stepItems }),
      status: latestPlanMatch.status,
      ...(latestPlanMatch.filePath === undefined ? {} : { filePath: latestPlanMatch.filePath }),
    }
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
