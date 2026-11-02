/**
 * Review and memory routes. Both surfaces are optional in adapter tests, so
 * every endpoint goes through the shared `require*` guards.
 */
import { z } from 'zod'
import {
  conversationIdSchema,
  flowIdSchema,
  memoryCandidateStatusSchema,
  memoryFactStatusSchema,
  memoryIdSchema,
  memoryKindSchema,
  memoryScopeSchema,
  reviewConfigSchema,
} from '@starhive/contracts'
import { ApiError } from './errors.js'
import { emptySchema, parse } from './validation.js'
import { requireMemory, requireReview } from './requires.js'
import type { HandlerScope, RouteTable } from './types.js'

const reviewConfigureSchema = z
  .object({
    reviewId: flowIdSchema.optional(),
    name: z.string().min(1).max(200).optional(),
    config: reviewConfigSchema,
  })
  .strict()

const reviewResultsSchema = z
  .object({
    definitionId: flowIdSchema.optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict()

const memoryFactListSchema = z
  .object({
    scope: memoryScopeSchema.optional(),
    kind: memoryKindSchema.optional(),
    status: memoryFactStatusSchema.optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict()

const memoryFactGetSchema = z
  .object({
    factId: memoryIdSchema,
  })
  .strict()

const memoryCandidateDecideSchema = z
  .object({
    candidateId: z.string().min(1),
  })
  .strict()

const memorySupersedeSchema = z
  .object({
    factId: memoryIdSchema,
    content: z.string().min(1).max(16 * 1024),
  })
  .strict()

const memoryQueueListSchema = z
  .object({
    status: memoryCandidateStatusSchema.optional(),
    conversationId: conversationIdSchema.optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict()

const memoryExtractSchema = z
  .object({
    conversationId: conversationIdSchema,
    fromSeq: z.number().int().nonnegative().optional(),
    toSeq: z.number().int().nonnegative().optional(),
    scope: memoryScopeSchema.optional(),
    scopeId: z.string().min(1).max(200).optional(),
    kind: memoryKindSchema.optional(),
  })
  .strict()

export function createReviewMemoryRoutes(scope: HandlerScope): RouteTable {
  const { deps } = scope

  return {
    'review/configure': (payload) => {
      const input = parse(reviewConfigureSchema, payload, 'review/configure')
      return requireReview(deps).configure({
        ...(input.reviewId === undefined ? {} : { flowId: input.reviewId }),
        ...(input.name === undefined ? {} : { name: input.name }),
        config: input.config,
      })
    },

    'review/list': (payload) => {
      parse(emptySchema, payload ?? {}, 'review/list')
      return requireReview(deps).list()
    },

    'review/results': (payload) => {
      const input = parse(reviewResultsSchema, payload ?? {}, 'review/results')
      return requireReview(deps).listResults(
        input.definitionId === undefined && input.limit === undefined
          ? {}
          : {
              ...(input.definitionId === undefined ? {} : { definitionId: input.definitionId }),
              ...(input.limit === undefined ? {} : { limit: input.limit }),
            },
      )
    },

    'memory/facts/list': (payload) => {
      const input = parse(memoryFactListSchema, payload ?? {}, 'memory/facts/list')
      return requireMemory(deps).listFacts(
        input.scope === undefined &&
          input.kind === undefined &&
          input.status === undefined &&
          input.limit === undefined
          ? {}
          : {
              ...(input.scope === undefined ? {} : { scope: input.scope }),
              ...(input.kind === undefined ? {} : { kind: input.kind }),
              ...(input.status === undefined ? {} : { status: input.status }),
              ...(input.limit === undefined ? {} : { limit: input.limit }),
            },
      )
    },

    'memory/facts/get': (payload) => {
      const input = parse(memoryFactGetSchema, payload, 'memory/facts/get')
      const fact = requireMemory(deps).getFact(input.factId)
      if (fact === undefined) {
        throw new ApiError('not_found', 'memory fact does not exist', { factId: input.factId })
      }
      return fact
    },

    'memory/facts/confirm': (payload) => {
      const input = parse(memoryCandidateDecideSchema, payload, 'memory/facts/confirm')
      return requireMemory(deps).confirmCandidate(input.candidateId, 'web_user')
    },

    'memory/facts/reject': (payload) => {
      const input = parse(memoryCandidateDecideSchema, payload, 'memory/facts/reject')
      return requireMemory(deps).rejectCandidate(input.candidateId, 'web_user')
    },

    'memory/facts/supersede': (payload) => {
      const input = parse(memorySupersedeSchema, payload, 'memory/facts/supersede')
      return requireMemory(deps).supersedeFact(input.factId, { content: input.content })
    },

    'memory/index/rebuild': (payload) => {
      parse(emptySchema, payload ?? {}, 'memory/index/rebuild')
      return requireMemory(deps).rebuildIndex()
    },

    'memory/queue/list': (payload) => {
      const input = parse(memoryQueueListSchema, payload ?? {}, 'memory/queue/list')
      return requireMemory(deps).listCandidates(
        input.status === undefined &&
          input.conversationId === undefined &&
          input.limit === undefined
          ? {}
          : {
              ...(input.status === undefined ? {} : { status: input.status }),
              ...(input.conversationId === undefined
                ? {}
                : { conversationId: input.conversationId }),
              ...(input.limit === undefined ? {} : { limit: input.limit }),
            },
      )
    },

    'memory/extract': (payload) => {
      const input = parse(memoryExtractSchema, payload, 'memory/extract')
      return requireMemory(deps).extractFromArchive({
        conversationId: input.conversationId,
        ...(input.fromSeq === undefined ? {} : { fromSeq: input.fromSeq }),
        ...(input.toSeq === undefined ? {} : { toSeq: input.toSeq }),
        ...(input.scope === undefined ? {} : { scope: input.scope }),
        ...(input.scopeId === undefined ? {} : { scopeId: input.scopeId }),
        ...(input.kind === undefined ? {} : { kind: input.kind }),
      })
    },

    'memory/watermarks': (payload) => {
      parse(emptySchema, payload ?? {}, 'memory/watermarks')
      return requireMemory(deps).listWatermarks()
    },
  }
}
