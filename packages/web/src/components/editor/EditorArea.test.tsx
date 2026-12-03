import { createRef } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { EditorAreaHandle, EditorAreaProps, FileDoc } from './EditorArea'
import { EditorArea } from './EditorArea'

vi.mock('./MonacoPane', () => ({
  default: (props: { mode: string; value?: string; modified?: string }) => (
    <div data-testid="monaco" data-mode={props.mode}>
      {props.value ?? props.modified ?? ''}
    </div>
  ),
}))

function makeDoc(overrides: Partial<FileDoc> = {}): FileDoc {
  return {
    kind: 'file',
    id: 'file:/r/a.ts',
    path: '/r/a.ts',
    name: 'a.ts',
    content: 'const a = 1',
    savedContent: 'const a = 1',
    baseSha256: 'a'.repeat(64),
    readOnly: false,
    externalChanged: false,
    ...overrides,
  }
}

function makeProps(overrides: Partial<EditorAreaProps> = {}): EditorAreaProps {
  return {
    rootPath: '/r',
    docs: [makeDoc()],
    activeDocId: 'file:/r/a.ts',
    connectionOpen: true,
    canWrite: true,
    onActivateDoc: vi.fn(),
    onCloseDoc: vi.fn(),
    onChangeDoc: vi.fn(),
    onSaveDoc: vi.fn(async () => true),
    onRevertDoc: vi.fn(),
    onToggleDiffMode: vi.fn(),
    onExternalViewDiff: vi.fn(),
    onExternalReload: vi.fn(),
    onExternalKeep: vi.fn(),
    onResolveConflictMine: vi.fn(async () => true),
    onResolveConflictTheirs: vi.fn(),
    onReferenceFile: vi.fn(),
    ...overrides,
  }
}

describe('EditorArea 三种编辑状态', () => {
  it('路径条从项目根目录名开始显示，完整路径放在悬停提示里', () => {
    const doc = makeDoc({ id: 'file:/home/u/repo/src/a.ts', path: '/home/u/repo/src/a.ts' })
    render(
      <EditorArea
        {...makeProps({ rootPath: '/home/u/repo/', docs: [doc], activeDocId: doc.id })}
      />,
    )
    const crumbs = screen
      .getAllByTitle('/home/u/repo/src/a.ts')
      .find(element => element.classList.contains('crumbs'))
    expect(crumbs).toHaveTextContent(/^repo\/src\/a\.ts$/)
  })

  it('无顶部文件子标签栏，有未保存修改时在路径条显示保存并拦截关闭前确认', async () => {
    const ref = createRef<EditorAreaHandle>()
    const props = makeProps({ docs: [makeDoc({ content: 'const a = 2' })] })
    const { container } = render(<EditorArea ref={ref} {...props} />)

    expect(container.querySelector('.ed-subtabs')).toBeNull()
    expect(screen.getByText('有未保存的更改')).toBeInTheDocument()
    const save = screen.getAllByRole('button', { name: /保存/ })[0]
    expect(save).toBeEnabled()
    fireEvent.click(save!)
    expect(props.onSaveDoc).toHaveBeenCalledWith('file:/r/a.ts')

    act(() => {
      ref.current?.requestCloseActive()
    })
    expect(await screen.findByRole('dialog', { name: '未保存的更改' })).toBeInTheDocument()
    expect(props.onCloseDoc).not.toHaveBeenCalled()
  })

  it('关闭未保存文件时「不保存」才真正关闭', async () => {
    const ref = createRef<EditorAreaHandle>()
    const props = makeProps({ docs: [makeDoc({ content: 'changed' })] })
    render(<EditorArea ref={ref} {...props} />)
    act(() => {
      ref.current?.requestCloseActive()
    })
    await screen.findByRole('dialog', { name: '未保存的更改' })
    fireEvent.click(screen.getByRole('button', { name: '不保存' }))
    expect(props.onCloseDoc).toHaveBeenCalledWith('file:/r/a.ts')
  })

  it('外部修改提醒条提供查看对比 / 重新加载 / 保留当前', () => {
    const props = makeProps({ docs: [makeDoc({ externalChanged: true })] })
    render(<EditorArea {...props} />)
    expect(screen.getByText('此文件已在设备上被其他程序修改')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '查看对比' }))
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }))
    fireEvent.click(screen.getByRole('button', { name: '保留当前' }))
    expect(props.onExternalViewDiff).toHaveBeenCalledWith('file:/r/a.ts')
    expect(props.onExternalReload).toHaveBeenCalledWith('file:/r/a.ts')
    expect(props.onExternalKeep).toHaveBeenCalledWith('file:/r/a.ts')
  })

  it('保存冲突引导对比，并可覆盖或采用设备版本', () => {
    const props = makeProps({
      docs: [
        makeDoc({
          content: 'mine',
          conflict: { remoteContent: 'theirs', remoteSha256: 'b'.repeat(64) },
        }),
      ],
    })
    render(<EditorArea {...props} />)
    expect(screen.getByText('保存未完成：文件在你编辑期间已被修改')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '采用我的修改并保存' }))
    fireEvent.click(screen.getByRole('button', { name: '采用设备上的版本' }))
    expect(props.onResolveConflictMine).toHaveBeenCalledWith('file:/r/a.ts')
    expect(props.onResolveConflictTheirs).toHaveBeenCalledWith('file:/r/a.ts')
  })

  it('大文件/二进制只读说明卡不加载编辑器', () => {
    const props = makeProps({
      docs: [
        makeDoc({
          readOnly: true,
          readOnlyReason: '文件过大或不是纯文本，暂不支持直接编辑（12.4 MB）',
        }),
      ],
    })
    render(<EditorArea {...props} />)
    expect(screen.getByRole('note')).toHaveTextContent('文件过大或不是纯文本')
    expect(screen.queryByTestId('monaco')).not.toBeInTheDocument()
  })

  it('diff 子标签带「对比」徽章并支持行内/并排切换', () => {
    const props = makeProps({
      docs: [
        makeDoc(),
        {
          kind: 'diff',
          id: 'diff:HEAD:/r/a.ts',
          path: '/r/a.ts',
          name: 'a.ts',
          baseContent: 'old',
          modifiedContent: 'new',
          mode: 'inline',
        },
      ],
      activeDocId: 'diff:HEAD:/r/a.ts',
    })
    render(<EditorArea {...props} />)
    expect(screen.getByText('对比')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '行内对比' }))
    expect(props.onToggleDiffMode).toHaveBeenCalledWith('diff:HEAD:/r/a.ts')
    expect(screen.getByTestId('monaco')).toHaveAttribute('data-mode', 'diff')
  })

  it('只读子会话在右侧展示区渲染，支持刷新与关闭，且按输入在前、结论在后展示', async () => {
    const chatChildHistory = vi.fn(async () => ({
      messages: [
        { id: 'u1', role: 'user' as const, text: '子代理任务输入', at: '2026-11-24T00:00:00.000Z' },
        { id: 'a1', role: 'assistant' as const, text: '子代理调研结论', at: '2026-11-24T00:00:10.000Z' },
      ],
    }))
    const connection = { chatChildHistory } as unknown as EditorAreaProps['connection']
    const childDoc = {
      kind: 'child-session' as const,
      id: 'child:chat-1:ses_child_1',
      path: 'child:chat-1:ses_child_1',
      name: '子代理：调研接口',
      chatId: 'chat-1',
      childRef: 'ses_child_1',
      engine: 'opencode' as const,
    }
    const props = makeProps({
      docs: [makeDoc(), childDoc],
      activeDocId: childDoc.id,
      connection,
      deviceId: 'dev-1',
    })
    render(<EditorArea {...props} />)

    expect(screen.getByText('子代理：调研接口')).toBeInTheDocument()
    expect(screen.getByText('只读子会话')).toBeInTheDocument()
    const promptNode = await screen.findByText('子代理任务输入')
    const replyNode = await screen.findByText('子代理调研结论')
    expect(
      promptNode.compareDocumentPosition(replyNode) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(chatChildHistory).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /刷新/ }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(chatChildHistory).toHaveBeenCalledTimes(2)

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(props.onCloseDoc).toHaveBeenCalledWith(childDoc.id)
  })

  it('只读子会话加载失败时展示明确原因并提供重试按钮，点击重试后恢复展示', async () => {
    const chatChildHistory = vi
      .fn()
      .mockRejectedValueOnce(new Error('读取子会话历史失败（HTTP 404）'))
      .mockResolvedValueOnce({
        messages: [
          {
            id: 'a1',
            role: 'assistant' as const,
            text: '重试后成功读取子会话',
            at: '2026-11-24T00:00:10.000Z',
          },
        ],
      })
    const connection = { chatChildHistory } as unknown as EditorAreaProps['connection']
    const childDoc = {
      kind: 'child-session' as const,
      id: 'child:chat-1:ses_child_err',
      path: 'child:chat-1:ses_child_err',
      name: '子代理：失败重试',
      chatId: 'chat-1',
      childRef: 'ses_child_err',
      engine: 'opencode' as const,
    }
    const props = makeProps({
      docs: [makeDoc(), childDoc],
      activeDocId: childDoc.id,
      connection,
      deviceId: 'dev-1',
    })
    render(<EditorArea {...props} />)

    expect(await screen.findByText(/HTTP 404/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('重试后成功读取子会话')).toBeInTheDocument()
    expect(chatChildHistory).toHaveBeenCalledTimes(2)
  })

  it('只读子会话返回结构化 events 时，完整渲染思考块、工具组、改动卡、相对时间与嵌套子代理入口', async () => {
    const onOpenChildSession = vi.fn()
    const chatChildHistory = vi.fn(async () => ({
      messages: [
        { id: 'u1', role: 'user' as const, text: '排查编译失败', at: '2026-11-24T00:00:00.000Z' },
      ],
      events: [
        {
          type: 'message' as const,
          message: { id: 'u1', role: 'user' as const, text: '排查编译失败', at: '2026-11-24T00:00:00.000Z' },
        },
        { type: 'reasoning_delta' as const, text: '先检查配置文件并运行构建', blockId: 'r1' },
        { type: 'reasoning_end' as const, blockId: 'r1', durationMs: 3_000 },
        {
          type: 'tool_call' as const,
          id: 't-read',
          name: 'Read',
          status: 'succeeded' as const,
          summary: '读取文件 /r/src/app.ts',
          kind: 'read',
          detail: { path: '/r/src/app.ts' },
          output: 'const a = 1',
        },
        {
          type: 'tool_call' as const,
          id: 't-bash',
          name: 'Bash',
          status: 'succeeded' as const,
          summary: '运行命令 pnpm build',
          kind: 'shell',
          detail: { command: 'pnpm build' },
          output: 'built ok',
          durationMs: 2_000,
        },
        {
          type: 'tool_call' as const,
          id: 't-nested',
          name: 'subagent',
          status: 'succeeded' as const,
          summary: 'reviewer：复核补丁',
          kind: 'task',
          detail: { description: '复核补丁', subagentType: 'reviewer' },
          childRef: 'ses_grandchild_1',
        },
        {
          type: 'message' as const,
          message: {
            id: 'a1',
            role: 'assistant' as const,
            text: '构建已恢复正常。',
            at: '2026-11-24T00:01:00.000Z',
          },
        },
      ],
    }))
    const connection = { chatChildHistory } as unknown as EditorAreaProps['connection']
    const childDoc = {
      kind: 'child-session' as const,
      id: 'child:chat-1:ses_child_rich',
      path: 'child:chat-1:ses_child_rich',
      name: 'debugger：排查编译失败',
      chatId: 'chat-1',
      childRef: 'ses_child_rich',
      engine: 'claude' as const,
    }
    const { container } = render(
      <EditorArea
        {...makeProps({
          docs: [makeDoc(), childDoc],
          activeDocId: childDoc.id,
          connection,
          deviceId: 'dev-1',
          deviceHome: '/home/u',
          onOpenChildSession,
        })}
      />,
    )

    expect(await screen.findByText('构建已恢复正常。')).toBeInTheDocument()
    // 思考块 + 工具组被聚合为与主对话一致的双栏工作块 .cwork。
    expect(container.querySelector('.cwork')).not.toBeNull()
    expect(screen.getByText('思考了 3 秒')).toBeInTheDocument()
    expect(screen.getByText('运行 1 条命令，读取 1 个文件')).toBeInTheDocument()
    // 嵌套子代理保留「查看子会话」入口。
    fireEvent.click(screen.getByRole('button', { name: '查看子会话' }))
    expect(onOpenChildSession).toHaveBeenCalledWith('ses_grandchild_1', 'reviewer：复核补丁')
    // 消息时间标签正确渲染。
    expect(container.querySelectorAll('time.cmsg-time').length).toBe(2)
  })

  it('只读子会话回退到旧版 messages 时过滤空白助手占位消息，并在运行中显示底部加载指示', async () => {
    const chatChildHistory = vi.fn(async () => ({
      messages: [
        { id: 'u1', role: 'user' as const, text: '网关删 SpAuth 补 Scope', at: '2026-11-24T00:00:00.000Z' },
        { id: 'a1', role: 'assistant' as const, text: '', at: '2026-11-24T00:01:00.000Z' },
        { id: 'a2', role: 'assistant' as const, text: '   \n\n  ', at: '2026-11-24T00:02:00.000Z' },
        { id: 'a3', role: 'assistant' as const, text: '', at: '2026-11-24T00:03:00.000Z' },
      ],
    }))
    const connection = { chatChildHistory } as unknown as EditorAreaProps['connection']
    const childDoc = {
      kind: 'child-session' as const,
      id: 'child:chat-1:ses_legacy',
      path: 'child:chat-1:ses_legacy',
      name: 'fixer: 网关删 SpAuth 补 Scope',
      chatId: 'chat-1',
      childRef: 'ses_legacy',
      engine: 'opencode' as const,
    }
    const { container } = render(
      <EditorArea
        {...makeProps({
          docs: [makeDoc(), childDoc],
          activeDocId: childDoc.id,
          connection,
          deviceId: 'dev-1',
          agentRuntime: {
            deviceId: 'dev-1',
            chatId: 'chat-1',
            engine: 'opencode',
            title: '主任务',
            turnState: 'running',
            mode: 'build',
            pendingApprovals: [],
            pendingQuestionsCount: 0,
            subagents: [
              {
                kind: 'tool',
                id: 't-sub-legacy',
                toolId: 't-sub-legacy',
                name: 'subagent',
                status: 'running',
                summary: 'fixer: 网关删 SpAuth 补 Scope',
                childRef: 'ses_legacy',
              },
            ],
            bgTasks: [],
            runningSubagents: 1,
            runningBgTasks: 0,
          },
        })}
      />,
    )

    expect(await screen.findByText('网关删 SpAuth 补 Scope')).toBeInTheDocument()
    // 仅用户消息保留 1 个相对时间，3 条空助手消息不得渲染成孤立时间戳。
    expect(container.querySelectorAll('time.cmsg-time').length).toBe(1)
    expect(container.querySelector('.ed-child-live-foot')).not.toBeNull()
  })

  it('可编辑文件与只读二进制/大文件均支持下载，且不受 canWrite=false 限制', () => {
    const onDownloadFile = vi.fn()
    const { rerender } = render(
      <EditorArea
        {...makeProps({
          canWrite: false,
          onDownloadFile,
        })}
      />,
    )
    const headerDownload = screen.getByRole('button', { name: '下载' })
    expect(headerDownload).toBeEnabled()
    fireEvent.click(headerDownload)
    expect(onDownloadFile).toHaveBeenCalledWith('/r/a.ts')

    const largeDoc = makeDoc({
      id: 'file:/r/archive.tar.gz',
      path: '/r/archive.tar.gz',
      name: 'archive.tar.gz',
      readOnly: true,
      readOnlyReason: '文件过大或不是纯文本，暂不支持直接编辑（12.4 MB）',
    })
    rerender(
      <EditorArea
        {...makeProps({
          docs: [largeDoc],
          activeDocId: largeDoc.id,
          canWrite: false,
          onDownloadFile,
        })}
      />,
    )
    const emptyAction = screen.getByRole('button', { name: '下载文件' })
    expect(emptyAction).toBeEnabled()
    fireEvent.click(emptyAction)
    expect(onDownloadFile).toHaveBeenLastCalledWith('/r/archive.tar.gz')

    rerender(
      <EditorArea
        {...makeProps({
          docs: [largeDoc],
          activeDocId: largeDoc.id,
          onDownloadFile,
          downloadingPaths: new Set(['/r/archive.tar.gz']),
        })}
      />,
    )
    const loadingButtons = screen.getAllByRole('button', { name: '下载中…' })
    expect(loadingButtons.length).toBe(2)
    for (const button of loadingButtons) expect(button).toBeDisabled()
  })

  it('离线或暂态占位文件时禁用下载按钮', () => {
    const onDownloadFile = vi.fn()
    const { rerender } = render(
      <EditorArea
        {...makeProps({
          connectionOpen: false,
          onDownloadFile,
        })}
      />,
    )
    expect(screen.getByRole('button', { name: '下载' })).toBeDisabled()

    const pendingDoc = makeDoc({
      readOnly: true,
      pendingRead: true,
      readOnlyReason: '暂时无法读取，连接恢复后可重新打开',
    })
    rerender(
      <EditorArea
        {...makeProps({
          docs: [pendingDoc],
          activeDocId: pendingDoc.id,
          connectionOpen: true,
          onDownloadFile,
        })}
      />,
    )
    expect(screen.getByRole('button', { name: '下载' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: '下载文件' })).not.toBeInTheDocument()
  })

  it('切换不同 Mermaid 预览文档时通过 key 重置 MermaidBlock 实例', () => {
    const mmdA = makeDoc({
      id: 'file:/r/a.mmd',
      path: '/r/a.mmd',
      name: 'a.mmd',
      content: '',
      savedContent: '',
      viewMode: 'preview',
    })
    const mmdB = makeDoc({
      id: 'file:/r/b.mmd',
      path: '/r/b.mmd',
      name: 'b.mmd',
      content: '',
      savedContent: '',
      viewMode: 'preview',
    })
    const { container, rerender } = render(
      <EditorArea {...makeProps({ docs: [mmdA, mmdB], activeDocId: mmdA.id })} />,
    )
    const firstBlock = container.querySelector('.cmermaid')
    expect(firstBlock).not.toBeNull()

    rerender(<EditorArea {...makeProps({ docs: [mmdA, mmdB], activeDocId: mmdB.id })} />)
    const secondBlock = container.querySelector('.cmermaid')
    expect(secondBlock).not.toBeNull()
    expect(secondBlock).not.toBe(firstBlock)
  })
})
