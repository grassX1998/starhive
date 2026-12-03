import type { ChatCatalogFeature } from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { CHAT_UI, SEND_MESSAGE_UI } from '../../copy'
import type { ChatItem, ChatToolItem } from '../../state/chatStore'
import { MessageList, computeVisualBlockStarts } from './MessageList'
import { SendMessageCard } from './SendMessageCard'
import {
  formatSendMessageRecipient,
  isSendMessageToolName,
  parseSendMessageInput,
} from './sendMessageTool'
import type { BlobLoader } from './ToolBlobOutput'
import { ToolCard } from './ToolCard'
import { inferToolKind } from './toolKind'

function tool(overrides: Partial<ChatToolItem> = {}): ChatToolItem {
  return {
    kind: 'tool',
    id: 'tool-1',
    toolId: 'toolu_1',
    name: 'Read',
    toolKind: 'read',
    status: 'succeeded',
    summary: '读取 a.ts',
    ...overrides,
  }
}

const FEATURES_V3 = new Set<ChatCatalogFeature>(['reasoningEnd', 'subagents', 'toolOutput', 'childHistory'])

describe('sendmessage 工具识别与入参解析', () => {
  it('准确识别各引擎与 MCP 的 sendmessage 类工具，不误判普通工具', () => {
    for (const name of [
      'send_message',
      'SendMessage',
      'task_message',
      'taskmessage',
      'send_to_subtask',
      'mcp__starhive-tasks__send_to_subtask',
      'mcp_starhive-tasks_send_to_subtask',
      'starhive-tasks:send_to_subtask',
      'mcp__swarm__send_message',
      'collab/sendInput',
      'collab/send_message',
    ]) {
      expect(isSendMessageToolName(name)).toBe(true)
      expect(inferToolKind(name)).toBe('message')
    }

    for (const name of [
      'Read',
      'Bash',
      'Edit',
      'Agent',
      'manage_subagents',
      'mcp__github__search_issues',
      'create_subtask',
    ]) {
      expect(isSendMessageToolName(name)).toBe(false)
      expect(inferToolKind(name)).not.toBe('message')
    }
  })

  it('兼容解析 AGY / Claude / OpenCode / send_to_subtask 的入参结构', () => {
    expect(
      parseSendMessageInput(
        JSON.stringify({ Recipient: '23e8eb66-6ddd-4672-b3a4-7529946b226d', Message: '请检查测试日志' }),
      ),
    ).toEqual({
      recipient: '23e8eb66-6ddd-4672-b3a4-7529946b226d',
      body: '请检查测试日志',
    })

    expect(
      parseSendMessageInput(
        JSON.stringify({ to: 'worker-ui', summary: '补充测试', message: '把暗色模式截图也补一下' }),
      ),
    ).toEqual({
      recipient: 'worker-ui',
      summary: '补充测试',
      body: '把暗色模式截图也补一下',
    })

    expect(
      parseSendMessageInput(
        JSON.stringify({
          chatId: 'cfylvpp0el3e',
          delivery: 'steer',
          instruction: '接口字段改为 camelCase',
        }),
      ),
    ).toEqual({
      recipient: 'cfylvpp0el3e',
      delivery: 'steer',
      body: '接口字段改为 camelCase',
    })

    expect(
      parseSendMessageInput(
        JSON.stringify({
          to: 'researcher',
          message: { type: 'shutdown_request', reason: '调研已完成' },
        }),
      ),
    ).toEqual({
      recipient: 'researcher',
      messageType: 'shutdown_request',
      body: '调研已完成',
    })

    expect(formatSendMessageRecipient('23e8eb66-6ddd-4672-b3a4-7529946b226d')).toBe('23e8eb66…')
    expect(formatSendMessageRecipient('*')).toBe('全部成员')
  })
})

describe('sendmessage 独立渲染与工作段隔离', () => {
  it('sendmessage 工具绝不与前后普通工具混入同一个 ToolGroup，并严格保持时间顺序', () => {
    const items: ChatItem[] = [
      tool({ id: 'r1', toolId: 'r1', name: 'Read', toolKind: 'read', input: '{"file_path":"a.ts"}' }),
      tool({ id: 'r2', toolId: 'r2', name: 'Read', toolKind: 'read', input: '{"file_path":"b.ts"}' }),
      tool({
        id: 'm1',
        toolId: 'm1',
        name: 'send_message',
        toolKind: 'other',
        summary: '调用工具 send_message',
        input: JSON.stringify({ Recipient: 'worker-api', Message: '请先合入 schema 改动' }),
        output: 'Message sent.',
      }),
      tool({ id: 'r3', toolId: 'r3', name: 'Read', toolKind: 'read', input: '{"file_path":"c.ts"}' }),
      tool({ id: 'e1', toolId: 'e1', name: 'Edit', toolKind: 'edit', input: '{"file_path":"d.ts"}' }),
    ]

    // 3 个独立视觉块：[r1, r2] 聚合组、m1 独立消息卡、[r3, e1] 聚合组
    expect(computeVisualBlockStarts(items, true, true, true)).toEqual([0, 2, 3])

    const { container } = render(<MessageList items={items} v3 features={FEATURES_V3} />)
    const log = container.querySelector('.cmessages')
    expect(log?.children).toHaveLength(3)
    expect(log?.children[0]?.classList.contains('ctool-group')).toBe(true)
    expect(log?.children[1]?.classList.contains('cmsg-tool')).toBe(true)
    expect(log?.children[2]?.classList.contains('ctool-group')).toBe(true)

    expect(screen.getByText(CHAT_UI.toolGroupSummary(2, 0))).toBeInTheDocument()
    expect(screen.getByText(CHAT_UI.toolGroupSummary(1, 0, 0, 0, 1))).toBeInTheDocument()
    expect(screen.getByText('worker-api')).toBeInTheDocument()
    expect(screen.getByText('请先合入 schema 改动')).toBeInTheDocument()
    expect(screen.queryByText(CHAT_UI.toolUnknown)).not.toBeInTheDocument()
  })

  it('子代理卡片展开后，内部的 send_message 同样独立渲染而不混入嵌套 ToolGroup', () => {
    const items: ChatItem[] = [
      tool({
        id: 'p1',
        toolId: 'p1',
        name: 'invoke_subagent',
        toolKind: 'task',
        summary: 'coordinator：统筹多端联调',
        detail: { description: '统筹多端联调', subagentType: 'coordinator' },
      }),
      tool({ id: 'c1', toolId: 'c1', parentId: 'p1', name: 'Read', toolKind: 'read', input: '{"file_path":"a.ts"}' }),
      tool({ id: 'c2', toolId: 'c2', parentId: 'p1', name: 'Read', toolKind: 'read', input: '{"file_path":"b.ts"}' }),
      tool({
        id: 'c3',
        toolId: 'c3',
        parentId: 'p1',
        name: 'SendMessage',
        toolKind: 'message',
        summary: '发送消息给 verifier',
        input: JSON.stringify({ to: 'verifier', summary: '开始验证', message: '请跑一轮回归测试' }),
      }),
    ]

    const { container } = render(<MessageList items={items} v3 features={FEATURES_V3} />)
    fireEvent.click(screen.getByRole('button', { name: /coordinator：统筹多端联调/ }))
    const childrenBox = container.querySelector('.ctool-children')
    expect(childrenBox?.querySelectorAll('.ctool-group')).toHaveLength(1)
    expect(childrenBox?.querySelectorAll('.cmsg-tool')).toHaveLength(1)
    expect(screen.getByText('verifier')).toBeInTheDocument()
    expect(screen.getByText('请跑一轮回归测试')).toBeInTheDocument()
  })

  it('支持长消息展开/收起、回执切换、失败默认展开以及 send_to_subtask 投递方式展示', () => {
    const longBody = Array.from({ length: 12 }, (_, idx) => `第 ${idx + 1} 行：请核对接口字段与测试覆盖率`).join('\n')
    const { container, rerender } = render(
      <SendMessageCard
        item={tool({
          id: 'm-subtask',
          toolId: 'm-subtask',
          name: 'mcp__starhive-tasks__send_to_subtask',
          toolKind: 'message',
          summary: '发送消息给 cfylvpp0el3e',
          input: JSON.stringify({
            chatId: 'cfylvpp0el3e',
            delivery: 'steer',
            instruction: longBody,
          }),
          output: '{"delivered":true}',
        })}
        v3
        durationMs={1400}
      />,
    )

    expect(screen.getByText(SEND_MESSAGE_UI.badgeSubtask)).toBeInTheDocument()
    expect(screen.getByText(SEND_MESSAGE_UI.deliverySteer)).toBeInTheDocument()
    expect(screen.getByText(`${SEND_MESSAGE_UI.statusSent} · 1 秒`)).toBeInTheDocument()
    expect(container.querySelector('.cmsg-tool-body.clamped')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: SEND_MESSAGE_UI.expandBody }))
    expect(container.querySelector('.cmsg-tool-body.clamped')).toBeNull()
    expect(screen.getByRole('button', { name: SEND_MESSAGE_UI.collapseBody })).toBeInTheDocument()

    // 成功态回执默认收起，点开后可见
    expect(screen.queryByText('{"delivered":true}')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: SEND_MESSAGE_UI.showMeta }))
    expect(screen.getByText('{"delivered":true}')).toBeInTheDocument()

    // 失败态默认展开错误信息
    rerender(
      <SendMessageCard
        key="failed"
        item={tool({
          id: 'm-fail',
          toolId: 'm-fail',
          name: 'send_message',
          toolKind: 'message',
          status: 'failed',
          summary: '发送消息给 worker-2',
          input: JSON.stringify({ Recipient: 'worker-2', Message: '重试构建' }),
          output: 'target conversation not found',
        })}
        v3
      />,
    )
    expect(screen.getByText('target conversation not found')).toBeInTheDocument()
  })

  it('仅有 inputRef 时初始零请求，点击后加载并解析正文；带 childRef 时保留查看子会话按钮', async () => {
    const loadBlob = vi.fn<BlobLoader>().mockResolvedValue(
      JSON.stringify({ to: 'worker-lazy', message: '这是按需加载的长指令内容' }),
    )
    const onOpenChild = vi.fn()

    render(
      <ToolCard
        item={tool({
          id: 'm-lazy',
          toolId: 'm-lazy',
          name: 'collab/sendInput',
          toolKind: 'task',
          childRef: 'thread-99',
          summary: '发送消息给 worker-lazy',
          inputRef: { blobId: 'b-msg-1', bytes: 2048, sha256: 'a'.repeat(64), mime: 'application/json' },
        })}
        v3
        loadBlob={loadBlob}
        onOpenChildSession={onOpenChild}
      />,
    )

    expect(loadBlob).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: SEND_MESSAGE_UI.loadBody }))
    await waitFor(() => expect(screen.getByText('这是按需加载的长指令内容')).toBeInTheDocument())
    expect(screen.getByText('worker-lazy')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.childEnter }))
    expect(onOpenChild).toHaveBeenCalledWith('thread-99', '发送消息给 worker-lazy')
  })
})
