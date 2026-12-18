import {
  TELEMETRY_TRIAGE_CONFIDENCES,
  TELEMETRY_TRIAGE_VERDICTS,
  telemetryTriageVerdictSchema,
  type HostAgentScope,
  type TaskFindingMeta,
  type TelemetryTriageVerdictInput,
} from '@starhive/protocol'

import {
  patchChatMeta,
  readChatLog,
  readChatMeta,
  reconstructChat,
  withChatMetaLock,
} from '../chat/log.js'
import type { TaskConfirmationStore } from '../hostAgent/confirmationStore.js'
import { DEVICE_HOST_SCOPE } from '../hostAgent/storeHelpers.js'
import { taskProjectOf } from '../hostAgent/taskBridgeHelpers.js'
import type { Logger } from '../log.js'
import { extractLatestAssistantText } from '../shared/textSlice.js'
import {
  FindingDedupeStore,
  canonicalizeFindingFingerprint,
  scopeKeyForProjectPath,
} from './findingDedupeStore.js'

export {
  TELEMETRY_TRIAGE_CONFIDENCES,
  TELEMETRY_TRIAGE_VERDICTS,
  telemetryTriageVerdictSchema,
  type TelemetryTriageVerdictInput,
}
export const DEFAULT_TRIAGE_COOLDOWN_DAYS = 7
export const MIN_TRIAGE_COOLDOWN_DAYS = 1
export const MAX_TRIAGE_COOLDOWN_DAYS = 30

export interface TelemetryTriageVerdict {
  verdict: (typeof TELEMETRY_TRIAGE_VERDICTS)[number]
  confidence: (typeof TELEMETRY_TRIAGE_CONFIDENCES)[number]
  reason: string
  cooldownDays: number
}

export interface TriageArchiveTaskBridge {
  archiveTask: (
    chatId: string,
    scope: HostAgentScope,
    force: boolean,
    origin?: 'user' | 'event',
  ) => Promise<{ ok: boolean; reason?: string; projectPath?: string }>
}

export interface ReconcileTelemetryTriageInput {
  brokerRoot: string
  chatId: string
  taskBridge: TriageArchiveTaskBridge
  confirmations: TaskConfirmationStore
  dedupeStore: FindingDedupeStore
  nowIso: string
  logger?: Logger
}

export type ReconcileTelemetryTriageResult =
  | { handled: false }
  | {
      handled: true
      outcome: 'auto_dismissed'
      suppressControlEvent: true
      reason: string
      cooldownDays: number
    }
  | {
      handled: true
      outcome: 'escalated'
      suppressControlEvent: false
      reason?: string
    }

const TAGGED_TRIAGE_BLOCK_RE = /```json-triage\s*([\s\S]*?)```/gi

/** 将冷却天数钳位至安全区间 `[1, 30]`，缺省回落 `7` 天。 */
export function clampTriageCooldownDays(days?: number): number {
  if (days === undefined || !Number.isFinite(days)) return DEFAULT_TRIAGE_COOLDOWN_DAYS
  return Math.max(
    MIN_TRIAGE_COOLDOWN_DAYS,
    Math.min(MAX_TRIAGE_COOLDOWN_DAYS, Math.trunc(days)),
  )
}

/** 构建遥测延迟挂卡 Plan Task 的 `json-triage` 结构化诊断裁决协议。 */
export function buildTelemetryTriageProtocolPrompt(): string {
  return [
    '## 遥测真伪诊断裁决协议（必须在回复末尾包含以下 fenced JSON 块）',
    '当前任务由遥测聚类自动触发且处于延迟挂卡诊断阶段（尚未向用户推送待确认打扰）。',
    '请先基于只读代码与证据严格查证该聚类信号是真实工程缺陷还是无害遥测误报，并在回复末尾输出一个 `json-triage` 代码块：',
    '- 仅当你 **100% 确认** 该信号属于无害遥测误报（例如预期内的正常日志、非本仓噪声、已不存在的旧现象）且无需人工介入时，填 `"verdict": "false_positive"` 与 `"confidence": "high"`（可选填 `cooldownDays`，整数 `1..30`，默认 `7` 天冷却静默）；',
    '- 若确认为真实缺陷，填 `"verdict": "real_defect"`；若证据不足或需人工拍板，填 `"verdict": "needs_human"`（系统将自动补挂 `plan_approval` 待确认卡并通知人工审阅）。',
    '```json-triage',
    '{',
    '  "verdict": "real_defect | false_positive | needs_human",',
    '  "confidence": "high | medium",',
    '  "reason": "简明扼要的查证结论与依据（≤ 500 字）",',
    '  "cooldownDays": 7',
    '}',
    '```',
  ].join('\n')
}

/**
 * 解析助手输出中最后一个合法的 ```` ```json-triage ... ``` ```` 代码块；
 * 任意缺失、语法错误或字段不合法均返回 `null`（绝不抛异常）。
 */
export function extractTelemetryTriageVerdict(assistantText: string): TelemetryTriageVerdict | null {
  if (assistantText.trim().length === 0) return null
  const candidates: string[] = []
  TAGGED_TRIAGE_BLOCK_RE.lastIndex = 0
  let match: RegExpExecArray | null = TAGGED_TRIAGE_BLOCK_RE.exec(assistantText)
  while (match !== null) {
    if (match[1] !== undefined) candidates.push(match[1].trim())
    match = TAGGED_TRIAGE_BLOCK_RE.exec(assistantText)
  }
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    try {
      const raw: unknown = JSON.parse(candidates[i]!)
      const parsed = telemetryTriageVerdictSchema.safeParse(raw)
      if (!parsed.success) continue
      return {
        verdict: parsed.data.verdict,
        confidence: parsed.data.confidence,
        reason: parsed.data.reason,
        cooldownDays: clampTriageCooldownDays(parsed.data.cooldownDays),
      }
    } catch {
      continue
    }
  }
  return null
}

async function updateFindingTriageMeta(
  brokerRoot: string,
  chatId: string,
  triageStage: NonNullable<TaskFindingMeta['triageStage']>,
  triageReason: string | undefined,
  nowIso: string,
): Promise<TaskFindingMeta | null> {
  const trimmedReason = triageReason?.trim().slice(0, 500)
  const updated = await withChatMetaLock(brokerRoot, chatId, async () => {
    const current = await readChatMeta(brokerRoot, chatId)
    if (current?.findingMeta === undefined) return null
    const nextFindingMeta: TaskFindingMeta = {
      ...current.findingMeta,
      triageStage,
      ...(trimmedReason !== undefined && trimmedReason.length > 0
        ? { triageReason: trimmedReason }
        : {}),
    }
    return patchChatMeta(brokerRoot, chatId, {
      findingMeta: nextFindingMeta,
      updatedAt: nowIso,
    })
  })
  return updated?.findingMeta ?? null
}

/**
 * 遥测延迟挂卡 `task.completed` 确定性 0-Token 裁决收口：
 * - 仅处理未归档、未关闭且 `findingMeta.triageStage === 'triaging'` 的只读 Plan Task；
 * - 同时满足 `workspace.readonly === true`、无外部污点（`T0` 且空 `taintSources`）且 `false_positive + high` 时，
 *   执行 0-Token 自动静默归档 + 写入 TTL 冷却 + 抑制 `task.completed` 控制事件；
 * - 任何其他情形（真实缺陷、需人工确认、中置信度、缺块/解析失败、含污点、非只读、归档失败）一律 Fail-Closed
 *   补挂 `plan_approval` 待确认卡并放行控制事件。
 */
export async function reconcileTelemetryTriageOnTaskCompleted(
  input: ReconcileTelemetryTriageInput,
): Promise<ReconcileTelemetryTriageResult> {
  const { brokerRoot, chatId, taskBridge, confirmations, dedupeStore, nowIso, logger } = input
  const meta = await readChatMeta(brokerRoot, chatId).catch(() => null)
  if (
    meta === null ||
    meta.kind !== 'task' ||
    meta.taskIntent !== 'plan' ||
    meta.archived === true ||
    meta.closedAt !== undefined ||
    meta.findingMeta?.triageStage !== 'triaging'
  ) {
    return { handled: false }
  }

  const fm = meta.findingMeta
  const log = await readChatLog(brokerRoot, chatId).catch(() => null)
  const assistantText =
    log !== null ? (extractLatestAssistantText(reconstructChat(meta, log.events)) ?? '') : ''
  const parsed = extractTelemetryTriageVerdict(assistantText)

  const isReadonly = meta.workspace?.readonly === true
  const isTrustedClean =
    (meta.sourceTrust === undefined || meta.sourceTrust === 'trusted') &&
    (meta.taintSources === undefined || meta.taintSources.length === 0)
  const canAutoDismiss =
    isReadonly &&
    isTrustedClean &&
    parsed !== null &&
    parsed.verdict === 'false_positive' &&
    parsed.confidence === 'high'

  if (canAutoDismiss) {
    await updateFindingTriageMeta(brokerRoot, chatId, 'auto_dismissed', parsed.reason, nowIso)
    let archiveOk = false
    let archiveFailureReason: string | undefined
    try {
      const archiveRes = await taskBridge.archiveTask(chatId, DEVICE_HOST_SCOPE, false, 'event')
      archiveOk = archiveRes.ok
      archiveFailureReason = archiveRes.reason
    } catch (err) {
      archiveFailureReason = String(err)
    }

    if (archiveOk) {
      const projectPath = meta.projectPath ?? taskProjectOf(meta)
      const scopeKey = scopeKeyForProjectPath(projectPath)
      const canonicalFp = canonicalizeFindingFingerprint(
        fm.fingerprint,
        fm.category,
        fm.affectedFiles?.[0] ?? 'general',
      )
      const cooldownDays = clampTriageCooldownDays(parsed.cooldownDays)
      dedupeStore.recordCooldown({
        scopeKey,
        fingerprint: canonicalFp,
        category: fm.category,
        title: meta.title ?? canonicalFp,
        reason: parsed.reason,
        cooldownDays,
        sourceChatId: chatId,
        nowIso,
      })
      confirmations.resolve(chatId, nowIso)
      logger?.info('telemetry.triage.auto_dismissed', {
        chatId,
        fingerprint: canonicalFp,
        cooldownDays,
      })
      return {
        handled: true,
        outcome: 'auto_dismissed',
        suppressControlEvent: true,
        reason: parsed.reason,
        cooldownDays,
      }
    }

    logger?.warn('telemetry.triage.auto_archive_failed_fallback_escalate', {
      chatId,
      reason: archiveFailureReason ?? 'archive_returned_false',
    })
  }

  // Fail-Closed 升级分支：更新为 escalated 并补挂 plan_approval 待确认卡
  const escalateReason = parsed?.reason
  await updateFindingTriageMeta(brokerRoot, chatId, 'escalated', escalateReason, nowIso)
  const projectPath = taskProjectOf(meta)
  const occPart = fm.occurrenceCount > 1 ? ` x${fm.occurrenceCount}` : ''
  const summaryBody = escalateReason ?? meta.title ?? fm.fingerprint
  confirmations.upsertPending(
    {
      taskRef: {
        chatId,
        title: meta.title ?? fm.fingerprint,
        projectPath,
        ...(meta.worktree?.branch !== undefined ? { branch: meta.worktree.branch } : {}),
      },
      category: 'plan_approval',
      severity: fm.severity,
      summary: `[${fm.severity}/${fm.category}${occPart}] ${summaryBody}`,
    },
    nowIso,
  )

  return {
    handled: true,
    outcome: 'escalated',
    suppressControlEvent: false,
    ...(escalateReason !== undefined ? { reason: escalateReason } : {}),
  }
}
