import { z } from 'zod'

import { nonEmptyStringSchema } from './common.js'

/** 单个 Mission 允许声明的验收标准（RTM）条数上限。 */
export const MAX_MISSION_ACCEPTANCE_CRITERIA = 50

export const MISSION_AC_VERIFY_KINDS = [
  'unit',
  'runtime_e2e',
  'cutover',
  'ui_e2e',
] as const

export const missionAcVerifyKindSchema = z.enum(MISSION_AC_VERIFY_KINDS)

export type MissionAcVerifyKind = z.infer<typeof missionAcVerifyKindSchema>

export const missionAcceptanceCriterionSchema = z
  .object({
    /** 唯一验收条目 ID（如 AC-1、AC-RTM-01）。 */
    id: nonEmptyStringSchema.max(64),
    /** 简洁明确的可验证验收标准描述。 */
    summary: nonEmptyStringSchema.max(500),
    /** 认领该验收项的实施阶段 ID（必须命中有效非 verify 阶段）。 */
    ownerStageId: nonEmptyStringSchema.max(64),
    /** 验收手段分类：决定 __verify__ 分层推导与专项审计规则。 */
    verifyKind: missionAcVerifyKindSchema,
    /** 是否为必达项（默认 true）；mandatory=true 严禁通过 waived 自动放行。 */
    mandatory: z.boolean().default(true),
  })
  .strict()

export type MissionAcceptanceCriterion = z.output<typeof missionAcceptanceCriterionSchema>
export type MissionAcceptanceCriterionInput = z.input<typeof missionAcceptanceCriterionSchema>

export const MISSION_AC_RESULT_STATUSES = ['met', 'unmet', 'waived'] as const

export const missionAcResultStatusSchema = z.enum(MISSION_AC_RESULT_STATUSES)

export type MissionAcResultStatus = z.infer<typeof missionAcResultStatusSchema>

export const missionVerifyCriterionResultSchema = z
  .object({
    id: nonEmptyStringSchema.max(64),
    status: missionAcResultStatusSchema,
    /** 实测证据（命令、输出片段、文件路径、截图/引用定位）。 */
    evidence: z.string().max(2000).optional(),
    /** status === 'waived' 时必填的非空豁免理由。 */
    waiveReason: z.string().max(1000).optional(),
  })
  .strict()

export type MissionVerifyCriterionResult = z.infer<typeof missionVerifyCriterionResultSchema>

/**
 * 校验 Mission 需求追踪矩阵（RTM）静态认领契约（渐进强制 2A）：
 * 1. 未传或空数组直接放行（1-2 阶段小改动零负担）；
 * 2. 非空时 100% 强制校验：条数不超限、ID 唯一、`ownerStageId` 命中有效阶段且不得指向 `kind === 'verify'` 阶段。
 */
export function validateMissionAcceptanceCriteria(
  criteria: ReadonlyArray<Pick<MissionAcceptanceCriterionInput, 'id' | 'ownerStageId'>> | undefined,
  stages: ReadonlyArray<{ id: string; kind?: 'execute' | 'verify' | 'time_gate' | undefined }>,
): { ok: true } | { ok: false; error: string } {
  if (criteria === undefined || criteria.length === 0) {
    return { ok: true }
  }
  if (criteria.length > MAX_MISSION_ACCEPTANCE_CRITERIA) {
    return {
      ok: false,
      error: `验收标准数量超出上限（最多 ${MAX_MISSION_ACCEPTANCE_CRITERIA} 条，当前 ${criteria.length} 条）`,
    }
  }

  const stageById = new Map<
    string,
    { id: string; kind?: 'execute' | 'verify' | 'time_gate' | undefined }
  >()
  for (const stage of stages) {
    stageById.set(stage.id, stage)
  }

  const seenIds = new Set<string>()
  for (const ac of criteria) {
    if (seenIds.has(ac.id)) {
      return { ok: false, error: `存在重复的验收标准 ID：${ac.id}` }
    }
    seenIds.add(ac.id)

    const owner = stageById.get(ac.ownerStageId)
    if (owner === undefined) {
      return {
        ok: false,
        error: `验收标准 ${ac.id} 指向不存在的认领阶段：${ac.ownerStageId}`,
      }
    }
    if (owner.kind === 'verify') {
      return {
        ok: false,
        error: `验收标准 ${ac.id} 不得由终态验收阶段（kind=verify）${ac.ownerStageId} 认领`,
      }
    }
    if (owner.kind === 'time_gate') {
      return {
        ok: false,
        error: `验收标准 ${ac.id} 不得由时间门禁阶段（kind=time_gate）${ac.ownerStageId} 认领`,
      }
    }
  }

  return { ok: true }
}
