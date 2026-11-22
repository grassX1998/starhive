import type { ChatBlobRef } from '@starhive/protocol'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { CHAT_UI } from '../../copy'
import { createChatState, type ChatToolItem } from '../../state/chatStore'
import { ChatView } from './ChatView'
import { ContextRing } from './ContextRing'
import { MessageList } from './MessageList'
import { TodoBar } from './TodoBar'
import { ToolBlobOutput } from './ToolBlobOutput'

const blobRef: ChatBlobRef = {
  blobId: 'blob-1',
  bytes: 12,
  sha256: 'a'.repeat(64),
  mime: 'text/plain',
}

function tool(overrides: Partial<ChatToolItem>): ChatToolItem {
  return {
    kind: 'tool',
    id: 'tool-1',
    toolId: 'tool-1',
    name: 'Read',
    status: 'succeeded',
    summary: '读取文件',
    ...overrides,
  }
}

describe('chat.v3 展示组件', () => {
  it('待办条显示进度与当前项，展开后列出全部条目', () => {
    render(
      <TodoBar
        todo={{
          items: [
            { text: '复现白屏', status: 'completed' },
            { text: '修复刷新竞态', status: 'in_progress' },
            { text: '跑全量测试', status: 'pending' },
          ],
        }}
      />,
    )
    expect(screen.getByText(CHAT_UI.todoTitle(1, 3))).toBeInTheDocument()
    expect(screen.getByText(CHAT_UI.todoNow('修复刷新竞态'))).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: new RegExp(CHAT_UI.todoTitle(1, 3)) }))
    expect(screen.getByText('复现白屏')).toBeInTheDocument()
    expect(screen.getByText('跑全量测试')).toBeInTheDocument()
  })

  it('上下文环 <50% 不显示百分比；详情含各项 token、上限与费用估算', () => {
    render(
      <ContextRing
        usage={{
          context: { usedTokens: 52000, limitTokens: 200000 },
          turn: {
            inputTokens: 1200,
            outputTokens: 300,
            thinkingTokens: 80,
            cacheReadTokens: 900,
            cacheWriteTokens: 40,
          },
          costUsd: 0.42,
        }}
      />,
    )
    expect(screen.queryByText('26%')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.contextTitle }))
    expect(screen.getByText(CHAT_UI.contextUsage(26))).toBeInTheDocument()
    expect(screen.getByText('1.2k')).toBeInTheDocument()
    expect(screen.getByText(CHAT_UI.contextCostValue(0.42))).toBeInTheDocument()
    expect(screen.getByText(CHAT_UI.contextCostNote)).toBeInTheDocument()
  })

  it('上限未知时只显示 token 数，详情标注未知', () => {
    render(<ContextRing usage={{ context: { usedTokens: 12300 } }} />)
    expect(screen.getByText('12.3k tokens')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.contextTitle }))
    expect(screen.getByText(CHAT_UI.contextLimitUnknown)).toBeInTheDocument()
  })

  it('子代理工具的子调用默认折叠在父卡内，展开后缩进显示', () => {
    const { container } = render(
      <MessageList
        v3
        items={[
          tool({
            id: 'parent',
            toolId: 'parent',
            name: 'Task',
            toolKind: 'task',
            summary: '子代理 explorer · 定位白屏',
            detail: { description: '定位白屏', subagentType: 'explorer' },
          }),
          tool({
            id: 'child',
            toolId: 'child',
            name: 'Read',
            toolKind: 'read',
            parentId: 'parent',
            summary: '读取 Router.tsx',
            detail: { path: '/r/Router.tsx' },
          }),
        ]}
      />,
    )
    expect(screen.queryByText('读取 Router.tsx')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /子代理 explorer/ }))
    expect(screen.getByText('读取 Router.tsx')).toBeInTheDocument()
    expect(container.querySelector('.ctool-children')).not.toBeNull()
  })

  it('工具卡用 reasoning_end 的真实时长替换估算', () => {
    render(
      <MessageList
        v3
        items={[
          {
            kind: 'reasoning',
            id: 'r1',
            text: '先看刷新逻辑',
            draft: false,
            blockId: 'b1',
            durationMs: 6200,
          },
        ]}
      />,
    )
    expect(screen.getByText(CHAT_UI.reasoned(6))).toBeInTheDocument()
  })

  it('完整输出按块加载显示进度，取消后回到按钮', async () => {
    const load = vi.fn((_ref: ChatBlobRef, onProgress: (a: number, b: number) => void) => {
      onProgress(6, 12)
      return new Promise<string>(() => undefined)
    })
    render(<ToolBlobOutput blobRef={blobRef} load={load} />)
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.toolOutputFull }))
    expect(await screen.findByText(CHAT_UI.toolOutputLoading(50))).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.toolOutputCancel }))
    expect(await screen.findByRole('button', { name: CHAT_UI.toolOutputFull })).toBeInTheDocument()
  })

  it('旧 host 限制态显示原型文案', () => {
    const state = createChatState({ deviceId: 'd-1', chatId: 'abc123def456', engine: 'claude' })
    render(
      <ChatView
        state={state}
        connectionOpen
        deviceOnline
        synced
        catalogStatus="host-unsupported"
        attachments={[]}
        submittingApproval={null}
        onAttach={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onSend={vi.fn()}
        onInterrupt={vi.fn()}
        onDecide={vi.fn()}
        onSetMode={vi.fn()}
        onOpenDiff={vi.fn()}
      />,
    )
    expect(screen.getByText(CHAT_UI.catalogReopen)).toBeInTheDocument()
    expect(screen.queryByText(CHAT_UI.todoDone)).not.toBeInTheDocument()
  })
})
