import { describe, expect, it } from 'vitest'

import {
  BROKER_FEATURES,
  chatStreamEventSchema,
  hasChatLazyV1,
  type ChatBlobRef,
  type ChatStreamEvent,
} from './index.js'

const SAMPLE_REF: ChatBlobRef = {
  blobId: 'blob-1',
  bytes: 128,
  sha256: 'a'.repeat(64),
  mime: 'text/plain; charset=utf-8',
}

describe('chat.lazy.v1 protocol & projections', () => {
  it('declares chat.lazy.v1 and gates it on chat.v3', () => {
    expect(BROKER_FEATURES).toContain('chat.lazy.v1')
    expect(hasChatLazyV1(['chat.lazy.v1'])).toBe(false)
    expect(hasChatLazyV1(['chat.v3', 'chat.lazy.v1'])).toBe(true)
  })

  it('validates lazy events strictly and rejects unknown keys', () => {
    const valid: ChatStreamEvent[] = [
      { type: 'reasoning_start', blockId: 'r1' },
      { type: 'reasoning_end', blockId: 'r1', durationMs: 420, textRef: SAMPLE_REF },
      { type: 'file_diff', path: '/repo/a.ts', added: 3, removed: 1, patchRef: SAMPLE_REF },
      {
        type: 'tool_call',
        id: 't1',
        name: 'Edit',
        status: 'succeeded',
        summary: '编辑 a.ts',
        kind: 'edit',
        detail: { path: '/repo/a.ts', added: 3, removed: 1 },
        inputRef: SAMPLE_REF,
        outputRef: SAMPLE_REF,
      },
    ]
    for (const event of valid) {
      expect(chatStreamEventSchema.safeParse(event).success).toBe(true)
    }
    expect(
      chatStreamEventSchema.safeParse({ type: 'reasoning_start', blockId: 'r1', extra: 1 }).success,
    ).toBe(false)
    expect(
      chatStreamEventSchema.safeParse({
        type: 'reasoning_end',
        blockId: 'r1',
        durationMs: 1,
        textRef: { ...SAMPLE_REF, extra: true },
      }).success,
    ).toBe(false)
  })
})
