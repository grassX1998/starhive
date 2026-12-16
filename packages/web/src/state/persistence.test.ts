import { beforeEach, describe, expect, it } from 'vitest'

import {
  readChatDraft,
  readSchemePref,
  resolveScheme,
  writeChatDraft,
  writeSchemePref,
} from './persistence'

beforeEach(() => {
  window.sessionStorage.clear()
  window.localStorage.clear()
})

describe('外观偏好', () => {
  it('默认浅色', () => {
    expect(readSchemePref()).toBe('light')
  })

  it('写入后可读回，非法值回落到浅色', () => {
    writeSchemePref('dark')
    expect(readSchemePref()).toBe('dark')
    expect(window.localStorage.getItem('starhive.appearance')).toBe('dark')

    window.localStorage.setItem('starhive.appearance', 'neon')
    expect(readSchemePref()).toBe('light')
  })

  it('跟随系统按 prefers-color-scheme 解析', () => {
    expect(resolveScheme('system', true)).toBe('dark')
    expect(resolveScheme('system', false)).toBe('light')
    expect(resolveScheme('light', true)).toBe('light')
    expect(resolveScheme('dark', false)).toBe('dark')
  })
})

describe('对话草稿持久化', () => {
  it('按对话键存取草稿，清空时删除条目，超出上限淘汰最久未用项', () => {
    expect(readChatDraft('d-1:c-1')).toBe('')
    writeChatDraft('d-1:c-1', '继续修 bug')
    writeChatDraft('d-1:c-2', '另一条草稿')
    expect(readChatDraft('d-1:c-1')).toBe('继续修 bug')
    expect(readChatDraft('d-1:c-2')).toBe('另一条草稿')

    writeChatDraft('d-1:c-1', '')
    expect(readChatDraft('d-1:c-1')).toBe('')
    expect(window.localStorage.getItem('starhive.chat.drafts')).not.toContain('d-1:c-1')

    for (let i = 0; i < 60; i += 1) {
      writeChatDraft(`d-1:chat-${i}`, `draft-${i}`)
    }
    expect(readChatDraft('d-1:chat-0')).toBe('')
    expect(readChatDraft('d-1:chat-59')).toBe('draft-59')
  })
})
