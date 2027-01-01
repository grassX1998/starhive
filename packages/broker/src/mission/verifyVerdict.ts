import {
  isBlockingVerifyFindingSeverity,
  missionVerifyResultSchema,
  type MissionAcceptanceCriterion,
  type MissionStageArtifacts,
  type MissionVerifyCriterionResult,
  type MissionVerifyFinding,
  type MissionVerifyResult,
} from '@starhive/protocol'

/** 终态验收阶段同子任务轻量 JSON 格式纠偏最大尝试次数（硬上限 1 轮）。 */
export const MAX_VERIFY_VERDICT_REPAIR_ATTEMPTS = 1

export type VerifyFailureKind = 'format_error' | 'verdict_fail'

export type VerifyEvaluationResult =
  | {
      passed: true
      verifyResult: MissionVerifyResult
      summary: string
    }
  | {
      passed: false
      failureKind: VerifyFailureKind
      formatErrorDetail?: string
      reason: string
      verifyResult?: MissionVerifyResult
      summary: string
    }

const VERDICT_FENCE_RE = /```starhive-verify-verdict[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/g

/** 从验收子任务回复中提取最后一个 `starhive-verify-verdict` 围栏块内容。 */
export function extractVerifyVerdictJson(text: string): string | null {
  if (text.trim().length === 0) return null
  let lastMatch: string | null = null
  for (const match of text.matchAll(VERDICT_FENCE_RE)) {
    const body = match[1]?.trim()
    if (body !== undefined && body.length > 0) {
      lastMatch = body
    }
  }
  return lastMatch
}

function formatBlockingFindings(result: MissionVerifyResult): string {
  const blocking = result.findings.filter(f => isBlockingVerifyFindingSeverity(f.severity))
  if (blocking.length === 0) return ''
  const preview = blocking
    .slice(0, 5)
    .map(f => `[${f.severity}] ${f.title}${f.file ? ` (${f.file})` : ''}`)
    .join('；')
  const more = blocking.length > 5 ? ` 等共 ${blocking.length} 项` : ''
  return `${preview}${more}`
}

/** 格式化非阻断建议（P2/P3/info）计数摘要，仅 P2 时保持紧凑文案兼容。 */
export function formatNonBlockingFindingsBreakdown(
  findings: readonly MissionVerifyFinding[],
): { total: number; p2: number; p3: number; info: number; detailText: string } {
  let p2 = 0
  let p3 = 0
  let info = 0
  for (const f of findings) {
    if (f.severity === 'P2') p2 += 1
    else if (f.severity === 'P3') p3 += 1
    else if (f.severity === 'info') info += 1
  }
  const total = p2 + p3 + info
  const parts: string[] = []
  if (p2 > 0) parts.push(`P2=${p2}`)
  if (p3 > 0) parts.push(`P3=${p3}`)
  if (info > 0) parts.push(`info=${info}`)
  return { total, p2, p3, info, detailText: parts.join('/') }
}

function formatFailedChecks(result: MissionVerifyResult): string {
  const failed = result.checks.filter(c => c.status === 'fail')
  if (failed.length === 0) return ''
  const preview = failed
    .slice(0, 5)
    .map(c => c.name)
    .join('、')
  const more = failed.length > 5 ? ` 等共 ${failed.length} 项` : ''
  return `${preview}${more}`
}

interface RtmGateEvaluation {
  reasons: string[]
  isPureFormatOmission: boolean
}

/**
 * 0-Token Fail-Closed RTM 验收标准门禁（仅当 `acceptanceCriteria` 非空时激活）：
 * 1. `criteriaResults` 必须存在且非空；
 * 2. 不得存在重复 `id` 或未在 `acceptanceCriteria` 中声明的未知 `id`；
 * 3. 100% 全量覆盖全部声明的 AC `id`；
 * 4. 禁止存在任意 `status === 'unmet'`；
 * 5. 任意 `status === 'waived'` 必须提供非空 `waiveReason`；
 * 6. 任意 `mandatory === true` 的 AC 严禁通过 `waived` 自动放行。
 */
function evaluateRtmCriteriaGate(
  acceptanceCriteria: readonly MissionAcceptanceCriterion[],
  criteriaResults: readonly MissionVerifyCriterionResult[] | undefined,
): RtmGateEvaluation {
  if (criteriaResults === undefined || criteriaResults.length === 0) {
    return {
      reasons: [`未输出 RTM 验收标准逐项判定（criteriaResults 缺失或为空，声明共 ${acceptanceCriteria.length} 项 AC）`],
      isPureFormatOmission: true,
    }
  }

  const declaredById = new Map<string, MissionAcceptanceCriterion>(
    acceptanceCriteria.map(ac => [ac.id, ac]),
  )
  const seenIds = new Set<string>()
  const duplicateIds = new Set<string>()
  const unknownIds = new Set<string>()
  const unmetIds = new Set<string>()
  const missingWaiveReasonIds = new Set<string>()
  const illegalMandatoryWaivedIds = new Set<string>()

  for (const item of criteriaResults) {
    if (seenIds.has(item.id)) {
      duplicateIds.add(item.id)
    } else {
      seenIds.add(item.id)
    }

    const declared = declaredById.get(item.id)
    if (declared === undefined) {
      unknownIds.add(item.id)
      continue
    }

    if (item.status === 'unmet') {
      unmetIds.add(item.id)
    } else if (item.status === 'waived') {
      if (item.waiveReason === undefined || item.waiveReason.trim().length === 0) {
        missingWaiveReasonIds.add(item.id)
      }
      if (declared.mandatory !== false) {
        illegalMandatoryWaivedIds.add(item.id)
      }
    }
  }

  const missingIds = acceptanceCriteria.filter(ac => !seenIds.has(ac.id)).map(ac => ac.id)
  const reasons: string[] = []
  if (duplicateIds.size > 0) {
    reasons.push(`RTM criteriaResults 存在重复 AC ID：${[...duplicateIds].join('、')}`)
  }
  if (unknownIds.size > 0) {
    reasons.push(`RTM criteriaResults 包含未声明的未知 AC ID：${[...unknownIds].join('、')}`)
  }
  if (missingIds.length > 0) {
    reasons.push(`RTM 验收标准未全量覆盖，遗漏 AC：${missingIds.join('、')}`)
  }
  if (unmetIds.size > 0) {
    reasons.push(`存在未满足的 RTM 验收标准（unmet）：${[...unmetIds].join('、')}`)
  }
  if (missingWaiveReasonIds.size > 0) {
    reasons.push(`RTM 豁免项（waived）缺少非空 waiveReason：${[...missingWaiveReasonIds].join('、')}`)
  }
  if (illegalMandatoryWaivedIds.size > 0) {
    reasons.push(`强制必达 AC（mandatory=true）禁止自动豁免放行：${[...illegalMandatoryWaivedIds].join('、')}`)
  }
  const isPureFormatOmission =
    reasons.length > 0 &&
    unmetIds.size === 0 &&
    missingWaiveReasonIds.size === 0 &&
    illegalMandatoryWaivedIds.size === 0 &&
    (missingIds.length > 0 || duplicateIds.size > 0 || unknownIds.size > 0)
  return { reasons, isPureFormatOmission }
}

/**
 * Broker 0-Token Fail-Closed 验收裁决门禁：
 * - PASS 充要条件：
 *   1. 提取到 `starhive-verify-verdict` 围栏块并合法 JSON.parse；
 *   2. 通过 `missionVerifyResultSchema` Zod 校验；
 *   3. `verdict === 'pass'`；
 *   4. `findings` 中 `P0` 与 `P1` 数量均为 0（`P2` / `P3` / `info` 为非阻断建议）；
 *   5. `checks` 至少包含 1 项 `status === 'pass'` 且不存在任何 `status === 'fail'`；
 *   6. 当 `acceptanceCriteria` 非空时，`criteriaResults` 100% 覆盖声明 AC、零 `unmet`、`waived` 必填非空理由且 `mandatory=true` 禁止自动豁免。
 * - 任一条件不满足一律判 FAIL，绝不推进 Mission 完成与自动归档；同时结构化区分 `format_error` 与 `verdict_fail`。
 */
export function evaluateVerifyStageOutcome(input: {
  text: string
  stageTitle: string
  acceptanceCriteria?: readonly MissionAcceptanceCriterion[]
}): VerifyEvaluationResult {
  const rawBlock = extractVerifyVerdictJson(input.text)
  if (rawBlock === null) {
    const formatErrorDetail = '未输出合法的 ```starhive-verify-verdict ... ``` 围栏块'
    const reason = `验收阶段「${input.stageTitle}」未输出合法的 starhive-verify-verdict 结构化结论块（Fail-Closed 拒判）`
    return { passed: false, failureKind: 'format_error', formatErrorDetail, reason, summary: reason }
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawBlock)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const formatErrorDetail = `starhive-verify-verdict JSON 解析失败：${msg}`
    const reason = `验收阶段「${input.stageTitle}」的 ${formatErrorDetail}`
    return {
      passed: false,
      failureKind: 'format_error',
      formatErrorDetail: formatErrorDetail.slice(0, 600),
      reason: reason.slice(0, 1000),
      summary: reason.slice(0, 2000),
    }
  }

  const validated = missionVerifyResultSchema.safeParse(parsedJson)
  if (!validated.success) {
    const issuePreview = validated.error.issues
      .slice(0, 3)
      .map(i => `${i.path.join('.') || 'root'}: ${i.message}`)
      .join('；')
    const issuePath = issuePreview || validated.error.message
    const formatErrorDetail = `starhive-verify-verdict Schema 校验失败（${issuePath}）`
    const reason = `验收阶段「${input.stageTitle}」的 ${formatErrorDetail}`
    return {
      passed: false,
      failureKind: 'format_error',
      formatErrorDetail: formatErrorDetail.slice(0, 600),
      reason: reason.slice(0, 1000),
      summary: reason.slice(0, 2000),
    }
  }

  const result = validated.data
  const p0Count = result.findings.filter(f => f.severity === 'P0').length
  const p1Count = result.findings.filter(f => f.severity === 'P1').length
  const nonBlocking = formatNonBlockingFindingsBreakdown(result.findings)
  const passChecks = result.checks.filter(c => c.status === 'pass').length
  const failChecks = result.checks.filter(c => c.status === 'fail').length

  const coreFailReasons: string[] = []
  if (result.verdict !== 'pass') {
    coreFailReasons.push(`裁决为 fail（${result.summary.slice(0, 300)}）`)
  }
  if (p0Count > 0 || p1Count > 0) {
    coreFailReasons.push(`存在阻断性缺陷 P0=${p0Count}/P1=${p1Count}：${formatBlockingFindings(result)}`)
  }
  if (failChecks > 0) {
    coreFailReasons.push(`存在 ${failChecks} 项失败检查：${formatFailedChecks(result)}`)
  }
  if (passChecks === 0) {
    coreFailReasons.push('未提供至少 1 项通过（pass）的实测检查证据')
  }

  const rtmEval: RtmGateEvaluation =
    input.acceptanceCriteria !== undefined && input.acceptanceCriteria.length > 0
      ? evaluateRtmCriteriaGate(input.acceptanceCriteria, result.criteriaResults)
      : { reasons: [], isPureFormatOmission: false }
  const failReasons = [...coreFailReasons, ...rtmEval.reasons]

  if (failReasons.length > 0) {
    const isPureRtmFormatError = coreFailReasons.length === 0 && rtmEval.isPureFormatOmission
    const normalizedResult: MissionVerifyResult = { ...result, verdict: 'fail' }
    const reason = `验收未通过 [${result.tier}]：${failReasons.join('；')}`.slice(0, 1000)
    const summary = `[验收 FAIL · ${result.tier}] ${result.summary}${
      p0Count + p1Count > 0 ? `（P0=${p0Count}, P1=${p1Count}）` : ''
    }`.slice(0, 2000)
    return {
      passed: false,
      failureKind: isPureRtmFormatError ? 'format_error' : 'verdict_fail',
      ...(isPureRtmFormatError
        ? { formatErrorDetail: rtmEval.reasons.join('；').slice(0, 600) }
        : {}),
      reason,
      verifyResult: normalizedResult,
      summary,
    }
  }

  const nonBlockingSuffix =
    nonBlocking.total === 0
      ? ''
      : nonBlocking.p3 === 0 && nonBlocking.info === 0
        ? `（含 ${nonBlocking.p2} 条 P2 非阻断建议）`
        : `（含 ${nonBlocking.total} 条非阻断建议：${nonBlocking.detailText}）`
  const summary = `[验收 PASS · ${result.tier}] ${result.summary}${nonBlockingSuffix}`.slice(0, 2000)
  return {
    passed: true,
    verifyResult: result,
    summary,
  }
}

/** 将结构化验收裁决合并入阶段 artifacts 快照。 */
export function mergeVerifyOutcomeIntoArtifacts(
  existing: MissionStageArtifacts | undefined,
  evaluation: VerifyEvaluationResult,
): { artifacts?: MissionStageArtifacts; summary: string } {
  const nextArtifacts: MissionStageArtifacts | undefined =
    evaluation.verifyResult !== undefined
      ? {
          ...(existing ?? {}),
          verifyResult: evaluation.verifyResult,
          summary: evaluation.summary,
        }
      : existing !== undefined
        ? { ...existing, summary: evaluation.summary }
        : undefined
  return {
    ...(nextArtifacts !== undefined ? { artifacts: nextArtifacts } : {}),
    summary: evaluation.summary,
  }
}

/** 供 MissionRunner 薄委托：从任务详情提取最终回复并执行 Fail-Closed 验收裁决与 artifacts 合并。 */
export function resolveVerifyStageCompletion(args: {
  stageTitle: string
  detail: Record<string, unknown> | null | undefined
  existingArtifacts?: MissionStageArtifacts
  acceptanceCriteria?: readonly MissionAcceptanceCriterion[]
}): {
  passed: boolean
  failureKind?: VerifyFailureKind
  formatErrorDetail?: string
  reason?: string
  extracted: { artifacts?: MissionStageArtifacts; summary: string }
} {
  const text = typeof args.detail?.lastAssistantText === 'string' ? args.detail.lastAssistantText : ''
  const evaluation = evaluateVerifyStageOutcome({
    text,
    stageTitle: args.stageTitle,
    ...(args.acceptanceCriteria !== undefined ? { acceptanceCriteria: args.acceptanceCriteria } : {}),
  })
  const extracted = mergeVerifyOutcomeIntoArtifacts(args.existingArtifacts, evaluation)
  return evaluation.passed
    ? { passed: true, extracted }
    : {
        passed: false,
        failureKind: evaluation.failureKind,
        ...(evaluation.formatErrorDetail !== undefined
          ? { formatErrorDetail: evaluation.formatErrorDetail }
          : {}),
        reason: evaluation.reason,
        extracted,
      }
}
