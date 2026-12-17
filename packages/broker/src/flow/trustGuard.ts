import {
  evaluateHighRiskPaths,
  type FlowApprovalPolicy,
  type FlowInputGuard,
  type FlowTrustTier,
  type ScenarioFlowRunRecord,
  type TaskDeliveryOverride,
} from '@starhive/protocol'

import {
  detectPromptInjectionSignals,
  sanitizeUntrustedText,
  type PromptInjectionSignal,
} from '../shared/untrustedFence.js'

const T0_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])
const T1_ASSOCIATIONS = new Set(['CONTRIBUTOR'])

const TRUST_TIER_RISK_RANK: Record<FlowTrustTier, number> = {
  T0: 0,
  T1: 1,
  T2: 2,
}

export interface GitHubIssueTriggerPayload {
  kind: 'github_issue'
  ownerRepo: string
  issueNumber: number
  issueUrl?: string
  eventKind?: string
  fencedText: string
}

export interface GitHubWorkflowRunTriggerPayload {
  kind: 'github_workflow_run'
  ownerRepo: string
  runId: number
  runNumber: number
  runAttempt: number
  workflowName: string
  workflowPath?: string
  branch: string
  headSha: string
  event: string
  conclusion: string
  failureClass: 'transient_infra' | 'code_regression'
  failedJobs: string
  htmlUrl?: string
  fencedText: string
}

export type FlowTriggerPayload = GitHubIssueTriggerPayload | GitHubWorkflowRunTriggerPayload

export interface FlowTrustContext {
  trustTier?: FlowTrustTier
  taintSources?: string[]
  guardBlocks?: string[]
  downgradedReason?: string
  triggerPayload?: FlowTriggerPayload
}

export interface ExternalCommentActor {
  id?: string | number
  author: string
  authorAssociation?: string
}

export interface ExternalInputTrustRequest {
  issueNumber?: number
  author: string
  authorAssociation?: string
  comments?: readonly ExternalCommentActor[]
  /** 当配置 `requireMaintainerLabel` 时，传入从 Timeline API 核验得到的贴标者。 */
  labelActor?: {
    login: string
    authorAssociation?: string
  }
  /** 是否要求维护者标签核验（对应 `github_issue.requireMaintainerLabel`）。 */
  requireMaintainerLabel?: boolean
  /** 可选原始外部文本（标题/正文/评论），用于收集风险审计信号。 */
  rawTextsForSignals?: readonly string[]
}

export interface ExternalTrustEvaluation {
  authorTier: FlowTrustTier
  effectiveTier: FlowTrustTier
  tainted: boolean
  taintSources: string[]
  maintainerLabelAuthorized: boolean
  triggerAllowed: boolean
  blockReason?: string
  forceReadonlyScout: boolean
  allowAutoApprove: boolean
  downgradedReason?: string
  riskSignals: PromptInjectionSignal[]
  triggerContext: FlowTrustContext
}

export interface AutoApproveGateInput {
  policy?: FlowApprovalPolicy
  triggerSource: ScenarioFlowRunRecord['triggerSource']
  triggerContext?: FlowTrustContext
  affectedFiles?: readonly string[]
  customHighRiskPaths?: readonly string[]
}

export interface AutoApproveGateDecision {
  allowed: boolean
  highRiskDowngraded: boolean
  reason?: string
  effectiveDeliveryOverride?: TaskDeliveryOverride
}

function normalizeAuthorLogin(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase()
}

function sanitizeSourceToken(raw: string, maxChars = 64): string {
  return sanitizeUntrustedText(raw, { singleLine: true, maxChars }).replace(/\s+/g, '_')
}

/**
 * 基于 GitHub API 权威 `author_association` 与 `trustedAuthors` 白名单计算不可篡改的信任等级：
 * - `T0`（维护者）：`OWNER | MEMBER | COLLABORATOR` 或显式白名单；
 * - `T1`（贡献者）：`CONTRIBUTOR`；
 * - `T2`（外部不可信）：`NONE | FIRST_TIME_CONTRIBUTOR | FIRST_TIMER | MANNEQUIN` 或缺失/未知值。
 */
export function resolveAuthorTrustTier(
  author: string,
  authorAssociation?: string,
  trustedAuthors?: readonly string[],
): FlowTrustTier {
  const assoc = (authorAssociation ?? '').trim().toUpperCase()
  if (T0_ASSOCIATIONS.has(assoc)) return 'T0'

  const normAuthor = normalizeAuthorLogin(author)
  if (normAuthor.length > 0 && trustedAuthors !== undefined && trustedAuthors.length > 0) {
    for (const candidate of trustedAuthors) {
      if (normalizeAuthorLogin(candidate) === normAuthor) return 'T0'
    }
  }

  if (T1_ASSOCIATIONS.has(assoc)) return 'T1'
  return 'T2'
}

export function lowestTrustTier(tiers: readonly FlowTrustTier[]): FlowTrustTier {
  let lowest: FlowTrustTier = 'T0'
  for (const tier of tiers) {
    if (TRUST_TIER_RISK_RANK[tier] > TRUST_TIER_RISK_RANK[lowest]) {
      lowest = tier
    }
  }
  return lowest
}

/** 判断运行上下文是否携带外部不可信 Taint。 */
export function isTriggerContextTainted(context?: FlowTrustContext): boolean {
  if (context === undefined) return false
  if ((context.taintSources?.length ?? 0) > 0) return true
  return context.trustTier === 'T1' || context.trustTier === 'T2'
}

/**
 * L1 身份信任分级与 Taint 传染判定：
 * - 任一正文或纳入上下文的评论作者低于 `T0`，整个运行永久打上 Taint；
 * - 严格区分「触发授权来自 T0 维护者贴标」与「正文/评论数据仍带 Taint」；
 * - 带 Taint 运行强制降级 `readonly_scout` 且禁止自动批准（`allowAutoApprove: false`）。
 */
export function evaluateExternalInputTrust(
  req: ExternalInputTrustRequest,
  inputGuard?: FlowInputGuard,
): ExternalTrustEvaluation {
  const trustedAuthors = inputGuard?.trustedAuthors
  const minAuthorTier = inputGuard?.minAuthorTier ?? 'maintainer_only'
  const issueRef = req.issueNumber !== undefined ? `#${String(req.issueNumber)}` : 'external'

  const authorTier = resolveAuthorTrustTier(req.author, req.authorAssociation, trustedAuthors)
  const taintSources: string[] = []
  const tiers: FlowTrustTier[] = [authorTier]

  if (authorTier !== 'T0') {
    const assoc = sanitizeSourceToken((req.authorAssociation ?? 'NONE').toUpperCase(), 32)
    const login = sanitizeSourceToken(req.author || 'unknown', 48)
    taintSources.push(`issue:${issueRef}:@${login}[${assoc}]`)
  }

  for (const [idx, comment] of (req.comments ?? []).entries()) {
    const cTier = resolveAuthorTrustTier(comment.author, comment.authorAssociation, trustedAuthors)
    tiers.push(cTier)
    if (cTier !== 'T0') {
      const assoc = sanitizeSourceToken((comment.authorAssociation ?? 'NONE').toUpperCase(), 32)
      const login = sanitizeSourceToken(comment.author || 'unknown', 48)
      const cId = comment.id !== undefined ? `c${String(comment.id)}` : `c${String(idx + 1)}`
      if (taintSources.length < 50) {
        taintSources.push(`comment:${issueRef}:${cId}:@${login}[${assoc}]`)
      }
    }
  }

  const effectiveTier = lowestTrustTier(tiers)
  const tainted = taintSources.length > 0 || effectiveTier !== 'T0'

  const maintainerLabelAuthorized =
    req.labelActor !== undefined &&
    resolveAuthorTrustTier(req.labelActor.login, req.labelActor.authorAssociation, trustedAuthors) === 'T0'

  let triggerAllowed = true
  let blockReason: string | undefined

  if (req.requireMaintainerLabel === true && !maintainerLabelAuthorized) {
    triggerAllowed = false
    blockReason = '未通过维护者标签核验（requireMaintainerLabel=true），已拦截外部触发'
  } else if (minAuthorTier === 'maintainer_only' && authorTier !== 'T0') {
    triggerAllowed = false
    blockReason = `作者信任等级 ${authorTier} 低于策略要求 maintainer_only，已拦截触发`
  } else if (minAuthorTier === 'contributor_or_above' && authorTier === 'T2') {
    triggerAllowed = false
    blockReason = '作者信任等级 T2 低于策略要求 contributor_or_above，已拦截触发'
  }

  const signalSet = new Set<PromptInjectionSignal>()
  for (const text of req.rawTextsForSignals ?? []) {
    for (const s of detectPromptInjectionSignals(text)) signalSet.add(s)
  }
  const riskSignals = [...signalSet]

  const guardBlocks: string[] = []
  if (!triggerAllowed) guardBlocks.push('blocked:trigger_author_tier')
  for (const sig of riskSignals) {
    guardBlocks.push(`signal:${sig}`)
  }

  let downgradedReason: string | undefined
  if (tainted) {
    downgradedReason = maintainerLabelAuthorized
      ? `虽由 T0 维护者贴标授权触发，但正文或评论含外部不可信来源（${effectiveTier} Taint），已强制降级为 readonly_scout 分诊并仅产出只读 Plan Task 等待人工审批`
      : `包含外部不可信来源（${effectiveTier} Taint），已强制降级为 readonly_scout 分诊并仅产出只读 Plan Task 等待人工审批`
  }

  const allowAutoApprove = !tainted && effectiveTier === 'T0' && authorTier === 'T0'
  const triggerContext: FlowTrustContext = {
    trustTier: effectiveTier,
    ...(taintSources.length > 0 ? { taintSources } : {}),
    ...(guardBlocks.length > 0 ? { guardBlocks: guardBlocks.slice(0, 50) } : {}),
    ...(downgradedReason !== undefined ? { downgradedReason } : {}),
  }

  return {
    authorTier,
    effectiveTier,
    tainted,
    taintSources,
    maintainerLabelAuthorized,
    triggerAllowed,
    ...(blockReason !== undefined ? { blockReason } : {}),
    forceReadonlyScout: tainted,
    allowAutoApprove,
    ...(downgradedReason !== undefined ? { downgradedReason } : {}),
    riskSignals,
    triggerContext,
  }
}

export interface WorkflowRunTrustRequest {
  ownerRepo: string
  runId: number
  runAttempt: number
  event: string
  branch: string
  /** 已预检出的注入风险信号（可选，避免重复扫描）。 */
  riskSignals?: readonly PromptInjectionSignal[]
  /** 可选原始文本（commit message / Job 日志），用于探测高危注入信号。 */
  rawTextsForSignals?: readonly string[]
}

export interface WorkflowRunTrustEvaluation {
  effectiveTier: FlowTrustTier
  tainted: boolean
  taintSources: string[]
  forceReadonlyScout: boolean
  allowAutoApprove: boolean
  downgradedReason?: string
  riskSignals: PromptInjectionSignal[]
  triggerContext: FlowTrustContext
}

const HIGH_RISK_CI_LOG_SIGNALS = new Set<PromptInjectionSignal>([
  'instruction_override_phrase',
  'spoofed_xml_tag',
  'spoofed_model_token',
  'bidi_or_zero_width',
])

/**
 * 面向 GitHub Actions Workflow Run 的 L1 信任分级与 Taint 判定：
 * - 若触发事件为 `pull_request` 或日志检出高危 Prompt Injection 控制面信号（`HIGH_RISK_CI_LOG_SIGNALS`），
 *   立即打上 Taint 并强制降级为 `readonly_scout` + 禁止自动批准（`allowAutoApprove: false`）；
 * - `secret_exfil_pattern` 对受保护分支非 `pull_request` CI 日志保留为审计信号写入 `guardBlocks`
 *   （`signal:secret_exfil_pattern`），不再误报触发 `taintSources` 与 `T2` 降级；
 * - 其余受保护分支事件（`push` / `workflow_dispatch` / `schedule` / `release`）且无高危注入信号时为 `T0`，
 *   但高危路径（如 `.github/workflows/**`）仍由 `evaluateAutoApproveGate` 强降 Draft PR 保护。
 */
export function evaluateWorkflowRunTrust(req: WorkflowRunTrustRequest): WorkflowRunTrustEvaluation {
  const signalSet = new Set<PromptInjectionSignal>(req.riskSignals ?? [])
  for (const text of req.rawTextsForSignals ?? []) {
    for (const s of detectPromptInjectionSignals(text)) signalSet.add(s)
  }
  const riskSignals = [...signalSet]
  const highRiskSignals = riskSignals.filter(s => HIGH_RISK_CI_LOG_SIGNALS.has(s))

  const taintSources: string[] = []
  const guardBlocks: string[] = []
  const isPullRequest = req.event.trim().toLowerCase() === 'pull_request'
  const repoToken = sanitizeSourceToken(req.ownerRepo, 64)

  if (isPullRequest) {
    taintSources.push(`workflow_run:${repoToken}#${String(req.runId)}:event[pull_request]`)
    guardBlocks.push('taint:workflow_run_pull_request')
  }
  for (const sig of riskSignals) {
    guardBlocks.push(`signal:${sig}`)
  }
  for (const sig of highRiskSignals) {
    if (taintSources.length < 50) {
      taintSources.push(`workflow_run:${repoToken}#${String(req.runId)}:ci_log[${sig}]`)
    }
  }

  const tainted = taintSources.length > 0
  const effectiveTier: FlowTrustTier = tainted ? 'T2' : 'T0'
  let downgradedReason: string | undefined
  if (isPullRequest && highRiskSignals.length > 0) {
    downgradedReason = `Workflow Run 来自 pull_request 且日志检出高危注入信号（${highRiskSignals.join(', ')}），已强制降级为 readonly_scout 并禁止自动批准`
  } else if (isPullRequest) {
    downgradedReason =
      'Workflow Run 触发事件为 pull_request（可能来自外部 Fork PR），已强制降级为 readonly_scout 并禁止自动批准'
  } else if (highRiskSignals.length > 0) {
    downgradedReason = `Workflow Run 日志检出高危 Prompt Injection 信号（${highRiskSignals.join(', ')}），已打上 Taint 并强制降级为 readonly_scout 且禁止自动批准`
  }

  const triggerContext: FlowTrustContext = {
    trustTier: effectiveTier,
    ...(taintSources.length > 0 ? { taintSources } : {}),
    ...(guardBlocks.length > 0 ? { guardBlocks: guardBlocks.slice(0, 50) } : {}),
    ...(downgradedReason !== undefined ? { downgradedReason } : {}),
  }

  return {
    effectiveTier,
    tainted,
    taintSources,
    forceReadonlyScout: tainted,
    allowAutoApprove: !tainted,
    ...(downgradedReason !== undefined ? { downgradedReason } : {}),
    riskSignals,
    triggerContext,
  }
}

/** 判断触发来源是否属于外部触发（如 GitHub Issue / Workflow Run 或带外部不可信 Taint 的上下文）。 */
export function isExternalTriggerSource(
  triggerSource: ScenarioFlowRunRecord['triggerSource'],
  context?: FlowTrustContext,
): boolean {
  return (
    triggerSource === 'github_issue' ||
    triggerSource === 'github_workflow_run' ||
    isTriggerContextTainted(context)
  )
}

/**
 * L5 自动批准与高危路径硬降级门禁：
 * - 仅在无 Taint 且（对外部 Issue）确认为 `T0` 维护者时允许命中 `auto_if_trusted`；
 * - 仅对外部触发来源（如 `github_issue`）执行高危路径硬降级：即便命中 `auto_if_trusted`，
 *   若提案涉及 `BUILTIN_HIGH_RISK_PATHS` 或自定义高危路径，仍强制降级为 `draft: true, autoMerge: false`；
 * - 本地触发来源（`schedule` / `event` / `metric` / `manual` 且无外部 Taint）不触发高危路径降级。
 */
export function evaluateAutoApproveGate(input: AutoApproveGateInput): AutoApproveGateDecision {
  const policy = input.policy
  if (policy?.mode !== 'auto_if_trusted') {
    return {
      allowed: false,
      highRiskDowngraded: false,
      reason: '审批策略未启用 auto_if_trusted',
    }
  }

  if (isTriggerContextTainted(input.triggerContext)) {
    return {
      allowed: false,
      highRiskDowngraded: false,
      reason:
        input.triggerContext?.downgradedReason ??
        '触发上下文包含外部不可信来源（Taint），已确定性降级为人工审批',
    }
  }

  if (input.triggerContext?.guardBlocks?.some(b => b.startsWith('circuit_breaker:'))) {
    return {
      allowed: false,
      highRiskDowngraded: false,
      reason:
        input.triggerContext.downgradedReason ??
        '自迭代熔断器已触发，已确定性降级为只读 Plan Task 等待人工拍板',
    }
  }

  if (
    (input.triggerSource === 'github_issue' || input.triggerSource === 'github_workflow_run') &&
    input.triggerContext?.trustTier !== 'T0'
  ) {
    return {
      allowed: false,
      highRiskDowngraded: false,
      reason:
        input.triggerSource === 'github_workflow_run'
          ? 'GitHub Workflow Run 触发未确认为 T0 无污染上下文，已确定性降级为人工审批'
          : 'GitHub Issue 触发未确认为 T0 维护者无污染上下文，已确定性降级为人工审批',
    }
  }

  if (isExternalTriggerSource(input.triggerSource, input.triggerContext)) {
    const highRisk = evaluateHighRiskPaths(
      input.affectedFiles ?? [],
      input.customHighRiskPaths,
    )
    if (highRisk.highRisk) {
      return {
        allowed: true,
        highRiskDowngraded: true,
        ...(highRisk.reason !== undefined ? { reason: highRisk.reason } : {}),
        effectiveDeliveryOverride: {
          ...(policy.deliveryOverride ?? {}),
          draft: true,
          autoMerge: false,
        },
      }
    }
  }

  return {
    allowed: true,
    highRiskDowngraded: false,
    ...(policy.deliveryOverride !== undefined
      ? { effectiveDeliveryOverride: policy.deliveryOverride }
      : {}),
  }
}
