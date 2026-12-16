import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  hostProposalSchema,
  type EngineName,
  type FlowStagingDraft,
  type FlowTrustTier,
  type HostAgentScope,
  type HostProposal,
  type ProposalApplyAction,
  type ProposalSeverity,
  type ProposalStatus,
  type ScenarioFlowUpsertInput,
  type TaskTriggerOrigin,
} from '@starhive/protocol'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { normalizeThreePartFingerprint } from '../telemetry/clusterGate.js'
import {
  DEVICE_HOST_ID,
  hostDirNameForId,
  hostIdForScope,
  normalizeProjectPath,
  safeSliceChars,
} from './storeHelpers.js'

const MAX_PROPOSALS_GLOBAL = 400
const MAX_DISMISSED_FINGERPRINTS = 1000

export interface DismissedFingerprintRecord {
  fingerprint: string
  /** 归属作用域键（hostIdForScope），避免不同项目的相同指纹互相误伤。 */
  scopeKey?: string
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
  occurrenceCount?: number
  evidenceRefs?: string[]
  /** 可选证据关联的项目路径列表，供 device 作用域自动收敛为 project 作用域。 */
  evidenceProjectPaths?: string[]
  applyAction?: ProposalApplyAction
  draftFlow?: ScenarioFlowUpsertInput
  targetBotId?: string
  trustTier?: FlowTrustTier
  taintSources?: string[]
  triggerOrigin?: TaskTriggerOrigin
  stagingDrafts?: FlowStagingDraft[]
}

function mergeEvidenceRefs(
  existing: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
): string[] | undefined {
  const merged: string[] = []
  const seen = new Set<string>()
  for (const list of [existing ?? [], incoming ?? []]) {
    for (const raw of list) {
      const cleaned = safeSliceChars(raw.trim(), 256)
      if (cleaned.length === 0 || seen.has(cleaned)) continue
      seen.add(cleaned)
      merged.push(cleaned)
      if (merged.length >= 50) return merged
    }
  }
  return merged.length > 0 ? merged : undefined
}

function mergeAffectedFiles(
  existing: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
): string[] {
  const merged: string[] = []
  const seen = new Set<string>()
  for (const list of [existing ?? [], incoming ?? []]) {
    for (const raw of list) {
      const cleaned = safeSliceChars(raw.trim(), 512)
      if (cleaned.length === 0 || seen.has(cleaned)) continue
      seen.add(cleaned)
      merged.push(cleaned)
      if (merged.length >= 100) return merged
    }
  }
  return merged
}

function normalizeScope(scope: HostAgentScope): HostAgentScope {
  return scope.kind === 'project'
    ? { kind: 'project', projectPath: normalizeProjectPath(scope.projectPath) }
    : { kind: 'device' }
}

function matchesProjectFilter(proposal: HostProposal, projectPath?: string): boolean {
  if (projectPath === undefined) return true
  if (proposal.scope.kind !== 'project') return false
  return normalizeProjectPath(proposal.scope.projectPath) === normalizeProjectPath(projectPath)
}

function matchesHostFilter(proposal: HostProposal, filterHostId?: string): boolean {
  if (filterHostId === undefined || filterHostId === DEVICE_HOST_ID) return true
  return hostIdForScope(proposal.scope) === filterHostId
}

/**
 * 单机统一提案池（state/proposals/device-self/）：
 * - 每条提案仍严格保留原 `scope`（项目路径或设备级），用于按项目筛选、去重与 Worktree 派发；
 * - 兼容按 `filterHostId` 或 `projectPath` 过滤查询。
 */
export class ProposalStore {
  readonly baseDir: string
  private readonly brokerRoot: string

  constructor(brokerRoot: string, baseDirOverride?: string) {
    this.brokerRoot = brokerRoot
    this.baseDir = baseDirOverride ?? join(brokerRoot, 'state', 'proposals')
  }

  private resolveChatProjectPath(chatId: string): string | null {
    if (!/^[A-Za-z0-9._-]+$/.test(chatId)) return null
    const metaFile = join(this.brokerRoot, 'state', 'chats', chatId, 'meta.json')
    if (!existsSync(metaFile)) return null
    try {
      const parsed = JSON.parse(readFileSync(metaFile, 'utf8')) as { projectPath?: unknown }
      if (typeof parsed.projectPath === 'string' && parsed.projectPath.trim().length > 0) {
        return normalizeProjectPath(parsed.projectPath)
      }
    } catch {
      // ignore unreadable chat meta
    }
    return null
  }

  /** 若输入为 device 作用域但全部证据均归属同一项目，自动收敛为 project 作用域。 */
  private resolveConvergedScope(
    scope: HostAgentScope,
    evidenceRefs?: readonly string[],
    evidenceProjectPaths?: readonly string[],
  ): HostAgentScope {
    if (scope.kind === 'project') return normalizeScope(scope)
    const projects = new Set<string>()
    for (const raw of evidenceProjectPaths ?? []) {
      if (raw.trim().length > 0) projects.add(normalizeProjectPath(raw))
    }
    let hasNonProjectRef = false
    for (const ref of evidenceRefs ?? []) {
      const trimmed = ref.trim()
      if (trimmed.startsWith('chat:')) {
        const resolved = this.resolveChatProjectPath(trimmed.slice('chat:'.length).trim())
        if (resolved !== null) projects.add(resolved)
        else hasNonProjectRef = true
      } else if (trimmed.startsWith('host:') || trimmed.startsWith('diag:')) {
        hasNonProjectRef = true
      }
    }
    return !hasNonProjectRef && projects.size === 1
      ? { kind: 'project', projectPath: [...projects][0]! }
      : { kind: 'device' }
  }

  private unifiedDir(): string {
    return join(this.baseDir, hostDirNameForId(DEVICE_HOST_ID))
  }

  private proposalsPath(): string {
    return join(this.unifiedDir(), 'proposals.json')
  }

  private dismissedPath(): string {
    return join(this.unifiedDir(), 'dismissed.json')
  }

  private ensureDir(): void {
    mkdirSync(this.unifiedDir(), { recursive: true, mode: 0o700 })
  }

  private readAllRaw(): HostProposal[] {
    const file = this.proposalsPath()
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
      // 安全忽略存量已失效的 session-review:* / review:* 脏 pending 提案（旧 append_memory 已由 Schema 过滤）
      if (
        parsed.data.status === 'pending' &&
        (parsed.data.fingerprint.startsWith('session-review:') ||
          parsed.data.fingerprint.startsWith('review:'))
      ) {
        continue
      }
      out.push(parsed.data)
    }
    return out
  }

  private writeAllRaw(list: readonly HostProposal[]): void {
    this.ensureDir()
    atomicWriteJsonSync(this.proposalsPath(), list.slice(-MAX_PROPOSALS_GLOBAL))
  }

  private readAllDismissedRaw(): DismissedFingerprintRecord[] {
    const file = this.dismissedPath()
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

  private writeAllDismissedRaw(list: readonly DismissedFingerprintRecord[]): void {
    this.ensureDir()
    atomicWriteJsonSync(this.dismissedPath(), list.slice(-MAX_DISMISSED_FINGERPRINTS))
  }

  list(filterHostId?: string, status?: ProposalStatus, projectPath?: string): HostProposal[] {
    return this.readAllRaw().filter(item => {
      if (!matchesHostFilter(item, filterHostId)) return false
      if (!matchesProjectFilter(item, projectPath)) return false
      if (status !== undefined && item.status !== status) return false
      return true
    })
  }

  get(filterHostId: string, proposalId: string): HostProposal | null {
    return (
      this.readAllRaw().find(
        item => item.id === proposalId && matchesHostFilter(item, filterHostId),
      ) ?? null
    )
  }

  listDismissed(filterHostId?: string): DismissedFingerprintRecord[] {
    const all = this.readAllDismissedRaw()
    if (filterHostId === undefined || filterHostId === DEVICE_HOST_ID) return all
    return all.filter(item => item.scopeKey === undefined || item.scopeKey === filterHostId)
  }

  isDismissed(scopeOrHostId: string, fingerprint: string): boolean {
    const norm = fingerprint.trim().toLowerCase()
    return this.readAllDismissedRaw().some(
      item =>
        item.fingerprint.trim().toLowerCase() === norm &&
        (item.scopeKey === undefined || item.scopeKey === scopeOrHostId),
    )
  }

  /**
   * 写入或聚重新提案：
   * - 已永久驳回或存在同指纹 approved 提案时返回 null；
   * - 存在同指纹 pending 提案时不重复建卡，原地累加 occurrenceCount 并合并 evidenceRefs，返回 `{ proposal, created: false }`；
   * - 否则新建提案并返回 `{ proposal, created: true }`。
   */
  createOrAccumulate(
    input: CreateProposalInput,
    nowIso: string,
  ): { proposal: HostProposal; created: boolean } | null {
    const normScope = this.resolveConvergedScope(
      input.scope,
      input.evidenceRefs,
      input.evidenceProjectPaths,
    )
    const scopeKey = hostIdForScope(normScope)
    const canonicalFp = normalizeThreePartFingerprint(
      input.fingerprint,
      input.category,
      input.affectedFiles[0] ?? 'general',
    )
    const normFp = canonicalFp.trim().toLowerCase()
    if (this.isDismissed(scopeKey, normFp)) return null

    const all = this.readAllRaw()
    const dupIdx = all.findIndex(
      item =>
        (hostIdForScope(item.scope) === scopeKey ||
          (normScope.kind === 'project' && item.scope.kind === 'device')) &&
        (item.status === 'pending' || item.status === 'approved') &&
        normalizeThreePartFingerprint(
          item.fingerprint,
          item.category,
          item.affectedFiles[0] ?? 'general',
        ) === normFp,
    )
    if (dupIdx !== -1) {
      const existing = all[dupIdx]!
      if (existing.status === 'approved') return null
      const inc = Math.max(1, Math.floor(input.occurrenceCount ?? 1))
      const nextCount = Math.min(10_000, (existing.occurrenceCount ?? 1) + inc)
      const mergedRefs = mergeEvidenceRefs(existing.evidenceRefs, input.evidenceRefs)
      const mergedFiles = mergeAffectedFiles(existing.affectedFiles, input.affectedFiles)
      const convergedScope =
        existing.scope.kind === 'project'
          ? existing.scope
          : this.resolveConvergedScope(normScope, mergedRefs, input.evidenceProjectPaths)
      const updated = hostProposalSchema.parse({
        ...existing,
        scope: convergedScope,
        fingerprint: canonicalFp,
        occurrenceCount: nextCount,
        affectedFiles: mergedFiles,
        ...(mergedRefs !== undefined ? { evidenceRefs: mergedRefs } : {}),
        updatedAt: nowIso,
      })
      all[dupIdx] = updated
      this.writeAllRaw(all)
      return { proposal: updated, created: false }
    }

    const initialRefs = mergeEvidenceRefs(undefined, input.evidenceRefs)
    const initialCount = Math.max(1, Math.min(10_000, Math.floor(input.occurrenceCount ?? 1)))
    const proposal = hostProposalSchema.parse({
      id: `prop-${randomUUID().slice(0, 8)}`,
      hostId: DEVICE_HOST_ID,
      scope: normScope,
      status: 'pending',
      title: safeSliceChars(input.title.trim(), 200),
      category: safeSliceChars(input.category.trim(), 64) || 'general',
      severity: input.severity,
      fingerprint: safeSliceChars(canonicalFp, 256),
      summary: safeSliceChars(input.summary.trim(), 2000),
      context: safeSliceChars(input.context.trim(), 16_000),
      proposedPlan: safeSliceChars(input.proposedPlan.trim(), 16_000),
      affectedFiles: input.affectedFiles.slice(0, 100).map(f => safeSliceChars(f.trim(), 512)),
      ...(input.verificationPlan !== undefined
        ? { verificationPlan: safeSliceChars(input.verificationPlan.trim(), 4000) }
        : {}),
      ...(input.suggestedEngine !== undefined ? { suggestedEngine: input.suggestedEngine } : {}),
      ...(input.sourceCronJobId !== undefined ? { sourceCronJobId: input.sourceCronJobId } : {}),
      ...(input.sourceScoutChatId !== undefined ? { sourceScoutChatId: input.sourceScoutChatId } : {}),
      occurrenceCount: initialCount,
      ...(initialRefs !== undefined ? { evidenceRefs: initialRefs } : {}),
      ...(input.applyAction !== undefined ? { applyAction: input.applyAction } : {}),
      ...(input.draftFlow !== undefined ? { draftFlow: input.draftFlow } : {}),
      ...(input.targetBotId !== undefined ? { targetBotId: input.targetBotId } : {}),
      ...(input.trustTier !== undefined ? { trustTier: input.trustTier } : {}),
      ...(input.taintSources !== undefined && input.taintSources.length > 0
        ? { taintSources: input.taintSources.slice(0, 50) }
        : {}),
      ...(input.triggerOrigin !== undefined ? { triggerOrigin: input.triggerOrigin } : {}),
      ...(input.stagingDrafts !== undefined && input.stagingDrafts.length > 0
        ? { stagingDrafts: input.stagingDrafts.slice(0, 20) }
        : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    })

    this.writeAllRaw([...all, proposal])
    return { proposal, created: true }
  }

  /**
   * 写入新提案：按 `(scope, fingerprint)` 自动过滤已永久驳回或已有同指纹 pending/approved 提案；
   * 命中同指纹 pending 时静默累加 occurrenceCount 与 evidenceRefs 并返回 null（不重复建卡）。
   */
  create(input: CreateProposalInput, nowIso: string): HostProposal | null {
    const res = this.createOrAccumulate(input, nowIso)
    return res !== null && res.created ? res.proposal : null
  }

  /** 预占提案为 approved 状态，防止并发双击重复派发 Worktree Task。 */
  reserveForDispatch(
    filterHostId: string,
    proposalId: string,
    nowIso: string,
    userNote?: string,
  ): HostProposal {
    const all = this.readAllRaw()
    const idx = all.findIndex(
      item => item.id === proposalId && matchesHostFilter(item, filterHostId),
    )
    if (idx === -1) throw new Error(`未找到提案：${proposalId}`)
    const current = all[idx]!
    if (current.status !== 'pending') {
      throw new Error(`提案 ${current.id} 当前状态为 ${current.status}，无法重复确认`)
    }
    const updated: HostProposal = {
      ...current,
      status: 'approved',
      ...(userNote !== undefined && userNote.trim().length > 0
        ? { userNote: safeSliceChars(userNote.trim(), 4000) }
        : {}),
      updatedAt: nowIso,
    }
    all[idx] = updated
    this.writeAllRaw(all)
    return updated
  }

  /** 若派发 Task 失败，将预占中的 approved 提案安全回滚为 pending。 */
  rollbackToPending(filterHostId: string, proposalId: string, nowIso: string): HostProposal | null {
    const all = this.readAllRaw()
    const idx = all.findIndex(
      item => item.id === proposalId && matchesHostFilter(item, filterHostId),
    )
    if (idx === -1 || all[idx]!.status !== 'approved') return null
    const updated: HostProposal = {
      ...all[idx]!,
      status: 'pending',
      updatedAt: nowIso,
    }
    all[idx] = updated
    this.writeAllRaw(all)
    return updated
  }

  markDispatched(
    filterHostId: string,
    proposalId: string,
    taskChatId: string,
    nowIso: string,
    userNote?: string,
  ): HostProposal | null {
    const all = this.readAllRaw()
    const idx = all.findIndex(
      item => item.id === proposalId && matchesHostFilter(item, filterHostId),
    )
    if (idx === -1) return null
    if (all[idx]!.status !== 'approved') return null
    const updated: HostProposal = {
      ...all[idx]!,
      status: 'dispatched',
      dispatchedTaskChatId: taskChatId,
      adoptedAt: nowIso,
      ...(userNote !== undefined && userNote.trim().length > 0
        ? { userNote: safeSliceChars(userNote.trim(), 4000) }
        : {}),
      updatedAt: nowIso,
    }
    all[idx] = updated
    this.writeAllRaw(all)
    return updated
  }

  /** 将已预占的 upsert_flow / staging draft 提案标记为已采纳生效。 */
  markAdopted(
    filterHostId: string,
    proposalId: string,
    nowIso: string,
    userNote?: string,
  ): HostProposal | null {
    const all = this.readAllRaw()
    const idx = all.findIndex(
      item => item.id === proposalId && matchesHostFilter(item, filterHostId),
    )
    if (idx === -1) return null
    if (all[idx]!.status !== 'approved') return null
    const updated: HostProposal = {
      ...all[idx]!,
      status: 'dispatched',
      adoptedAt: nowIso,
      ...(userNote !== undefined && userNote.trim().length > 0
        ? { userNote: safeSliceChars(userNote.trim(), 4000) }
        : {}),
      updatedAt: nowIso,
    }
    all[idx] = updated
    this.writeAllRaw(all)
    return updated
  }

  /** 更新提案关联的 Staging Draft 状态（例如人工确认外发后标记 `approved_sent`）。 */
  updateStagingDrafts(
    filterHostId: string,
    proposalId: string,
    stagingDrafts: readonly FlowStagingDraft[],
    nowIso: string,
  ): HostProposal | null {
    const all = this.readAllRaw()
    const idx = all.findIndex(
      item => item.id === proposalId && matchesHostFilter(item, filterHostId),
    )
    if (idx === -1) return null
    const updated = hostProposalSchema.parse({
      ...all[idx]!,
      stagingDrafts: stagingDrafts.slice(0, 20),
      updatedAt: nowIso,
    })
    all[idx] = updated
    this.writeAllRaw(all)
    return updated
  }

  markRejected(
    filterHostId: string,
    proposalId: string,
    nowIso: string,
    options: { reason?: string; dismissPermanently?: boolean } = {},
  ): HostProposal | null {
    const all = this.readAllRaw()
    const idx = all.findIndex(
      item => item.id === proposalId && matchesHostFilter(item, filterHostId),
    )
    if (idx === -1) return null
    const target = all[idx]!
    if (target.status !== 'pending') {
      throw new Error(`提案 ${target.id} 当前状态为 ${target.status}，无法驳回`)
    }
    const updated: HostProposal = {
      ...target,
      status: 'rejected',
      ...(options.reason !== undefined && options.reason.trim().length > 0
        ? { rejectedReason: safeSliceChars(options.reason.trim(), 2000) }
        : {}),
      updatedAt: nowIso,
    }
    all[idx] = updated
    this.writeAllRaw(all)

    if (options.dismissPermanently !== false) {
      const targetScopeKey = hostIdForScope(target.scope)
      const normFp = target.fingerprint.trim().toLowerCase()
      const dismissed = this.readAllDismissedRaw().filter(
        item =>
          !(
            item.fingerprint.trim().toLowerCase() === normFp &&
            (item.scopeKey === undefined || item.scopeKey === targetScopeKey)
          ),
      )
      dismissed.push({
        fingerprint: target.fingerprint,
        scopeKey: targetScopeKey,
        title: target.title,
        ...(updated.rejectedReason !== undefined ? { reason: updated.rejectedReason } : {}),
        dismissedAt: nowIso,
      })
      this.writeAllDismissedRaw(dismissed)
    }
    return updated
  }
}
