import {
  missionVerifyResultSchema,
  type MissionAcceptanceCriterion,
  type MissionStageArtifacts,
  type MissionVerifyCriterionResult,
  type MissionVerifyResult,
} from '@starhive/protocol'

export type VerifyEvaluationResult =
  | {
      passed: true
      verifyResult: MissionVerifyResult
      summary: string
    }
  | {
      passed: false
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
  const blocking = result.findings.filter(f => f.severity === 'P0' || f.severity === 'P1')
  if (blocking.length === 0) return ''
  const preview = blocking
    .slice(0, 5)
    .map(f => `[${f.severity}] ${f.title}${f.file ? ` (${f.file})` : ''}`)
    .join('；')
  const more = blocking.length > 5 ? ` 等共 ${blocking.length} 项` : ''
  return `${preview}${more}`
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
): string[] {
  if (criteriaResults === undefined || criteriaResults.length === 0) {
    return [`未输出 RTM 验收标准逐项判定（criteriaResults 缺失或为空，声明共 ${acceptanceCriteria.length} 项 AC）`]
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
  return reasons
}

/**
 * Broker 0-Token Fail-Closed 验收裁决门禁：
 * - PASS 充要条件：
 *   1. 提取到 `starhive-verify-verdict` 围栏块并合法 JSON.parse；
 *   2. 通过 `missionVerifyResultSchema` Zod 校验；
 *   3. `verdict === 'pass'`；
 *   4. `findings` 中 `P0` 与 `P1` 数量均为 0；
 *   5. `checks` 至少包含 1 项 `status === 'pass'` 且不存在任何 `status === 'fail'`；
 *   6. 当 `acceptanceCriteria` 非空时，`criteriaResults` 100% 覆盖声明 AC、零 `unmet`、`waived` 必填非空理由且 `mandatory=true` 禁止自动豁免。
 * - 任一条件不满足一律判 FAIL，绝不推进 Mission 完成与自动归档。
 */
export function evaluateVerifyStageOutcome(input: {
  text: string
  stageTitle: string
  acceptanceCriteria?: readonly MissionAcceptanceCriterion[]
}): VerifyEvaluationResult {
  const rawBlock = extractVerifyVerdictJson(input.text)
  if (rawBlock === null) {
    const reason = `验收阶段「${input.stageTitle}」未输出合法的 starhive-verify-verdict 结构化结论块（Fail-Closed 拒判）`
    return { passed: false, reason, summary: reason }
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawBlock)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const reason = `验收阶段「${input.stageTitle}」的 starhive-verify-verdict JSON 解析失败：${msg}`
    return { passed: false, reason: reason.slice(0, 1000), summary: reason.slice(0, 2000) }
  }

  const validated = missionVerifyResultSchema.safeParse(parsedJson)
  if (!validated.success) {
    const firstIssue = validated.error.issues[0]
    const issuePath = firstIssue ? `${firstIssue.path.join('.') || 'root'}: ${firstIssue.message}` : validated.error.message
    const reason = `验收阶段「${input.stageTitle}」的 starhive-verify-verdict Schema 校验失败（${issuePath}）`
    return { passed: false, reason: reason.slice(0, 1000), summary: reason.slice(0, 2000) }
  }

  const result = validated.data
  const p0Count = result.findings.filter(f => f.severity === 'P0').length
  const p1Count = result.findings.filter(f => f.severity === 'P1').length
  const p2Count = result.findings.filter(f => f.severity === 'P2').length
  const passChecks = result.checks.filter(c => c.status === 'pass').length
  const failChecks = result.checks.filter(c => c.status === 'fail').length

  const failReasons: string[] = []
  if (result.verdict !== 'pass') {
    failReasons.push(`裁决为 fail（${result.summary.slice(0, 300)}）`)
  }
  if (p0Count > 0 || p1Count > 0) {
    failReasons.push(`存在阻断性缺陷 P0=${p0Count}/P1=${p1Count}：${formatBlockingFindings(result)}`)
  }
  if (failChecks > 0) {
    failReasons.push(`存在 ${failChecks} 项失败检查：${formatFailedChecks(result)}`)
  }
  if (passChecks === 0) {
    failReasons.push('未提供至少 1 项通过（pass）的实测检查证据')
  }
  if (input.acceptanceCriteria !== undefined && input.acceptanceCriteria.length > 0) {
    failReasons.push(...evaluateRtmCriteriaGate(input.acceptanceCriteria, result.criteriaResults))
  }

  if (failReasons.length > 0) {
    const normalizedResult: MissionVerifyResult = { ...result, verdict: 'fail' }
    const reason = `验收未通过 [${result.tier}]：${failReasons.join('；')}`.slice(0, 1000)
    const summary = `[验收 FAIL · ${result.tier}] ${result.summary}${
      p0Count + p1Count > 0 ? `（P0=${p0Count}, P1=${p1Count}）` : ''
    }`.slice(0, 2000)
    return {
      passed: false,
      reason,
      verifyResult: normalizedResult,
      summary,
    }
  }

  const p2Suffix = p2Count > 0 ? `（含 ${p2Count} 条 P2 非阻断建议）` : ''
  const summary = `[验收 PASS · ${result.tier}] ${result.summary}${p2Suffix}`.slice(0, 2000)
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
    : { passed: false, reason: evaluation.reason, extracted }
}
