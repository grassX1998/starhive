import type { ChatCatalogFeature } from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { CHAT_UI } from '../../copy'
import { MobileChatMessageItem } from '../../mobile/MobileChatMessageItem'
import type { ChatItem, ChatToolItem } from '../../state/chatStore'
import { MessageList, computeVisualBlockStarts } from './MessageList'
import type { BlobLoader } from './ToolBlobOutput'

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

const FEATURES_V3 = new Set<ChatCatalogFeature>(['reasoningEnd', 'subagents', 'toolOutput'])

describe('工作段聚合（思考上栏 + 工具下栏）', () => {
  it('把两段可见消息之间交错的多轮思考与多种工具调用聚合为上/下两栏，并在正文回复后重新分段', () => {
    const items: ChatItem[] = [
      { kind: 'reasoning', id: 'r1', text: '第一轮思路', draft: false, durationMs: 14_000 },
      tool({ id: 't1', toolId: 't1', name: 'Read', toolKind: 'read', input: '{"file_path":"a.ts"}' }),
      { kind: 'reasoning', id: 'r2', text: '第二轮深入分析', draft: false, durationMs: 111_000 },
      tool({ id: 't2', toolId: 't2', name: 'Bash', toolKind: 'shell', input: '{"command":"pnpm test"}', output: 'ok' }),
      tool({ id: 't3', toolId: 't3', name: 'Read', toolKind: 'read', input: '{"file_path":"b.ts"}' }),
      tool({ id: 't4', toolId: 't4', name: 'webfetch', toolKind: 'web', input: '{"url":"https://example.com"}' }),
      tool({
        id: 't5',
        toolId: 't5',
        name: 'mcp__gh__issues',
        toolKind: 'other',
        summary: '查询 issue',
        input: '{"repo":"starhive"}',
        output: '[]',
      }),
      { kind: 'assistant', id: 'a1', text: '第一阶段结论', draft: false },
      { kind: 'reasoning', id: 'r3', text: '第二阶段思考', draft: false, durationMs: 3_000 },
      tool({ id: 't6', toolId: 't6', name: 'Read', toolKind: 'read', input: '{"file_path":"c.ts"}' }),
    ]

    expect(computeVisualBlockStarts(items, true, true, true)).toEqual([0, 7, 8])

    const { container } = render(<MessageList items={items} v3 features={FEATURES_V3} />)
    expect(container.querySelectorAll('.cwork')).toHaveLength(2)

    // 第一段上栏：2 轮共 125 秒 -> 2 分 5 秒
    const reasonBtn = screen.getByRole('button', { name: /思考 2 轮 · 共 2 分 5 秒/ })
    expect(reasonBtn).toBeInTheDocument()
    fireEvent.click(reasonBtn)
    expect(screen.getByText('第 1 轮 · 14 秒')).toBeInTheDocument()
    expect(screen.getByText('第一轮思路')).toBeInTheDocument()
    expect(screen.getByText('第 2 轮 · 1 分 51 秒')).toBeInTheDocument()
    expect(screen.getByText('第二轮深入分析')).toBeInTheDocument()

    // 第一段下栏：1 命令 + 2 读取 + 1 网页 + 1 其他工具
    const expectedTools = CHAT_UI.toolGroupSummary(2, 0, 1, 0, 0, 1, 1)
    const toolBtn = screen.getByRole('button', { name: new RegExp(expectedTools) })
    expect(toolBtn).toBeInTheDocument()
    fireEvent.click(toolBtn)
    expect(screen.getByText('a.ts')).toBeInTheDocument()
    expect(screen.getByText('https://example.com')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /查询 issue/ }))
    expect(screen.getByText('{"repo":"starhive"}')).toBeInTheDocument()

    // 第二段只有 1 轮思考 + 1 条工具，不显示冗余「1 轮」
    expect(screen.getByText('思考了 3 秒')).toBeInTheDocument()
    expect(screen.getByText('第一阶段结论')).toBeInTheDocument()
  })

  it('思考进行中显示当前轮次；失败工具标红计数；运行中命令独立露出但不切碎聚合', () => {
    const items: ChatItem[] = [
      { kind: 'reasoning', id: 'r1', text: '先查日志', draft: false, durationMs: 5_000 },
      tool({ id: 't1', toolId: 't1', name: 'Read', toolKind: 'read', status: 'failed', summary: '读取 missing.ts' }),
      { kind: 'reasoning', id: 'r2', text: '继续分析', draft: true, durationMs: 2_000 },
      tool({ id: 't2', toolId: 't2', name: 'Read', toolKind: 'read', summary: '读取 ok.ts' }),
      tool({
        id: 'cmd-run',
        toolId: 'cmd-run',
        name: 'Bash',
        toolKind: 'shell',
        status: 'running',
        summary: '运行命令 pnpm test',
      }),
    ]

    const { container } = render(<MessageList items={items} v3 features={FEATURES_V3} />)
    expect(container.querySelectorAll('.cwork')).toHaveLength(1)
    expect(screen.getByText(/正在思考（第 2 轮 · 已用 7 秒）/)).toBeInTheDocument()
    expect(screen.getByText(CHAT_UI.toolGroupFailed(1))).toHaveClass('ctool-status', 'err')
    // 运行中命令保留为独立卡片露出
    expect(container.querySelector('[data-tool-id="cmd-run"]')).not.toBeNull()
  })

  it('子代理与委派工具作为自然边界拆分独立卡片，不混入思考与普通工具折叠块', () => {
    const items: ChatItem[] = [
      { kind: 'reasoning', id: 'r1', text: '先查日志', draft: false, durationMs: 5_000 },
      tool({ id: 't1', toolId: 't1', name: 'Read', toolKind: 'read', summary: '读取 a.ts' }),
      tool({
        id: 'agent-1',
        toolId: 'agent-1',
        name: 'Agent',
        toolKind: 'task',
        childRef: 'sess:child1',
        summary: '子代理排查',
      }),
      { kind: 'reasoning', id: 'r2', text: '汇总子代理结论', draft: false, durationMs: 2_000 },
      tool({ id: 't2', toolId: 't2', name: 'Read', toolKind: 'read', summary: '读取 b.ts' }),
    ]

    expect(computeVisualBlockStarts(items, true, true, true)).toEqual([0, 2, 3])
    const { container } = render(<MessageList items={items} v3 features={FEATURES_V3} />)
    const log = container.querySelector('.cmessages')
    expect(log?.children).toHaveLength(3)
    expect(log?.children[0]?.classList.contains('cwork')).toBe(true)
    expect(log?.children[1]?.classList.contains('cdeleg')).toBe(true)
    expect(log?.children[1]?.getAttribute('data-tool-id')).toBe('agent-1')
    expect(log?.children[2]?.classList.contains('cwork')).toBe(true)
  })

  it('传入 focusTarget 时自动展开包含目标工具的折叠分组，且手动收起后不再因列表刷新强制弹开', () => {
    const items: ChatItem[] = [
      tool({ id: 't1', toolId: 'tool-a', name: 'Read', toolKind: 'read', input: '{"file_path":"a.ts"}' }),
      tool({ id: 't2', toolId: 'tool-b', name: 'Read', toolKind: 'read', input: '{"file_path":"b.ts"}' }),
    ]
    const { container, rerender } = render(<MessageList items={items} v3 />)
    expect(container.querySelector('[data-tool-id="tool-b"]')).toBeNull()

    rerender(<MessageList items={items} v3 focusTarget={{ toolId: 'tool-b', seq: 1 }} />)
    expect(container.querySelector('[data-tool-id="tool-b"]')).not.toBeNull()

    const head = container.querySelector('.ctool-group > .ctool-head')
    expect(head).not.toBeNull()
    fireEvent.click(head!)
    expect(container.querySelector('[data-tool-id="tool-b"]')).toBeNull()

    // 后续产生新的数组引用或新增条目，同一次 seq=1 的 focusTarget 不再把组强行打开。
    const updatedItems = [
      ...items,
      tool({ id: 't3', toolId: 'tool-c', name: 'Read', toolKind: 'read', input: '{"file_path":"c.ts"}' }),
    ]
    rerender(<MessageList items={updatedItems} v3 focusTarget={{ toolId: 'tool-b', seq: 1 }} />)
    expect(container.querySelector('[data-tool-id="tool-b"]')).toBeNull()

    // 再次点击定位产生新的 seq=2 时重新展开。
    rerender(<MessageList items={updatedItems} v3 focusTarget={{ toolId: 'tool-b', seq: 2 }} />)
    expect(container.querySelector('[data-tool-id="tool-b"]')).not.toBeNull()
  })

  it('子代理父卡被窗口化或历史分页裁剪掉时，其子工具调用不泄漏到主消息流，也不打断主代理工具聚合', () => {
    const items: ChatItem[] = [
      tool({ id: 'm1', toolId: 'm1', name: 'Read', toolKind: 'read', summary: '读取 main-1.ts' }),
      tool({
        id: 'c1',
        toolId: 'c1',
        parentId: 'missing-parent',
        name: 'Read',
        toolKind: 'read',
        summary: '读取 sub-1.ts',
      }),
      tool({
        id: 'c2',
        toolId: 'c2',
        parentId: 'missing-parent',
        name: 'Read',
        toolKind: 'read',
        summary: '读取 sub-2.ts',
      }),
      tool({ id: 'm2', toolId: 'm2', name: 'Read', toolKind: 'read', summary: '读取 main-2.ts' }),
      { kind: 'assistant', id: 'a1', text: '接下来等子代理完成', draft: false },
      tool({
        id: 'c3',
        toolId: 'c3',
        parentId: 'missing-parent',
        name: 'Read',
        toolKind: 'read',
        summary: '读取 sub-3.ts',
      }),
      tool({
        id: 'c4',
        toolId: 'c4',
        parentId: 'missing-parent',
        name: 'Read',
        toolKind: 'read',
        summary: '读取 sub-4.ts',
      }),
    ]

    expect(computeVisualBlockStarts(items, true, true, true)).toEqual([0, 4])

    const { container } = render(<MessageList items={items} v3 features={FEATURES_V3} />)
    // 两条主代理读取跨过交错的子代理调用被聚合为 1 个 ToolGroup
    expect(container.querySelectorAll('.ctool-group')).toHaveLength(1)
    expect(screen.getByText(CHAT_UI.toolGroupSummary(2, 0, 0, 0, 0, 0, 0))).toBeInTheDocument()
    // 父卡缺失的子代理调用绝不作为独立卡片泄漏在主消息流里
    expect(screen.queryByText('读取 sub-1.ts')).not.toBeInTheDocument()
    expect(screen.queryByText('读取 sub-3.ts')).not.toBeInTheDocument()
    expect(container.querySelector('[data-tool-id="c3"]')).toBeNull()
    expect(container.querySelector('[data-tool-id="c4"]')).toBeNull()
  })

  it('父子代理卡片展开后，内部连续的普通子工具调用也会聚合成 ToolGroup', () => {
    const items: ChatItem[] = [
      tool({
        id: 'p1',
        toolId: 'p1',
        name: 'subagent',
        toolKind: 'task',
        summary: 'designer：Mars 授权弹窗交互说明',
        detail: { description: 'Mars 授权弹窗交互说明', subagentType: 'designer' },
      }),
      tool({
        id: 'c1',
        toolId: 'c1',
        parentId: 'p1',
        name: 'read',
        toolKind: 'read',
        summary: '读取文件 a.ts',
        detail: { path: 'a.ts' },
      }),
      tool({
        id: 'c2',
        toolId: 'c2',
        parentId: 'p1',
        name: 'read',
        toolKind: 'read',
        summary: '读取文件 b.ts',
        detail: { path: 'b.ts' },
      }),
      tool({
        id: 'c3',
        toolId: 'c3',
        parentId: 'p1',
        name: 'grep',
        toolKind: 'search',
        summary: '搜索 Scope',
        detail: { pattern: 'Scope' },
      }),
    ]

    const { container } = render(<MessageList items={items} v3 features={FEATURES_V3} />)
    expect(container.querySelector('.ctool-children')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /designer：Mars 授权弹窗交互说明/ }))
    const childrenBox = container.querySelector('.ctool-children')
    expect(childrenBox).not.toBeNull()
    expect(childrenBox?.querySelectorAll('.ctool-group')).toHaveLength(1)
    expect(screen.getByText(CHAT_UI.toolGroupSummary(2, 1, 0, 0, 0, 0, 0))).toBeInTheDocument()
  })

  it('update_steps 作为紧凑独立步骤条渲染（不被吞进 ToolGroup），支持五态展开、v3 inputRef 懒加载与移动端渲染', async () => {
    const stepsInput = JSON.stringify({
      steps: [
        { title: '调研源码', status: 'done' },
        { title: '实现修复', status: 'in_progress' },
        { title: '跳过旧逻辑', status: 'skipped' },
        { title: '失败检查', status: 'failed' },
        { title: '提交 PR', status: 'pending' },
      ],
    })
    const items: ChatItem[] = [
      tool({ id: 'r1', toolId: 'r1', name: 'Read', toolKind: 'read', summary: '读取 a.ts' }),
      tool({ id: 'r2', toolId: 'r2', name: 'Read', toolKind: 'read', summary: '读取 b.ts' }),
      tool({
        id: 'steps-1',
        toolId: 'steps-1',
        name: 'update_steps',
        toolKind: undefined, // 兼容历史消息（无 kind，仅按 name 兜底）
        status: 'succeeded',
        summary: '调用工具 update_steps',
        input: stepsInput,
      }),
      tool({ id: 'r3', toolId: 'r3', name: 'Read', toolKind: 'read', summary: '读取 c.ts' }),
    ]

    const { container } = render(<MessageList items={items} v3 features={FEATURES_V3} />)
    expect(container.querySelectorAll('.csteps')).toHaveLength(1)
    expect(screen.getByText('执行步骤 · 1/5 · 实现修复')).toBeInTheDocument()
    // 默认折叠，点击展开五态步骤清单
    expect(screen.queryByText('跳过旧逻辑')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /执行步骤 · 1\/5 · 实现修复/ }))
    expect(screen.getByText('调研源码')).toBeInTheDocument()
    expect(screen.getByText('跳过旧逻辑')).toBeInTheDocument()
    expect(screen.getByText('失败检查')).toBeInTheDocument()
    expect(screen.getByText('已跳过')).toBeInTheDocument()
    expect(screen.getByText('待开始')).toBeInTheDocument()

    // v3 inputRef 懒加载
    const loadBlob = vi.fn<BlobLoader>().mockResolvedValue(stepsInput)
    const { container: lazyContainer } = render(
      <MessageList
        items={[
          tool({
            id: 'steps-lazy',
            toolId: 'steps-lazy',
            name: 'update_steps',
            toolKind: 'steps',
            status: 'succeeded',
            summary: '执行步骤 · 1/5',
            inputRef: { blobId: 'blob-steps-1', bytes: 256, sha256: 'c'.repeat(64), mime: 'application/json' },
          }),
        ]}
        v3
        features={FEATURES_V3}
        loadBlob={loadBlob}
      />,
    )
    fireEvent.click(lazyContainer.querySelector('.csteps-head')!)
    await waitFor(() => expect(loadBlob).toHaveBeenCalledTimes(1))

    // 移动端同样使用紧凑步骤条渲染且支持 cancelled 委派中性态
    const { container: mobileContainer } = render(
      <>
        <MobileChatMessageItem item={items[2]!} />
        <MobileChatMessageItem
          item={tool({
            id: 'm-cancel',
            toolId: 'm-cancel',
            name: 'invoke_subagent',
            toolKind: 'task',
            status: 'cancelled',
            summary: '委派子任务 Worker',
          })}
        />
      </>,
    )
    expect(mobileContainer.querySelector('.csteps.compact')).not.toBeNull()
    const mobileDeleg = mobileContainer.querySelector('details[data-tool-id="m-cancel"]')
    expect(mobileDeleg).not.toBeNull()
    expect(mobileDeleg?.hasAttribute('open')).toBe(false)
    expect(mobileDeleg?.textContent).toContain('已结束')
  })

  it('单条工具手动展开后流式升组为 ToolGroup 时保持展开态，手动收起后后续追加不再弹开', () => {
    const t1 = tool({
      id: 't1',
      toolId: 't1',
      name: 'run_command',
      toolKind: 'shell',
      summary: '运行命令 ls -la',
      input: '{"command":"ls -la"}',
      output: 'README.md',
    })
    const t2 = tool({
      id: 't2',
      toolId: 't2',
      name: 'run_command',
      toolKind: 'shell',
      summary: '运行命令 git status',
      input: '{"command":"git status"}',
      output: 'clean',
    })
    const t3 = tool({
      id: 't3',
      toolId: 't3',
      name: 'run_command',
      toolKind: 'shell',
      summary: '运行命令 pwd',
      input: '{"command":"pwd"}',
      output: '/repo',
    })

    const { container, rerender } = render(<MessageList items={[t1]} v3 features={FEATURES_V3} />)
    // 初始为单条 ToolCard，手动展开查看输出
    fireEvent.click(container.querySelector('.ctool-head')!)
    expect(screen.getByText(/README\.md/)).toBeInTheDocument()

    // 流式到达第 2 条工具，升组为 ToolGroup：组与 t1 明细均保持展开
    rerender(<MessageList items={[t1, t2]} v3 features={FEATURES_V3} />)
    expect(container.querySelectorAll('.ctool-group.open')).toHaveLength(1)
    expect(screen.getByText(/README\.md/)).toBeInTheDocument()

    // 手动收起 ToolGroup，再追加第 3 条工具时保持收起
    fireEvent.click(container.querySelector('.ctool-group > .ctool-head')!)
    expect(container.querySelector('.ctool-group.open')).toBeNull()
    rerender(<MessageList items={[t1, t2, t3]} v3 features={FEATURES_V3} />)
    expect(container.querySelector('.ctool-group.open')).toBeNull()
  })
})
