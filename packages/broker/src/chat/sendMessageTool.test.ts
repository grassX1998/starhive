import { describe, expect, it } from 'vitest'

import { toolPresentation as agyToolPresentation } from './adapters/agy/protocol.js'
import { describeTool as claudeDescribeTool, summarizeToolCall as claudeSummarizeToolCall } from './adapters/claude/protocol.js'
import { summariseTool as opencodeSummariseTool, toolPresentation as opencodeToolPresentation } from './adapters/opencode/protocol.js'
import { CHAT_TOOL_MESSAGE_INLINE_BYTES, shouldInlineToolInput } from './storage/lazy-compact.js'

describe('sendmessage 工具协议适配与内联策略', () => {
  it('AGY / Claude / OpenCode 适配器统一标注 kind=message 并生成可读摘要', () => {
    const agy = agyToolPresentation(
      {
        name: 'send_message',
        kind: 'other',
        title: '',
        rawInput: { Recipient: 'worker-1', Message: '请复核变更\n第二行详情' },
        path: undefined,
        startedAt: 0,
        reported: undefined,
      },
      undefined,
      undefined,
    )
    expect(agy).toEqual({
      kind: 'message',
      summary: '发送消息给 worker-1：请复核变更',
    })

    expect(claudeDescribeTool('SendMessage', { to: 'researcher', message: 'hello' })).toEqual({
      kind: 'message',
    })
    expect(
      claudeSummarizeToolCall('SendMessage', {
        to: 'researcher',
        summary: '同步结论',
        message: '正文',
      }),
    ).toBe('发送消息给 researcher：同步结论')
    expect(
      claudeDescribeTool('mcp__starhive-tasks__send_to_subtask', {
        chatId: 'abc123def456',
        instruction: '补齐单测',
      }),
    ).toEqual({ kind: 'message' })

    expect(opencodeToolPresentation('task_message', { sessionID: 'ses_1', message: '继续排查' })).toEqual({
      kind: 'message',
    })
    expect(
      opencodeSummariseTool('task_message', { sessionID: 'ses_1', message: '继续排查' }),
    ).toBe('向子代理 ses_1 发送消息：继续排查')
  })

  it('sendmessage 工具入参在 4 KiB 内联保留，超过上限则转 blob', () => {
    const medium = JSON.stringify({ Recipient: 'worker-1', Message: 'x'.repeat(2048) })
    const huge = JSON.stringify({ Recipient: 'worker-1', Message: 'x'.repeat(CHAT_TOOL_MESSAGE_INLINE_BYTES + 256) })

    expect(shouldInlineToolInput('send_message', undefined, medium)).toBe(true)
    expect(shouldInlineToolInput('SendMessage', 'message', medium)).toBe(true)
    expect(shouldInlineToolInput('mcp__starhive-tasks__send_to_subtask', undefined, medium)).toBe(true)
    expect(shouldInlineToolInput('mcp__starhive-tasks__create_subtask', undefined, medium)).toBe(true)
    expect(shouldInlineToolInput('delegate_to_project_host', undefined, medium)).toBe(true)
    expect(shouldInlineToolInput('create_task', undefined, medium)).toBe(true)
    expect(shouldInlineToolInput('invoke_subagent', 'task', medium)).toBe(true)
    expect(shouldInlineToolInput('send_message', 'message', huge)).toBe(false)
    expect(shouldInlineToolInput('mcp__starhive-tasks__create_subtask', undefined, huge)).toBe(false)
  })
})
