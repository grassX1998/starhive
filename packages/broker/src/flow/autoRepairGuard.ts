import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  DEFAULT_FLOW_AUTO_REPAIR_GUARDRAILS,
  type FlowApprovalPolicy,
  type ScenarioFlowRunRecord,
} from '@starhive/protocol'

import { listChatMetas } from '../chat/log.js'
import { normalizeProjectPath } from '../hostAgent/storeHelpers.js'
import { readTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import type { ParsedScoutFinding } from './findingProtocol.js'
import type { FlowTrustContext } from './trustGuard.js'

const MAX_SEEN_RUN_ATTEMPTS = 500
const AUTO_RERUN_LEDGER_TTL_MS = 7 * 24 * 60 * 60_000
const REPAIRED_SIGNATURES_MAX_TTL_MS = 7 * 24 * 60 * 60_000
const MAX_REPAIRED_SIGNATURES = 500
const AUTO_REPAIR_TRAILER_RE = /\bStarhive-Auto-Repair\s*:/i

export interface AutoRerunLedgerEntry {
  count: number
  lastRerunAt: string
}

export interface AutoRepairCircuitState {
  consecutiveAutoRepairs: number
  trippedAt?: string
  lastAutoRepairHeadSha?: string
  lastTrippedReason?: string
}

export interface WorkflowRunFlowCursor {
  etag?: string
  lastPolledAt?: string
  rateLimitedUntil?: string
  watermarkIso?: string
  seenRunAttempts: string[]
  autoRerunLedger: Record<string, AutoRerunLedgerEntry>
  autoRepairCircuit?: AutoRepairCircuitState
  repairedSignatures?: Record<string, string>
}

interface BotWorkflowRunCursorsFile {
  version: 1
  flows: Record<string, WorkflowRunFlowCursor>
}

export function workflowRunCursorsPath(botStateDir: string): string {
  return join(botStateDir, 'workflow-run-cursors.json')
}

export function emptyWorkflowRunCursor(): WorkflowRunFlowCursor {
  return { seenRunAttempts: [], autoRerunLedger: {} }
}

export function pruneAutoRerunLedger(
  ledger: Record<string, AutoRerunLedgerEntry>,
  nowMs: number,
): Record<string, AutoRerunLedgerEntry> {
  const out: Record<string, AutoRerunLedgerEntry> = {}
  for (const [runKey, entry] of Object.entries(ledger)) {
    const ts = Date.parse(entry.lastRerunAt)
    if (!Number.isFinite(ts) || nowMs - ts > AUTO_RERUN_LEDGER_TTL_MS) continue
    if (entry.count > 0) out[runKey] = entry
  }
  return out
}

export function pruneRepairedSignatures(
  raw: unknown,
  nowMs: number,
  retentionMs = REPAIRED_SIGNATURES_MAX_TTL_MS,
): Record<string, string> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const entries: Array<[string, string, number]> = []
  for (const [sig, iso] of Object.entries(raw as Record<string, unknown>)) {
    const key = sig.trim()
    if (key.length === 0 || typeof iso !== 'string') continue
    const ts = Date.parse(iso)
    if (!Number.isFinite(ts) || nowMs - ts > retentionMs) continue
    entries.push([key, iso, ts])
  }
  entries.sort((a, b) => b[2] - a[2])
  const out: Record<string, string> = {}
  for (const [key, iso] of entries.slice(0, MAX_REPAIRED_SIGNATURES)) {
    out[key] = iso
  }
  return out
}

function normalizeAutoRepairCircuit(raw: unknown): AutoRepairCircuitState | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const count =
    typeof obj.consecutiveAutoRepairs === 'number' &&
    Number.isInteger(obj.consecutiveAutoRepairs) &&
    obj.consecutiveAutoRepairs >= 0
      ? obj.consecutiveAutoRepairs
      : 0
  return {
    consecutiveAutoRepairs: count,
    ...(typeof obj.trippedAt === 'string' && obj.trippedAt.length > 0
      ? { trippedAt: obj.trippedAt }
      : {}),
    ...(typeof obj.lastAutoRepairHeadSha === 'string' && obj.lastAutoRepairHeadSha.length > 0
      ? { lastAutoRepairHeadSha: obj.lastAutoRepairHeadSha }
      : {}),
    ...(typeof obj.lastTrippedReason === 'string' && obj.lastTrippedReason.length > 0
      ? { lastTrippedReason: obj.lastTrippedReason }
      : {}),
  }
}

export function normalizeWorkflowRunCursor(raw: unknown, nowMs: number): WorkflowRunFlowCursor {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return emptyWorkflowRunCursor()
  const obj = raw as Record<string, unknown>
  const seen = Array.isArray(obj.seenRunAttempts)
    ? obj.seenRunAttempts
        .filter((s): s is string => typeof s === 'string' && s.length > 0)
        .slice(-MAX_SEEN_RUN_ATTEMPTS)
    : []
  const rawLedger =
    obj.autoRerunLedger !== null &&
    typeof obj.autoRerunLedger === 'object' &&
    !Array.isArray(obj.autoRerunLedger)
      ? (obj.autoRerunLedger as Record<string, unknown>)
      : {}
  const parsedLedger: Record<string, AutoRerunLedgerEntry> = {}
  for (const [key, val] of Object.entries(rawLedger)) {
    if (val === null || typeof val !== 'object' || Array.isArray(val)) continue
    const rec = val as Record<string, unknown>
    if (
      typeof rec.count === 'number' &&
      Number.isInteger(rec.count) &&
      rec.count > 0 &&
      typeof rec.lastRerunAt === 'string' &&
      rec.lastRerunAt.length > 0
    ) {
      parsedLedger[key] = { count: rec.count, lastRerunAt: rec.lastRerunAt }
    }
  }
  const circuit = normalizeAutoRepairCircuit(obj.autoRepairCircuit)
  const repairedSignatures = pruneRepairedSignatures(obj.repairedSignatures, nowMs)
  return {
    ...(typeof obj.etag === 'string' && obj.etag.length > 0 ? { etag: obj.etag } : {}),
    ...(typeof obj.lastPolledAt === 'string' && obj.lastPolledAt.length > 0
      ? { lastPolledAt: obj.lastPolledAt }
      : {}),
    ...(typeof obj.rateLimitedUntil === 'string' && obj.rateLimitedUntil.length > 0
      ? { rateLimitedUntil: obj.rateLimitedUntil }
      : {}),
    ...(typeof obj.watermarkIso === 'string' && obj.watermarkIso.length > 0
      ? { watermarkIso: obj.watermarkIso }
      : {}),
    seenRunAttempts: seen,
    autoRerunLedger: pruneAutoRerunLedger(parsedLedger, nowMs),
    ...(circuit !== undefined ? { autoRepairCircuit: circuit } : {}),
    ...(Object.keys(repairedSignatures).length > 0 ? { repairedSignatures } : {}),
  }
}

export function readWorkflowRunCursors(
  botStateDir: string,
  nowMs: number,
): Record<string, WorkflowRunFlowCursor> {
  const file = workflowRunCursorsPath(botStateDir)
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<BotWorkflowRunCursorsFile>
    const rawFlows = parsed.flows
    if (rawFlows === null || typeof rawFlows !== 'object' || Array.isArray(rawFlows)) return {}
    const out: Record<string, WorkflowRunFlowCursor> = {}
    for (const [flowId, cursor] of Object.entries(rawFlows)) {
      out[flowId] = normalizeWorkflowRunCursor(cursor, nowMs)
    }
    return out
  } catch {
    return {}
  }
}

export function writeWorkflowRunCursors(
  botStateDir: string,
  flows: Record<string, WorkflowRunFlowCursor>,
): void {
  const file = workflowRunCursorsPath(botStateDir)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const doc: BotWorkflowRunCursorsFile = { version: 1, flows }
  atomicWriteJsonSync(file, doc)
}

export function mergeRepairedSignaturesFromDisk(
  botStateDir: string,
  flowId: string,
  cursor: WorkflowRunFlowCursor,
  nowMs: number,
): void {
  const diskCursor = readWorkflowRunCursors(botStateDir, nowMs)[flowId]
  const merged = pruneRepairedSignatures(
    {
      ...(cursor.repairedSignatures ?? {}),
      ...(diskCursor?.repairedSignatures ?? {}),
    },
    nowMs,
  )
  if (Object.keys(merged).length > 0) {
    cursor.repairedSignatures = merged
  } else {
    delete cursor.repairedSignatures
  }
}

export function recordFlowRepairedSignature(
  botStateDir: string,
  flowId: string,
  signatureKey: string,
  nowMs: number,
): void {
  const cursors = readWorkflowRunCursors(botStateDir, nowMs)
  const cursor = cursors[flowId] ?? emptyWorkflowRunCursor()
  const pruned = pruneRepairedSignatures(cursor.repairedSignatures, nowMs)
  pruned[signatureKey] = new Date(nowMs).toISOString()
  cursor.repairedSignatures = pruned
  cursors[flowId] = cursor
  writeWorkflowRunCursors(botStateDir, cursors)
}

export function getFlowRepairedSignatureLastAt(
  botStateDir: string,
  flowId: string,
  signatureKey: string,
  nowMs: number,
): string | undefined {
  const cursor = readWorkflowRunCursors(botStateDir, nowMs)[flowId]
  return cursor?.repairedSignatures?.[signatureKey]
}

export function isAutoRepairCommitMessage(commitMessage?: string): boolean {
  if (commitMessage === undefined || commitMessage.trim().length === 0) return false
  return AUTO_REPAIR_TRAILER_RE.test(commitMessage)
}

export function resetAutoRepairCircuitOnGreenRun(cursor: WorkflowRunFlowCursor): boolean {
  const prev = cursor.autoRepairCircuit
  if (prev === undefined) return false
  const hadState = prev.consecutiveAutoRepairs > 0 || prev.trippedAt !== undefined
  cursor.autoRepairCircuit = { consecutiveAutoRepairs: 0 }
  return hadState
}

export function resetWorkflowRunAutoRepairCircuit(
  botStateDir: string,
  flowId: string,
  nowMs = Date.now(),
): boolean {
  const cursors = readWorkflowRunCursors(botStateDir, nowMs)
  const cursor = cursors[flowId]
  if (cursor === undefined) return false
  const changed = resetAutoRepairCircuitOnGreenRun(cursor)
  if (changed) {
    cursors[flowId] = cursor
    writeWorkflowRunCursors(botStateDir, cursors)
  }
  return changed
}

export function evaluateWorkflowRunAutoRepairCircuit(input: {
  cursor: WorkflowRunFlowCursor
  headSha: string
  headCommitMessage?: string
  maxConsecutiveAutoRepairs?: number
  nowIso: string
}): { tripped: boolean; guardBlock?: string; downgradedReason?: string } {
  const maxConsecutive = Math.max(
    1,
    Math.floor(
      input.maxConsecutiveAutoRepairs ??
        DEFAULT_FLOW_AUTO_REPAIR_GUARDRAILS.maxConsecutiveAutoRepairs,
    ),
  )
  const circuit: AutoRepairCircuitState = input.cursor.autoRepairCircuit
    ? { ...input.cursor.autoRepairCircuit }
    : { consecutiveAutoRepairs: 0 }

  if (isAutoRepairCommitMessage(input.headCommitMessage)) {
    if (circuit.lastAutoRepairHeadSha !== input.headSha) {
      circuit.consecutiveAutoRepairs += 1
      circuit.lastAutoRepairHeadSha = input.headSha
    }
  }

  if (circuit.consecutiveAutoRepairs >= maxConsecutive || circuit.trippedAt !== undefined) {
    circuit.trippedAt = circuit.trippedAt ?? input.nowIso
    const reason = `连续 ${circuit.consecutiveAutoRepairs} 次自动修复合入后主分支仍触发 CI 红灯（熔断阈值 ${maxConsecutive}），自迭代熔断器已触发，本轮强制降级为只读 Plan Task 等待人工拍板（主分支绿灯或手动恢复后自动清零）`
    circuit.lastTrippedReason = reason
    input.cursor.autoRepairCircuit = circuit
    return {
      tripped: true,
      guardBlock: 'circuit_breaker:consecutive_auto_repairs',
      downgradedReason: reason,
    }
  }

  input.cursor.autoRepairCircuit = circuit
  return { tripped: false }
}

export function resolveAutoRepairSignatureKey(
  finding: Pick<ParsedScoutFinding, 'failureSignature' | 'fingerprint'>,
): string {
  const raw = finding.failureSignature?.trim() || finding.fingerprint.trim()
  return raw.toLowerCase().replace(/\s+/g, ' ').slice(0, 240)
}

export async function findActiveAutoRepairTasks(input: {
  brokerRoot: string
  flowId: string
  projectPath?: string
  ownerRepo?: string
  branch?: string
}): Promise<Array<{ chatId: string; title?: string }>> {
  const metas = await listChatMetas(input.brokerRoot).catch(() => [])
  const normProject =
    input.projectPath !== undefined ? normalizeProjectPath(input.projectPath) : undefined
  const active: Array<{ chatId: string; title?: string }> = []

  for (const meta of metas) {
    if (meta.archived === true) continue
    if (meta.kind !== 'task') continue
    if ((meta.taskIntent ?? 'execute') !== 'execute') continue
    const sourceFlowId = meta.findingMeta?.sourceFlowId?.trim()
    if (sourceFlowId === undefined || sourceFlowId.length === 0) continue

    const remote = await readTaskRemoteStatus(input.brokerRoot, meta.chatId).catch(() => null)
    if (
      remote?.mergedIntoBase === true ||
      remote?.pr?.state === 'merged' ||
      remote?.delivery?.phase === 'merged'
    ) {
      continue
    }

    const sameRepoBranch =
      input.ownerRepo !== undefined &&
      remote?.ownerRepo === input.ownerRepo &&
      (input.branch === undefined || remote.baseBranch === input.branch)
    const branchCompatible =
      input.branch === undefined ||
      meta.worktree?.baseBranch === undefined ||
      meta.worktree.baseBranch === input.branch
    const sameFlow = sourceFlowId === input.flowId && branchCompatible
    const sameProject =
      normProject !== undefined &&
      meta.projectPath !== undefined &&
      normalizeProjectPath(meta.projectPath) === normProject &&
      branchCompatible

    if (sameRepoBranch || sameFlow || sameProject) {
      active.push({
        chatId: meta.chatId,
        ...(meta.title !== undefined ? { title: meta.title } : {}),
      })
    }
  }

  return active
}

export interface AutoRepairDispatchGuardResult {
  blocked: boolean
  guardBlock?: string
  reason?: string
  activeGuard: boolean
  signatureKey: string
  signatureCooldownHours: number
}

export async function evaluateAutoRepairDispatchGuardrails(input: {
  brokerRoot: string
  botStateDir: string
  flowId: string
  policy: FlowApprovalPolicy
  triggerSource: ScenarioFlowRunRecord['triggerSource']
  triggerContext?: FlowTrustContext
  finding: Pick<ParsedScoutFinding, 'failureSignature' | 'fingerprint'> & { projectPath?: string }
  alreadyDispatchedInRun: number
  nowMs: number
  findActiveTasks?: (query: {
    flowId: string
    projectPath?: string
    ownerRepo?: string
    branch?: string
  }) => Promise<Array<{ chatId: string; title?: string }>>
}): Promise<AutoRepairDispatchGuardResult> {
  const activeGuard =
    input.triggerSource === 'github_workflow_run' ||
    input.policy.autoRepairGuardrails !== undefined
  const signatureKey = resolveAutoRepairSignatureKey(input.finding)
  const signatureCooldownHours =
    input.policy.autoRepairGuardrails?.signatureCooldownHours ??
    DEFAULT_FLOW_AUTO_REPAIR_GUARDRAILS.signatureCooldownHours
  if (!activeGuard) {
    return { blocked: false, activeGuard: false, signatureKey, signatureCooldownHours }
  }

  const maxActivePerRepo =
    input.policy.autoRepairGuardrails?.maxActivePerRepo ??
    DEFAULT_FLOW_AUTO_REPAIR_GUARDRAILS.maxActivePerRepo
  const payload =
    input.triggerContext?.triggerPayload?.kind === 'github_workflow_run'
      ? input.triggerContext.triggerPayload
      : undefined
  const query = {
    flowId: input.flowId,
    ...(input.finding.projectPath !== undefined ? { projectPath: input.finding.projectPath } : {}),
    ...(payload !== undefined ? { ownerRepo: payload.ownerRepo, branch: payload.branch } : {}),
  }
  const activeTasks =
    input.findActiveTasks !== undefined
      ? await input.findActiveTasks(query)
      : await findActiveAutoRepairTasks({ brokerRoot: input.brokerRoot, ...query })

  if (activeTasks.length + input.alreadyDispatchedInRun >= maxActivePerRepo) {
    const activeIds = activeTasks.map(t => t.chatId).slice(0, 3).join(', ')
    const detail = activeIds.length > 0 ? `（活跃任务：${activeIds}）` : ''
    return {
      blocked: true,
      guardBlock: 'concurrency_lock:active_auto_repair_task',
      reason: `同仓库/分支已存在未合并归档的活跃自动修复 Task${detail}（并发上限 ${maxActivePerRepo}），已阻断重复自动派发并降级为只读 Plan Task`,
      activeGuard: true,
      signatureKey,
      signatureCooldownHours,
    }
  }

  if (signatureCooldownHours > 0) {
    const lastIso = getFlowRepairedSignatureLastAt(
      input.botStateDir,
      input.flowId,
      signatureKey,
      input.nowMs,
    )
    if (lastIso !== undefined) {
      const lastMs = Date.parse(lastIso)
      const cooldownMs = signatureCooldownHours * 3_600_000
      if (Number.isFinite(lastMs) && input.nowMs - lastMs < cooldownMs) {
        return {
          blocked: true,
          guardBlock: 'cooldown:failure_signature_active',
          reason: `失败签名「${signatureKey}」在 ${signatureCooldownHours}h 冷却窗口内已自动派发过修复（上次：${lastIso}），已降级为只读 Plan Task 等待人工审阅`,
          activeGuard: true,
          signatureKey,
          signatureCooldownHours,
        }
      }
    }
  }

  return { blocked: false, activeGuard: true, signatureKey, signatureCooldownHours }
}
