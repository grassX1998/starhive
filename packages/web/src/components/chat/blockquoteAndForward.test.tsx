import type { BotDefinition } from '@starhive/protocol'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  botDraftKey,
  CHAT_DRAFTS_KEY,
  FORWARD_DRAFT_SEPARATOR,
  mergeForwardDraft,
  readChatDraft,
  writeChatDraft,
} from '../../state/persistence'
import {
  extractBlockquoteCopyText,
  isShortSingleLineQuote,
  stripOuterQuotePrefix,
} from './BlockquoteBlock'
import {
  BotForwardContext,
  useBotForwardController,
  type BotForwardContextValue,
} from './BotForwardContext'
import { parseForwardFence } from './ForwardBlock'
import { MarkdownView } from './MarkdownView'

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard')
  window.localStorage.removeItem(CHAT_DRAFTS_KEY)
})

describe('blockquote 源码切片去 > 前缀与短行降噪', () => {
  it('剥离最外层 > 前缀并保留空行、列表、行内代码、链接与内层嵌套 >', () => {
    const raw = [
      '> 第一段包含 `inline()` 和 [文档](https://example.com)',
      '>',
      '> - 列表项 1',
      '>   - 子项 1.1',
      '> > 内层嵌套引用',
    ].join('\n')
    expect(stripOuterQuotePrefix(raw)).toBe(
      [
        '第一段包含 `inline()` 和 [文档](https://example.com)',
        '',
        '- 列表项 1',
        '  - 子项 1.1',
        '> 内层嵌套引用',
      ].join('\n'),
    )
  })

  it('position 缺失时安全回退至纯文本并清理加粗边界哨兵', () => {
    expect(extractBlockquoteCopyText('> 原文', undefined, '\uE000', '处于\uE000 离线 \uE000状态')).toBe(
      '处于离线状态',
    )
    expect(
      extractBlockquoteCopyText(
        '前文\n> 按行回退的引用内容\n后文',
        { start: { line: 2 }, end: { line: 2 } },
        null,
      ),
    ).toBe('按行回退的引用内容')
  })

  it.each([
    { text: '短标注', expected: true },
    { text: 'a b c d e', expected: true },
    { text: '十二个汉字以上的普通引用内容', expected: false },
    { text: '短\n多行', expected: false },
  ])('极短单行判定：$text -> $expected', ({ text, expected }) => {
    expect(isShortSingleLineQuote(text)).toBe(expected)
  })

  it('渲染 MarkdownView：最外层渲染复制按钮、嵌套引用不重复、复制零按钮文案污染且保留代码块', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    const md = [
      '> 处于**离线 (offline) **状态的排查清单：',
      '>',
      '> - 检查 `tailscale status`',
      '> - 查看 [运维文档](https://example.com/ops)',
      '>',
      '> ```bash',
      '> echo "hello"',
      '> ```',
      '>',
      '> > 嵌套引用说明',
    ].join('\n')

    const { container } = render(<MarkdownView text={md} />)
    const copyButtons = screen.getAllByTestId('md-blockquote-copy')
    expect(copyButtons).toHaveLength(1)
    expect(container.querySelector('[data-testid="md-blockquote"]')).toHaveAttribute(
      'data-short-quote',
      'false',
    )

    fireEvent.click(copyButtons[0]!)
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    const copied = writeText.mock.calls[0]?.[0] as string
    expect(copied).toContain('处于**离线 (offline)**状态的排查清单：')
    expect(copied).toContain('- 检查 `tailscale status`')
    expect(copied).toContain('```bash\necho "hello"\n```')
    expect(copied).toContain('> 嵌套引用说明')
    expect(copied).not.toContain('复制')
    expect(copied).not.toMatch(/[\uE000-\uE003]/)
  })

  it('极短单行引用块标记 md-quote-short 以便降噪', () => {
    const { container } = render(<MarkdownView text="> 短注释" />)
    const quote = container.querySelector('[data-testid="md-blockquote"]')
    expect(quote).toHaveAttribute('data-short-quote', 'true')
    expect(quote?.className).toContain('md-quote-short')
  })
})

describe('forward 围栏解析与卡片渲染降级', () => {
  it.each([
    { cls: 'language-forward', meta: 'bot:ops-bot', expected: { targetBotId: 'ops-bot' } },
    { cls: 'language-forward', meta: 'bot:scn_876b00ffe616', expected: { targetBotId: 'scn_876b00ffe616' } },
    { cls: 'language-forward', meta: 'bot:bot:scn_876b00ffe616', expected: { targetBotId: 'bot:scn_876b00ffe616' } },
    { cls: 'language-forward:bot:bot:starhive', meta: undefined, expected: { targetBotId: 'bot:starhive' } },
    {
      cls: 'language-forward',
      meta: 'bot:ProdBot_1 紧急巡检',
      expected: { targetBotId: 'ProdBot_1', label: '紧急巡检' },
    },
    { cls: 'language-forward:bot:sec-bot', meta: undefined, expected: { targetBotId: 'sec-bot' } },
    { cls: 'language-FORWARD:BOT:MixedCase', meta: '备注', expected: { targetBotId: 'MixedCase', label: '备注' } },
    { cls: 'language-forward', meta: '', expected: null },
    { cls: 'language-forward', meta: 'not-a-bot', expected: null },
    { cls: 'language-ts', meta: 'bot:ops-bot', expected: null },
  ])('parseForwardFence($cls, $meta)', ({ cls, meta, expected }) => {
    expect(parseForwardFence(cls, meta)).toEqual(expected)
  })

  it('同时支持 ```forward bot:<id> 与 ```forward:bot:<id>，有上下文时可跳转预填、离线可预填、缺失禁点', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const onForwardToBot = vi.fn()
    const ctx: BotForwardContextValue = {
      bots: [
        { id: 'ops-bot', name: '运维管家', hostDeviceId: 'dev-1', hostOnline: true },
        { id: 'offline-bot', name: '离线助手', hostDeviceId: 'dev-2', hostOnline: false },
      ],
      onForwardToBot,
    }

    const md = [
      '```forward bot:ops-bot',
      '请核查生产集群磁盘水位',
      '```',
      '',
      '```forward:bot:offline-bot',
      '恢复后请重跑备份',
      '```',
      '',
      '```forward bot:ghost-bot',
      '幽灵指令',
      '```',
    ].join('\n')

    render(
      <BotForwardContext.Provider value={ctx}>
        <MarkdownView text={md} />
      </BotForwardContext.Provider>,
    )

    const cards = screen.getAllByTestId('md-forward-card')
    expect(cards).toHaveLength(3)

    const jumpButtons = screen.getAllByTestId('md-forward-jump')
    expect(jumpButtons[0]).toHaveTextContent('填充到 运维管家')
    expect(jumpButtons[0]).not.toBeDisabled()
    fireEvent.click(jumpButtons[0]!)
    expect(onForwardToBot).toHaveBeenCalledWith('ops-bot', '请核查生产集群磁盘水位')

    // 离线 Bot 仍允许安全预填草稿并带离线徽章
    expect(screen.getByTestId('md-forward-offline-badge')).toHaveTextContent('宿主离线')
    expect(jumpButtons[1]).not.toBeDisabled()
    fireEvent.click(jumpButtons[1]!)
    expect(onForwardToBot).toHaveBeenCalledWith('offline-bot', '恢复后请重跑备份')

    // 不存在的 Bot 禁用跳转按钮
    expect(screen.getByTestId('md-forward-missing-badge')).toHaveTextContent('目标 Bot 不存在')
    expect(jumpButtons[2]).toBeDisabled()

    // 复制按钮正常写入剪贴板
    fireEvent.click(screen.getAllByTestId('md-forward-copy')[0]!)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('请核查生产集群磁盘水位'))
  })

  it('无 BotForwardContext 时自动降级为纯复制卡片', () => {
    render(<MarkdownView text={'```forward bot:ops-bot\n纯复制降级正文\n```'} />)
    expect(screen.getByTestId('md-forward-card')).toHaveTextContent('转发至 bot:ops-bot')
    expect(screen.getByTestId('md-forward-copy')).toBeInTheDocument()
    expect(screen.queryByTestId('md-forward-jump')).toBeNull()
  })
})

describe('同机多 Bot 草稿隔离与安全追加防覆盖', () => {
  it('mergeForwardDraft 严禁覆盖已有草稿，已有内容时以分隔线追加至末尾', () => {
    expect(mergeForwardDraft('', '新任务')).toEqual({ nextDraft: '新任务', appended: false })
    expect(mergeForwardDraft('   ', '新任务')).toEqual({ nextDraft: '新任务', appended: false })
    expect(mergeForwardDraft('未发完的草稿', '转发内容')).toEqual({
      nextDraft: `未发完的草稿${FORWARD_DRAFT_SEPARATOR}转发内容`,
      appended: true,
    })
  })

  it('useBotForwardController 隔离同机多 Bot 草稿、追加防覆盖并仅切换视图不自动发送', () => {
    const bots: BotDefinition[] = [
      {
        id: 'bot-alpha',
        kind: 'scenario',
        name: 'Alpha 管家',
        description: '',
        hostDeviceId: 'same-host',
        scope: { mode: 'cluster' },
        personaPrompt: '',
        attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
      {
        id: 'bot-beta',
        kind: 'scenario',
        name: 'Beta 管家',
        description: '',
        hostDeviceId: 'same-host',
        scope: { mode: 'cluster' },
        personaPrompt: '',
        attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
    ]

    const activateBot = vi.fn()
    const onToast = vi.fn()

    // 预置 Alpha 的未发送草稿与 Beta 的独立草稿
    writeChatDraft(botDraftKey('bot-alpha'), 'Alpha 原草稿')
    writeChatDraft(botDraftKey('bot-beta'), 'Beta 原草稿')

    const { result } = renderHook(() =>
      useBotForwardController({
        bots,
        offlineBotIds: new Set(['bot-beta']),
        activateBot,
        onToast,
      }),
    )

    act(() => {
      result.current.contextValue.onForwardToBot('bot-alpha', '来自上游的排查请求')
    })

    // Alpha 草稿被安全追加，Beta 草稿不受同宿主影响
    expect(readChatDraft(botDraftKey('bot-alpha'))).toBe(
      `Alpha 原草稿${FORWARD_DRAFT_SEPARATOR}来自上游的排查请求`,
    )
    expect(readChatDraft(botDraftKey('bot-beta'))).toBe('Beta 原草稿')
    expect(activateBot).toHaveBeenCalledWith('bot-alpha')
    expect(onToast).toHaveBeenLastCalledWith(expect.stringContaining('已追加至「Alpha 管家」的草稿末尾'))
    expect(result.current.pendingForward?.botId).toBe('bot-alpha')

    // 消费后清空 pendingForward
    act(() => {
      result.current.consumePendingForward(result.current.pendingForward!.seq)
    })
    expect(result.current.pendingForward).toBeNull()

    // 离线 Bot 仍允许追加预填并提示宿主离线
    act(() => {
      result.current.contextValue.onForwardToBot('bot-beta', '离线转发指令')
    })
    expect(readChatDraft(botDraftKey('bot-beta'))).toBe(
      `Beta 原草稿${FORWARD_DRAFT_SEPARATOR}离线转发指令`,
    )
    expect(onToast).toHaveBeenLastCalledWith(expect.stringContaining('目标宿主当前离线'))
  })
})
