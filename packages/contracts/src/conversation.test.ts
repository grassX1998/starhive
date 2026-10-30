import { describe, expect, it } from 'vitest'
import {
  newAgentId,
  newConversationId,
  newDeviceId,
  newTaskId,
} from './ids.js'
import {
  CONVERSATION_ORIGINS,
  CONVERSATION_TITLE_MAX_CHARS,
  conversationDtoSchema,
  conversationTitleSchema,
  sessionRefSchema,
} from './conversation.js'

function makeConversation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: newConversationId(),
    origin: 'direct',
    agentDefId: newAgentId(),
    deviceId: newDeviceId(),
    sessionRefs: [
      {
        nodeId: newDeviceId(),
        nativeSessionId: 'native-session-1',
        syncCursor: 'cursor:1',
        archivedEventSeq: 3,
      },
    ],
    activeSessionIndex: 0,
    createdAt: '2026-10-29T00:00:00.000Z',
    ...overrides,
  }
}

describe('conversation title', () => {
  it('trims surrounding whitespace', () => {
    expect(conversationTitleSchema.parse('  项目 复盘  ')).toBe('项目 复盘')
  })

  it('rejects empty and whitespace-only titles', () => {
    expect(conversationTitleSchema.safeParse('').success).toBe(false)
    expect(conversationTitleSchema.safeParse('   ').success).toBe(false)
  })

  it('accepts exactly the maximum and rejects one more code point', () => {
    expect(
      conversationTitleSchema.safeParse('a'.repeat(CONVERSATION_TITLE_MAX_CHARS)).success,
    ).toBe(true)
    expect(
      conversationTitleSchema.safeParse('a'.repeat(CONVERSATION_TITLE_MAX_CHARS + 1)).success,
    ).toBe(false)
  })

  it('counts code points, not UTF-16 units, so an emoji pair stays whole', () => {
    const emoji = '🚀'.repeat(CONVERSATION_TITLE_MAX_CHARS)
    expect(conversationTitleSchema.safeParse(emoji).success).toBe(true)
    expect(emoji.length).toBeGreaterThan(CONVERSATION_TITLE_MAX_CHARS)
  })
})

describe('Conversation DTO', () => {
  it('accepts a valid conversation with a full session ref', () => {
    expect(conversationDtoSchema.safeParse(makeConversation()).success).toBe(true)
  })

  it('accepts every origin', () => {
    for (const origin of CONVERSATION_ORIGINS) {
      expect(conversationDtoSchema.safeParse(makeConversation({ origin })).success).toBe(true)
    }
  })

  it('optional title and session-ref fields may be absent', () => {
    const conversation = makeConversation({
      title: undefined,
      activeSessionIndex: undefined,
      sessionRefs: [{ nodeId: newDeviceId(), nativeSessionId: 'native-1' }],
    })
    expect(conversationDtoSchema.safeParse(conversation).success).toBe(true)
    expect(
      sessionRefSchema.safeParse({ nodeId: newDeviceId(), nativeSessionId: 'native-1' }).success,
    ).toBe(true)
  })

  it('keeps topicKey optional but validates it when present', () => {
    expect(conversationDtoSchema.safeParse(makeConversation()).success).toBe(true)
    expect(
      conversationDtoSchema.safeParse(makeConversation({ topicKey: 'web-conv:new:abc' })).success,
    ).toBe(true)
    expect(conversationDtoSchema.safeParse(makeConversation({ topicKey: '' })).success).toBe(
      false,
    )
  })

  it('validates the title through the shared title schema', () => {
    expect(conversationDtoSchema.safeParse(makeConversation({ title: '  标题  ' })).success).toBe(
      true,
    )
    expect(
      conversationDtoSchema.safeParse(makeConversation({ title: 'x'.repeat(61) })).success,
    ).toBe(false)
  })

  it('accepts an empty sessionRefs array before the first execution attaches a session', () => {
    expect(conversationDtoSchema.safeParse(makeConversation({ sessionRefs: [] })).success).toBe(
      true,
    )
  })

  it('still accepts one or more session refs and validates each element', () => {
    expect(conversationDtoSchema.safeParse(makeConversation()).success).toBe(true)
    expect(
      conversationDtoSchema.safeParse(
        makeConversation({
          sessionRefs: [
            { nodeId: newDeviceId(), nativeSessionId: 'native-1' },
            { nodeId: newDeviceId(), nativeSessionId: 'native-2' },
          ],
        }),
      ).success,
    ).toBe(true)
    expect(
      conversationDtoSchema.safeParse(
        makeConversation({ sessionRefs: [{ nodeId: newDeviceId(), nativeSessionId: '' }] }),
      ).success,
    ).toBe(false)
  })

  it('rejects unknown origins', () => {
    expect(
      conversationDtoSchema.safeParse(makeConversation({ origin: 'imported' })).success,
    ).toBe(false)
  })

  it('requires correctly prefixed ids', () => {
    expect(
      conversationDtoSchema.safeParse(makeConversation({ id: newTaskId() })).success,
    ).toBe(false)
    expect(
      conversationDtoSchema.safeParse(makeConversation({ agentDefId: newDeviceId() })).success,
    ).toBe(false)
    expect(
      conversationDtoSchema.safeParse(makeConversation({ deviceId: newAgentId() })).success,
    ).toBe(false)
    expect(
      conversationDtoSchema.safeParse(
        makeConversation({ sessionRefs: [{ nodeId: newAgentId(), nativeSessionId: 'n1' }] }),
      ).success,
    ).toBe(false)
  })

  it('rejects unknown keys at top level and in session refs (strict)', () => {
    expect(conversationDtoSchema.safeParse(makeConversation({ extra: true })).success).toBe(false)
    expect(
      conversationDtoSchema.safeParse(
        makeConversation({
          sessionRefs: [{ nodeId: newDeviceId(), nativeSessionId: 'n1', archived: true }],
        }),
      ).success,
    ).toBe(false)
  })

  it('validates session ref scalars', () => {
    expect(
      sessionRefSchema.safeParse({ nodeId: newDeviceId(), nativeSessionId: '' }).success,
    ).toBe(false)
    expect(
      sessionRefSchema.safeParse({
        nodeId: newDeviceId(),
        nativeSessionId: 'n1',
        syncCursor: '',
      }).success,
    ).toBe(false)
    expect(
      sessionRefSchema.safeParse({
        nodeId: newDeviceId(),
        nativeSessionId: 'n1',
        archivedEventSeq: -1,
      }).success,
    ).toBe(false)
  })

  it('activeSessionIndex is a non-negative integer when present', () => {
    expect(
      conversationDtoSchema.safeParse(makeConversation({ activeSessionIndex: -1 })).success,
    ).toBe(false)
    expect(
      conversationDtoSchema.safeParse(makeConversation({ activeSessionIndex: 1.5 })).success,
    ).toBe(false)
  })

  it('requires an ISO createdAt', () => {
    expect(
      conversationDtoSchema.safeParse(makeConversation({ createdAt: 'yesterday' })).success,
    ).toBe(false)
  })
})
