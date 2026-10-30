/**
 * Conversation DTO (docs/21 §3, §4.4).
 *
 * A Conversation is the stable platform identity; one conversation owns 1:N
 * native sessions spread across nodes. `sessionRefs` is a field group (not an
 * entity) and keeps the sync cursor separate from the archive watermark.
 *
 * @module @starhive/contracts/conversation
 */
import { z } from 'zod'
import { streamCursorSchema } from './event.js'
import { agentIdSchema, conversationIdSchema, deviceIdSchema } from './ids.js'

/** How the conversation was created (direct UI/session, relay, or agent message). */
export const CONVERSATION_ORIGINS = ['direct', 'relayed', 'agent_message'] as const
export type ConversationOrigin = (typeof CONVERSATION_ORIGINS)[number]

/**
 * Maximum user-visible title length, counted in Unicode code points.
 *
 * Code-point counting keeps an emoji surrogate pair intact: a title may hold
 * 60 emoji even though its UTF-16 length is larger.
 */
export const CONVERSATION_TITLE_MAX_CHARS = 60

/**
 * A user-visible conversation title: trimmed, non-empty and at most
 * {@link CONVERSATION_TITLE_MAX_CHARS} code points. New conversations omit the
 * title entirely (stored as NULL); only an explicit rename or the first-message
 * auto-name writes one.
 */
export const conversationTitleSchema = z
  .string()
  .trim()
  .min(1)
  .refine((value) => Array.from(value).length <= CONVERSATION_TITLE_MAX_CHARS, {
    message: `title must be at most ${CONVERSATION_TITLE_MAX_CHARS} characters`,
  })

/** One native session belonging to a conversation. */
export const sessionRefSchema = z
  .object({
    /** Node (device) that owns the native session. */
    nodeId: deviceIdSchema,
    nativeSessionId: z.string().min(1),
    /** Last durable contiguous sync position; distinct from the archive watermark. */
    syncCursor: streamCursorSchema.optional(),
    /** Archive watermark (docs/21 §4.6), never used as a sync cursor. */
    archivedEventSeq: z.number().int().nonnegative().optional(),
  })
  .strict()
export type SessionRef = z.infer<typeof sessionRefSchema>

export const conversationDtoSchema = z
  .object({
    id: conversationIdSchema,
    title: conversationTitleSchema.optional(),
    /** Caller-owned idempotency key, unique per (agentDefId, deviceId). */
    topicKey: z.string().min(1).optional(),
    origin: z.enum(CONVERSATION_ORIGINS),
    agentDefId: agentIdSchema,
    deviceId: deviceIdSchema,
    /**
     * 1:N native sessions (docs/21 §3). Empty is valid: `open()` creates the
     * Conversation before the first execution attaches a session.
     */
    sessionRefs: z.array(sessionRefSchema).min(0),
    activeSessionIndex: z.number().int().nonnegative().optional(),
    createdAt: z.string().datetime(),
  })
  .strict()
export type ConversationDto = z.infer<typeof conversationDtoSchema>
