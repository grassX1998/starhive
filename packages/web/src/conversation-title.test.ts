import { describe, expect, it } from 'vitest'
import {
  CONVERSATION_TITLE_MAX_CHARS,
  titleFromMessage,
} from './conversation-title'

describe('titleFromMessage', () => {
  it('trims the message', () => {
    expect(titleFromMessage('  第一条消息  ')).toBe('第一条消息')
  })

  it('keeps titles at or below the limit unchanged', () => {
    const title = '任务'.repeat(CONVERSATION_TITLE_MAX_CHARS / 2)
    expect(Array.from(title)).toHaveLength(CONVERSATION_TITLE_MAX_CHARS)
    expect(titleFromMessage(title)).toBe(title)
  })

  it('truncates by code point without splitting an emoji surrogate pair', () => {
    const message = '任务安排'.repeat(10) + '🚀'.repeat(30)
    expect(Array.from(message).length).toBeGreaterThan(CONVERSATION_TITLE_MAX_CHARS)
    const title = titleFromMessage(message)
    expect(Array.from(title)).toHaveLength(CONVERSATION_TITLE_MAX_CHARS)
    expect(title).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
    expect(title).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
    expect(title).toBe(Array.from(message).slice(0, CONVERSATION_TITLE_MAX_CHARS).join(''))
  })
})
