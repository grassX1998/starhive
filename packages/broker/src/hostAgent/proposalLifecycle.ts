import type {
  HostAgentProposalApproveResponse,
  HostAgentProposalRejectResponse,
  HostAgentScope,
  HostAgentStreamEvent,
  HostAgentSummary,
  HostProposal,
} from '@starhive/protocol'

import type { KeyedLock } from '../shared/keyedLock.js'
import type { ProposalStore } from './proposalStore.js'
import { hostIdForScope, type HostAgentMetaRecord, type HostAgentStore } from './store.js'
import type { HostTaskBridge } from './taskBridge.js'

export interface ProposalLifecycleDeps {
  proposals: ProposalStore
  proposalLocks: KeyedLock
  taskBridge: HostTaskBridge
  store: HostAgentStore
  now: () => Date
  assertManagedScope: (scope: HostAgentScope) => HostAgentScope
  ensureMeta: (scope: HostAgentScope) => HostAgentMetaRecord
  buildSummary: (meta: HostAgentMetaRecord) => Promise<HostAgentSummary>
  emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
}

/** 带独立锁 + 状态预占（pending → approved → dispatched）防止并发双击重复派发。 */
export async function executeApproveProposal(
  deps: ProposalLifecycleDeps,
  input: {
    scope: HostAgentScope
    proposalId: string
    userNote?: string
    engine?: HostProposal['suggestedEngine']
    model?: string
  },
): Promise<HostAgentProposalApproveResponse> {
  const scope = deps.assertManagedScope(input.scope)
  const hostId = hostIdForScope(scope)

  const reserved = await deps.proposalLocks.run(hostId, async () =>
    deps.proposals.reserveForDispatch(
      hostId,
      input.proposalId,
      deps.now().toISOString(),
      input.userNote,
    ),
  )

  let createdTask: { chatId: string; branch?: string }
  try {
    createdTask = await deps.taskBridge.dispatchApprovedProposal(reserved, {
      ...(input.userNote !== undefined ? { userNote: input.userNote } : {}),
      ...(input.engine !== undefined ? { engine: input.engine } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
    })
  } catch (error) {
    await deps.proposalLocks.run(hostId, async () => {
      deps.proposals.rollbackToPending(hostId, reserved.id, deps.now().toISOString())
    })
    throw error
  }

  const updated = await deps.proposalLocks.run(hostId, async () =>
    deps.proposals.markDispatched(
      hostId,
      reserved.id,
      createdTask.chatId,
      deps.now().toISOString(),
      input.userNote,
    ),
  )
  if (updated === null) throw new Error(`更新提案状态失败：${reserved.id}`)
  deps.store.appendArchiveDigest(hostId, {
    at: deps.now().toISOString(),
    kind: 'proposal',
    refId: updated.id,
    line: `已确认提案「${updated.title}」并派发任务 ${createdTask.chatId}`,
  })
  deps.emit(hostId, scope, { type: 'proposals_changed', proposals: deps.proposals.list(hostId) })
  const meta = deps.ensureMeta(scope)
  deps.emit(hostId, scope, { type: 'summary_updated', summary: await deps.buildSummary(meta) })
  return { proposal: updated, taskChatId: createdTask.chatId }
}

export async function executeRejectProposal(
  deps: ProposalLifecycleDeps,
  input: {
    scope: HostAgentScope
    proposalId: string
    reason?: string
    dismissPermanently?: boolean
  },
): Promise<HostAgentProposalRejectResponse> {
  const scope = deps.assertManagedScope(input.scope)
  const hostId = hostIdForScope(scope)
  const updated = await deps.proposalLocks.run(hostId, async () =>
    deps.proposals.markRejected(hostId, input.proposalId, deps.now().toISOString(), {
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.dismissPermanently !== undefined
        ? { dismissPermanently: input.dismissPermanently }
        : {}),
    }),
  )
  if (updated === null) throw new Error(`未找到提案：${input.proposalId}`)
  deps.emit(hostId, scope, { type: 'proposals_changed', proposals: deps.proposals.list(hostId) })
  const meta = deps.ensureMeta(scope)
  deps.emit(hostId, scope, { type: 'summary_updated', summary: await deps.buildSummary(meta) })
  return { proposal: updated }
}
