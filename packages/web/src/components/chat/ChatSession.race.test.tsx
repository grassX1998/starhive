import type { ChatSummary } from '@starhive/protocol'
import { act, render, screen, waitFor } from '@testing-library/react'
import { createRef } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../../conn/UiConnection'
import { ChatSession, type ChatSessionHandle } from './ChatSession'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeSummary(chatId: string): ChatSummary {
  return {
    chatId,
    engine: 'claude',
    cwd: '/tmp/proj',
    mode: 'default',
    title: `Chat ${chatId}`,
    turnState: 'idle',
    pendingApprovals: 0,
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    lastSeq: 0,
  }
}

describe('ChatSession 异步竞态防护', () => {
  it('切换会话时，旧会话的慢 chatDiff 响应不会覆盖新会话的变更 Diff', async () => {
    const diffA = deferred<{ patch: string; added: number; removed: number }>()
    const diffB = deferred<{ patch: string; added: number; removed: number }>()
    const connection = {
      subscribe: vi.fn(() => () => undefined),
      subscribeChat: vi.fn(async (_dev: string, chatId: string) => ({
        subscriptionId: `sub-${chatId}`,
        summary: makeSummary(chatId),
        replayTo: 0,
      })),
      unsubscribeChat: vi.fn(async () => undefined),
      catalogChat: vi.fn(async () => ({
        configRev: 1,
        features: ['chat.v3'],
        commands: [],
        models: [],
        current: {},
        agents: [],
        skills: [],
        mcp: [],
      })),
      chatDiff: vi.fn((_dev: string, chatId: string) =>
        chatId === 'chat-a' ? diffA.promise : diffB.promise,
      ),
    } as unknown as UiConnection

    const { rerender } = render(
      <ChatSession
        connection={connection}
        deviceId="dev-1"
        chatId="chat-a"
        engine="claude"
        summary={makeSummary('chat-a')}
        connectionOpen
        deviceOnline
        deviceHome="/home/user"
        attachments={[]}
        onClearAttachments={() => undefined}
        onRemoveAttachment={() => undefined}
        onAttach={() => undefined}
        onTitle={() => undefined}
        onOpenDiff={() => undefined}
        onOpenEngineSettings={() => undefined}
        onNotice={() => undefined}
        sheet="changes"
      />,
    )

    rerender(
      <ChatSession
        connection={connection}
        deviceId="dev-1"
        chatId="chat-b"
        engine="claude"
        summary={makeSummary('chat-b')}
        connectionOpen
        deviceOnline
        deviceHome="/home/user"
        attachments={[]}
        onClearAttachments={() => undefined}
        onRemoveAttachment={() => undefined}
        onAttach={() => undefined}
        onTitle={() => undefined}
        onOpenDiff={() => undefined}
        onOpenEngineSettings={() => undefined}
        onNotice={() => undefined}
        sheet="changes"
      />,
    )

    await act(async () => {
      diffB.resolve({ patch: '--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n-oldB\n+newB', added: 1, removed: 1 })
    })
    await waitFor(() => {
      expect(screen.getByText(/newB/)).toBeTruthy()
    })

    await act(async () => {
      diffA.resolve({ patch: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-oldA\n+newA', added: 1, removed: 1 })
    })
    expect(screen.getByText(/newB/)).toBeTruthy()
    expect(screen.queryByText(/newA/)).toBeNull()
  })

  it('连续打开不同子会话时，旧子会话的慢响应不会覆盖新子会话', async () => {
    const childA = deferred<{
      messages: Array<{ id: string; role: 'assistant'; text: string; at: string }>
    }>()
    const childB = deferred<{
      messages: Array<{ id: string; role: 'assistant'; text: string; at: string }>
    }>()
    const connection = {
      subscribe: vi.fn(() => () => undefined),
      subscribeChat: vi.fn(async (_dev: string, chatId: string) => ({
        subscriptionId: `sub-${chatId}`,
        summary: makeSummary(chatId),
        replayTo: 0,
      })),
      unsubscribeChat: vi.fn(async () => undefined),
      catalogChat: vi.fn(async () => ({
        configRev: 1,
        features: ['chat.v3'],
        commands: [],
        models: [],
        current: {},
        agents: [],
        skills: [],
        mcp: [],
      })),
      chatChildHistory: vi.fn((_dev: string, _chatId: string, childRef: string) =>
        childRef === 'child-a' ? childA.promise : childB.promise,
      ),
    } as unknown as UiConnection

    const sessionRef = createRef<ChatSessionHandle>()
    render(
      <ChatSession
        ref={sessionRef}
        connection={connection}
        deviceId="dev-1"
        chatId="chat-1"
        engine="claude"
        summary={makeSummary('chat-1')}
        connectionOpen
        deviceOnline
        deviceHome="/home/user"
        attachments={[]}
        onClearAttachments={() => undefined}
        onRemoveAttachment={() => undefined}
        onAttach={() => undefined}
        onTitle={() => undefined}
        onOpenDiff={() => undefined}
        onOpenEngineSettings={() => undefined}
        onNotice={() => undefined}
      />,
    )

    act(() => {
      sessionRef.current?.openChildSession('child-a', 'Child A')
      sessionRef.current?.openChildSession('child-b', 'Child B')
    })

    await act(async () => {
      childB.resolve({
        messages: [{ id: 'cb', role: 'assistant', text: '最新子会话 B 内容', at: '2026-12-09T00:00:00.000Z' }],
      })
    })
    await waitFor(() => {
      expect(screen.getByText('最新子会话 B 内容')).toBeTruthy()
    })

    await act(async () => {
      childA.resolve({
        messages: [{ id: 'ca', role: 'assistant', text: '过期子会话 A 内容', at: '2026-12-09T00:00:00.000Z' }],
      })
    })
    expect(screen.getByText('最新子会话 B 内容')).toBeTruthy()
    expect(screen.queryByText('过期子会话 A 内容')).toBeNull()
  })
})
