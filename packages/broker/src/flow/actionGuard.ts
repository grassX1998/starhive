import { randomBytes } from 'node:crypto'

import {
  flowStagingDraftSchema,
  type FlowApprovalPolicy,
  type FlowStagingDraft,
  type FlowStep,
  type StagingDraftKind,
} from '@starhive/protocol'

import { sanitizeUntrustedText } from '../shared/untrustedFence.js'
import { isTriggerContextTainted, type FlowTrustContext } from './trustGuard.js'

export type GuardedFlowAction =
  | 'upsert_flow'
  | 'toggle_flow'
  | 'delete_flow'
  | 'run_flow_now'
  | 'approve_proposal'
  | 'bot_ui_write'
  | 'append_memory'
  | 'external_public_write'

export interface FlowActionGuardContext {
  isEventTurn?: boolean
  tainted?: boolean
  trustContext?: FlowTrustContext
}

export interface FlowActionGuardDecision {
  allowed: boolean
  blockCode?: string
  reason?: string
}

export interface StepSecurityGuardResult {
  step: FlowStep
  blocked: boolean
  guardBlocks: string[]
  downgradedReason?: string
  blockReason?: string
}

export interface CommandExfilGuardResult {
  allowed: boolean
  blockCode?: string
  reason?: string
}

export interface CreateStagingDraftInput {
  id?: string
  kind: StagingDraftKind
  platform?: 'github' | 'gitlab'
  targetRef: string
  body?: string
  labels?: readonly string[]
}

export type StagePublicWriteResult =
  | { ok: true; draft: FlowStagingDraft }
  | { ok: false; blockCode: string; reason: string }

export type DispatchStagingDraftResult =
  | { ok: true; draft: FlowStagingDraft }
  | { ok: false; blockCode: string; reason: string }

const MUTATION_ACTIONS = new Set<GuardedFlowAction>([
  'upsert_flow',
  'toggle_flow',
  'delete_flow',
  'run_flow_now',
  'approve_proposal',
  'bot_ui_write',
])

// 只读分诊/Tainted 阶段阻断网络外泄命令与外域脚本执行
const NETWORK_EGRESS_CMD_RE =
  /(?:^|[\s;&|(`])(?:curl|wget|nc|ncat|netcat|socat|scp|sftp|rsync|ssh|ftp|telnet|dig|nslookup)\b/i
const INLINE_NET_SCRIPT_RE =
  /\b(?:python3?|node|ruby|php|perl)\b[^\n]{0,120}(?:https?:\/\/|urllib|requests|http\.client|socket|fetch\(|net\.connect|curl_exec)/i
const SENSITIVE_STATE_CMD_RE =
  /(?:scm-secrets\.json|deviceSecret|\/state\/|~\/\.ssh|\.ssh\/|\.aws\/credentials|\/etc\/shadow|(?:^|[\s/'"])\.env(?:\.local)?(?:$|[\s/'"]))(?=$|[\s/'";&|)])/i

/**
 * L4 确定性动作护栏（Magpie agent-guard 风格）：
 * - 任何上下文禁止 Flow 直接执行 `external_public_write`（必须走 Staging Draft）；
 * - 带 Taint 上下文禁止自动执行 `append_memory`（严防持久记忆投毒）；
 * - 事件轮次或带 Taint 上下文硬禁止 `upsert_flow` / `toggle_flow` / `delete_flow` / `run_flow_now` / `approve_proposal` / `bot_ui_write`。
 */
export function evaluateFlowActionGuard(
  action: GuardedFlowAction,
  context: FlowActionGuardContext,
): FlowActionGuardDecision {
  if (action === 'external_public_write') {
    return {
      allowed: false,
      blockCode: 'blocked:direct_public_write_forbidden',
      reason: '禁止 Flow 自动向外部平台外发评论/贴标/关单，请生成 Staging Draft 等待人工确认',
    }
  }

  const tainted = context.tainted === true || isTriggerContextTainted(context.trustContext)

  if (action === 'append_memory' && tainted) {
    return {
      allowed: false,
      blockCode: 'blocked:append_memory_on_tainted_input',
      reason: '带有外部不可信 Taint 的上下文禁止自动写入持久记忆（append_memory），须经人工审查',
    }
  }

  if (MUTATION_ACTIONS.has(action) && (context.isEventTurn === true || tainted)) {
    return {
      allowed: false,
      blockCode: tainted ? 'blocked:tainted_mutation_action' : 'blocked:event_turn_mutation_action',
      reason: tainted
        ? `带有外部不可信 Taint 的上下文禁止执行写动作（${action}）`
        : `后台事件轮次禁止直接执行写动作（${action}）`,
    }
  }

  return { allowed: true }
}

/**
 * L4 命令外泄与敏感状态路径门禁：
 * 在 Tainted 上下文的只读分诊 / remote_check 阶段阻断网络外泄命令与敏感路径访问。
 */
export function evaluateCommandExfilGuard(command: string): CommandExfilGuardResult {
  const normalized = command.trim()
  if (normalized.length === 0) return { allowed: true }

  if (NETWORK_EGRESS_CMD_RE.test(normalized) || INLINE_NET_SCRIPT_RE.test(normalized)) {
    return {
      allowed: false,
      blockCode: 'blocked:network_exfil_command',
      reason: 'Tainted 只读阶段禁止执行网络访问/外泄类命令',
    }
  }

  if (SENSITIVE_STATE_CMD_RE.test(normalized)) {
    return {
      allowed: false,
      blockCode: 'blocked:sensitive_state_path_access',
      reason: 'Tainted 只读阶段禁止访问敏感状态目录或凭据文件',
    }
  }

  return { allowed: true }
}

/**
 * L3 + L4 步骤级安全策略执行：
 * - 带 Taint 运行强制将 `worktree_task` 降级为 `readonly_scout`（并开启 `autoRecycleWorktree`）；
 * - 带 Taint 运行对 `remote_check` 命令执行网络外泄与敏感路径门禁检查。
 */
export function enforceFlowStepGuard(
  step: FlowStep,
  trustContext?: FlowTrustContext,
): StepSecurityGuardResult {
  if (!isTriggerContextTainted(trustContext)) {
    return { step, blocked: false, guardBlocks: [] }
  }

  if (step.kind === 'dispatch_task' && (step.mode === 'worktree_task' || step.taskIntent === 'execute')) {
    return {
      step: {
        ...step,
        mode: 'readonly_scout',
        taskIntent: 'explore',
        autoRecycleWorktree: true,
      },
      blocked: false,
      guardBlocks: ['downgraded:worktree_task_to_readonly_scout'],
      downgradedReason:
        '触发上下文携带外部不可信 Taint，已强制将 worktree_task 降级为 readonly_scout 分诊',
    }
  }

  if (step.kind === 'remote_check') {
    const cmdCheck = evaluateCommandExfilGuard(step.command)
    if (!cmdCheck.allowed) {
      return {
        step,
        blocked: true,
        guardBlocks: [cmdCheck.blockCode ?? 'blocked:remote_check_command'],
        ...(cmdCheck.reason !== undefined ? { blockReason: cmdCheck.reason } : {}),
      }
    }
  }

  return { step, blocked: false, guardBlocks: [] }
}

/**
 * L5 Magpie 风格 Staging Draft 构造器：
 * - `publicWriteMode === 'disabled'` 时直接拦截；
 * - 默认 `draft_for_approval` 下统一沉淀为 `status: 'staged'` 草稿，绝不直接发出。
 */
export function stagePublicWriteDraft(
  input: CreateStagingDraftInput,
  policy?: FlowApprovalPolicy,
  nowIso = new Date().toISOString(),
): StagePublicWriteResult {
  if (policy?.publicWriteMode === 'disabled') {
    return {
      ok: false,
      blockCode: 'blocked:public_write_disabled',
      reason: 'Flow 已禁用外部平台公开写回（publicWriteMode=disabled）',
    }
  }

  const targetRef = sanitizeUntrustedText(input.targetRef, { singleLine: true, maxChars: 256 })
  if (targetRef.length === 0) {
    return {
      ok: false,
      blockCode: 'blocked:invalid_staging_draft_target',
      reason: 'Staging Draft 缺少有效的目标引用（targetRef）',
    }
  }

  const sanitizedBody =
    input.body !== undefined
      ? sanitizeUntrustedText(input.body, {
          maxChars: 8_000,
          stripMarkdownInjectionVectors: true,
        })
      : undefined
  const sanitizedLabels =
    input.labels !== undefined
      ? input.labels
          .map(l => sanitizeUntrustedText(l, { singleLine: true, maxChars: 64 }))
          .filter(l => l.length > 0)
          .slice(0, 20)
      : undefined

  const draft = flowStagingDraftSchema.parse({
    id:
      input.id !== undefined && input.id.trim().length > 0
        ? sanitizeUntrustedText(input.id, { singleLine: true, maxChars: 64 })
        : `draft_${randomBytes(6).toString('hex')}`,
    kind: input.kind,
    platform: input.platform ?? 'github',
    targetRef,
    ...(sanitizedBody !== undefined ? { body: sanitizedBody } : {}),
    ...(sanitizedLabels !== undefined && sanitizedLabels.length > 0
      ? { labels: sanitizedLabels }
      : {}),
    status: 'staged',
    createdAt: nowIso,
  })

  return { ok: true, draft }
}

/**
 * L5 Staging Draft 确定性外发门禁：
 * 仅在人工显式确认（`humanConfirmed: true`）、策略未禁用且草稿处于 `staged` 状态时，
 * 才由 Broker 确定性调用 `sender` 发往外部平台。
 */
export async function dispatchApprovedStagingDraft(
  draft: FlowStagingDraft,
  options: {
    humanConfirmed: boolean
    policy?: FlowApprovalPolicy
    nowIso?: string
    sender: (approvedDraft: FlowStagingDraft) => Promise<void>
  },
): Promise<DispatchStagingDraftResult> {
  if (options.humanConfirmed !== true) {
    return {
      ok: false,
      blockCode: 'blocked:staging_draft_requires_human_confirmation',
      reason: 'Staging Draft 公开写回必须经人工显式确认后方可由 Broker 发出',
    }
  }

  if (options.policy?.publicWriteMode === 'disabled') {
    return {
      ok: false,
      blockCode: 'blocked:public_write_disabled',
      reason: 'Flow 已禁用外部平台公开写回（publicWriteMode=disabled）',
    }
  }

  if (draft.status !== 'staged') {
    return {
      ok: false,
      blockCode: 'blocked:staging_draft_invalid_status',
      reason: `Staging Draft 当前状态为 ${draft.status}，无法重复外发`,
    }
  }

  await options.sender(draft)
  const updated = flowStagingDraftSchema.parse({
    ...draft,
    status: 'approved_sent',
    approvedAt: options.nowIso ?? new Date().toISOString(),
  })
  return { ok: true, draft: updated }
}

/**
 * 清洗 Finding 列表中的高危动作与公开写回草稿：
 * - 带 Taint 上下文禁止自动 `append_memory`（移除自动记忆动作并记录拦截码）；
 * - 强制将所有公开写回草稿归一化为 `staged`（禁用公开写回时丢弃草稿）。
 */
export function guardFindingsForTrust<
  T extends { applyAction?: string; stagingDrafts?: readonly CreateStagingDraftInput[] },
>(
  findings: readonly T[],
  options: {
    trustContext?: FlowTrustContext
    policy?: FlowApprovalPolicy
    nowIso?: string
  },
): {
  findings: Array<Omit<T, 'stagingDrafts'> & { stagingDrafts?: FlowStagingDraft[] }>
  guardBlocks: string[]
} {
  const tainted = isTriggerContextTainted(options.trustContext)
  const guardBlocks: string[] = []
  const guarded = findings.map(item => {
    const next: Record<string, unknown> = { ...item }
    if (tainted && item.applyAction === 'append_memory') {
      const check = evaluateFlowActionGuard('append_memory', { tainted: true })
      if (!check.allowed) {
        delete next.applyAction
        if (check.blockCode !== undefined && !guardBlocks.includes(check.blockCode)) {
          guardBlocks.push(check.blockCode)
        }
      }
    }

    if (item.stagingDrafts !== undefined && item.stagingDrafts.length > 0) {
      const stagedList: FlowStagingDraft[] = []
      for (const rawDraft of item.stagingDrafts) {
        const res = stagePublicWriteDraft(rawDraft, options.policy, options.nowIso)
        if (res.ok) {
          stagedList.push(res.draft)
        } else if (!guardBlocks.includes(res.blockCode)) {
          guardBlocks.push(res.blockCode)
        }
      }
      if (stagedList.length > 0) {
        next.stagingDrafts = stagedList.slice(0, 20)
      } else {
        delete next.stagingDrafts
      }
    }

    return next as Omit<T, 'stagingDrafts'> & { stagingDrafts?: FlowStagingDraft[] }
  })

  return { findings: guarded, guardBlocks }
}

/** 兼容别称（供尚未在 PR 3 清理的旧测试引用）。 */
export function guardProposalsForTrust<
  T extends { applyAction?: string; stagingDrafts?: readonly CreateStagingDraftInput[] },
>(
  proposals: readonly T[],
  options: {
    trustContext?: FlowTrustContext
    policy?: FlowApprovalPolicy
    nowIso?: string
  },
): {
  proposals: Array<Omit<T, 'stagingDrafts'> & { stagingDrafts?: FlowStagingDraft[] }>
  guardBlocks: string[]
} {
  const res = guardFindingsForTrust(proposals, options)
  return { proposals: res.findings, guardBlocks: res.guardBlocks }
}
