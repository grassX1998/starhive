import { describe, expect, it } from 'vitest'

import {
  DEFAULT_TASK_DETAIL_SLICE_MAX_CHARS,
  DEFAULT_TASK_DETAIL_TEXT_MAX_CHARS,
  MAX_TASK_DETAIL_TEXT_SLICE_CHARS,
  extractLatestAssistantText,
  formatHeadTailText,
  formatTaskDetailAssistantText,
  projectTaskDetailSlicePayload,
} from './textSlice.js'

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

describe('textSlice helpers', () => {
  it('returns text verbatim when length <= 6,000 and applies head-tail with offset hint when > 6,000', () => {
    const exact = 'A'.repeat(DEFAULT_TASK_DETAIL_TEXT_MAX_CHARS)
    const fullRes = formatTaskDetailAssistantText(exact)
    expect(fullRes.text).toBe(exact)
    expect(fullRes.meta).toEqual({
      totalChars: DEFAULT_TASK_DETAIL_TEXT_MAX_CHARS,
      returnedChars: DEFAULT_TASK_DETAIL_TEXT_MAX_CHARS,
      truncated: false,
      mode: 'full',
    })

    const longText = `HEAD_MARKER_${'X'.repeat(8_000)}_TAIL_MARKER`
    const htRes = formatTaskDetailAssistantText(longText)
    expect(htRes.meta.truncated).toBe(true)
    expect(htRes.meta.mode).toBe('head_tail')
    expect(htRes.meta.totalChars).toBe(longText.length)
    expect(htRes.text.length).toBeLessThanOrEqual(DEFAULT_TASK_DETAIL_TEXT_MAX_CHARS)
    expect(htRes.text.startsWith('HEAD_MARKER_')).toBe(true)
    expect(htRes.text.endsWith('_TAIL_MARKER')).toBe(true)
    expect(htRes.text).toContain(`中间省略 ${htRes.meta.omittedChars} 字`)
    expect(htRes.text).toContain(`textOffset=${htRes.meta.nextOffset}`)
    expect(htRes.text).toContain('并行分页拉取')
  })

  it('never splits UTF-16 surrogate pairs in head-tail or slice mode', () => {
    const emojiHeavy = '🚀'.repeat(4_500)
    const ht = formatTaskDetailAssistantText(emojiHeavy)
    expect(ht.meta.truncated).toBe(true)
    expect(hasLoneSurrogate(ht.text)).toBe(false)

    // Odd textMaxChars forces boundary onto middle of a surrogate pair
    const slice = formatTaskDetailAssistantText(emojiHeavy, { textOffset: 0, textMaxChars: 101 })
    expect(hasLoneSurrogate(slice.text)).toBe(false)
    expect(slice.text.length).toBe(100)
    expect(slice.meta.nextOffset).toBe(100)
  })

  it('supports exact pagination slicing, clamps textMaxChars to 11,000, reconstructs full text, and handles offset >= totalChars', () => {
    const full = Array.from({ length: 200 }, (_, i) => `[段${i}]🚀${'a'.repeat(110)}`).join('\n')
    expect(full.length).toBeGreaterThan(20_000)

    // Clamp > 11,000
    expect(MAX_TASK_DETAIL_TEXT_SLICE_CHARS).toBe(11_000)
    const clamped = formatTaskDetailAssistantText(full, { textOffset: 0, textMaxChars: 50_000 })
    expect(clamped.text.length).toBeLessThanOrEqual(MAX_TASK_DETAIL_TEXT_SLICE_CHARS)
    expect(clamped.text.length).toBeGreaterThan(9_000)
    expect(clamped.meta.truncated).toBe(true)
    expect(clamped.meta.mode).toBe('slice')

    // Continuous paging reconstructs exact original string without loss
    let rebuilt = ''
    let offset = 0
    let pages = 0
    while (true) {
      const page = formatTaskDetailAssistantText(full, { textOffset: offset, textMaxChars: 4_001 })
      expect(hasLoneSurrogate(page.text)).toBe(false)
      rebuilt += page.text
      pages += 1
      if (!page.meta.truncated) {
        expect(page.meta.nextOffset).toBeUndefined()
        break
      }
      expect(page.meta.nextOffset).toBeGreaterThan(offset)
      offset = page.meta.nextOffset!
    }
    expect(pages).toBeGreaterThan(4)
    expect(rebuilt).toBe(full)

    // Offset >= totalChars returns empty string & truncated=false
    const pastEnd = formatTaskDetailAssistantText(full, { textOffset: full.length, textMaxChars: 500 })
    expect(pastEnd.text).toBe('')
    expect(pastEnd.meta.truncated).toBe(false)
    expect(pastEnd.meta.returnedChars).toBe(0)
    expect(pastEnd.meta.nextOffset).toBeUndefined()
  })

  it('falls back to previous non-empty assistant message and prefers running draftText', () => {
    expect(
      extractLatestAssistantText({
        turnState: 'idle',
        draftText: 'stale draft',
        messages: [
          { role: 'assistant', text: '真实有效结论' },
          { role: 'assistant', text: '   \n\t  ' },
        ],
      }),
    ).toBe('真实有效结论')

    expect(
      extractLatestAssistantText({
        turnState: 'running',
        draftText: '正在流式输出的草稿内容',
        messages: [{ role: 'assistant', text: '上一轮旧回复' }],
      }),
    ).toBe('正在流式输出的草稿内容')

    expect(
      extractLatestAssistantText({
        turnState: 'running',
        draftText: '   ',
        messages: [{ role: 'assistant', text: '上一轮旧回复' }],
      }),
    ).toBe('上一轮旧回复')
  })

  it('preserves head and tail for subtask 8,000-char limit', () => {
    const longSubtask = `SUBTASK_HEAD_${'M'.repeat(10_000)}_SUBTASK_TAIL`
    const res = formatHeadTailText(longSubtask, 8_000)
    expect(res.truncated).toBe(true)
    expect(res.text.length).toBeLessThanOrEqual(8_000)
    expect(res.text.startsWith('SUBTASK_HEAD_')).toBe(true)
    expect(res.text.endsWith('_SUBTASK_TAIL')).toBe(true)
  })

  it('uses 10,000-char default stride in slice mode and emits remainingChars + nextParallelOffsets (max 4)', () => {
    const huge = 'Z'.repeat(45_000)
    const first = formatTaskDetailAssistantText(huge, { textOffset: 0 })
    expect(first.meta.mode).toBe('slice')
    expect(first.meta.returnedChars).toBe(DEFAULT_TASK_DETAIL_SLICE_MAX_CHARS)
    expect(first.meta.nextOffset).toBe(10_000)
    expect(first.meta.remainingChars).toBe(35_000)
    expect(first.meta.nextParallelOffsets).toEqual([10_000, 20_000, 30_000, 40_000])

    const nearEnd = formatTaskDetailAssistantText(huge, { textOffset: 25_000 })
    expect(nearEnd.meta.remainingChars).toBe(10_000)
    expect(nearEnd.meta.nextParallelOffsets).toEqual([35_000])

    const finalPage = formatTaskDetailAssistantText(huge, { textOffset: 40_000 })
    expect(finalPage.meta.truncated).toBe(false)
    expect(finalPage.meta.remainingChars).toBeUndefined()
    expect(finalPage.meta.nextParallelOffsets).toBeUndefined()
  })

  it('projects lightweight continuation payload only when textOffset > 0 with meta before text', () => {
    const raw = {
      chatId: 'c1',
      title: 'T',
      turnState: 'idle',
      plan: { steps: [] },
      changedFiles: ['a.ts'],
      lastAssistantText: 'body',
      lastAssistantTextMeta: { totalChars: 100, returnedChars: 4, truncated: true, mode: 'slice' },
    }
    expect(projectTaskDetailSlicePayload(raw)).toBe(raw)
    expect(projectTaskDetailSlicePayload(raw, { textOffset: 0 })).toBe(raw)
    const light = projectTaskDetailSlicePayload(raw, { textOffset: 50 })
    expect(Object.keys(light)).toEqual([
      'chatId',
      'title',
      'turnState',
      'lastAssistantTextMeta',
      'lastAssistantText',
    ])
    expect(light.plan).toBeUndefined()
    expect(light.changedFiles).toBeUndefined()
  })
})
