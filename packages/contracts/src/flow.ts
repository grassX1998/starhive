/**
 * FlowDefinition / FlowRun / StepAttempt DTOs and trigger schema
 * (docs/21 §3, §4.6, §3.11; docs/11 §4.9/§4.10).
 *
 * Three flow kinds share one entity family: `automation`, `review` and
 * `memory_maint` are configuration shapes, not separate state machines
 * (docs/21 §7 row 6). A FlowDefinition is versioned: every revision is an
 * immutable `(id, version)` row, and a FlowRun freezes the exact revision plus
 * resolved steps and inputs into a snapshot hash at start. Restart/resume
 * therefore never re-reads the current definition (docs/21 §3 sentence
 * "Run 保存配置快照").
 *
 * Steps are a discriminated union of exactly three M3 kinds:
 *   - `llm_task`        — dispatched through TaskService (agent turn);
 *   - `command`         — dispatched as a command Task;
 *   - `human_approval`  — opens a Todo and parks the Run in
 *                         `waiting_approval` until a decision arrives.
 *
 * The execution target (`agentDefId`/`deviceId`) is frozen on the step because
 * the flow domain may not inject the agents domain (docs/21 §2 D-5); a missing
 * `version` means "latest known revision" and is resolved by the execution
 * layer, not re-resolved after the snapshot.
 *
 * Triggers reuse this domain for review cycles (docs/21 §4.6): `cron`
 * (three-field M3 form: day-of-month / hour / minute), `interval`, or
 * `manual`. `catchUp` decides what a restart does with missed occurrences:
 * skip / run once / run all.
 *
 * @module @starhive/contracts/flow
 */
import { z } from 'zod'
import {
  agentIdSchema,
  deviceIdSchema,
  flowIdSchema,
  flowRunIdSchema,
  scenarioIdSchema,
  taskIdSchema,
  todoIdSchema,
} from './ids.js'
import { taskRuntimeSchema } from './task.js'

// ---------------------------------------------------------------------------
// Enumerations
// ---------------------------------------------------------------------------

/** Configuration families sharing the FlowDefinition entity (docs/21 §3). */
export const FLOW_KINDS = ['automation', 'review', 'memory_maint'] as const
export type FlowKind = (typeof FLOW_KINDS)[number]

/** FlowRun lifecycle (docs/11 §4.10). Terminal states are irreversible. */
export const FLOW_RUN_STATUSES = [
  'pending',
  'running',
  'waiting_approval',
  'succeeded',
  'failed',
  'cancelled',
] as const
export type FlowRunStatus = (typeof FLOW_RUN_STATUSES)[number]

/** Per-step attempt status; `uncertain` parks the Run for human resolution. */
export const STEP_ATTEMPT_STATUSES = [
  'pending',
  'running',
  'succeeded',
  'failed',
  'skipped',
  'uncertain',
] as const
export type StepAttemptStatus = (typeof STEP_ATTEMPT_STATUSES)[number]

export const FLOW_TRIGGER_KINDS = ['cron', 'interval', 'manual'] as const
export type FlowTriggerKind = (typeof FLOW_TRIGGER_KINDS)[number]

/** Restart policy for occurrences missed while control was down (docs/21 §3.11). */
export const FLOW_CATCH_UP_POLICIES = ['skip', 'once', 'all'] as const
export type FlowCatchUpPolicy = (typeof FLOW_CATCH_UP_POLICIES)[number]

export const flowKindSchema = z.enum(FLOW_KINDS)
export const flowRunStatusSchema = z.enum(FLOW_RUN_STATUSES)
export const stepAttemptStatusSchema = z.enum(STEP_ATTEMPT_STATUSES)
export const flowTriggerKindSchema = z.enum(FLOW_TRIGGER_KINDS)
export const flowCatchUpPolicySchema = z.enum(FLOW_CATCH_UP_POLICIES)

/** Terminal Run states (no further step may start). */
export const TERMINAL_FLOW_RUN_STATUSES = ['succeeded', 'failed', 'cancelled'] as const
export type TerminalFlowRunStatus = (typeof TERMINAL_FLOW_RUN_STATUSES)[number]

export function isTerminalFlowRunStatus(
  status: FlowRunStatus,
): status is TerminalFlowRunStatus {
  return (TERMINAL_FLOW_RUN_STATUSES as readonly string[]).includes(status)
}

// ---------------------------------------------------------------------------
// Step definitions
// ---------------------------------------------------------------------------

/**
 * Prompt source for executable steps. `literal` is sent verbatim; `template`
 * substitutes `{{name}}` from the Run inputs when the snapshot is frozen.
 */
export const stepPromptSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('literal'),
      text: z.string().min(1).max(64 * 1024),
    })
    .strict(),
  z
    .object({
      kind: z.literal('template'),
      template: z.string().min(1).max(64 * 1024),
    })
    .strict(),
])
export type StepPrompt = z.infer<typeof stepPromptSchema>

/** Agent turn step (dispatched through TaskService). */
export const llmTaskStepDefSchema = z
  .object({
    kind: z.literal('llm_task'),
    agentDefId: agentIdSchema,
    /** Omitted → execution layer treats it as the latest known revision. */
    version: z.string().min(1).optional(),
    deviceId: deviceIdSchema,
    runtime: taskRuntimeSchema.default('dsh'),
    prompt: stepPromptSchema,
  })
  .strict()

/** Non-LLM command step (dispatched as a command Task). */
export const commandStepDefSchema = z
  .object({
    kind: z.literal('command'),
    agentDefId: agentIdSchema,
    version: z.string().min(1).optional(),
    deviceId: deviceIdSchema,
    runtime: taskRuntimeSchema.default('dsh'),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    cwd: z.string().min(1).optional(),
  })
  .strict()

/** Human gate: opens a Todo and waits for accept (continue) / dismiss (cancel). */
export const humanApprovalStepDefSchema = z
  .object({
    kind: z.literal('human_approval'),
    prompt: z.string().min(1).max(64 * 1024),
    /** Advisory timeout; expiry handling is a caller concern in M3. */
    timeoutMs: z.number().int().positive().optional(),
  })
  .strict()

export const stepDefSchema = z.discriminatedUnion('kind', [
  llmTaskStepDefSchema,
  commandStepDefSchema,
  humanApprovalStepDefSchema,
])
export type StepDef = z.infer<typeof stepDefSchema>
export type LlmTaskStepDef = z.infer<typeof llmTaskStepDefSchema>
export type CommandStepDef = z.infer<typeof commandStepDefSchema>
export type HumanApprovalStepDef = z.infer<typeof humanApprovalStepDefSchema>

// ---------------------------------------------------------------------------
// Trigger
// ---------------------------------------------------------------------------

/**
 * Persistent trigger configuration (docs/21 §3.11).
 *
 * `cron` and `intervalMs` are mutually exclusive per kind; `manual` carries
 * neither field and is fired through the API. `catchUp` is required to be
 * explicit whenever a schedule can miss occurrences.
 */
export const flowTriggerSchema = z
  .object({
    kind: flowTriggerKindSchema,
    /** Three fields: day-of-month, hour, minute (M3; full cron is P1). */
    cron: z.string().min(1).optional(),
    intervalMs: z.number().int().positive().optional(),
    catchUp: flowCatchUpPolicySchema.default('skip'),
  })
  .strict()
  .superRefine((trigger, ctx) => {
    if (trigger.kind === 'cron' && trigger.cron === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cron'],
        message: 'cron triggers require a cron expression',
      })
    }
    if (trigger.kind !== 'cron' && trigger.cron !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cron'],
        message: 'cron is only valid for kind "cron"',
      })
    }
    if (trigger.kind === 'interval' && trigger.intervalMs === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['intervalMs'],
        message: 'interval triggers require intervalMs',
      })
    }
    if (trigger.kind !== 'interval' && trigger.intervalMs !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['intervalMs'],
        message: 'intervalMs is only valid for kind "interval"',
      })
    }
  })
export type FlowTrigger = z.infer<typeof flowTriggerSchema>

/** Persisted trigger row (one active trigger per FlowDefinition). */
export const flowTriggerRecordSchema = z
  .object({
    triggerId: z.string().min(1),
    definitionId: flowIdSchema,
    definitionVersion: z.string().min(1),
    trigger: flowTriggerSchema,
    lastFiredAt: z.string().datetime().optional(),
    createdAt: z.string().datetime(),
  })
  .strict()
export type FlowTriggerRecord = z.infer<typeof flowTriggerRecordSchema>

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

/** One immutable FlowDefinition revision. */
export const flowDefinitionDtoSchema = z
  .object({
    id: flowIdSchema,
    name: z.string().min(1),
    kind: flowKindSchema,
    version: z.string().min(1),
    stepDefs: z.array(stepDefSchema).min(1),
    trigger: flowTriggerSchema.optional(),
    /** Many-to-many Scenario association (INV-1); M3 keeps the slot open. */
    scenarioIds: z.array(scenarioIdSchema).default([]),
    createdAt: z.string().datetime(),
  })
  .strict()
export type FlowDefinitionDto = z.infer<typeof flowDefinitionDtoSchema>

/** One recorded step attempt (one row per step index in M3, no retries). */
export const stepAttemptDtoSchema = z
  .object({
    stepIndex: z.number().int().nonnegative(),
    status: stepAttemptStatusSchema,
    taskId: taskIdSchema.optional(),
    todoId: todoIdSchema.optional(),
    startedAt: z.string().datetime().optional(),
    finishedAt: z.string().datetime().optional(),
    error: z.string().min(1).optional(),
  })
  .strict()
export type StepAttemptDto = z.infer<typeof stepAttemptDtoSchema>

/** One FlowRun: frozen definition revision + snapshot hash + step attempts. */
export const flowRunDtoSchema = z
  .object({
    id: flowRunIdSchema,
    definitionId: flowIdSchema,
    definitionVersion: z.string().min(1),
    snapshotHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/, 'expected lowercase SHA-256 hex'),
    status: flowRunStatusSchema,
    inputs: z.record(z.string(), z.unknown()).default({}),
    triggerId: z.string().min(1).optional(),
    startedAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    finishedAt: z.string().datetime().optional(),
    error: z.string().min(1).optional(),
    stepAttempts: z.array(stepAttemptDtoSchema),
  })
  .strict()
export type FlowRunDto = z.infer<typeof flowRunDtoSchema>
