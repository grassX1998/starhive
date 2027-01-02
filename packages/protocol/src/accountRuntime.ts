import { z } from 'zod'

import {
  accountIdentityFingerprintSchema,
  subscriptionAccountEngineSchema,
  subscriptionAccountIdSchema,
} from './agentConfigSchemas/accounts.js'

const nonEmptyStringSchema = z.string().min(1)

/** agy 配额窗口作用域（codex 省略表示全账号）。 */
export const QUOTA_WINDOW_SCOPES = ['gemini', '3p'] as const

export const quotaWindowScopeSchema = z.enum(QUOTA_WINDOW_SCOPES)

export type QuotaWindowScope = z.infer<typeof quotaWindowScopeSchema>

/** 单个额度窗口快照（用于展示与 Pace 紧迫度打分）。 */
export const quotaWindowSchema = z
  .object({
    /** 窗口标识（如 "5h"、"weekly"、"5h:gemini"、"5h:3p"）。 */
    key: nonEmptyStringSchema.max(64),
    label: nonEmptyStringSchema.max(64),
    /** 模型作用域（仅 agy 拆分 "gemini" | "3p"，codex 省略表示全账号）。 */
    scope: quotaWindowScopeSchema.optional(),
    /** 已使用百分比 0..100。 */
    usedPercent: z.number().int().min(0).max(100),
    /** 窗口长度（分钟，如 300=5h, 10080=7d），用于计算 Pace 紧迫度。 */
    windowMinutes: z.number().int().positive().optional(),
    /** 下次重置时间戳（epoch ms）。 */
    resetsAtMs: z.number().int().positive().optional(),
  })
  .strict()

export type QuotaWindow = z.infer<typeof quotaWindowSchema>

export const ACCOUNT_QUOTA_STATES = ['ok', 'unsupported', 'unavailable', 'blocked'] as const

export const accountQuotaStateSchema = z.enum(ACCOUNT_QUOTA_STATES)

export type AccountQuotaState = z.infer<typeof accountQuotaStateSchema>

/** 账号额度探测结果（仅由宿主机采集，不携带任何敏感凭据）。 */
export const accountQuotaSnapshotSchema = z
  .object({
    state: accountQuotaStateSchema,
    plan: z.string().max(64).optional(),
    windows: z.array(quotaWindowSchema).max(16),
    detail: z.string().max(300).optional(),
    checkedAtMs: z.number().int().nonnegative(),
    /** 上次命中上游限流的时间戳（若晚于 checkedAtMs 表示正在等待新一轮刷新）。 */
    limitHitAtMs: z.number().int().nonnegative().optional(),
  })
  .strict()

export type AccountQuotaSnapshot = z.infer<typeof accountQuotaSnapshotSchema>

export const ACCOUNT_AUTH_STATES = ['ok', 'expired', 'missing', 'error'] as const

export const accountAuthStateSchema = z.enum(ACCOUNT_AUTH_STATES)

export type AccountAuthState = z.infer<typeof accountAuthStateSchema>

/** 单账号运行态健康、额度与本节点活跃会话快照（供心跳广播与调度器聚合）。 */
export const accountRuntimeSnapshotSchema = z
  .object({
    accountId: subscriptionAccountIdSchema,
    engine: subscriptionAccountEngineSchema,
    /** 宿主机登录健康态：ok / expired / missing / error。 */
    authState: accountAuthStateSchema,
    authError: z.string().max(300).optional(),
    /** 宿主机最新探测到的账号邮箱与跨机去重指纹。 */
    accountEmail: z.string().max(200).optional(),
    identityFingerprint: accountIdentityFingerprintSchema.optional(),
    /** 最近一次探测到的剩余额度（仅由 hostDeviceId 填充）。 */
    quota: accountQuotaSnapshotSchema.optional(),
    /** 当前节点上绑定该账号的活跃运行中会话数（全集群各节点上报后在调度器端求和）。 */
    activeSessions: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict()

export type AccountRuntimeSnapshot = z.infer<typeof accountRuntimeSnapshotSchema>

export const accountRuntimeSnapshotMapSchema = z.record(
  subscriptionAccountIdSchema,
  accountRuntimeSnapshotSchema,
)

export type AccountRuntimeSnapshotMap = z.infer<typeof accountRuntimeSnapshotMapSchema>

/** 心跳与设备摘要中携带的账号快照数组（上限 128 条）。 */
export const accountRuntimeSnapshotListSchema = z.array(accountRuntimeSnapshotSchema).max(128)

/**
 * 内存无感归零单个配额窗口：凡 `resetsAtMs <= nowMs`，立即按 `usedPercent = 0` 返回新视图（不修改入参）。
 */
export function normalizeQuotaWindowAt(window: QuotaWindow, nowMs: number): QuotaWindow {
  if (window.resetsAtMs !== undefined && window.resetsAtMs <= nowMs && window.usedPercent > 0) {
    return { ...window, usedPercent: 0 }
  }
  return window
}

/** 内存无感归零整份 Quota 快照中的所有已过期窗口（不修改入参）。 */
export function normalizeQuotaSnapshotAt(
  snapshot: AccountQuotaSnapshot,
  nowMs: number,
): AccountQuotaSnapshot {
  let changed = false
  const windows = snapshot.windows.map(win => {
    const next = normalizeQuotaWindowAt(win, nowMs)
    if (next !== win) changed = true
    return next
  })
  return changed ? { ...snapshot, windows } : snapshot
}

/** 内存无感归零单条账号运行态快照中的 Quota 窗口（不修改入参）。 */
export function normalizeAccountRuntimeSnapshotAt(
  snapshot: AccountRuntimeSnapshot,
  nowMs: number,
): AccountRuntimeSnapshot {
  if (snapshot.quota === undefined) return snapshot
  const nextQuota = normalizeQuotaSnapshotAt(snapshot.quota, nowMs)
  return nextQuota === snapshot.quota ? snapshot : { ...snapshot, quota: nextQuota }
}
