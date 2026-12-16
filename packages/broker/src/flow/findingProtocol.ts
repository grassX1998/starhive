import {
  DEFAULT_ENGINE,
  ENGINE_NAMES,
  FLOW_SEVERITIES,
  STAGING_DRAFT_KINDS,
  type EngineName,
  type FlowSeverity,
  type FlowStagingDraft,
  type StagingDraftKind,
} from '@starhive/protocol'

import { normalizeThreePartFingerprint } from '../telemetry/clusterGate.js'

export interface ParsedScoutFinding {
  title: string
  category: string
  severity: FlowSeverity
  fingerprint: string
  summary: string
  context: string
  proposedPlan: string
  affectedFiles: string[]
  verificationPlan?: string
  suggestedEngine?: EngineName
  occurrenceCount?: number
  evidenceRefs?: string[]
  stagingDrafts?: FlowStagingDraft[]
}

export type FindingExtractionStatus = 'parsed' | 'empty_text' | 'missing_block' | 'invalid_json'

export interface FindingExtractionResult {
  status: FindingExtractionStatus
  findings: ParsedScoutFinding[]
  reason?: string
}

const VALID_SEVERITIES = new Set<FlowSeverity>(FLOW_SEVERITIES)
const VALID_ENGINES = new Set<EngineName>(ENGINE_NAMES)
const VALID_STAGING_DRAFT_KINDS = new Set<StagingDraftKind>(STAGING_DRAFT_KINDS)
const SEVERITY_RANK: Record<FlowSeverity, number> = { critical: 4, high: 3, medium: 2, low: 1 }

/** 仅识别 `json-findings` 结构化输出块（按 3B 决策不保留 `json-proposals` 兼容解析）。 */
const HAS_FINDING_PROTOCOL_RE = /```json-findings\b/i
const TAGGED_FINDINGS_BLOCK_RE = /```json-findings\s*([\s\S]*?)```/gi

export function hasFindingOutputProtocol(prompt: string): boolean {
  return HAS_FINDING_PROTOCOL_RE.test(prompt)
}

/** 构建统一的结构化 Finding 输出协议（供 Unified Flow readonly_scout 与 Cron Plan 巡检共用）。 */
export function buildFindingOutputProtocol(suggestedEngine: EngineName = DEFAULT_ENGINE): string {
  return [
    '## 结构化输出格式（必须在回复末尾包含以下 fenced JSON 块）',
    '仅针对确凿的问题、架构缺陷或高价值改进提出可执行方案（将自动沉淀为只读 Plan Task 待审）；若当前无值得提出的问题，必须在回复末尾输出空数组 `[]` 的 `json-findings` 代码块，切勿省略。',
    '```json-findings',
    '[',
    '  {',
    '    "title": "简短清晰的问题与方案标题",',
    '    "category": "bug | architecture | security | performance | test",',
    '    "severity": "low | medium | high | critical",',
    '    "fingerprint": "严格三段式去重指纹 <category>:<signalKind>:<targetKey>，例如 bug:auth-race:src/auth.ts",',
    '    "summary": "1-2 句话核心摘要",',
    '    "context": "完整的问题定位、代码路径、行号与根因分析（供后续 Plan Task / 执行 Agent 直接上手）",',
    '    "proposedPlan": "分步骤的具体修改方案",',
    '    "affectedFiles": ["relative/path/a.ts"],',
    '    "verificationPlan": "如何通过单测/集成测试验证修复",',
    `    "suggestedEngine": "${suggestedEngine}"`,
    '  }',
    ']',
    '```',
  ].join('\n')
}

function normalizeFindingItem(raw: unknown): ParsedScoutFinding | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  const title = str(obj.title)
  const summary = str(obj.summary)
  if (title.length === 0 || summary.length === 0) return null

  const context = str(obj.context) || summary
  const proposedPlan = str(obj.proposedPlan) || summary
  const rawSeverity = str(obj.severity).toLowerCase() as FlowSeverity
  const severity: FlowSeverity = VALID_SEVERITIES.has(rawSeverity) ? rawSeverity : 'medium'
  const category = str(obj.category) || 'general'
  const affectedFiles = Array.isArray(obj.affectedFiles)
    ? [
        ...new Set(
          obj.affectedFiles
            .filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
            .map(f => f.trim()),
        ),
      ].slice(0, 100)
    : []

  const rawFingerprint =
    str(obj.fingerprint) ||
    `${category}:${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48) || 'signal'}:${affectedFiles[0] ?? 'repo'}`
  const fingerprint = normalizeThreePartFingerprint(
    rawFingerprint,
    category,
    affectedFiles[0] ?? 'general',
  )

  const verificationPlan = str(obj.verificationPlan)
  const rawEngine = str(obj.suggestedEngine) as EngineName
  const evidenceRefs = Array.isArray(obj.evidenceRefs)
    ? [
        ...new Set(
          obj.evidenceRefs
            .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
            .map(r => r.trim()),
        ),
      ].slice(0, 50)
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
    title: title.slice(0, 200),
    category: category.slice(0, 64),
    severity,
    fingerprint,
    summary: summary.slice(0, 2000),
    context: context.slice(0, 12_000),
    proposedPlan: proposedPlan.slice(0, 12_000),
    affectedFiles,
    ...(verificationPlan.length > 0 ? { verificationPlan: verificationPlan.slice(0, 4000) } : {}),
    ...(VALID_ENGINES.has(rawEngine) ? { suggestedEngine: rawEngine } : {}),
    ...(rawOcc !== undefined ? { occurrenceCount: rawOcc } : {}),
    ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
    ...(stagingDrafts.length > 0 ? { stagingDrafts } : {}),
  }
}

/**
 * 从调研 Subtask 的最终助手文本中严格解析 `json-findings` 结构化数组（不回退 `json-proposals`）：
 * - `parsed`: 成功解析（含明确空数组 `[]` 表示无问题）；
 * - `empty_text`: 助手回复为空白文本；
 * - `missing_block`: 产出非空文本但缺少合法的 `json-findings` 块；
 * - `invalid_json`: 存在 `json-findings` 块但 JSON 语法错误或全部条目缺少必填字段。
 */
export function extractFindingsWithStatus(text: string): FindingExtractionResult {
  if (text.trim().length === 0) {
    return { status: 'empty_text', findings: [] }
  }

  const taggedCandidates: string[] = []
  TAGGED_FINDINGS_BLOCK_RE.lastIndex = 0
  let match: RegExpExecArray | null = TAGGED_FINDINGS_BLOCK_RE.exec(text)
  while (match !== null) {
    if (match[1]) taggedCandidates.push(match[1].trim())
    match = TAGGED_FINDINGS_BLOCK_RE.exec(text)
  }

  if (taggedCandidates.length === 0) {
    return {
      status: 'missing_block',
      findings: [],
      reason: '未在助手回复中找到 ```json-findings``` 结构化发现块',
    }
  }

  let sawInvalidSchemaItems = false
  for (let i = taggedCandidates.length - 1; i >= 0; i -= 1) {
    try {
      const parsed: unknown = JSON.parse(taggedCandidates[i]!)
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed !== null &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as { findings?: unknown }).findings)
          ? (parsed as { findings: unknown[] }).findings
          : null
      if (arr === null) continue
      if (arr.length === 0) {
        return { status: 'parsed', findings: [] }
      }
      const out: ParsedScoutFinding[] = []
      for (const item of arr) {
        const norm = normalizeFindingItem(item)
        if (norm !== null) out.push(norm)
      }
      if (out.length > 0) {
        return { status: 'parsed', findings: out.slice(0, 50) }
      }
      sawInvalidSchemaItems = true
    } catch {
      continue
    }
  }

  return {
    status: 'invalid_json',
    findings: [],
    reason: sawInvalidSchemaItems
      ? '检测到 json-findings 数组但条目缺少 title/summary 等必填字段'
      : '检测到 ```json-findings``` 代码块但 JSON 语法或数组结构非法',
  }
}

/** 从调研 Subtask 的最后助手文本中解析结构化 Finding 数组。 */
export function extractFindingsFromText(text: string): ParsedScoutFinding[] {
  return extractFindingsWithStatus(text).findings
}

/** 按三段式指纹聚重并按严重度/频次排序，按周期最多推送 Top N 高 ROI 发现（默认 Top 3）。 */
export function selectTopRoiFindings<T extends ParsedScoutFinding>(
  findings: readonly T[],
  maxCount = 3,
): Array<T & ParsedScoutFinding> {
  const byFp = new Map<string, T & ParsedScoutFinding>()
  for (const item of findings) {
    const fp = normalizeThreePartFingerprint(
      item.fingerprint,
      item.category,
      item.affectedFiles[0] ?? 'general',
    )
    const cur = byFp.get(fp)
    if (cur === undefined) {
      byFp.set(fp, { ...item, fingerprint: fp })
    } else {
      const refs = [...new Set([...(cur.evidenceRefs ?? []), ...(item.evidenceRefs ?? [])])].slice(0, 50)
      const drafts = [...(cur.stagingDrafts ?? []), ...(item.stagingDrafts ?? [])].slice(0, 20)
      byFp.set(fp, {
        ...cur,
        severity:
          SEVERITY_RANK[item.severity] > SEVERITY_RANK[cur.severity] ? item.severity : cur.severity,
        occurrenceCount: (cur.occurrenceCount ?? 1) + (item.occurrenceCount ?? 1),
        affectedFiles: [...new Set([...cur.affectedFiles, ...item.affectedFiles])].slice(0, 100),
        ...(refs.length > 0 ? { evidenceRefs: refs } : {}),
        ...(drafts.length > 0 ? { stagingDrafts: drafts } : {}),
      })
    }
  }
  return [...byFp.values()]
    .sort(
      (a, b) =>
        SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
        (b.occurrenceCount ?? 1) - (a.occurrenceCount ?? 1),
    )
    .slice(0, Math.max(0, Math.floor(maxCount)))
}

/** 遥测聚类 Finding 准入门禁：拦截机械单会话模板（review:chat:*）与空 affectedFiles 缺陷项，聚重并限流 Top 3。 */
export function filterActionableTelemetryFindings<T extends ParsedScoutFinding>(
  findings: readonly T[],
  maxCount = 3,
): Array<T & ParsedScoutFinding> {
  return selectTopRoiFindings(
    findings.filter(
      f => !/^review:chat:/i.test(f.fingerprint.trim()) && f.affectedFiles.length > 0,
    ),
    maxCount,
  )
}
