import {
  evaluateHighRiskPaths,
  type FlowApprovalPolicy,
  type ScenarioFlowRunRecord,
  type SourceTrust,
  type TaskDeliveryOverride,
} from '@starhive/protocol'

import {
  detectPromptInjectionSignals,
  sanitizeUntrustedText,
  type PromptInjectionSignal,
} from '../shared/untrustedFence.js'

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
  sourceTrust: SourceTrust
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
  /** Flow 声明的来源信任级别（默认 `'trusted'`）。 */
  flowSourceTrust?: SourceTrust
  issueNumber?: number
  author: string
  authorAssociation?: string
  comments?: readonly ExternalCommentActor[]
  /** 可选原始外部文本（标题/正文/评论），用于收集风险审计信号。 */
  rawTextsForSignals?: readonly string[]
}

export interface ExternalTrustEvaluation {
  sourceTrust: SourceTrust
  tainted: boolean
  taintSources: string[]
  forceReadonlyScout: boolean
  allowAutoApprove: boolean
  downgradedReason?: string
  riskSignals: PromptInjectionSignal[]
  triggerContext: FlowTrustContext
}

export interface WorkflowRunTrustRequest {
  /** Flow 声明的来源信任级别（默认 `'trusted'`）。 */
  flowSourceTrust?: SourceTrust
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
  sourceTrust: SourceTrust
  tainted: boolean
  taintSources: string[]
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

function sanitizeSourceToken(raw: string, maxChars = 64): string {
  return sanitizeUntrustedText(raw, { singleLine: true, maxChars }).replace(/\s+/g, '_')
}

/** 判断运行上下文是否不可信（`sourceTrust === 'untrusted'` 或携带非空 `taintSources`）。 */
export function isUntrustedFlowContext(context?: FlowTrustContext): boolean {
  if (context === undefined) return false
  if (context.sourceTrust === 'untrusted') return true
  return (context.taintSources?.length ?? 0) > 0
}

/**
 * 面向外部 GitHub Issue 输入的二元来源信任判定：
 * - 以 Flow 定义的 `sourceTrust`（默认 `'trusted'`）为唯一来源信任依据，单调传染；
 * - 当 `sourceTrust === 'untrusted'` 时强制降级为 `readonly_scout` 并禁止自动批准（`allowAutoApprove: false`）；
 * - 始终执行 `detectPromptInjectionSignals` 审计并写入 `guardBlocks`。
 */
export function evaluateExternalInputTrust(req: ExternalInputTrustRequest): ExternalTrustEvaluation {
  const sourceTrust: SourceTrust = req.flowSourceTrust ?? 'trusted'
  const issueRef = req.issueNumber !== undefined ? `#${String(req.issueNumber)}` : 'external'
  const tainted = sourceTrust === 'untrusted'
  const taintSources: string[] = []

  if (tainted) {
    const login = sanitizeSourceToken(req.author || 'unknown', 48)
    taintSources.push(`issue:${issueRef}:@${login}`)
    for (const [idx, comment] of (req.comments ?? []).entries()) {
      if (taintSources.length >= 50) break
      const cLogin = sanitizeSourceToken(comment.author || 'unknown', 48)
      const cId = comment.id !== undefined ? `c${String(comment.id)}` : `c${String(idx + 1)}`
      taintSources.push(`comment:${issueRef}:${cId}:@${cLogin}`)
    }
  }

  const signalSet = new Set<PromptInjectionSignal>()
  for (const text of req.rawTextsForSignals ?? []) {
    for (const s of detectPromptInjectionSignals(text)) signalSet.add(s)
  }
  const riskSignals = [...signalSet]
  const guardBlocks = riskSignals.map(sig => `signal:${sig}`)

  const downgradedReason = tainted
    ? '来源信任级别为 untrusted，已强制降级为 readonly_scout 分诊并仅产出只读 Plan Task 等待人工审批'
    : undefined

  const triggerContext: FlowTrustContext = {
    sourceTrust,
    ...(taintSources.length > 0 ? { taintSources } : {}),
    ...(guardBlocks.length > 0 ? { guardBlocks: guardBlocks.slice(0, 50) } : {}),
    ...(downgradedReason !== undefined ? { downgradedReason } : {}),
  }

  return {
    sourceTrust,
    tainted,
    taintSources,
    forceReadonlyScout: tainted,
    allowAutoApprove: !tainted,
    ...(downgradedReason !== undefined ? { downgradedReason } : {}),
    riskSignals,
    triggerContext,
  }
}

const HIGH_RISK_CI_LOG_SIGNALS = new Set<PromptInjectionSignal>([
  'instruction_override_phrase',
  'spoofed_xml_tag',
  'spoofed_model_token',
  'bidi_or_zero_width',
])

/**
 * 面向 GitHub Actions Workflow Run 的二元来源信任与 Taint 判定：
 * - 若 Flow 声明 `sourceTrust === 'untrusted'`、触发事件为 `pull_request` 或日志检出高危注入信号，
 *   单调降级为 `sourceTrust = 'untrusted'`，强制 `readonly_scout` + 禁止自动批准；
 * - `secret_exfil_pattern` 对受保护分支非 `pull_request` CI 日志保留为审计信号写入 `guardBlocks`；
 * - 其余受保护分支事件且无高危注入信号时保持 `'trusted'`，高危路径仍由 `evaluateAutoApproveGate` 强降 Draft PR。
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

  if (req.flowSourceTrust === 'untrusted') {
    taintSources.push(`workflow_run:${repoToken}#${String(req.runId)}:flow_untrusted`)
  }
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

  const tainted = req.flowSourceTrust === 'untrusted' || taintSources.length > 0
  const sourceTrust: SourceTrust = tainted ? 'untrusted' : 'trusted'
  let downgradedReason: string | undefined
  if (isPullRequest && highRiskSignals.length > 0) {
    downgradedReason = `Workflow Run 来自 pull_request 且日志检出高危注入信号（${highRiskSignals.join(', ')}），已强制降级为 readonly_scout 并禁止自动批准`
  } else if (isPullRequest) {
    downgradedReason =
      'Workflow Run 触发事件为 pull_request（可能来自外部 Fork PR），已强制降级为 readonly_scout 并禁止自动批准'
  } else if (highRiskSignals.length > 0) {
    downgradedReason = `Workflow Run 日志检出高危 Prompt Injection 信号（${highRiskSignals.join(', ')}），已打上 untrusted 污点并强制降级为 readonly_scout 且禁止自动批准`
  } else if (req.flowSourceTrust === 'untrusted') {
    downgradedReason =
      'Flow 来源信任级别为 untrusted，已强制降级为 readonly_scout 并禁止自动批准'
  }

  const triggerContext: FlowTrustContext = {
    sourceTrust,
    ...(taintSources.length > 0 ? { taintSources } : {}),
    ...(guardBlocks.length > 0 ? { guardBlocks: guardBlocks.slice(0, 50) } : {}),
    ...(downgradedReason !== undefined ? { downgradedReason } : {}),
  }

  return {
    sourceTrust,
    tainted,
    taintSources,
    forceReadonlyScout: tainted,
    allowAutoApprove: !tainted,
    ...(downgradedReason !== undefined ? { downgradedReason } : {}),
    riskSignals,
    triggerContext,
  }
}

/** 判断触发来源是否属于外部触发（如 GitHub Issue / Workflow Run 或不可信上下文）。 */
export function isExternalTriggerSource(
  triggerSource: ScenarioFlowRunRecord['triggerSource'],
  context?: FlowTrustContext,
): boolean {
  return (
    triggerSource === 'github_issue' ||
    triggerSource === 'github_workflow_run' ||
    isUntrustedFlowContext(context)
  )
}

/**
 * L5 自动批准与高危路径硬降级门禁：
 * - 仅在 `sourceTrust === 'trusted'` 且无 `taintSources` 时允许命中 `auto_if_trusted`；
 * - 仅对外部触发来源（如 `github_issue` / `github_workflow_run`）执行高危路径硬降级：
 *   即便命中 `auto_if_trusted`，若提案涉及 `BUILTIN_HIGH_RISK_PATHS` 或自定义高危路径，
 *   仍强制降级为 `draft: true, autoMerge: false`；
 * - 本地可信触发来源（`schedule` / `event` / `metric` / `manual` 且 `trusted`）不触发高危路径降级。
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

  if (isUntrustedFlowContext(input.triggerContext)) {
    return {
      allowed: false,
      highRiskDowngraded: false,
      reason:
        input.triggerContext?.downgradedReason ??
        '触发上下文包含外部不可信来源（untrusted），已确定性降级为人工审批',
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
    input.triggerContext?.sourceTrust !== 'trusted'
  ) {
    return {
      allowed: false,
      highRiskDowngraded: false,
      reason:
        input.triggerSource === 'github_workflow_run'
          ? 'GitHub Workflow Run 触发未确认为 trusted 无污染上下文，已确定性降级为人工审批'
          : 'GitHub Issue 触发未确认为 trusted 无污染上下文，已确定性降级为人工审批',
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
