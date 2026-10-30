/**
 * Conversation title projection shared by the web views.
 *
 * Titles are capped by Unicode code point (`Array.from`), so a slice never
 * splits an emoji surrogate pair. The control-side
 * `conversationTitleSchema` enforces the same limit.
 *
 * @module @starhive/web/conversation-title
 */

/** Mirrors `@starhive/contracts` `CONVERSATION_TITLE_MAX_CHARS`. */
export const CONVERSATION_TITLE_MAX_CHARS = 60

/** Trim a first message into a title without cutting a surrogate pair. */
export function titleFromMessage(message: string): string {
  const trimmed = message.trim()
  const characters = Array.from(trimmed)
  if (characters.length <= CONVERSATION_TITLE_MAX_CHARS) return trimmed
  return characters.slice(0, CONVERSATION_TITLE_MAX_CHARS).join('').trimEnd()
}
