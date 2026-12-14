import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'

import type { FlowApprovalPolicy, FlowStagingDraft, HostProposal } from '@starhive/protocol'

import { dispatchApprovedStagingDraft } from './actionGuard.js'

export interface StagingDraftAuditEntry {
  at: string
  proposalId: string
  draftId: string
  kind: FlowStagingDraft['kind']
  platform: FlowStagingDraft['platform']
  targetRef: string
  status: 'approved_sent' | 'blocked' | 'failed'
  actionSummary?: string
  blockCode?: string
  error?: string
}

export interface StagingDraftExecItemResult {
  draftId: string
  ok: boolean
  actionSummary?: string
  blockCode?: string
  reason?: string
}

export interface ExecuteProposalStagingDraftsResult {
  updatedDrafts: FlowStagingDraft[]
  results: StagingDraftExecItemResult[]
  executedCount: number
  auditSummaries: string[]
}

export function appendStagingDraftAudit(filePath: string, entry: StagingDraftAuditEntry): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  appendFileSync(filePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 })
}

export function readStagingDraftAudit(filePath: string): StagingDraftAuditEntry[] {
  if (!existsSync(filePath)) return []
  try {
    return readFileSync(filePath, 'utf8')
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => JSON.parse(line) as StagingDraftAuditEntry)
  } catch {
    return []
  }
}

/**
 * 人工批准提案后由 Broker 确定性执行被勾选的 Staging Draft 写回：
 * - 仅执行 `approvedDraftIds` 显式列出的草稿，绝不默认全选外发；
 * - 强制经由 `dispatchApprovedStagingDraft` 门禁校验 `humanConfirmed === true`；
 * - 每条执行结果均写入结构化 JSONL 审计日志。
 */
export async function executeProposalStagingDrafts(input: {
  proposal: HostProposal
  approvedDraftIds: readonly string[]
  humanConfirmed: boolean
  policy?: FlowApprovalPolicy
  nowIso: string
  auditFilePath?: string
  sender: (draft: FlowStagingDraft) => Promise<{ actionSummary: string }>
}): Promise<ExecuteProposalStagingDraftsResult> {
  const existing = input.proposal.stagingDrafts ?? []
  const wanted = new Set(input.approvedDraftIds.map(id => id.trim()).filter(Boolean))
  if (wanted.size === 0 || existing.length === 0) {
    return { updatedDrafts: [...existing], results: [], executedCount: 0, auditSummaries: [] }
  }

  const updatedDrafts: FlowStagingDraft[] = []
  const results: StagingDraftExecItemResult[] = []
  const auditSummaries: string[] = []
  let executedCount = 0

  for (const draft of existing) {
    if (!wanted.has(draft.id)) {
      updatedDrafts.push(draft)
      continue
    }

    let actionSummary = ''
    try {
      const res = await dispatchApprovedStagingDraft(draft, {
        humanConfirmed: input.humanConfirmed,
        ...(input.policy !== undefined ? { policy: input.policy } : {}),
        nowIso: input.nowIso,
        sender: async approved => {
          const sent = await input.sender(approved)
          actionSummary = sent.actionSummary
        },
      })

      if (!res.ok) {
        updatedDrafts.push(draft)
        results.push({
          draftId: draft.id,
          ok: false,
          blockCode: res.blockCode,
          reason: res.reason,
        })
        if (input.auditFilePath !== undefined) {
          appendStagingDraftAudit(input.auditFilePath, {
            at: input.nowIso,
            proposalId: input.proposal.id,
            draftId: draft.id,
            kind: draft.kind,
            platform: draft.platform,
            targetRef: draft.targetRef,
            status: 'blocked',
            blockCode: res.blockCode,
            error: res.reason,
          })
        }
        continue
      }

      updatedDrafts.push(res.draft)
      executedCount += 1
      const summary = actionSummary || `${draft.kind} -> ${draft.targetRef}`
      auditSummaries.push(summary)
      results.push({ draftId: draft.id, ok: true, actionSummary: summary })
      if (input.auditFilePath !== undefined) {
        appendStagingDraftAudit(input.auditFilePath, {
          at: input.nowIso,
          proposalId: input.proposal.id,
          draftId: draft.id,
          kind: draft.kind,
          platform: draft.platform,
          targetRef: draft.targetRef,
          status: 'approved_sent',
          actionSummary: summary,
        })
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (input.auditFilePath !== undefined) {
        appendStagingDraftAudit(input.auditFilePath, {
          at: input.nowIso,
          proposalId: input.proposal.id,
          draftId: draft.id,
          kind: draft.kind,
          platform: draft.platform,
          targetRef: draft.targetRef,
          status: 'failed',
          error: msg.slice(0, 500),
        })
      }
      throw error
    }
  }

  return { updatedDrafts, results, executedCount, auditSummaries }
}

/** 供 `approveDeviceProposal` 复用的高阶封装：执行已勾选草稿、回写 ProposalStore 并记录归档审计摘要。 */
export async function applyApprovedStagingDraftsForProposal(input: {
  proposal: HostProposal
  approvedDraftIds?: readonly string[]
  humanConfirmed: boolean
  nowIso: string
  auditFilePath?: string
  executeStagingDraft?: (req: { draft: FlowStagingDraft; projectPath?: string }) => Promise<{ actionSummary: string }>
  persistDrafts: (drafts: FlowStagingDraft[]) => Promise<HostProposal | null>
  appendDigest: (line: string, projectPath?: string) => void
}): Promise<HostProposal> {
  const wantDraftIds = input.approvedDraftIds ?? []
  if (wantDraftIds.length === 0) return input.proposal
  if (input.executeStagingDraft === undefined) {
    throw new Error('Staging Draft 写回执行器未就绪（请先配置 SCM 账号）')
  }
  const execRes = await executeProposalStagingDrafts({
    proposal: input.proposal,
    approvedDraftIds: wantDraftIds,
    humanConfirmed: input.humanConfirmed,
    nowIso: input.nowIso,
    ...(input.auditFilePath !== undefined ? { auditFilePath: input.auditFilePath } : {}),
    sender: draft =>
      input.executeStagingDraft!({
        draft,
        ...(input.proposal.scope.kind === 'project'
          ? { projectPath: input.proposal.scope.projectPath }
          : {}),
      }),
  })
  const blocked = execRes.results.find(r => !r.ok)
  if (blocked !== undefined && execRes.executedCount === 0) {
    throw new Error(blocked.reason ?? `Staging Draft 被拦截 (${blocked.blockCode ?? 'blocked'})`)
  }
  if (execRes.executedCount > 0) {
    const synced = await input.persistDrafts(execRes.updatedDrafts)
    input.appendDigest(
      `已人工确认并写回 Staging Draft：${execRes.auditSummaries.join('；')}`,
      input.proposal.scope.kind === 'project' ? input.proposal.scope.projectPath : undefined,
    )
    if (synced !== null) return synced
  }
  return input.proposal
}
