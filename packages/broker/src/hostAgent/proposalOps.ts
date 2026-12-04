import type {
  HostAgentProposalApproveResponse,
  HostAgentProposalRejectResponse,
  HostAgentScope,
  HostAgentStreamEvent,
  HostAgentSummary,
  HostProposal,
} from '@starhive/protocol'

import type { KeyedLock } from '../shared/keyedLock.js'
import type { HostEventBus } from './eventBus.js'
import type { CreateProposalInput, ProposalStore } from './proposalStore.js'
import { hostIdForScope, type HostAgentMetaRecord, type HostAgentStore } from './store.js'
import type { HostTaskBridge } from './taskBridge.js'

export interface HostProposalOpsDeps {
  proposals: ProposalStore
  proposalLocks: KeyedLock
  store: HostAgentStore
  taskBridge: HostTaskBridge
  eventBus: HostEventBus
  now: () => Date
  assertManagedScope: (scope: HostAgentScope) => HostAgentScope
  ensureMeta: (scope: HostAgentScope) => HostAgentMetaRecord
  buildSummary: (meta: HostAgentMetaRecord) => Promise<HostAgentSummary>
  emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
}

export function createHostProposal(
  deps: HostProposalOpsDeps,
  input: CreateProposalInput,
): HostProposal | null {
  const scope = deps.assertManagedScope(input.scope)
  const created = deps.proposals.create({ ...input, scope }, deps.now().toISOString())
  if (created === null) return null
  const hostId = hostIdForScope(scope)
  deps.emit(hostId, scope, { type: 'proposals_changed', proposals: deps.proposals.list(hostId) })
  deps.eventBus.publish({
    scope,
    source: 'proposal.created',
    summary: `新自动化提案 ${created.id} [${created.severity}/${created.category}]：${created.title} — ${created.summary.slice(0, 160)}`,
    dedupeKey: `prop:${created.id}`,
    at: created.createdAt,
  })
  return created
}

/** 带独立锁 + 状态预占（pending → approved → dispatched）防止并发双击重复派发。 */
export async function approveHostProposal(
  deps: HostProposalOpsDeps,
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

export async function rejectHostProposal(
  deps: HostProposalOpsDeps,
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
