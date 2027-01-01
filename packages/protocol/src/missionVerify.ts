import { z } from 'zod'

import { nonEmptyStringSchema } from './common.js'
import {
  MAX_MISSION_ACCEPTANCE_CRITERIA,
  missionVerifyCriterionResultSchema,
} from './missionRtm.js'

/** Broker 自动兜底追加的终态验收阶段默认 ID。 */
export const MISSION_VERIFY_STAGE_ID = '__verify__'

export const MISSION_VERIFICATION_MODES = ['auto', 'skip'] as const
export const missionVerificationModeSchema = z.enum(MISSION_VERIFICATION_MODES)
export type MissionVerificationMode = z.infer<typeof missionVerificationModeSchema>

export const MISSION_VERIFICATION_DEPTHS = ['auto', 'standard', 'e2e'] as const
export const missionVerificationDepthSchema = z.enum(MISSION_VERIFICATION_DEPTHS)
export type MissionVerificationDepth = z.infer<typeof missionVerificationDepthSchema>

export const MISSION_VERIFICATION_ON_FAIL = ['pause', 'auto_fix'] as const
export const missionVerificationOnFailSchema = z.enum(MISSION_VERIFICATION_ON_FAIL)
export type MissionVerificationOnFail = z.infer<typeof missionVerificationOnFailSchema>

export const missionVerificationPolicySchema = z
  .object({
    mode: missionVerificationModeSchema.default('auto'),
    skipReason: nonEmptyStringSchema.max(500).optional(),
    depth: missionVerificationDepthSchema.optional(),
    onFail: missionVerificationOnFailSchema.optional(),
    maxFixRounds: z.number().int().min(0).max(5).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.mode === 'skip' && (val.skipReason === undefined || val.skipReason.trim().length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['skipReason'],
        message: '当 verificationPolicy.mode 为 skip 时，必须提供非空的 skipReason',
      })
    }
  })

export type MissionVerificationPolicy = z.infer<typeof missionVerificationPolicySchema>

export const MISSION_VERIFY_TIERS = ['L1', 'L2', 'L3'] as const

export const missionVerifyTierSchema = z.enum(MISSION_VERIFY_TIERS)

export type MissionVerifyTier = z.infer<typeof missionVerifyTierSchema>

export const missionVerifyCheckSchema = z
  .object({
    name: nonEmptyStringSchema.max(200),
    command: z.string().max(1000).optional(),
    status: z.enum(['pass', 'fail', 'skipped']),
    evidence: z.string().max(2000).optional(),
  })
  .strict()

export type MissionVerifyCheck = z.infer<typeof missionVerifyCheckSchema>

export const MISSION_VERIFY_FINDING_SEVERITIES = ['P0', 'P1', 'P2', 'P3', 'info'] as const

export type MissionVerifyFindingSeverity = (typeof MISSION_VERIFY_FINDING_SEVERITIES)[number]

/** 单一真相源：仅 P0 / P1 阻断 PASS 与触发 verify-fix-*，P2 / P3 / info 均为非阻断建议。 */
export function isBlockingVerifyFindingSeverity(severity: MissionVerifyFindingSeverity): boolean {
  return severity === 'P0' || severity === 'P1'
}

function normalizeVerifyFindingSeverity(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  const trimmed = raw.trim()
  if (/^p[0-3]$/i.test(trimmed)) return trimmed.toUpperCase()
  if (trimmed.toLowerCase() === 'info') return 'info'
  return trimmed
}

export const missionVerifyFindingSeveritySchema = z.preprocess(
  normalizeVerifyFindingSeverity,
  z.enum(MISSION_VERIFY_FINDING_SEVERITIES),
)

export const missionVerifyFindingSchema = z
  .object({
    severity: missionVerifyFindingSeveritySchema,
    title: nonEmptyStringSchema.max(300),
    detail: z.string().min(1).max(2000),
    file: z.string().max(512).optional(),
  })
  .strict()

export type MissionVerifyFinding = z.infer<typeof missionVerifyFindingSchema>

export const missionVerifyResultSchema = z
  .object({
    verdict: z.enum(['pass', 'fail']),
    tier: missionVerifyTierSchema,
    summary: z.string().min(1).max(2000),
    checks: z.array(missionVerifyCheckSchema).max(50),
    findings: z.array(missionVerifyFindingSchema).max(100),
    criteriaResults: z
      .array(missionVerifyCriterionResultSchema)
      .max(MAX_MISSION_ACCEPTANCE_CRITERIA)
      .optional(),
    reportPath: z.string().max(512).optional(),
  })
  .strict()

export type MissionVerifyResult = z.infer<typeof missionVerifyResultSchema>
