/**
 * Conversation transcript reading. The opaque cursor binds a page to one
 * conversation + native session so a stale cursor cannot splice sessions.
 */
import { z } from 'zod'
import { conversationIdSchema } from '@starhive/contracts'
import { ApiError } from './errors.js'
import { parse } from './validation.js'
import type { HandlerScope, RouteTable } from './types.js'

const transcriptReadSchema = z
  .object({
    conversationId: conversationIdSchema,
    /** Opaque composite cursor returned by a previous page. */
    cursor: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict()

interface TranscriptCursor {
  readonly v: 1
  readonly conversationId: string
  readonly nativeSessionId: string
  readonly nextSeq: number
}

function encodeCursor(cursor: TranscriptCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

function decodeCursor(raw: string): TranscriptCursor {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw new ApiError('invalid_cursor', 'transcript cursor is not decodable')
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new ApiError('invalid_cursor', 'transcript cursor is malformed')
  }
  const record = parsed as Record<string, unknown>
  if (
    record.v !== 1 ||
    typeof record.conversationId !== 'string' ||
    typeof record.nativeSessionId !== 'string' ||
    typeof record.nextSeq !== 'number' ||
    !Number.isInteger(record.nextSeq) ||
    record.nextSeq < 0
  ) {
    throw new ApiError('invalid_cursor', 'transcript cursor has an unsupported shape')
  }
  return {
    v: 1,
    conversationId: record.conversationId,
    nativeSessionId: record.nativeSessionId,
    nextSeq: record.nextSeq,
  }
}

export function createTranscriptRoutes(scope: HandlerScope): RouteTable {
  const { deps } = scope

  return {
    'transcript/read': async (payload, signal) => {
      const input = parse(transcriptReadSchema, payload, 'transcript/read')
      const conversation = deps.agents.getConversation(input.conversationId)
      if (conversation === undefined) {
        throw new ApiError('not_found', 'conversation does not exist', {
          conversationId: input.conversationId,
        })
      }
      const activeIndex = conversation.activeSessionIndex
      const ref = activeIndex === undefined ? undefined : conversation.sessionRefs[activeIndex]
      if (ref === undefined) {
        throw new ApiError('no_active_session', 'conversation has no active native session', {
          conversationId: input.conversationId,
        })
      }

      let fromSeq = 0
      if (input.cursor !== undefined) {
        const cursor = decodeCursor(input.cursor)
        if (
          cursor.conversationId !== input.conversationId ||
          cursor.nativeSessionId !== ref.nativeSessionId
        ) {
          throw new ApiError('invalid_cursor', 'cursor belongs to another session')
        }
        fromSeq = cursor.nextSeq
      }

      const page = await deps.dshkit.readTranscript({
        sessionId: ref.nativeSessionId,
        fromSeq,
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        signal,
      })
      const nextCursor = page.hasMore
        ? encodeCursor({
            v: 1,
            conversationId: input.conversationId,
            nativeSessionId: ref.nativeSessionId,
            nextSeq: page.nextSeq,
          })
        : undefined
      return {
        sessionId: page.sessionId,
        fromSeq: page.fromSeq,
        nextSeq: page.nextSeq,
        hasMore: page.hasMore,
        events: page.events.map((event) => ({
          streamId: `session:${ref.nativeSessionId}`,
          epoch: activeIndex ?? 0,
          seq: event.seq,
          type: event.type,
          occurredAt: new Date(event.time).toISOString(),
          data: event.data,
        })),
        ...(nextCursor === undefined ? {} : { nextCursor }),
      }
    },
  }
}
