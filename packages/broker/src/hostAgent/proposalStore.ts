import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  hostProposalSchema,
  type EngineName,
  type HostAgentScope,
  type HostProposal,
  type ProposalSeverity,
  type ProposalStatus,
} from '@starhive/protocol'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { hostDirNameForId, hostIdForScope } from './store.js'

const MAX_PROPOSALS_PER_SCOPE = 200
const MAX_DISMISSED_FINGERPRINTS = 500

export interface DismissedFingerprintRecord {
  fingerprint: string
  title: string
  reason?: string
  dismissedAt: string
}

export interface CreateProposalInput {
  scope: HostAgentScope
  title: string
  category: string
  severity: ProposalSeverity
  fingerprint: string
  summary: string
  context: string
  proposedPlan: string
  affectedFiles: string[]
  verificationPlan?: string
  suggestedEngine?: EngineName
  sourceCronJobId?: string
  sourceScoutChatId?: string
}

function safeCut(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const cut = text.slice(0, maxChars)
  const last = cut.charCodeAt(cut.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
}

export class ProposalStore {
  private readonly baseDir: string

  constructor(brokerRoot: string) {
    this.baseDir = join(brokerRoot, 'state', 'proposals')
  }

  private dirFor(hostId: string): string {
    return join(this.baseDir, hostDirNameForId(hostId))
  }

  private proposalsPath(hostId: string): string {
    return join(this.dirFor(hostId), 'proposals.json')
  }

  private dismissedPath(hostId: string): string {
    return join(this.dirFor(hostId), 'dismissed.json')
  }

  private ensureDir(hostId: string): void {
    mkdirSync(this.dirFor(hostId), { recursive: true, mode: 0o700 })
  }

  list(hostId: string, status?: ProposalStatus): HostProposal[] {
    const file = this.proposalsPath(hostId)
    if (!existsSync(file)) return []
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      return []
    }
    if (!Array.isArray(raw)) return []
    const out: HostProposal[] = []
    for (const item of raw) {
      const parsed = hostProposalSchema.safeParse(item)
      if (!parsed.success) continue
      if (status !== undefined && parsed.data.status !== status) continue
      out.push(parsed.data)
    }
    return out
  }

  get(hostId: string, proposalId: string): HostProposal | null {
    return this.list(hostId).find(item => item.id === proposalId) ?? null
  }

  listDismissed(hostId: string): DismissedFingerprintRecord[] {
    const file = this.dismissedPath(hostId)
    if (!existsSync(file)) return []
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
      if (!Array.isArray(raw)) return []
      return raw.filter(
        (item): item is DismissedFingerprintRecord =>
          item !== null &&
          typeof item === 'object' &&
          typeof (item as DismissedFingerprintRecord).fingerprint === 'string' &&
          typeof (item as DismissedFingerprintRecord).title === 'string' &&
          typeof (item as DismissedFingerprintRecord).dismissedAt === 'string',
      )
    } catch {
      return []
    }
  }

  isDismissed(hostId: string, fingerprint: string): boolean {
    const norm = fingerprint.trim().toLowerCase()
    return this.listDismissed(hostId).some(item => item.fingerprint.trim().toLowerCase() === norm)
  }

  /**
   * 写入新提案：自动过滤已永久驳回（dismissed）或已有同指纹 pending/approved 提案，防重复骚扰。
   */
  create(input: CreateProposalInput, nowIso: string): HostProposal | null {
    const hostId = hostIdForScope(input.scope)
    const normFp = input.fingerprint.trim().toLowerCase()
    if (this.isDismissed(hostId, normFp)) return null

    const existing = this.list(hostId)
    const duplicate = existing.find(
      item =>
        (item.status === 'pending' || item.status === 'approved') &&
        item.fingerprint.trim().toLowerCase() === normFp,
    )
    if (duplicate !== undefined) return null

    const proposal = hostProposalSchema.parse({
      id: `prop-${randomUUID().slice(0, 8)}`,
      hostId,
      scope: input.scope,
      status: 'pending',
      title: safeCut(input.title.trim(), 200),
      category: safeCut(input.category.trim(), 64) || 'general',
      severity: input.severity,
      fingerprint: safeCut(input.fingerprint.trim(), 256),
      summary: safeCut(input.summary.trim(), 2000),
      context: safeCut(input.context.trim(), 16_000),
      proposedPlan: safeCut(input.proposedPlan.trim(), 16_000),
      affectedFiles: input.affectedFiles.slice(0, 100).map(f => safeCut(f.trim(), 512)),
      ...(input.verificationPlan !== undefined
        ? { verificationPlan: safeCut(input.verificationPlan.trim(), 4000) }
        : {}),
      ...(input.suggestedEngine !== undefined ? { suggestedEngine: input.suggestedEngine } : {}),
      ...(input.sourceCronJobId !== undefined ? { sourceCronJobId: input.sourceCronJobId } : {}),
      ...(input.sourceScoutChatId !== undefined ? { sourceScoutChatId: input.sourceScoutChatId } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    })

    const next = [...existing, proposal].slice(-MAX_PROPOSALS_PER_SCOPE)
    this.ensureDir(hostId)
    atomicWriteJsonSync(this.proposalsPath(hostId), next)
    return proposal
  }

  /** 预占提案为 approved 状态，防止并发双击重复派发 Worktree Task。 */
  reserveForDispatch(
    hostId: string,
    proposalId: string,
    nowIso: string,
    userNote?: string,
  ): HostProposal {
    const existing = this.list(hostId)
    const idx = existing.findIndex(item => item.id === proposalId)
    if (idx === -1) throw new Error(`未找到提案：${proposalId}`)
    const current = existing[idx]!
    if (current.status !== 'pending') {
      throw new Error(`提案 ${current.id} 当前状态为 ${current.status}，无法重复确认`)
    }
    const updated: HostProposal = {
      ...current,
      status: 'approved',
      ...(userNote !== undefined && userNote.trim().length > 0
        ? { userNote: safeCut(userNote.trim(), 4000) }
        : {}),
      updatedAt: nowIso,
    }
    existing[idx] = updated
    this.ensureDir(hostId)
    atomicWriteJsonSync(this.proposalsPath(hostId), existing)
    return updated
  }

  /** 若派发 Task 失败，将预占中的 approved 提案安全回滚为 pending。 */
  rollbackToPending(hostId: string, proposalId: string, nowIso: string): HostProposal | null {
    const existing = this.list(hostId)
    const idx = existing.findIndex(item => item.id === proposalId)
    if (idx === -1 || existing[idx]!.status !== 'approved') return null
    const updated: HostProposal = {
      ...existing[idx]!,
      status: 'pending',
      updatedAt: nowIso,
    }
    existing[idx] = updated
    this.ensureDir(hostId)
    atomicWriteJsonSync(this.proposalsPath(hostId), existing)
    return updated
  }

  markDispatched(
    hostId: string,
    proposalId: string,
    taskChatId: string,
    nowIso: string,
    userNote?: string,
  ): HostProposal | null {
    const existing = this.list(hostId)
    const idx = existing.findIndex(item => item.id === proposalId)
    if (idx === -1) return null
    const updated: HostProposal = {
      ...existing[idx]!,
      status: 'dispatched',
      dispatchedTaskChatId: taskChatId,
      ...(userNote !== undefined && userNote.trim().length > 0
        ? { userNote: safeCut(userNote.trim(), 4000) }
        : {}),
      updatedAt: nowIso,
    }
    existing[idx] = updated
    this.ensureDir(hostId)
    atomicWriteJsonSync(this.proposalsPath(hostId), existing)
    return updated
  }

  markRejected(
    hostId: string,
    proposalId: string,
    nowIso: string,
    options: { reason?: string; dismissPermanently?: boolean } = {},
  ): HostProposal | null {
    const existing = this.list(hostId)
    const idx = existing.findIndex(item => item.id === proposalId)
    if (idx === -1) return null
    const target = existing[idx]!
    const updated: HostProposal = {
      ...target,
      status: 'rejected',
      ...(options.reason !== undefined && options.reason.trim().length > 0
        ? { rejectedReason: safeCut(options.reason.trim(), 2000) }
        : {}),
      updatedAt: nowIso,
    }
    existing[idx] = updated
    this.ensureDir(hostId)
    atomicWriteJsonSync(this.proposalsPath(hostId), existing)

    if (options.dismissPermanently !== false) {
      const dismissed = this.listDismissed(hostId).filter(
        item => item.fingerprint.trim().toLowerCase() !== target.fingerprint.trim().toLowerCase(),
      )
      dismissed.push({
        fingerprint: target.fingerprint,
        title: target.title,
        ...(updated.rejectedReason !== undefined ? { reason: updated.rejectedReason } : {}),
        dismissedAt: nowIso,
      })
      atomicWriteJsonSync(this.dismissedPath(hostId), dismissed.slice(-MAX_DISMISSED_FINGERPRINTS))
    }
    return updated
  }
}
