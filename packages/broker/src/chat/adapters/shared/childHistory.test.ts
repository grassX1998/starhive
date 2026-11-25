import { MAX_CHAT_TEXT_CHARS, chatChildHistoryResponseSchema } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  normalizeChildHistoryTimestamp,
  paginateChildHistoryMessages,
  sanitizeChildHistoryMessage,
} from './childHistory.js'

describe('childHistory helpers', () => {
  it('normalizes timestamps and sanitizes oversized id/text to satisfy protocol schema', () => {
    const fallback = '2026-11-25T00:00:00.000Z'
    expect(normalizeChildHistoryTimestamp(1_795_343_238_147, fallback)).toBe(
      new Date(1_795_343_238_147).toISOString(),
    )
    expect(normalizeChildHistoryTimestamp('not-a-date', fallback)).toBe(fallback)
    expect(normalizeChildHistoryTimestamp('2026-11-25 12:00:00Z', fallback)).toBe(
      '2026-11-25T12:00:00.000Z',
    )

    const sanitized = sanitizeChildHistoryMessage(
      {
        id: 'x'.repeat(200),
        role: 'assistant',
        text: 'a'.repeat(MAX_CHAT_TEXT_CHARS + 500),
        at: 'invalid-timestamp',
      },
      3,
      fallback,
    )
    expect(sanitized.id?.length).toBe(128)
    expect(sanitized.text.length).toBe(MAX_CHAT_TEXT_CHARS)
    expect(sanitized.at).toBe(fallback)
    expect(chatChildHistoryResponseSchema.safeParse({ messages: [sanitized] }).success).toBe(true)
  })

  it('paginates by both pageSize and UTF-8 byte budget while always making forward progress', () => {
    const fallback = '2026-11-25T00:00:00.000Z'
    const bigMessages = Array.from({ length: 6 }, (_, index) =>
      sanitizeChildHistoryMessage(
        {
          id: `m-${index}`,
          role: index % 2 === 0 ? 'user' : 'assistant',
          text: 'z'.repeat(180_000),
          at: fallback,
        },
        index,
        fallback,
      ),
    )

    const collected: string[] = []
    let cursor: string | undefined
    let pages = 0
    while (pages < 10) {
      const page = paginateChildHistoryMessages(bigMessages, cursor, {
        pageSize: 50,
        maxBytes: 400_000,
      })
      pages += 1
      expect(page.messages.length).toBeGreaterThan(0)
      expect(page.messages.length).toBeLessThanOrEqual(2)
      expect(chatChildHistoryResponseSchema.safeParse(page).success).toBe(true)
      collected.push(...page.messages.map(m => m.id ?? ''))
      cursor = page.nextCursor
      if (cursor === undefined) break
    }
    expect(pages).toBe(3)
    expect(collected).toEqual(['m-0', 'm-1', 'm-2', 'm-3', 'm-4', 'm-5'])
  })
})
