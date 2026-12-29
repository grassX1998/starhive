import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import type { HostAgentTranscriptEntry } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { HostAgentMessageList } from './HostAgentMessageList'

const WEB_SRC = resolve(__dirname, '../..')

function readCss(relPath: string): string {
  return readFileSync(resolve(WEB_SRC, relPath), 'utf8')
}

/** 提取指定 CSS 选择器的全部声明块拼接文本，便于验证关键防溢出约束。 */
function rulesFor(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?:^|[}\\n])\\s*${escaped}\\s*\\{([^}]*)\\}`, 'g')
  const blocks: string[] = []
  let match: RegExpExecArray | null
  while ((match = re.exec(css)) !== null) {
    blocks.push(match[1] ?? '')
  }
  return blocks.join('\n')
}

describe('Host Agent 消息列表横向防溢出样式契约', () => {
  const hostCss = readCss('components/hostAgent/HostAgentView.module.css')
  const deckCss = readCss('components/hostAgent/DecisionDeck.module.css')
  const baseCss = readCss('styles/chat/base.css')
  const richCss = readCss('styles/chat/rich.css')
  const delegCss = readCss('styles/chat/delegation.css')
  const sendMsgCss = readCss('styles/chat/send-message.css')

  it('锁定滚动容器与外壳的 min-width: 0 / overflow-x: hidden 约束', () => {
    const messagesRule = rulesFor(hostCss, '.messages')
    expect(messagesRule).toContain('min-width: 0')
    expect(messagesRule).toContain('overflow-x: hidden')
    expect(messagesRule).toContain('overflow-y: auto')

    const messagesWrapRule = rulesFor(hostCss, '.messagesWrap')
    expect(messagesWrapRule).toContain('min-width: 0')
    expect(messagesWrapRule).toContain('overflow: hidden')

    expect(rulesFor(hostCss, '.pageShell')).toContain('min-width: 0')
    expect(rulesFor(hostCss, '.inlineDock')).toContain('min-width: 0')

    const cscrollRule = rulesFor(baseCss, '.cscroll')
    expect(cscrollRule).toContain('min-width: 0')
    expect(cscrollRule).toContain('overflow-x: hidden')
    expect(cscrollRule).toContain('overflow-y: auto')

    const cmessagesRule = rulesFor(baseCss, '.cmessages')
    expect(cmessagesRule).toContain('min-width: 0')
    expect(cmessagesRule).toContain('max-width: min(820px, 100%)')

    expect(rulesFor(deckCss, '.cardStack')).toContain('overflow-x: hidden')
    expect(rulesFor(deckCss, '.cardStack')).toContain('padding: 0')
    expect(rulesFor(deckCss, '.deck .cardItem')).toContain('border: 0')
    expect(rulesFor(deckCss, '.body')).toContain('overflow-x: hidden')
    expect(rulesFor(deckCss, '.body')).toContain('max-height: min(280px, 32dvh)')
    expect(rulesFor(deckCss, '.body::-webkit-scrollbar')).toContain('width: 6px')
  })

  it('锁定 Markdown 折行且保留代码块内部独立横向滚动', () => {
    const mdRule = rulesFor(baseCss, '.md')
    expect(mdRule).toContain('min-width: 0')
    expect(mdRule).toContain('max-width: 100%')
    expect(mdRule).toContain('overflow-wrap: anywhere')

    expect(rulesFor(baseCss, '.md code')).toContain('overflow-wrap: anywhere')

    const mdPreRule = rulesFor(baseCss, '.md pre')
    expect(mdPreRule).toContain('overflow: auto')
    expect(mdPreRule).toContain('max-width: 100%')

    const mdPreCodeRule = rulesFor(baseCss, '.md pre code')
    expect(mdPreCodeRule).toContain('white-space: pre')
    expect(mdPreCodeRule).toContain('overflow-wrap: normal')

    const ccodeRule = rulesFor(richCss, '.ccode')
    expect(ccodeRule).toContain('min-width: 0')
    expect(ccodeRule).toContain('max-width: 100%')
    expect(ccodeRule).toContain('overflow: hidden')

    expect(richCss).toMatch(/\.ccode pre code[\s\S]*?white-space:\s*pre;[\s\S]*?overflow-wrap:\s*normal;/)
  })

  it('锁定折叠卡片（子任务动态 / 控制面工具 / 思考过程 / 委派卡）与任务引用胶囊的防溢出规则', () => {
    expect(rulesFor(hostCss, '.activityStrip')).toContain('min-width: 0')
    expect(rulesFor(hostCss, '.activityToggle')).toContain('min-width: 0')
    expect(rulesFor(hostCss, '.activityItem')).toContain('min-width: 0')
    expect(rulesFor(hostCss, '.activityText')).toContain('overflow-wrap: anywhere')

    const reasonRule = `${rulesFor(baseCss, '.creason')}\n${rulesFor(richCss, '.creason')}`
    expect(reasonRule).toContain('min-width: 0')
    expect(reasonRule).toContain('max-width: 100%')
    expect(reasonRule).toContain('overflow: hidden')

    const reasonBodyRule = `${rulesFor(baseCss, '.creason-body')}\n${rulesFor(richCss, '.creason-body')}`
    expect(reasonBodyRule).toContain('overflow-x: hidden')
    expect(reasonBodyRule).toContain('overflow-wrap: anywhere')

    expect(rulesFor(baseCss, '.ctool-sec')).toContain('min-width: 0')
    expect(rulesFor(baseCss, '.ctool-sec pre')).toContain('overflow-x: hidden')
    expect(rulesFor(delegCss, '.cdeleg-md')).toContain('overflow-x: hidden')
    expect(rulesFor(delegCss, '.cdeleg-pre')).toContain('overflow-x: hidden')
    expect(rulesFor(sendMsgCss, '.cmsg-tool-body')).toContain('overflow-wrap: anywhere')

    const relatedChipRule = rulesFor(hostCss, '.relatedTaskChip')
    expect(relatedChipRule).toContain('min-width: 0')
    expect(relatedChipRule).toContain('max-width: 100%')
    expect(relatedChipRule).toContain('overflow: hidden')

    const relatedProjRule = rulesFor(hostCss, '.relatedTaskProj')
    expect(relatedProjRule).toContain('text-overflow: ellipsis')
    expect(relatedProjRule).toContain('white-space: nowrap')

    const relatedReplyRule = rulesFor(hostCss, '.relatedTaskReplyBtn')
    expect(relatedReplyRule).toContain('flex: none')
    expect(relatedReplyRule).toContain('white-space: nowrap')

    const replyBannerRule = rulesFor(hostCss, '.replyBanner')
    expect(replyBannerRule).toContain('min-width: 0')
    expect(replyBannerRule).toContain('max-width: 100%')
    expect(replyBannerRule).toContain('overflow: hidden')

    const pendingChipRule = rulesFor(hostCss, '.pendingChip')
    expect(pendingChipRule).toContain('min-width: 0')
    expect(pendingChipRule).toContain('overflow: hidden')
  })
})

describe('HostAgentMessageList 复杂内容渲染防护', () => {
  afterEach(() => {
    cleanup()
  })

  it('在折叠卡片、长行内代码、长围栏代码块、任务引用胶囊与思考中并存时正常渲染且可展开', () => {
    const entries: HostAgentTranscriptEntry[] = [
      {
        seq: 1,
        at: '2026-12-04T14:10:00.000Z',
        kind: 'system_event',
        source: 'task.completed',
        summary: '[task.completed] 任务「超长子任务标题_0123456789abcdefghijklmnopqrstuvwxyz」(t1) 已完成',
      },
      {
        seq: 2,
        at: '2026-12-04T14:11:00.000Z',
        kind: 'system_event',
        source: 'task.decision_needed',
        summary: '[task.decision_needed] 任务「另一条超长子任务动态」(t2) 待确认',
      },
      {
        seq: 3,
        at: '2026-12-04T14:12:00.000Z',
        kind: 'assistant',
        origin: 'user',
        reasoning: '思考路径：https://example.com/very/long/unbroken/reasoning/path/0123456789',
        toolCalls: [
          { callId: 'c1', name: 'list_tasks', inputJson: '{}', outputText: '[]' },
          { callId: 'c2', name: 'get_task_detail', inputJson: '{"chatId":"t1"}', outputText: '{"ok":true}' },
        ],
        text: [
          '行内代码：`very_long_inline_code_identifier_0123456789abcdefghijklmnopqrstuvwxyz`',
          '',
          '```ts',
          'export const longCode = "0123456789_abcdefghijklmnopqrstuvwxyz_0123456789";',
          '```',
        ].join('\n'),
        relatedTasks: [
          {
            chatId: 't1',
            title: '超长关联任务标题_0123456789abcdefghijklmnopqrstuvwxyz',
            projectPath: '/workspace/starhive',
          },
        ],
      },
    ]

    const onReply = vi.fn()
    const { container } = render(
      <HostAgentMessageList
        title="dev-box"
        scopeKind="device"
        online
        deviceId="dev-1"
        unsupported={false}
        loading={false}
        errorMsg={null}
        hasMore={false}
        loadingOlder={false}
        entries={entries}
        isRunning
        streamingText=""
        streamingReasoning=""
        liveTools={[]}
        olderSentinelRef={createRef<HTMLDivElement>()}
        onTriggerLoadOlder={vi.fn()}
        onReplyToEntry={onReply}
      />,
    )

    expect(container.querySelector('.cmessages')).not.toBeNull()
    expect(screen.getByTestId('host-agent-activity-strip').textContent).toContain('子任务动态（2）')
    expect(screen.getByTestId('host-tool-work-block').textContent).toContain('已调用 2 个控制面工具')
    expect(screen.getByTestId('host-agent-streaming').textContent).toContain('正在思考…')
    expect(container.querySelector('.ccode pre code')).not.toBeNull()

    // 展开思考过程与控制面工具组后结构完整
    fireEvent.click(container.querySelector('.creason-h')!)
    expect(container.querySelector('.creason-body')?.textContent).toContain('https://example.com/')

    fireEvent.click(screen.getByTestId('host-tool-work-block').querySelector('.ctool-head')!)
    expect(screen.getByTestId('host-tool-work-block').textContent).toContain('查询活跃任务列表')

    // 点击任务引用胶囊中的回复按钮正常回调
    fireEvent.click(screen.getByTitle(/引用此汇报并关联任务/))
    expect(onReply).toHaveBeenCalledTimes(1)
  })
})

describe('Bot / 设备总控侧栏纵向滚动防截断样式契约', () => {
  const workspaceCss = readCss('components/hostAgent/HostWorkspace.module.css')

  it('锁定 .sideScroll 纵向滚动且 .sideScroll > * 与 .card 禁止 flex 压缩裁切', () => {
    const sidePaneRule = rulesFor(workspaceCss, '.sidePane')
    expect(sidePaneRule).toContain('min-height: 0')

    const sideScrollRule = rulesFor(workspaceCss, '.sideScroll')
    expect(sideScrollRule).toContain('flex: 1')
    expect(sideScrollRule).toContain('min-height: 0')
    expect(sideScrollRule).toContain('overflow-y: auto')

    const sideScrollChildRule = rulesFor(workspaceCss, '.sideScroll > *')
    expect(sideScrollChildRule).toContain('flex-shrink: 0')

    const cardRule = rulesFor(workspaceCss, '.card')
    expect(cardRule).toContain('flex-shrink: 0')
    expect(cardRule).not.toContain('max-height')
  })
})
