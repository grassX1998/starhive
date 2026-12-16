import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { FlowStagingDraft, StagingDraftEdit } from '@starhive/protocol'

import { dispatchApprovedStagingDraft } from '../flow/actionGuard.js'
import {
  executeGitHubStagingDraft,
  parseGitHubIssueTargetRef,
  type GitHubStagingDraftExecutionResult,
} from '../scm/githubIssues.js'
import type { ScmHttpClient } from '../scm/httpClient.js'
import type { ScmManager } from '../scm/manager.js'

export interface TaskStagingDraftAuditEntry {
  at: string
  chatId: string
  draftId: string
  kind: FlowStagingDraft['kind']
  platform: FlowStagingDraft['platform']
  targetRef: string
  status: 'approved_sent' | 'discarded' | 'blocked' | 'failed'
  url?: string
  blockCode?: string
  error?: string
}

export type TaskStagingDraftExecutorFn = (
  context: { chatId: string; projectPath?: string },
  draft: FlowStagingDraft,
) => Promise<{ url?: string } | void>

export function telemetryStagingDraftAuditLogPath(brokerRoot: string): string {
  return join(brokerRoot, 'state', 'telemetry', 'staging-draft-audit.jsonl')
}

export function appendTaskStagingDraftAuditLog(
  brokerRoot: string,
  entry: TaskStagingDraftAuditEntry,
): void {
  const file = telemetryStagingDraftAuditLogPath(brokerRoot)
  mkdirSync(join(brokerRoot, 'state', 'telemetry'), { recursive: true, mode: 0o700 })
  appendFileSync(file, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 })
}

export function readTaskStagingDraftAuditLog(brokerRoot: string): TaskStagingDraftAuditEntry[] {
  const file = telemetryStagingDraftAuditLogPath(brokerRoot)
  if (!existsSync(file)) return []
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .map(line => JSON.parse(line) as TaskStagingDraftAuditEntry)
  } catch {
    return []
  }
}

async function executeGitHubDraftForProject(
  deps: { getScm?: () => ScmManager | null | undefined; httpClient?: ScmHttpClient },
  projectPath: string | undefined,
  draft: FlowStagingDraft,
): Promise<GitHubStagingDraftExecutionResult> {
  const scm = deps.getScm?.()
  if (scm === null || scm === undefined || scm.resolveGitHubIssueTarget === undefined) {
    throw new Error('SCM 服务未就绪，无法执行 GitHub Staging Draft 写回')
  }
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

/** 创建面向 Plan Task 载体的 GitHub Staging Draft 确定性写回执行器。 */
export function createGitHubTaskStagingDraftExecutor(deps: {
  getScm?: () => ScmManager | null | undefined
  httpClient?: ScmHttpClient
}): TaskStagingDraftExecutorFn {
  return async (context, draft): Promise<GitHubStagingDraftExecutionResult> =>
    executeGitHubDraftForProject(deps, context.projectPath, draft)
}

/**
 * 面向 Plan Task 的确定性 Staging Draft 外发与丢弃执行器：
 * - 强制校验 `humanConfirmed === true`，未确认时记录 `blocked` 审计日志并拒绝；
 * - 逐条执行已勾选草稿写回、支持丢弃未勾选草稿，并将所有记录落盘 `state/telemetry/staging-draft-audit.jsonl`。
 */
export async function executeTaskStagingDrafts(input: {
  brokerRoot: string
  chatId: string
  projectPath?: string
  stagingDrafts: readonly FlowStagingDraft[]
  approvedDraftIds: readonly string[]
  editedDrafts?: readonly StagingDraftEdit[]
  discardDraftIds?: readonly string[]
  humanConfirmed: boolean
  executor?: TaskStagingDraftExecutorFn
  nowIso: string
}): Promise<{
  stagingDrafts: FlowStagingDraft[]
  sentCount: number
  discardedCount: number
  changed: boolean
}> {
  const {
    brokerRoot,
    chatId,
    projectPath,
    stagingDrafts,
    approvedDraftIds,
    editedDrafts,
    discardDraftIds,
    humanConfirmed,
    executor,
    nowIso,
  } = input
  const approvedSet = new Set(approvedDraftIds)
  const discardSet = new Set(discardDraftIds ?? [])
  const editsById = new Map<string, StagingDraftEdit>()
  for (const edit of editedDrafts ?? []) {
    editsById.set(edit.id, edit)
  }

  if (!humanConfirmed) {
    for (const rawDraft of stagingDrafts) {
      if (!approvedSet.has(rawDraft.id)) continue
      const blocked = await dispatchApprovedStagingDraft(rawDraft, {
        humanConfirmed: false,
        nowIso,
        sender: async () => undefined,
      })
      appendTaskStagingDraftAuditLog(brokerRoot, {
        at: nowIso,
        chatId,
        draftId: rawDraft.id,
        kind: rawDraft.kind,
        platform: rawDraft.platform,
        targetRef: rawDraft.targetRef,
        status: 'blocked',
        ...(!blocked.ok ? { blockCode: blocked.blockCode, error: blocked.reason } : {}),
      })
    }
    throw new Error('Staging Draft 外发必须由人工显式确认（humanConfirmed === true）')
  }

  const nextDrafts: FlowStagingDraft[] = []
  let sentCount = 0
  let discardedCount = 0
  let changed = false

  for (const rawDraft of stagingDrafts) {
    if (approvedSet.has(rawDraft.id)) {
      const edit = editsById.get(rawDraft.id)
      const draft: FlowStagingDraft =
        edit !== undefined
          ? {
              ...rawDraft,
              ...(edit.body !== undefined ? { body: edit.body } : {}),
              ...(edit.labels !== undefined ? { labels: edit.labels } : {}),
            }
          : rawDraft

      if (executor === undefined) {
        const errMsg = 'Staging Draft 写回执行器未配置'
        appendTaskStagingDraftAuditLog(brokerRoot, {
          at: nowIso,
          chatId,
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
            const sent = await executor(
              { chatId, ...(projectPath !== undefined ? { projectPath } : {}) },
              approved,
            )
            if (sent && typeof sent === 'object' && 'url' in sent && typeof sent.url === 'string') {
              resultUrl = sent.url
            }
          },
        })
        if (!res.ok) {
          appendTaskStagingDraftAuditLog(brokerRoot, {
            at: nowIso,
            chatId,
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
        sentCount += 1
        changed = true
        nextDrafts.push(res.draft)
        appendTaskStagingDraftAuditLog(brokerRoot, {
          at: nowIso,
          chatId,
          draftId: draft.id,
          kind: draft.kind,
          platform: draft.platform,
          targetRef: draft.targetRef,
          status: 'approved_sent',
          ...(resultUrl !== undefined ? { url: resultUrl } : {}),
        })
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error)
        appendTaskStagingDraftAuditLog(brokerRoot, {
          at: nowIso,
          chatId,
          draftId: draft.id,
          kind: draft.kind,
          platform: draft.platform,
          targetRef: draft.targetRef,
          status: 'failed',
          error: errMsg.slice(0, 500),
        })
        throw error
      }
      continue
    }

    if (discardSet.has(rawDraft.id) && rawDraft.status === 'staged') {
      discardedCount += 1
      changed = true
      nextDrafts.push({ ...rawDraft, status: 'discarded' })
      appendTaskStagingDraftAuditLog(brokerRoot, {
        at: nowIso,
        chatId,
        draftId: rawDraft.id,
        kind: rawDraft.kind,
        platform: rawDraft.platform,
        targetRef: rawDraft.targetRef,
        status: 'discarded',
      })
      continue
    }

    nextDrafts.push(rawDraft)
  }

  return { stagingDrafts: nextDrafts, sentCount, discardedCount, changed }
}
