import {
  evaluateHighRiskPaths,
  type FlowInputGuard,
  type FlowMinAuthorTier,
  type FlowTrustTier,
  type HighRiskPathMatch,
  type TaskDeliveryOverride,
} from '@starhive/protocol'

import type { PromptInjectionSignal } from '../shared/untrustedFence.js'

export type FlowTaintLevel = 'none' | 'untrusted_external'

export interface FlowTrustTriggerContext {
  trustTier?: FlowTrustTier
  taint?: FlowTaintLevel
  taintSources?: string[]
  guardBlocks?: string[]
  downgradedReason?: string
  triggerAuthorizedByT0?: boolean
}

export interface ExternalActorIdentity {
  login?: string
  authorAssociation?: string
  /** 可选来源标识（如 `issue:#123`、`comment:#123:c456`）。 */
  label?: string
}

export interface ExternalTrustInput {
  sourceLabel?: string
  author: ExternalActorIdentity
  comments?: readonly ExternalActorIdentity[]
  /** 触发该次运行的动作发起者（例如给外部 Issue 打标签的维护者）。 */
  triggerActor?: ExternalActorIdentity
  /** 前置扫描检测到的 Prompt 注入风险信号。 */
  injectionSignals?: readonly PromptInjectionSignal[]
}

export interface ExternalTrustEvaluation {
  /** Issue 作者本人的信任等级。 */
  authorTier: FlowTrustTier
  /** 综合正文与全部纳入上下文评论后的有效最低信任等级。 */
  effectiveTrustTier: FlowTrustTier
  /** 是否满足 Flow `inputGuard.minAuthorTier` 准入门槛。 */
  allowedByMinAuthorTier: boolean
  /** 若拒绝准入，给出确定性原因。 */
  rejectReason?: string
  /** 触发动作是否由 T0 维护者授权（独立于数据 Taint）。 */
  triggerAuthorizedByT0: boolean
  /** 是否携带不可信外部输入污染（Taint 传染铁律）。 */
  tainted: boolean
  taint: FlowTaintLevel
  taintSources: string[]
  /** 受污染上下文强制锁定 `readonly_scout`，绝不允许直通 `worktree_task`。 */
  effectiveStepMode: 'readonly_scout' | 'allow_configured'
  /** 仅 T0 作者且零外部评论污染时才允许命中 `auto_if_trusted`。 */
  canAutoApprove: boolean
  /** 受污染上下文禁止自动写入长期记忆（防记忆投毒）。 */
  allowAppendMemory: boolean
  guardBlocks: string[]
  downgradedReason?: string
  triggerContext: FlowTrustTriggerContext
}

export interface AutoApproveDeliveryGuardResult {
  highRisk: boolean
  effectiveDeliveryOverride?: TaskDeliveryOverride
  downgradedReason?: string
  matches: HighRiskPathMatch[]
}

const T0_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])
const T1_ASSOCIATIONS = new Set(['CONTRIBUTOR'])

function tierRank(tier: FlowTrustTier): number {
  switch (tier) {
    case 'T0':
      return 0
    case 'T1':
      return 1
    case 'T2':
      return 2
  }
}

function normalizeLogin(login?: string): string {
  return (login ?? '').trim().toLowerCase()
}

function normalizeAssociation(raw?: string): string {
  return (raw ?? '').trim().toUpperCase()
}

function formatActorSource(actor: ExternalActorIdentity, fallbackLabel: string): string {
  const label = actor.label?.trim() || fallbackLabel
  const login = actor.login?.trim() || 'unknown'
  const assoc = normalizeAssociation(actor.authorAssociation) || 'NONE'
  return `${label}:@${login}[${assoc}]`
}

/**
 * 基于 GitHub API 权威 `author_association` 与 `inputGuard.trustedAuthors` 白名单，
 * 确定性计算不可篡改的作者信任分级（T0 / T1 / T2）。
 */
export function classifyAuthorTrustTier(
  actor: ExternalActorIdentity,
  inputGuard?: Pick<FlowInputGuard, 'trustedAuthors'>,
): FlowTrustTier {
  const login = normalizeLogin(actor.login)
  if (login.length > 0 && inputGuard?.trustedAuthors !== undefined) {
    for (const trusted of inputGuard.trustedAuthors) {
      if (normalizeLogin(trusted) === login) return 'T0'
    }
  }
  const assoc = normalizeAssociation(actor.authorAssociation)
  if (T0_ASSOCIATIONS.has(assoc)) return 'T0'
  if (T1_ASSOCIATIONS.has(assoc)) return 'T1'
  return 'T2'
}

/**
 * 判定作者信任等级是否满足 `inputGuard.minAuthorTier` 准入门槛。
 */
export function isAuthorTierAllowed(
  authorTier: FlowTrustTier,
  minAuthorTier: FlowMinAuthorTier = 'maintainer_only',
): boolean {
  switch (minAuthorTier) {
    case 'maintainer_only':
      return authorTier === 'T0'
    case 'contributor_or_above':
      return authorTier === 'T0' || authorTier === 'T1'
    case 'any_with_taint':
      return true
  }
}

/**
 * 判断运行上下文是否带有不可信外部输入污染（Taint）。
 */
export function isRunContextTainted(ctx?: FlowTrustTriggerContext): boolean {
  if (ctx === undefined) return false
  if (ctx.taint === 'untrusted_external') return true
  if (ctx.taintSources !== undefined && ctx.taintSources.length > 0) return true
  return ctx.trustTier === 'T1' || ctx.trustTier === 'T2'
}

/**
 * 评估外部触发输入（如 GitHub Issue + 评论）的信任分级、Taint 传染状态与强制降级策略：
 * - Taint 传染铁律：正文或任意一条被纳入上下文的评论作者低于 T0，整个运行即永久标为 `untrusted_external`；
 * - 即使 T0 维护者给外部 Issue 打标签授权触发，正文数据仍带 Taint，强制锁定 `readonly_scout` 并要求人工审批；
 * - 仅当 T0 维护者本人提交且上下文零外部评论时，才允许命中 `auto_if_trusted`。
 */
export function evaluateExternalTrustContext(
  input: ExternalTrustInput,
  inputGuard?: FlowInputGuard,
): ExternalTrustEvaluation {
  const minAuthorTier: FlowMinAuthorTier = inputGuard?.minAuthorTier ?? 'maintainer_only'
  const authorTier = classifyAuthorTrustTier(input.author, inputGuard)
  const triggerActorTier =
    input.triggerActor !== undefined
      ? classifyAuthorTrustTier(input.triggerActor, inputGuard)
      : authorTier
  const triggerAuthorizedByT0 = triggerActorTier === 'T0'
  const allowedByMinAuthorTier = isAuthorTierAllowed(authorTier, minAuthorTier)

  const taintSources: string[] = []
  let lowestTier: FlowTrustTier = authorTier

  if (authorTier !== 'T0') {
    taintSources.push(formatActorSource(input.author, input.sourceLabel ?? 'issue'))
  }

  for (let i = 0; i < (input.comments?.length ?? 0); i += 1) {
    const comment = input.comments![i]!
    const cTier = classifyAuthorTrustTier(comment, inputGuard)
    if (tierRank(cTier) > tierRank(lowestTier)) {
      lowestTier = cTier
    }
    if (cTier !== 'T0') {
      taintSources.push(formatActorSource(comment, `comment#${i + 1}`))
    }
  }

  const tainted = taintSources.length > 0 || lowestTier !== 'T0'
  const taint: FlowTaintLevel = tainted ? 'untrusted_external' : 'none'
  const guardBlocks: string[] = []
  for (const sig of input.injectionSignals ?? []) {
    const entry = `injection_signal:${sig}`
    if (!guardBlocks.includes(entry)) guardBlocks.push(entry)
  }

  let downgradedReason: string | undefined
  if (tainted) {
    const preview = taintSources.slice(0, 3).join(', ')
    const more = taintSources.length > 3 ? ` 等 ${taintSources.length} 处` : ''
    downgradedReason = triggerAuthorizedByT0
      ? `触发动作由 T0 维护者授权，但上下文包含外部不可信输入（${preview}${more}），已强制降级为 readonly_scout 与人工审批`
      : `外部不可信输入（${lowestTier}：${preview}${more}）已触发 Taint 传染保护，强制降级为 readonly_scout 并要求人工审批`
  }

  const rejectReason = allowedByMinAuthorTier
    ? undefined
    : `作者信任等级 ${authorTier} 未满足 Flow 准入门槛（minAuthorTier=${minAuthorTier}）`

  const triggerContext: FlowTrustTriggerContext = {
    trustTier: lowestTier,
    taint,
    ...(taintSources.length > 0 ? { taintSources } : {}),
    ...(guardBlocks.length > 0 ? { guardBlocks } : {}),
    ...(downgradedReason !== undefined ? { downgradedReason } : {}),
    triggerAuthorizedByT0,
  }

  return {
    authorTier,
    effectiveTrustTier: lowestTier,
    allowedByMinAuthorTier,
    ...(rejectReason !== undefined ? { rejectReason } : {}),
    triggerAuthorizedByT0,
    tainted,
    taint,
    taintSources,
    effectiveStepMode: tainted ? 'readonly_scout' : 'allow_configured',
    canAutoApprove: !tainted && authorTier === 'T0',
    allowAppendMemory: !tainted && authorTier === 'T0',
    guardBlocks,
    ...(downgradedReason !== undefined ? { downgradedReason } : {}),
    triggerContext,
  }
}

/**
 * 对 `auto_if_trusted` 派发前的提案变更文件执行 `BUILTIN_HIGH_RISK_PATHS` 确定性扫描：
 * 即使由 T0 维护者触发且无外部 Taint，只要命中高危路径即强制降级为 Draft PR 并禁用 autoMerge。
 */
export function enforceAutoApproveDeliveryGuard(input: {
  affectedFiles: readonly string[]
  deliveryOverride?: TaskDeliveryOverride
  customHighRiskPaths?: readonly string[]
}): AutoApproveDeliveryGuardResult {
  const evaluated = evaluateHighRiskPaths(input.affectedFiles, input.customHighRiskPaths)
  if (!evaluated.highRisk) {
    return {
      highRisk: false,
      ...(input.deliveryOverride !== undefined
        ? { effectiveDeliveryOverride: input.deliveryOverride }
        : {}),
      matches: [],
    }
  }
  return {
    highRisk: true,
    effectiveDeliveryOverride: {
      ...input.deliveryOverride,
      draft: true,
      autoMerge: false,
    },
    ...(evaluated.reason !== undefined ? { downgradedReason: evaluated.reason } : {}),
    matches: evaluated.matches,
  }
}
