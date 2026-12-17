import { describe, expect, it, vi } from 'vitest'

import type { AdapterEvent } from '../../contracts.js'
import { DshTitleGenerator, normalizeDshTitle } from './title.js'

describe('normalizeDshTitle', () => {
  it.each([
    ['# 修复 dsh 标题生成', '修复 dsh 标题生成'],
    ['标题：「排查任务会话」\n第二行忽略', '排查任务会话'],
    ['  "Fix copy task id button."  ', 'Fix copy task id button'],
    ['   \n  ', undefined],
    [123, undefined],
  ])('normalizes %j -> %j', (raw, expected) => {
    expect(normalizeDshTitle(raw)).toBe(expected)
  })
})

describe('DshTitleGenerator', () => {
  it('generates title in an isolated zero-tool session, intercepts updates, and closes temp session', async () => {
    const events: AdapterEvent[] = []
    const calls: Array<{ method: string; params: unknown }> = []
    let generator!: DshTitleGenerator

    generator = new DshTitleGenerator({
      getMainSessionId: () => 'main-sess',
      getCwd: () => '/tmp/demo',
      isActive: () => true,
      fallbackDelayMs: 0,
      generateTimeoutMs: 2_000,
      emitEvent: e => events.push(e),
      request: async (method, params) => {
        calls.push({ method, params })
        if (method === 'session/new') return { sessionId: 'temp-title-sess' }
        if (method === 'session/prompt') {
          expect(
            generator.handleSessionUpdate('temp-title-sess', {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: 'internal thought' },
            }),
          ).toBe(true)
          expect(
            generator.handleSessionUpdate('temp-title-sess', {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '# 修复 dsh 标题' },
            }),
          ).toBe(true)
          expect(
            generator.handleSessionUpdate('main-sess', {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'main text' },
            }),
          ).toBe(false)
          return { stopReason: 'end_turn' }
        }
        if (method === 'session/close') return {}
        throw new Error(`unexpected ${method}`)
      },
    })

    generator.scheduleFallbackIfNeeded('请帮我修复 dsh 标题', '已完成排查')
    await vi.waitFor(() => {
      expect(events).toEqual([{ type: 'title', title: '修复 dsh 标题' }])
    })
    await vi.waitFor(() => {
      expect(calls.map(c => c.method)).toEqual(['session/new', 'session/prompt', 'session/close'])
    })
    expect(calls[0]?.params).toEqual({ cwd: '/tmp/demo', mcpServers: [] })
    expect(calls[2]?.params).toEqual({ sessionId: 'temp-title-sess' })
  })

  it('skips fallback LLM call when pre-named or native title already received', async () => {
    const request = vi.fn(async () => ({}))
    const events: AdapterEvent[] = []
    const generator = new DshTitleGenerator({
      getMainSessionId: () => 'main-sess',
      getCwd: () => '/tmp/demo',
      isActive: () => true,
      fallbackDelayMs: 0,
      emitEvent: e => events.push(e),
      request,
    })

    generator.markPreNamed('Bot 预命名任务')
    generator.scheduleFallbackIfNeeded('prompt', 'reply')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(request).not.toHaveBeenCalled()
    expect(events).toEqual([])
  })

  it('degrades silently on prompt failure and still closes temp session', async () => {
    const events: AdapterEvent[] = []
    const closed: unknown[] = []
    const generator = new DshTitleGenerator({
      getMainSessionId: () => 'main-sess',
      getCwd: () => '/tmp/demo',
      isActive: () => true,
      fallbackDelayMs: 0,
      generateTimeoutMs: 1_000,
      emitEvent: e => events.push(e),
      request: async (method, params) => {
        if (method === 'session/new') return { sessionId: 'temp-err-sess' }
        if (method === 'session/prompt') throw new Error('timeout')
        if (method === 'session/close') {
          closed.push(params)
          return {}
        }
        return {}
      },
    })

    generator.scheduleFallbackIfNeeded('prompt', 'reply')
    await vi.waitFor(() => {
      expect(closed).toEqual([{ sessionId: 'temp-err-sess' }])
    })
    expect(events).toEqual([])
  })
})
