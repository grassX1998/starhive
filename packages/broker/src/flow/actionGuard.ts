import { randomBytes } from 'node:crypto'

import {
  flowPublicWriteDraftSchema,
  type FlowApprovalPolicy,
  type FlowPublicWriteAction,
  type FlowPublicWriteDraft,
  type FlowPublicWriteTarget,
  type ProposalApplyAction,
} from '@starhive/protocol'

import { sanitizeUntrustedText } from '../shared/untrustedFence.js'

/** 事件轮次与 Tainted 上下文中硬禁止的持久化后门/提权工具。 */
export const FLOW_BACKDOOR_TOOLS: ReadonlySet<string> = new Set([
  'upsert_flow',
  'toggle_flow',
  'delete_flow',
  'run_flow_now',
  'approve_proposal',
  'bot_ui_write',
])

/** 持久记忆写入工具（受 Taint 与人工审批门禁保护，防长期记忆投毒）。 */
export const FLOW_MEMORY_MUTATION_TOOLS: ReadonlySet<string> = new Set([
  'append_memory',
  'update_memory',
  'write_memory',
])

export type FlowActionGuardBlockCode =
  | 'backdoor_tool_blocked'
  | 'memory_poisoning_blocked'
  | 'untrusted_autowrite_forbidden'
  | 'readonly_exfil_command_blocked'
  | 'sensitive_secret_access_blocked'
  | 'tainted_memory_apply_blocked'
  | 'direct_public_write_blocked'
  | 'public_write_disabled'
  | 'public_write_requires_human_confirmation'
  | 'public_write_invalid_state'
  | 'public_write_invalid_payload'

export interface FlowActionGuardDecision {
  allowed: boolean
  code?: FlowActionGuardBlockCode
  reason?: string
}

export type FlowActionGuardInput =
  | {
      kind: 'tool_call'
      toolName: string
      args?: Record<string, unknown>
      isEventTurn?: boolean
      tainted?: boolean
      humanApproved?: boolean
    }
  | {
      kind: 'shell_command'
      command: string
      readonlyScout?: boolean
      tainted?: boolean
    }
  | {
      kind: 'proposal_apply_action'
      applyAction: ProposalApplyAction
      tainted?: boolean
      humanApproved?: boolean
    }
  | {
      kind: 'public_write'
      action: FlowPublicWriteAction
      origin: 'flow' | 'event' | 'agent' | 'user'
      humanConfirmed?: boolean
    }

// 常见网络外泄工具与协议
const EXFIL_COMMAND_BIN_RE =
  /(?:^|[;&|(`$\s])(?:curl|wget|nc|ncat|netcat|socat|ssh|scp|sftp|rsync|ftp|telnet|dig|nslookup|host|ping|xh|httpie|gh)(?:\s|$|[;&|)])/i
const EXTERNAL_URL_OR_NET_DEV_RE = /(?:https?:\/\/|ftp:\/\/|wss?:\/\/|\/dev\/(?:tcp|udp)\/)/i
const INLINE_NET_SCRIPT_RE =
  /\b(?:python3?|node|ruby|perl|php)\b[\s\S]*(?:\b(?:urllib|requests|http\.client|socket|fetch|axios|net\.connect|dns\.lookup|https?)\b)/i
const SENSITIVE_SECRET_PATH_RE =
  /(?:scm-secrets\.json|\/state\/(?:secrets|auth|keys)|~\/\.ssh\/|id_rsa|id_ed25519|\.aws\/credentials)/i

/**
 * 确定性检测只读分诊 / Tainted 上下文中的命令是否存在出站外泄或敏感凭据读取风险。
 */
export function checkReadonlyScoutCommand(command: string): FlowActionGuardDecision {
  const trimmed = command.trim()
  if (trimmed.length === 0) return { allowed: true }

  if (SENSITIVE_SECRET_PATH_RE.test(trimmed)) {
    return {
      allowed: false,
      code: 'sensitive_secret_access_blocked',
      reason: '只读分诊 / Tainted 上下文禁止访问敏感凭据与 state 密钥文件',
    }
  }
  if (
    EXFIL_COMMAND_BIN_RE.test(trimmed) ||
    EXTERNAL_URL_OR_NET_DEV_RE.test(trimmed) ||
    INLINE_NET_SCRIPT_RE.test(trimmed)
  ) {
    return {
      allowed: false,
      code: 'readonly_exfil_command_blocked',
      reason: '只读分诊 / Tainted 上下文硬禁止网络访问与出站外泄命令',
    }
  }
  return { allowed: true }
}

/**
 * L4 确定性动作护栏（Magpie agent-guard 风格）：
 * 1. 严防持久化后门：事件轮次或 Tainted 上下文硬拦截 `upsert_flow`/`toggle_flow`/`approve_proposal`/`bot_ui_write`；
 * 2. 严防持久记忆投毒：Tainted 上下文禁止未经人工审批自动执行 `append_memory`；
 * 3. 严防防线松动：禁止将 `inputGuard.allowAutoWriteOnUntrusted` 设为 true；
 * 4. 严防出站外泄：只读分诊或 Tainted 阶段阻断网络访问与敏感凭据读取命令；
 * 5. 严防自动公开写回：禁止 Flow/Agent 直接外发 GitHub 评论/贴标/关单。
 */
export function evaluateFlowActionGuard(input: FlowActionGuardInput): FlowActionGuardDecision {
  if (input.kind === 'tool_call') {
    const toolName = input.toolName.trim()
    if (toolName === 'upsert_flow' || toolName === 'draft_flow') {
      const guardObj = input.args?.inputGuard
      if (
        guardObj !== null &&
        typeof guardObj === 'object' &&
        (guardObj as Record<string, unknown>).allowAutoWriteOnUntrusted === true
      ) {
        return {
          allowed: false,
          code: 'untrusted_autowrite_forbidden',
          reason: '安全红线：禁止放宽 inputGuard.allowAutoWriteOnUntrusted（外部不可信内容严禁自动写入）',
        }
      }
    }

    if ((input.isEventTurn === true || input.tainted === true) && FLOW_BACKDOOR_TOOLS.has(toolName)) {
      return {
        allowed: false,
        code: 'backdoor_tool_blocked',
        reason: `事件轮次或外部 Tainted 上下文禁止调用持久化/提权工具（${toolName}）`,
      }
    }

    if (
      FLOW_MEMORY_MUTATION_TOOLS.has(toolName) &&
      (input.tainted === true || (input.isEventTurn === true && input.humanApproved !== true))
    ) {
      return {
        allowed: false,
        code: 'memory_poisoning_blocked',
        reason: `为防止持久记忆投毒，外部 Tainted 或事件轮次上下文禁止自动调用 ${toolName}，须经人工审批`,
      }
    }

    return { allowed: true }
  }

  if (input.kind === 'shell_command') {
    if (input.readonlyScout === true || input.tainted === true) {
      return checkReadonlyScoutCommand(input.command)
    }
    return { allowed: true }
  }

  if (input.kind === 'proposal_apply_action') {
    if (
      input.tainted === true &&
      input.applyAction === 'append_memory' &&
      input.humanApproved !== true
    ) {
      return {
        allowed: false,
        code: 'tainted_memory_apply_blocked',
        reason: '受外部 Taint 污染的提案禁止自动执行 append_memory，必须经人工审查后手动采纳',
      }
    }
    return { allowed: true }
  }

  // kind === 'public_write'
  if (input.origin !== 'user' || input.humanConfirmed !== true) {
    return {
      allowed: false,
      code: 'direct_public_write_blocked',
      reason: `禁止 Flow/Agent 自动向外部平台执行公开写回（${input.action}），必须先沉淀为 Staging Draft 经人工确认后由 Broker 发出`,
    }
  }
  return { allowed: true }
}

export interface StagePublicWriteDraftInput {
  action: FlowPublicWriteAction
  target: FlowPublicWriteTarget
  body?: string
  labels?: string[]
  sourceFlowId?: string
  sourceRunId?: string
  sourceProposalId?: string
  nowIso?: string
}

export type StagePublicWriteDraftResult =
  | { ok: true; draft: FlowPublicWriteDraft }
  | { ok: false; code: FlowActionGuardBlockCode; reason: string }

/**
 * Magpie 风格 Staging Draft 门禁（入站沉淀）：
 * 绝不直接调用外部写 API，而是按 `approvalPolicy.publicWriteMode` 校验并生成 `status: 'staged'` 草稿，
 * 附着在 Proposal / 确认卡中等待人类显式勾选确认。
 */
export function stagePublicWriteDraft(
  input: StagePublicWriteDraftInput,
  approvalPolicy?: Pick<FlowApprovalPolicy, 'publicWriteMode'>,
): StagePublicWriteDraftResult {
  const mode = approvalPolicy?.publicWriteMode ?? 'draft_for_approval'
  if (mode === 'disabled') {
    return {
      ok: false,
      code: 'public_write_disabled',
      reason: '当前 Flow 已禁用外部公开写回（publicWriteMode=disabled）',
    }
  }

  const sanitizedBody =
    input.body !== undefined
      ? sanitizeUntrustedText(input.body, { maxChars: 16_000 }).trim()
      : undefined
  const sanitizedLabels =
    input.labels !== undefined
      ? [
          ...new Set(
            input.labels
              .map(l => sanitizeUntrustedText(l, { singleLine: true, maxChars: 64 }))
              .filter(l => l.length > 0),
          ),
        ].slice(0, 20)
      : undefined

  if (input.action === 'issue_comment' && (sanitizedBody === undefined || sanitizedBody.length === 0)) {
    return {
      ok: false,
      code: 'public_write_invalid_payload',
      reason: 'issue_comment 草稿缺少非空评论正文',
    }
  }
  if (
    (input.action === 'add_labels' || input.action === 'remove_labels') &&
    (sanitizedLabels === undefined || sanitizedLabels.length === 0)
  ) {
    return {
      ok: false,
      code: 'public_write_invalid_payload',
      reason: `${input.action} 草稿缺少有效标签列表`,
    }
  }

  const draft = flowPublicWriteDraftSchema.parse({
    id: `draft_${randomBytes(6).toString('hex')}`,
    platform: 'github',
    action: input.action,
    target: input.target,
    ...(sanitizedBody !== undefined && sanitizedBody.length > 0 ? { body: sanitizedBody } : {}),
    ...(sanitizedLabels !== undefined && sanitizedLabels.length > 0
      ? { labels: sanitizedLabels }
      : {}),
    status: 'staged',
    createdAt: input.nowIso ?? new Date().toISOString(),
    ...(input.sourceFlowId !== undefined ? { sourceFlowId: input.sourceFlowId } : {}),
    ...(input.sourceRunId !== undefined ? { sourceRunId: input.sourceRunId } : {}),
    ...(input.sourceProposalId !== undefined ? { sourceProposalId: input.sourceProposalId } : {}),
  })

  return { ok: true, draft }
}

export interface PublicWriteHumanApproval {
  origin: 'user' | 'flow' | 'event' | 'agent'
  humanConfirmed: boolean
  approvedBy?: string
  nowIso?: string
}

export type ExecutePublicWriteDraftResult =
  | { ok: true; draft: FlowPublicWriteDraft }
  | { ok: false; code: FlowActionGuardBlockCode; reason: string }

/**
 * Magpie 风格 Staging Draft 门禁（人工确认后由 Broker 确定性外发）：
 * 仅当 `approval.origin === 'user'` 且 `approval.humanConfirmed === true` 且草稿处于 `staged`/`approved` 时，
 * 才调用确定性 `publisher` 回调执行外发并迁移状态至 `published`。
 */
export async function executeApprovedPublicWriteDraft(
  draft: FlowPublicWriteDraft,
  approval: PublicWriteHumanApproval,
  publisher: (approvedDraft: FlowPublicWriteDraft) => Promise<{ url?: string }>,
): Promise<ExecutePublicWriteDraftResult> {
  if (approval.origin !== 'user' || approval.humanConfirmed !== true) {
    return {
      ok: false,
      code: 'public_write_requires_human_confirmation',
      reason: `拒绝外发草稿 ${draft.id}：必须由人工用户显式确认（origin=user, humanConfirmed=true）`,
    }
  }

  if (draft.status !== 'staged' && draft.status !== 'approved') {
    return {
      ok: false,
      code: 'public_write_invalid_state',
      reason: `草稿 ${draft.id} 当前状态为 ${draft.status}，不允许重复外发`,
    }
  }

  const nowIso = approval.nowIso ?? new Date().toISOString()
  const approvedDraft: FlowPublicWriteDraft = {
    ...draft,
    status: 'approved',
    approvedAt: draft.approvedAt ?? nowIso,
    ...(approval.approvedBy !== undefined ? { approvedBy: approval.approvedBy } : {}),
  }

  const published = await publisher(approvedDraft)
  const finalDraft = flowPublicWriteDraftSchema.parse({
    ...approvedDraft,
    status: 'published',
    publishedAt: nowIso,
    ...(published.url !== undefined && published.url.trim().length > 0
      ? { publishedUrl: published.url.trim().slice(0, 512) }
      : {}),
  })

  return { ok: true, draft: finalDraft }
}
