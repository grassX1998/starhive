import type { ChatBlobRef, ChatStreamEvent, ChatSummary, DeviceSummary } from '@starhive/protocol'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { ConnectionEvent } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_UI } from '../../copy'
import { useDeviceChats } from '../../hooks/useDeviceChats'
import { chatReducer, createChatState } from '../../state/chatStore'
import { makeDevice } from '../../test/fixtures'
import { createSessionBlobLoader } from './chatBlobCache'
import { ChatColumn } from './ChatColumn'
import { DiffPreviewCard } from './DiffPreviewCard'
import { MessageList } from './MessageList'
import { ReasoningBlock, ReasoningGroup } from './ReasoningBlock'
import { ToolCard } from './ToolCard'
import { ToolGroup } from './ToolGroup'

function makeBlobRef(id: string, text = 'sample'): ChatBlobRef {
  return {
    blobId: id,
    bytes: Buffer.byteLength(text, 'utf8'),
    sha256: 'b'.repeat(64),
    mime: 'text/plain',
  }
}

function makeOnlineDevice(overrides: Partial<DeviceSummary> = {}): DeviceSummary {
  return makeDevice({
    deviceId: 'dev-1',
    status: 'online',
    caps: ['fs', 'git', 'chat'],
    ...overrides,
  })
}

describe('chat.lazy.v1 前端懒加载与缓存', () => {
  it('useDeviceChats 与 ChatColumn 收到连续 online 心跳时不重复发起 chat.list，离线恢复上线才刷新', async () => {
    const listeners = new Set<(event: ConnectionEvent) => void>()
    const listChats = vi.fn(async () => ({ chats: [], nextCursor: undefined }))
    const fakeConnection = {
      listChats,
      subscribe: (listener: (event: ConnectionEvent) => void) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    } as unknown as UiConnection

    const deviceOnline = makeOnlineDevice()
    const projectRefs = [{ deviceId: 'dev-1', path: '/proj' }]
    const chatColumnProjects = [{ deviceId: 'dev-1', path: '/proj', addedAt: '2026-11-24T00:00:00.000Z' }]
    const noop = vi.fn()
    const requestNull = (): null => null

    function Harness({ device }: { device: DeviceSummary }) {
      const deviceList = [device]
      useDeviceChats({
        connection: fakeConnection,
        connectionOpen: true,
        devices: deviceList,
        projects: projectRefs,
      })
      return (
        <ChatColumn
          deviceId="dev-1"
          projectPath="/proj"
          device={device}
          projects={chatColumnProjects}
          width={360}
          collapsed={false}
          sidebarVisible
          connection={fakeConnection}
          connectionOpen
          activeChatId={null}
          onPatch={noop}
          onShowSidebar={noop}
          onNotice={noop}
          onOpenDiff={noop}
          onOpenEngineSettings={noop}
          onOpenUpdates={noop}
          onDeviceUpdate={noop}
          requestAttachment={requestNull}
        />
      )
    }

    const { rerender } = render(<Harness device={deviceOnline} />)
    await waitFor(() => expect(listChats).toHaveBeenCalledTimes(2))

    // 连续 3 次 5s 心跳（status 保持 online）：不得新增 chat.list 请求
    await act(async () => {
      for (let i = 0; i < 3; i += 1) {
        for (const listener of listeners) {
          listener({ type: 'device', device: deviceOnline })
        }
      }
      await new Promise(resolve => setTimeout(resolve, 160))
    })
    expect(listChats).toHaveBeenCalledTimes(2)

    // 先离线再上线：应触发增量刷新；chats-changed 也应触发刷新
    const deviceOffline = makeOnlineDevice({ status: 'offline' })
    rerender(<Harness device={deviceOffline} />)
    await act(async () => {
      for (const listener of listeners) {
        listener({ type: 'device', device: deviceOffline })
      }
    })
    rerender(<Harness device={deviceOnline} />)
    await act(async () => {
      for (const listener of listeners) {
        listener({ type: 'device', device: deviceOnline })
      }
      await new Promise(resolve => setTimeout(resolve, 160))
    })
    expect(listChats.mock.calls.length).toBeGreaterThanOrEqual(4)

    const countBeforeChanged = listChats.mock.calls.length
    await act(async () => {
      for (const listener of listeners) {
        listener({ type: 'chats-changed', deviceId: 'dev-1' })
      }
      await new Promise(resolve => setTimeout(resolve, 160))
    })
    expect(listChats.mock.calls.length).toBe(countBeforeChanged + 2)
  })

  it('useDeviceChats 忽略回放期历史事件不重复累加 pendingApprovals，且实时事件与旧列表响应不回退状态', async () => {
    const listeners = new Set<(event: ConnectionEvent) => void>()
    const baseSummary: ChatSummary = {
      chatId: 'chat00000001',
      engine: 'agy',
      cwd: '/proj',
      mode: 'default',
      turnState: 'idle',
      pendingApprovals: 1,
      createdAt: '2026-11-26T00:00:00.000Z',
      updatedAt: '2026-11-26T00:00:00.000Z',
      lastSeq: 10,
    }
    let resolveSecondList: ((value: { chats: ChatSummary[]; nextCursor?: string }) => void) | null = null
    let callCount = 0
    const listChats = vi.fn(async () => {
      callCount += 1
      if (callCount === 1) return { chats: [baseSummary], nextCursor: undefined }
      return new Promise<{ chats: ChatSummary[]; nextCursor?: string }>(resolve => {
        resolveSecondList = resolve
      })
    })
    const fakeConnection = {
      listChats,
      subscribe: (listener: (event: ConnectionEvent) => void) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    } as unknown as UiConnection

    const deviceOnline = makeOnlineDevice()
    const projectRefs = [{ deviceId: 'dev-1', path: '/proj' }]
    let latest: ChatSummary | undefined

    function Harness() {
      const { chatsByDevice } = useDeviceChats({
        connection: fakeConnection,
        connectionOpen: true,
        devices: [deviceOnline],
        projects: projectRefs,
      })
      latest = chatsByDevice['dev-1']?.[0]
      return null
    }

    render(<Harness />)
    await waitFor(() => expect(latest?.pendingApprovals).toBe(1))

    // 1) 订阅回执后回放 seq <= 10 的历史 question_req：不得把 pendingApprovals 从 1 累加到 2。
    await act(async () => {
      for (const listener of listeners) {
        listener({
          type: 'chat-subscribed',
          deviceId: 'dev-1',
          chatId: baseSummary.chatId,
          subscriptionId: 'sub-1',
          summary: baseSummary,
          replayTo: 10,
        })
        listener({
          type: 'chat-event',
          deviceId: 'dev-1',
          chatId: baseSummary.chatId,
          seq: 10,
          event: {
            type: 'question_req',
            requestId: 'abcd1234-1',
            ownerRef: 'sess-1',
            questions: [
              {
                key: 'pr',
                question: '是否提交 PR？',
                multiSelect: false,
                allowOther: false,
                required: true,
                options: [
                  { value: 'yes', label: '是' },
                  { value: 'no', label: '否' },
                ],
              },
            ],
          },
        })
      }
    })
    expect(latest?.pendingApprovals).toBe(1)
    expect(latest?.lastSeq).toBe(10)

    // 2) 实时回答（seq=11）与新轮次开始（seq=12）：pendingApprovals 归零、turnState 变为 running。
    await act(async () => {
      for (const listener of listeners) {
        listener({
          type: 'chat-event',
          deviceId: 'dev-1',
          chatId: baseSummary.chatId,
          seq: 11,
          event: { type: 'question_res', requestId: 'abcd1234-1', status: 'answered', by: 'user' },
        })
        listener({
          type: 'chat-event',
          deviceId: 'dev-1',
          chatId: baseSummary.chatId,
          seq: 12,
          event: { type: 'turn_state', state: 'running', turnId: 'turn-2' },
        })
      }
    })
    expect(latest?.pendingApprovals).toBe(0)
    expect(latest?.turnState).toBe('running')
    expect(latest?.lastSeq).toBe(12)

    // 3) 若迟到的 chat.list（lastSeq=10）在此之后返回，不应把更新的实时状态回退成旧态。
    await act(async () => {
      for (const listener of listeners) {
        listener({ type: 'chats-changed', deviceId: 'dev-1' })
      }
      await new Promise(resolve => setTimeout(resolve, 150))
    })
    expect(resolveSecondList).not.toBeNull()
    await act(async () => {
      resolveSecondList?.({ chats: [{ ...baseSummary, title: '新标题' }] })
      await Promise.resolve()
    })
    expect(latest?.title).toBe('新标题')
    expect(latest?.pendingApprovals).toBe(0)
    expect(latest?.turnState).toBe('running')
    expect(latest?.lastSeq).toBe(12)
  })

  it('chatBlobCache 并发去重、单订阅取消不误杀、命中 LRU 后免 RPC', async () => {
    let aborted = false
    let resolveRpc!: (text: string) => void
    const fetchChatBlobText = vi.fn(
      (
        _deviceId: string,
        _chatId: string,
        _blob: ChatBlobRef,
        options?: { signal?: AbortSignal; onProgress?: (r: number, t: number) => void },
      ) =>
        new Promise<string>((resolve, reject) => {
          resolveRpc = resolve
          options?.signal?.addEventListener('abort', () => {
            aborted = true
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          })
        }),
    )
    const conn = { fetchChatBlobText } as unknown as UiConnection
    const loader = createSessionBlobLoader(conn, 'd-1', 'chat-1')
    const ref = makeBlobRef('blob-dedup', 'full-reasoning-content')

    const c1 = new AbortController()
    const c2 = new AbortController()
    const p1 = loader(ref, vi.fn(), c1.signal)
    const p2 = loader(ref, vi.fn(), c2.signal)
    expect(fetchChatBlobText).toHaveBeenCalledTimes(1)

    // 取消第一个订阅方不应中断仍在等待的第二个订阅方
    c1.abort()
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' })
    expect(aborted).toBe(false)

    resolveRpc('full-reasoning-content')
    await expect(p2).resolves.toBe('full-reasoning-content')
    expect(loader.peek?.(ref)).toBe('full-reasoning-content')

    // 命中缓存不再触发 fetchChatBlobText
    const p3 = loader(ref, vi.fn(), new AbortController().signal)
    await expect(p3).resolves.toBe('full-reasoning-content')
    expect(fetchChatBlobText).toHaveBeenCalledTimes(1)
  })

  it('chatReducer 正确映射 reasoning_start/reasoning_end(textRef)、file_diff(patchRef) 与 tool_call(inputRef)', () => {
    const textRef = makeBlobRef('r-blob', 'secret thinking')
    const patchRef = makeBlobRef('d-blob', '@@ -1 +1 @@\n-a\n+b')
    const inputRef = makeBlobRef('in-blob', '{"Path":"x.ts"}')
    const outputRef = makeBlobRef('out-blob', 'very long output')

    let state = createChatState({ deviceId: 'd-1', chatId: 'c-1', engine: 'claude', mode: 'default' })
    const events: Array<{ seq: number; event: ChatStreamEvent }> = [
      { seq: 1, event: { type: 'reasoning_start', blockId: 'b1' } },
      { seq: 2, event: { type: 'reasoning_end', blockId: 'b1', durationMs: 3200, textRef } },
      { seq: 3, event: { type: 'reasoning_end', blockId: 'b-compacted', durationMs: 1400, textRef } },
      {
        seq: 4,
        event: {
          type: 'tool_call',
          id: 't1',
          name: 'edit_file',
          kind: 'edit',
          status: 'succeeded',
          summary: '编辑 x.ts',
          inputRef,
          outputRef,
        },
      },
      { seq: 5, event: { type: 'file_diff', path: 'src/x.ts', added: 1, removed: 1, patchRef } },
    ]
    for (const item of events) {
      state = chatReducer(state, { type: 'event', ...item })
    }

    expect(state.items).toHaveLength(4)
    expect(state.items[0]).toMatchObject({ kind: 'reasoning', draft: false, durationMs: 3200, textRef })
    expect(state.items[1]).toMatchObject({ kind: 'reasoning', draft: false, blockId: 'b-compacted', textRef })
    expect(state.items[2]).toMatchObject({ kind: 'tool', inputRef, outputRef })
    expect(state.items[3]).toMatchObject({ kind: 'diff', path: 'src/x.ts', patchRef })
  })

  it('思考块、多轮思考与 Diff 卡片折叠时不拉取 blob，展开后再按需加载且缓存复用', async () => {
    const textRef = makeBlobRef('r1', '延迟加载的思考全文')
    const patchRef = makeBlobRef('p1', '@@ -1 +1 @@\n-oldLine\n+newLine')
    const fetchChatBlobText = vi.fn(async (_d: string, _c: string, ref: ChatBlobRef) =>
      ref.blobId === 'r1' ? '延迟加载的思考全文' : '@@ -1 +1 @@\n-oldLine\n+newLine',
    )
    const conn = { fetchChatBlobText } as unknown as UiConnection
    const loader = createSessionBlobLoader(conn, 'd-1', 'c-1')

    render(
      <div>
        <ReasoningBlock text="" textRef={textRef} draft={false} durationMs={4000} loadBlob={loader} />
        <DiffPreviewCard
          item={{ kind: 'diff', id: 'd1', path: 'src/app.ts', added: 1, removed: 1, patchRef }}
          loadBlob={loader}
        />
      </div>,
    )

    expect(fetchChatBlobText).not.toHaveBeenCalled()
    expect(screen.queryByText('延迟加载的思考全文')).toBeNull()
    expect(screen.queryByText('+newLine')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: new RegExp(CHAT_UI.reasoned(4)) }))
    expect(await screen.findByText('延迟加载的思考全文')).toBeInTheDocument()
    expect(fetchChatBlobText).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.diffLoad }))
    expect(await screen.findByText('+newLine')).toBeInTheDocument()
    expect(fetchChatBlobText).toHaveBeenCalledTimes(2)

    // 再次收起并展开直接命中缓存，不再增加 RPC
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.diffCollapse }))
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.diffLoad }))
    expect(screen.getByText('+newLine')).toBeInTheDocument()
    expect(fetchChatBlobText).toHaveBeenCalledTimes(2)
  })

  it('ReasoningGroup、ToolCard 与 ToolGroup 在折叠状态下零请求，点开具体项才加载 inputRef/outputRef/patchRef', async () => {
    const fetchChatBlobText = vi.fn(async (_d: string, _c: string, ref: ChatBlobRef) => `loaded:${ref.blobId}`)
    const conn = { fetchChatBlobText } as unknown as UiConnection
    const loader = createSessionBlobLoader(conn, 'd-1', 'c-1')

    const r1 = makeBlobRef('rb-1', 'loaded:rb-1')
    const r2 = makeBlobRef('rb-2', 'loaded:rb-2')
    const inRef = makeBlobRef('in-1', 'loaded:in-1')
    const outRef = makeBlobRef('out-1', 'loaded:out-1')
    const diffRef = makeBlobRef('df-1', 'loaded:df-1')

    render(
      <div>
        <ReasoningGroup
          entries={[
            { id: 'r1', text: '', textRef: r1, draft: false, durationMs: 1000 },
            { id: 'r2', text: '', textRef: r2, draft: false, durationMs: 2000 },
          ]}
          loadBlob={loader}
        />
        <ToolCard
          v3
          loadBlob={loader}
          item={{
            kind: 'tool',
            id: 't1',
            toolId: 't1',
            name: 'custom_tool',
            toolKind: 'other',
            status: 'succeeded',
            summary: '调用 custom_tool',
            inputRef: inRef,
            outputRef: outRef,
          }}
        />
        <ToolGroup
          v3
          loadBlob={loader}
          items={[
            {
              kind: 'tool',
              id: 'w1',
              toolId: 'w1',
              name: 'edit_file',
              toolKind: 'edit',
              status: 'succeeded',
              summary: '编辑 a.ts',
              detail: { path: 'src/a.ts' },
            },
            {
              kind: 'tool',
              id: 'rfile',
              toolId: 'rfile',
              name: 'read_file',
              toolKind: 'read',
              status: 'succeeded',
              summary: '读取 b.ts',
              detail: { path: 'src/b.ts' },
            },
          ]}
          diffsByToolId={
            new Map([['w1', [{ kind: 'diff', id: 'df1', path: 'src/a.ts', added: 2, removed: 1, patchRef: diffRef }]]])
          }
        />
        <MessageList items={[]} v3 loadBlob={loader} />
      </div>,
    )

    expect(fetchChatBlobText).not.toHaveBeenCalled()

    // 1. 展开多轮思考才加载两轮 textRef
    fireEvent.click(screen.getByRole('button', { name: new RegExp(CHAT_UI.reasoningSummary(2, 3, false)) }))
    expect(await screen.findByText('loaded:rb-1')).toBeInTheDocument()
    expect(await screen.findByText('loaded:rb-2')).toBeInTheDocument()
    expect(fetchChatBlobText).toHaveBeenCalledTimes(2)

    // 2. 展开单条 ToolCard 才自动加载 inputRef + outputRef
    fireEvent.click(screen.getByRole('button', { name: /调用 custom_tool/ }))
    expect(await screen.findByText('loaded:in-1')).toBeInTheDocument()
    expect(await screen.findByText('loaded:out-1')).toBeInTheDocument()
    expect(fetchChatBlobText).toHaveBeenCalledTimes(4)

    // 3. 展开 ToolGroup 组时，内部工具行仍折叠 -> 尚不加载 diff patchRef；点开编辑行才加载
    fireEvent.click(screen.getByRole('button', { name: /读取 1 个文件，修改 1 处文件/ }))
    expect(fetchChatBlobText).toHaveBeenCalledTimes(4)
    fireEvent.click(screen.getByRole('button', { name: /src\/a\.ts/ }))
    expect(await screen.findByText('loaded:df-1')).toBeInTheDocument()
    expect(fetchChatBlobText).toHaveBeenCalledTimes(5)
  })
})
