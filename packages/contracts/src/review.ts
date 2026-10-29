/**
 * Review domain contracts (docs/21 §3, §4.6; docs/11 §4.13; INV-4).
 *
 * A review is **not** a second scheduler: it is a `FlowDefinition` with
 * `kind = 'review'` whose extra configuration is captured here (targets,
 * expert agent, evidence sources, schedule). Weekly/recurring review therefore
 * reuses the flow trigger and FlowRun/StepAttempt state machines.
 *
 * Result contract (docs/21 §4.6, P10): `{evidenceSufficient, findings[],
 * evidenceRefs[], conclusion}`. When evidence is insufficient the conclusion
 * **must** be `不可评估`; the superRefine below is the mechanical guard that
 * stops a caller from guessing a health verdict without evidence.
 *
 * @module @starhive/contracts/review
 */
import { z } from 'zod'
import { agentIdSchema, deviceIdSchema, projectIdSchema } from './ids.js'
import { flowTriggerSchema } from './flow.js'

// ---------------------------------------------------------------------------
// Enumerations
// ---------------------------------------------------------------------------

/** Only two verdicts exist. There is deliberately no "unknown" escape hatch. */
export const REVIEW_CONCLUSIONS = ['可评估', '不可评估'] as const
export type ReviewConclusion = (typeof REVIEW_CONCLUSIONS)[number]
export const reviewConclusionSchema = z.enum(REVIEW_CONCLUSIONS)

export const REVIEW_FINDING_SEVERITIES = [
  'info',
  'low',
  'medium',
  'high',
  'critical',
] as const
export type ReviewFindingSeverity = (typeof REVIEW_FINDING_SEVERITIES)[number]
export const reviewFindingSeveritySchema = z.enum(REVIEW_FINDING_SEVERITIES)

// ---------------------------------------------------------------------------
// Targets / configuration
// ---------------------------------------------------------------------------

/**
 * What a review inspects. `project` is the stable `prj_` identity from the
 * thin Project entity; `repo` covers a repository path that has not been
 * registered as a project yet (需求#7 "由用户指定").
 */
export const reviewTargetSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('project'),
      projectId: projectIdSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('repo'),
      repoPath: z.string().min(1),
    })
    .strict(),
])
export type ReviewTarget = z.infer<typeof reviewTargetSchema>

/** Stable target token used in dedupe keys and Todo subjects. */
export function reviewTargetKey(target: ReviewTarget): string {
  return target.kind === 'project'
    ? `project:${target.projectId}`
    : `repo:${target.repoPath}`
}

/** Human-readable target label. */
export function reviewTargetLabel(target: ReviewTarget): string {
  return target.kind === 'project' ? target.projectId : target.repoPath
}

/**
 * Review-specific configuration attached to a `FlowDefinition(kind=review)`.
 *
 * `expertDeviceId` is part of the configuration because the frozen `llm_task`
 * step requires an execution target; the flow domain deliberately does not
 * resolve agent definitions/devices (docs/21 D-5).
 */
export const reviewConfigSchema = z
  .object({
    /** Optional display name; derived from the targets when omitted. */
    name: z.string().min(1).max(200).optional(),
    targets: z.array(reviewTargetSchema).min(1),
    expertAgentDefId: agentIdSchema,
    expertDeviceId: deviceIdSchema,
    /** Resource/log/metric locators the expert may read (docs/11 §4.13). */
    evidenceSources: z.array(z.string().min(1).max(2048)).default([]),
    /** Reuses the flow trigger expression verbatim (INV-4, docs/21 §4.6). */
    schedule: flowTriggerSchema,
  })
  .strict()
export type ReviewConfig = z.infer<typeof reviewConfigSchema>

// ---------------------------------------------------------------------------
// Result contract
// ---------------------------------------------------------------------------

/** One finding. `evidenceRefs` point at artifacts/log ranges, not full text. */
export const reviewFindingSchema = z
  .object({
    id: z.string().min(1).optional(),
    title: z.string().min(1).max(500),
    severity: reviewFindingSeveritySchema,
    detail: z.string().min(1).max(16 * 1024).optional(),
    evidenceRefs: z.array(z.string().min(1)).default([]),
  })
  .strict()
export type ReviewFinding = z.infer<typeof reviewFindingSchema>

/**
 * The only accepted review output shape.
 *
 * Guard: `evidenceSufficient === false` ⇒ `conclusion === '不可评估'`. The
 * reverse is intentionally not required — a review may have evidence and still
 * conclude it is not evaluable.
 */
export const reviewResultSchema = z
  .object({
    evidenceSufficient: z.boolean(),
    findings: z.array(reviewFindingSchema),
    evidenceRefs: z.array(z.string().min(1)),
    conclusion: reviewConclusionSchema,
  })
  .strict()
  .superRefine((result, ctx) => {
    if (!result.evidenceSufficient && result.conclusion !== '不可评估') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['conclusion'],
        message: 'evidenceSufficient=false requires conclusion "不可评估" (P10: do not guess)',
      })
    }
  })
export type ReviewResult = z.infer<typeof reviewResultSchema>

/**
 * Conservative fallback used when an LLM output cannot be parsed or validated:
 * no findings, no claimed evidence, and an explicit `不可评估` verdict.
 */
export function notEvaluableReviewResult(): ReviewResult {
  return {
    evidenceSufficient: false,
    findings: [],
    evidenceRefs: [],
    conclusion: '不可评估',
  }
}
