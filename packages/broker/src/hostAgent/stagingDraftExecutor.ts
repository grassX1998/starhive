import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { FlowStagingDraft, HostProposal, StagingDraftEdit } from '@starhive/protocol'

import { dispatchApprovedStagingDraft } from '../flow/actionGuard.js'
import {
  executeGitHubStagingDraft,
  parseGitHubIssueTargetRef,
  type GitHubStagingDraftExecutionResult,
} from '../scm/githubIssues.js'
import type { ScmHttpClient } from '../scm/httpClient.js'
import type { ScmManager } from '../scm/manager.js'
import type { ProposalStore } from './proposalStore.js'
import type { HostAgentStore } from './store.js'
import { DEVICE_HOST_ID, hostDirNameForId } from './storeHelpers.js'

export interface StagingDraftAuditEntry {
  at: string
  proposalId: string
  draftId: string
  kind: FlowStagingDraft['kind']
  platform: FlowStagingDraft['platform']
  targetRef: string
  status: 'approved_sent' | 'blocked' | 'failed'
  url?: string
  blockCode?: string
  error?: string
}

export type StagingDraftExecutorFn = (
  proposal: HostProposal,
  draft: FlowStagingDraft,
) => Promise<{ url?: string } | void>

function auditLogPath(proposalsBaseDir: string): string {
  return join(proposalsBaseDir, hostDirNameForId(DEVICE_HOST_ID), 'staging-draft-audit.jsonl')
}

export function appendStagingDraftAuditLog(
  proposalsBaseDir: string,
  entry: StagingDraftAuditEntry,
): void {
  const file = auditLogPath(proposalsBaseDir)
  mkdirSync(join(proposalsBaseDir, hostDirNameForId(DEVICE_HOST_ID)), {
    recursive: true,
    mode: 0o700,
  })
  appendFileSync(file, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 })
}

export function readStagingDraftAuditLog(proposalsBaseDir: string): StagingDraftAuditEntry[] {
  const file = auditLogPath(proposalsBaseDir)
  if (!existsSync(file)) return []
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .map(line => JSON.parse(line) as StagingDraftAuditEntry)
  } catch {
    return []
  }
}

/**
 * 创建基于 `ScmManager` 与 `<root>/state/scm-secrets.json` 的 GitHub Staging Draft 确定性写回执行器。
 */
export function createGitHubStagingDraftExecutor(deps: {
  getScm?: () => ScmManager | null | undefined
  httpClient?: ScmHttpClient
}): StagingDraftExecutorFn {
  return async (proposal, draft): Promise<GitHubStagingDraftExecutionResult> => {
    const scm = deps.getScm?.()
    if (scm === null || scm === undefined || scm.resolveGitHubIssueTarget === undefined) {
      throw new Error('SCM 服务未就绪，无法执行 GitHub Staging Draft 写回')
    }
    const projectPath = proposal.scope.kind === 'project' ? proposal.scope.projectPath : undefined
    let parsedOwnerRepo: string | undefined
    try {
      parsedOwnerRepo = parseGitHubIssueTargetRef(draft.targetRef).ownerRepo
    } catch {
      parsedOwnerRepo = undefined
    }
    const target =
      parsedOwnerRepo !== undefined
        ? await scm.resolveGitHubIssueTarget({
            ownerRepo: parsedOwnerRepo,
            ...(projectPath !== undefined ? { projectPath } : {}),
          })
        : projectPath !== undefined
          ? await scm.resolveGitHubIssueTarget({ projectPath })
          : null
    if (target === null) {
      throw new Error(`未找到与 ${draft.targetRef} 匹配的 GitHub SCM 账号凭据`)
    }
    return executeGitHubStagingDraft(target, draft, deps.httpClient)
  }
}

/**
 * 人工批准提案后确定性执行已勾选的 Staging Draft 写回，并记录完整审计日志：
 * - 强制经 `dispatchApprovedStagingDraft` 校验 `humanConfirmed === true`；
 * - 未勾选的草稿保持 `staged` 不发送；
 * - 每次写回（成功/拦截/失败）均落盘 `staging-draft-audit.jsonl` 与归档摘要。
 */
export async function executeApprovedProposalStagingDrafts(input: {
  proposal: HostProposal
  approvedDraftIds?: readonly string[]
  editedDrafts?: readonly StagingDraftEdit[]
  humanConfirmed: boolean
  proposals: ProposalStore
  store: HostAgentStore
  executor?: StagingDraftExecutorFn
  nowIso: string
}): Promise<HostProposal> {
  const { proposal, approvedDraftIds, editedDrafts, humanConfirmed, proposals, store, executor, nowIso } = input
  if (
    approvedDraftIds === undefined ||
    approvedDraftIds.length === 0 ||
    proposal.stagingDrafts === undefined ||
    proposal.stagingDrafts.length === 0
  ) {
    return proposal
  }

  const wantedIds = new Set(approvedDraftIds)
  const editsById = new Map<string, StagingDraftEdit>()
  for (const edit of editedDrafts ?? []) {
    editsById.set(edit.id, edit)
  }
  const nextDrafts: FlowStagingDraft[] = []
  let changed = false

  for (const rawDraft of proposal.stagingDrafts) {
    if (!wantedIds.has(rawDraft.id)) {
      nextDrafts.push(rawDraft)
      continue
    }
    const edit = editsById.get(rawDraft.id)
    const draft: FlowStagingDraft =
      edit !== undefined
        ? {
            ...rawDraft,
            ...(edit.body !== undefined ? { body: edit.body } : {}),
            ...(edit.labels !== undefined ? { labels: edit.labels } : {}),
          }
        : rawDraft

    if (!humanConfirmed) {
      const blocked = await dispatchApprovedStagingDraft(draft, {
        humanConfirmed: false,
        nowIso,
        sender: async () => undefined,
      })
      appendStagingDraftAuditLog(proposals.baseDir, {
        at: nowIso,
        proposalId: proposal.id,
        draftId: draft.id,
        kind: draft.kind,
        platform: draft.platform,
        targetRef: draft.targetRef,
        status: 'blocked',
        ...(!blocked.ok ? { blockCode: blocked.blockCode, error: blocked.reason } : {}),
      })
      nextDrafts.push(draft)
      continue
    }

    if (executor === undefined) {
      const errMsg = 'Staging Draft 写回执行器未配置'
      appendStagingDraftAuditLog(proposals.baseDir, {
        at: nowIso,
        proposalId: proposal.id,
        draftId: draft.id,
        kind: draft.kind,
        platform: draft.platform,
        targetRef: draft.targetRef,
        status: 'failed',
        error: errMsg,
      })
      throw new Error(errMsg)
    }

    let resultUrl: string | undefined
    try {
      const res = await dispatchApprovedStagingDraft(draft, {
        humanConfirmed: true,
        nowIso,
        sender: async approved => {
          const sent = await executor(proposal, approved)
          if (sent && typeof sent === 'object' && 'url' in sent && typeof sent.url === 'string') {
            resultUrl = sent.url
          }
        },
      })
      if (!res.ok) {
        appendStagingDraftAuditLog(proposals.baseDir, {
          at: nowIso,
          proposalId: proposal.id,
          draftId: draft.id,
          kind: draft.kind,
          platform: draft.platform,
          targetRef: draft.targetRef,
          status: 'blocked',
          blockCode: res.blockCode,
          error: res.reason,
        })
        nextDrafts.push(draft)
        continue
      }
      changed = true
      nextDrafts.push(res.draft)
      appendStagingDraftAuditLog(proposals.baseDir, {
        at: nowIso,
        proposalId: proposal.id,
        draftId: draft.id,
        kind: draft.kind,
        platform: draft.platform,
        targetRef: draft.targetRef,
        status: 'approved_sent',
        ...(resultUrl !== undefined ? { url: resultUrl } : {}),
      })
      store.appendArchiveDigest(DEVICE_HOST_ID, {
        at: nowIso,
        kind: 'proposal',
        refId: proposal.id,
        line: `已人工确认执行公开写回 [${draft.kind}] → ${draft.targetRef}`,
        ...(proposal.scope.kind === 'project' ? { projectPath: proposal.scope.projectPath } : {}),
      })
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error)
      appendStagingDraftAuditLog(proposals.baseDir, {
        at: nowIso,
        proposalId: proposal.id,
        draftId: draft.id,
        kind: draft.kind,
        platform: draft.platform,
        targetRef: draft.targetRef,
        status: 'failed',
        error: errMsg.slice(0, 500),
      })
      throw error
    }
  }

  if (!changed) return proposal
  return proposals.updateStagingDrafts(DEVICE_HOST_ID, proposal.id, nextDrafts, nowIso) ?? proposal
}

export function isStagingDraftOnlyProposal(
  proposal: HostProposal,
  approvedDraftIds?: readonly string[],
): boolean {
  return (
    proposal.scope.kind !== 'project' &&
    proposal.applyAction !== 'append_memory' &&
    (approvedDraftIds?.length ?? 0) > 0 &&
    (proposal.stagingDrafts?.length ?? 0) > 0
  )
}
