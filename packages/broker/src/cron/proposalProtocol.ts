import {
  DEFAULT_ENGINE,
  ENGINE_NAMES,
  PROPOSAL_APPLY_ACTIONS,
  STAGING_DRAFT_KINDS,
  type EngineName,
  type FlowStagingDraft,
  type ProposalApplyAction,
  type ProposalSeverity,
  type StagingDraftKind,
} from '@starhive/protocol'

export interface ParsedScoutProposal {
  title: string
  category: string
  severity: ProposalSeverity
  fingerprint: string
  summary: string
  context: string
  proposedPlan: string
  affectedFiles: string[]
  verificationPlan?: string
  suggestedEngine?: EngineName
  occurrenceCount?: number
  evidenceRefs?: string[]
  applyAction?: ProposalApplyAction
  stagingDrafts?: FlowStagingDraft[]
}

export type ProposalExtractionStatus = 'parsed' | 'empty_text' | 'missing_block' | 'invalid_json'

export interface ProposalExtractionResult {
  status: ProposalExtractionStatus
  proposals: ParsedScoutProposal[]
  reason?: string
}

const VALID_SEVERITIES = new Set<ProposalSeverity>(['low', 'medium', 'high', 'critical'])
const VALID_ENGINES = new Set<EngineName>(ENGINE_NAMES)
const VALID_APPLY_ACTIONS = new Set<ProposalApplyAction>(PROPOSAL_APPLY_ACTIONS)
const VALID_STAGING_DRAFT_KINDS = new Set<StagingDraftKind>(STAGING_DRAFT_KINDS)
const HAS_PROPOSAL_PROTOCOL_RE = /```json-proposals\b/i

export function hasProposalOutputProtocol(prompt: string): boolean {
  return HAS_PROPOSAL_PROTOCOL_RE.test(prompt)
}

/** 构建统一的结构化提案输出协议（供 Cron Scout 与 Unified Flow readonly_scout 共用）。 */
export function buildProposalOutputProtocol(suggestedEngine: EngineName = DEFAULT_ENGINE): string {
  return [
    '## 结构化输出格式（必须在回复末尾包含以下 fenced JSON 块）',
    '仅针对确凿的问题、架构缺陷或高价值改进提出可执行方案；若当前无值得提出的问题，必须在回复末尾输出空数组 `[]` 的 `json-proposals` 代码块，切勿省略。',
    '```json-proposals',
    '[',
    '  {',
    '    "title": "简短清晰的问题与方案标题",',
    '    "category": "bug | architecture | security | performance | test",',
    '    "severity": "low | medium | high | critical",',
    '    "fingerprint": "稳定去重指纹，例如 bug:auth-race:src/auth.ts",',
    '    "summary": "1-2 句话核心摘要",',
    '    "context": "完整的问题定位、代码路径、行号与根因分析（供后续执行 Agent 直接上手）",',
    '    "proposedPlan": "分步骤的具体修改方案",',
    '    "affectedFiles": ["relative/path/a.ts"],',
    '    "verificationPlan": "如何通过单测/集成测试验证修复",',
    `    "suggestedEngine": "${suggestedEngine}"`,
    '  }',
    ']',
    '```',
  ].join('\n')
}

function normalizeProposalItem(raw: unknown): ParsedScoutProposal | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  const title = str(obj.title)
  const summary = str(obj.summary)
  const context = str(obj.context) || summary
  const proposedPlan = str(obj.proposedPlan) || summary
  if (title.length === 0 || summary.length === 0) return null

  const rawSeverity = str(obj.severity).toLowerCase() as ProposalSeverity
  const severity: ProposalSeverity = VALID_SEVERITIES.has(rawSeverity) ? rawSeverity : 'medium'
  const category = str(obj.category) || 'general'
  const affectedFiles = Array.isArray(obj.affectedFiles)
    ? obj.affectedFiles.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
    : []
  const fingerprint =
    str(obj.fingerprint) ||
    `${category}:${title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').slice(0, 64)}:${affectedFiles[0] ?? 'repo'}`
  const verificationPlan = str(obj.verificationPlan)
  const rawEngine = str(obj.suggestedEngine) as EngineName
  const rawAction = str(obj.applyAction) as ProposalApplyAction
  const evidenceRefs = Array.isArray(obj.evidenceRefs)
    ? obj.evidenceRefs
        .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
        .map(r => r.trim())
        .slice(0, 50)
    : []
  const rawOcc =
    typeof obj.occurrenceCount === 'number' && Number.isFinite(obj.occurrenceCount)
      ? Math.max(1, Math.min(10_000, Math.floor(obj.occurrenceCount)))
      : undefined
  const stagingDrafts: FlowStagingDraft[] = []
  if (Array.isArray(obj.stagingDrafts)) {
    for (const [idx, rawDraft] of obj.stagingDrafts.slice(0, 20).entries()) {
      if (rawDraft === null || typeof rawDraft !== 'object' || Array.isArray(rawDraft)) continue
      const d = rawDraft as Record<string, unknown>
      const kind = str(d.kind) as StagingDraftKind
      const targetRef = str(d.targetRef)
      if (!VALID_STAGING_DRAFT_KINDS.has(kind) || targetRef.length === 0) continue
      const body = str(d.body)
      const labels = Array.isArray(d.labels)
        ? d.labels
            .filter((l): l is string => typeof l === 'string' && l.trim().length > 0)
            .map(l => l.trim())
            .slice(0, 20)
        : []
      const platform = str(d.platform) === 'gitlab' ? 'gitlab' : 'github'
      stagingDrafts.push({
        id: str(d.id) || `draft_${String(idx + 1)}`,
        kind,
        platform,
        targetRef: targetRef.slice(0, 256),
        ...(body.length > 0 ? { body: body.slice(0, 8_000) } : {}),
        ...(labels.length > 0 ? { labels } : {}),
        status: 'staged',
      })
    }
  }

  return {
    title,
    category,
    severity,
    fingerprint,
    summary,
    context,
    proposedPlan,
    affectedFiles,
    ...(verificationPlan.length > 0 ? { verificationPlan } : {}),
    ...(VALID_ENGINES.has(rawEngine) ? { suggestedEngine: rawEngine } : {}),
    ...(rawOcc !== undefined ? { occurrenceCount: rawOcc } : {}),
    ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
    ...(VALID_APPLY_ACTIONS.has(rawAction) ? { applyAction: rawAction } : {}),
    ...(stagingDrafts.length > 0 ? { stagingDrafts } : {}),
  }
}

/**
 * 从调研 Subtask 的最终助手文本中解析结构化提案数组，并返回显式状态以区分：
 * - `parsed`: 成功解析（含明确空数组 `[]` 表示无问题）；
 * - `empty_text`: 助手回复为空白文本；
 * - `missing_block`: 产出非空文本但缺少合法的 `json-proposals` / JSON 提案数组块；
 * - `invalid_json`: 存在 `json-proposals` 块但 JSON 语法错误或全部条目缺少必填字段。
 */
export function extractProposalsWithStatus(text: string): ProposalExtractionResult {
  if (text.trim().length === 0) {
    return { status: 'empty_text', proposals: [] }
  }

  const taggedCandidates: string[] = []
  const taggedRegex = /```json-proposals\s*([\s\S]*?)```/gi
  let match: RegExpExecArray | null = taggedRegex.exec(text)
  while (match !== null) {
    if (match[1]) taggedCandidates.push(match[1].trim())
    match = taggedRegex.exec(text)
  }

  const hasTaggedBlock = taggedCandidates.length > 0
  const candidates = hasTaggedBlock ? taggedCandidates : []
  if (!hasTaggedBlock) {
    const genericRegex = /```json\s*([\s\S]*?)```/gi
    let m2: RegExpExecArray | null = genericRegex.exec(text)
    while (m2 !== null) {
      if (m2[1]) candidates.push(m2[1].trim())
      m2 = genericRegex.exec(text)
    }
  }

  if (candidates.length === 0) {
    return {
      status: 'missing_block',
      proposals: [],
      reason: '未在助手回复中找到 ```json-proposals``` 结构化提案块',
    }
  }

  let sawInvalidSchemaItems = false
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    try {
      const parsed: unknown = JSON.parse(candidates[i]!)
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed !== null &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as { proposals?: unknown }).proposals)
          ? (parsed as { proposals: unknown[] }).proposals
          : null
      if (arr === null) continue
      if (arr.length === 0) {
        return { status: 'parsed', proposals: [] }
      }
      const out: ParsedScoutProposal[] = []
      for (const item of arr) {
        const norm = normalizeProposalItem(item)
        if (norm !== null) out.push(norm)
      }
      if (out.length > 0) {
        return { status: 'parsed', proposals: out.slice(0, 50) }
      }
      sawInvalidSchemaItems = true
    } catch {
      continue
    }
  }

  if (hasTaggedBlock || sawInvalidSchemaItems) {
    return {
      status: 'invalid_json',
      proposals: [],
      reason: sawInvalidSchemaItems
        ? '检测到提案 JSON 数组但条目缺少 title/summary 等必填字段'
        : '检测到 ```json-proposals``` 代码块但 JSON 语法或数组结构非法',
    }
  }

  return {
    status: 'missing_block',
    proposals: [],
    reason: '未在助手回复中找到合法的 ```json-proposals``` 提案数组块',
  }
}

/** 从调研 Subtask 的最后助手文本中解析结构化提案数组。 */
export function extractProposalsFromText(text: string): ParsedScoutProposal[] {
  return extractProposalsWithStatus(text).proposals
}
