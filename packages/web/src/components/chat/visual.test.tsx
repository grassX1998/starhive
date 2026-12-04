import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CHAT_UI } from '../../copy'
import type { ChatItem, ChatToolItem } from '../../state/chatStore'
import { hasMathSyntax, MarkdownView } from './MarkdownView'
import { MessageList } from './MessageList'
import { ReasoningBlock } from './ReasoningBlock'
import { ToolCard } from './ToolCard'
import {
  inferToolKind,
  parseExitCode,
  resolveToolFilePath,
  shortenDisplayPath,
  splitDisplayPath,
  toolCommand,
  toolTarget,
} from './toolKind'

function tool(overrides: Partial<ChatToolItem> = {}): ChatToolItem {
  return {
    kind: 'tool',
    id: 'tool-1',
    toolId: 'toolu_1',
    name: 'Read',
    status: 'succeeded',
    summary: '读取 packages/web/src/chat.css',
    ...overrides,
  }
}

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard')
})

describe('代码块', () => {
  it('显示语言标签并渲染语法高亮', async () => {
    const { container } = render(<MarkdownView text={'```ts\nconst answer = 42\n```'} />)
    expect(container.querySelector('.ccode-lang')?.textContent).toBe('ts')
    await waitFor(() => {
      expect(container.querySelector('.hljs-keyword')?.textContent).toBe('const')
      expect(container.querySelector('.hljs-number')?.textContent).toBe('42')
    })
  })

  it('一键复制调用剪贴板并给出成功提示，再恢复原文案', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    render(<MarkdownView text={'```bash\npnpm test\n```'} />)

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.codeCopy }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('pnpm test'))
    expect(await screen.findByRole('button', { name: CHAT_UI.codeCopied })).toBeInTheDocument()
  })

  it('Async Clipboard 权限被拒或不可用时自动回退 execCommand 复制成功，全部失败才提示复制失败', async () => {
    const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand')
    const writeText = vi.fn().mockRejectedValue(new DOMException('Denied', 'NotAllowedError'))
    const execCommand = vi.fn().mockReturnValue(true)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true })
    try {
      const { unmount } = render(<MarkdownView text={'```bash\nscutil --proxy\n```'} />)

      fireEvent.click(screen.getByRole('button', { name: CHAT_UI.codeCopy }))
      await waitFor(() => expect(execCommand).toHaveBeenCalledWith('copy'))
      expect(await screen.findByRole('button', { name: CHAT_UI.codeCopied })).toBeInTheDocument()
      unmount()

      Reflect.deleteProperty(navigator, 'clipboard')
      execCommand.mockReturnValue(false)
      render(<MarkdownView text={'```bash\necho fail\n```'} />)
      fireEvent.click(screen.getByRole('button', { name: CHAT_UI.codeCopy }))
      expect(await screen.findByRole('button', { name: CHAT_UI.codeCopyFailed })).toBeInTheDocument()
    } finally {
      if (originalExecCommand === undefined) Reflect.deleteProperty(document, 'execCommand')
      else Object.defineProperty(document, 'execCommand', originalExecCommand)
    }
  })

  it('没有语言标注时仍显示纯文本标签与复制按钮', () => {
    render(<MarkdownView text={'```\nplain text\n```'} />)
    expect(screen.getByText(CHAT_UI.codePlain)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: CHAT_UI.codeCopy })).toBeInTheDocument()
  })
})

describe('数学公式', () => {
  it('hasMathSyntax 忽略环境变量、价格与代码片段，仅识别真实公式', () => {
    expect(hasMathSyntax('$PATH')).toBe(false)
    expect(hasMathSyntax('售价 $10 到 $20 元')).toBe(false)
    expect(hasMathSyntax('行内代码 `$x$` 不加载 KaTeX')).toBe(false)
    expect(hasMathSyntax('```sh\necho $x$\n```')).toBe(false)
    expect(hasMathSyntax('质能方程 $E = mc^2$')).toBe(true)
    expect(hasMathSyntax('$x$')).toBe(true)
    expect(hasMathSyntax('$$\n\\int_0^1 x^2\\,dx\n$$')).toBe(true)
  })

  it('按需加载后渲染行内与块级 KaTeX', async () => {
    const { container } = render(
      <MarkdownView text={'质能方程 $E = mc^2$\n\n$$\n\\int_0^1 x^2\\,dx\n$$'} />,
    )
    await waitFor(() => expect(container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(2), {
      timeout: 5000,
    })
    expect(container.querySelector('.katex-display')).not.toBeNull()
  })
})

describe('思考块', () => {
  it('有正文时显示「思考了 N 秒」并可展开', () => {
    render(<ReasoningBlock text="先看会话刷新" draft={false} durationMs={6200} />)
    const label = screen.getByRole('button', { name: new RegExp(CHAT_UI.reasoned(6)) })
    expect(label).toBeInTheDocument()
    fireEvent.click(label)
    expect(screen.getByText('先看会话刷新')).toBeInTheDocument()
  })

  it('没有正文时只显示标签，不可展开', () => {
    render(<ReasoningBlock text="   " draft={false} durationMs={3000} />)
    expect(screen.getByText(CHAT_UI.reasoned(3))).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('生成中显示「正在思考…」', () => {
    render(<ReasoningBlock text="" draft durationMs={2000} />)
    expect(screen.getByText(CHAT_UI.thinking)).toBeInTheDocument()
    expect(screen.queryByText(CHAT_UI.reasoned(2))).toBeNull()
  })
})

describe('工具卡类型', () => {
  it('按工具名推断类型', () => {
    expect(inferToolKind('Bash')).toBe('shell')
    expect(inferToolKind('Shell')).toBe('shell')
    expect(inferToolKind('Read')).toBe('read')
    expect(inferToolKind('Grep')).toBe('search')
    expect(inferToolKind('Glob')).toBe('search')
    expect(inferToolKind('webfetch')).toBe('web')
    expect(inferToolKind('NotebookEdit')).toBe('write')
    expect(inferToolKind('mcp__github__search_issues')).toBe('other')
  })

  it('从参数与输出解析命令、目标和退出码', () => {
    expect(toolCommand({ summary: '运行命令 pnpm test', input: 'pnpm test' })).toBe('pnpm test')
    expect(toolCommand({ summary: '运行命令 ls', input: '{"command":"ls -la"}' })).toBe('ls -la')
    expect(toolTarget({ summary: '读取文件', input: '{"file_path":"/r/a.ts"}' })).toBe('/r/a.ts')
    expect(toolTarget({ summary: '搜索 useSession', input: '{"pattern":"useSession"}' })).toBe('useSession')
    expect(parseExitCode('done', 'exit code 2')).toBe(2)
    expect(parseExitCode('没有退出码')).toBeUndefined()
  })

  it('shell 卡展开后显示命令与退出状态，输出等宽', () => {
    render(
      <ToolCard
        item={tool({
          name: 'Bash',
          summary: '运行命令 pnpm test',
          input: 'pnpm test',
          output: 'Test Files  2 passed (2)\nexit code 1',
          status: 'failed',
        })}
      />,
    )
    expect(screen.getByText('失败 · 退出码 1')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /运行命令 pnpm test/ }))
    expect(screen.getByText('pnpm test')).toBeInTheDocument()
    expect(screen.getByText(/Test Files 2 passed/)).toBeInTheDocument()
  })

  it('读文件 / 搜索卡用分组列表样式，未知工具带标签', () => {
    const { container, rerender } = render(<ToolCard item={tool()} />)
    fireEvent.click(screen.getByRole('button', { name: /读取 packages/ }))
    expect(container.querySelector('.ctool-li .ckind')?.textContent).toBe(CHAT_UI.toolRead)
    expect(container.querySelector('.ctool-li .p')?.textContent).toBe('读取 packages/web/src/chat.css')

    rerender(<ToolCard item={tool({ name: 'mcp__github__search_issues', summary: '调用工具 search_issues' })} />)
    expect(screen.getByText(CHAT_UI.toolUnknown)).toBeInTheDocument()
  })

  it('连续读 / 搜调用合并为分组卡', () => {
    const items: ChatItem[] = [
      tool({ id: 'read-1', name: 'Read', summary: '读取 a.ts', input: '{"file_path":"a.ts"}' }),
      tool({ id: 'read-2', name: 'Read', summary: '读取 b.ts', input: '{"file_path":"b.ts"}' }),
      tool({ id: 'search-1', name: 'Grep', summary: '搜索 refresh', input: '{"pattern":"refresh"}' }),
    ]
    render(<MessageList items={items} />)
    expect(screen.getByText(CHAT_UI.toolGroupSummary(2, 1))).toBeInTheDocument()
    expect(screen.queryByText('读取 a.ts')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: new RegExp(CHAT_UI.toolGroupSummary(2, 1)) }))
    expect(screen.getByText('a.ts')).toBeInTheDocument()
    expect(screen.getByText('refresh')).toBeInTheDocument()
  })

  it('连续运行命令 / 读文件 / 搜索合并为分组卡，展开后可逐条查看命令输出', () => {
    expect(inferToolKind('unknown', '运行命令 pnpm test')).toBe('shell')
    expect(inferToolKind('unknown', '读取文件 a.ts')).toBe('read')

    const items: ChatItem[] = [
      tool({
        id: 'cmd-1',
        name: 'run_command',
        summary: '运行命令 git status',
        input: '{"CommandLine":"git status"}',
        output: 'On branch chat-parity',
      }),
      tool({
        id: 'read-1',
        name: 'read_file',
        summary: '读取文件 src/App.tsx',
        input: '{"Path":"src/App.tsx"}',
        output: 'export function App() {}',
      }),
      tool({
        id: 'cmd-2',
        name: 'Bash',
        summary: '运行命令 pnpm typecheck',
        input: '{"command":"pnpm typecheck"}',
        output: 'Done in 2s',
      }),
    ]
    render(<MessageList items={items} />)
    const summary = CHAT_UI.toolGroupSummary(1, 0, 2)
    expect(screen.getByText(summary)).toBeInTheDocument()
    expect(screen.queryByText('On branch chat-parity')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: new RegExp(summary) }))
    const cmdRow = screen.getByRole('button', { name: /git status/ })
    expect(cmdRow).toBeInTheDocument()
    fireEvent.click(cmdRow)
    expect(screen.getByText('On branch chat-parity')).toBeInTheDocument()
  })

  it('连续写文件 / 修改文件（含中间穿插的 file_diff）合并为分组卡，展开后可看改动并跳转编辑器', () => {
    const onOpenDiff = vi.fn()
    const items: ChatItem[] = [
      tool({
        id: 'w-1',
        toolId: 'w-1',
        name: 'write_file',
        toolKind: 'write',
        summary: '写入文件 src/a.ts',
        input: '{"Path":"src/a.ts"}',
      }),
      {
        kind: 'diff',
        id: 'd-1',
        path: 'src/a.ts',
        added: 12,
        removed: 0,
        patch: '+export const a = 1',
      },
      tool({
        id: 'e-1',
        toolId: 'e-1',
        name: 'edit_file',
        toolKind: 'edit',
        summary: '修改文件 src/b.ts',
        input: '{"Path":"src/b.ts"}',
      }),
      {
        kind: 'diff',
        id: 'd-2',
        path: 'src/b.ts',
        added: 3,
        removed: 1,
        patch: '-old\n+new',
      },
    ]
    render(<MessageList items={items} v3 onOpenDiff={onOpenDiff} />)
    const summary = CHAT_UI.toolGroupSummary(0, 0, 0, 1, 1)
    expect(screen.getByText(summary)).toBeInTheDocument()
    expect(screen.queryByText('+export const a = 1')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: new RegExp(summary) }))
    expect(screen.getByText('+12')).toBeInTheDocument()
    expect(screen.getByText('-1')).toBeInTheDocument()

    const editRow = screen.getByRole('button', { name: /src\/b\.ts/ })
    fireEvent.click(editRow)
    expect(screen.getByText('+new')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.diffOpen }))
    expect(onOpenDiff).toHaveBeenCalledWith('src/b.ts')
  })

  it('读写文件路径按 cwd/home 缩短并拆出文件名优先显示，无详情的读取行可直接点击打开文件', () => {
    expect(
      shortenDisplayPath(
        '/home/u/projects/starhive/packages/web/src/App.tsx',
        '/home/u/projects/starhive',
        '/home/u',
      ),
    ).toBe('packages/web/src/App.tsx')
    expect(
      shortenDisplayPath('/home/u/.config/starhive/config.json', '/home/u/projects/starhive', '/home/u'),
    ).toBe('~/.config/starhive/config.json')
    expect(shortenDisplayPath('/etc/hosts', '/home/u/projects/starhive', '/home/u')).toBe('/etc/hosts')
    expect(splitDisplayPath('packages/web/src/App.tsx')).toEqual({
      dir: 'packages/web/src',
      name: 'App.tsx',
    })
    expect(splitDisplayPath('App.tsx')).toBeNull()
    expect(resolveToolFilePath('src/App.tsx', '/home/u/projects/starhive', '/home/u')).toBe(
      '/home/u/projects/starhive/src/App.tsx',
    )

    const onOpenFile = vi.fn()
    const items: ChatItem[] = [
      tool({
        id: 'r-1',
        toolId: 'r-1',
        name: 'read_file',
        toolKind: 'read',
        summary: '读取文件 /home/u/projects/starhive/packages/web/src/components/chat/ToolGroup.tsx',
        detail: { path: '/home/u/projects/starhive/packages/web/src/components/chat/ToolGroup.tsx' },
      }),
      tool({
        id: 'r-2',
        toolId: 'r-2',
        name: 'read_file',
        toolKind: 'read',
        summary: '读取文件 /home/u/.local/share/starhive/state.json',
        detail: { path: '/home/u/.local/share/starhive/state.json' },
      }),
      tool({
        id: 'e-1',
        toolId: 'e-1',
        name: 'edit_file',
        toolKind: 'edit',
        summary: '修改文件 /home/u/projects/starhive/packages/web/src/App.tsx',
        detail: {
          path: '/home/u/projects/starhive/packages/web/src/App.tsx',
          added: 4,
          removed: 1,
        },
      }),
    ]
    const { container } = render(
      <MessageList
        items={items}
        v3
        cwd="/home/u/projects/starhive"
        deviceHome="/home/u"
        onOpenFile={onOpenFile}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /读取 2 个文件，修改 1 处文件/ }))

    const rows = container.querySelectorAll('.ctool-li .p-path')
    expect(rows).toHaveLength(3)
    expect(rows[0]?.getAttribute('title')).toBe(
      '/home/u/projects/starhive/packages/web/src/components/chat/ToolGroup.tsx',
    )
    expect(rows[0]?.querySelector('.p-dir')?.textContent).toBe('packages/web/src/components/chat')
    expect(rows[0]?.querySelector('.p-name')?.textContent).toBe('ToolGroup.tsx')
    expect(rows[1]?.querySelector('.p-dir')?.textContent).toBe('~/.local/share/starhive')
    expect(rows[1]?.querySelector('.p-name')?.textContent).toBe('state.json')
    // 编辑行路径不再拼接纯文本 "+4 -1"，改为独立的 cdiff-stat 徽标
    expect(rows[2]?.querySelector('.p-name')?.textContent).toBe('App.tsx')
    expect(screen.getByText('+4')).toBeInTheDocument()
    expect(screen.getByText('-1')).toBeInTheDocument()

    // 点击没有展开详情的读取行直接打开文件
    fireEvent.click(screen.getByRole('button', { name: /packages\/web\/src\/components\/chat\/ToolGroup\.tsx/ }))
    expect(onOpenFile).toHaveBeenCalledWith(
      '/home/u/projects/starhive/packages/web/src/components/chat/ToolGroup.tsx',
    )
  })

  it('单条 ToolCard 的读写标题与详情路径同样按 cwd 缩短并保留文件名', () => {
    const { container } = render(
      <MessageList
        items={[
          tool({
            id: 'single-read',
            toolId: 'single-read',
            name: 'read_file',
            toolKind: 'read',
            summary: '读取文件 /home/u/projects/starhive/packages/web/src/components/chat/ToolCard.tsx',
            detail: { path: '/home/u/projects/starhive/packages/web/src/components/chat/ToolCard.tsx' },
          }),
        ]}
        v3
        cwd="/home/u/projects/starhive"
        deviceHome="/home/u"
      />,
    )
    const title = container.querySelector('.ctool-title.p-path')
    expect(title?.querySelector('.p-prefix')?.textContent).toBe('读取文件')
    expect(title?.querySelector('.p-dir')?.textContent).toBe('packages/web/src/components/chat')
    expect(title?.querySelector('.p-name')?.textContent).toBe('ToolCard.tsx')
    expect(title?.getAttribute('title')).toBe(
      '读取文件 /home/u/projects/starhive/packages/web/src/components/chat/ToolCard.tsx',
    )
  })
})

describe('MessageList 思考时长', () => {
  it('实时到达的思考块结束后显示估算秒数', async () => {
    const draftItem: ChatItem = { kind: 'reasoning', id: 'r-1', text: '先看', draft: true }
    const { rerender } = render(<MessageList items={[draftItem]} />)
    expect(screen.getByText(CHAT_UI.thinking)).toBeInTheDocument()

    const finished: ChatItem = { kind: 'reasoning', id: 'r-1', text: '先看会话刷新逻辑', draft: false }
    rerender(<MessageList items={[finished]} />)
    const label = await waitFor(() => screen.getByRole('button', { name: /思考了 \d+ 秒/ }))
    expect(label).toBeInTheDocument()
  })
})
