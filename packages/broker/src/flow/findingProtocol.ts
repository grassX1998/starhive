import {
  DEFAULT_ENGINE,
  ENGINE_NAMES,
  FLOW_SEVERITIES,
  STAGING_DRAFT_KINDS,
  type EngineName,
  type FlowSeverity,
  type FlowStagingDraft,
  type StagingDraftKind,
  type TaskFindingMeta,
} from '@starhive/protocol'

import { sanitizeUntrustedText } from '../shared/untrustedFence.js'
import { normalizeThreePartFingerprint } from '../telemetry/clusterGate.js'
import { buildTelemetryTriageProtocolPrompt } from '../telemetry/triageVerdict.js'

export interface ParsedScoutFinding {
  title: string
  category: string
  severity: FlowSeverity
  fingerprint: string
  summary: string
  context: string
  proposedPlan: string
  affectedFiles: string[]
  failureSignature?: string
  reproCommand?: string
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
const HAS_FINDING_PROTOCOL_RE = /`{3,}json-findings\b/i
const FINDINGS_FENCE_OPEN_RE = /(`{3,})json-findings(?=[ \t]*(?:\r?\n|$|[\[{`]))/gi

export function hasFindingOutputProtocol(prompt: string): boolean {
  return HAS_FINDING_PROTOCOL_RE.test(prompt)
}

/** 构建统一的结构化 Finding 输出协议（供 Unified Flow readonly_scout 与 Cron Plan 巡检共用）。 */
export function buildFindingOutputProtocol(suggestedEngine: EngineName = DEFAULT_ENGINE): string {
  return [
    '## 结构化输出格式（必须在回复末尾包含以下 fenced JSON 块）',
    '仅针对确凿的问题、架构缺陷或高价值改进提出可执行方案（将自动沉淀为只读 Plan Task 待审）；若当前无值得提出的问题，必须在回复末尾输出空数组 `[]` 的 `json-findings` 代码块，切勿省略。',
    'JSON 字符串字段（如 `context`、`proposedPlan`）内请尽量避免使用三反引号代码围栏（改用行内反引号或缩进文本），以确保 Markdown 渲染与结构化解析稳定。',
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
    '    "failureSignature": "可选：稳定失败特征签名（报错类型/测试名/错误码，用于同因去重与熔断）",',
    '    "reproCommand": "可选：可在本地隔离 Worktree 直接复现该失败的命令（如 pnpm --filter ... test ...）",',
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

  const failureSignature = sanitizeUntrustedText(str(obj.failureSignature), {
    singleLine: true,
    maxChars: 240,
  })
  const reproCommand = sanitizeUntrustedText(str(obj.reproCommand), {
    singleLine: true,
    maxChars: 512,
  })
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
    ...(failureSignature.length > 0 ? { failureSignature } : {}),
    ...(reproCommand.length > 0 ? { reproCommand } : {}),
    ...(verificationPlan.length > 0 ? { verificationPlan: verificationPlan.slice(0, 4000) } : {}),
    ...(VALID_ENGINES.has(rawEngine) ? { suggestedEngine: rawEngine } : {}),
    ...(rawOcc !== undefined ? { occurrenceCount: rawOcc } : {}),
    ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
    ...(stagingDrafts.length > 0 ? { stagingDrafts } : {}),
  }
}

/**
 * 从 `startIndex` 处的 `[` 或 `{` 启动 O(n) JSON 词法状态机，扫描最外层平衡闭合位置。
 * 在字符串字面量内忽略反引号与括号字符，并精确处理 `\"` / `\\"` 转义，避免内嵌代码围栏截断。
 */
function scanBalancedJsonValue(
  text: string,
  startIndex: number,
): { slice: string; endIndex: number } | null {
  const first = text[startIndex]
  if (first !== '[' && first !== '{') return null
  const stack: Array<']' | '}'> = []
  let inString = false
  let escaped = false
  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i]!
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '[') {
      stack.push(']')
    } else if (ch === '{') {
      stack.push('}')
    } else if (ch === ']' || ch === '}') {
      if (stack.length === 0 || stack[stack.length - 1] !== ch) return null
      stack.pop()
      if (stack.length === 0) {
        return { slice: text.slice(startIndex, i + 1), endIndex: i + 1 }
      }
    }
  }
  return null
}

function skipWhitespace(text: string, from: number): number {
  let i = from
  while (i < text.length && /\s/.test(text[i]!)) i += 1
  return i
}

function extractTaggedFindingCandidates(text: string): {
  candidates: string[]
  sawTaggedBlock: boolean
} {
  const candidates: string[] = []
  let sawTaggedBlock = false
  FINDINGS_FENCE_OPEN_RE.lastIndex = 0
  let match: RegExpExecArray | null = FINDINGS_FENCE_OPEN_RE.exec(text)
  while (match !== null) {
    const fenceLen = match[1]!.length
    const closingFence = '`'.repeat(fenceLen)
    const bodyStart = match.index + match[0].length
    const firstNonWs = skipWhitespace(text, bodyStart)
    // 忽略行内空引用（如 ```json-findings```）或空围栏块，保持 missing_block 语义
    if (firstNonWs < text.length && !text.startsWith(closingFence, firstNonWs)) {
      sawTaggedBlock = true
      const scanned = scanBalancedJsonValue(text, firstNonWs)
      if (scanned !== null) {
        const afterWs = skipWhitespace(text, scanned.endIndex)
        const hasClosingFence = text.startsWith(closingFence, afterWs)
        if (hasClosingFence || afterWs === text.length) {
          candidates.push(scanned.slice)
          if (hasClosingFence) {
            FINDINGS_FENCE_OPEN_RE.lastIndex = afterWs + fenceLen
          }
        }
      }
    }
    match = FINDINGS_FENCE_OPEN_RE.exec(text)
  }
  return { candidates, sawTaggedBlock }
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

  const { candidates: taggedCandidates, sawTaggedBlock } = extractTaggedFindingCandidates(text)

  if (!sawTaggedBlock) {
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
        ...((cur.failureSignature ?? item.failureSignature) !== undefined
          ? { failureSignature: cur.failureSignature ?? item.failureSignature }
          : {}),
        ...((cur.reproCommand ?? item.reproCommand) !== undefined
          ? { reproCommand: cur.reproCommand ?? item.reproCommand }
          : {}),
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

const FENCED_UNTRUSTED_BLOCK_RE =
  /<untrusted-data-[a-z0-9_-]+\b[^>]*>[\s\S]*?<\/untrusted-data-[a-z0-9_-]+>/gi
const STRAY_UNTRUSTED_TAG_RE = /<\/?untrusted-data-[a-z0-9_-]+\b[^>]*>/gi
const UNTRUSTED_NOTICE_LINE_RE = /\[UNTRUSTED EXTERNAL DATA:[^\n]*\]/gi

function stripUntrustedFencedLogs(raw: string): string {
  return raw
    .replace(FENCED_UNTRUSTED_BLOCK_RE, '[原始外部日志已按隔离策略省略]')
    .replace(STRAY_UNTRUSTED_TAG_RE, '')
    .replace(UNTRUSTED_NOTICE_LINE_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export interface BuildFindingTaskPromptOptions {
  mode: 'plan' | 'execute'
  sourceLabel?: string
  /** Flow ID，传入时在 execute 模式交付要求中注入 `Starhive-Auto-Repair: <flowId>` Trailer 规范。 */
  sourceFlowId?: string
  /** 遥测延迟挂卡诊断模式：在 plan 模式提示词末尾追加 `json-triage` 真伪裁决协议。 */
  deferTriage?: boolean
}

/**
 * 构建阶段 2 Finding 任务 Prompt：
 * - `execute` 模式实行日志物理隔离：严禁拼接或透传原始围栏 CI 日志，仅注入结构化诊断字段，
 *   并强约束修复 Agent 先本地复现、通过定向测试与全量 `pnpm verify` 后再提 PR，且附带 `Starhive-Auto-Repair` Trailer。
 */
export function buildFindingTaskPrompt(
  finding: ParsedScoutFinding,
  options: BuildFindingTaskPromptOptions = { mode: 'plan' },
): string {
  const title = sanitizeUntrustedText(finding.title, { singleLine: true, maxChars: 200 })
  const summary = stripUntrustedFencedLogs(finding.summary)
  const context = stripUntrustedFencedLogs(finding.context)
  const proposedPlan = stripUntrustedFencedLogs(finding.proposedPlan)
  const failureSignature =
    finding.failureSignature !== undefined
      ? sanitizeUntrustedText(finding.failureSignature, { singleLine: true, maxChars: 240 })
      : ''
  const reproCommand =
    finding.reproCommand !== undefined
      ? sanitizeUntrustedText(finding.reproCommand, { singleLine: true, maxChars: 512 })
      : ''
  const verificationPlan =
    finding.verificationPlan !== undefined ? stripUntrustedFencedLogs(finding.verificationPlan) : ''

  if (options.mode === 'execute') {
    const safeFlowId =
      options.sourceFlowId !== undefined
        ? sanitizeUntrustedText(options.sourceFlowId, { singleLine: true, maxChars: 128 }).replace(
            /\s+/g,
            '',
          )
        : ''
    const deliveryRules = [
      '1. **必须先本地复现**：先在当前独立 Worktree 中执行上述复现命令（若未提供则执行对应定向测试/检查），确认能够稳定复现失败后再开始修改代码；如果本地已经通过或无法复现，**严禁修改代码与创建 PR**，请直接汇报复现结果并退出。',
      '2. **修复后全量验证**：完成最小化修复后，必须先通过对应定向测试，再运行全量 `pnpm verify` 全部通过后才可提交与创建 PR。',
      ...(safeFlowId.length > 0
        ? [
            `3. **Commit Trailer**：提交的 Commit Message 末尾必须附带 Trailer \`Starhive-Auto-Repair: ${safeFlowId}\`（供自迭代熔断器识别）。`,
          ]
        : [
            '3. **Commit Trailer**：若为自动修复 Flow 触发，请在 Commit Message 末尾附带 `Starhive-Auto-Repair: <flowId>` Trailer。',
          ]),
    ]
    return [
      options.sourceLabel ? `> 来源：${options.sourceLabel}` : '',
      title.length > 0 ? `## 问题标题\n${title}` : '',
      `## 摘要\n${summary}`,
      `## 背景与诊断上下文\n${context}`,
      `## 建议修改方案\n${proposedPlan}`,
      failureSignature.length > 0 ? `## 失败特征签名\n\`${failureSignature}\`` : '',
      reproCommand.length > 0 ? `## 本地复现命令\n\`\`\`bash\n${reproCommand}\n\`\`\`` : '',
      finding.affectedFiles.length > 0
        ? `## 预计涉及文件\n${finding.affectedFiles.map(f => `- ${f}`).join('\n')}`
        : '',
      verificationPlan.length > 0 ? `## 验证计划\n${verificationPlan}` : '',
      `## 交付要求（强制约束）\n${deliveryRules.join('\n')}`,
    ]
      .filter(Boolean)
      .join('\n\n')
  }

  return [
    options.sourceLabel ? `> 来源：${options.sourceLabel}` : '',
    `## 摘要\n${summary}`,
    `## 背景与诊断上下文\n${context}`,
    `## 建议修改方案\n${proposedPlan}`,
    failureSignature.length > 0 ? `## 失败特征签名\n\`${failureSignature}\`` : '',
    reproCommand.length > 0 ? `## 本地复现命令\n\`\`\`bash\n${reproCommand}\n\`\`\`` : '',
    finding.affectedFiles.length > 0
      ? `## 预计涉及文件\n${finding.affectedFiles.map(f => `- ${f}`).join('\n')}`
      : '',
    verificationPlan.length > 0 ? `## 验证计划\n${verificationPlan}` : '',
    finding.evidenceRefs !== undefined && finding.evidenceRefs.length > 0
      ? `## 证据引用\n${finding.evidenceRefs.slice(0, 20).map(r => `- ${r}`).join('\n')}`
      : '',
    '## 审阅说明\n本任务为只读 Plan Task（待人工审阅确认）。请勿直接修改代码；等待用户审阅后选择「升维执行」或「归档忽略」。',
    options.deferTriage === true ? buildTelemetryTriageProtocolPrompt() : '',
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** 构造自动派发自愈任务的 `TaskFindingMeta`（用于透传 `sourceFlowId` 并在合并归档时识别自愈摘要通知）。 */
export function buildAutoDispatchFindingMeta(
  finding: ParsedScoutFinding & { sourceChatId?: string },
  sourceFlowId: string,
): TaskFindingMeta {
  return {
    fingerprint: finding.fingerprint,
    category: finding.category,
    severity: finding.severity,
    occurrenceCount: finding.occurrenceCount ?? 1,
    ...(finding.evidenceRefs !== undefined && finding.evidenceRefs.length > 0
      ? { evidenceRefs: finding.evidenceRefs.slice(0, 50) }
      : {}),
    ...(finding.affectedFiles.length > 0
      ? { affectedFiles: finding.affectedFiles.slice(0, 100) }
      : {}),
    sourceFlowId,
    ...(finding.sourceChatId !== undefined ? { sourceScoutChatId: finding.sourceChatId } : {}),
  }
}
