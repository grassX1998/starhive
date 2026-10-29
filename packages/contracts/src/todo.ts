/**
 * Todo proposal DTO (docs/21 §3).
 *
 * M1 only persists the `proposed` state; the decision state machine
 * (`proposed → accepted/rejected/deferred/dismissed`) lands in M2. `subject`
 * identifies what the proposal is about (conversation, task, device, roadmap,
 * ...); its closed set is not fixed yet, so it stays an opaque non-empty label.
 *
 * @module @starhive/contracts/todo
 */
import { z } from 'zod'
import { todoIdSchema } from './ids.js'

export const todoProposalDtoSchema = z
  .object({
    id: todoIdSchema,
    subject: z.string().min(1),
    title: z.string().min(1),
    body: z.string().min(1),
    dedupKey: z.string().min(1),
    proposedAt: z.string().datetime(),
  })
  .strict()
export type TodoProposalDto = z.infer<typeof todoProposalDtoSchema>
