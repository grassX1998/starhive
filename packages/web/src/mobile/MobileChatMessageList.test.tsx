import type { ChatCatalogFeature } from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { CHAT_UI } from '../copy'
import type { BlobLoader } from '../components/chat/ToolBlobOutput'
import type { ChatItem, ChatToolItem } from '../state/chatStore'
import { MobileChatMessageList } from './MobileChatMessageList'

const FEATURES_V3 = new Set<ChatCatalogFeature>(['reasoningEnd', 'subagents', 'toolOutput'])

function tool(overrides: Partial<ChatToolItem> = {}): ChatToolItem {
  return {
    kind: 'tool',
    id: 'tool-1',
    toolId: 'tool-1',
    name: 'run_command',
    toolKind: 'shell',
    status: 'succeeded',
    summary: '运行命令 git status',
    input: '{"command":"git status"}',
    output: 'nothing to commit',
    ...overrides,
  }
}

describe('MobileChatMessageList 工作块自动合并与交互', () => {
  it('将连续思考与 run_command 合并为 .cwork 双栏卡片，支持展开查看命令摘要与 $ cmd 输出', () => {
    const items: ChatItem[] = [
      { kind: 'user', id: 'u1', text: '排查目标持仓逻辑' },
      { kind: 'reasoning', id: 'r1', text: '先检查目标路由', draft: false, durationMs: 4_000 },
      tool({
        id: 't1',
        toolId: 't1',
        summary: '运行命令 ls -la',
        input: '{"command":"ls -la"}',
        output: 'src/index.ts',
      }),
      { kind: 'reasoning', id: 'r2', text: '再核对测试结果', draft: false, durationMs: 8_000 },
      tool({
        id: 't2',
        toolId: 't2',
        summary: '运行命令 pnpm test',
        input: '{"command":"pnpm test"}',
        output: '12 passed',
      }),
      { kind: 'assistant', id: 'a1', text: '已完成排查。', draft: false },
    ]

    const { container } = render(
      <MobileChatMessageList items={items} v3 features={FEATURES_V3} cwd="/repo" />,
    )

    expect(screen.getByTestId('mobile-user-msg')).toHaveTextContent('排查目标持仓逻辑')
    expect(screen.getByTestId('mobile-assistant-msg')).toHaveTextContent('已完成排查。')
    expect(container.querySelectorAll('.cwork')).toHaveLength(1)

    // 上栏思考组汇总
    const reasonBtn = screen.getByRole('button', { name: /思考 2 轮 · 共 12 秒/ })
    fireEvent.click(reasonBtn)
    expect(screen.getByText('先检查目标路由')).toBeInTheDocument()
    expect(screen.getByText('再核对测试结果')).toBeInTheDocument()

    // 下栏工具组汇总：运行 2 条命令
    const toolSummary = CHAT_UI.toolGroupSummary(0, 0, 2, 0, 0, 0, 0)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(toolSummary) }))
    expect(screen.getByText('ls -la')).toBeInTheDocument()
    expect(screen.getByText('pnpm test')).toBeInTheDocument()

    // 展开单条命令查看 $ cmd 与输出
    fireEvent.click(screen.getByRole('button', { name: /pnpm test/ }))
    expect(screen.getByText(/12 passed/)).toBeInTheDocument()
    expect(container.querySelector('.cterm .cterm-cmd')?.textContent).toBe('pnpm test')
  })

  it('运行中 shell 独立露出不切碎聚合，且失败工具标红计数与 .has-err 高亮', () => {
    const items: ChatItem[] = [
      { kind: 'reasoning', id: 'r1', text: '分析错误日志', draft: false, durationMs: 3_000 },
      tool({
        id: 't1',
        toolId: 't1',
        status: 'failed',
        summary: '运行命令 curl /health',
        input: '{"command":"curl /health"}',
        output: 'exit code 7',
      }),
      tool({
        id: 't2',
        toolId: 't2',
        status: 'succeeded',
        summary: '运行命令 ps aux',
        input: '{"command":"ps aux"}',
        output: 'node',
      }),
      tool({
        id: 'cmd-live',
        toolId: 'cmd-live',
        status: 'running',
        summary: '运行命令 pnpm dev',
        input: '{"command":"pnpm dev"}',
      }),
    ]

    const { container } = render(
      <MobileChatMessageList items={items} v3 features={FEATURES_V3} />,
    )

    expect(container.querySelectorAll('.cwork')).toHaveLength(1)
    expect(container.querySelector('.ctool-group.has-err')).not.toBeNull()
    expect(screen.getByText(CHAT_UI.toolGroupFailed(1))).toHaveClass('ctool-status', 'err')
    // 运行中 shell 独立露出在工作块外
    const liveCard = container.querySelector('[data-tool-id="cmd-live"]')
    expect(liveCard).not.toBeNull()
    expect(liveCard?.closest('.cwork')).toBeNull()
  })

  it('单条工具手动展开后流式升组保活展开态，支持 loadBlob 与配对 diff 打开', async () => {
    const loadBlob = vi.fn<BlobLoader>().mockResolvedValue('FULL_BLOB_OUTPUT')
    const onOpenDiff = vi.fn()
    const t1 = tool({
      id: 't1',
      toolId: 't1',
      name: 'write_file',
      toolKind: 'write',
      summary: '修改 src/app.ts',
      input: '{"path":"src/app.ts"}',
      outputRef: { blobId: 'blob-1', bytes: 128, sha256: 'a'.repeat(64), mime: 'text/plain' },
    })
    const diffItem: ChatItem = {
      kind: 'diff',
      id: 'd1',
      path: 'src/app.ts',
      added: 5,
      removed: 1,
      patch: '+const ok = true',
    }
    const t2 = tool({
      id: 't2',
      toolId: 't2',
      name: 'run_command',
      toolKind: 'shell',
      summary: '运行命令 pnpm test',
      input: '{"command":"pnpm test"}',
      output: 'ok',
    })

    const { container, rerender } = render(
      <MobileChatMessageList
        items={[t1, diffItem]}
        v3
        features={FEATURES_V3}
        loadBlob={loadBlob}
        onOpenDiff={onOpenDiff}
      />,
    )

    // 先手动展开单条工具并触发 loadBlob
    fireEvent.click(container.querySelector('.ctool-head')!)
    await waitFor(() => expect(loadBlob).toHaveBeenCalledTimes(1))
    expect(screen.getByText('FULL_BLOB_OUTPUT')).toBeInTheDocument()

    // 流式追加第 2 条工具：升组后 ToolGroup 保持展开，且 t1 明细与配对 diff 保持可见
    rerender(
      <MobileChatMessageList
        items={[t1, diffItem, t2]}
        v3
        features={FEATURES_V3}
        loadBlob={loadBlob}
        onOpenDiff={onOpenDiff}
      />,
    )
    expect(container.querySelectorAll('.ctool-group.open')).toHaveLength(1)
    expect(await screen.findByText('FULL_BLOB_OUTPUT')).toBeInTheDocument()

    // 点击配对 diff 打开按钮触发 onOpenDiff
    const openDiffBtn = screen.getByRole('button', { name: CHAT_UI.diffOpen })
    fireEvent.click(openDiffBtn)
    expect(onOpenDiff).toHaveBeenCalledWith('src/app.ts')
  })
})
