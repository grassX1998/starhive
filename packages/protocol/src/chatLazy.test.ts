import { describe, expect, it } from 'vitest'

import { chatEventSchema as legacyV2ChatEventSchema } from './__fixtures__/v113ce0c/index.js'
import {
  BROKER_FEATURES,
  chatStreamEventSchema,
  hasChatLazyV1,
  projectChatFrameToV2,
  projectChatFrameWithoutLazy,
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

  it('projects chat.lazy.v1 events safely for non-lazy v3 and legacy v2 peers', () => {
    const start: ChatStreamEvent = { type: 'reasoning_start', blockId: 'r1' }
    const end: ChatStreamEvent = {
      type: 'reasoning_end',
      blockId: 'r1',
      durationMs: 250,
      textRef: SAMPLE_REF,
    }
    const diff: ChatStreamEvent = {
      type: 'file_diff',
      path: '/repo/a.ts',
      added: 2,
      removed: 1,
      patchRef: SAMPLE_REF,
    }
    const tool: ChatStreamEvent = {
      type: 'tool_call',
      id: 't1',
      name: 'Edit',
      status: 'succeeded',
      summary: '编辑 a.ts',
      kind: 'edit',
      detail: { path: '/repo/a.ts', added: 2, removed: 1 },
      inputRef: SAMPLE_REF,
      outputRef: SAMPLE_REF,
    }

    const startWithoutLazy = projectChatFrameWithoutLazy({
      seq: 1,
      event: start,
      subscriptionId: 'sub-1',
    })
    expect(startWithoutLazy).toEqual({
      seq: 1,
      subscriptionId: 'sub-1',
      event: { type: 'gap', fromSeq: 1, toSeq: 1, reason: 'unsupported_event' },
    })

    const endWithoutLazy = projectChatFrameWithoutLazy({ seq: 2, event: end })
    expect(endWithoutLazy.event).toEqual({ type: 'reasoning_end', blockId: 'r1', durationMs: 250 })
    expect(endWithoutLazy.event).not.toHaveProperty('textRef')

    const diffWithoutLazy = projectChatFrameWithoutLazy({ seq: 3, event: diff })
    expect(diffWithoutLazy.event).toEqual({
      type: 'file_diff',
      path: '/repo/a.ts',
      added: 2,
      removed: 1,
    })
    expect(diffWithoutLazy.event).not.toHaveProperty('patchRef')

    const toolWithoutLazy = projectChatFrameWithoutLazy({ seq: 4, event: tool })
    expect(toolWithoutLazy.event).toEqual({
      type: 'tool_call',
      id: 't1',
      name: 'Edit',
      status: 'succeeded',
      summary: '编辑 a.ts',
      kind: 'edit',
      detail: { path: '/repo/a.ts', added: 2, removed: 1 },
      outputRef: SAMPLE_REF,
    })
    expect(toolWithoutLazy.event).not.toHaveProperty('inputRef')

    for (const [idx, ev] of [start, end, diff, tool].entries()) {
      const v2 = projectChatFrameToV2({ seq: idx + 1, event: ev })
      expect(v2.seq).toBe(idx + 1)
      expect(legacyV2ChatEventSchema.safeParse(v2.event).success).toBe(true)
    }

    // 输入保持不可变。
    expect(end.textRef).toEqual(SAMPLE_REF)
    expect(diff.patchRef).toEqual(SAMPLE_REF)
    expect(tool.inputRef).toEqual(SAMPLE_REF)
  })
})
